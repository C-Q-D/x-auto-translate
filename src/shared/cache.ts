import type { TranslatedPost } from './errors.ts';
import { getDefaultCacheStorageArea } from './storage.ts';
import type { CacheStorageAreaLike } from './storage.ts';

export const CACHE_SCHEMA_VERSION = 1 as const;
export const CACHE_KEY_PREFIX = 'xat_cache:';
export const ARTICLE_CACHE_ID_PREFIX = 'article:';
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_CACHE_ENTRIES = 1000;
export const DEFAULT_CACHE_OPERATION_TIMEOUT_MS = 5_000;
export const CACHE_EVICTION_HYSTERESIS_RATIO = 0.1;
export const CACHE_HYSTERESIS_MIN_ENTRIES = 20;
export const CACHE_CLEANUP_ALARM_NAME = 'xat_cache_cleanup';
export const CACHE_CLEANUP_PERIOD_MINUTES = 60;
export const MAX_SOURCE_PREVIEW_LENGTH = 1000;

export const CACHE_TIERS = ['free', 'llm'] as const;
export type CacheTier = (typeof CACHE_TIERS)[number];
export const TRANSLATION_PROVIDERS = ['x-native', 'chrome-offline', 'openai'] as const;
export type TranslationProvider = (typeof TRANSLATION_PROVIDERS)[number];

const cacheTiers: ReadonlySet<string> = new Set(CACHE_TIERS);
const translationProviders: ReadonlySet<string> = new Set(TRANSLATION_PROVIDERS);

export interface SourceFingerprint {
  sourceHash: string;
  sourcePreview: string;
  sourceTruncated: boolean;
}

export interface TranslationCacheEntry extends SourceFingerprint {
  schemaVersion: 1;
  tweetId: string;
  tier: CacheTier;
  provider: TranslationProvider;
  translated: TranslatedPost;
  createdAt: number;
  updatedAt: number;
}

export type ArticleTranslationProvider = 'chrome-offline' | 'openai';

export interface ArticleCacheEntry extends SourceFingerprint {
  schemaVersion: 1;
  tweetId: string;
  tier: CacheTier;
  provider: ArticleTranslationProvider;
  blocks: ReadonlyArray<TranslatedPost | null>;
  createdAt: number;
  updatedAt: number;
}

export interface PersistentCacheOptions {
  area?: CacheStorageAreaLike | null;
  ttlMs?: number;
  maxEntries?: number;
  operationTimeoutMs?: number;
  now?: () => number;
}

export interface CacheCleanupResult {
  removedExpired: number;
  removedInvalid: number;
  removedEvicted: number;
}

export interface TranslationCacheStore {
  get(tweetId: string, source: SourceFingerprint): Promise<TranslationCacheEntry | null>;
  getMany(
    requests: ReadonlyArray<{ tweetId: string; source: SourceFingerprint }>,
  ): Promise<Map<string, TranslationCacheEntry>>;
  set(
    entry: Omit<TranslationCacheEntry, 'schemaVersion' | 'createdAt' | 'updatedAt'>,
  ): Promise<'written' | 'skipped_llm_priority' | 'skipped_full_priority'>;
  getArticle?(articleCacheId: string, source: SourceFingerprint): Promise<ArticleCacheEntry | null>;
  setArticle?(
    entry: Omit<ArticleCacheEntry, 'schemaVersion' | 'createdAt' | 'updatedAt'>,
  ): Promise<'written' | 'skipped_llm_priority'>;
  delete(tweetId: string): Promise<void>;
  cleanupExpiredAndEvict(): Promise<CacheCleanupResult>;
}

export function isArticleCacheId(id: string): boolean {
  return id.startsWith(ARTICLE_CACHE_ID_PREFIX) && id.slice(ARTICLE_CACHE_ID_PREFIX.length).trim().length > 0;
}

export function makeArticleCacheId(articleId: string): string {
  const id = articleId.startsWith(ARTICLE_CACHE_ID_PREFIX) ? articleId : ARTICLE_CACHE_ID_PREFIX + articleId.trim();
  if (!isArticleCacheId(id)) throw new Error('Article ID is empty');
  return id;
}

export function makeCacheKey(tweetId: string): string {
  return CACHE_KEY_PREFIX + tweetId;
}

export function isCacheKey(key: string): boolean {
  return key.startsWith(CACHE_KEY_PREFIX);
}

export function computeSourceHash(canonicalText: string): string {
  let length = 0;
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (const character of canonicalText) {
    const codePoint = character.codePointAt(0) ?? 0;
    first = Math.imul(first ^ codePoint, 0x01000193);
    second = Math.imul(second ^ codePoint, 0x85ebca77);
    length += 1;
  }
  const firstHex = (first >>> 0).toString(16).padStart(8, '0');
  const secondHex = (second >>> 0).toString(16).padStart(8, '0');
  return `v1:${length}:${firstHex}${secondHex}`;
}

export function buildSourceFingerprint(
  canonicalText: string,
  comparableText: string,
  sourceTruncated: boolean,
): SourceFingerprint {
  const previewText = canonicalText.trim() || comparableText;
  const preview = previewText.replace(/\s+/gu, ' ').trim().replace(/(?:…|\.\.\.)+$/u, '').trim();
  return {
    sourceHash: computeSourceHash(canonicalText),
    sourcePreview: Array.from(preview).slice(0, MAX_SOURCE_PREVIEW_LENGTH).join(''),
    sourceTruncated,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveTimestamp(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isIndexedEntity(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Array.isArray(value.indices) && value.indices.length === 2 &&
    value.indices.every((index) => Number.isInteger(index));
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isValidTranslatedPost(raw: unknown, tweetId: string): boolean {
  if (!isRecord(raw) || raw.tweetId !== tweetId || typeof raw.text !== 'string' || !raw.text.trim()) return false;
  const { entities } = raw;
  return isRecord(entities) &&
    Array.isArray(entities.urls) && entities.urls.every((url) =>
      isIndexedEntity(url) && typeof url.url === 'string' &&
      isOptionalString(url.expandedUrl) && isOptionalString(url.displayUrl)) &&
    Array.isArray(entities.userMentions) && entities.userMentions.every((mention) =>
      isIndexedEntity(mention) && typeof mention.screenName === 'string' && isOptionalString(mention.name)) &&
    Array.isArray(entities.hashtags) && entities.hashtags.every((tag) =>
      isIndexedEntity(tag) && typeof tag.text === 'string');
}

export function isValidCacheEntry(raw: unknown, expectedTweetId?: string): raw is TranslationCacheEntry {
  return isRecord(raw) &&
    raw.schemaVersion === CACHE_SCHEMA_VERSION &&
    typeof raw.tweetId === 'string' && Boolean(raw.tweetId.trim()) &&
    !raw.tweetId.startsWith(ARTICLE_CACHE_ID_PREFIX) && !Object.hasOwn(raw, 'blocks') &&
    (expectedTweetId === undefined || raw.tweetId === expectedTweetId) &&
    typeof raw.sourceHash === 'string' && Boolean(raw.sourceHash.trim()) &&
    typeof raw.sourcePreview === 'string' &&
    typeof raw.sourceTruncated === 'boolean' &&
    typeof raw.tier === 'string' && cacheTiers.has(raw.tier) &&
    typeof raw.provider === 'string' && translationProviders.has(raw.provider) &&
    isPositiveTimestamp(raw.createdAt) && isPositiveTimestamp(raw.updatedAt) &&
    isValidTranslatedPost(raw.translated, raw.tweetId);
}

export function isValidArticleCacheEntry(raw: unknown, expectedCacheId?: string): raw is ArticleCacheEntry {
  if (!isRecord(raw) || raw.schemaVersion !== CACHE_SCHEMA_VERSION) return false;
  const { tweetId, blocks } = raw;
  return typeof tweetId === 'string' && isArticleCacheId(tweetId) &&
    (expectedCacheId === undefined || tweetId === expectedCacheId) &&
    !Object.hasOwn(raw, 'translated') &&
    typeof raw.sourceHash === 'string' && Boolean(raw.sourceHash.trim()) &&
    typeof raw.sourcePreview === 'string' && raw.sourceTruncated === false &&
    typeof raw.tier === 'string' && cacheTiers.has(raw.tier) &&
    (raw.provider === 'chrome-offline' || raw.provider === 'openai') &&
    isPositiveTimestamp(raw.createdAt) && isPositiveTimestamp(raw.updatedAt) &&
    Array.isArray(blocks) && blocks.length > 0 &&
    Array.from(blocks as unknown[]).every((block) => block === null || isValidTranslatedPost(block, tweetId)) &&
    blocks.some((block: unknown) => block !== null);
}

export function isEntryExpired(
  entry: Pick<TranslationCacheEntry, 'updatedAt'>,
  nowMs: number,
  ttlMs = CACHE_TTL_MS,
): boolean {
  return nowMs - entry.updatedAt >= ttlMs;
}

export function isSourceCompatible(entry: TranslationCacheEntry, current: SourceFingerprint): boolean {
  if (entry.sourceHash === current.sourceHash) return true;
  if (entry.sourceTruncated === current.sourceTruncated) return false;
  // A translation based only on the truncated DOM text cannot cover the full detail text.
  if (entry.sourceTruncated && entry.provider !== 'x-native') return false;

  const shortPreview = entry.sourceTruncated ? entry.sourcePreview : current.sourcePreview;
  const fullPreview = entry.sourceTruncated ? current.sourcePreview : entry.sourcePreview;
  return Array.from(shortPreview).length >= 20 && fullPreview.startsWith(shortPreview);
}

export function isTruncatedPrefixOfFull(entry: TranslationCacheEntry, current: SourceFingerprint): boolean {
  return entry.sourceTruncated && !current.sourceTruncated &&
    Array.from(entry.sourcePreview).length >= 20 &&
    current.sourcePreview.startsWith(entry.sourcePreview);
}

export function preservesFullTranslation(
  existing: TranslationCacheEntry,
  incoming: Pick<TranslationCacheEntry, 'provider' | 'sourceTruncated'>,
): boolean {
  return !existing.sourceTruncated && incoming.sourceTruncated && incoming.provider !== 'x-native';
}

function emptyCleanupResult(): CacheCleanupResult {
  return { removedExpired: 0, removedInvalid: 0, removedEvicted: 0 };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Cache storage operation timed out');
      error.name = 'TimeoutError';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createPersistentTranslationCache(options: PersistentCacheOptions = {}): TranslationCacheStore {
  const area = options.area === undefined ? getDefaultCacheStorageArea() : options.area;
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_CACHE_OPERATION_TIMEOUT_MS;
  const evictionTarget = maxEntries >= CACHE_HYSTERESIS_MIN_ENTRIES
    ? Math.max(1, Math.floor(maxEntries * (1 - CACHE_EVICTION_HYSTERESIS_RATIO)))
    : maxEntries;
  const now = options.now ?? Date.now;
  let pendingWrite = Promise.resolve();

  function runWriteInOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = pendingWrite.then(operation);
    pendingWrite = result.then(() => undefined, () => undefined);
    return result;
  }

  async function listCacheKeys(storage: CacheStorageAreaLike): Promise<string[]> {
    const keys = storage.getKeys
      ? await withTimeout(storage.getKeys(), operationTimeoutMs)
      : Object.keys(await withTimeout(storage.get(null), operationTimeoutMs));
    return keys.filter(isCacheKey);
  }

  function removeWithTimeout(storage: CacheStorageAreaLike, keys: string | string[]): Promise<void> {
    return withTimeout(storage.remove(keys), operationTimeoutMs);
  }

  async function cleanKeys(
    storage: CacheStorageAreaLike,
    keys: string[],
    targetMaxEntries = maxEntries,
  ): Promise<CacheCleanupResult> {
    const result = emptyCleanupResult();
    if (keys.length === 0) return result;

    const stored = await withTimeout(storage.get(keys), operationTimeoutMs);
    const nowMs = now();
    const toRemove: string[] = [];
    const valid: Array<TranslationCacheEntry | ArticleCacheEntry> = [];
    for (const key of keys) {
      if (!Object.hasOwn(stored, key)) continue;
      const id = key.slice(CACHE_KEY_PREFIX.length);
      const raw = stored[key];
      const entry = id.startsWith(ARTICLE_CACHE_ID_PREFIX)
        ? (isValidArticleCacheEntry(raw, id) ? raw : null)
        : (isValidCacheEntry(raw, id) ? raw : null);
      if (!entry) {
        result.removedInvalid += 1;
        toRemove.push(key);
      } else if (isEntryExpired(entry, nowMs, ttlMs)) {
        result.removedExpired += 1;
        toRemove.push(key);
      } else {
        valid.push(entry);
      }
    }
    if (valid.length > maxEntries) {
      valid.sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt || a.tweetId.localeCompare(b.tweetId));
      const evicted = valid.slice(0, valid.length - targetMaxEntries);
      result.removedEvicted = evicted.length;
      for (const entry of evicted) toRemove.push(makeCacheKey(entry.tweetId));
    }
    if (toRemove.length) await removeWithTimeout(storage, toRemove);
    return result;
  }

  const getMany: TranslationCacheStore['getMany'] = async (requests) => {
    const hits = new Map<string, TranslationCacheEntry>();
    if (!area || requests.length === 0) return hits;

    const byKey = new Map<string, { tweetId: string; source: SourceFingerprint }>();
    for (const request of requests) {
      if (request.tweetId.startsWith(ARTICLE_CACHE_ID_PREFIX)) continue;
      const key = makeCacheKey(request.tweetId);
      if (!byKey.has(key)) byKey.set(key, request);
    }
    if (byKey.size === 0) return hits;
    const stored = await withTimeout(area.get([...byKey.keys()]), operationTimeoutMs);
    const nowMs = now();
    const staleCandidates: Array<{ key: string; observed: unknown }> = [];
    for (const [key, { tweetId, source }] of byKey) {
      if (!Object.hasOwn(stored, key)) continue;
      const entry = stored[key];
      if (isValidCacheEntry(entry, tweetId) && !isEntryExpired(entry, nowMs, ttlMs)) {
        if (isSourceCompatible(entry, source)) {
          hits.set(tweetId, entry);
          continue;
        }
        if (entry.tier === 'llm' && isTruncatedPrefixOfFull(entry, source)) continue;
      }
      staleCandidates.push({ key, observed: entry });
    }
    if (staleCandidates.length === 0) return hits;

    await runWriteInOrder(async () => {
      const staleKeys = staleCandidates.map(({ key }) => key);
      const latest = await withTimeout(area.get(staleKeys), operationTimeoutMs);
      const verifyNowMs = now();
      const confirmedStale: string[] = [];
      for (const { key, observed } of staleCandidates) {
        if (!Object.hasOwn(latest, key)) continue;
        const { tweetId, source } = byKey.get(key)!;
        const current = latest[key];
        if (!isValidCacheEntry(current, tweetId) || isEntryExpired(current, verifyNowMs, ttlMs)) {
          confirmedStale.push(key);
        } else if (isSourceCompatible(current, source)) {
          hits.set(tweetId, current);
        } else if ((current.tier !== 'llm' || !isTruncatedPrefixOfFull(current, source)) &&
          isValidCacheEntry(observed, tweetId) &&
          observed.updatedAt === current.updatedAt &&
          observed.createdAt === current.createdAt &&
          observed.sourceHash === current.sourceHash &&
          observed.tier === current.tier &&
          observed.provider === current.provider) {
          confirmedStale.push(key);
        }
      }
      if (confirmedStale.length > 0) await removeWithTimeout(area, confirmedStale);
    });
    return hits;
  };

  return {
    async get(tweetId, source) {
      return (await getMany([{ tweetId, source }])).get(tweetId) ?? null;
    },
    getMany,
    set: (entry) => runWriteInOrder(async () => {
      if (entry.tweetId.startsWith(ARTICLE_CACHE_ID_PREFIX)) throw new Error('Reserved article cache ID');
      if (!area) return 'written';

      const key = makeCacheKey(entry.tweetId);
      const stored = await withTimeout(area.get(key), operationTimeoutMs);
      const previous = stored[key];
      const nowMs = now();
      const existing = isValidCacheEntry(previous, entry.tweetId) &&
        !isEntryExpired(previous, nowMs, ttlMs) && isSourceCompatible(previous, entry) ? previous : null;
      if (existing?.tier === 'llm' && entry.tier === 'free') return 'skipped_llm_priority';
      if (existing && preservesFullTranslation(existing, entry)) return 'skipped_full_priority';

      const record: TranslationCacheEntry = {
        ...entry,
        schemaVersion: CACHE_SCHEMA_VERSION,
        createdAt: existing?.createdAt ?? nowMs,
        updatedAt: nowMs,
      };
      await withTimeout(area.set({ [key]: record }), operationTimeoutMs);
      const keys = await listCacheKeys(area);
      if (keys.length > maxEntries) await cleanKeys(area, keys, evictionTarget);
      return 'written';
    }),
    async getArticle(articleCacheId, source) {
      if (!area || !isArticleCacheId(articleCacheId) || source.sourceTruncated !== false) return null;
      const key = makeCacheKey(articleCacheId);
      await pendingWrite.catch(() => {});
      const stored = await withTimeout(area.get(key), operationTimeoutMs);
      if (!Object.hasOwn(stored, key)) return null;
      const observed = stored[key];
      if (isValidArticleCacheEntry(observed, articleCacheId) && !isEntryExpired(observed, now(), ttlMs) &&
          observed.sourceHash === source.sourceHash) return observed;

      return runWriteInOrder(async () => {
        const latest = await withTimeout(area.get(key), operationTimeoutMs);
        if (!Object.hasOwn(latest, key)) return null;
        const current = latest[key];
        const verifyNowMs = now();
        if (!isValidArticleCacheEntry(current, articleCacheId) || isEntryExpired(current, verifyNowMs, ttlMs)) {
          await removeWithTimeout(area, key);
        } else if (current.sourceHash === source.sourceHash) {
          return current;
        } else if (isValidArticleCacheEntry(observed, articleCacheId) &&
          observed.updatedAt === current.updatedAt && observed.createdAt === current.createdAt &&
          observed.sourceHash === current.sourceHash && observed.tier === current.tier &&
          observed.provider === current.provider) {
          await removeWithTimeout(area, key);
        }
        return null;
      });
    },
    setArticle: (entry) => runWriteInOrder(async () => {
      if (!isArticleCacheId(entry.tweetId) || entry.sourceTruncated !== false) {
        throw new Error('Invalid article cache ID or truncated source');
      }
      if (!area) return 'written';

      const key = makeCacheKey(entry.tweetId);
      const previous = (await withTimeout(area.get(key), operationTimeoutMs))[key];
      const nowMs = now();
      const existing = isValidArticleCacheEntry(previous, entry.tweetId) &&
        !isEntryExpired(previous, nowMs, ttlMs) && previous.sourceHash === entry.sourceHash ? previous : null;
      if (existing?.tier === 'llm' && entry.tier === 'free') return 'skipped_llm_priority';

      const record: ArticleCacheEntry = {
        ...entry,
        schemaVersion: CACHE_SCHEMA_VERSION,
        createdAt: existing?.createdAt ?? nowMs,
        updatedAt: nowMs,
      };
      await withTimeout(area.set({ [key]: record }), operationTimeoutMs);
      const keys = await listCacheKeys(area);
      if (keys.length > maxEntries) await cleanKeys(area, keys, evictionTarget);
      return 'written';
    }),
    delete: (tweetId) => runWriteInOrder(async () => {
      if (area) await removeWithTimeout(area, makeCacheKey(tweetId));
    }),
    cleanupExpiredAndEvict: () => runWriteInOrder(async () => {
      if (!area) return emptyCleanupResult();
      return cleanKeys(area, await listCacheKeys(area), maxEntries);
    }),
  };
}
