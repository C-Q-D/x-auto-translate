import type { Result, TranslatedPost } from '../shared/errors.ts';
import { STORAGE_KEYS, readEnabled } from '../shared/storage.ts';
import { extractFeedCandidate } from './extractor.ts';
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

  const memoryCache = new Map<string, TranslatedPost>();
  const pendingTargets = new Map<string, Set<HTMLElement>>();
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

  function setMemoryCache(tweetId: string, post: TranslatedPost): void {
    if (memoryCache.has(tweetId)) {
      memoryCache.delete(tweetId);
    }
    memoryCache.set(tweetId, post);
    while (memoryCache.size > maxMemoryCacheSize) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      memoryCache.delete(oldestKey);
    }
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

  function mountCachedTranslation(textEl: HTMLElement, cached: TranslatedPost): void {
    const runGeneration = queue.currentGeneration;
    const existingSibling = textEl.nextElementSibling;
    scheduleFrame(() => {
      if (isCurrentRun(runGeneration) && textEl.isConnected && textEl.parentElement && textEl.nextElementSibling === existingSibling) {
        mountTranslation(textEl, cached);
      }
    });
  }

  function retryTweet(tweetId: string, textEl: HTMLElement): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !textEl.isConnected || !textEl.parentElement) return;

    const sibling = textEl.nextElementSibling;
    if (sibling?.getAttribute('data-xat-root') !== tweetId || sibling.getAttribute('data-xat-state') !== 'failed') return;
    const cached = memoryCache.get(tweetId);
    if (cached) {
      mountCachedTranslation(textEl, cached);
    } else {
      enqueueTranslation(tweetId, textEl);
    }
  }

  function enqueueTranslation(tweetId: string, textEl: HTMLElement): void {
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
      if (result.ok) {
        setMemoryCache(tweetId, result.data);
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
            if (result.ok) {
              mountTranslation(targetEl, result.data);
            } else {
              mountErrorState(targetEl, tweetId, result.error, () => retryTweet(tweetId, targetEl));
            }
          }
        } finally {
          clearTargets();
        }
      });
    })();
  }

  function handleArticleVisible(article: Element): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage()) return;

    const candidate = extractFeedCandidate(article);
    if (!candidate) return;

    const { tweetId, textEl } = candidate;
    const sibling = textEl.nextElementSibling;
    if (sibling?.getAttribute('data-xat-root') === tweetId) {
      if (sibling.getAttribute('data-xat-state') !== 'loading') return;
      const targets = pendingTargets.get(tweetId);
      if (targets?.has(textEl)) return;
      // A cloned article can carry the loading marker without being a request target.
      if (targets) {
        enqueueTranslation(tweetId, textEl);
        return;
      }
      clearLoadingState(textEl);
    }

    const cached = memoryCache.get(tweetId);
    if (cached) {
      mountCachedTranslation(textEl, cached);
    } else {
      enqueueTranslation(tweetId, textEl);
    }
  }

  function scanArticles(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !intersectionObserver) {
      return;
    }
    const articles = doc.querySelectorAll('article[data-testid="tweet"]');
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
