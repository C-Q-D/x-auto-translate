import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import {
  extractFeedCandidate,
  extractTweetId,
  findInPlaceExpandButton,
  findOuterTweetText,
  isTruncatedFoldedArticle,
} from '../src/content/extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText } from '../src/content/format-guard.ts';
import { createChromeOfflineAdapter } from '../src/content/chrome-offline-adapter.ts';
import { createFreeTierTranslator } from '../src/content/free-tier-translator.ts';
import { DEFAULT_EXPAND_TIMEOUT_MS, createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps, StorageChangeListener } from '../src/content/index.ts';
import {
  CACHE_SCHEMA_VERSION,
  CACHE_TTL_MS,
  buildSourceFingerprint,
  createPersistentTranslationCache,
  isValidCacheEntry,
  makeCacheKey,
} from '../src/shared/cache.ts';
import type { TranslationCacheEntry, TranslationProvider } from '../src/shared/cache.ts';
import { errResult, okResult } from '../src/shared/errors.ts';
import type { TranslatedPost } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const fixture = readFileSync(new URL('./fixtures/x-dom/folded-show-more-button.html', import.meta.url), 'utf8');
const articleSelector = 'article[data-testid="tweet"]';
const moreSelector = '[data-testid="tweet-text-show-more-link"]';
const rootSelector = '[data-xat-root]';
const fixtureId = '1000000000000000004';
const now = 1_800_000_000_000;
const tailLinks = ['https://t.co/standards', '/sample_org'] as const;
const translatedText = '合作组织发布新标准。\n\n完整报告说明了接下来的工作。';

function find<T extends HTMLElement = HTMLElement>(parent: ParentNode, selector: string): T {
  const element = parent.querySelector<T>(selector);
  assert.ok(element, selector);
  return element;
}

function candidate(article: Element) {
  const post = extractFeedCandidate(article);
  assert.ok(post, 'Expected an eligible outer tweet');
  return post;
}

function sourceOf(article: Element) {
  const { textEl, isTruncated } = candidate(article);
  return buildSourceFingerprint(extractCanonicalSourceText(textEl), extractPlainComparableText(textEl), isTruncated);
}

function setTweetId(article: Element, tweetId: string): void {
  find(article, 'a[href*="/status/"]').setAttribute('href', '/sample_org/status/' + tweetId);
}

function clickMore(article: Element, act: () => void = () => {}) {
  const marker = find<HTMLButtonElement>(article, moreSelector);
  let clicks = 0;
  marker.click = () => { clicks++; act(); };
  return () => clicks;
}

function expand(article: Element, replaceText = false, tail = ' The full report explains the next steps.'): HTMLElement {
  const { textEl } = candidate(article);
  const expanded = replaceText ? textEl.cloneNode(true) as HTMLElement : textEl;
  if (replaceText) {
    expanded.removeAttribute('style');
    expanded.removeAttribute('data-xat-hidden');
    expanded.removeAttribute('data-xat-prev-display');
    textEl.replaceWith(expanded);
  }
  const firstLine = find(expanded, 'span');
  firstLine.textContent = (firstLine.textContent ?? '').replace(/\.\.\.$/, '.');
  expanded.append('\n\n' + tail + ' ');
  for (const [index, href] of tailLinks.entries()) {
    const anchor = article.ownerDocument.createElement('a');
    anchor.setAttribute('href', href);
    anchor.textContent = index === 0 ? 'Full report' : '@sample_org';
    expanded.append(anchor, ' ');
  }
  find(article, moreSelector).remove();
  return expanded;
}

function translation(tweetId: string, text = translatedText): TranslatedPost {
  return { tweetId, text, entities: { urls: [], userMentions: [], hashtags: [] } };
}

function entryFor(article: Element, provider: TranslationProvider, text = translatedText): TranslationCacheEntry {
  const { tweetId } = candidate(article);
  return {
    ...sourceOf(article), tweetId, provider, tier: provider === 'openai' ? 'llm' : 'free',
    schemaVersion: CACHE_SCHEMA_VERSION, createdAt: now, updatedAt: now,
    translated: translation(tweetId, text),
  };
}

function createCache() {
  const rows = new Map<string, unknown>();
  const reads: string[][] = [];
  const area: CacheStorageAreaLike = {
    async get(keys) {
      const list = typeof keys === 'string' ? [keys] : keys ?? [...rows.keys()];
      reads.push(list);
      return Object.fromEntries(list.filter((key) => rows.has(key)).map((key) => [key, rows.get(key)]));
    },
    async set(items) { for (const [key, value] of Object.entries(items)) rows.set(key, structuredClone(value)); },
    async remove(keys) { for (const key of typeof keys === 'string' ? [keys] : keys) rows.delete(key); },
  };
  const store = createPersistentTranslationCache({ area, now: () => now, operationTimeoutMs: 0 });
  return {
    store, reads,
    seed(entry: TranslationCacheEntry) { rows.set(makeCacheKey(entry.tweetId), entry); },
    saved(tweetId: string) {
      const entry = rows.get(makeCacheKey(tweetId));
      assert.ok(isValidCacheEntry(entry, tweetId));
      return entry;
    },
  };
}

function createTimerHarness(t: TestContext) {
  const active = new Map<object, () => void>();
  const delays: number[] = [];
  let unrefCount = 0;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
    const handle = { unref() { unrefCount++; } };
    active.set(handle, callback);
    delays.push(delay);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: object) => { active.delete(handle); });
  return {
    active, delays,
    get unrefCount() { return unrefCount; },
    expireAll() {
      for (const [handle, callback] of [...active]) {
        if (active.delete(handle)) callback();
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function harness(t: TestContext, deps: Pick<ContentControllerDeps,
  'persistentCache' | 'expandTimeoutMs' | 'initialBatchSize' | 'translate' | 'sendMessage' | 'freeTierTranslator' | 'now'> = {}) {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const doc = document as unknown as Document;
  doc.body.innerHTML = fixture;
  const sample = find(doc.body, articleSelector);
  sample.remove();
  const calls: string[] = [];
  const messages: ExtensionMessage[] = [];
  const frames: Array<() => void> = [];
  const observers: Array<{
    target: Node | null;
    options: MutationObserverInit | undefined;
    active: boolean;
    deliver: () => void;
  }> = [];
  const events = new EventTarget();
  const win = {
    scrollY: 0,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  let route = '/home';
  let changeStorage: StorageChangeListener | undefined;
  let intersect: ((articles: Element[]) => void) | undefined;
  const controller = createContentController({
    ...deps,
    persistentCache: deps.persistentCache ?? null,
    doc, win, getRouteKey: () => route, now: deps.now ?? (() => now),
    createMutationObserver(callback) {
      const record = {
        target: null as Node | null, options: undefined as MutationObserverInit | undefined, active: false,
        deliver: () => callback([], observer),
      };
      const observer: MutationObserver = {
        observe(target, options) { Object.assign(record, { target, options, active: true }); },
        disconnect() { record.active = false; },
        takeRecords: () => [],
      };
      observers.push(record);
      return observer;
    },
    createIntersectionObserver(callback) {
      const observer: IntersectionObserver = {
        root: null, rootMargin: '', thresholds: [],
        observe() {}, unobserve() {}, disconnect() {}, takeRecords: () => [],
      };
      intersect = (articles) => callback(
        articles.map((target) => ({ target, isIntersecting: true })) as IntersectionObserverEntry[], observer,
      );
      return observer;
    },
    addRuntimeMessageListener() {},
    addStorageChangeListener(listener) { changeStorage = listener; },
    readEnabledFn: async () => false,
    readBatchSizeFn: async () => deps.initialBatchSize ?? 20,
    scheduleFrame: (frame) => frames.push(frame),
    warn() {},
    translate(tweetId, signal) {
      calls.push(tweetId);
      return deps.translate?.(tweetId, signal) ?? Promise.resolve(okResult(translation(tweetId)));
    },
    sendMessage(message) {
      messages.push(message);
      return deps.sendMessage?.(message) ?? Promise.reject(new Error('Unexpected runtime message'));
    },
  });
  t.after(() => controller.stop());
  return {
    doc, controller, calls, messages, observers,
    append(tweetId = fixtureId, folded = true) {
      const article = sample.cloneNode(true) as HTMLElement;
      setTweetId(article, tweetId);
      if (!folded) find(article, moreSelector).remove();
      doc.body.append(article);
      return article;
    },
    setRoute(next: string) { route = next; },
    navigate(next: string) { route = next; assert.equal(controller.checkRouteChange(), true); },
    dispatch(type: string) { events.dispatchEvent(new Event(type)); },
    scrollTo(y: number) { win.scrollY = y; events.dispatchEvent(new Event('scroll')); },
    intersect(...articles: Element[]) { assert.ok(intersect); intersect(articles); },
    activeExpands() { return observers.filter((observer) => observer.target !== doc.body && observer.active); },
    notify(article: Element) {
      const observer = observers.find((record) => record.target === article && record.active);
      assert.ok(observer, 'Expected a live expansion observer');
      observer.deliver();
    },
    scan() {
      const observer = observers.find((record) => record.target === doc.body && record.active);
      assert.ok(observer);
      observer.deliver();
    },
    publish(entry: TranslationCacheEntry) {
      assert.ok(changeStorage, 'Bootstrap must register the storage listener');
      changeStorage({ [makeCacheKey(entry.tweetId)]: { newValue: entry } }, 'local');
    },
    drawFrame() {
      for (const frame of frames.splice(0)) frame();
      return frames.length;
    },
    async render() {
      await settle();
      while (frames.length > 0) for (const frame of frames.splice(0)) frame();
    },
  };
}

function assertRoot(article: Element, state = 'translated'): HTMLElement {
  const roots = [...article.querySelectorAll<HTMLElement>(rootSelector)];
  assert.equal(roots.length, 1);
  assert.equal(roots[0].getAttribute('data-xat-root'), extractTweetId(article));
  assert.equal(roots[0].getAttribute('data-xat-state'), state);
  return roots[0];
}

function assertTailLinks(root: Element): void {
  assert.deepEqual([...root.querySelectorAll('a[href]')].map((anchor) => anchor.getAttribute('href')), [...tailLinks]);
}

for (const replaceText of [false, true]) {
  test(`an admitted folded post translates the full source and reuses its cache (${replaceText ? 'replacement' : 'in place'})`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    const initialText = candidate(article).textEl;
    const clicks = clickMore(article, () => expand(article, replaceText));
    h.controller.start();
    await h.render();
    assert.equal(clicks(), 1);
    assert.equal(h.controller.getState().currentRoute, '/home');
    assert.equal(h.controller.getState().currentBatchUsed, 1);
    assert.deepEqual(h.calls, [fixtureId]);
    const full = candidate(article);
    assert.equal(full.textEl === initialText, !replaceText);
    assert.equal(full.isTruncated, false);
    assert.equal(full.textEl.style.display, 'none');
    const root = assertRoot(article);
    assertTailLinks(root);
    const saved = cache.saved(fixtureId);
    assert.equal(saved.sourceTruncated, false);
    assert.equal(saved.sourceHash, sourceOf(article).sourceHash);
    assert.equal(cache.reads.length, 3, 'Initial lookup, existing-entry check, and key list for cache eviction');
    assert.equal(root.querySelectorAll('[data-xat-paragraph]').length, 2);
    find<HTMLButtonElement>(root, '[data-xat-toggle]').click();
    assert.equal(full.textEl.style.display, '');
    assert.match(full.rawText, /The full report explains the next steps/);
    assert.deepEqual(timers.delays, []);

    const detail = h.append();
    expand(detail, replaceText);
    article.remove();
    h.navigate('/sample_org/status/' + fixtureId);
    await h.render();
    assertTailLinks(assertRoot(detail));
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.deepEqual(h.calls, [fixtureId]);

    const refreshed = harness(t, { persistentCache: cache.store });
    const refreshedArticle = refreshed.append();
    const refreshClicks = clickMore(refreshedArticle, () => expand(refreshedArticle, replaceText));
    refreshed.controller.start();
    await refreshed.render();
    assertTailLinks(assertRoot(refreshedArticle));
    assert.equal(refreshClicks(), 1);
    assert.equal(candidate(refreshedArticle).isTruncated, false);
    assert.deepEqual(refreshed.calls, []);
    assert.equal(refreshed.controller.getState().currentBatchUsed, 0);
  });
}

type ChangeMarker = (button: HTMLElement) => HTMLElement;
const replaceWithLink: ChangeMarker = (button) => {
  const anchor = button.ownerDocument.createElement('a');
  anchor.setAttribute('href', '/sample_org/status/' + fixtureId);
  anchor.setAttribute('data-testid', 'tweet-text-show-more-link');
  button.replaceWith(anchor);
  return anchor;
};
function attr(name: string, value = ''): ChangeMarker {
  return (button) => { button.setAttribute(name, value); return button; };
}
function linkElement(button: HTMLElement, kind: 'href' | 'role'): HTMLElement {
  const link = button.ownerDocument.createElement(kind === 'href' ? 'a' : 'span');
  if (kind === 'href') link.setAttribute('href', '/sample_org');
  else link.setAttribute('role', 'link');
  return link;
}
function linkAncestor(kind: 'href' | 'role'): ChangeMarker {
  return (button) => {
    const link = linkElement(button, kind);
    button.replaceWith(link);
    link.append(button);
    return button;
  };
}
function linkDescendant(kind: 'href' | 'role'): ChangeMarker {
  return (button) => { button.append(linkElement(button, kind)); return button; };
}
function inQuoteOrCard(kind: 'quote' | 'card'): ChangeMarker {
  return (button) => {
    const article = button.closest(articleSelector);
    assert.ok(article);
    const container = button.ownerDocument.createElement('div');
    if (kind === 'quote') {
      container.setAttribute('role', 'link');
      container.setAttribute('tabindex', '0');
    } else {
      container.setAttribute('data-testid', 'card.wrapper');
    }
    const nested = button.cloneNode(true) as HTMLElement;
    container.append(nested);
    button.replaceWith(container);
    assert.equal(isTruncatedFoldedArticle(article), false, 'The embedded marker is not an outer fold');
    article.append(button);
    replaceWithLink(button);
    return nested;
  };
}

const refusedMarkers: Array<[string, ChangeMarker]> = [
  ['anchor with href', replaceWithLink],
  ['role link', attr('role', 'link')],
  ['other role', attr('role', 'menuitem')],
  ['href on button', attr('href')],
  ['data-href on button', attr('data-href')],
  ['formaction on button', attr('formaction')],
  ['anchor ancestor', linkAncestor('href')],
  ['role-link ancestor', linkAncestor('role')],
  ['article with link role', (button) => {
    find(button.ownerDocument, articleSelector).setAttribute('role', 'link');
    return button;
  }],
  ['anchor wrapping the article', (button) => {
    const article = find(button.ownerDocument, articleSelector);
    const link = linkElement(button, 'href');
    article.replaceWith(link);
    link.append(article);
    return button;
  }],
  ['anchor descendant', linkDescendant('href')],
  ['role-link descendant', linkDescendant('role')],
  ['submit type', attr('type', 'submit')],
  ['missing type', (button) => { button.removeAttribute('type'); return button; }],
  ['disabled', attr('disabled')],
  ['aria-disabled', attr('aria-disabled', ' TrUe ')],
  ['hidden', attr('hidden')],
  ['aria-hidden', attr('aria-hidden', ' TrUe ')],
  ['quoted tweet', inQuoteOrCard('quote')],
  ['external card', inQuoteOrCard('card')],
];

for (const [label, change] of refusedMarkers) {
  test(`does not click ${label} and still translates the visible folded text`, async (t) => {
    const h = harness(t);
    const article = h.append();
    const marker = change(find(article, moreSelector));
    let clicks = 0;
    for (const element of article.querySelectorAll<HTMLElement>(moreSelector)) element.click = () => { clicks++; };
    assert.ok(article.contains(marker));
    assert.equal(findInPlaceExpandButton(article), null);
    assert.equal(candidate(article).isTruncated, true);
    h.controller.start();
    await h.render();
    assert.equal(clicks, 0);
    assert.deepEqual(h.calls, [fixtureId]);
    assertRoot(article);
    assert.equal(h.activeExpands().length, 0);
  });
}

test('finds the outer text past editable, quoted and card text and accepts a normalized button type and role', (t) => {
  const h = harness(t);
  const article = h.append();
  const { textEl } = candidate(article);
  for (const attributes of [
    { contenteditable: 'true' },
    { role: 'link', tabindex: '0' },
    { 'data-testid': 'card.wrapper' },
  ]) {
    const container = h.doc.createElement('div');
    for (const [name, value] of Object.entries(attributes)) container.setAttribute(name, value);
    container.append(textEl.cloneNode(true));
    article.prepend(container);
  }
  assert.equal(findOuterTweetText(article), textEl);
  const button = find(article, moreSelector);
  button.setAttribute('type', ' BuTTon ');
  button.setAttribute('role', ' BuTTon ');
  assert.equal(findInPlaceExpandButton(article), button);
  button.removeAttribute('role');
  assert.equal(findInPlaceExpandButton(article), button);
});

test('folded and ordinary posts share one batch, a slow expansion does not block it, and standby waits', async (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t, { initialBatchSize: 2 });
  const slow = h.append();
  const ordinary = h.append('5001', false);
  const standby = h.append('5002');
  const slowClicks = clickMore(slow);
  const standbyClicks = clickMore(standby, () => expand(standby));
  h.controller.start();
  await h.render();

  assert.equal(slowClicks(), 1);
  assert.equal(standbyClicks(), 0);
  assert.deepEqual(h.calls, ['5001']);
  assert.equal(h.controller.getState().currentBatchUsed, 2);
  assert.equal(h.controller.getState().standbyCount, 1);
  const loading = assertRoot(slow, 'loading');
  h.intersect(slow, ordinary);
  h.controller.handleArticleVisible(slow);
  assert.equal(assertRoot(slow, 'loading'), loading);
  assert.equal(slowClicks(), 1);
  assert.equal(standbyClicks(), 0);
  assert.deepEqual(h.activeExpands()[0].options, { childList: true, subtree: true, characterData: true });

  h.scrollTo(100);
  await h.render();
  assert.equal(standbyClicks(), 1);
  assert.deepEqual(h.calls, ['5001', '5002']);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assert.equal(h.controller.getState().standbyCount, 0);

  timers.expireAll();
  await h.render();
  assert.deepEqual(h.calls, ['5001', '5002', fixtureId]);
  assertRoot(slow);
  assert.equal(h.activeExpands().length, 0);
  assert.equal(timers.active.size, 0);
});

test('capacity reserves in-flight expansions when a large next batch fills the queue', async (t) => {
  const timers = createTimerHarness(t);
  const firstResult = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
  const firstId = '6000';
  const batchSize = 56;
  const h = harness(t, {
    initialBatchSize: batchSize,
    translate: (tweetId) => tweetId === firstId ? firstResult.promise : Promise.resolve(okResult(translation(tweetId))),
  });
  const ids = Array.from({ length: batchSize * 2 }, (_, index) => String(6000 + index));
  const articles = ids.map((tweetId, index) => h.append(tweetId, index >= 49 && index < batchSize));
  h.controller.start();
  assert.deepEqual(h.calls, [firstId]);
  assert.equal(h.activeExpands().length, 7);
  assert.equal(h.controller.getState().standbyCount, batchSize);

  h.intersect(articles[0], articles[batchSize - 1]);
  assert.equal(h.controller.getState().standbyCount, batchSize);
  h.scrollTo(100);
  assert.equal(h.controller.getState().standbyCount, 0);
  timers.expireAll();
  assert.equal(h.controller.getState().pendingTargetCount, ids.length);
  firstResult.resolve(okResult(translation(firstId)));
  await h.render();

  assert.deepEqual(new Set(h.calls), new Set(ids));
  assert.equal(h.calls.length, ids.length);
  for (const article of articles) assertRoot(article);
  assert.equal(h.activeExpands().length, 0);
  assert.equal(timers.active.size, 0);
});

for (const kind of ['Chinese', 'pure links', 'X Article'] as const) {
  test(`skips a folded ${kind} post before reserving a batch slot`, (t) => {
    const h = harness(t);
    const article = h.append();
    const { textEl } = candidate(article);
    if (kind === 'Chinese') textEl.textContent = '合作组织发布了新的标准和后续工作安排。';
    if (kind === 'pure links') {
      const anchor = h.doc.createElement('a');
      anchor.href = tailLinks[0];
      anchor.textContent = 'Full report';
      textEl.replaceChildren(anchor);
    }
    if (kind === 'X Article') {
      const marker = h.doc.createElement('div');
      marker.setAttribute('data-testid', 'twitterArticleReadView');
      article.append(marker);
    }
    const clicks = clickMore(article);
    h.controller.start();

    assert.equal(clicks(), 0);
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.equal(article.querySelector(rootSelector), null);
  });
}

for (const replaceText of [false, true]) {
  test(`drops loading when expanded text is Chinese (${replaceText ? 'replacement' : 'in place'})`, async (t) => {
    const timers = createTimerHarness(t);
    const h = harness(t);
    const article = h.append();
    h.controller.start();
    assertRoot(article, 'loading');
    const nextText = expand(article, replaceText);
    nextText.textContent = '合作组织发布了新的标准和后续工作安排。';
    h.notify(article);
    await h.render();

    assert.equal(article.querySelector(rootSelector), null);
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.getState().currentBatchUsed, 1);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(timers.active.size, 0);
  });
}

for (const failure of ['throw', 'timeout', 'zero', 'negative'] as const) {
  test(`falls back to visible text after ${failure} and retries expansion after route change and stop`, async (t) => {
    const timers = createTimerHarness(t);
    const expandTimeoutMs = failure === 'zero' ? 0 : failure === 'negative' ? -1 : Number.NaN;
    const h = harness(t, { expandTimeoutMs });
    const article = h.append();
    const clicks = clickMore(article, () => { if (failure === 'throw') throw new Error('click failed'); });
    h.controller.start();
    if (failure === 'timeout') {
      assert.deepEqual(h.calls, []);
      assert.deepEqual(timers.delays, [DEFAULT_EXPAND_TIMEOUT_MS]);
      assert.equal(timers.unrefCount, 1);
      assert.equal(h.activeExpands().length, 1);
      timers.expireAll();
    } else {
      assert.deepEqual(timers.delays, []);
    }
    await h.render();
    assert.equal(clicks(), 1);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(timers.active.size, 0);
    assert.equal(candidate(article).isTruncated, true);
    assertRoot(article);
    assert.deepEqual(h.calls, [fixtureId]);

    article.remove();
    const sameRoute = h.append();
    const sameRouteClicks = clickMore(sameRoute);
    h.intersect(sameRoute);
    await h.render();
    assert.equal(sameRouteClicks(), 0);
    assertRoot(sameRoute);
    assert.deepEqual(h.calls, [fixtureId]);

    sameRoute.remove();
    const nextRoute = h.append();
    const nextRouteClicks = clickMore(nextRoute);
    h.navigate('/explore');
    await h.render();
    assert.equal(nextRouteClicks(), 1);
    timers.expireAll();
    await h.render();

    h.controller.stop();
    const restarted = h.append();
    nextRoute.remove();
    const restartClicks = clickMore(restarted);
    h.controller.start();
    await h.render();
    assert.equal(restartClicks(), 1);
    timers.expireAll();
    await h.render();
    assert.equal(timers.active.size, 0);
  });
}

test('retains visible original text if the fallback translation also fails', async (t) => {
  const h = harness(t, {
    expandTimeoutMs: 0,
    translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable'),
  });
  const article = h.append();
  const { textEl, rawText } = candidate(article);
  h.controller.start();
  await h.render();
  assertRoot(article, 'failed');
  assert.equal(candidate(article).rawText, rawText);
  assert.notEqual(textEl.style.display, 'none');
  assert.deepEqual(h.calls, [fixtureId]);
});

test('a new article for the same tweet takes over immediately after the previous article detaches', async (t) => {
  const timers = createTimerHarness(t);
  const cache = createCache();
  const h = harness(t, { persistentCache: cache.store, initialBatchSize: 1 });
  const oldArticle = h.append();
  const oldClicks = clickMore(oldArticle);
  h.controller.start();
  await h.render();
  assertRoot(oldArticle, 'loading');
  const [oldObserver] = h.activeExpands();
  oldArticle.remove();
  const replacement = h.append();
  const replacementClicks = clickMore(replacement);
  h.intersect(replacement);
  await h.render();
  assert.equal(oldObserver.active, false);
  assert.equal(oldArticle.querySelector(rootSelector), null);
  assert.equal(oldClicks(), 1);
  assert.equal(replacementClicks(), 1);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assert.equal(timers.active.size, 1);
  assertRoot(replacement, 'loading');
  oldObserver.deliver();
  expand(replacement);
  h.notify(replacement);
  await h.render();
  assertTailLinks(assertRoot(replacement));
  assert.deepEqual(h.calls, [fixtureId]);
  assert.equal(timers.active.size, 0);
});

for (const path of ['scan', 'cache commit', 'standby refill'] as const) {
  test(`a synchronous click navigation stops the ${path} loop without arming an observer or timer`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = path === 'cache commit' ? createCache() : null;
    const h = harness(t, { persistentCache: cache?.store, initialBatchSize: 2 });
    const firstBatch = path === 'standby refill' ? [h.append('7001', false), h.append('7002', false)] : [];
    const first = h.append();
    const later = h.append(path === 'cache commit' ? fixtureId : '7003');
    const firstClicks = clickMore(first, () => h.setRoute('/compose/post'));
    const laterClicks = clickMore(later);
    h.controller.start();
    if (firstBatch.length) {
      await h.render();
      assert.equal(h.controller.getState().standbyCount, 2);
      assert.equal(firstClicks(), 0);
      h.intersect(...firstBatch);
      h.scrollTo(100);
    }
    await h.render();

    assert.equal(firstClicks(), 1);
    assert.equal(laterClicks(), 0);
    assert.equal(h.controller.getState().currentRoute, '/compose/post');
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.equal(first.querySelector(rootSelector), null);
    assert.equal(later.querySelector(rootSelector), null);
    assert.deepEqual(h.calls, firstBatch.map((article) => extractTweetId(article)));
    assert.equal(h.observers.length, 1, 'Only the document-level observer was created');
    assert.deepEqual(timers.delays, []);
  });
}

test('an admitted expansion waits for non-empty outer text and synchronously uses new memory cache', async (t) => {
  const timers = createTimerHarness(t);
  const cache = createCache();
  const h = harness(t, { persistentCache: cache.store, expandTimeoutMs: 80 });
  await h.controller.bootstrap();
  const article = h.append();
  const reference = article.cloneNode(true) as HTMLElement;
  expand(reference);
  const incoming = entryFor(reference, 'openai', '另一页保存的全文译文');
  h.controller.start();
  await h.render();
  assert.deepEqual(timers.delays, [80]);
  assertRoot(article, 'loading');
  const textEl = expand(article);
  const children = [...textEl.childNodes];
  textEl.replaceChildren();
  h.notify(article);
  assert.equal(h.activeExpands().length, 1);

  h.publish(incoming);
  const readsBefore = cache.reads.length;
  textEl.append(...children);
  h.notify(article);
  await h.render();
  assert.equal(cache.reads.length, readsBefore);
  assert.deepEqual(h.calls, []);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  const root = assertRoot(article);
  assert.equal(root.getAttribute('data-xat-tier'), 'llm');
  assertTailLinks(root);
  assert.equal(timers.active.size, 0);
});

for (const view of ['translation', 'original', 'original after replacement', 'replacement with new LLM cache'] as const) {
  test(`an immediate cache hit expands in the background and preserves the ${view} view`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    await h.controller.bootstrap();
    const article = h.append();
    const original = candidate(article).textEl;
    const reference = article.cloneNode(true) as HTMLElement;
    expand(reference);
    const showingOriginal = view.startsWith('original');
    const replacement = view.includes('replacement');
    cache.seed(entryFor(view === 'translation' ? article : reference, 'x-native'));
    const clicks = clickMore(article, () => assertRoot(article));
    h.controller.start();
    await h.render();
    assert.equal(clicks(), 1);
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.equal(timers.active.size, 1);
    const initialRoot = assertRoot(article);
    assert.equal(initialRoot.getAttribute('data-xat-tier'), 'free');
    assert.equal(initialRoot.querySelector('a[href]'), null);
    if (showingOriginal) find<HTMLButtonElement>(initialRoot, '[data-xat-toggle]').click();
    if (view === 'replacement with new LLM cache') h.publish(entryFor(reference, 'openai', '跨页保存的大模型全文译文'));

    const newText = expand(article, replacement);
    const readsBefore = cache.reads.length;
    h.notify(article);
    await h.render();

    const root = assertRoot(article);
    assert.equal(timers.active.size, 0);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(cache.reads.length, readsBefore);
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.notEqual(root, initialRoot);
    assert.equal(newText.nextElementSibling, root);
    assertTailLinks(root);
    if (replacement) assert.equal(original.isConnected, false);
    if (showingOriginal) {
      const toggle = find<HTMLButtonElement>(root, '[data-xat-toggle]');
      assert.equal(newText.style.display, '');
      assert.equal(find(root, '[data-xat-body]').style.display, 'none');
      assert.equal(toggle.textContent, '看译文');
      assertTailLinks(newText);
      toggle.click();
      assert.equal(newText.style.display, 'none');
      assert.equal(find(root, '[data-xat-body]').style.display, '');
      assertTailLinks(root);
    } else {
      assert.equal(newText.style.display, 'none');
      if (replacement) {
        assert.equal(root.getAttribute('data-xat-tier'), 'llm');
        assert.match(root.textContent ?? '', /跨页保存的大模型全文译文/);
      }
    }
  });
}

for (const kind of ['old truncated offline', 'edited full tail'] as const) {
  test(`an expanded post with an incompatible ${kind} cache translates the full text again`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    const reference = article.cloneNode(true) as HTMLElement;
    if (kind === 'edited full tail') expand(reference, false, ' Previous wording for the report.');
    cache.seed(entryFor(reference, 'chrome-offline', '现已过时的译文'));
    h.controller.start();
    await h.render();
    const oldRoot = assertRoot(article);
    assert.match(oldRoot.textContent ?? '', /现已过时的译文/);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.deepEqual(h.calls, []);

    expand(article, kind === 'edited full tail');
    h.notify(article);
    await h.render();
    assert.equal(oldRoot.isConnected, false);
    assertTailLinks(assertRoot(article));
    assert.deepEqual(h.calls, [fixtureId]);
    assert.equal(h.controller.getState().currentBatchUsed, 1);
    assert.equal(cache.saved(fixtureId).sourceHash, sourceOf(article).sourceHash);
    assert.equal(cache.saved(fixtureId).sourceTruncated, false);
    assert.equal(timers.active.size, 0);
  });
}

for (const failure of ['timeout', 'throw'] as const) {
  test(`a cache-hit expansion ${failure} preserves the mounted translation and prevents repeated clicks`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    cache.seed(entryFor(article, 'x-native'));
    const clicks = clickMore(article, () => {
      if (failure === 'throw') throw new Error('click failed');
    });
    h.controller.start();
    await h.render();
    const initialRoot = assertRoot(article);
    assert.equal(timers.active.size, failure === 'timeout' ? 1 : 0);
    timers.expireAll();
    await h.render();

    assert.equal(assertRoot(article), initialRoot);
    assert.equal(clicks(), 1);
    assert.equal(timers.active.size, 0);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(candidate(article).isTruncated, true);

    const remount = h.append();
    const remountClicks = clickMore(remount);
    article.remove();
    h.intersect(remount);
    await h.render();
    assertRoot(remount);
    assert.equal(remountClicks(), 0);
    assert.deepEqual(h.calls, []);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
  });
}

for (const action of ['root replacement', 'enqueue on another article', 'manual LLM', 'manual retry'] as const) {
  test(`cancels the old cache-hit observer on ${action}`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const modelResponse = deferred<ExtensionResponse>();
    const h = harness(t, {
      persistentCache: cache.store,
      sendMessage: (message) => message.type === 'TRANSLATE_WITH_OPENAI'
        ? modelResponse.promise
        : Promise.resolve({ ok: true, cancelled: true }),
      translate: async (tweetId) => action === 'manual retry'
        ? errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable')
        : okResult(translation(tweetId)),
    });
    const failedArticle = action === 'manual retry' ? h.append(fixtureId, false) : null;
    h.controller.start();
    await h.render();
    if (failedArticle) assertRoot(failedArticle, 'failed');

    const article = h.append();
    cache.seed(entryFor(article, 'x-native', '已有缓存译文'));
    h.intersect(article);
    await h.render();
    const oldRoot = assertRoot(article);
    const [observer] = h.activeExpands();
    assert.ok(observer);
    assert.equal(timers.active.size, 1);

    let changedArticle = article;
    if (action === 'manual LLM' || action === 'manual retry') {
      const target = failedArticle ?? article;
      const button = find<HTMLButtonElement>(assertRoot(target, failedArticle ? 'failed' : 'translated'),
        failedArticle ? '[data-xat-retry]' : '[data-xat-llm-retranslate]');
      target.remove();
      button.click();
      assert.equal(observer.active, true, 'An invalid manual action leaves expansion running');
      h.doc.body.append(target);
      button.click();
      assert.equal(observer.active, false);
      if (action === 'manual LLM') {
        assert.equal(h.messages[0]?.type, 'TRANSLATE_WITH_OPENAI');
        modelResponse.resolve({ ok: true, openaiTranslation: { tweetId: fixtureId, content: '手动翻译结果' } });
      }
    } else {
      if (action === 'enqueue on another article') changedArticle = h.append(fixtureId, false);
      find(candidate(changedArticle).textEl, 'span').textContent = 'An unrelated edit invalidates the old cache.';
      h.controller.handleArticleVisible(changedArticle);
      if (action === 'root replacement') assert.equal(observer.active, false);
      assert.equal(oldRoot.isConnected, action === 'enqueue on another article');
    }
    await h.render();

    assert.equal(observer.active, false);
    assert.equal(timers.active.size, 0);
    assert.equal(h.activeExpands().length, 0);
    const settled = assertRoot(failedArticle ?? changedArticle);
    if (action === 'manual LLM') {
      assert.equal(settled.getAttribute('data-xat-tier'), 'llm');
      assert.match(settled.textContent ?? '', /手动翻译结果/);
      assert.deepEqual(h.calls, []);
      assert.equal(h.messages.length, 1);
    } else {
      assert.deepEqual(h.calls, [fixtureId]);
      assert.deepEqual(h.messages, []);
    }
    observer.deliver();
    timers.expireAll();
    assert.equal(assertRoot(failedArticle ?? changedArticle), settled);
  });
}

for (const mode of ['admit', 'cache-hit'] as const) {
  test(`a recycled ${mode} article clears its old root and processes the new tweet`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    const { textEl } = candidate(article);
    textEl.style.display = 'inline';
    if (mode === 'cache-hit') cache.seed(entryFor(article, 'x-native'));
    h.controller.start();
    await h.render();
    assertRoot(article, mode === 'admit' ? 'loading' : 'translated');
    assert.equal(textEl.style.display, mode === 'admit' ? 'inline' : 'none');
    assert.deepEqual(h.calls, []);

    setTweetId(article, '8001');
    expand(article);
    h.notify(article);
    assert.equal(textEl.style.display, 'inline');
    assert.equal(textEl.hasAttribute('data-xat-hidden'), false);
    assert.equal(textEl.hasAttribute('data-xat-prev-display'), false);
    assert.equal(article.querySelector(`[data-xat-root="${fixtureId}"]`), null);
    await h.render();

    assertTailLinks(assertRoot(article));
    assert.deepEqual(h.calls, ['8001']);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(timers.active.size, 0);
  });
}

for (const action of ['stop', 'SPA route', 'compose overlay'] as const) {
  test(`teardown on ${action} disconnects both modes and clears timers`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const missed = h.append('9001');
    const hit = h.append();
    const admitClicks = clickMore(missed);
    const cacheClicks = clickMore(hit);
    cache.seed(entryFor(hit, 'x-native'));
    h.controller.start();
    await h.render();
    const [first, second] = h.activeExpands();
    assert.ok(first && second);
    assert.equal(timers.active.size, 2);
    assert.equal(timers.unrefCount, 2);
    assertRoot(missed, 'loading');
    const mounted = assertRoot(hit);
    const generation = h.controller.getState().generation;

    if (action === 'stop') h.controller.stop();
    else h.navigate(action === 'SPA route' ? '/explore' : '/compose/post');
    assert.ok(h.controller.getState().generation > generation);
    assert.equal(first.active, false);
    assert.equal(second.active, false);
    assert.equal(timers.active.size, 0);
    assert.equal(missed.querySelector(rootSelector), null);
    if (action === 'stop') assert.equal(hit.querySelector(rootSelector), null);
    else assert.equal(assertRoot(hit), mounted);
    first.deliver();
    second.deliver();
    timers.expireAll();
    await h.render();
    assert.deepEqual(h.calls, []);

    if (action === 'compose overlay') {
      h.navigate('/home');
      await h.render();
      assert.equal(admitClicks(), 1);
      assert.equal(cacheClicks(), 1);
      assert.equal(assertRoot(hit), mounted);
      assertRoot(missed);
      assert.deepEqual(h.calls, ['9001']);
      assert.equal(timers.active.size, 0);
    } else if (action === 'stop') {
      assert.equal(h.observers.every((record) => !record.active), true);
      h.controller.start();
      await h.render();
      assert.equal(admitClicks(), 2);
      assert.equal(cacheClicks(), 2);
      h.controller.stop();
      assert.equal(timers.active.size, 0);
    }
  });
}

for (const trigger of ['return from compose', 'scan after timeout', 'visibility after timeout'] as const) {
  test(`rebinds a stale translation root to the replacement text on ${trigger}`, async (t) => {
    const timers = createTimerHarness(t);
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    const reference = article.cloneNode(true) as HTMLElement;
    expand(reference);
    cache.seed(entryFor(reference, 'x-native'));
    const clicks = clickMore(article);
    h.controller.start();
    await h.render();
    const stale = assertRoot(article);
    assert.equal(clicks(), 1);

    if (trigger === 'return from compose') h.navigate('/compose/post');
    else timers.expireAll();
    assert.equal(h.activeExpands().length, 0);
    const fullText = expand(article, true);
    assert.equal(fullText.nextElementSibling, stale);
    if (trigger === 'return from compose') h.navigate('/home');
    else if (trigger === 'scan after timeout') h.scan();
    else h.controller.handleArticleVisible(article);
    await h.render();

    const root = assertRoot(article);
    assert.equal(stale.isConnected, false);
    assert.equal(fullText.nextElementSibling, root);
    assert.equal(fullText.style.display, 'none');
    assertTailLinks(root);
    find<HTMLButtonElement>(root, '[data-xat-toggle]').click();
    assert.equal(fullText.style.display, '');
    assert.equal(find(root, '[data-xat-body]').style.display, 'none');
    assert.deepEqual(h.calls, []);
    assert.equal(timers.active.size, 0);
  });
}

for (const change of ['recycled tweet', 'incompatible source'] as const) {
  test(`revalidates a scheduled cache mount after ${change}`, async (t) => {
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    cache.seed(entryFor(article, 'x-native', '过期 DOM 绑定的缓存译文'));
    let staleTranslationAtClick: boolean | undefined;
    const clicks = clickMore(article, () => {
      staleTranslationAtClick = article.querySelector('[data-xat-state="translated"]') !== null;
      expand(article);
    });
    h.controller.start();
    await settle();
    assert.deepEqual(cache.reads, [[makeCacheKey(fixtureId)]]);
    assert.equal(article.querySelector(rootSelector), null);

    if (change === 'recycled tweet') {
      setTweetId(article, '9401');
    } else {
      find(candidate(article).textEl, 'span').textContent = 'An unrelated new source replaced the cached text.';
      find(article, moreSelector).setAttribute('type', 'submit');
    }
    await h.render();
    if (change === 'recycled tweet') {
      assert.equal(clicks(), 0);
      assert.equal(h.controller.getState().currentBatchUsed, 0);
      assert.deepEqual(h.calls, []);
      await h.render();
      assert.equal(clicks(), 1);
      assert.equal(staleTranslationAtClick, false);
      assert.deepEqual(h.calls, ['9401']);
      assert.equal(h.controller.getState().currentBatchUsed, 1);
      assert.doesNotMatch(assertRoot(article).textContent ?? '', /过期 DOM 绑定的缓存译文/);
    } else {
      assert.equal(clicks(), 0);
      await h.render();
      assert.deepEqual(h.calls, [fixtureId]);
      assert.doesNotMatch(assertRoot(article).textContent ?? '', /过期 DOM 绑定的缓存译文/);
      assert.equal(cache.saved(fixtureId).sourceHash, sourceOf(article).sourceHash);
    }
  });
}

test('checks the tweet identity immediately before clicking an admitted expand button', (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t);
  const article = h.append();
  const clicks = clickMore(article);
  const insertBefore = article.insertBefore.bind(article);
  t.mock.method(article, 'insertBefore', (node: Element, reference: Node | null) => {
    if (node.getAttribute('data-xat-state') === 'loading') setTweetId(article, '9402');
    return insertBefore(node, reference);
  });
  h.controller.start();
  assert.equal(extractTweetId(article), '9402');
  assert.equal(clicks(), 0);
  assert.equal(article.querySelector(rootSelector), null);
  assert.equal(timers.active.size, 0);
  assert.deepEqual(h.calls, []);
});

test('a detached expansion keeps its admission after the scheduler opens the next batch', async (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t, { initialBatchSize: 2 });
  const first = h.append();
  const ordinary = h.append('9501', false);
  h.append('9502', false);
  h.controller.start();
  await h.render();
  const [oldObserver] = h.activeExpands();
  assert.ok(oldObserver);
  assert.equal(h.controller.getState().standbyCount, 1);
  h.intersect(first, ordinary);
  h.scrollTo(100);
  await h.render();
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assert.deepEqual(h.calls, ['9501', '9502']);

  first.remove();
  const replacement = h.append();
  const clicks = clickMore(replacement, () => expand(replacement));
  h.intersect(replacement);
  await h.render();
  assert.equal(clicks(), 1);
  assert.equal(oldObserver.active, false);
  assert.equal(timers.active.size, 0);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assert.deepEqual(h.calls, ['9501', '9502', fixtureId]);
  assertTailLinks(assertRoot(replacement));
});

for (const path of ['queue', 'memory cache', 'timeout'] as const) {
  test(`a live duplicate shares the first expansion result through ${path}`, async (t) => {
    const timers = createTimerHarness(t);
    const h = harness(t, { initialBatchSize: 1 });
    await h.controller.bootstrap();
    const first = h.append();
    const firstClicks = clickMore(first);
    h.controller.start();
    const duplicate = h.append();
    replaceWithLink(find(duplicate, moreSelector));
    const duplicateClicks = clickMore(duplicate);
    h.intersect(duplicate);
    assert.equal(firstClicks(), 1);
    assert.equal(duplicateClicks(), 0);
    assert.equal(h.controller.getState().standbyCount, 0);

    if (path === 'timeout') timers.expireAll();
    else {
      expand(first);
      if (path === 'memory cache') h.publish(entryFor(first, 'openai', '同一帖子的全文译文'));
      h.notify(first);
    }
    await h.render();

    assert.deepEqual(h.calls, path === 'memory cache' ? [] : [fixtureId]);
    assert.equal(h.controller.getState().currentBatchUsed, 1);
    assert.equal(timers.active.size, 0);
    const firstRoot = assertRoot(first);
    const duplicateRoot = assertRoot(duplicate);
    assert.equal(duplicateClicks(), 0);
    assert.equal(candidate(duplicate).isTruncated, true);
    assert.equal(candidate(duplicate).textEl.style.display, 'none');
    assert.equal(duplicateRoot.getAttribute('data-xat-tier'), firstRoot.getAttribute('data-xat-tier'));
    assert.match(find(duplicateRoot, '[data-xat-body]').textContent ?? '',
      path === 'memory cache' ? /同一帖子的全文译文/ : /完整报告说明了接下来的工作/);
  });
}

test('parking a cache-miss duplicate cancels the old cache-hit timer before standby unlock', async (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t, { initialBatchSize: 1 });
  await h.controller.bootstrap();
  const incumbent = h.append('9601', false);
  const old = h.append();
  h.publish(entryFor(old, 'openai'));
  h.controller.start();
  await h.render();
  assertRoot(old);
  const [observer] = h.activeExpands();
  assert.ok(observer);

  const standby = h.append();
  find(candidate(standby).textEl, 'span').textContent = 'An edited source now needs a new translation.';
  const clicks = clickMore(standby, () => expand(standby));
  h.controller.handleArticleVisible(standby);
  assert.equal(h.controller.getState().standbyCount, 1);
  assert.equal(observer.active, false);
  assert.equal(timers.active.size, 0);
  timers.expireAll();
  assert.equal(clicks(), 0);

  h.intersect(incumbent);
  h.scrollTo(100);
  await h.render();
  assert.equal(clicks(), 1);
  assert.deepEqual(h.calls, ['9601', fixtureId]);
  assertTailLinks(assertRoot(standby));
});

for (const change of ['in place', 'replacement', 'second edit'] as const) {
  test(`refreshes an admitted source once when the full text arrives behind a busy queue (${change})`, async (t) => {
    const cache = createCache();
    const blocker = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
    const retryResult = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
    const h = harness(t, {
      persistentCache: cache.store,
      translate: (tweetId) => (tweetId === '9701' ? blocker : retryResult).promise,
    });
    h.append('9701', false);
    const article = h.append();
    const reference = article.cloneNode(true) as HTMLElement;
    const fullText = expand(reference);
    const clicks = clickMore(article);
    h.controller.start();
    await h.render();
    assert.deepEqual(h.calls, ['9701']);

    find(article, moreSelector).remove();
    h.notify(article);
    assert.equal(h.activeExpands().length, 0);
    assertRoot(article, 'loading');
    const intermediate = sourceOf(article);
    assert.equal(intermediate.sourceTruncated, false);
    const textEl = candidate(article).textEl;
    if (change === 'replacement') textEl.replaceWith(fullText);
    else textEl.replaceChildren(...fullText.childNodes);
    assert.notEqual(sourceOf(article).sourceHash, intermediate.sourceHash);
    blocker.resolve(okResult(translation('9701')));
    await h.render();
    assert.deepEqual(h.calls, ['9701', fixtureId]);
    if (change === 'second edit') {
      find(candidate(article).textEl, 'span').textContent = 'The post was edited again after the one allowed retry.';
    }
    retryResult.resolve(okResult(translation(fixtureId)));
    await h.render();

    assert.equal(clicks(), 1);
    assert.deepEqual(h.calls, ['9701', fixtureId]);
    assert.equal(h.controller.getState().currentBatchUsed, 2);
    if (change === 'second edit') {
      assert.equal(article.querySelector(rootSelector), null);
      assert.notEqual(cache.saved(fixtureId).sourceHash, sourceOf(article).sourceHash);
    } else {
      assertTailLinks(assertRoot(article));
      assert.equal(cache.saved(fixtureId).sourceHash, sourceOf(article).sourceHash);
    }
  });
}

for (const result of ['success', 'error', 'cancelled'] as const) {
  test(`finishing a folded LLM request after expansion handles ${result} without replacing the old translation`, async (t) => {
    const cache = createCache();
    const response = deferred<ExtensionResponse>();
    const retryResponse = deferred<ExtensionResponse>();
    let requests = 0;
    const h = harness(t, {
      persistentCache: cache.store,
      sendMessage: (message) => message.type === 'TRANSLATE_WITH_OPENAI'
        ? (++requests === 1 ? response.promise : retryResponse.promise)
        : Promise.resolve({ ok: true, cancelled: true }),
    });
    const article = h.append();
    cache.seed(entryFor(article, 'chrome-offline', '之前的免费译文'));
    h.controller.start();
    await h.render();
    assert.equal(h.activeExpands().length, 1);
    const root = assertRoot(article);
    find<HTMLButtonElement>(root, '[data-xat-llm-retranslate]').click();
    assert.equal(h.activeExpands().length, 0);
    const textEl = expand(article);
    h.controller.handleArticleVisible(article);
    assert.equal(assertRoot(article), root);
    assert.equal(textEl.style.display, 'none');
    find(root, '[data-xat-llm-status="loading"]');

    const code = result === 'error' ? 'OPENAI_NETWORK_ERROR' : 'OPENAI_CANCELLED';
    response.resolve(result === 'success'
      ? { ok: true, openaiTranslation: { tweetId: fixtureId, content: '只基于截断正文的结果' } }
      : { ok: false, error: code, openaiError: { code, message: 'Request ended' } });
    await settle();
    h.controller.handleArticleVisible(article);
    await h.render();
    assert.equal(assertRoot(article), root);
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /之前的免费译文/);
    assert.deepEqual(h.calls, []);
    assert.equal(requests, 1);
    if (result === 'cancelled') {
      assert.equal(root.querySelector('[data-xat-llm-status]'), null);
      return;
    }
    h.controller.handleArticleVisible(article);
    const error = find(root, '[data-xat-llm-status="error"]');
    assert.match(error.textContent ?? '', /正文已展开，请重试全文/);
    find<HTMLButtonElement>(error, '[data-xat-llm-retry]').click();
    const retry = h.messages[1];
    assert.equal(retry?.type, 'TRANSLATE_WITH_OPENAI');
    assert.match(retry.encodedText, /The full report explains the next steps/);
    retryResponse.resolve({ ok: true, openaiTranslation: { tweetId: fixtureId, content: '已按完整正文重试' } });
    await h.render();
    const updatedRoot = assertRoot(article);
    assert.equal(updatedRoot.getAttribute('data-xat-tier'), 'llm');
    assert.match(find(updatedRoot, '[data-xat-body]').textContent ?? '', /已按完整正文重试/);
    assertTailLinks(updatedRoot);
  });
}

for (const outcome of ['expanded', 'timeout'] as const) {
  test(`a failed post remount attaches to the matching manual request after ${outcome}`, async (t) => {
    const timers = createTimerHarness(t);
    const response = deferred<ExtensionResponse>();
    const h = harness(t, {
      translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable'),
      sendMessage: () => response.promise,
    });
    const failed = h.append();
    if (outcome === 'expanded') expand(failed);
    else replaceWithLink(find(failed, moreSelector));
    h.controller.start();
    await h.render();
    find<HTMLButtonElement>(assertRoot(failed, 'failed'), '[data-xat-llm-retranslate]').click();
    assert.deepEqual(h.calls, [fixtureId]);
    failed.remove();

    const remount = h.append();
    const originalLine = find(candidate(remount).textEl, 'span');
    const lineBeforeClick = originalLine.textContent;
    if (outcome === 'timeout') originalLine.textContent = 'This intermediate text has a different fingerprint.';
    const clicks = clickMore(remount);
    h.intersect(remount);
    assert.equal(clicks(), 1);
    assertRoot(remount, 'loading');
    if (outcome === 'expanded') {
      expand(remount, true);
      h.notify(remount);
    } else {
      originalLine.textContent = lineBeforeClick;
      timers.expireAll();
    }
    await h.render();
    const attached = assertRoot(remount, 'failed');
    find(attached, '[data-xat-llm-status="loading"]');
    assert.deepEqual(h.calls, [fixtureId]);
    assert.equal(h.activeExpands().length, 0);
    assert.equal(timers.active.size, 0);

    response.resolve({ ok: true, openaiTranslation: { tweetId: fixtureId, content: '重挂后收到的大模型译文' } });
    await h.render();
    const root = assertRoot(remount);
    assert.equal(root.getAttribute('data-xat-tier'), 'llm');
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /重挂后收到的大模型译文/);
    assert.deepEqual(h.calls, [fixtureId]);
  });
}

test('a failed expansion stays suppressed on a same-route remount even without a translation cache', async (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t, { translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable') });
  const article = h.append();
  const clicks = clickMore(article);
  h.controller.start();
  timers.expireAll();
  await h.render();
  assert.equal(clicks(), 1);
  assertRoot(article, 'failed');
  assert.equal(h.controller.getState().cacheSize, 0);
  article.remove();

  const remount = h.append();
  const remountClicks = clickMore(remount);
  h.intersect(remount);
  await h.render();
  assert.equal(remountClicks(), 0);
  assertRoot(remount, 'failed');
  assert.deepEqual(h.calls, [fixtureId, fixtureId]);
  assert.equal(h.controller.getState().cacheSize, 0);
  assert.equal(timers.active.size, 0);
});

test('a full duplicate retried after a truncated offline result retains the original batch admission', async (t) => {
  const timers = createTimerHarness(t);
  const sources: string[] = [];
  const freeTierTranslator = createFreeTierTranslator({
    translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Native translation unavailable'),
    offlineAdapter: {
      ...createChromeOfflineAdapter(),
      async translate({ tweetId, textEl }) {
        if (tweetId === fixtureId) sources.push(textEl.textContent ?? '');
        return okResult(translation(tweetId));
      },
    },
  });
  const h = harness(t, { initialBatchSize: 2, freeTierTranslator });
  const first = h.append();
  const ordinary = h.append('9801', false);
  h.append('9802', false);
  h.controller.start();
  const duplicate = h.append();
  h.intersect(duplicate);
  expand(duplicate);
  h.intersect(ordinary);
  h.scrollTo(100);
  await h.render();
  assert.equal(h.controller.getState().currentBatchUsed, 1);

  timers.expireAll();
  await h.render();
  await h.render();
  assert.equal(sources.length, 2);
  assert.doesNotMatch(sources[0], /full report/);
  assert.match(sources[1], /full report/);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assertRoot(first);
  assertTailLinks(assertRoot(duplicate));
});

test('the scan remounts a replaced cached body with its original view selected', async (t) => {
  const timers = createTimerHarness(t);
  const h = harness(t);
  await h.controller.bootstrap();
  const article = h.append();
  const reference = article.cloneNode(true) as HTMLElement;
  expand(reference);
  h.publish(entryFor(reference, 'openai'));
  h.controller.start();
  await h.render();
  const old = assertRoot(article);
  find<HTMLButtonElement>(old, '[data-xat-toggle]').click();
  timers.expireAll();
  const textEl = expand(article, true);
  h.scan();
  await h.render();

  const root = assertRoot(article);
  const toggle = find<HTMLButtonElement>(root, '[data-xat-toggle]');
  assert.equal(old.isConnected, false);
  assert.equal(toggle.textContent, '看译文');
  assert.equal(textEl.style.display, '');
  assert.equal(find(root, '[data-xat-body]').style.display, 'none');
  toggle.click();
  assertTailLinks(root);
  assert.equal(textEl.style.display, 'none');
  assert.deepEqual(h.calls, []);
  assert.equal(h.controller.getState().currentBatchUsed, 0);
});

for (const trigger of ['scan', 'visibility'] as const) {
  test(`the ${trigger} rebinds free retry after React replaces a failed post body`, async (t) => {
    const h = harness(t, { translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable') });
    const article = h.append(fixtureId, false);
    h.controller.start();
    await h.render();
    const oldRoot = assertRoot(article, 'failed');
    const { textEl } = candidate(article);
    const replacement = textEl.cloneNode(true) as HTMLElement;
    textEl.replaceWith(replacement);
    if (trigger === 'scan') h.scan();
    else h.controller.handleArticleVisible(article);
    await h.render();

    const failed = assertRoot(article, 'failed');
    assert.equal(oldRoot.isConnected, false);
    assert.equal(replacement.nextElementSibling === failed, true);
    assert.deepEqual(h.calls, [fixtureId]);
    find<HTMLButtonElement>(failed, '[data-xat-retry]').click();
    await h.render();
    assert.deepEqual(h.calls, [fixtureId, fixtureId]);
    assertRoot(article, 'failed');
  });
}

test('scans do not inspect observed bodies whose mounts are unchanged or from the previous route', async (t) => {
  const h = harness(t, { translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable') });
  const oldArticle = h.append(fixtureId, false);
  const ignored = h.append('9803', false);
  candidate(ignored).textEl.textContent = '这篇正文只使用中文。';
  h.controller.start();
  await h.render();
  const { textEl } = candidate(oldArticle);
  const oldQueries = t.mock.method(oldArticle, 'querySelectorAll');
  const ignoredQueries = t.mock.method(ignored, 'querySelectorAll');
  h.scan();
  await h.render();
  assert.equal(oldQueries.mock.callCount(), 0);
  assert.equal(ignoredQueries.mock.callCount(), 0);

  textEl.replaceWith(textEl.cloneNode(true));
  const newPage = h.append('9804', false);
  h.navigate('/explore');
  await h.render();
  assert.equal(oldQueries.mock.callCount(), 0);
  assert.equal(ignoredQueries.mock.callCount(), 0);
  assert.deepEqual(h.calls, [fixtureId, '9804']);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  assertRoot(newPage, 'failed');
});

test('a same-content React replacement behind a busy queue gets a new correctly bound translation', async (t) => {
  const blocked = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
  const h = harness(t, {
    translate: (tweetId) => tweetId === '9805' ? blocked.promise : Promise.resolve(okResult(translation(tweetId))),
  });
  h.append('9805', false);
  const article = h.append();
  clickMore(article, () => expand(article));
  h.controller.start();
  const loading = assertRoot(article, 'loading');
  const oldSource = sourceOf(article);
  const { textEl } = candidate(article);
  const replacement = textEl.cloneNode(true) as HTMLElement;
  textEl.replaceWith(replacement);
  assert.deepEqual(sourceOf(article), oldSource);
  blocked.resolve(okResult(translation('9805')));
  await h.render();
  await h.render();

  assert.equal(loading.isConnected, false);
  assert.equal(replacement.nextElementSibling === assertRoot(article), true);
  assertTailLinks(assertRoot(article));
  assert.deepEqual(h.calls, ['9805', fixtureId]);
  assert.equal(h.controller.getState().currentBatchUsed, 2);
});

test('a folded duplicate only mounts the result for the refreshed full source', async (t) => {
  const firstResult = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
  const refreshedResult = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
  let calls = 0;
  const h = harness(t, {
    translate: () => (++calls === 1 ? firstResult : refreshedResult).promise,
  });
  const article = h.append();
  h.controller.start();
  const duplicate = h.append();
  replaceWithLink(find(duplicate, moreSelector));
  h.intersect(duplicate);
  const fullText = expand(article);
  h.notify(article);
  fullText.append(' The report was updated.');
  firstResult.resolve(okResult(translation(fixtureId, '已失效的全文译文')));
  await h.render();
  assert.deepEqual(h.calls, [fixtureId, fixtureId]);
  assertRoot(duplicate, 'loading');
  assert.doesNotMatch(duplicate.textContent ?? '', /已失效的全文译文/);

  refreshedResult.resolve(okResult(translation(fixtureId, '刷新后的全文译文')));
  await h.render();
  assert.match(assertRoot(duplicate).textContent ?? '', /刷新后的全文译文/);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
});

test('a folded duplicate receiving a queued full translation also expands its safe button', async (t) => {
  const h = harness(t);
  const article = h.append();
  h.controller.start();
  const duplicate = h.append();
  const clicks = clickMore(duplicate, () => expand(duplicate));
  h.intersect(duplicate);
  expand(article);
  h.notify(article);
  await h.render();

  assert.equal(clicks(), 1);
  assert.equal(candidate(duplicate).isTruncated, false);
  assertTailLinks(assertRoot(duplicate));
  assert.deepEqual(h.calls, [fixtureId]);
  assert.equal(h.activeExpands().length, 0);
});

test('free translation failure gives a live duplicate with different text its own retry button', async (t) => {
  const h = harness(t, { translate: async () => errResult('X_NATIVE_UNAVAILABLE', 'Translation unavailable') });
  const article = h.append();
  h.controller.start();
  const duplicate = h.append();
  h.intersect(duplicate);
  expand(duplicate, false, ' A different ending for the duplicate.');
  expand(article);
  h.notify(article);
  await h.render();

  assertRoot(article, 'failed');
  find<HTMLButtonElement>(assertRoot(duplicate, 'failed'), '[data-xat-retry]').click();
  await h.render();
  assertRoot(duplicate, 'failed');
  assert.deepEqual(h.calls, [fixtureId, fixtureId]);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
});

for (const finish of ['observer', 'timeout'] as const) {
  test(`a disconnected expansion transfers its slot and remaining duplicates on ${finish}`, async (t) => {
    const timers = createTimerHarness(t);
    const h = harness(t, { initialBatchSize: 1 });
    const article = h.append();
    h.controller.start();
    const next = h.append();
    const last = h.append();
    const nextClicks = clickMore(next);
    const lastClicks = clickMore(last, () => expand(last));
    h.intersect(next, last);
    article.remove();
    if (finish === 'observer') h.notify(article);
    else timers.expireAll();

    assert.equal(nextClicks(), 1);
    assert.equal(lastClicks(), 0);
    assert.equal(article.querySelector(rootSelector), null);
    assert.equal(timers.active.size, 1);
    expand(next);
    h.notify(next);
    await h.render();
    assertTailLinks(assertRoot(next));
    assertTailLinks(assertRoot(last));
    assert.equal(lastClicks(), 1);
    assert.deepEqual(h.calls, [fixtureId]);
    assert.equal(h.controller.getState().currentBatchUsed, 1);
    assert.equal(h.controller.getState().standbyCount, 0);
    assert.equal(timers.active.size, 0);
  });
}

for (const code of ['OPENAI_NOT_CONFIGURED', 'OPENAI_PERMISSION_DENIED'] as const) {
  test(`a folded request keeps its ${code} hint after the source expands`, async (t) => {
    const cache = createCache();
    const response = deferred<ExtensionResponse>();
    const h = harness(t, { persistentCache: cache.store, sendMessage: () => response.promise });
    const article = h.append();
    cache.seed(entryFor(article, 'chrome-offline'));
    h.controller.start();
    await h.render();
    const root = assertRoot(article);
    find<HTMLButtonElement>(root, '[data-xat-llm-retranslate]').click();
    expand(article);
    response.resolve({ ok: false, error: code, openaiError: { code, message: 'Cannot start translation' } });
    await h.render();
    h.controller.handleArticleVisible(article);
    await h.render();

    assert.equal(assertRoot(article) === root, true);
    assert.match(find(root, '[data-xat-llm-status="hint"]').textContent ?? '',
      code === 'OPENAI_NOT_CONFIGURED' ? /未配置模型/ : /测试连接.*授权/);
    assert.equal(root.querySelector('[data-xat-llm-retry]'), null);
    assert.deepEqual(h.calls, []);
  });
}

for (const outcome of ['success', 'failure'] as const) {
  test(`an incompatible origin does not reschedule frames and the LLM-only remount settles on ${outcome}`, async (t) => {
    const cache = createCache();
    const fullResponse = deferred<ExtensionResponse>();
    const interrupted = deferred<ExtensionResponse>();
    const code = 'OPENAI_NETWORK_ERROR';
    const failure = { ok: false, error: code, openaiError: { code, message: 'Network error' } } as const;
    const hintCode = 'OPENAI_PERMISSION_DENIED';
    const hint = { ok: false, error: hintCode, openaiError: { code: hintCode, message: 'No permission' } } as const;
    const cancelled = { ok: false, error: 'OPENAI_CANCELLED' } as const;
    const responses = [Promise.resolve(failure), fullResponse.promise, Promise.resolve(hint), interrupted.promise];
    let requests = 0;
    const h = harness(t, {
      persistentCache: cache.store,
      sendMessage: (message) => message.type === 'TRANSLATE_WITH_OPENAI'
        ? (responses[requests++] ?? Promise.resolve(cancelled))
        : Promise.resolve({ ok: true, cancelled: true }),
    });
    const article = h.append();
    cache.seed(entryFor(article, 'chrome-offline', '之前的截断译文'));
    h.controller.start();
    await h.render();
    const old = assertRoot(article);
    find<HTMLButtonElement>(old, '[data-xat-llm-retranslate]').click();
    expand(article);
    await h.render();
    find<HTMLButtonElement>(old, '[data-xat-llm-retry]').click();
    assert.equal(requests, 2);
    const remount = h.append();
    expand(remount);
    h.controller.handleArticleVisible(remount);
    assert.equal(h.drawFrame(), 0, 'No incompatible cache mount may schedule another frame');
    const loading = assertRoot(remount, 'loading');
    assert.match(loading.textContent ?? '', /大模型翻译中/);
    h.controller.handleArticleVisible(remount);
    assert.equal(assertRoot(remount, 'loading') === loading, true);
    assert.deepEqual(h.calls, []);

    if (outcome === 'success') {
      h.scan();
      assert.equal(h.drawFrame(), 0);
      const { textEl } = candidate(remount);
      textEl.replaceWith(textEl.cloneNode(true));
      h.scan();
      assert.equal(h.drawFrame(), 0);
      assert.equal(loading.isConnected, false);
      assert.match(assertRoot(remount, 'loading').textContent ?? '', /大模型翻译中/);
    }

    fullResponse.resolve(outcome === 'success'
      ? { ok: true, openaiTranslation: { tweetId: fixtureId, content: '大模型全文译文' } }
      : failure);
    await h.render();
    if (outcome === 'success') {
      assert.equal(assertRoot(remount).getAttribute('data-xat-tier'), 'llm');
      assertTailLinks(assertRoot(remount));
    } else {
      h.controller.handleArticleVisible(article);
      h.controller.handleArticleVisible(remount);
      await h.render();
      assert.equal(assertRoot(article) === old, true);
      const error = find(old, '[data-xat-llm-status="error"]');
      assert.doesNotMatch(error.textContent ?? '', /正文已展开/);
      find(error, '[data-xat-llm-retry]');
      const remountedFailure = assertRoot(remount, 'failed');
      const action = find<HTMLButtonElement>(remountedFailure, '[data-xat-llm-retranslate]');
      find<HTMLButtonElement>(remountedFailure, '[data-xat-llm-retry]').click();
      await h.render();
      assert.match(find(remountedFailure, '[data-xat-llm-status="hint"]').textContent ?? '', /测试连接/);
      assert.equal(action.disabled, false);
      action.click();
      assert.equal(requests, 4);
      assert.equal(action.disabled, true);
      h.navigate('/compose/post');
      assert.equal(h.messages.at(-1)?.type, 'CANCEL_OPENAI_REQUEST');
      assert.equal(action.disabled, false);
      interrupted.resolve(cancelled);
      h.navigate('/home');
      action.click();
      assert.equal(requests, 5);
      await h.render();
      assert.equal(action.disabled, false);
    }
    assert.deepEqual(h.calls, []);
  });
}

test('a full cache from another tab can replace a stale folded-request retry row', async (t) => {
  const cache = createCache();
  const h = harness(t, {
    persistentCache: cache.store,
    sendMessage: async () => ({
      ok: false, error: 'OPENAI_NETWORK_ERROR',
      openaiError: { code: 'OPENAI_NETWORK_ERROR', message: 'Network error' },
    }),
  });
  await h.controller.bootstrap();
  const article = h.append();
  cache.seed(entryFor(article, 'chrome-offline'));
  h.controller.start();
  await h.render();
  const root = assertRoot(article);
  find<HTMLButtonElement>(root, '[data-xat-llm-retranslate]').click();
  expand(article);
  await h.render();
  find(root, '[data-xat-llm-retry]');
  h.publish(entryFor(article, 'openai', '其他标签页生成的全文'));
  h.controller.handleArticleVisible(article);
  await h.render();

  const updated = assertRoot(article);
  assert.equal(root.isConnected, false);
  assert.equal(updated.getAttribute('data-xat-tier'), 'llm');
  assert.match(updated.textContent ?? '', /其他标签页生成的全文/);
  assert.equal(updated.querySelector('[data-xat-llm-status]'), null);
  assertTailLinks(updated);
  assert.deepEqual(h.calls, []);
});

test('revisiting a detached article clears its cancelled LLM loading and enables its action again', async (t) => {
  const model = deferred<ExtensionResponse>();
  const h = harness(t, {
    sendMessage: (message) => message.type === 'TRANSLATE_WITH_OPENAI' ? model.promise
      : Promise.resolve({ ok: true, cancelled: true }),
  });
  const article = h.append(fixtureId, false);
  h.controller.start();
  await h.render();
  const root = assertRoot(article);
  const button = find<HTMLButtonElement>(root, '[data-xat-llm-retranslate]');
  button.click();
  assert.equal(button.disabled, true);
  article.remove();
  h.dispatch('pagehide');
  assert.equal(h.messages.at(-1)?.type, 'CANCEL_OPENAI_REQUEST');
  find(root, '[data-xat-llm-status="loading"]');

  h.doc.body.append(article);
  h.controller.handleArticleVisible(article);
  assert.equal(root.querySelector('[data-xat-llm-status]'), null);
  assert.equal(button.disabled, false);
  model.resolve({ ok: false, error: 'OPENAI_CANCELLED' });
  await h.render();
  assert.equal(assertRoot(article) === root, true);
  assert.deepEqual(h.calls, [fixtureId]);
});

for (const control of ['data-xat-toggle', 'data-xat-llm-retranslate'] as const) {
  test(`a cache-hit rebuild restores focus to ${control}`, async (t) => {
    const cache = createCache();
    const h = harness(t, { persistentCache: cache.store });
    const article = h.append();
    cache.seed(entryFor(article, 'x-native'));
    h.controller.start();
    await h.render();
    const previous = assertRoot(article);
    const button = find<HTMLButtonElement>(previous, `[${control}]`);
    let focused: HTMLElement = button;
    Object.defineProperty(h.doc, 'activeElement', { get: () => focused });
    const focus = t.mock.method(Object.getPrototypeOf(button), 'focus', function (this: HTMLElement) { focused = this; });
    if (control === 'data-xat-toggle') button.click();
    expand(article, control === 'data-xat-llm-retranslate');
    h.notify(article);
    await h.render();

    const root = assertRoot(article);
    assert.equal(previous.isConnected, false);
    assert.equal(focus.mock.callCount(), 1);
    assert.equal(focused === find(root, `[${control}]`), true);
    assertTailLinks(root);
  });
}

test('a native full translation reaches the folded duplicate after the primary article detaches', async (t) => {
  const response = deferred<ReturnType<typeof okResult<TranslatedPost>>>();
  const h = harness(t, { translate: () => response.promise });
  const article = h.append();
  h.controller.start();
  const duplicate = h.append();
  replaceWithLink(find(duplicate, moreSelector));
  h.intersect(duplicate);
  expand(article);
  h.notify(article);
  assert.deepEqual(h.calls, [fixtureId]);
  article.remove();
  response.resolve(okResult(translation(fixtureId, '原帖离屏后完成的全文译文')));
  await h.render();

  assert.equal(candidate(duplicate).isTruncated, true);
  assert.match(assertRoot(duplicate).textContent ?? '', /原帖离屏后完成的全文译文/);
  assert.deepEqual(h.calls, [fixtureId]);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
});

for (const change of ['edit after error', 'edit after hint', 'expiry after error'] as const) {
  test(`a manual LLM result on an ordinary post does not block ${change}`, async (t) => {
    let currentTime = now;
    const error = change === 'edit after hint' ? 'OPENAI_NOT_CONFIGURED' : 'OPENAI_NETWORK_ERROR';
    const h = harness(t, {
      now: () => currentTime,
      sendMessage: async () => ({ ok: false, error, openaiError: { code: error, message: 'No model result' } }),
    });
    const article = h.append(fixtureId, false);
    h.controller.start();
    await h.render();
    const oldRoot = assertRoot(article);
    find<HTMLButtonElement>(oldRoot, '[data-xat-llm-retranslate]').click();
    await h.render();
    const status = change === 'edit after hint' ? 'hint' : 'error';
    find(oldRoot, `[data-xat-llm-status="${status}"]`);
    if (change === 'expiry after error') currentTime += CACHE_TTL_MS;
    else find(candidate(article).textEl, 'span').textContent = 'The author replaced the entire text after the model request.';
    h.controller.handleArticleVisible(article);
    await h.render();

    assert.equal(oldRoot.isConnected, false);
    assert.equal(assertRoot(article).querySelector('[data-xat-llm-status]'), null);
    assert.deepEqual(h.calls, [fixtureId, fixtureId]);
  });
}

test('an expanded hint survives a matching free cache and clears when the full source changes', async (t) => {
  const cache = createCache();
  const code = 'OPENAI_NOT_CONFIGURED';
  const h = harness(t, {
    persistentCache: cache.store,
    sendMessage: async () => ({ ok: false, error: code, openaiError: { code, message: 'No model configured' } }),
  });
  const article = h.append();
  const reference = article.cloneNode(true) as HTMLElement;
  expand(reference);
  cache.seed(entryFor(reference, 'x-native'));
  h.controller.start();
  await h.render();
  const shown = assertRoot(article);
  find<HTMLButtonElement>(shown, '[data-xat-llm-retranslate]').click();
  expand(article);
  await h.render();
  find(shown, '[data-xat-llm-status="hint"]');
  h.controller.handleArticleVisible(article);
  await h.render();

  assert.equal(assertRoot(article) === shown, true);
  assert.match(find(shown, '[data-xat-llm-status="hint"]').textContent ?? '', /未配置模型/);
  assert.deepEqual(h.calls, []);

  candidate(article).textEl.append(' A new sentence changes the full source fingerprint.');
  h.controller.handleArticleVisible(article);
  await h.render();
  assert.equal(shown.isConnected, false);
  assert.equal(assertRoot(article).querySelector('[data-xat-llm-status]'), null);
  assert.deepEqual(h.calls, [fixtureId]);
});

for (const trigger of ['scan', 'visibility'] as const) {
  test(`article reuse for a new tweet does not carry the old original view through ${trigger}`, async (t) => {
    const h = harness(t);
    await h.controller.bootstrap();
    const article = h.append(fixtureId, false);
    const { textEl } = candidate(article);
    const replacement = textEl.cloneNode(true) as HTMLElement;
    h.controller.start();
    await h.render();
    const oldRoot = assertRoot(article);
    find<HTMLButtonElement>(oldRoot, '[data-xat-toggle]').click();
    assert.equal(textEl.style.display, '');

    setTweetId(article, '9806');
    textEl.replaceWith(replacement);
    h.publish(entryFor(article, 'openai', '另一篇帖子的翻译'));
    if (trigger === 'scan') h.scan();
    else h.controller.handleArticleVisible(article);
    await h.render();
    const root = assertRoot(article);
    assert.equal(oldRoot.isConnected, false);
    assert.equal(replacement.style.display, 'none');
    assert.equal(find(root, '[data-xat-toggle]').textContent, '看原文');
    assert.match(root.textContent ?? '', /另一篇帖子的翻译/);
    assert.deepEqual(h.calls, [fixtureId]);
  });
}

test('a two-step React replacement is still scanned after the new outer body is inserted', async (t) => {
  const h = harness(t);
  const article = h.append(fixtureId, false);
  const { textEl } = candidate(article);
  const replacement = textEl.cloneNode(true) as HTMLElement;
  h.controller.start();
  await h.render();
  const oldRoot = assertRoot(article);
  textEl.remove();
  h.scan();
  await h.render();
  assert.equal(oldRoot.isConnected, true);

  article.insertBefore(replacement, oldRoot);
  h.scan();
  await h.render();
  assert.equal(oldRoot.isConnected, false);
  assert.equal(replacement.nextElementSibling === assertRoot(article), true);
  assert.equal(replacement.style.display, 'none');
  assert.deepEqual(h.calls, [fixtureId]);
});
