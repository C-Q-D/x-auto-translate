import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { registerBackgroundListeners } from '../src/background/index.ts';
import type { AlarmLike, BackgroundDeps } from '../src/background/index.ts';
import { extractFeedCandidate, isTruncatedFoldedArticle } from '../src/content/extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText } from '../src/content/format-guard.ts';
import { createContentController } from '../src/content/index.ts';
import { parseNativeTranslationResponse } from '../src/content/x-native-adapter.ts';
import {
  CACHE_SCHEMA_VERSION,
  buildSourceFingerprint,
  computeSourceHash,
  createPersistentTranslationCache,
  isSourceCompatible,
  isValidCacheEntry,
  makeCacheKey,
} from '../src/shared/cache.ts';
import type { SourceFingerprint, TranslationCacheEntry, TranslationCacheStore } from '../src/shared/cache.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const fixtureDir = resolve(import.meta.dirname, 'fixtures/x-dom');
const nativeResponse: unknown = JSON.parse(
  readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8'),
);
const articleSelector = 'article[data-testid="tweet"]';
const foldedMarker = '[data-testid="tweet-text-show-more-link"]';
const day = 86_400_000;
const startTime = 1_800_000_000_000;

function find<T extends Element = HTMLElement>(node: ParentNode, selector: string): T {
  const element = node.querySelector<T>(selector);
  assert.ok(element, selector);
  return element;
}

function getCandidate(article: Element) {
  const candidate = extractFeedCandidate(article);
  assert.ok(candidate);
  return candidate;
}

function sourceOf(article: Element): SourceFingerprint {
  const { textEl, isTruncated } = getCandidate(article);
  return buildSourceFingerprint(extractCanonicalSourceText(textEl), extractPlainComparableText(textEl), isTruncated);
}

function loadFixture(file: string): Document {
  const html = readFileSync(resolve(fixtureDir, file), 'utf8');
  const { document: doc } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return doc as unknown as Document;
}

function loadPost(file = 'foreign-plain-and-links.html') {
  const doc = loadFixture(file);
  const article = find(doc, articleSelector);
  return { doc, article, ...getCandidate(article) };
}

function nativeResult(tweetId: string) {
  const result = parseNativeTranslationResponse(tweetId, nativeResponse);
  assert.ok(result.ok);
  return result;
}

function fromFixture(
  article: Element,
  tweetId = getCandidate(article).tweetId,
): Parameters<TranslationCacheStore['set']>[0] {
  return { ...sourceOf(article), tweetId, provider: 'x-native', tier: 'free', translated: nativeResult(tweetId).data };
}

function storedEntry(entry: Parameters<TranslationCacheStore['set']>[0], timestamp = startTime): TranslationCacheEntry {
  return { ...entry, schemaVersion: CACHE_SCHEMA_VERSION, createdAt: timestamp, updatedAt: timestamp };
}

function testStorage(withGetKeys = true) {
  const rows = new Map<string, unknown>();
  const gets: Array<string | string[] | null> = [];
  const writes: string[][] = [];
  const removals: string[][] = [];
  const keyReads: string[][] = [];
  const area: CacheStorageAreaLike = {
    async get(keys = null) {
      gets.push(keys);
      const requested = keys === null ? [...rows.keys()] : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(requested.filter((key) => rows.has(key)).map((key) => [key, structuredClone(rows.get(key))]));
    },
    async set(items) {
      writes.push(Object.keys(items));
      for (const [key, value] of Object.entries(items)) rows.set(key, structuredClone(value));
    },
    async remove(keys) {
      const requested = typeof keys === 'string' ? [keys] : keys;
      removals.push([...requested]);
      for (const key of requested) rows.delete(key);
    },
  };
  if (withGetKeys) {
    area.getKeys = async () => {
      const keys = [...rows.keys()];
      keyReads.push(keys);
      return keys;
    };
  }
  return { area, rows, gets, writes, removals, keyReads };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

test('source fingerprints retain line breaks, safe emoji and exact link targets and ignore hidden link fragments', () => {
  const { doc, textEl, article } = loadPost();
  const anchor = find(textEl, 'a[href]');
  const href = anchor.getAttribute('href');
  assert.ok(href);
  const canonical = extractCanonicalSourceText(textEl);
  assert.ok(canonical.includes('worldwide.\n\nYes, even'));
  assert.ok(canonical.endsWith(`example.com/index/bringing[href:${href}]`));
  assert.ok(!canonical.includes('https://example.com/index/bringing'));
  assert.ok(!canonical.includes('-updates-to-more-people/'));
  const original = sourceOf(article);
  find(anchor, '[aria-hidden="true"]').textContent = 'changed hidden fragment';
  assert.deepEqual(sourceOf(article), original);

  const emojiSample = loadFixture('skip-chinese-and-emoji.html');
  const emoji = find(emojiSample, '[data-testid="tweetText"] img[alt][src]').cloneNode(true) as HTMLImageElement;
  const alt = emoji.getAttribute('alt');
  assert.ok(alt);
  textEl.append(doc.createTextNode('\r\nHi'), doc.createElement('br'), emoji);
  assert.ok(extractCanonicalSourceText(textEl).endsWith(`\nHi\n${alt}`));
  assert.ok(extractPlainComparableText(textEl).endsWith(` Hi ${alt}`));
  const withEmoji = sourceOf(article);
  emoji.setAttribute('src', 'data:image/png;base64,AAAA');
  assert.notEqual(sourceOf(article).sourceHash, withEmoji.sourceHash);
  assert.ok(extractCanonicalSourceText(textEl).endsWith('\nHi'));
  anchor.setAttribute('href', 'javascript:void(0)');
  assert.ok(!extractCanonicalSourceText(textEl).includes('[href:'));

  assert.match(computeSourceHash('😀a'), /^v1:2:[a-f0-9]{16}$/u);
  assert.notEqual(computeSourceHash('😀a'), computeSourceHash('😀b'));
  assert.equal(buildSourceFingerprint('plain', '  one\n\t two… ', false).sourcePreview, 'one two');
  assert.equal(buildSourceFingerprint('long', '𠮷'.repeat(201), false).sourcePreview, '𠮷'.repeat(200));
});

test('writes separate cache keys and batches unique getMany keys into one storage read', async () => {
  const { area, gets, rows, writes } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime });
  const first = fromFixture(loadPost().article);
  const second = fromFixture(loadPost('folded-show-more-button.html').article);
  const firstKey = makeCacheKey(first.tweetId);
  const secondKey = makeCacheKey(second.tweetId);

  assert.deepEqual(await Promise.all([cache.set(first), cache.set(second)]), ['written', 'written']);
  assert.deepEqual(writes, [[firstKey], [secondKey]]);
  assert.deepEqual(await cache.get(first.tweetId, first), storedEntry(first));

  gets.length = 0;
  assert.deepEqual(await cache.getMany([
    { tweetId: first.tweetId, source: first },
    { tweetId: second.tweetId, source: second },
    { tweetId: first.tweetId, source: first },
  ]), new Map([[first.tweetId, storedEntry(first)], [second.tweetId, storedEntry(second)]]));
  assert.deepEqual(gets, [[firstKey, secondKey]]);
  assert.deepEqual([...rows.keys()], [firstKey, secondKey]);
});

test('reads until 24h minus one millisecond and deletes at exactly 24h without renewing TTL', async () => {
  const { area, rows, removals } = testStorage();
  let now = startTime;
  const cache = createPersistentTranslationCache({ area, now: () => now });
  const entry = fromFixture(loadPost().article);
  const key = makeCacheKey(entry.tweetId);
  await cache.set(entry);

  now = startTime + day - 1;
  assert.deepEqual(await cache.get(entry.tweetId, entry), storedEntry(entry));
  assert.deepEqual(removals, []);
  now += 1;
  assert.equal(await cache.get(entry.tweetId, entry), null);
  assert.deepEqual(removals, [[key]]);
  assert.equal(rows.has(key), false);
});

test('counts cache keys lightly and evicts by updatedAt even when insertion times are out of order', async () => {
  const { area, rows, gets, keyReads, removals } = testStorage();
  let now = startTime;
  const cache = createPersistentTranslationCache({ area, now: () => now, maxEntries: 3 });
  const { article, tweetId } = loadPost();
  rows.set(STORAGE_KEYS.ENABLED, false);
  const entries = [1, 2, 3, 4].map((offset) => fromFixture(article, String(BigInt(tweetId) + BigInt(offset))));
  const keys = entries.map((entry) => makeCacheKey(entry.tweetId));
  const offsets = [30, 10, 40, 20];

  for (let index = 0; index < 3; index += 1) {
    now = startTime + offsets[index];
    assert.equal(await cache.set(entries[index]), 'written');
  }
  assert.deepEqual(gets, keys.slice(0, 3));
  assert.equal(keyReads.length, 3);
  assert.deepEqual(removals, []);

  now = startTime + offsets[3];
  assert.equal(await cache.set(entries[3]), 'written');
  assert.deepEqual(gets, [...keys, keys]);
  assert.deepEqual(removals, [[keys[1]]]);
  assert.deepEqual([...rows.keys()], [STORAGE_KEYS.ENABLED, keys[0], keys[2], keys[3]]);
  assert.equal(rows.get(STORAGE_KEYS.ENABLED), false);
});

test('older Chrome falls back to full-key discovery and preserves unrelated storage keys', async () => {
  const { area, rows, gets } = testStorage(false);
  const entry = fromFixture(loadPost().article);
  const key = makeCacheKey(entry.tweetId);
  rows.set(STORAGE_KEYS.ENABLED, true);
  const cache = createPersistentTranslationCache({ area, now: () => startTime, maxEntries: 1 });
  assert.equal(await cache.set(entry), 'written');
  assert.deepEqual(gets, [key, null]);
  assert.deepEqual([...rows.keys()], [STORAGE_KEYS.ENABLED, key]);
});

test('changing authored text or only the safe href deletes the previous fingerprint and permits a fresh write', async (t) => {
  for (const edit of ['text', 'href'] as const) {
    await t.test(edit, async () => {
      const { article, textEl, tweetId } = loadPost();
      const { area, rows, removals } = testStorage();
      let now = startTime;
      const cache = createPersistentTranslationCache({ area, now: () => now });
      const before = fromFixture(article);
      await cache.set(before);
      if (edit === 'text') {
        const span = find(textEl, 'span');
        span.textContent = (span.textContent ?? '').replace('now included', 'now available');
      } else {
        const anchor = find(textEl, 'a[href]');
        anchor.setAttribute('href', `${anchor.getAttribute('href')}Edited`);
      }
      const after = fromFixture(article);
      if (edit === 'href') assert.equal(after.sourcePreview, before.sourcePreview);
      assert.notEqual(after.sourceHash, before.sourceHash);
      assert.equal(await cache.get(tweetId, after), null);
      assert.deepEqual(removals, [[makeCacheKey(tweetId)]]);
      assert.equal(rows.has(makeCacheKey(tweetId)), false);
      now += 10;
      assert.equal(await cache.set(after), 'written');
      assert.deepEqual(await cache.get(tweetId, after), storedEntry(after, now));
    });
  }
});

test('visible folded markers permit X-native list/detail reuse but offline truncation requires full translation', async () => {
  const post = loadPost('folded-show-more-button.html');
  const { article, textEl, doc, tweetId } = post;
  assert.equal(post.isTruncated, true);
  assert.equal(isTruncatedFoldedArticle(article), true);
  const truncated = fromFixture(article);
  const marker = find(article, foldedMarker);
  const quote = doc.createElement('div');
  quote.setAttribute('role', 'link');
  quote.setAttribute('tabindex', '0');
  quote.appendChild(marker);
  article.appendChild(quote);
  const card = doc.createElement('div');
  card.setAttribute('data-testid', 'card.wrapper');
  card.appendChild(marker.cloneNode(true));
  article.appendChild(card);
  assert.equal(isTruncatedFoldedArticle(article), false);
  assert.equal(getCandidate(article).isTruncated, false);

  const span = find(textEl, 'span');
  assert.match(span.textContent ?? '', /\.\.\.$/u);
  span.textContent = (span.textContent ?? '').replace(/\.\.\.$/u, ' through ongoing participation.');
  const full = fromFixture(article);
  assert.notEqual(truncated.sourceHash, full.sourceHash);
  assert.ok(full.sourcePreview.startsWith(truncated.sourcePreview));

  const { area, rows, removals } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime });
  await cache.set(truncated);
  assert.deepEqual(await cache.get(tweetId, full), storedEntry(truncated));
  await cache.set(full);
  assert.deepEqual(await cache.get(tweetId, truncated), storedEntry(full));
  assert.deepEqual(removals, []);
  assert.equal(isSourceCompatible(storedEntry(truncated), { ...full, sourcePreview: 'too short' }), false);

  await cache.set({ ...truncated, provider: 'chrome-offline' });
  assert.equal(await cache.get(tweetId, full), null);
  assert.deepEqual(removals, [[makeCacheKey(tweetId)]]);
  assert.equal(rows.has(makeCacheKey(tweetId)), false);
});

test('LLM cache priority survives a concurrent free write and accepts free updates after edits or expiry', async () => {
  const { area, rows, writes } = testStorage();
  let now = startTime;
  const cache = createPersistentTranslationCache({ area, now: () => now });
  const { article, textEl, tweetId } = loadPost();
  const free = fromFixture(article);
  const llm = { ...free, tier: 'llm', provider: 'openai', translated: { ...free.translated, text: `大模型译文\n${free.translated.text}` } } as const;
  const key = makeCacheKey(tweetId);

  assert.deepEqual(await Promise.all([cache.set(llm), cache.set(free)]), ['written', 'skipped_llm_priority']);
  assert.deepEqual(writes, [[key]]);
  assert.deepEqual(rows.get(key), storedEntry(llm));
  find(textEl, 'a[href]').setAttribute('href', 'https://t.co/sampleLink01Edited');
  const edited = fromFixture(article);
  now += 1;
  assert.equal(await cache.set(edited), 'written');
  assert.deepEqual(rows.get(key), storedEntry(edited, now));

  now += 1;
  const editedLlm = { ...llm, ...sourceOf(article) };
  assert.equal(await cache.set(editedLlm), 'written');
  assert.deepEqual(rows.get(key), { ...storedEntry(editedLlm, now), createdAt: now - 1 });
  now += day;
  assert.equal(await cache.set(edited), 'written');
  assert.deepEqual(rows.get(key), storedEntry(edited, now));
});

test('batch reads delete corrupt, old-schema and mismatched entries without losing valid hits', async () => {
  const { area, rows, gets, removals } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime });
  const { article, tweetId } = loadPost();
  const valid = storedEntry(fromFixture(article));
  const entries = [1, 2, 3, 4, 5, 6].map((offset) =>
    storedEntry(fromFixture(article, String(BigInt(tweetId) + BigInt(offset)))));
  const [old, missing, badEntity, wrongId, nonFinite, expired] = entries;
  const badRecords = [
    { ...old, schemaVersion: 0 },
    { ...missing, sourceHash: undefined },
    { ...badEntity, translated: { ...badEntity.translated, entities: { urls: [null], userMentions: [], hashtags: [] } } },
    { ...wrongId, translated: valid.translated },
    { ...nonFinite, updatedAt: Infinity },
    { ...expired, updatedAt: startTime - day },
  ];
  const keys = entries.map((entry) => makeCacheKey(entry.tweetId));
  for (const [index, raw] of badRecords.entries()) rows.set(keys[index], raw);
  const validKey = makeCacheKey(tweetId);
  rows.set(validKey, valid);

  assert.deepEqual(await cache.getMany([valid, ...entries].map((entry) => ({ tweetId: entry.tweetId, source: entry }))),
    new Map([[tweetId, valid]]));
  assert.deepEqual(gets, [[validKey, ...keys]]);
  assert.deepEqual(removals, [keys]);
  assert.deepEqual([...rows.entries()], [[validKey, valid]]);
});

test('cleanup reports expired, invalid and evicted counts with deterministic ties and skips an empty cache', async () => {
  const { area, gets, removals, rows } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime, maxEntries: 2 });
  const { article, tweetId } = loadPost();
  rows.set(STORAGE_KEYS.ENABLED, false);
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedExpired: 0, removedInvalid: 0, removedEvicted: 0 });
  assert.deepEqual(gets, []);

  const entries = [1, 2, 3, 4, 5, 6].map((offset) =>
    storedEntry(fromFixture(article, String(BigInt(tweetId) + BigInt(offset))), startTime - 10));
  const [earlierCreation, lexicalFirst, lexicalLast, newest, expired, invalid] = entries;
  earlierCreation.createdAt -= 1;
  newest.updatedAt += 1;
  expired.updatedAt = startTime - day;
  for (const entry of [lexicalLast, newest, lexicalFirst, expired, earlierCreation]) {
    rows.set(makeCacheKey(entry.tweetId), entry);
  }
  const invalidKey = makeCacheKey(invalid.tweetId);
  rows.set(invalidKey, { ...invalid, schemaVersion: 0 });
  const cacheKeys = [...rows.keys()].filter((key) => key !== STORAGE_KEYS.ENABLED);
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedExpired: 1, removedInvalid: 1, removedEvicted: 2 });
  assert.deepEqual(gets, [cacheKeys]);
  assert.equal(removals.length, 1);
  assert.deepEqual(new Set(removals[0]), new Set([
    makeCacheKey(expired.tweetId), invalidKey, makeCacheKey(earlierCreation.tweetId), makeCacheKey(lexicalFirst.tweetId),
  ]));
  assert.deepEqual([...rows.keys()], [STORAGE_KEYS.ENABLED, makeCacheKey(lexicalLast.tweetId), makeCacheKey(newest.tweetId)]);
});

test('background synchronously registers lifecycle, alarm and messaging listeners with real cache cleanup', async () => {
  const { area, rows, keyReads } = testStorage();
  const cacheStore = createPersistentTranslationCache({ area, now: () => startTime });
  const entry = fromFixture(loadPost().article);
  const key = makeCacheKey(entry.tweetId);
  const install: Array<() => void> = [];
  const startup: Array<() => void> = [];
  const onAlarm: Array<(alarm: AlarmLike) => void> = [];
  type MessageListener = Parameters<NonNullable<BackgroundDeps['runtime']>['onMessage']['addListener']>[0];
  const messages: MessageListener[] = [];
  const created: Array<{ name: string; periodInMinutes: number }> = [];
  const warnings: Record<string, unknown>[] = [];

  registerBackgroundListeners({
    storageArea: area,
    cacheStore,
    warn: (_message, context) => warnings.push(context),
    runtime: {
      onInstalled: { addListener: (listener) => install.push(listener) },
      onStartup: { addListener: (listener) => startup.push(listener) },
      onMessage: { addListener: (listener) => messages.push(listener) },
    },
    alarms: {
      async create(name, { periodInMinutes }) { created.push({ name, periodInMinutes }); },
      onAlarm: { addListener: (listener) => onAlarm.push(listener) },
    },
  });
  assert.deepEqual([install.length, startup.length, onAlarm.length, messages.length], [1, 1, 1, 1]);
  assert.deepEqual(created, []);

  function send(message: ExtensionMessage): Promise<ExtensionResponse> {
    return new Promise((respond) => assert.equal(messages[0](message, undefined, respond), true));
  }

  rows.set(key, storedEntry(entry, startTime - day));
  install[0]();
  await settle();
  assert.equal(rows.has(key), false);
  assert.equal(rows.get(STORAGE_KEYS.ENABLED), true);
  assert.deepEqual(await send({ type: 'GET_ENABLED' }), { ok: true, enabled: true });
  assert.deepEqual(await send({ type: 'SET_ENABLED', enabled: false }), { ok: true, enabled: false });

  rows.set(key, storedEntry(entry, startTime - day));
  startup[0]();
  await settle();
  assert.equal(rows.has(key), false);
  assert.deepEqual(await send({ type: 'GET_ENABLED' }), { ok: true, enabled: false });
  assert.deepEqual(created, [
    { name: 'xat_cache_cleanup', periodInMinutes: 60 },
    { name: 'xat_cache_cleanup', periodInMinutes: 60 },
  ]);

  rows.set(key, storedEntry(entry, startTime - day));
  onAlarm[0]({ name: 'other_alarm' });
  await settle();
  assert.equal(rows.has(key), true);
  assert.equal(keyReads.length, 2);
  onAlarm[0]({ name: 'xat_cache_cleanup' });
  await settle();
  assert.equal(rows.has(key), false);
  assert.equal(keyReads.length, 3);
  assert.equal(created.length, 2);
  assert.deepEqual(warnings, []);
});

function startController(
  post: ReturnType<typeof loadPost>,
  persistentCache: TranslationCacheStore,
  now: () => number,
  onTranslate?: (tweetId: string) => void,
) {
  let route = '/home';
  const win = new EventTarget();
  const calls: string[] = [];
  const warnings: Record<string, unknown>[] = [];
  const controller = createContentController({
    doc: post.doc, win, persistentCache, now,
    getRouteKey: () => route,
    scheduleFrame: (callback) => callback(),
    createIntersectionObserver: () => ({
      root: null, rootMargin: '', thresholds: [], observe() {}, unobserve() {}, disconnect() {}, takeRecords: () => [],
    }),
    createMutationObserver: () => ({ observe() {}, disconnect() {}, takeRecords: () => [] }),
    async translate(tweetId) {
      calls.push(tweetId);
      onTranslate?.(tweetId);
      return nativeResult(tweetId);
    },
    warn: (_message, context) => warnings.push(context),
  });
  controller.start();
  return {
    controller, calls, warnings,
    navigate(next: string) {
      route = next;
      win.dispatchEvent(new Event('popstate'));
    },
  };
}

function checkRendered(article: Element): HTMLElement {
  const { textEl, tweetId } = getCandidate(article);
  const root = textEl.nextElementSibling;
  assert.ok(root);
  assert.equal(root.getAttribute('data-xat-root'), tweetId);
  assert.equal(root.getAttribute('data-xat-state'), 'translated');
  const body = find(root, '[data-xat-body]');
  const href = find(textEl, 'a[href]').getAttribute('href');
  assert.ok(href);
  assert.ok([...body.querySelectorAll('a[href]')].some((link) => link.getAttribute('href') === href));
  return body;
}

test('new controllers reuse persisted translations, then retranslate at 24h and after an href edit', async () => {
  const { area, rows, removals, writes } = testStorage();
  let now = startTime;
  const clock = () => now;
  const first = loadPost();
  const key = makeCacheKey(first.tweetId);
  const start = (post: ReturnType<typeof loadPost>, onTranslate?: (tweetId: string) => void) =>
    startController(post, createPersistentTranslationCache({ area, now: clock }), clock, onTranslate);

  const initial = start(first);
  initial.controller.handleArticleVisible(first.article);
  await settle();
  assert.deepEqual(initial.calls, [first.tweetId]);
  assert.deepEqual(initial.warnings, []);
  checkRendered(first.article);
  assert.deepEqual(rows.get(key), storedEntry(fromFixture(first.article)));
  initial.controller.stop();

  const second = loadPost();
  const refresh = start(second);
  refresh.controller.handleArticleVisible(second.article);
  await settle();
  assert.deepEqual(refresh.calls, []);
  assert.equal(refresh.controller.getState().cacheSize, 1);
  checkRendered(second.article);
  assert.deepEqual(writes, [[key]]);
  assert.deepEqual(removals, []);
  refresh.controller.stop();

  now += day;
  const third = loadPost();
  const stale = start(third, () => assert.equal(rows.has(key), false, 'expired entry must be removed before translating'));
  stale.controller.handleArticleVisible(third.article);
  await settle();
  assert.deepEqual(stale.calls, [third.tweetId]);
  assert.deepEqual(stale.warnings, []);
  assert.deepEqual(removals, [[key]]);
  checkRendered(third.article);
  assert.deepEqual(rows.get(key), storedEntry(fromFixture(third.article), now));
  stale.controller.stop();

  now += 1;
  const fourth = loadPost();
  find(fourth.textEl, 'a[href]').setAttribute('href', 'https://t.co/sampleLink01Edited');
  const edited = start(fourth, () => assert.equal(rows.has(key), false, 'edited entry must be removed before translating'));
  edited.controller.handleArticleVisible(fourth.article);
  await settle();
  assert.deepEqual(edited.calls, [fourth.tweetId]);
  assert.deepEqual(edited.warnings, []);
  assert.deepEqual(removals, [[key], [key]]);
  checkRendered(fourth.article);
  const record = rows.get(key);
  assert.ok(isValidCacheEntry(record, fourth.tweetId));
  assert.notEqual(record.sourceHash, sourceOf(third.article).sourceHash);
  assert.deepEqual(record, storedEntry(fromFixture(fourth.article), now));
  edited.controller.stop();
});

test('a preloaded LLM entry renders on refresh and from the hot cache without a free translation request', async () => {
  const { area, gets, rows, writes } = testStorage();
  const now = () => startTime;
  const cache = createPersistentTranslationCache({ area, now });
  const post = loadPost();
  const free = fromFixture(post.article);
  const llm = {
    ...free, provider: 'openai', tier: 'llm',
    translated: { ...free.translated, text: `大模型译文\n${free.translated.text}` },
  } as const;
  const key = makeCacheKey(post.tweetId);
  rows.set(key, storedEntry(llm));
  const copy = post.article.cloneNode(true) as Element;
  const { controller, calls } = startController(post, cache, now);

  controller.handleArticleVisible(post.article);
  await settle();
  assert.match(checkRendered(post.article).textContent ?? '', /大模型译文/u);
  post.doc.body.appendChild(copy);
  controller.handleArticleVisible(copy);
  assert.match(checkRendered(copy).textContent ?? '', /大模型译文/u);
  assert.deepEqual(calls, []);
  assert.deepEqual(gets, [[key]]);
  assert.deepEqual(writes, []);
  assert.deepEqual(rows.get(key), storedEntry(llm));
  controller.stop();
});

test('a hot cache entry expires on remount and is cleared before retranslation', async () => {
  const { area, rows, removals } = testStorage();
  let nowMs = startTime;
  const now = () => nowMs;
  const cache = createPersistentTranslationCache({ area, now });
  const post = loadPost();
  const key = makeCacheKey(post.tweetId);
  const entry = fromFixture(post.article);
  await cache.set(entry);
  const clone = post.article.cloneNode(true) as Element;
  const { controller, calls, warnings } = startController(post, cache, now, () => assert.equal(rows.has(key), false));

  controller.handleArticleVisible(post.article);
  await settle();
  checkRendered(post.article);
  assert.deepEqual(calls, []);
  nowMs += day;
  post.article.remove();
  post.doc.body.appendChild(clone);
  controller.handleArticleVisible(clone);
  await settle();
  assert.deepEqual(calls, [post.tweetId]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(removals, [[key]]);
  assert.deepEqual(rows.get(key), storedEntry(entry, nowMs));
  checkRendered(clone);
  controller.stop();
});

function holdLookups(cache: TranslationCacheStore) {
  const reads: Array<{ tweetId: string; resolve: (entry: TranslationCacheEntry | null) => void }> = [];
  const store: TranslationCacheStore = {
    ...cache,
    get: (tweetId) => new Promise((resolve) => reads.push({ tweetId, resolve })),
  };
  return { reads, store };
}

test('pending lookup deduplicates a tweet across attached nodes and does not render a detached node', async () => {
  const { area } = testStorage();
  const now = () => startTime;
  const { store, reads } = holdLookups(createPersistentTranslationCache({ area, now }));
  const post = loadPost();
  const copy = post.article.cloneNode(true) as Element;
  const detached = post.article.cloneNode(true) as Element;
  post.doc.body.append(copy, detached);
  const { controller, calls } = startController(post, store, now);

  controller.handleArticleVisible(post.article);
  controller.handleArticleVisible(copy);
  controller.handleArticleVisible(detached);
  detached.remove();
  assert.deepEqual(reads.map(({ tweetId }) => tweetId), [post.tweetId]);
  assert.equal(post.doc.querySelector('[data-xat-root]'), null);
  assert.deepEqual(calls, []);

  reads[0].resolve(storedEntry(fromFixture(post.article)));
  await settle();
  checkRendered(post.article);
  checkRendered(copy);
  assert.equal(detached.querySelector('[data-xat-root]'), null);
  assert.deepEqual(calls, []);
  controller.stop();
});

test('a stopped controller discards a late cache hit and a route change discards a late miss', async (t) => {
  for (const action of ['stop', 'navigate'] as const) {
    await t.test(action, async () => {
      const { area } = testStorage();
      const now = () => startTime;
      const { store, reads } = holdLookups(createPersistentTranslationCache({ area, now }));
      const post = loadPost();
      const { controller, calls, navigate } = startController(post, store, now);
      controller.handleArticleVisible(post.article);
      assert.deepEqual(reads.map(({ tweetId }) => tweetId), [post.tweetId]);

      const generation = controller.getState().generation;
      if (action === 'stop') controller.stop();
      else navigate(`/sample_org/status/${post.tweetId}`);
      assert.ok(controller.getState().generation > generation);

      reads[0].resolve(action === 'stop' ? storedEntry(fromFixture(post.article)) : null);
      await settle();
      assert.equal(post.article.querySelector('[data-xat-root]'), null);
      assert.equal(controller.getState().cacheSize, 0);
      assert.equal(controller.getState().pendingTargetCount, 0);
      assert.deepEqual(calls, []);
      controller.stop();
    });
  }
});

test('storage failures fall back to translation and emit only redacted operation warnings', async () => {
  const { area } = testStorage();
  const now = () => startTime;
  const cache = createPersistentTranslationCache({ area, now });
  const store: TranslationCacheStore = {
    ...cache,
    get: async () => { throw new Error('ct0=SECRET_FROM_READ'); },
    set: async () => { throw new Error('token=SECRET_FROM_WRITE'); },
  };
  const post = loadPost();
  const { controller, calls, warnings } = startController(post, store, now);
  controller.handleArticleVisible(post.article);
  await settle();
  assert.deepEqual(calls, [post.tweetId]);
  checkRendered(post.article);
  assert.deepEqual(warnings, [
    { tweetId: post.tweetId, operation: 'get' },
    { tweetId: post.tweetId, operation: 'set' },
  ]);
  controller.stop();
});
