import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { handleMessage, initializeDefaultState, registerBackgroundListeners } from '../src/background/index.ts';
import { BatchScheduler, computeTailWindowSize } from '../src/content/batch-scheduler.ts';
import { extractFeedCandidate } from '../src/content/extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText } from '../src/content/format-guard.ts';
import { createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps, StorageChangeListener } from '../src/content/index.ts';
import { SerialTranslationQueue } from '../src/content/queue.ts';
import { parseNativeTranslationResponse } from '../src/content/x-native-adapter.ts';
import {
  CACHE_SCHEMA_VERSION, buildSourceFingerprint, createPersistentTranslationCache, makeCacheKey,
} from '../src/shared/cache.ts';
import type { TranslationCacheEntry } from '../src/shared/cache.ts';
import { errResult, okResult } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import {
  DEFAULT_BATCH_SIZE, DEFAULT_STORAGE_READ_TIMEOUT_MS, STORAGE_KEYS, parseBatchSize, readBatchSize, readEnabled, writeBatchSize,
} from '../src/shared/storage.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const { ENABLED, BATCH_SIZE } = STORAGE_KEYS;
const fixtureDir = resolve(import.meta.dirname, 'fixtures/x-dom');
const fixture = readFileSync(resolve(fixtureDir, 'foreign-plain-and-links.html'), 'utf8');
const nativeResponse: unknown = JSON.parse(readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8'));
const articleSelector = 'article[data-testid="tweet"]';
const now = () => 1_800_000_000_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function testStorage(initial: Record<string, unknown> = {}) {
  const rows = new Map(Object.entries(initial));
  const reads: Array<string | string[] | null | undefined> = [];
  const writes: Array<Record<string, unknown>> = [];
  const area: CacheStorageAreaLike = {
    async get(keys) {
      reads.push(keys);
      const requested = typeof keys === 'string' ? [keys] : keys ?? [...rows.keys()];
      return Object.fromEntries(requested.filter((key) => rows.has(key)).map((key) => [key, rows.get(key)]));
    },
    async set(items) {
      writes.push(items);
      for (const [key, value] of Object.entries(items)) rows.set(key, value);
    },
    async remove(keys) {
      for (const key of typeof keys === 'string' ? [keys] : keys) rows.delete(key);
    },
    async getKeys() { return [...rows.keys()]; },
  };
  return { area, rows, reads, writes };
}

function candidate(article: Element) {
  const result = extractFeedCandidate(article);
  assert.ok(result, 'Expected an eligible post from the real X fixture');
  return result;
}

function ids(articles: Element[]): string[] {
  return articles.map((article) => candidate(article).tweetId);
}

function sourceOf(article: Element) {
  const { textEl, isTruncated } = candidate(article);
  return buildSourceFingerprint(extractCanonicalSourceText(textEl), extractPlainComparableText(textEl), isTruncated);
}

function cacheEntry(article: Element): TranslationCacheEntry {
  const { tweetId } = candidate(article);
  const translated = parseNativeTranslationResponse(tweetId, nativeResponse);
  assert.equal(translated.ok, true);
  return {
    ...sourceOf(article), tweetId, translated: translated.data, tier: 'free', provider: 'x-native',
    schemaVersion: CACHE_SCHEMA_VERSION, createdAt: now(), updatedAt: now(),
  };
}

function assertTranslated(...articles: Element[]): void {
  for (const article of articles) {
    const { textEl, tweetId } = candidate(article);
    assert.equal(textEl.nextElementSibling?.getAttribute('data-xat-root'), tweetId);
    assert.equal(textEl.nextElementSibling?.getAttribute('data-xat-state'), 'translated');
  }
}

function createHarness(deps: Partial<ContentControllerDeps> = {}, initialScrollY = 0) {
  const { document } = parseHTML('<!doctype html><html><body>' + fixture + '</body></html>');
  const doc = document as unknown as Document;
  const template = doc.querySelector(articleSelector);
  assert.ok(template);
  const original = candidate(template);
  template.remove();
  let version = BigInt(original.tweetId);
  let route = '/home';
  const win = Object.assign(new EventTarget(), { scrollY: initialScrollY });
  const observers: Array<{
    observed: Set<Element>;
    emit: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
  }> = [];
  const frames: Array<() => void> = [];
  const mutations: Array<() => void> = [];
  const calls: string[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  let onStorageChange: StorageChangeListener | undefined;
  const controller = createContentController({
    doc, win, now, getRouteKey: () => route, persistentCache: null,
    async translate(tweetId) {
      calls.push(tweetId);
      return parseNativeTranslationResponse(tweetId, nativeResponse);
    },
    readEnabledFn: async () => true,
    readBatchSizeFn: async () => deps.initialBatchSize ?? DEFAULT_BATCH_SIZE,
    addStorageChangeListener: (listener) => { onStorageChange = listener; },
    warn: (_message, context) => warnings.push(context),
    scheduleFrame: (callback) => frames.push(callback),
    createIntersectionObserver(callback, options) {
      const observed = new Set<Element>();
      const observer: IntersectionObserver = {
        root: null, rootMargin: options?.rootMargin ?? '', thresholds: [],
        observe: (article) => { observed.add(article); },
        unobserve: (article) => { observed.delete(article); },
        disconnect() {}, takeRecords: () => [],
      };
      observers.push({
        observed,
        emit(entries) { callback(entries as IntersectionObserverEntry[], observer); },
      });
      return observer;
    },
    createMutationObserver(callback) {
      const observer: MutationObserver = { observe() {}, disconnect() {}, takeRecords: () => [] };
      mutations.push(() => callback([], observer));
      return observer;
    },
    ...deps,
  });

  function flushFrames(): void {
    frames.splice(0).forEach((callback) => callback());
  }
  return {
    doc, controller, observers, calls, warnings, frames,
    append(count: number): Element[] {
      return Array.from({ length: count }, () => {
        const article = template.cloneNode(true) as Element;
        const status = article.querySelector('time')?.closest('a[href*="/status/"]');
        assert.ok(status);
        version += 1n;
        status.setAttribute('href', `/sample_org/status/${version}`);
        doc.body.appendChild(article);
        return article;
      });
    },
    scan() { mutations.at(-1)?.(); flushFrames(); },
    intersection(visible: Element[], hidden: Element[] = []) {
      assert.ok(observers.length > 0);
      observers.at(-1)?.emit([
        ...visible.map((target) => ({ target, isIntersecting: true })),
        ...hidden.map((target) => ({ target, isIntersecting: false })),
      ]);
    },
    scroll(y: number) { win.scrollY = y; win.dispatchEvent(new Event('scroll')); },
    navigate(path: string) { route = path; win.dispatchEvent(new Event('popstate')); },
    change(changes: Parameters<StorageChangeListener>[0], areaName = 'local') {
      assert.ok(onStorageChange, 'The storage listener must be registered before the initial reads finish');
      onStorageChange(changes, areaName);
    },
    async render() { await settle(); flushFrames(); },
  };
}

const invalidBatchSizes = [
  0, -1, -5, 1.5, '0', '-1', '-5', '1.5', '20.0', '1e3', '+10', '01', ' 20 ', '10\n',
  '', '   ', 'abc', '20a', '9007199254740992', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, null, true, undefined, [], {},
];

test('storage validates exact decimal input and persists numeric positive safe integers only', async () => {
  for (const value of invalidBatchSizes) assert.equal(parseBatchSize(value), null, String(value));
  for (const size of [1, 20, 1000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseBatchSize(size), size);
    assert.equal(parseBatchSize(String(size)), size);
  }
  assert.equal(parseBatchSize(20.0), 20);
  assert.equal(parseBatchSize(1e3), 1000);
  const { area, rows, writes } = testStorage();
  assert.equal(await readBatchSize(area), 20);
  for (const value of [...invalidBatchSizes, '20']) {
    rows.set(BATCH_SIZE, value);
    assert.equal(await readBatchSize(area), DEFAULT_BATCH_SIZE);
    await assert.rejects(writeBatchSize(value as number, area), { name: 'RangeError', message: 'Batch size must be a positive safe integer' });
    assert.equal(rows.get(BATCH_SIZE), value);
  }
  assert.deepEqual(writes, []);
  await writeBatchSize(Number.MAX_SAFE_INTEGER, area);
  assert.deepEqual(writes, [{ [BATCH_SIZE]: Number.MAX_SAFE_INTEGER }]);
  assert.equal(await readBatchSize(area), Number.MAX_SAFE_INTEGER);
});

test('background initializes defaults with one read and rejects invalid external payloads without writing', async () => {
  const { area, rows, reads, writes } = testStorage();
  await initializeDefaultState(area);
  assert.deepEqual(reads, [[ENABLED, BATCH_SIZE]]);
  assert.deepEqual(writes, [{ [ENABLED]: true, [BATCH_SIZE]: 20 }]);
  rows.set(ENABLED, false);
  rows.set(BATCH_SIZE, '5');
  await initializeDefaultState(area);
  assert.deepEqual(writes.at(-1), { [BATCH_SIZE]: 20 });
  assert.deepEqual(await handleMessage({ type: 'GET_ENABLED' }, area), { ok: true, enabled: false });
  assert.deepEqual(await handleMessage({ type: 'GET_BATCH_SIZE' }, area), { ok: true, batchSize: 20 });
  assert.deepEqual(await handleMessage({ type: 'SET_BATCH_SIZE', batchSize: 8 }, area), { ok: true, batchSize: 8 });
  assert.deepEqual(await handleMessage({ type: 'GET_BATCH_SIZE' }, area), { ok: true, batchSize: 8 });
  const writeCount = writes.length;
  await initializeDefaultState(area);
  for (const batchSize of [...invalidBatchSizes, '20']) {
    assert.deepEqual(await handleMessage({ type: 'SET_BATCH_SIZE', batchSize }, area), { ok: false, error: 'INVALID_BATCH_SIZE' });
  }
  for (const message of [null, [{ type: 'SET_BATCH_SIZE', batchSize: 1 }], 1]) {
    assert.deepEqual(await handleMessage(message, area), { ok: false, error: 'INVALID_MESSAGE' });
  }
  assert.equal(writes.length, writeCount);
  assert.equal(rows.get(BATCH_SIZE), 8);
  area.get = async () => { throw new TypeError('token=PRIVATE'); };
  assert.deepEqual(await handleMessage({ type: 'GET_BATCH_SIZE' }, area), { ok: false, error: 'TypeError' });
});

test('background serializes initialization with a concurrent batch size and switch save', async () => {
  const { area, rows, writes } = testStorage();
  const reading = deferred<void>();
  const releaseRead = deferred<void>();
  const get = area.get;
  area.get = async (keys) => {
    const snapshot = await get(keys);
    if (Array.isArray(keys)) {
      reading.resolve();
      await releaseRead.promise;
    }
    return snapshot;
  };
  const initializing = initializeDefaultState(area);
  await reading.promise;
  const savingBatch = handleMessage({ type: 'SET_BATCH_SIZE', batchSize: 8 }, area);
  const savingSwitch = handleMessage({ type: 'SET_ENABLED', enabled: false }, area);
  await settle();
  assert.deepEqual(writes, []);
  releaseRead.resolve();
  await initializing;
  assert.deepEqual(await savingBatch, { ok: true, batchSize: 8 });
  assert.deepEqual(await savingSwitch, { ok: true, enabled: false });
  assert.deepEqual(writes, [{ [ENABLED]: true, [BATCH_SIZE]: 20 }, { [BATCH_SIZE]: 8 }, { [ENABLED]: false }]);
  assert.equal(rows.get(BATCH_SIZE), 8);
  assert.equal(rows.get(ENABLED), false);
});

test('the background listener logs only the error name from failed settings messages and recovers', async () => {
  const { area, rows } = testStorage();
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
  const listeners: Array<(message: ExtensionMessage, sender: unknown, respond: (response: ExtensionResponse) => void) => void> = [];
  const store = area.set;
  area.set = async () => { throw new TypeError('ct0=PRIVATE'); };
  registerBackgroundListeners({
    storageArea: area,
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener: (listener) => listeners.push(listener) },
    },
    warn: (message, context) => warnings.push({ message, context }),
  });
  const send = (batchSize: number) => new Promise<ExtensionResponse>((respond) => {
    listeners[0]({ type: 'SET_BATCH_SIZE', batchSize }, undefined, respond);
  });
  assert.deepEqual(await send(0), { ok: false, error: 'INVALID_BATCH_SIZE' });
  assert.deepEqual(await send(8), { ok: false, error: 'TypeError' });
  assert.deepEqual(warnings, [{
    message: '[x-auto-translate] background operation failed',
    context: { operation: 'handle_message', errorName: 'TypeError' },
  }]);
  area.set = store;
  assert.deepEqual(await send(9), { ok: true, batchSize: 9 });
  assert.equal(rows.get(BATCH_SIZE), 9);
});

test('queue expansion admits 60 waiting tasks and shrinking keeps all accepted tasks', async () => {
  const queue = new SerialTranslationQueue();
  const blocker = deferred<void>();
  const active = queue.enqueue(async () => { await blocker.promise; return okResult(-1); });
  const enqueue = (number: number) => queue.enqueue(async () => okResult(number));
  queue.setMaxPending(60);
  const waiting = Array.from({ length: 60 }, (_, index) => enqueue(index));
  assert.equal(queue.currentMaxPending, 60);
  assert.equal(queue.pendingCount, 60);
  queue.setMaxPending(80);
  waiting.push(...Array.from({ length: 20 }, (_, index) => enqueue(60 + index)));
  queue.setMaxPending(10.9);
  queue.setMaxPending(Infinity);
  assert.equal(queue.currentMaxPending, 10);
  assert.equal(queue.pendingCount, 80);
  blocker.resolve();
  assert.deepEqual(await active, okResult(-1));
  assert.deepEqual(await Promise.all(waiting), Array.from({ length: 80 }, (_, index) => okResult(index)));
  assert.equal(queue.pendingCount, 0);
  queue.setMaxPending(-1);
  assert.equal(queue.currentMaxPending, 1);
  queue.setMaxPending(Number.MAX_VALUE);
  assert.equal(queue.currentMaxPending, Number.MAX_SAFE_INTEGER);
});

test('tail window sizes and scheduler pending unlock use the latest size on the next cache miss', (t) => {
  assert.deepEqual([1, 2, 3, 4, 7, 8, 20].map(computeTailWindowSize), [1, 1, 2, 3, 3, 4, 4]);
  const h = createHarness();
  t.after(h.controller.stop);
  const [first, next] = h.append(2);
  const scheduler = new BatchScheduler(1, 0);
  function register(article: Element) {
    const { tweetId, textEl } = candidate(article);
    return scheduler.registerMiss(tweetId, article, textEl, sourceOf(article));
  }
  assert.deepEqual(register(first), { action: 'admit', consumedQuota: true, openedNewBatch: false });
  const notExpected = () => assert.fail('No standby item should be submitted');
  scheduler.handleIntersectionChanges([{ target: first, isIntersecting: true }], notExpected);
  assert.deepEqual(scheduler.handleScroll(5, notExpected), { unlocked: true, openedNewBatch: false });
  scheduler.setNextBatchSize(5);
  assert.equal(scheduler.getSnapshot().currentBatchLimit, 1);
  assert.equal(scheduler.getSnapshot().pendingUnlock, true);
  assert.deepEqual(register(first), { action: 'admit', consumedQuota: false, openedNewBatch: false });
  assert.deepEqual(register(next), { action: 'admit', consumedQuota: true, openedNewBatch: true });
  assert.deepEqual(scheduler.getSnapshot(), {
    batchSize: 5, currentBatchLimit: 5, currentBatchUsed: 1, standbyCount: 0, batchNumber: 2, pendingUnlock: false,
  });
});

test('a page with fewer eligible posts than the default translates them immediately', async (t) => {
  const h = createHarness();
  t.after(h.controller.stop);
  const posts = h.append(5);
  h.controller.start();
  assert.deepEqual(h.calls, ids(posts.slice(0, 1)));
  await h.render();
  assert.deepEqual(h.calls, ids(posts));
  assert.equal(h.controller.getState().currentBatchLimit, 20);
  assert.equal(h.controller.getState().currentBatchUsed, 5);
  assertTranslated(...posts);
});

for (const size of [20, 8]) {
  test(`N=${size} waits at the front and releases the next batch on the fourth-to-last post`, async (t) => {
    const h = createHarness(size === 20 ? {} : { initialBatchSize: size });
    t.after(h.controller.stop);
    const posts = h.append(size * 2 + 1);
    h.controller.start();
    await h.render();
    h.intersection(posts.slice(0, 3));
    h.scroll(100);
    await h.render();
    assert.deepEqual(h.calls, ids(posts.slice(0, size)));
    assert.equal(h.controller.getState().standbyCount, size + 1);
    assert.equal(posts[size].querySelector('[data-xat-root]'), null);
    h.intersection([posts[size - 4]], posts.slice(0, 3));
    await h.render();
    assert.deepEqual(h.calls, ids(posts.slice(0, size * 2)));
    assert.equal(h.controller.getState().standbyCount, 1);
    assertTranslated(...posts.slice(0, size * 2));
    assert.equal(posts[size * 2].querySelector('[data-xat-root]'), null);
  });
}

test('scan batches storage reads by tweet and both persisted and remounted memory hits cost zero quota', async (t) => {
  const { area, rows, reads } = testStorage();
  const h = createHarness({ initialBatchSize: 2, persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(5);
  const [first, cached, second, parked] = posts;
  const duplicate = cached.cloneNode(true) as Element;
  cached.after(duplicate);
  const cachedEntry = cacheEntry(cached);
  rows.set(makeCacheKey(cachedEntry.tweetId), cachedEntry);
  const remount = first.cloneNode(true) as Element;
  h.controller.start();
  await h.render();
  assert.deepEqual(reads.filter(Array.isArray), [ids(posts).map(makeCacheKey)]);
  assert.deepEqual(h.calls, ids([first, second]));
  assertTranslated(first, cached, duplicate, second);
  assert.equal(parked.querySelector('[data-xat-root]'), null);
  first.replaceWith(remount);
  h.scan();
  assert.equal(h.frames.length, 1);
  h.intersection([remount]);
  assert.equal(h.frames.length, 1, 'repeated visibility keeps only one cached mount frame');
  await h.render();
  assertTranslated(remount);
  assert.deepEqual(reads.filter(Array.isArray), [ids(posts).map(makeCacheKey)]);
  assert.deepEqual(h.calls, ids([first, second]));
  assert.equal(h.controller.getState().currentBatchUsed, 2);
});

test('a cache hit while a duplicate is parked fills its view and leaves the next batch slots available', async (t) => {
  const { area, rows } = testStorage();
  const h = createHarness({ initialBatchSize: 2, persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(6);
  const [first, tail, parked] = posts;
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, ids([first, tail]));
  assert.equal(h.controller.getState().standbyCount, 4);
  assert.equal(parked.querySelector('[data-xat-root]'), null);

  const remount = h.doc.body.appendChild(parked.cloneNode(true) as Element);
  const persisted = cacheEntry(parked);
  rows.set(makeCacheKey(persisted.tweetId), persisted);
  h.controller.handleArticleVisible(remount);
  await h.render();
  assertTranslated(remount);
  assert.equal(parked.querySelector('[data-xat-root]'), null);
  h.intersection([tail]);
  h.scroll(100);
  await h.render();
  assert.deepEqual(h.calls, ids([first, tail, posts[3], posts[4]]));
  assertTranslated(parked, remount, posts[3], posts[4]);
  assert.equal(posts[5].querySelector('[data-xat-root]'), null);
  assert.equal(h.controller.getState().currentBatchUsed, 2);
  assert.equal(h.controller.getState().standbyCount, 1);
});

test('standby rechecks a cache write from another tab and backfills misses in DOM order', async (t) => {
  const { area, reads } = testStorage();
  const h = createHarness({ initialBatchSize: 2, persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(7);
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 2)));
  assert.equal(h.controller.getState().standbyCount, 5);
  assert.equal(posts[2].querySelector('[data-xat-root]'), null);

  const entry = cacheEntry(posts[2]);
  await area.set({ [makeCacheKey(entry.tweetId)]: {
    ...entry, translated: { ...entry.translated, text: '另一個分頁保存的譯文。' },
  } });
  h.intersection([posts[1]]);
  h.scroll(100);
  await h.render();

  assert.deepEqual(reads.filter(Array.isArray), [posts, posts.slice(2, 4), [posts[4]]]
    .map((group) => ids(group).map(makeCacheKey)));
  assert.deepEqual(h.calls, ids([posts[0], posts[1], posts[3], posts[4]]));
  assertTranslated(...posts.slice(0, 5));
  assert.match(posts[2].querySelector('[data-xat-body]')?.textContent ?? '', /另一個分頁保存的譯文/u);
  assert.equal(h.controller.getState().currentBatchUsed, 2);
  assert.equal(h.controller.getState().standbyCount, 2);
  assert.equal(posts[5].querySelector('[data-xat-root]'), null);
});

test('an in-flight scan cannot claim the continuation before older standby posts are rechecked', async (t) => {
  const { area } = testStorage();
  const cache = createPersistentTranslationCache({ area, now });
  const laterScan = deferred<void>();
  const scans: string[][] = [];
  const h = createHarness({ initialBatchSize: 2, persistentCache: {
    ...cache,
    async getMany(requests) {
      scans.push(requests.map(({ tweetId }) => tweetId));
      if (scans.length === 2) await laterScan.promise;
      return cache.getMany(requests);
    },
  } });
  t.after(h.controller.stop);
  const first = h.append(4);
  h.controller.start();
  await h.render();
  const later = h.append(3);
  h.scan();
  h.intersection([first[1]]);
  h.scroll(100);
  assert.deepEqual(scans, [ids(first), ids(later)]);
  assert.deepEqual(h.calls, ids(first.slice(0, 2)));

  laterScan.resolve();
  await h.render();
  assert.deepEqual(scans, [ids(first), ids(later), ids(first.slice(2))]);
  assert.deepEqual(h.calls, ids(first));
  assertTranslated(...first);
  assert.equal(h.controller.getState().standbyCount, 3);
  assert.ok(later.every((article) => article.querySelector('[data-xat-root]') === null));
});

test('a later scan ready first cannot jump the first scan or use the visibility path to take quota', async (t) => {
  const { area } = testStorage();
  const cache = createPersistentTranslationCache({ area, now });
  const firstReady = deferred<Map<string, TranslationCacheEntry>>();
  const secondReady = deferred<Map<string, TranslationCacheEntry>>();
  const scans: string[][] = [];
  const singleReads: string[] = [];
  let directHit: TranslationCacheEntry | null = null;
  const h = createHarness({ initialBatchSize: 2, persistentCache: {
    ...cache,
    get: async (tweetId) => { singleReads.push(tweetId); return directHit; },
    getMany(requests) {
      scans.push(requests.map(({ tweetId }) => tweetId));
      return scans.length === 1 ? firstReady.promise : secondReady.promise;
    },
  } });
  t.after(h.controller.stop);
  const above = h.append(3);
  h.controller.start();
  const below = h.append(2);
  h.scan();
  h.intersection(below);
  secondReady.resolve(new Map());
  await h.render();
  assert.deepEqual(scans, [ids(above)]);
  assert.deepEqual(singleReads, []);
  assert.deepEqual(h.calls, []);

  const [direct] = h.append(1);
  directHit = cacheEntry(direct);
  h.controller.handleArticleVisible(direct);
  await h.render();
  assert.deepEqual(singleReads, ids([direct]));
  assertTranslated(direct);
  assert.equal(h.controller.getState().currentBatchUsed, 0);

  firstReady.resolve(new Map());
  await h.render();
  assert.deepEqual(scans, [ids(above), ids(below)]);
  assert.deepEqual(h.calls, ids(above.slice(0, 2)));
  assert.equal(h.controller.getState().standbyCount, 3);
  assertTranslated(...above.slice(0, 2));
});

test('a scan of more than 100 posts checks bounded chunks in order and never evicts its first entries', async (t) => {
  const { area, reads } = testStorage();
  const firstReady = deferred<void>();
  const get = area.get;
  area.get = async (keys) => {
    const records = await get(keys);
    if (Array.isArray(keys) && keys.length === 100) await firstReady.promise;
    return records;
  };
  const h = createHarness({ persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(115);
  h.controller.start();
  h.intersection([posts[109]]);
  await h.render();
  assert.deepEqual(reads, [ids(posts.slice(0, 100)).map(makeCacheKey)]);
  assert.deepEqual(h.calls, []);
  firstReady.resolve();
  await h.render();
  assert.deepEqual(reads.filter(Array.isArray), [ids(posts.slice(0, 100)).map(makeCacheKey), ids(posts.slice(100)).map(makeCacheKey)]);
  assert.deepEqual(h.calls, ids(posts.slice(0, 20)));
  assertTranslated(...posts.slice(0, 20));
  assert.equal(h.controller.getState().standbyCount, 95);
});

test('a deferred scan omits detached targets and skips an entirely detached chunk', async (t) => {
  const { area, reads } = testStorage();
  const firstReady = deferred<void>();
  const get = area.get;
  area.get = async (keys) => {
    const records = await get(keys);
    if (Array.isArray(keys) && reads.filter(Array.isArray).length === 1) await firstReady.promise;
    return records;
  };
  const h = createHarness({ persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(202);
  h.controller.start();
  await settle();
  assert.deepEqual(reads, [ids(posts.slice(0, 100)).map(makeCacheKey)]);
  for (const post of posts.slice(100, 201)) post.remove();
  firstReady.resolve();
  await h.render();
  assert.deepEqual(reads.filter(Array.isArray), [ids(posts.slice(0, 100)).map(makeCacheKey), ids([posts[201]]).map(makeCacheKey)]);
  assert.deepEqual(h.calls, ids(posts.slice(0, 20)));
  assert.equal(h.controller.getState().standbyCount, 81);
});

test('a rejected or stalled batch read keeps the DOM order and warns with a redacted error', async (t) => {
  for (const cause of ['TimeoutError', 'TypeError']) {
    await t.test(cause, async (subtest) => {
      const { area } = testStorage();
      const get = area.get;
      area.get = (keys) => {
        if (!Array.isArray(keys)) return get(keys);
        if (cause === 'TimeoutError') return new Promise(() => {});
        return Promise.reject(new TypeError('ct0=PRIVATE'));
      };
      const started = deferred<void>();
      const h = createHarness({
        initialBatchSize: 2,
        persistentCache: createPersistentTranslationCache({ area, now, operationTimeoutMs: 15 }),
        async translate(tweetId) {
          h.calls.push(tweetId);
          started.resolve();
          return parseNativeTranslationResponse(tweetId, nativeResponse);
        },
      });
      subtest.after(h.controller.stop);
      const posts = h.append(3);
      h.controller.start();
      await started.promise;
      await h.render();
      assert.deepEqual(h.calls, ids(posts.slice(0, 2)));
      assert.deepEqual(h.warnings, [{ tweetId: candidate(posts[0]).tweetId, operation: 'get', errorName: cause, batchCount: 3 }]);
      assert.equal(h.controller.getState().standbyCount, 1);
      assertTranslated(...posts.slice(0, 2));
    });
  }
});

test('fast scrolling past detached tail articles releases live standby posts and discards dead targets', async (t) => {
  const h = createHarness({ initialBatchSize: 8 });
  t.after(h.controller.stop);
  const posts = h.append(21);
  h.controller.start();
  await h.render();
  h.intersection(posts.slice(0, 3));
  for (const article of posts.slice(4, 7)) article.remove();
  h.intersection([posts[17]]);
  assert.deepEqual(h.calls, ids(posts.slice(0, 8)));
  posts[7].remove();
  posts[8].remove();
  const deadTextId = candidate(posts[9]).tweetId;
  candidate(posts[9]).textEl.remove();
  // The virtualized DOM and intersection can update before the scroll event arrives.
  h.intersection([posts[17]], posts.slice(0, 3));
  await h.render();
  assert.deepEqual(h.calls, [...ids(posts.slice(0, 8)), ...ids(posts.slice(10, 18))]);
  assert.ok(!h.calls.includes(deadTextId));
  assert.equal(h.controller.getState().currentBatchUsed, 8);
  assert.equal(h.controller.getState().standbyCount, 3);
  assertTranslated(...posts.slice(10, 18));
});

test('with connected tails offscreen, an unsuppressed standby can release a batch alongside a suppressed standby', async (t) => {
  const h = createHarness({ initialBatchSize: 8 });
  t.after(h.controller.stop);
  const posts = h.append(28);
  h.controller.start();
  await h.render();
  h.intersection([posts[0]]);
  h.scroll(600);
  h.intersection([posts[5], posts[17]], [posts[0]]);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 16)));
  h.intersection([posts[17]], [posts[5]]);
  h.scroll(605);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 16)), 'the previously visible standby cannot trigger another batch');
  assert.ok(posts.slice(12, 16).every((article) => article.isConnected));
  h.intersection([posts[18]]);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 24)));
  assert.equal(h.controller.getState().standbyCount, 4);
});

test('a new 80 px downward scroll releases a suppressed standby with its preceding tail connected', async (t) => {
  const h = createHarness({ initialBatchSize: 3 });
  t.after(h.controller.stop);
  const posts = h.append(12);
  h.controller.start();
  await h.render();
  h.intersection([posts[2], posts[0], posts[6], posts[9]]);
  h.scroll(100);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 6)));
  assert.ok(posts[4].isConnected && posts[5].isConnected);
  for (const y of [105, 140, 179, 178, 179]) h.scroll(y);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 6)));
  h.scroll(180);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 9)));
  for (const y of [180, 185, 190, 259]) h.scroll(y);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 9)));
  assert.equal(posts[9].querySelector('[data-xat-root]'), null);
  h.scroll(260);
  await h.render();
  assert.deepEqual(h.calls, ids(posts));
  assertTranslated(...posts);
});

for (const size of [3, 1]) {
  test(`N=${size} ignores stationary and upward scroll, then one downward scroll releases just one batch`, async (t) => {
    const h = createHarness({ initialBatchSize: size }, 100);
    t.after(h.controller.stop);
    const posts = h.append(size * 3);
    h.controller.start();
    await h.render();
    h.intersection([...new Set([posts[size - 1], posts[0], posts[size * 2 - 1], posts[size * 2]])]);
    for (const y of [100, 99, 0, 0]) h.scroll(y);
    await h.render();
    assert.deepEqual(h.calls, ids(posts.slice(0, size)));
    assert.equal(h.controller.getState().standbyCount, size * 2);
    for (const y of [1, 2, 3, 5, 8]) h.scroll(y);
    await h.render();
    assert.deepEqual(h.calls, ids(posts.slice(0, size * 2)));
    assert.equal(h.controller.getState().standbyCount, size);
    assertTranslated(...posts.slice(0, size * 2));
    assert.equal(posts[size * 2].querySelector('[data-xat-root]'), null);
  });
}

test('the cached replacement of a virtualized tail post still releases the next batch', async (t) => {
  const h = createHarness({ initialBatchSize: 8 });
  t.after(h.controller.stop);
  const posts = h.append(17);
  const tail = posts[5];
  const remount = tail.cloneNode(true) as Element;
  h.controller.start();
  await h.render();
  tail.replaceWith(remount);
  h.scan();
  await h.render();
  assertTranslated(remount);
  assert.deepEqual(h.calls, ids(posts.slice(0, 8)));
  assert.equal(h.controller.getState().currentBatchUsed, 8);
  h.scroll(350);
  h.intersection([remount]);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 16)));
  assert.equal(h.controller.getState().standbyCount, 1);
});

test('a recycled standby node cannot replace the actual translated duplicate as the next tail', async (t) => {
  const h = createHarness({ initialBatchSize: 1 });
  t.after(h.controller.stop);
  const [first, recycled, last] = h.append(3);
  const duplicate = recycled.cloneNode(true) as Element;
  recycled.after(duplicate);
  h.controller.start();
  await h.render();
  assert.equal(h.controller.getState().standbyCount, 2);
  const recycledStatus = recycled.querySelector('time')?.closest('a[href*="/status/"]');
  assert.ok(recycledStatus);
  recycledStatus.setAttribute('href', `/sample_org/status/${BigInt(candidate(last).tweetId) + 1000n}`);

  h.intersection([first]);
  h.scroll(100);
  await h.render();
  assert.deepEqual(h.calls, ids([first, duplicate]));
  assertTranslated(duplicate);
  assert.equal(recycled.querySelector('[data-xat-root]'), null);
  h.intersection([duplicate], [first]);
  await h.render();
  assert.deepEqual(h.calls, ids([first, duplicate, last]));
  assertTranslated(last);
});

test('visibility checks the new tweet ID when a standby article is recycled', async (t) => {
  const { area, rows, reads } = testStorage();
  const h = createHarness({ initialBatchSize: 2, persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const [first, tail, recycled] = h.append(3);
  h.controller.start();
  await h.render();
  assert.equal(h.controller.getState().standbyCount, 1);
  const status = recycled.querySelector('time')?.closest('a[href*="/status/"]');
  assert.ok(status);
  status.setAttribute('href', `/sample_org/status/${BigInt(candidate(recycled).tweetId) + 1000n}`);
  const entry = cacheEntry(recycled);
  const key = makeCacheKey(entry.tweetId);
  rows.set(key, entry);

  h.scroll(400);
  h.intersection([recycled]);
  await h.render();
  assert.deepEqual(reads.filter(Array.isArray).at(-1), [key]);
  assertTranslated(recycled);
  assert.deepEqual(h.calls, ids([first, tail]));
  assert.equal(h.controller.getState().currentBatchUsed, 2);
});

test('unlocking an empty standby defers opening, and lazy posts use the hot-updated next size', async (t) => {
  const h = createHarness({ initialBatchSize: 8 });
  t.after(h.controller.stop);
  const first = h.append(8);
  await h.controller.bootstrap();
  await h.render();
  h.scroll(350);
  h.intersection([first[5]]);
  h.change({ [BATCH_SIZE]: { newValue: 5 } });
  assert.equal(h.controller.getState().currentBatchLimit, 8);
  assert.equal(h.controller.getState().currentBatchUsed, 8);
  const lazy = h.append(8);
  h.scan();
  await h.render();
  assert.deepEqual(h.calls, [...ids(first), ...ids(lazy.slice(0, 5))]);
  assert.equal(h.controller.getState().currentBatchLimit, 5);
  assert.equal(h.controller.getState().currentBatchUsed, 5);
  assert.equal(h.controller.getState().standbyCount, 3);
});

test('a running 8-to-5 change leaves all eight current members and wakes five in the next batch', async (t) => {
  const h = createHarness({ initialBatchSize: 8 });
  t.after(h.controller.stop);
  const posts = h.append(17);
  await h.controller.bootstrap();
  h.change({ [BATCH_SIZE]: { newValue: 5 } });
  assert.equal(h.controller.getState().batchSize, 5);
  assert.equal(h.controller.getState().currentBatchLimit, 8);
  assert.equal(h.controller.getState().currentBatchUsed, 8);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 8)));
  h.scroll(350);
  h.intersection([posts[5]]);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 13)));
  assert.equal(h.controller.getState().currentBatchLimit, 5);
  assert.equal(h.controller.getState().currentBatchUsed, 5);
  assert.equal(h.controller.getState().standbyCount, 4);
});

test('a five-post continuation preserves all 60 live tasks from the first batch', async (t) => {
  const releaseFirst = deferred<void>();
  const h = createHarness({
    initialBatchSize: 60,
    async translate(tweetId) {
      h.calls.push(tweetId);
      if (h.calls.length === 1) await releaseFirst.promise;
      return parseNativeTranslationResponse(tweetId, nativeResponse);
    },
  });
  t.after(h.controller.stop);
  const posts = h.append(66);
  await h.controller.bootstrap();
  assert.deepEqual(h.calls, ids(posts.slice(0, 1)));
  assert.equal(h.controller.getState().pendingTargetCount, 60);
  h.change({ [BATCH_SIZE]: { newValue: 5 } });
  h.scroll(400);
  h.intersection([posts[56]]);
  assert.equal(h.controller.getState().pendingTargetCount, 65);
  assert.equal(h.controller.getState().currentBatchLimit, 5);
  assert.equal(h.controller.getState().currentBatchUsed, 5);
  releaseFirst.resolve();
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 65)));
  assertTranslated(...posts.slice(0, 65));
  assert.equal(posts[65].querySelector('[data-xat-root]'), null);
});

test('an automatic batch of 60 survives the old pending cap and an explicit cap is respected', async (t) => {
  const h = createHarness({ initialBatchSize: 60 });
  t.after(h.controller.stop);
  const posts = h.append(63);
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 60)));
  assertTranslated(...posts.slice(0, 60));
  assert.equal(h.controller.getState().standbyCount, 3);

  const fixed = createHarness({ initialBatchSize: 60, maxPendingQueue: 2 });
  t.after(fixed.controller.stop);
  const fixedPosts = fixed.append(5);
  fixed.controller.start();
  await fixed.render();
  assert.deepEqual(fixed.calls, ids([fixedPosts[0], ...fixedPosts.slice(3)]));
  assert.equal(fixedPosts[1].querySelector('[data-xat-root]'), null);
  assert.equal(fixedPosts[2].querySelector('[data-xat-root]'), null);
});

test('a reading SPA route resets batches, keeps prior observations and allows a full reset on toggle', async (t) => {
  const h = createHarness({ initialBatchSize: 2 });
  t.after(h.controller.stop);
  const initial = h.append(3);
  await h.controller.bootstrap();
  await h.render();
  assert.deepEqual(h.calls, ids(initial.slice(0, 2)));
  const next = h.append(3);
  h.navigate('/sample_org');
  await h.render();
  assert.deepEqual([...h.observers[1].observed], next);
  h.observers[0].emit([{ target: initial[2], isIntersecting: true }]);
  assert.deepEqual(h.calls, ids([...initial.slice(0, 2), ...next.slice(0, 2)]));
  assert.equal(h.controller.getState().standbyCount, 1);
  assert.equal(initial[2].querySelector('[data-xat-root]'), null);
  h.change({ [ENABLED]: { newValue: false } });
  assert.equal(h.controller.getState().currentBatchUsed, 0);
  assert.equal(h.controller.getState().standbyCount, 0);
  assert.equal(h.doc.querySelector('[data-xat-root]'), null);
  h.change({ [ENABLED]: { newValue: true } });
  await h.render();
  assert.deepEqual([...h.observers[2].observed], [...initial, ...next]);
  assert.deepEqual(h.calls, ids([...initial.slice(0, 2), ...next.slice(0, 2), initial[2], next[2]]));
  assert.equal(h.controller.getState().currentBatchUsed, 2);
  assert.equal(h.controller.getState().standbyCount, 0);
  assertTranslated(...initial, ...next);
});

test('manual retry of a failed post carried over from the previous route costs no new quota', async (t) => {
  let fail = true;
  const h = createHarness({
    initialBatchSize: 1,
    async translate(tweetId) {
      h.calls.push(tweetId);
      return fail ? errResult('NETWORK_ERROR', 'fixture request failed') : parseNativeTranslationResponse(tweetId, nativeResponse);
    },
  });
  t.after(h.controller.stop);
  const [old] = h.append(1);
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, ids([old]));
  h.navigate('/sample_org');
  assert.equal(h.controller.getState().currentBatchUsed, 0);
  fail = false;
  const retry = old.querySelector<HTMLButtonElement>('button[data-xat-retry]');
  assert.ok(retry);
  retry.click();
  await h.render();
  assertTranslated(old);
  assert.equal(h.controller.getState().currentBatchUsed, 0);
  const next = h.append(2);
  h.scan();
  await h.render();
  assert.deepEqual(h.calls, ids([old, old, next[0]]));
  assertTranslated(next[0]);
  assert.equal(h.controller.getState().standbyCount, 1);
});

test('a fresh route does not wait for an obsolete scan or commit its late result', async (t) => {
  const { area } = testStorage();
  const cache = createPersistentTranslationCache({ area, now });
  const obsoleteRead = deferred<Map<string, TranslationCacheEntry>>();
  const scans: string[][] = [];
  const h = createHarness({ initialBatchSize: 2, persistentCache: {
    ...cache,
    getMany(requests) {
      scans.push(requests.map(({ tweetId }) => tweetId));
      return scans.length === 1 ? obsoleteRead.promise : cache.getMany(requests);
    },
  } });
  t.after(h.controller.stop);
  const old = h.append(2);
  h.controller.start();
  const oldLater = h.append(1);
  h.scan();
  const next = h.append(3);
  h.navigate('/sample_org');
  await h.render();
  assert.deepEqual(scans, [ids(old), ids(next)]);
  assert.deepEqual(h.calls, ids(next.slice(0, 2)));
  const delayedHit = cacheEntry(old[0]);
  obsoleteRead.resolve(new Map([[delayedHit.tweetId, delayedHit]]));
  await h.render();
  assert.deepEqual(scans, [ids(old), ids(next)]);
  assert.deepEqual(h.calls, ids(next.slice(0, 2)));
  assert.ok([...old, ...oldLater].every((article) => article.querySelector('[data-xat-root]') === null));
  assert.equal(h.controller.getState().cacheSize, 2);
  assert.equal(h.controller.getState().standbyCount, 1);
});

test('bootstrap applies each valid key independently, redacts failed reads and handles a combined event in order', async (t) => {
  await t.test('an enabled change does not mask the earliest batch size read', async (subtest) => {
    const enabled = deferred<boolean>();
    const size = deferred<number>();
    const h = createHarness({ readEnabledFn: () => enabled.promise, readBatchSizeFn: () => size.promise });
    subtest.after(h.controller.stop);
    const boot = h.controller.bootstrap();
    h.change({ [ENABLED]: { newValue: false } });
    size.resolve(7);
    await settle();
    assert.equal(h.controller.getState().batchSize, 7);
    enabled.resolve(true);
    await boot;
    assert.equal(h.controller.getState().isEnabled, false);
    assert.equal(h.controller.getState().currentBatchLimit, 7);
  });

  await t.test('a batch size change survives a stale read and does not mask the enabled read', async (subtest) => {
    const size = deferred<number>();
    const h = createHarness({ readBatchSizeFn: () => size.promise });
    subtest.after(h.controller.stop);
    const posts = h.append(5);
    const boot = h.controller.bootstrap();
    h.change({ [BATCH_SIZE]: { newValue: 3 } });
    size.resolve(20);
    await boot;
    await h.render();
    assert.equal(h.controller.getState().isEnabled, true);
    assert.equal(h.controller.getState().currentBatchLimit, 3);
    assert.deepEqual(h.calls, ids(posts.slice(0, 3)));
  });

  await t.test('invalid, missing and nonlocal updates do not block a valid initial batch size', async (subtest) => {
    const size = deferred<number>();
    const h = createHarness({ readBatchSizeFn: () => size.promise });
    subtest.after(h.controller.stop);
    const boot = h.controller.bootstrap();
    for (const newValue of [...invalidBatchSizes, '5']) h.change({ [BATCH_SIZE]: { newValue } });
    h.change({ [BATCH_SIZE]: { newValue: 12 } }, 'sync');
    assert.equal(h.controller.getState().batchSize, 20);
    size.resolve(6);
    await boot;
    assert.equal(h.controller.getState().currentBatchLimit, 6);
    h.change({ [BATCH_SIZE]: {} });
    assert.equal(h.controller.getState().batchSize, 6);
  });

  for (const timing of ['synchronous', 'asynchronous']) {
    await t.test(`a ${timing} read failure falls back to 20 and emits only the error name`, async (subtest) => {
      const h = createHarness({
        initialBatchSize: 9,
        readBatchSizeFn: () => {
          const failure = new TypeError('token=PRIVATE');
          if (timing === 'synchronous') throw failure;
          return Promise.reject(failure);
        },
      });
      subtest.after(h.controller.stop);
      await h.controller.bootstrap();
      assert.equal(h.controller.getState().isEnabled, true);
      assert.equal(h.controller.getState().currentBatchLimit, 20);
      assert.deepEqual(h.warnings, [{ errorName: 'TypeError' }]);
    });
  }

  await t.test('a combined settings event applies batch size before the first scan', async (subtest) => {
    const size = deferred<number>();
    const h = createHarness({ readEnabledFn: async () => false, readBatchSizeFn: () => size.promise });
    subtest.after(h.controller.stop);
    const posts = h.append(6);
    const boot = h.controller.bootstrap();
    h.change({ [ENABLED]: { newValue: true }, [BATCH_SIZE]: { newValue: 4 } });
    assert.equal(h.controller.getState().currentBatchUsed, 4);
    size.resolve(20);
    await boot;
    await h.render();
    assert.equal(h.controller.getState().currentBatchLimit, 4);
    assert.deepEqual(h.calls, ids(posts.slice(0, 4)));
  });
});

test('settings reads time out and a stalled batch size lets bootstrap start with 20', async (t) => {
  assert.equal(DEFAULT_STORAGE_READ_TIMEOUT_MS, 3_000);
  const { area } = testStorage();
  const get = area.get;
  area.get = (key) => key === BATCH_SIZE ? new Promise(() => {}) : get(key);
  const h = createHarness({ readBatchSizeFn: () => readBatchSize(area, 15) });
  t.after(h.controller.stop);
  const posts = h.append(22);
  const boot = h.controller.bootstrap();
  assert.equal(h.controller.getState().isEnabled, false);
  assert.deepEqual(h.calls, []);
  await boot;
  await h.render();
  assert.equal(h.controller.getState().isEnabled, true);
  assert.equal(h.controller.getState().currentBatchLimit, 20);
  assert.deepEqual(h.calls, ids(posts.slice(0, 20)));
  assert.deepEqual(h.warnings, [{ errorName: 'TimeoutError' }]);
  area.get = () => new Promise(() => {});
  await assert.rejects(readEnabled(area, 10), { name: 'TimeoutError' });
});

for (const turnOff of [false, true]) {
  test(`early enable waits for the saved size${turnOff ? ' and a later disable cancels startup' : ' before admitting its first three posts'}`, async (t) => {
    const { area } = testStorage({ [BATCH_SIZE]: 3 });
    const batchRead = deferred<void>();
    const get = area.get;
    area.get = async (keys) => {
      await batchRead.promise;
      return get(keys);
    };
    const h = createHarness({ readEnabledFn: async () => false, readBatchSizeFn: () => readBatchSize(area) });
    t.after(h.controller.stop);
    const posts = h.append(6);
    const boot = h.controller.bootstrap();
    h.change({ [ENABLED]: { newValue: true } });
    await settle();
    assert.equal(h.controller.getState().isEnabled, false);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.deepEqual(h.calls, []);
    if (turnOff) h.change({ [ENABLED]: { newValue: false } });
    batchRead.resolve();
    await boot;
    await h.render();
    assert.equal(h.controller.getState().isEnabled, !turnOff);
    assert.equal(h.controller.getState().currentBatchLimit, 3);
    assert.equal(h.controller.getState().currentBatchUsed, turnOff ? 0 : 3);
    assert.deepEqual(h.calls, turnOff ? [] : ids(posts.slice(0, 3)));
  });
}

test('first-batch scroll releases visible standby suppressed while the initial cache read was in flight', async (t) => {
  const { area, reads } = testStorage();
  const releaseInitialRead = deferred<void>();
  const get = area.get;
  area.get = async (keys) => {
    const records = await get(keys);
    if (Array.isArray(keys) && reads.filter(Array.isArray).length === 1) await releaseInitialRead.promise;
    return records;
  };
  const h = createHarness({ persistentCache: createPersistentTranslationCache({ area, now }) });
  t.after(h.controller.stop);
  const posts = h.append(25);
  const tail = posts.slice(16, 20);
  h.controller.start();
  h.scroll(400);
  h.intersection([posts[22]], tail);
  await h.render();
  assert.deepEqual(h.calls, []);
  assert.ok(tail.every((article) => article.isConnected));

  releaseInitialRead.resolve();
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 20)));
  assert.equal(h.controller.getState().standbyCount, 5);
  h.scroll(400);
  h.scroll(399);
  await h.render();
  assert.deepEqual(h.calls, ids(posts.slice(0, 20)));
  assert.equal(posts[22].querySelector('[data-xat-root]'), null);

  h.scroll(405);
  await h.render();
  assert.deepEqual(h.calls, ids(posts));
  assertTranslated(...posts.slice(20));
  assert.equal(h.controller.getState().currentBatchUsed, 5);
  assert.equal(h.controller.getState().standbyCount, 0);
});

test('a stalled batch size write times out and releases the following background save', { timeout: 6_000 }, async () => {
  const { area, rows, writes } = testStorage({ [BATCH_SIZE]: 5 });
  const set = area.set;
  area.set = (items) => items[BATCH_SIZE] === 8 ? new Promise(() => {}) : set(items);

  await assert.rejects(writeBatchSize(8, area, 15), { name: 'TimeoutError' });
  assert.equal(rows.get(BATCH_SIZE), 5);

  const stalled = handleMessage({ type: 'SET_BATCH_SIZE', batchSize: 8 }, area);
  const following = handleMessage({ type: 'SET_BATCH_SIZE', batchSize: 9 }, area);
  await settle();
  assert.deepEqual(writes, []);
  assert.deepEqual(await stalled, { ok: false, error: 'TimeoutError' });
  assert.deepEqual(await following, { ok: true, batchSize: 9 });
  assert.deepEqual(writes, [{ [BATCH_SIZE]: 9 }]);
  assert.equal(rows.get(BATCH_SIZE), 9);
});

test('retry on a full queue preserves every waiting automatic translation', async (t) => {
  const releaseActive = deferred<void>();
  const h = createHarness({
    initialBatchSize: 50,
    async translate(tweetId) {
      h.calls.push(tweetId);
      if (h.calls.length <= 2) return errResult('NETWORK_ERROR', 'fixture request failed');
      if (h.calls.length === 3) await releaseActive.promise;
      return parseNativeTranslationResponse(tweetId, nativeResponse);
    },
  });
  t.after(h.controller.stop);
  const failed = h.append(2);
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, ids(failed));
  const retryButtons = failed.map((article) => article.querySelector<HTMLButtonElement>('button[data-xat-retry]'));
  assert.ok(retryButtons[0] && retryButtons[1]);

  const automatic = h.append(50);
  h.navigate('/sample_org');
  assert.equal(h.controller.getState().pendingTargetCount, 50);
  assert.deepEqual(h.calls, ids([...failed, automatic[0]]));
  retryButtons[0].click();
  // One active translation and all 50 waiting slots are now in use.
  assert.equal(h.controller.getState().pendingTargetCount, 51);
  retryButtons[1].click();
  assert.equal(h.controller.getState().pendingTargetCount, 52);
  assert.ok(automatic[1].querySelector('[data-xat-state="loading"]'));
  assert.equal(h.controller.getState().currentBatchUsed, 50);

  releaseActive.resolve();
  await h.render();
  assert.deepEqual(h.calls, ids([...failed, ...automatic, ...failed]));
  assertTranslated(...automatic, ...failed);
});

const popupDir = resolve(import.meta.dirname, '../src/popup');
const popupHtml = readFileSync(resolve(popupDir, 'popup.html'), 'utf8');
const popupCss = readFileSync(resolve(popupDir, 'popup.css'), 'utf8');
const popupSource = readFileSync(resolve(popupDir, 'index.ts'), 'utf8');

async function loadPopupModule() {
  return import('../src/popup/index.ts');
}

function createPopupDom() {
  const { document, Event: DomEvent } = parseHTML(popupHtml);
  const doc = document as unknown as Document;
  const toggle = doc.getElementById('master-toggle') as HTMLInputElement | null;
  const status = doc.getElementById('status-text');
  const batchInput = doc.getElementById('batch-size-input') as HTMLInputElement | null;
  const batchFeedback = doc.getElementById('batch-size-feedback');
  assert.ok(toggle && status && batchInput && batchFeedback);

  function emitInput(value: string, options: { isComposing?: boolean } = {}): void {
    batchInput!.value = value;
    const event = new DomEvent('input', { bubbles: true }) as unknown as Event;
    if (options.isComposing) {
      Object.defineProperty(event, 'isComposing', { value: true });
    }
    batchInput!.dispatchEvent(event);
  }

  function emitCompositionEnd(value: string): void {
    batchInput!.value = value;
    const event = new DomEvent('compositionend', { bubbles: true }) as unknown as Event;
    batchInput!.dispatchEvent(event);
  }

  function emitToggle(checked: boolean): void {
    toggle!.checked = checked;
    const event = new DomEvent('change', { bubbles: true }) as unknown as Event;
    toggle!.dispatchEvent(event);
  }

  function emitBlur(): void {
    const event = new DomEvent('blur') as unknown as Event;
    batchInput!.dispatchEvent(event);
  }

  return { doc, toggle, status, batchInput, batchFeedback, emitInput, emitCompositionEnd, emitToggle, emitBlur };
}

test('popup DOM contains only master toggle, batch size and offline language packs without forbidden controls or external URLs', async () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof (globalThis as { chrome?: unknown }).chrome, 'undefined');
  const { initPopup } = await loadPopupModule();
  assert.equal(typeof initPopup, 'function');

  const { doc, toggle, status, batchInput, batchFeedback } = createPopupDom();
  const shell = doc.querySelector('section#ext-shell.ext-shell');
  assert.ok(shell);
  const main = doc.querySelector('main#main-panel.main-panel');
  assert.ok(main);
  const tabs = [...doc.querySelectorAll('[role="tab"]')];
  assert.deepEqual(tabs.map((el) => el.id), ['tab-general', 'tab-models']);
  const panels = [...doc.querySelectorAll('[role="tabpanel"]')];
  assert.deepEqual(panels.map((el) => el.id), ['panel-general', 'panel-models']);
  assert.equal(panels[1].getAttribute('hidden'), 'until-found');
  assert.ok(doc.querySelector('section.offline-pack-section'));
  assert.ok(doc.querySelector('section#openai-section.openai-section'));

  const inputs = [...doc.querySelectorAll('input')];
  assert.deepEqual(
    inputs.map((el) => el.id),
    ['master-toggle', 'batch-size-input'],
  );
  assert.equal(toggle.getAttribute('type'), 'checkbox');
  assert.equal(toggle.getAttribute('role'), 'switch');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(batchInput.getAttribute('type'), 'text');
  assert.equal(batchInput.getAttribute('inputmode'), 'numeric');
  assert.equal(batchInput.getAttribute('autocomplete'), 'off');
  assert.equal(batchInput.getAttribute('spellcheck'), 'false');
  assert.equal(batchInput.getAttribute('aria-describedby'), 'batch-size-feedback');
  assert.equal(batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(batchFeedback.getAttribute('aria-live'), 'polite');

  const selects = [...doc.querySelectorAll('select')];
  assert.deepEqual(selects.map((el) => el.id), ['offline-lang-select']);
  const options = [...selects[0].querySelectorAll('option')];
  assert.deepEqual(options.map((el) => el.getAttribute('value')), ['en', 'ja', 'ko', 'fr', 'de', 'es', 'ru']);
  assert.equal(options[0].hasAttribute('selected'), true);
  const buttons = [...doc.querySelectorAll('button')];
  assert.deepEqual(buttons.map((el) => el.id), [
    'tab-general',
    'tab-models',
    'batch-dec-btn',
    'batch-inc-btn',
    'goto-models-btn',
    'offline-download-btn',
    'theme-btn-system',
    'theme-btn-light',
    'theme-btn-dark',
    'empty-add-btn',
    'add-model-btn',
  ]);
  assert.equal(doc.querySelectorAll('textarea, a[href]').length, 0);
  for (const content of [popupHtml, popupCss, popupSource]) {
    assert.equal(/https?:\/\//i.test(content), false);
  }
  assert.equal(/\binnerHTML\b/.test(popupSource), false);
  assert.equal(
    /清空缓存|缓存时长|翻译源|双语|目标语言|提示词|黑白名单|费用|设置页|options_page|大模型重翻/i.test(popupHtml),
    false,
  );
  assert.equal(/保存/.test(popupHtml.replace('仅保存在本机', '')), false);
});

test('popup disables controls while loading, then echoes default 20 and persisted values safely', async () => {
  const { initPopup } = await loadPopupModule();

  const enabledDef = deferred<{ ok: true; enabled: boolean }>();
  const batchDef = deferred<{ ok: true; batchSize: number }>();
  const sent: string[] = [];
  const dom = createPopupDom();
  const loading = initPopup({
    doc: dom.doc,
    sendMessage(message) {
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: null, profiles: [] } });
      }
      if (message.type === 'GET_THEME') {
        return Promise.resolve({ ok: true, theme: 'system' });
      }
      sent.push(message.type);
      return message.type === 'GET_ENABLED' ? enabledDef.promise : batchDef.promise;
    },
  });
  assert.equal(dom.toggle.disabled, true);
  assert.equal(dom.batchInput.disabled, true);
  assert.deepEqual(sent, ['GET_ENABLED', 'GET_BATCH_SIZE']);

  enabledDef.resolve({ ok: true, enabled: true });
  batchDef.resolve({ ok: true, batchSize: DEFAULT_BATCH_SIZE });
  await loading;
  assert.equal(dom.toggle.disabled, false);
  assert.equal(dom.batchInput.disabled, false);
  assert.equal(dom.toggle.checked, true);
  assert.equal(dom.batchInput.value, '20');
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '当前生效：每批最多 20 条（对后续新批次生效）');

  const { area } = testStorage({ [ENABLED]: false, [BATCH_SIZE]: 12 });
  const persistedDom = createPopupDom();
  await initPopup({
    doc: persistedDom.doc,
    sendMessage: (message) => handleMessage(message, area),
  });
  assert.equal(persistedDom.toggle.checked, false);
  assert.equal(persistedDom.status.textContent, '已暂停（页面已还原原文）');
  assert.equal(persistedDom.batchInput.value, '12');
  assert.equal(persistedDom.batchFeedback.textContent, '当前生效：每批最多 12 条（对后续新批次生效）');

  const fallbackDom = createPopupDom();
  await initPopup({
    doc: fallbackDom.doc,
    sendMessage: async () => null,
    readEnabledFn: async () => false,
    readBatchSizeFn: async () => 35,
  });
  assert.equal(fallbackDom.toggle.checked, false);
  assert.equal(fallbackDom.batchInput.value, '35');

  let fallbackReadCalls = 0;
  const rejectedDom = createPopupDom();
  await initPopup({
    doc: rejectedDom.doc,
    sendMessage: async () => ({ ok: false, error: 'TypeError' }),
    readEnabledFn: async () => { fallbackReadCalls += 1; return false; },
    readBatchSizeFn: async () => { fallbackReadCalls += 1; return 99; },
  });
  assert.equal(fallbackReadCalls, 2);
  assert.equal(rejectedDom.toggle.checked, false);
  assert.equal(rejectedDom.status.textContent, '已暂停（页面已还原原文）');
  assert.equal(rejectedDom.batchInput.value, '99');
  assert.equal(rejectedDom.batchFeedback.classList.contains('is-error'), false);
  assert.equal(rejectedDom.batchFeedback.textContent, '当前生效：每批最多 99 条（对后续新批次生效）');

  const writeAfterReadFailure: number[] = [];
  const throwingDom = createPopupDom();
  await initPopup({
    doc: throwingDom.doc,
    async sendMessage(message) {
      if (message.type === 'SET_BATCH_SIZE') {
        writeAfterReadFailure.push(message.batchSize);
        return { ok: true, batchSize: message.batchSize };
      }
      return { ok: false, error: 'StorageError' };
    },
    readEnabledFn: async () => { throw new Error('enabled read down'); },
    readBatchSizeFn: async () => { throw new Error('storage down'); },
  });
  assert.equal(throwingDom.toggle.disabled, false);
  assert.equal(throwingDom.batchInput.disabled, false);
  assert.equal(throwingDom.status.textContent, '读取开关状态失败，请重试切换');
  assert.equal(throwingDom.batchInput.value, '');
  assert.equal(throwingDom.batchFeedback.classList.contains('is-error'), true);
  assert.equal(throwingDom.batchFeedback.textContent, '读取当前配置失败，可输入新正整数保存');

  throwingDom.emitInput('0');
  await settle();
  assert.equal(throwingDom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.doesNotMatch(String(throwingDom.batchFeedback.textContent), /沿用 20 条/);

  throwingDom.emitInput('20');
  await settle();
  assert.deepEqual(writeAfterReadFailure, [20]);
  assert.equal(throwingDom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(throwingDom.batchFeedback.classList.contains('is-error'), false);
  assert.equal(throwingDom.batchFeedback.textContent, '已保存：每批最多 20 条（对后续新批次生效）');

  throwingDom.emitInput('20');
  await settle();
  assert.deepEqual(writeAfterReadFailure, [20]);
  assert.equal(throwingDom.batchFeedback.textContent, '当前生效：每批最多 20 条（对后续新批次生效）');
});

test('popup rejects invalid batch sizes with clear Chinese errors, zero writes and preserves stored value', async () => {
  const { initPopup } = await loadPopupModule();
  const { area, writes } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 12 });
  const setMessages: number[] = [];
  let fallbackWriteCalls = 0;

  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    async sendMessage(message) {
      if (message.type === 'SET_BATCH_SIZE') setMessages.push(message.batchSize);
      return handleMessage(message, area);
    },
    writeBatchSizeFn: async (batchSize) => {
      fallbackWriteCalls += 1;
      await writeBatchSize(batchSize, area);
    },
  });

  const cases: Array<{ raw: string; expected: string }> = [
    { raw: '', expected: '请输入大于 0 的整数，当前仍沿用 12 条' },
    { raw: '9007199254740992', expected: '数值过大，请输入安全范围内的正整数，当前仍沿用 12 条' },
    ...['0', '-5', '1.5', '1e3', '+10', '01', ' 20 ', 'abc', '20a'].map((raw) => ({
      raw,
      expected: '仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 12 条',
    })),
  ];

  for (const { raw, expected } of cases) {
    dom.emitInput(raw);
    await settle();
    assert.equal(dom.batchInput.value, raw);
    assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
    assert.equal(dom.batchInput.classList.contains('is-invalid'), true);
    assert.equal(dom.batchFeedback.classList.contains('is-error'), true);
    assert.equal(dom.batchFeedback.textContent, expected);
  }

  dom.emitBlur();
  assert.equal(dom.batchInput.value, '20a');
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(setMessages, []);
  assert.equal(fallbackWriteCalls, 0);
  assert.deepEqual(writes, []);

  const reopened = createPopupDom();
  await initPopup({
    doc: reopened.doc,
    sendMessage: (message) => handleMessage(message, area),
  });
  assert.equal(reopened.batchInput.value, '12');
  assert.equal(reopened.batchInput.getAttribute('aria-invalid'), 'false');
});

test('popup saves valid positive integers immediately, skips unchanged writes and wires master toggle', async () => {
  const { initPopup } = await loadPopupModule();
  const { area, rows, writes } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 20 });
  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    sendMessage: (message) => handleMessage(message, area),
  });

  for (const next of [8, 60]) {
    dom.emitInput(String(next));
    await settle();
    assert.equal(rows.get(BATCH_SIZE), next);
    assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
    assert.equal(dom.batchInput.classList.contains('is-invalid'), false);
    assert.equal(dom.batchFeedback.classList.contains('is-error'), false);
    assert.equal(dom.batchFeedback.textContent, `已保存：每批最多 ${next} 条（对后续新批次生效）`);
  }

  const writeCountBeforeNoop = writes.length;
  dom.emitInput('60');
  await settle();
  assert.equal(writes.length, writeCountBeforeNoop);
  assert.equal(dom.batchFeedback.textContent, '当前生效：每批最多 60 条（对后续新批次生效）');

  dom.emitToggle(false);
  await settle();
  assert.equal(rows.get(ENABLED), false);
  assert.equal(dom.toggle.checked, false);
  assert.equal(dom.toggle.disabled, false);
  assert.equal(dom.status.textContent, '已暂停（页面已还原原文）');

  const reopened = createPopupDom();
  await initPopup({
    doc: reopened.doc,
    sendMessage: (message) => handleMessage(message, area),
  });
  assert.equal(reopened.batchInput.value, '60');
  assert.equal(reopened.toggle.checked, false);

  const fallbackEnabledWrites: boolean[] = [];
  const nullSwDom = createPopupDom();
  await initPopup({
    doc: nullSwDom.doc,
    sendMessage: async () => null,
    readEnabledFn: async () => true,
    writeEnabledFn: async (enabled) => { fallbackEnabledWrites.push(enabled); },
    readBatchSizeFn: async () => 20,
  });
  nullSwDom.emitToggle(false);
  await settle();
  assert.deepEqual(fallbackEnabledWrites, [false]);
  assert.equal(nullSwDom.toggle.checked, false);

  const rejectedToggleWrites: boolean[] = [];
  const errSwDom = createPopupDom();
  await initPopup({
    doc: errSwDom.doc,
    sendMessage: async (message) => (
      message.type === 'SET_ENABLED'
        ? { ok: false, error: 'WRITE_DENIED' }
        : message.type === 'GET_ENABLED'
          ? { ok: true, enabled: true }
          : { ok: true, batchSize: 20 }
    ),
    writeEnabledFn: async (enabled) => { rejectedToggleWrites.push(enabled); },
  });
  errSwDom.emitToggle(false);
  await settle();
  assert.deepEqual(rejectedToggleWrites, []);
  assert.equal(errSwDom.toggle.checked, true);
  assert.equal(errSwDom.status.textContent, '保存失败，仍保持已开启');
  assert.doesNotMatch(String(errSwDom.status.textContent), /WRITE_DENIED/);

  const fallbackErrDom = createPopupDom();
  await initPopup({
    doc: fallbackErrDom.doc,
    sendMessage: async () => null,
    readEnabledFn: async () => false,
    writeEnabledFn: async () => { throw new Error('QUOTA_SECRET'); },
    readBatchSizeFn: async () => 20,
  });
  fallbackErrDom.emitToggle(true);
  await settle();
  assert.equal(fallbackErrDom.toggle.checked, false);
  assert.equal(fallbackErrDom.status.textContent, '保存失败，仍保持已暂停');
  assert.doesNotMatch(String(fallbackErrDom.status.textContent), /QUOTA_SECRET/);

  let allowUnknownToggle = false;
  const unknownToggleDom = createPopupDom();
  await initPopup({
    doc: unknownToggleDom.doc,
    sendMessage: async (message) => (
      message.type === 'SET_ENABLED'
        ? (allowUnknownToggle ? { ok: true, enabled: message.enabled } : { ok: false, error: 'SECRET_ERR' })
        : { ok: false, error: 'READ_ERR' }
    ),
    readEnabledFn: async () => { throw new Error('down'); },
    readBatchSizeFn: async () => 20,
  });
  assert.equal(unknownToggleDom.status.textContent, '读取开关状态失败，请重试切换');
  unknownToggleDom.emitToggle(false);
  await settle();
  assert.equal(unknownToggleDom.toggle.checked, true);
  assert.equal(unknownToggleDom.status.textContent, '保存失败，当前状态未知，请重试切换');
  assert.doesNotMatch(String(unknownToggleDom.status.textContent), /SECRET_ERR/);

  allowUnknownToggle = true;
  unknownToggleDom.emitToggle(false);
  await settle();
  assert.equal(unknownToggleDom.toggle.checked, false);
  assert.equal(unknownToggleDom.status.textContent, '已暂停（页面已还原原文）');
});

test('popup dispatches rapid SET_BATCH_SIZE messages immediately, ignores stale out-of-order acks and serializes null fallbacks', async () => {
  const { initPopup } = await loadPopupModule();
  const gates: Array<{ value: number; gate: ReturnType<typeof deferred<{ ok: true; batchSize: number } | { ok: false; error: string }>> }> = [];
  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'SET_BATCH_SIZE') {
        const gate = deferred<{ ok: true; batchSize: number } | { ok: false; error: string }>();
        gates.push({ value: message.batchSize, gate });
        return gate.promise;
      }
      return Promise.resolve({ ok: true, enabled: true });
    },
  });

  dom.emitInput('6');
  dom.emitInput('60');
  assert.deepEqual(gates.map((entry) => entry.value), [6, 60]);

  // 60 resolves before 6; late 6 must not roll back lastValidBatchSize or feedback.
  gates[1].gate.resolve({ ok: true, batchSize: 60 });
  await settle();
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 60 条（对后续新批次生效）');

  gates[0].gate.resolve({ ok: true, batchSize: 6 });
  await settle();
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 60 条（对后续新批次生效）');

  dom.emitInput('0');
  assert.equal(
    dom.batchFeedback.textContent,
    '仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 60 条',
  );

  // Returning to lastValidBatchSize (60) while 9 is in-flight still dispatches 60 immediately.
  dom.emitInput('9');
  dom.emitInput('60');
  assert.deepEqual(gates.map((entry) => entry.value), [6, 60, 9, 60]);
  gates[2].gate.resolve({ ok: true, batchSize: 9 });
  await settle();
  assert.notEqual(dom.batchFeedback.textContent, '已保存：每批最多 9 条（对后续新批次生效）');
  gates[3].gate.resolve({ ok: true, batchSize: 60 });
  await settle();
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 60 条（对后续新批次生效）');

  // If latest save fails before an earlier in-flight save commits, failure banner refreshes fallback count.
  dom.emitInput('12');
  dom.emitInput('99');
  gates[5].gate.resolve({ ok: false, error: 'ERR' });
  await settle();
  assert.equal(dom.batchFeedback.textContent, '保存失败，当前仍沿用 60 条');
  gates[4].gate.resolve({ ok: true, batchSize: 12 });
  await settle();
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchFeedback.textContent, '保存失败，当前仍沿用 12 条');

  // End-to-end with background handleMessage serializing immediate concurrent messages.
  const { area, rows } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 20 });
  const firstWriteGate = deferred<void>();
  const origSet = area.set;
  const persistedOrder: number[] = [];
  area.set = async (items) => {
    const val = items[BATCH_SIZE];
    if (val === 6) await firstWriteGate.promise;
    await origSet(items);
    if (typeof val === 'number') persistedOrder.push(val);
  };
  const bgDom = createPopupDom();
  await initPopup({
    doc: bgDom.doc,
    sendMessage: (message) => handleMessage(message, area),
  });
  bgDom.emitInput('6');
  bgDom.emitInput('60');
  firstWriteGate.resolve();
  await settle();
  assert.deepEqual(persistedOrder, [6, 60]);
  assert.equal(rows.get(BATCH_SIZE), 60);
  assert.equal(bgDom.batchFeedback.textContent, '已保存：每批最多 60 条（对后续新批次生效）');

  // SW unreachable (null) serializes local fallback writes and skips stale out-of-order null responses.
  const fallbackGates: Array<{ value: number; gate: ReturnType<typeof deferred<void>> }> = [];
  const fallbackCommitted: number[] = [];
  const fallbackDom = createPopupDom();
  await initPopup({
    doc: fallbackDom.doc,
    sendMessage: async () => null,
    readEnabledFn: async () => true,
    readBatchSizeFn: async () => 20,
    writeBatchSizeFn(batchSize) {
      const gate = deferred<void>();
      fallbackGates.push({ value: batchSize, gate });
      return gate.promise.then(() => { fallbackCommitted.push(batchSize); });
    },
  });
  fallbackDom.emitInput('1');
  await settle();
  assert.deepEqual(fallbackGates.map((entry) => entry.value), [1]);
  fallbackDom.emitInput('15');
  await settle();
  assert.deepEqual(fallbackGates.map((entry) => entry.value), [1]);
  fallbackDom.emitInput('25');
  await settle();
  assert.deepEqual(fallbackGates.map((entry) => entry.value), [1]);
  fallbackGates[0].gate.resolve();
  await settle();
  assert.deepEqual(fallbackGates.map((entry) => entry.value), [1, 25]);
  fallbackGates[1].gate.resolve();
  await settle();
  assert.deepEqual(fallbackCommitted, [1, 25]);
  assert.equal(fallbackDom.batchFeedback.textContent, '已保存：每批最多 25 条（对后续新批次生效）');

  const nullSendGates: Array<ReturnType<typeof deferred<null>>> = [];
  const outOfOrderWrites: number[] = [];
  const oooFallbackDom = createPopupDom();
  await initPopup({
    doc: oooFallbackDom.doc,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'GET_OPENAI_MODELS') {
        return Promise.resolve({ ok: true, openaiModels: { version: 2, activeId: null, profiles: [] } });
      }
      if (message.type === 'GET_THEME') {
        return Promise.resolve({ ok: true, theme: 'system' });
      }
      const gate = deferred<null>();
      nullSendGates.push(gate);
      return gate.promise;
    },
    async writeBatchSizeFn(batchSize) { outOfOrderWrites.push(batchSize); },
  });
  oooFallbackDom.emitInput('1');
  oooFallbackDom.emitInput('15');
  nullSendGates[1].resolve(null);
  await settle();
  nullSendGates[0].resolve(null);
  await settle();
  assert.deepEqual(outOfOrderWrites, [15]);
  assert.equal(oooFallbackDom.batchFeedback.textContent, '已保存：每批最多 15 条（对后续新批次生效）');
});

test('popup preserves error styling and refreshes fallback number when an in-flight save completes after invalid input', async () => {
  const { initPopup } = await loadPopupModule();
  const inFlight = deferred<{ ok: true; batchSize: number }>();
  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    sendMessage(message) {
      if (message.type === 'GET_ENABLED') return Promise.resolve({ ok: true, enabled: true });
      if (message.type === 'GET_BATCH_SIZE') return Promise.resolve({ ok: true, batchSize: 20 });
      if (message.type === 'SET_BATCH_SIZE') return inFlight.promise;
      return Promise.resolve({ ok: true, enabled: true });
    },
  });

  dom.emitInput('1');
  await settle();
  dom.emitInput('0');
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchInput.classList.contains('is-invalid'), true);
  assert.equal(dom.batchFeedback.classList.contains('is-error'), true);
  assert.equal(
    dom.batchFeedback.textContent,
    '仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 20 条',
  );

  inFlight.resolve({ ok: true, batchSize: 1 });
  await settle();
  assert.equal(dom.batchInput.value, '0');
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchInput.classList.contains('is-invalid'), true);
  assert.equal(dom.batchFeedback.classList.contains('is-error'), true);
  assert.equal(
    dom.batchFeedback.textContent,
    '仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 1 条',
  );
});

test('popup does not fallback on explicit error responses, redacts raw error codes, falls back on null and recovers after throws', async () => {
  const { initPopup } = await loadPopupModule();
  const { area } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 20 });
  const fallbackWrites: number[] = [];
  let mode: 'reject-response' | 'null-ok' | 'null-throw' | 'send-throw' = 'reject-response';

  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    async sendMessage(message) {
      if (message.type === 'GET_ENABLED') return { ok: true, enabled: true };
      if (message.type === 'GET_BATCH_SIZE') return { ok: true, batchSize: 20 };
      if (message.type === 'SET_BATCH_SIZE') {
        if (mode === 'reject-response') return { ok: false, error: 'INVALID_BATCH_SIZE' };
        if (mode === 'send-throw') throw new Error('RAW_INTERNAL_TOKEN');
        return null;
      }
      return { ok: true, enabled: true };
    },
    async writeBatchSizeFn(batchSize) {
      if (mode === 'null-throw') throw new Error('QUOTA_SECRET');
      fallbackWrites.push(batchSize);
      await writeBatchSize(batchSize, area);
    },
  });

  dom.emitInput('8');
  await settle();
  assert.deepEqual(fallbackWrites, []);
  assert.equal(await readBatchSize(area), 20);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchInput.classList.contains('is-invalid'), true);
  assert.equal(dom.batchFeedback.classList.contains('is-error'), true);
  assert.equal(dom.batchFeedback.textContent, '保存失败，当前仍沿用 20 条');
  assert.doesNotMatch(String(dom.batchFeedback.textContent), /INVALID_BATCH_SIZE/);

  mode = 'null-ok';
  dom.emitInput('14');
  await settle();
  assert.deepEqual(fallbackWrites, [14]);
  assert.equal(await readBatchSize(area), 14);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 14 条（对后续新批次生效）');

  mode = 'null-throw';
  dom.emitInput('30');
  await settle();
  assert.equal(await readBatchSize(area), 14);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchFeedback.textContent, '保存失败，当前仍沿用 14 条');
  assert.doesNotMatch(String(dom.batchFeedback.textContent), /QUOTA_SECRET/);

  mode = 'null-ok';
  dom.emitInput('25');
  await settle();
  assert.deepEqual(fallbackWrites, [14, 25]);
  assert.equal(await readBatchSize(area), 25);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 25 条（对后续新批次生效）');

  mode = 'send-throw';
  dom.emitInput('40');
  await settle();
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(dom.batchFeedback.textContent, '保存失败，当前仍沿用 25 条');
  assert.doesNotMatch(String(dom.batchFeedback.textContent), /RAW_INTERNAL_TOKEN/);

  mode = 'null-ok';
  dom.emitInput('50');
  await settle();
  assert.equal(await readBatchSize(area), 50);
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 50 条（对后续新批次生效）');
});

test('popup skips IME composing input events and runs validation and save on compositionend', async () => {
  const { initPopup } = await loadPopupModule();
  const { area, rows, writes } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 20 });
  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    sendMessage: (message) => handleMessage(message, area),
  });

  dom.emitInput('abc', { isComposing: true });
  await settle();
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '当前生效：每批最多 20 条（对后续新批次生效）');
  assert.deepEqual(writes, []);

  dom.emitInput('18', { isComposing: true });
  await settle();
  assert.equal(rows.get(BATCH_SIZE), 20);
  assert.deepEqual(writes, []);

  dom.emitCompositionEnd('18');
  await settle();
  assert.equal(rows.get(BATCH_SIZE), 18);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 18 条（对后续新批次生效）');

  const writesBeforeInvalid = writes.length;
  dom.emitInput('0', { isComposing: true });
  await settle();
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');

  dom.emitCompositionEnd('0');
  await settle();
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'true');
  assert.equal(
    dom.batchFeedback.textContent,
    '仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 18 条',
  );
  assert.equal(writes.length, writesBeforeInvalid);
});

test('popup never runs local fallback write for a stale seq after a newer valid SET_BATCH_SIZE was dispatched (G21)', async () => {
  const { initPopup } = await loadPopupModule();
  const { area, rows } = testStorage({ [ENABLED]: true, [BATCH_SIZE]: 20 });
  const firstSend = deferred<null>();
  const secondSend = deferred<void>();
  const fallbackWrites: number[] = [];

  const dom = createPopupDom();
  await initPopup({
    doc: dom.doc,
    async sendMessage(message) {
      if (message.type === 'SET_BATCH_SIZE' && message.batchSize === 6) {
        return firstSend.promise;
      }
      if (message.type === 'SET_BATCH_SIZE' && message.batchSize === 60) {
        await secondSend.promise;
        return handleMessage(message, area);
      }
      return handleMessage(message, area);
    },
    async writeBatchSizeFn(batchSize) {
      fallbackWrites.push(batchSize);
      await writeBatchSize(batchSize, area);
    },
  });

  dom.emitInput('6');
  dom.emitInput('60');

  // seq=1 (6) disconnects and returns null before seq=2 (60) completes (latestCommittedSeq is still 0).
  firstSend.resolve(null);
  await settle();
  assert.deepEqual(fallbackWrites, []);
  assert.equal(rows.get(BATCH_SIZE), 20);
  assert.equal(dom.batchFeedback.textContent, '保存中…');

  // seq=2 (60) succeeds through background storage serialization.
  secondSend.resolve();
  await settle();
  assert.deepEqual(fallbackWrites, []);
  assert.equal(rows.get(BATCH_SIZE), 60);
  assert.equal(dom.batchInput.getAttribute('aria-invalid'), 'false');
  assert.equal(dom.batchFeedback.textContent, '已保存：每批最多 60 条（对后续新批次生效）');
});
