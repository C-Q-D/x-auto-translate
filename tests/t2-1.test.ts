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
  MAX_SOURCE_PREVIEW_LENGTH,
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

function loadFoldedPostWithLink() {
  const post = loadPost('folded-show-more-button.html');
  const span = find(post.textEl, 'span');
  span.textContent = 'The same visible English text. '.repeat(10).slice(0, 250);
  const link = find(loadPost().textEl, 'a[href]').cloneNode(true);
  post.textEl.replaceChildren(span, post.doc.createTextNode(' '), link, post.doc.createTextNode('...'));
  return post;
}

function unfoldPost(post: ReturnType<typeof loadPost>): void {
  find(post.article, foldedMarker).remove();
  const tail = post.textEl.lastChild;
  assert.ok(tail);
  assert.equal(tail.nodeValue, '...');
  tail.nodeValue = ' and the rest of the full statement.';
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
  assert.equal(buildSourceFingerprint('  one\n\t two… ', 'ignored', false).sourcePreview, 'one two');
  for (const canonical of ['', ' \n\t ']) {
    const fingerprint = buildSourceFingerprint(canonical, '  fallback\n\t text... ', false);
    assert.equal(fingerprint.sourcePreview, 'fallback text');
    assert.equal(fingerprint.sourceHash, computeSourceHash(canonical));
  }
  assert.equal(
    buildSourceFingerprint('𠮷'.repeat(MAX_SOURCE_PREVIEW_LENGTH + 1), 'ignored', false).sourcePreview,
    '𠮷'.repeat(MAX_SOURCE_PREVIEW_LENGTH),
  );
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

test('an expired cache read preserves a concurrent write for the same tweet', async (t) => {
  for (const scenario of ['same fingerprint', 'edited fingerprint'] as const) {
    await t.test(scenario, async () => {
      const { area, rows, gets, removals } = testStorage();
      const { article, textEl, tweetId } = loadPost();
      const cache = createPersistentTranslationCache({ area, now: () => startTime });
      const original = fromFixture(article);
      const key = makeCacheKey(tweetId);
      rows.set(key, storedEntry(original, startTime - day));

      if (scenario === 'edited fingerprint') {
        const span = find(textEl, 'span');
        span.textContent = (span.textContent ?? '').replace('now included', 'now available');
      }
      const edited = fromFixture(article);
      const fresh = {
        ...edited,
        translated: { ...edited.translated, text: edited.translated.text.replace('了解更多', '详情') },
      };
      assert.equal(fresh.sourceHash === original.sourceHash, scenario === 'same fingerprint');
      assert.notEqual(fresh.translated.text, original.translated.text);
      const freshRecord = storedEntry(fresh);

      const get = area.get;
      let releaseRead: (() => void) | undefined;
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      area.get = async (keys) => {
        const snapshot = get(keys);
        if (gets.length === 1) await readGate;
        return snapshot;
      };
      const read = cache.get(tweetId, original);
      let hit: TranslationCacheEntry | null;
      try {
        assert.deepEqual(gets, [[key]]);
        assert.equal(await cache.set(fresh), 'written');
        assert.deepEqual(rows.get(key), freshRecord);
      } finally {
        releaseRead?.();
        hit = await read;
      }
      assert.deepEqual(hit, scenario === 'same fingerprint' ? freshRecord : null);
      assert.deepEqual(removals, []);
      assert.deepEqual(rows.get(key), freshRecord);
    });
  }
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

test('overflow evicts to 90 percent in one scan and scheduled cleanup uses the strict limit', async () => {
  const { area, rows, gets, removals } = testStorage();
  let nowMs = startTime;
  const cache = createPersistentTranslationCache({ area, now: () => nowMs, maxEntries: 20 });
  const { article, tweetId } = loadPost();
  const entries = Array.from({ length: 23 }, (_, index) =>
    fromFixture(article, String(BigInt(tweetId) + BigInt(index))));
  const keys = entries.map((entry) => makeCacheKey(entry.tweetId));
  for (const entry of entries.slice(0, 20)) {
    assert.equal(await cache.set(entry), 'written');
    nowMs += 1;
  }
  assert.deepEqual(gets, keys.slice(0, 20));
  assert.deepEqual(removals, []);

  gets.length = 0;
  assert.equal(await cache.set(entries[20]), 'written');
  assert.deepEqual(gets, [keys[20], keys.slice(0, 21)]);
  assert.deepEqual(removals, [keys.slice(0, 3)]);
  assert.deepEqual([...rows.keys()], keys.slice(3, 21));

  gets.length = 0;
  for (const entry of entries.slice(21)) {
    nowMs += 1;
    assert.equal(await cache.set(entry), 'written');
  }
  assert.deepEqual(gets, keys.slice(21));
  assert.deepEqual([...rows.keys()], keys.slice(3));
  assert.equal(removals.length, 1);

  rows.set(keys[0], storedEntry(entries[0]));
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedExpired: 0, removedInvalid: 0, removedEvicted: 1 });
  assert.deepEqual(removals, [keys.slice(0, 3), [keys[0]]]);
  assert.deepEqual([...rows.keys()], keys.slice(3));
});

test('overflow preserves every valid entry when expired entries free enough space', async () => {
  const { area, rows, removals } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime, maxEntries: 20 });
  const { article, tweetId } = loadPost();
  const [fresh, firstExpired, secondExpired, ...validEntries] = Array.from({ length: 21 }, (_, index) =>
    fromFixture(article, String(BigInt(tweetId) + BigInt(index))));
  const expiredEntries = [firstExpired, secondExpired];
  for (const entry of validEntries) rows.set(makeCacheKey(entry.tweetId), storedEntry(entry, startTime - 1));
  for (const entry of expiredEntries) rows.set(makeCacheKey(entry.tweetId), storedEntry(entry, startTime - day));

  assert.equal(await cache.set(fresh), 'written');
  assert.deepEqual(removals, [expiredEntries.map((entry) => makeCacheKey(entry.tweetId))]);
  assert.deepEqual([...rows.keys()], [...validEntries, fresh].map((entry) => makeCacheKey(entry.tweetId)));
});

test('a cache hit can finish before a write blocked in overflow cleanup', async () => {
  const { area, removals } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime, maxEntries: 1 });
  const first = fromFixture(loadPost().article);
  const second = fromFixture(loadPost('folded-show-more-button.html').article);
  assert.equal(await cache.set(first), 'written');
  const get = area.get;
  let releaseCleanup: (() => void) | undefined;
  const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
  let cleanupStarted = false;
  area.get = async (keys) => {
    if (Array.isArray(keys) && keys.length === 2) {
      cleanupStarted = true;
      await cleanup;
    }
    return get(keys);
  };
  const write = cache.set(second);
  let read: Promise<void> | undefined;
  try {
    await settle();
    assert.equal(cleanupStarted, true);
    let hit: TranslationCacheEntry | null | undefined;
    read = cache.get(second.tweetId, second).then((entry) => { hit = entry; });
    await settle();
    assert.deepEqual(hit, storedEntry(second));
    assert.deepEqual(removals, []);
  } finally {
    releaseCleanup?.();
    await Promise.all([read, write]);
  }
  assert.equal(await write, 'written');
  assert.deepEqual(removals, [[makeCacheKey(first.tweetId)]]);
});

test('a timed-out key scan rejects the write and releases the next queued write', async () => {
  const { area, rows, removals } = testStorage();
  area.getKeys = () => new Promise(() => {});
  const cache = createPersistentTranslationCache({ area, now: () => startTime, operationTimeoutMs: 20 });
  const entry = fromFixture(loadPost().article);
  const key = makeCacheKey(entry.tweetId);
  const write = cache.set(entry);
  const remove = cache.delete(entry.tweetId);
  await assert.rejects(write, { name: 'TimeoutError' });
  await remove;
  assert.deepEqual(removals, [[key]]);
  assert.equal(rows.has(key), false);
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
      if (edit === 'href') assert.notEqual(after.sourcePreview, before.sourcePreview);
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

  assert.equal(await cache.set({ ...truncated, provider: 'chrome-offline' }), 'skipped_full_priority');
  assert.deepEqual(await cache.get(tweetId, full), storedEntry(full));

  await cache.delete(tweetId);
  removals.length = 0;

  assert.equal(await cache.set({ ...truncated, provider: 'chrome-offline' }), 'written');
  assert.equal(await cache.get(tweetId, full), null);
  assert.deepEqual(removals, [[makeCacheKey(tweetId)]]);
  assert.equal(rows.has(makeCacheKey(tweetId)), false);
});

test('folded and full X-native sources reuse only matching visible text and link targets', async (t) => {
  for (const edit of ['none', 'href', 'text after 200'] as const) {
    await t.test(edit, async () => {
      const post = loadFoldedPostWithLink();
      const { article, textEl, tweetId } = post;
      const { area, rows, removals } = testStorage();
      const cache = createPersistentTranslationCache({ area, now: () => startTime });
      const folded = fromFixture(article);
      const key = makeCacheKey(tweetId);
      const link = find(textEl, 'a[href]');
      const label = link.textContent;
      assert.equal(folded.sourceTruncated, true);
      assert.ok(folded.sourcePreview.includes(`[href:${link.getAttribute('href')}]`));
      assert.equal(await cache.set(folded), 'written');

      unfoldPost(post);
      if (edit === 'href') {
        link.setAttribute('href', 'https://t.co/changedTarget');
        assert.equal(link.textContent, label);
      } else if (edit === 'text after 200') {
        const span = find(textEl, 'span');
        const text = span.textContent ?? '';
        assert.ok(text.length > 230);
        span.textContent = `${text.slice(0, 229)}X${text.slice(230)}`;
      }
      const full = fromFixture(article);
      assert.equal(full.sourceTruncated, false);
      assert.notEqual(full.sourceHash, folded.sourceHash);
      assert.equal(full.sourcePreview.slice(0, 200), folded.sourcePreview.slice(0, 200));
      if (edit === 'none') {
        assert.deepEqual(await cache.get(tweetId, full), storedEntry(folded));
        assert.equal(await cache.set(full), 'written');
        assert.deepEqual(await cache.get(tweetId, folded), storedEntry(full));
        assert.deepEqual(removals, []);
      } else {
        assert.equal(await cache.get(tweetId, full), null);
        assert.deepEqual(removals, [[key]]);
        assert.equal(rows.has(key), false);
      }
    });
  }
});

test('folded X-native cache detects a visible edit beyond 400 canonical characters after links', async () => {
  const post = loadPost('folded-show-more-button.html');
  const { article, doc, textEl, tweetId } = post;
  const span = find(textEl, 'span');
  const visibleText = (span.textContent ?? '').split(', truncated at')[0];
  const lastPhrase = 'the ecosystem';
  assert.ok(visibleText.endsWith(lastPhrase));
  span.textContent = visibleText.slice(0, -lastPhrase.length).trimEnd();

  const link = find(loadPost().textEl, 'a[href]');
  const href = link.getAttribute('href');
  assert.ok(href);
  for (let index = 1; index <= 6; index += 1) {
    const clone = link.cloneNode(true) as Element;
    clone.setAttribute('href', `${href}${index}`);
    textEl.append(doc.createTextNode(' '), clone);
  }
  const editable = doc.createTextNode(` ${lastPhrase}`);
  textEl.append(editable, doc.createTextNode('...'));
  const plainLength = extractPlainComparableText(textEl).length;
  const canonical = extractCanonicalSourceText(textEl);
  assert.ok(plainLength >= 240 && plainLength <= 280);
  assert.equal(canonical.match(/\[href:/gu)?.length, 6);
  assert.ok(canonical.indexOf(lastPhrase) > 400);

  const { area, rows, removals } = testStorage();
  const cache = createPersistentTranslationCache({ area, now: () => startTime });
  const folded = fromFixture(article);
  const key = makeCacheKey(tweetId);
  assert.equal(folded.sourceTruncated, true);
  assert.equal(await cache.set(folded), 'written');

  unfoldPost(post);
  let full = sourceOf(article);
  assert.equal(full.sourceTruncated, false);
  assert.notEqual(full.sourceHash, folded.sourceHash);
  assert.deepEqual(await cache.get(tweetId, full), storedEntry(folded));
  assert.deepEqual(removals, []);

  editable.nodeValue = ' the community';
  full = sourceOf(article);
  assert.equal(full.sourcePreview.slice(0, 400), folded.sourcePreview.slice(0, 400));
  assert.equal(await cache.get(tweetId, full), null);
  assert.deepEqual(removals, [[key]]);
  assert.equal(rows.has(key), false);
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
  assert.deepEqual(gets, [[validKey, ...keys], keys]);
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

test('background failures report error names without storage or alarm error details', async () => {
  const { area } = testStorage();
  const installed: Array<() => void> = [];
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
  area.get = async () => { throw new TypeError('SECRET_ENABLED'); };
  area.getKeys = async () => { throw new RangeError('SECRET_CACHE'); };
  registerBackgroundListeners({
    storageArea: area,
    cacheStore: createPersistentTranslationCache({ area }),
    runtime: {
      onInstalled: { addListener: (listener) => installed.push(listener) },
      onMessage: { addListener() {} },
    },
    alarms: {
      async create() { throw 'SECRET_ALARM'; },
      onAlarm: { addListener() {} },
    },
    warn: (message, context) => warnings.push({ message, context }),
  });
  installed[0]();
  await settle();
  const contexts = warnings.map(({ context }) => context);
  assert.deepEqual(contexts.sort((a, b) => String(a.operation).localeCompare(String(b.operation))), [
    { operation: 'cleanup_cache', errorName: 'RangeError' },
    { operation: 'create_cleanup_alarm', errorName: 'UnknownError' },
    { operation: 'initialize_enabled', errorName: 'TypeError' },
  ]);
  assert.doesNotMatch(JSON.stringify(warnings), /SECRET_/u);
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
  const warningMessages: string[] = [];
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
    warn: (message, context) => {
      warningMessages.push(message);
      warnings.push(context);
    },
  });
  controller.start();
  return {
    controller, calls, warnings, warningMessages,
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

test('a full detail LLM translation renders in the folded list and rejects a free overwrite', async () => {
  const { area, rows, writes, removals } = testStorage();
  const now = () => startTime;
  const cache = createPersistentTranslationCache({ area, now });
  const folded = loadFoldedPostWithLink();
  const detail = loadFoldedPostWithLink();
  unfoldPost(detail);
  const free = fromFixture(folded.article);
  const full = fromFixture(detail.article);
  const llm = {
    ...full, tier: 'llm', provider: 'openai',
    translated: { ...full.translated, text: `详情全文大模型译文\n${full.translated.text}` },
  } as const;
  assert.equal(free.sourceTruncated, true);
  assert.equal(llm.sourceTruncated, false);
  assert.notEqual(llm.sourceHash, free.sourceHash);
  assert.equal(await cache.set(llm), 'written');
  const { controller, calls } = startController(folded, cache, now);

  controller.handleArticleVisible(folded.article);
  await settle();
  assert.match(checkRendered(folded.article).textContent ?? '', /详情全文大模型译文/u);
  assert.deepEqual(calls, []);
  assert.equal(await cache.set(free), 'skipped_llm_priority');
  const key = makeCacheKey(folded.tweetId);
  assert.deepEqual(rows.get(key), storedEntry(llm));
  assert.deepEqual(writes, [[key]]);
  assert.deepEqual(removals, []);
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

test('an expired tab-local entry never deletes a newer shared free or LLM translation', async (t) => {
  for (const [tier, remount] of [['free', true], ['llm', true], ['llm', false]] as const) {
    await t.test(`${tier} on ${remount ? 'remount' : 'the same DOM node'}`, async () => {
      const { area, rows, removals, writes } = testStorage();
      let nowMs = startTime;
      const now = () => nowMs;
      const tabA = createPersistentTranslationCache({ area, now });
      const tabB = createPersistentTranslationCache({ area, now });
      const post = loadPost();
      const copy = post.article.cloneNode(true) as Element;
      const original = fromFixture(post.article);
      const key = makeCacheKey(post.tweetId);
      assert.equal(await tabA.set(original), 'written');
      const { controller, calls } = startController(post, tabA, now);
      controller.handleArticleVisible(post.article);
      await settle();
      assert.equal(controller.getState().cacheSize, 1);
      const previousBody = checkRendered(post.article);
      assert.doesNotMatch(previousBody.textContent ?? '', /标签页 B 的新译文/u);

      const fresh = {
        ...original, tier, provider: tier === 'llm' ? 'openai' : 'x-native',
        translated: { ...original.translated, text: `标签页 B 的新译文\n${original.translated.text}` },
      } as const;
      nowMs += day - 1;
      assert.equal(await tabB.set(fresh), 'written');
      const freshRecord = { ...storedEntry(fresh, nowMs), createdAt: startTime };
      nowMs += 1;

      const target = remount ? copy : post.article;
      if (remount) {
        post.article.remove();
        post.doc.body.appendChild(copy);
      }
      controller.handleArticleVisible(target);
      if (!remount) assert.notEqual(post.textEl.style.display, 'none');
      await settle();
      const freshBody = checkRendered(target);
      assert.notEqual(freshBody, previousBody);
      assert.match(freshBody.textContent ?? '', /标签页 B 的新译文/u);
      assert.deepEqual(calls, []);
      assert.deepEqual(removals, []);
      assert.deepEqual(writes, [[key], [key]]);
      assert.deepEqual(rows.get(key), freshRecord);
      controller.stop();
    });
  }
});

test('a mounted translation is kept until its exact expiry or an in-place text or link edit', async (t) => {
  for (const change of ['expiry', 'text', 'href'] as const) {
    await t.test(change, async () => {
      const { area, rows, gets, removals } = testStorage();
      let nowMs = startTime;
      const now = () => nowMs;
      const post = loadPost();
      const { article, doc, textEl, tweetId } = post;
      textEl.style.display = 'inline-block';
      const cache = createPersistentTranslationCache({ area, now });
      const before = sourceOf(article);
      const { controller, calls } = startController(post, cache, now);
      controller.handleArticleVisible(article);
      await settle();
      checkRendered(article);
      assert.deepEqual(calls, [tweetId]);
      const previousRoot = find(article, '[data-xat-root]');
      const toggle = find<HTMLButtonElement>(previousRoot, 'button[data-xat-toggle]');
      toggle.click();
      const readsBeforeReentry = gets.length;
      nowMs += day - 1;
      controller.handleArticleVisible(article);
      await settle();
      assert.deepEqual(calls, [tweetId]);
      assert.equal(gets.length, readsBeforeReentry);
      assert.equal(textEl.nextElementSibling, previousRoot);
      assert.equal(toggle.textContent, '看译文');
      assert.equal(textEl.style.display, 'inline-block');
      toggle.click();
      assert.equal(textEl.style.display, 'none');

      if (change === 'expiry') {
        nowMs += 1;
      } else if (change === 'text') {
        textEl.prepend(doc.createTextNode('Edited introduction. '));
      } else {
        find(textEl, 'a[href]').setAttribute('href', 'https://t.co/editedLink');
      }
      const after = sourceOf(article);
      if (change !== 'expiry') assert.notEqual(after.sourceHash, before.sourceHash);
      controller.handleArticleVisible(article);
      assert.equal(textEl.style.display, 'inline-block');
      assert.equal(textEl.hasAttribute('data-xat-hidden'), false);
      assert.equal(textEl.hasAttribute('data-xat-prev-display'), false);
      await settle();
      assert.deepEqual(calls, [tweetId, tweetId]);
      assert.equal(getCandidate(article).textEl, textEl);
      assert.equal(article.querySelectorAll('[data-xat-root]').length, 1);
      assert.notEqual(textEl.nextElementSibling, previousRoot);
      assert.equal(textEl.style.display, 'none');
      checkRendered(article);
      assert.deepEqual(removals, [[makeCacheKey(tweetId)]]);
      assert.deepEqual(rows.get(makeCacheKey(tweetId)), storedEntry(fromFixture(article), nowMs));
      controller.stop();
    });
  }
});

function holdLookups(cache: TranslationCacheStore) {
  const reads: Array<{ tweetId: string; resolve: (entry: TranslationCacheEntry | null) => void }> = [];
  const read = (tweetId: string) => new Promise<TranslationCacheEntry | null>((resolve) => reads.push({ tweetId, resolve }));
  const store: TranslationCacheStore = {
    ...cache,
    get: read,
    async getMany(requests) {
      const entries = await Promise.all(requests.map(({ tweetId }) => read(tweetId)));
      const hits = new Map<string, TranslationCacheEntry>();
      for (const entry of entries) {
        if (entry) hits.set(entry.tweetId, entry);
      }
      return hits;
    },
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
  post.article.remove();
  const { controller, calls } = startController(post, store, now);

  post.doc.body.append(post.article);
  controller.handleArticleVisible(post.article);
  assert.deepEqual(reads.map(({ tweetId }) => tweetId), [post.tweetId]);
  post.doc.body.append(copy, detached);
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

test('pending cache lookups prune disconnected targets before evicting the oldest live lookup', async () => {
  const now = () => startTime;
  const { store, reads } = holdLookups(createPersistentTranslationCache({ area: testStorage().area, now }));
  const post = loadPost();
  post.article.remove();
  const { controller, calls } = startController(post, store, now);
  const articles = Array.from({ length: 102 }, (_, index) => {
    const article = post.article.cloneNode(true) as Element;
    const id = String(BigInt(post.tweetId) + BigInt(index + 1));
    find(article, 'a[href*="/status/"]').setAttribute('href', `/sample_org/status/${id}`);
    return article;
  });
  function show(article: Element): void {
    post.doc.body.appendChild(article);
    controller.handleArticleVisible(article);
  }

  for (const article of articles.slice(0, 100)) show(article);
  assert.equal(reads.length, 100);
  const detached = articles[50];
  detached.remove();
  show(articles[100]);
  post.doc.body.appendChild(detached);
  show(articles[101]);
  assert.equal(reads.length, 102);

  for (const index of [0, 1, 50, 101]) {
    const entry = storedEntry(fromFixture(articles[index]));
    assert.equal(reads[index].tweetId, entry.tweetId);
    reads[index].resolve(entry);
  }
  await settle();
  assert.equal(articles[0].querySelector('[data-xat-root]'), null);
  assert.equal(detached.querySelector('[data-xat-root]'), null);
  checkRendered(articles[1]);
  checkRendered(articles[101]);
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
    getMany: async () => { throw new Error('ct0=SECRET_FROM_READ'); },
    set: async () => { throw new Error('token=SECRET_FROM_WRITE'); },
  };
  const post = loadPost();
  const { controller, calls, warnings, warningMessages } = startController(post, store, now);
  controller.handleArticleVisible(post.article);
  await settle();
  assert.deepEqual(calls, [post.tweetId]);
  checkRendered(post.article);
  assert.deepEqual(warnings, [
    { tweetId: post.tweetId, operation: 'get', errorName: 'Error' },
    { tweetId: post.tweetId, operation: 'set', errorName: 'Error' },
  ]);
  assert.doesNotMatch(JSON.stringify({ warnings, warningMessages }), /SECRET_FROM_READ|SECRET_FROM_WRITE/u);
  controller.stop();
});

test('a stalled storage read times out and the controller renders through the translation fallback', { timeout: 1000 }, async () => {
  const { area, rows } = testStorage();
  const get = area.get;
  let stalledReads = 0;
  area.get = (keys) => {
    if (!Array.isArray(keys)) return get(keys);
    stalledReads += 1;
    return new Promise(() => {});
  };
  const now = () => startTime;
  const cache = createPersistentTranslationCache({ area, now, operationTimeoutMs: 20 });
  const post = loadPost();
  const entry = fromFixture(post.article);
  await assert.rejects(cache.get(post.tweetId, entry), { name: 'TimeoutError' });

  let markTranslated: (() => void) | undefined;
  const translated = new Promise<void>((resolve) => { markTranslated = resolve; });
  const { controller, calls, warnings } = startController(post, cache, now, () => markTranslated?.());
  controller.handleArticleVisible(post.article);
  assert.deepEqual(calls, []);
  await translated;
  await settle();
  assert.equal(stalledReads, 2);
  assert.deepEqual(calls, [post.tweetId]);
  assert.deepEqual(warnings, [{ tweetId: post.tweetId, operation: 'get', errorName: 'TimeoutError' }]);
  checkRendered(post.article);
  assert.deepEqual(rows.get(makeCacheKey(post.tweetId)), storedEntry(entry));
  controller.stop();
});
