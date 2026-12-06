import type { TranslatedPost } from './errors.ts';
import { getDefaultCacheStorageArea } from './storage.ts';
import type { CacheStorageAreaLike } from './storage.ts';

export const CACHE_SCHEMA_VERSION = 1 as const;
export const CACHE_KEY_PREFIX = 'xat_cache:';
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_CACHE_ENTRIES = 1000;
export const CACHE_CLEANUP_ALARM_NAME = 'xat_cache_cleanup';
export const CACHE_CLEANUP_PERIOD_MINUTES = 60;

export type CacheTier = 'free' | 'llm';
export type TranslationProvider = 'x-native' | 'chrome-offline' | 'openai';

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

export interface PersistentCacheOptions {
  area?: CacheStorageAreaLike | null;
  ttlMs?: number;
  maxEntries?: number;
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
  ): Promise<'written' | 'skipped_llm_priority'>;
  delete(tweetId: string): Promise<void>;
  cleanupExpiredAndEvict(): Promise<CacheCleanupResult>;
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
  const preview = comparableText.replace(/\s+/gu, ' ').trim().replace(/(?:…|\.\.\.)+$/u, '').trim();
  return {
    sourceHash: computeSourceHash(canonicalText),
    sourcePreview: Array.from(preview).slice(0, 200).join(''),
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
    (expectedTweetId === undefined || raw.tweetId === expectedTweetId) &&
    typeof raw.sourceHash === 'string' && Boolean(raw.sourceHash.trim()) &&
    typeof raw.sourcePreview === 'string' &&
    typeof raw.sourceTruncated === 'boolean' &&
    (raw.tier === 'free' || raw.tier === 'llm') &&
    (raw.provider === 'x-native' || raw.provider === 'chrome-offline' || raw.provider === 'openai') &&
    isPositiveTimestamp(raw.createdAt) && isPositiveTimestamp(raw.updatedAt) &&
    isValidTranslatedPost(raw.translated, raw.tweetId);
}

export function isEntryExpired(
  entry: TranslationCacheEntry,
  nowMs: number,
  ttlMs = CACHE_TTL_MS,
): boolean {
  return nowMs - entry.updatedAt >= ttlMs;
}

export function isSourceCompatible(entry: TranslationCacheEntry, current: SourceFingerprint): boolean {
  if (entry.sourceHash === current.sourceHash) return true;
  if (entry.provider !== 'x-native' || entry.sourceTruncated === current.sourceTruncated) return false;

  const shortPreview = entry.sourceTruncated ? entry.sourcePreview : current.sourcePreview;
  const fullPreview = entry.sourceTruncated ? current.sourcePreview : entry.sourcePreview;
  return Array.from(shortPreview).length >= 20 && fullPreview.startsWith(shortPreview);
}

function emptyCleanupResult(): CacheCleanupResult {
  return { removedExpired: 0, removedInvalid: 0, removedEvicted: 0 };
}

export function createPersistentTranslationCache(options: PersistentCacheOptions = {}): TranslationCacheStore {
  const area = options.area === undefined ? getDefaultCacheStorageArea() : options.area;
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const now = options.now ?? Date.now;
  let pendingOperation = Promise.resolve();

  function runInOrder<T>(operation: () => Promise<T>): Promise<T> {
    // Keep read/modify/write operations ordered within this store, including lazy deletions.
    const result = pendingOperation.then(operation);
    pendingOperation = result.then(() => undefined, () => undefined);
    return result;
  }

  async function listCacheKeys(storage: CacheStorageAreaLike): Promise<string[]> {
    const keys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
    return keys.filter(isCacheKey);
  }

  async function cleanKeys(storage: CacheStorageAreaLike, keys: string[]): Promise<CacheCleanupResult> {
    const result = emptyCleanupResult();
    if (keys.length === 0) return result;

    const stored = await storage.get(keys);
    const nowMs = now();
    const toRemove: string[] = [];
    const valid: TranslationCacheEntry[] = [];
    for (const key of keys) {
      if (!Object.hasOwn(stored, key)) continue;
      const entry = stored[key];
      if (!isValidCacheEntry(entry, key.slice(CACHE_KEY_PREFIX.length))) {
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
      const evicted = valid.slice(0, valid.length - maxEntries);
      result.removedEvicted = evicted.length;
      for (const entry of evicted) toRemove.push(makeCacheKey(entry.tweetId));
    }
    if (toRemove.length) await storage.remove(toRemove);
    return result;
  }

  const getMany: TranslationCacheStore['getMany'] = (requests) => runInOrder(async () => {
    const hits = new Map<string, TranslationCacheEntry>();
    if (!area || requests.length === 0) return hits;

    const byKey = new Map<string, { tweetId: string; source: SourceFingerprint }>();
    for (const request of requests) {
      const key = makeCacheKey(request.tweetId);
      if (!byKey.has(key)) byKey.set(key, request);
    }
    const stored = await area.get([...byKey.keys()]);
    const nowMs = now();
    const staleKeys: string[] = [];
    for (const [key, { tweetId, source }] of byKey) {
      if (!Object.hasOwn(stored, key)) continue;
      const entry = stored[key];
      if (isValidCacheEntry(entry, tweetId) && !isEntryExpired(entry, nowMs, ttlMs) && isSourceCompatible(entry, source)) {
        hits.set(tweetId, entry);
      } else {
        staleKeys.push(key);
      }
    }
    if (staleKeys.length) await area.remove(staleKeys);
    return hits;
  });

  return {
    async get(tweetId, source) {
      return (await getMany([{ tweetId, source }])).get(tweetId) ?? null;
    },
    getMany,
    set: (entry) => runInOrder(async () => {
      if (!area) return 'written';

      const key = makeCacheKey(entry.tweetId);
      const stored = await area.get(key);
      const previous = stored[key];
      const nowMs = now();
      const existing = isValidCacheEntry(previous, entry.tweetId) &&
        !isEntryExpired(previous, nowMs, ttlMs) && isSourceCompatible(previous, entry) ? previous : null;
      if (existing?.tier === 'llm' && entry.tier === 'free') return 'skipped_llm_priority';

      const record: TranslationCacheEntry = {
        ...entry,
        schemaVersion: CACHE_SCHEMA_VERSION,
        createdAt: existing?.createdAt ?? nowMs,
        updatedAt: nowMs,
      };
      await area.set({ [key]: record });
      const keys = await listCacheKeys(area);
      if (keys.length > maxEntries) await cleanKeys(area, keys);
      return 'written';
    }),
    delete: (tweetId) => runInOrder(async () => {
      await area?.remove(makeCacheKey(tweetId));
    }),
    cleanupExpiredAndEvict: () => runInOrder(async () => {
      if (!area) return emptyCleanupResult();
      return cleanKeys(area, await listCacheKeys(area));
    }),
  };
}
