import {
  CACHE_SCHEMA_VERSION,
  CACHE_TTL_MS,
  buildSourceFingerprint,
  createPersistentTranslationCache,
  isEntryExpired,
  isSourceCompatible,
} from '../shared/cache.ts';
import type { SourceFingerprint, TranslationCacheEntry, TranslationCacheStore } from '../shared/cache.ts';
import type { Result, TranslatedPost } from '../shared/errors.ts';
import { DEFAULT_BATCH_SIZE, STORAGE_KEYS, getDefaultCacheStorageArea, parseBatchSize, readBatchSize, readEnabled } from '../shared/storage.ts';
import { BatchScheduler } from './batch-scheduler.ts';
import type { StandbyItem, StandbyTarget } from './batch-scheduler.ts';
import { extractFeedCandidate, extractTweetId } from './extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText } from './format-guard.ts';
import { SerialTranslationQueue } from './queue.ts';
import {
  clearAllLoadingStates,
  clearLoadingState,
  mountErrorState,
  mountLoadingState,
  mountTranslation,
  restoreAllTranslations,
} from './renderer.ts';
import { createRouteObserver, getDefaultRouteWindow, isSkippedPathname } from './route-observer.ts';
import type { RouteObserver, RouteWindowLike } from './route-observer.ts';
import { translateWithXNative } from './x-native-adapter.ts';

export const MAX_MEMORY_CACHE_SIZE = 500;

const ARTICLE_SELECTOR = 'article[data-testid="tweet"]';

type ContentWindowLike = RouteWindowLike & { readonly scrollY?: number };

interface CacheLookup {
  tweetId: string;
  source: SourceFingerprint;
  targets: Set<HTMLElement>;
  fromScan: boolean;
}

export interface StorageChangeListener {
  (changes: Record<string, { newValue?: unknown }>, areaName: string): void;
}

export interface ContentControllerDeps {
  doc?: Document;
  getPathname?: () => string;
  getRouteKey?: () => string;
  win?: ContentWindowLike;
  scheduleMicrotask?: (callback: () => void) => void;
  translate?: (tweetId: string, signal: AbortSignal) => Promise<Result<TranslatedPost>>;
  readEnabledFn?: () => Promise<boolean>;
  readBatchSizeFn?: () => Promise<number>;
  initialBatchSize?: number;
  addStorageChangeListener?: (listener: StorageChangeListener) => void;
  scheduleFrame?: (callback: () => void) => void;
  createIntersectionObserver?: (
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) => IntersectionObserver;
  createMutationObserver?: (callback: MutationCallback) => MutationObserver;
  warn?: (message: string, context: Record<string, unknown>) => void;
  maxMemoryCacheSize?: number;
  maxPendingQueue?: number;
  persistentCache?: TranslationCacheStore | null;
  now?: () => number;
  cacheTtlMs?: number;
}

export interface ContentController {
  bootstrap: () => Promise<void>;
  start: () => void;
  stop: () => void;
  checkRouteChange: () => boolean;
  handleArticleVisible: (article: Element) => void;
  getState: () => {
    isEnabled: boolean;
    cacheSize: number;
    pendingTargetCount: number;
    currentRoute: string;
    generation: number;
    readonly batchSize: number;
    readonly currentBatchLimit: number;
    readonly currentBatchUsed: number;
    readonly standbyCount: number;
  };
}

export function createContentController(deps: ContentControllerDeps = {}): ContentController {
  const doc = deps.doc ?? document;
  const getRouteKey =
    deps.getRouteKey ??
    deps.getPathname ??
    (() => `${window.location.pathname}${window.location.search}`);
  const translateFn = deps.translate ?? ((tweetId, signal) => translateWithXNative(tweetId, signal));
  const readEnabledFn = deps.readEnabledFn ?? (() => readEnabled());
  const readBatchSizeFn = deps.readBatchSizeFn ?? (() =>
    typeof chrome !== 'undefined' && Boolean(chrome.storage?.local)
      ? readBatchSize() : Promise.resolve(DEFAULT_BATCH_SIZE));
  const routeWin = deps.win ?? getDefaultRouteWindow();
  const addStorageChangeListener =
    deps.addStorageChangeListener ??
    ((listener: StorageChangeListener) => {
      chrome.storage.onChanged.addListener(listener);
    });
  const scheduleFrame =
    deps.scheduleFrame ??
    ((callback: () => void) => {
      requestAnimationFrame(() => callback());
    });
  const createIntersectionObserver =
    deps.createIntersectionObserver ??
    ((callback: IntersectionObserverCallback, options?: IntersectionObserverInit) =>
      new IntersectionObserver(callback, options));
  const createMutationObserver =
    deps.createMutationObserver ??
    ((callback: MutationCallback) => new MutationObserver(callback));
  const warnFn =
    deps.warn ??
    ((message: string, context: Record<string, unknown>) => {
      console.warn(message, context);
    });
  const maxMemoryCacheSize = Math.max(1, deps.maxMemoryCacheSize ?? MAX_MEMORY_CACHE_SIZE);
  let maxPendingCacheLookups = Math.max(100, (deps.maxPendingQueue ?? 50) * 2);
  const nowFn = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? CACHE_TTL_MS;
  const cacheArea = deps.persistentCache === undefined ? getDefaultCacheStorageArea() : null;
  const persistentCache = deps.persistentCache === undefined
    ? (cacheArea ? createPersistentTranslationCache({ area: cacheArea, now: nowFn, ttlMs: cacheTtlMs }) : null)
    : deps.persistentCache;

  const memoryCache = new Map<string, TranslationCacheEntry>();
  const pendingTargets = new Map<string, Set<HTMLElement>>();
  const pendingCacheLookups = new Map<string, CacheLookup>();
  // Reserve posts queued behind an earlier scan so observer callbacks cannot overtake it.
  const queuedScanLookups = new Map<string, CacheLookup>();
  let mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
  let pendingMountFrames = new WeakSet<HTMLElement>();
  let observedArticles = new WeakSet<Element>();
  const queue = new SerialTranslationQueue(1, deps.maxPendingQueue ?? 50);
  let configuredBatchSize = parseBatchSize(deps.initialBatchSize) ?? DEFAULT_BATCH_SIZE;
  const scheduler = new BatchScheduler(configuredBatchSize, readScrollY());
  syncQueueCapacity();

  let isEnabled = false;
  let intersectionObserver: IntersectionObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  let routeObserver: RouteObserver | null = null;
  let currentRouteKey = '/';
  let pendingScanScheduled = false;
  let scanCommitTail = Promise.resolve();
  let scanCommitPending = false;

  function readScrollY(): number | undefined {
    const scrollY = deps.win ? deps.win.scrollY : typeof window === 'undefined' ? undefined : window.scrollY;
    return typeof scrollY === 'number' && Number.isFinite(scrollY) ? scrollY : undefined;
  }

  function syncQueueCapacity(): void {
    if (deps.maxPendingQueue !== undefined) return;
    const nextCap = Math.max(50, configuredBatchSize, scheduler.currentBatchLimit, queue.pendingCount);
    queue.setMaxPending(nextCap);
    maxPendingCacheLookups = Math.max(100, nextCap > Number.MAX_SAFE_INTEGER / 2 ? Number.MAX_SAFE_INTEGER : nextCap * 2);
  }

  function applyBatchSize(batchSize: number): void {
    configuredBatchSize = batchSize;
    scheduler.setNextBatchSize(batchSize);
    syncQueueCapacity();
  }

  function isSkippedPage(routeKey = currentRouteKey): boolean {
    return isSkippedPathname(routeKey);
  }

  function fingerprintSource(textEl: HTMLElement, isTruncated: boolean): SourceFingerprint {
    return buildSourceFingerprint(
      extractCanonicalSourceText(textEl),
      extractPlainComparableText(textEl),
      isTruncated,
    );
  }

  function warnCacheFailure(tweetId: string, operation: 'get' | 'set', err: unknown, batchCount = 1): void {
    const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
    const context = { tweetId, operation, errorName };
    warnFn('[x-auto-translate] cache operation failed', batchCount === 1 ? context : { ...context, batchCount });
  }

  function canUseCachedEntry(entry: TranslationCacheEntry, source: SourceFingerprint): boolean {
    return !isEntryExpired(entry, nowFn(), cacheTtlMs) && isSourceCompatible(entry, source);
  }

  function readMemoryCache(tweetId: string, source: SourceFingerprint): TranslationCacheEntry | null {
    const entry = memoryCache.get(tweetId);
    if (!entry) return null;
    if (canUseCachedEntry(entry, source)) return entry;

    memoryCache.delete(tweetId);
    return null;
  }

  function setMemoryCache(entry: TranslationCacheEntry): TranslationCacheEntry {
    const { tweetId } = entry;
    const existing = memoryCache.get(tweetId);
    if (existing?.tier === 'llm' && entry.tier === 'free' && canUseCachedEntry(existing, entry)) {
      return existing;
    }
    memoryCache.delete(tweetId);
    memoryCache.set(tweetId, entry);
    while (memoryCache.size > maxMemoryCacheSize) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      memoryCache.delete(oldestKey);
    }
    return entry;
  }

  function pruneAndCheckConnected(tweetId: string, targets: Set<HTMLElement>): boolean {
    for (const el of targets) {
      if (!el.isConnected) {
        clearTargetLoading(tweetId, el);
        targets.delete(el);
      }
    }
    return targets.size > 0;
  }

  function isCurrentRun(generation: number): boolean {
    routeObserver?.checkNow();
    return isEnabled && !isSkippedPage() && generation === queue.currentGeneration;
  }

  function clearTargetLoading(tweetId: string, textEl: HTMLElement): void {
    if (textEl.nextElementSibling?.getAttribute('data-xat-root') === tweetId) clearLoadingState(textEl);
  }

  function mountCacheEntry(textEl: HTMLElement, entry: TranslationCacheEntry): void {
    mountTranslation(textEl, entry.translated);
    mountedCacheMeta.set(textEl, entry);
  }

  function mountCachedTranslation(textEl: HTMLElement, cached: TranslationCacheEntry): void {
    const scheduled = pendingMountFrames;
    if (scheduled.has(textEl)) return;
    scheduled.add(textEl);
    const runGeneration = queue.currentGeneration;
    const existingSibling = textEl.nextElementSibling;
    scheduleFrame(() => {
      scheduled.delete(textEl);
      if (isCurrentRun(runGeneration) && textEl.isConnected && textEl.parentElement && textEl.nextElementSibling === existingSibling) {
        mountCacheEntry(textEl, cached);
      }
    });
  }

  function retryTweet(tweetId: string, textEl: HTMLElement): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !textEl.isConnected || !textEl.parentElement) return;

    const sibling = textEl.nextElementSibling;
    if (sibling?.getAttribute('data-xat-root') !== tweetId || sibling.getAttribute('data-xat-state') !== 'failed') return;
    const article = textEl.closest(ARTICLE_SELECTOR);
    const candidate = article && extractFeedCandidate(article);
    if (candidate?.tweetId !== tweetId || candidate.textEl !== textEl) return;
    const source = fingerprintSource(textEl, candidate.isTruncated);
    const cached = readMemoryCache(tweetId, source);
    if (cached) {
      mountCachedTranslation(textEl, cached);
    } else {
      enqueueTranslation(tweetId, textEl, source);
    }
  }

  function enqueueTranslation(tweetId: string, textEl: HTMLElement, source: SourceFingerprint): void {
    if (!textEl.isConnected || !textEl.parentElement) return;
    const existingTargets = pendingTargets.get(tweetId);
    if (existingTargets) {
      pruneAndCheckConnected(tweetId, existingTargets);
      existingTargets.add(textEl);
      mountLoadingState(textEl, tweetId);
      return;
    }

    const runGeneration = queue.currentGeneration;
    const targets = new Set<HTMLElement>([textEl]);
    pendingTargets.set(tweetId, targets);
    mountLoadingState(textEl, tweetId);
    const clearTargets = (): void => {
      if (pendingTargets.get(tweetId) === targets) {
        for (const targetEl of targets) clearTargetLoading(tweetId, targetEl);
        pendingTargets.delete(tweetId);
      }
      targets.clear();
    };

    void (async () => {
      const result = await queue.enqueue(
        (signal) => translateFn(tweetId, signal),
        {
          shouldRun: () => isEnabled && getRouteKey() === currentRouteKey && pruneAndCheckConnected(tweetId, targets),
          onCancel: clearTargets,
        },
      );
      if (!isCurrentRun(runGeneration) || (!result.ok && result.error.code === 'CANCELLED')) {
        clearTargets();
        return;
      }
      let translatedEntry: TranslationCacheEntry | undefined;
      if (result.ok) {
        const nowMs = nowFn();
        const entry = { tweetId, ...source, tier: 'free', provider: 'x-native', translated: result.data } as const;
        translatedEntry = setMemoryCache({
          ...entry,
          schemaVersion: CACHE_SCHEMA_VERSION,
          createdAt: nowMs,
          updatedAt: nowMs,
        });
        void persistentCache?.set(entry).catch((err) => warnCacheFailure(tweetId, 'set', err));
      } else {
        const context: Record<string, unknown> = { tweetId, code: result.error.code };
        if (result.error.httpStatus !== undefined) context.httpStatus = result.error.httpStatus;
        warnFn('[x-auto-translate] translation failed', context);
      }

      scheduleFrame(() => {
        try {
          if (!isCurrentRun(runGeneration)) return;
          for (const targetEl of targets) {
            if (!targetEl.isConnected || !targetEl.parentElement) continue;
            const sibling = targetEl.nextElementSibling;
            if (sibling?.getAttribute('data-xat-root') !== tweetId || sibling.getAttribute('data-xat-state') !== 'loading') continue;
            if (translatedEntry) {
              mountCacheEntry(targetEl, translatedEntry);
            } else if (!result.ok) {
              mountErrorState(targetEl, tweetId, result.error, () => retryTweet(tweetId, targetEl));
            }
          }
        } finally {
          clearTargets();
        }
      });
    })();
  }

  function mountCacheHit(tweetId: string, article: Element, textEl: HTMLElement, cached: TranslationCacheEntry): void {
    scheduler.syncMemberArticle(tweetId, article);
    mountCachedTranslation(textEl, cached);
  }

  function admitOrPark(tweetId: string, { article, textEl, source }: StandbyTarget): void {
    if (!article.isConnected || !textEl.isConnected || !textEl.parentElement) return;
    if (pendingTargets.has(tweetId)) {
      scheduler.syncMemberArticle(tweetId, article);
      enqueueTranslation(tweetId, textEl, source);
      return;
    }
    const admission = scheduler.registerMiss(tweetId, article, textEl, source);
    if (admission.openedNewBatch) syncQueueCapacity();
    if (admission.action === 'admit') enqueueTranslation(tweetId, textEl, source);
  }

  function getCacheLookup(tweetId: string): CacheLookup | undefined {
    return pendingCacheLookups.get(tweetId) ?? queuedScanLookups.get(tweetId);
  }

  function hasSettledRoot(tweetId: string, textEl: HTMLElement): boolean {
    const root = textEl.nextElementSibling;
    return root?.getAttribute('data-xat-root') === tweetId &&
      (root.getAttribute('data-xat-state') === 'translated' || root.getAttribute('data-xat-state') === 'failed');
  }

  function tryAdmitStandby(item: StandbyItem): boolean {
    syncQueueCapacity();
    const { tweetId, targets } = item;
    const alreadyPending = pendingTargets.has(tweetId);
    const admittedTargets: StandbyTarget[] = [];
    for (const { article, textEl } of targets) {
      if (!article.isConnected || !textEl.isConnected || pendingMountFrames.has(textEl) || hasSettledRoot(tweetId, textEl)) continue;
      const candidate = extractFeedCandidate(article);
      if (candidate?.tweetId !== tweetId || candidate.textEl !== textEl) continue;
      const source = fingerprintSource(textEl, candidate.isTruncated);
      const cached = readMemoryCache(tweetId, source);
      if (cached) {
        mountCacheHit(tweetId, article, textEl, cached);
        continue;
      }
      const lookup = getCacheLookup(tweetId);
      if (lookup) {
        lookup.targets.add(textEl);
        continue;
      }
      const pending = pendingTargets.get(tweetId);
      if (pending?.has(textEl)) continue;
      enqueueTranslation(tweetId, textEl, source);
      admittedTargets.push({ article, textEl, source });
    }
    item.targets = admittedTargets;
    return !alreadyPending && admittedTargets.length > 0;
  }

  function checkBatchUnlock(): void {
    if (!scheduler.isCurrentBatchFull() || !scheduler.shouldUnlock(false)) return;
    if (scheduler.unlockNextBatch(tryAdmitStandby).openedNewBatch) syncQueueCapacity();
  }

  function commitLookup(lookup: CacheLookup, persisted: TranslationCacheEntry | null, generation: number): void {
    const { tweetId, source, targets } = lookup;
    if (!isCurrentRun(generation) || pendingCacheLookups.get(tweetId) !== lookup) return;
    pendingCacheLookups.delete(tweetId);

    for (const target of targets) {
      if (!target.isConnected || !target.parentElement || pendingMountFrames.has(target) || hasSettledRoot(tweetId, target)) continue;

      const article = target.closest(ARTICLE_SELECTOR);
      if (!article) continue;
      const candidate = extractFeedCandidate(article);
      if (candidate?.tweetId !== tweetId || candidate.textEl !== target) continue;
      const currentSource = fingerprintSource(target, candidate.isTruncated);
      if (persisted && canUseCachedEntry(persisted, currentSource)) {
        const cached = setMemoryCache(persisted);
        mountCacheHit(tweetId, article, target, cached);
      } else if (source.sourceHash !== currentSource.sourceHash || source.sourceTruncated !== currentSource.sourceTruncated) {
        handleArticleVisible(article);
      } else {
        const cached = readMemoryCache(tweetId, currentSource);
        if (cached) mountCacheHit(tweetId, article, target, cached);
        else admitOrPark(tweetId, { article, textEl: target, source: currentSource });
      }
    }
  }

  async function lookupTranslation(cache: TranslationCacheStore, lookup: CacheLookup, generation: number): Promise<void> {
    const { tweetId, source } = lookup;
    let persisted: TranslationCacheEntry | null = null;
    try {
      persisted = await cache.get(tweetId, source);
    } catch (err) {
      warnCacheFailure(tweetId, 'get', err);
    }
    if (pendingCacheLookups.get(tweetId) !== lookup) return;
    commitLookup(lookup, persisted, generation);
    if (isCurrentRun(generation)) checkBatchUnlock();
  }

  function startSingleLookup(cache: TranslationCacheStore, tweetId: string, textEl: HTMLElement, source: SourceFingerprint): void {
    for (const [pendingId, lookup] of pendingCacheLookups) {
      if (!lookup.fromScan && !pruneAndCheckConnected(pendingId, lookup.targets)) pendingCacheLookups.delete(pendingId);
    }
    if (pendingCacheLookups.size >= maxPendingCacheLookups) {
      for (const [pendingId, lookup] of pendingCacheLookups) {
        if (lookup.fromScan) continue;
        lookup.targets.clear();
        pendingCacheLookups.delete(pendingId);
        break;
      }
    }
    const lookup = { tweetId, source, targets: new Set([textEl]), fromScan: false };
    pendingCacheLookups.set(tweetId, lookup);
    void lookupTranslation(cache, lookup, queue.currentGeneration);
  }

  function handleArticleVisible(article: Element): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage()) return;

    const candidate = extractFeedCandidate(article);
    if (!candidate) return;

    const { tweetId, textEl, isTruncated } = candidate;
    scheduler.syncMemberArticle(tweetId, article);
    if (pendingMountFrames.has(textEl)) return;
    const sibling = textEl.nextElementSibling;
    const targets = pendingTargets.get(tweetId);
    let mounted: TranslationCacheEntry | undefined;
    if (sibling?.getAttribute('data-xat-root') === tweetId) {
      const state = sibling.getAttribute('data-xat-state');
      if (state === 'translated') {
        mounted = mountedCacheMeta.get(textEl);
        if (!mounted) return;
      } else {
        if (state !== 'loading' || targets?.has(textEl)) return;
        // A cloned article can carry the loading marker without being a request target.
        if (!targets) clearLoadingState(textEl);
      }
    }

    const source = fingerprintSource(textEl, isTruncated);
    if (mounted) {
      if (canUseCachedEntry(mounted, source)) return;
      mountedCacheMeta.delete(textEl);
      textEl.style.display = textEl.getAttribute('data-xat-prev-display') ?? '';
      textEl.removeAttribute('data-xat-hidden');
      textEl.removeAttribute('data-xat-prev-display');
      sibling?.remove();
    }
    const cached = readMemoryCache(tweetId, source);
    if (cached) {
      mountCacheHit(tweetId, article, textEl, cached);
      return;
    }
    if (!persistentCache || targets) {
      admitOrPark(tweetId, { article, textEl, source });
      checkBatchUnlock();
      return;
    }

    const existingLookup = getCacheLookup(tweetId);
    if (existingLookup) {
      existingLookup.targets.add(textEl);
      return;
    }
    startSingleLookup(persistentCache, tweetId, textEl, source);
  }

  async function commitScan(cache: TranslationCacheStore, lookups: CacheLookup[], generation: number): Promise<void> {
    let offset = 0;
    while (offset < lookups.length && isCurrentRun(generation)) {
      const chunk = lookups.slice(offset, offset + maxPendingCacheLookups);
      offset += chunk.length;
      for (const lookup of chunk) {
        const { tweetId } = lookup;
        queuedScanLookups.delete(tweetId);
        pendingCacheLookups.set(tweetId, lookup);
      }

      const requests = chunk.map(({ tweetId, source }) => ({ tweetId, source }));
      let hits: Map<string, TranslationCacheEntry> | undefined;
      try {
        hits = await cache.getMany(requests);
      } catch (err) {
        warnCacheFailure(requests[0].tweetId, 'get', err, requests.length);
      }
      if (!isCurrentRun(generation)) return;
      for (const lookup of chunk) {
        commitLookup(lookup, hits?.get(lookup.tweetId) ?? null, generation);
      }
      if (isCurrentRun(generation)) checkBatchUnlock();
    }
  }

  function scheduleScanCommit(cache: TranslationCacheStore, lookups: CacheLookup[]): void {
    const generation = queue.currentGeneration;
    const run = () => commitScan(cache, lookups, generation);
    const commit = scanCommitPending ? scanCommitTail.then(run) : run();
    scanCommitPending = true;
    const finish = (): void => {
      if (scanCommitTail === tail) scanCommitPending = false;
    };
    const tail = commit.then(finish, (err: unknown) => {
      finish();
      warnCacheFailure(lookups[0].tweetId, 'get', err, lookups.length);
    });
    scanCommitTail = tail;
  }

  function scanArticles(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !intersectionObserver) {
      return;
    }
    const candidates = new Map<string, StandbyTarget[]>();
    for (const article of doc.querySelectorAll(ARTICLE_SELECTOR)) {
      if (observedArticles.has(article)) continue;
      observedArticles.add(article);
      intersectionObserver.observe(article);
      const candidate = extractFeedCandidate(article);
      if (!candidate) continue;
      const { tweetId, textEl, isTruncated } = candidate;
      scheduler.syncMemberArticle(tweetId, article);
      if (hasSettledRoot(tweetId, textEl) || pendingTargets.get(tweetId)?.has(textEl) || pendingMountFrames.has(textEl)) continue;

      const target = { article, textEl, source: fingerprintSource(textEl, isTruncated) };
      const group = candidates.get(tweetId);
      if (group) group.push(target);
      else candidates.set(tweetId, [target]);
    }

    const newLookups: CacheLookup[] = [];
    for (const [tweetId, targets] of candidates) {
      for (const target of targets) {
        const { article, textEl, source } = target;
        const cached = readMemoryCache(tweetId, source);
        if (cached) {
          mountCacheHit(tweetId, article, textEl, cached);
        } else if (!persistentCache || pendingTargets.has(tweetId)) {
          admitOrPark(tweetId, target);
        } else {
          const existing = getCacheLookup(tweetId);
          if (existing) {
            existing.targets.add(textEl);
          } else {
            const lookup = { tweetId, source, targets: new Set([textEl]), fromScan: true };
            queuedScanLookups.set(tweetId, lookup);
            newLookups.push(lookup);
          }
        }
      }
    }
    if (persistentCache && newLookups.length > 0) scheduleScanCommit(persistentCache, newLookups);
    checkBatchUnlock();
  }

  function scheduleScan(): void {
    if (pendingScanScheduled || !isEnabled) {
      return;
    }
    pendingScanScheduled = true;
    const scanGeneration = queue.currentGeneration;
    scheduleFrame(() => {
      if (!isEnabled || scanGeneration !== queue.currentGeneration) {
        return;
      }
      pendingScanScheduled = false;
      if (!routeObserver?.checkNow()) {
        scanArticles();
      }
    });
  }

  function attachIntersectionObserver(): void {
    if (!isEnabled || isSkippedPage()) {
      return;
    }

    const observerGeneration = queue.currentGeneration;
    intersectionObserver = createIntersectionObserver(
      (entries) => {
        routeObserver?.checkNow();
        if (!isEnabled || isSkippedPage() || observerGeneration !== queue.currentGeneration) return;
        if (scheduler.handleIntersectionChanges(entries, tryAdmitStandby).openedNewBatch) syncQueueCapacity();
        for (const entry of entries) {
          if (!entry.isIntersecting || scheduler.isStandbyArticle(entry.target)) continue;
          const tweetId = extractTweetId(entry.target);
          if (tweetId === null) continue;
          scheduler.syncMemberArticle(tweetId, entry.target);
          if (!pendingTargets.has(tweetId) && !getCacheLookup(tweetId)) handleArticleVisible(entry.target);
        }
      },
      { rootMargin: '120px 0px' },
    );
    scanArticles();
  }

  function detachIntersectionObserver(resetObserved: boolean): void {
    intersectionObserver?.disconnect();
    intersectionObserver = null;
    if (resetObserved) {
      observedArticles = new WeakSet<Element>();
    }
  }

  function cancelPendingTranslations(): void {
    queue.cancelAll();
    for (const [tweetId, targets] of pendingTargets) {
      for (const targetEl of targets) clearTargetLoading(tweetId, targetEl);
      targets.clear();
    }
    pendingTargets.clear();
    for (const { targets } of pendingCacheLookups.values()) targets.clear();
    pendingCacheLookups.clear();
    for (const { targets } of queuedScanLookups.values()) targets.clear();
    queuedScanLookups.clear();
    pendingMountFrames = new WeakSet();
    pendingScanScheduled = false;
    clearAllLoadingStates(doc);
  }

  function resetBatches(): void {
    scheduler.reset(readScrollY());
    scanCommitTail = Promise.resolve();
    scanCommitPending = false;
    syncQueueCapacity();
  }

  function handleRouteChange(nextRouteKey: string, prevRouteKey: string): void {
    const wasSkipped = isSkippedPage(prevRouteKey);
    currentRouteKey = nextRouteKey;
    if (!isEnabled) {
      return;
    }

    cancelPendingTranslations();
    resetBatches();
    const willSkip = isSkippedPage(nextRouteKey);
    detachIntersectionObserver(wasSkipped && !willSkip);
    if (willSkip) {
      return;
    }

    attachIntersectionObserver();
  }

  function onScroll(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage()) return;
    if (scheduler.handleScroll(readScrollY(), tryAdmitStandby).openedNewBatch) syncQueueCapacity();
  }

  function start(): void {
    if (isEnabled) {
      return;
    }
    isEnabled = true;
    scheduler.reset(readScrollY());
    routeObserver = createRouteObserver({
      getRouteKey,
      onRouteChange: handleRouteChange,
      win: routeWin,
      doc,
      scheduleMicrotask: deps.scheduleMicrotask,
    });
    currentRouteKey = routeObserver.getCurrentRouteKey();
    routeWin?.addEventListener('scroll', onScroll, { passive: true });
    mutationObserver = createMutationObserver(() => {
      routeObserver?.checkNow();
      if (!isSkippedPage()) {
        scheduleScan();
      }
    });

    if (doc.body) {
      mutationObserver.observe(doc.body, { childList: true, subtree: true });
    }

    attachIntersectionObserver();
  }

  function stop(): void {
    isEnabled = false;
    if (routeObserver) {
      routeObserver.disconnect();
      routeWin?.removeEventListener('scroll', onScroll);
    }
    routeObserver = null;
    detachIntersectionObserver(true);
    mutationObserver?.disconnect();
    mutationObserver = null;
    cancelPendingTranslations();
    resetBatches();
    mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
    restoreAllTranslations(doc);
  }

  async function readInitialBatchSize(): Promise<number> {
    try {
      return parseBatchSize(await readBatchSizeFn()) ?? DEFAULT_BATCH_SIZE;
    } catch (err) {
      const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
      warnFn('[x-auto-translate] batch size read failed', { errorName });
      return DEFAULT_BATCH_SIZE;
    }
  }

  async function bootstrap(): Promise<void> {
    let hasEnabledUpdate = false;
    let hasBatchSizeUpdate = false;

    addStorageChangeListener((changes, areaName) => {
      if (areaName !== 'local') {
        return;
      }
      const batchSize = changes[STORAGE_KEYS.BATCH_SIZE]?.newValue;
      if (typeof batchSize === 'number' && parseBatchSize(batchSize) !== null) {
        hasBatchSizeUpdate = true;
        applyBatchSize(batchSize);
      }
      const enabledChange = changes[STORAGE_KEYS.ENABLED];
      if (!enabledChange || typeof enabledChange.newValue !== 'boolean') {
        return;
      }
      hasEnabledUpdate = true;
      if (enabledChange.newValue) {
        start();
      } else {
        stop();
      }
    });

    const enabledPromise = readEnabledFn();
    const batchSizePromise = readInitialBatchSize().then((initialBatchSize) => {
      if (!hasBatchSizeUpdate) applyBatchSize(initialBatchSize);
      return initialBatchSize;
    });
    const [initialEnabled, initialBatchSize] = await Promise.all([enabledPromise, batchSizePromise]);
    if (!hasBatchSizeUpdate) applyBatchSize(initialBatchSize);
    if (!hasEnabledUpdate && initialEnabled) {
      start();
    }
  }

  return {
    bootstrap,
    start,
    stop,
    checkRouteChange: () => routeObserver?.checkNow() ?? false,
    handleArticleVisible,
    getState: () => {
      const { batchSize, currentBatchLimit, currentBatchUsed, standbyCount } = scheduler.getSnapshot();
      return {
        isEnabled,
        cacheSize: memoryCache.size,
        pendingTargetCount: pendingTargets.size,
        currentRoute: currentRouteKey,
        generation: queue.currentGeneration,
        batchSize,
        currentBatchLimit,
        currentBatchUsed,
        standbyCount,
      };
    },
  };
}

if (
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  Boolean(chrome.storage?.local)
) {
  const controller = createContentController();
  void controller.bootstrap();
}
