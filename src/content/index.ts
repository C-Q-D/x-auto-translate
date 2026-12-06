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
import { STORAGE_KEYS, getDefaultCacheStorageArea, readEnabled } from '../shared/storage.ts';
import { extractFeedCandidate } from './extractor.ts';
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

export interface StorageChangeListener {
  (changes: Record<string, { newValue?: unknown }>, areaName: string): void;
}

export interface ContentControllerDeps {
  doc?: Document;
  getPathname?: () => string;
  getRouteKey?: () => string;
  win?: RouteWindowLike;
  scheduleMicrotask?: (callback: () => void) => void;
  translate?: (tweetId: string, signal: AbortSignal) => Promise<Result<TranslatedPost>>;
  readEnabledFn?: () => Promise<boolean>;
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
  const maxPendingCacheLookups = Math.max(100, (deps.maxPendingQueue ?? 50) * 2);
  const nowFn = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? CACHE_TTL_MS;
  const cacheArea = deps.persistentCache === undefined ? getDefaultCacheStorageArea() : null;
  const persistentCache = deps.persistentCache === undefined
    ? (cacheArea ? createPersistentTranslationCache({ area: cacheArea, now: nowFn, ttlMs: cacheTtlMs }) : null)
    : deps.persistentCache;

  const memoryCache = new Map<string, TranslationCacheEntry>();
  const pendingTargets = new Map<string, Set<HTMLElement>>();
  const pendingCacheLookups = new Map<string, Set<HTMLElement>>();
  let mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
  let observedArticles = new WeakSet<Element>();
  const queue = new SerialTranslationQueue(1, deps.maxPendingQueue ?? 50);

  let isEnabled = false;
  let intersectionObserver: IntersectionObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  let routeObserver: RouteObserver | null = null;
  let currentRouteKey = '/';
  let pendingScanScheduled = false;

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

  function warnCacheFailure(tweetId: string, operation: 'get' | 'set' | 'delete', err: unknown): void {
    const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
    warnFn('[x-auto-translate] cache operation failed', { tweetId, operation, errorName });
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
    const runGeneration = queue.currentGeneration;
    const existingSibling = textEl.nextElementSibling;
    scheduleFrame(() => {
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

  async function lookupTranslation(
    cache: TranslationCacheStore,
    tweetId: string,
    source: SourceFingerprint,
    targets: Set<HTMLElement>,
    generation: number,
  ): Promise<void> {
    let persisted: TranslationCacheEntry | null = null;
    try {
      persisted = await cache.get(tweetId, source);
    } catch (err) {
      warnCacheFailure(tweetId, 'get', err);
    }
    if (pendingCacheLookups.get(tweetId) !== targets) return;
    pendingCacheLookups.delete(tweetId);
    if (!isCurrentRun(generation)) return;

    for (const target of targets) {
      if (!target.isConnected || !target.parentElement) continue;
      const sibling = target.nextElementSibling;
      if (sibling?.getAttribute('data-xat-root') === tweetId && sibling.getAttribute('data-xat-state') !== 'loading') continue;

      const article = target.closest(ARTICLE_SELECTOR);
      if (!article) continue;
      const candidate = extractFeedCandidate(article);
      if (candidate?.tweetId !== tweetId || candidate.textEl !== target) continue;
      const currentSource = fingerprintSource(target, candidate.isTruncated);
      if (persisted && canUseCachedEntry(persisted, currentSource)) {
        const cached = setMemoryCache(persisted);
        mountCachedTranslation(target, cached);
      } else if (source.sourceHash !== currentSource.sourceHash || source.sourceTruncated !== currentSource.sourceTruncated) {
        handleArticleVisible(article);
      } else {
        enqueueTranslation(tweetId, target, currentSource);
      }
    }
  }

  function handleArticleVisible(article: Element): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage()) return;

    const candidate = extractFeedCandidate(article);
    if (!candidate) return;

    const { tweetId, textEl, isTruncated } = candidate;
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
      mountCachedTranslation(textEl, cached);
      return;
    }
    if (!persistentCache || targets) {
      enqueueTranslation(tweetId, textEl, source);
      return;
    }

    for (const [pendingId, lookupTargets] of pendingCacheLookups) {
      if (!pruneAndCheckConnected(pendingId, lookupTargets)) pendingCacheLookups.delete(pendingId);
    }
    const existingLookup = pendingCacheLookups.get(tweetId);
    if (existingLookup) {
      existingLookup.add(textEl);
      return;
    }
    if (pendingCacheLookups.size >= maxPendingCacheLookups) {
      const oldest = pendingCacheLookups.entries().next().value;
      if (oldest) {
        const [oldestId, oldestTargets] = oldest;
        oldestTargets.clear();
        pendingCacheLookups.delete(oldestId);
      }
    }
    const lookupTargets = new Set([textEl]);
    pendingCacheLookups.set(tweetId, lookupTargets);
    void lookupTranslation(persistentCache, tweetId, source, lookupTargets, queue.currentGeneration);
  }

  function scanArticles(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !intersectionObserver) {
      return;
    }
    const articles = doc.querySelectorAll(ARTICLE_SELECTOR);
    for (const article of articles) {
      if (!observedArticles.has(article)) {
        observedArticles.add(article);
        intersectionObserver.observe(article);
      }
    }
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
        for (const entry of entries) {
          if (entry.isIntersecting && observerGeneration === queue.currentGeneration) {
            handleArticleVisible(entry.target);
          }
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
    for (const targets of pendingCacheLookups.values()) targets.clear();
    pendingCacheLookups.clear();
    pendingScanScheduled = false;
    clearAllLoadingStates(doc);
  }

  function handleRouteChange(nextRouteKey: string, prevRouteKey: string): void {
    const wasSkipped = isSkippedPage(prevRouteKey);
    currentRouteKey = nextRouteKey;
    if (!isEnabled) {
      return;
    }

    cancelPendingTranslations();
    const willSkip = isSkippedPage(nextRouteKey);
    detachIntersectionObserver(wasSkipped && !willSkip);
    if (willSkip) {
      return;
    }

    attachIntersectionObserver();
  }

  function start(): void {
    if (isEnabled) {
      return;
    }
    isEnabled = true;
    routeObserver = createRouteObserver({
      getRouteKey,
      onRouteChange: handleRouteChange,
      win: deps.win ?? getDefaultRouteWindow(),
      doc,
      scheduleMicrotask: deps.scheduleMicrotask,
    });
    currentRouteKey = routeObserver.getCurrentRouteKey();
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
    routeObserver?.disconnect();
    routeObserver = null;
    detachIntersectionObserver(true);
    mutationObserver?.disconnect();
    mutationObserver = null;
    cancelPendingTranslations();
    mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
    restoreAllTranslations(doc);
  }

  async function bootstrap(): Promise<void> {
    let hasStorageUpdate = false;

    addStorageChangeListener((changes, areaName) => {
      if (areaName !== 'local') {
        return;
      }
      const enabledChange = changes[STORAGE_KEYS.ENABLED];
      if (!enabledChange || typeof enabledChange.newValue !== 'boolean') {
        return;
      }
      hasStorageUpdate = true;
      if (enabledChange.newValue) {
        start();
      } else {
        stop();
      }
    });

    const initialEnabled = await readEnabledFn();
    if (!hasStorageUpdate && initialEnabled) {
      start();
    }
  }

  return {
    bootstrap,
    start,
    stop,
    checkRouteChange: () => routeObserver?.checkNow() ?? false,
    handleArticleVisible,
    getState: () => ({
      isEnabled,
      cacheSize: memoryCache.size,
      pendingTargetCount: pendingTargets.size,
      currentRoute: currentRouteKey,
      generation: queue.currentGeneration,
    }),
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
