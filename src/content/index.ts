import {
  ARTICLE_CACHE_ID_PREFIX,
  CACHE_KEY_PREFIX,
  CACHE_SCHEMA_VERSION,
  CACHE_TTL_MS,
  buildSourceFingerprint,
  createPersistentTranslationCache,
  isCacheKey,
  isEntryExpired,
  isSourceCompatible,
  isTruncatedPrefixOfFull,
  isValidCacheEntry,
  preservesFullTranslation,
} from '../shared/cache.ts';
import type { SourceFingerprint, TranslationCacheEntry, TranslationCacheStore } from '../shared/cache.ts';
import { errResult, formatOpenAIErrorMessage, okResult } from '../shared/errors.ts';
import type { FreeTierTranslation, OpenAIError, Result, StructuredError, TranslatedPost } from '../shared/errors.ts';
import type { ContentCommandMessage, ContentCommandResponse, ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import type { OfflinePackController, OfflinePackSnapshot } from '../shared/offline-languages.ts';
import { DEFAULT_BATCH_SIZE, STORAGE_KEYS, getDefaultCacheStorageArea, parseBatchSize, readBatchSize, readEnabled } from '../shared/storage.ts';
import { ARTICLE_READ_VIEW_SELECTOR, ARTICLE_UI_SELECTOR, createArticleController } from './article-controller.ts';
import { BatchScheduler } from './batch-scheduler.ts';
import type { StandbyItem, StandbyTarget } from './batch-scheduler.ts';
import {
  extractFeedCandidate,
  extractTweetId,
  findInPlaceExpandButton,
  findOuterTweetText,
  isTruncatedFoldedArticle,
} from './extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText } from './format-guard.ts';
import { createFreeTierTranslator } from './free-tier-translator.ts';
import type { FreeTierTranslator } from './free-tier-translator.ts';
import { decodeOpenAITranslation, encodePostForOpenAI } from './openai-codec.ts';
import type { EncodedOpenAIPost } from './openai-codec.ts';
import { SerialTranslationQueue } from './queue.ts';
import {
  clearAllLlmLoadingStates,
  clearAllLoadingStates,
  clearLlmInlineStatus,
  clearLoadingState,
  formatOpenAIInlineError,
  mountErrorState,
  mountLoadingState,
  mountTranslation,
  restoreAllTranslations,
  setLlmInlineStatus,
} from './renderer.ts';
import { createRouteObserver, getDefaultRouteWindow, isSkippedPathname } from './route-observer.ts';
import type { RouteObserver, RouteWindowLike } from './route-observer.ts';
import { createSettingsModal as createDefaultSettingsModal } from './settings-modal.ts';

export const MAX_MEMORY_CACHE_SIZE = 500;
export const DEFAULT_EXPAND_TIMEOUT_MS = 2_500;

const ARTICLE_SELECTOR = 'article[data-testid="tweet"]';

function affectsArticleReadView(record: MutationRecord): boolean {
  const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
  if (target?.closest(ARTICLE_UI_SELECTOR)) return false;
  const inReadView = Boolean(target?.closest(ARTICLE_READ_VIEW_SELECTOR));
  if (record.type === 'characterData') return inReadView;
  if (!inReadView && record.type === 'childList') {
    const hostTweet = target?.closest(ARTICLE_SELECTOR);
    if (hostTweet?.querySelector(ARTICLE_READ_VIEW_SELECTOR)) return true;
  }

  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) {
      if (node.nodeType === 1) {
        const element = node as Element;
        if (element.matches(ARTICLE_UI_SELECTOR)) continue;
        if (inReadView || element.matches(ARTICLE_READ_VIEW_SELECTOR) ||
            element.querySelector(ARTICLE_READ_VIEW_SELECTOR)) return true;
      } else if (inReadView) {
        return true;
      }
    }
  }
  return false;
}

type ContentWindowLike = RouteWindowLike & { readonly scrollY?: number };

interface CacheLookup {
  tweetId: string;
  source: SourceFingerprint;
  targets: Set<HTMLElement>;
  fromScan: boolean;
}

interface PendingLlmRequest {
  requestId: string;
  tweetId: string;
  source: SourceFingerprint;
  encoded: EncodedOpenAIPost;
  originState: 'translated' | 'failed';
  originEntry?: TranslationCacheEntry;
  originError?: { error: StructuredError; sourceHash: string };
  targets: Set<HTMLElement>;
  generation: number;
  cancelled: boolean;
}

export interface StorageChangeListener {
  (changes: Record<string, { newValue?: unknown }>, areaName: string): void;
}

export interface SettingsModalController {
  toggle(): boolean;
  open(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

type RuntimeMessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: ContentCommandResponse) => void,
) => boolean | void;

const TOGGLE_SETTINGS_PANEL: ContentCommandMessage['type'] = 'TOGGLE_SETTINGS_PANEL';

export interface ContentControllerDeps {
  doc?: Document;
  getPathname?: () => string;
  getRouteKey?: () => string;
  win?: ContentWindowLike;
  scheduleMicrotask?: (callback: () => void) => void;
  translate?: (tweetId: string, signal: AbortSignal) => Promise<Result<TranslatedPost>>;
  freeTierTranslator?: FreeTierTranslator;
  createSettingsModal?: (offlinePacks: OfflinePackController) => SettingsModalController;
  addRuntimeMessageListener?: (listener: RuntimeMessageListener) => void;
  sendMessage?: (message: ExtensionMessage) => Promise<ExtensionResponse>;
  createRequestId?: () => string;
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
  expandTimeoutMs?: number;
}

export interface ContentController {
  bootstrap: () => Promise<void>;
  start: () => void;
  stop: () => void;
  checkRouteChange: () => boolean;
  handleArticleVisible: (article: Element) => void;
  toggleSettingsPanel: () => boolean;
  getOfflinePackController: () => OfflinePackController;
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

function wrapLegacyTranslator(translate: NonNullable<ContentControllerDeps['translate']>): FreeTierTranslator {
  const unsupported = (sourceLanguage: string): OfflinePackSnapshot =>
    ({ sourceLanguage, state: 'unsupported', progress: null });
  return {
    async translate({ tweetId }, signal) {
      const result = await translate(tweetId, signal);
      return result.ok ? okResult({ provider: 'x-native', translated: result.data }) : result;
    },
    offlinePacks: {
      getAvailability: async (lang) => unsupported(lang),
      startDownload: unsupported,
      getSnapshot: () => null,
      subscribe: () => () => {},
    },
    prewarmOffline: () => {},
    resolveOfflineSourceLanguageSync: () => null,
    stop: () => {},
  };
}

export function createContentController(deps: ContentControllerDeps = {}): ContentController {
  const doc = deps.doc ?? document;
  const getRouteKey =
    deps.getRouteKey ??
    deps.getPathname ??
    (() => `${window.location.pathname}${window.location.search}`);
  const freeTierTranslator = deps.freeTierTranslator ??
    (deps.translate ? wrapLegacyTranslator(deps.translate) : createFreeTierTranslator());
  const addRuntimeMessageListener = deps.addRuntimeMessageListener ?? ((listener: RuntimeMessageListener) => {
    if (typeof chrome !== 'undefined' && Boolean(chrome.runtime?.onMessage)) {
      chrome.runtime.onMessage.addListener(listener);
    }
  });
  const sendMessage = deps.sendMessage ?? (async (message: ExtensionMessage): Promise<ExtensionResponse> => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) throw new Error('Runtime unavailable');
    return chrome.runtime.sendMessage(message);
  });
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
  let llmRequestSeq = 0;
  const createRequestId = deps.createRequestId ?? (() => `llm-${nowFn()}-${++llmRequestSeq}`);
  const cacheTtlMs = deps.cacheTtlMs ?? CACHE_TTL_MS;
  const expandTimeoutMs =
    deps.expandTimeoutMs !== undefined && Number.isFinite(deps.expandTimeoutMs)
      ? Math.max(0, deps.expandTimeoutMs)
      : DEFAULT_EXPAND_TIMEOUT_MS;
  const cacheArea = deps.persistentCache === undefined ? getDefaultCacheStorageArea() : null;
  const persistentCache = deps.persistentCache === undefined
    ? (cacheArea ? createPersistentTranslationCache({ area: cacheArea, now: nowFn, ttlMs: cacheTtlMs }) : null)
    : deps.persistentCache;

  interface PendingExpand {
    mode: 'admit' | 'cache-hit';
    article: Element;
    textEl: HTMLElement;
    extraTargets?: Set<HTMLElement>;
    cancel: () => void;
  }
  type ExpandOutcome = 'expanded' | 'timeout' | 'recycled';

  const pendingExpands = new Map<string, PendingExpand>();
  const failedExpandTweetIds = new Set<string>();
  let attemptedExpandArticles = new WeakMap<Element, string>();
  const memoryCache = new Map<string, TranslationCacheEntry>();
  const pendingTargets = new Map<string, Set<HTMLElement>>();
  const pendingLlmTargets = new Map<string, PendingLlmRequest>();
  const pendingCacheLookups = new Map<string, CacheLookup>();
  // Reserve posts queued behind an earlier scan so observer callbacks cannot overtake it.
  const queuedScanLookups = new Map<string, CacheLookup>();
  let mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
  const rootOwnerTextEl = new WeakMap<Element, HTMLElement>();
  let mountedArticleRoots = new WeakMap<Element, { textEl: HTMLElement; root: Element; routeKey: string }>();
  const mountedFailedMeta = new WeakMap<Element, { error: StructuredError; sourceHash: string }>();
  const llmStatusOwner = new WeakMap<Element, PendingLlmRequest>();
  const preservedLlmHintSourceHash = new WeakMap<Element, string>();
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
  let standbyRefreshPending = false;
  let settingsModal: SettingsModalController | undefined;
  let hasRuntimeMessageListener = false;
  let pageHideBound = false;
  let articleDirty = true;
  const articleController = createArticleController({
    doc, freeTierTranslator, sendMessage, createRequestId, persistentCache, warn: warnFn,
    isActive: () => { routeObserver?.checkNow(); return isEnabled && !isSkippedPage(); },
    onPendingLlmChange: syncPageHideListener,
  });

  function readScrollY(): number | undefined {
    const scrollY = deps.win ? deps.win.scrollY : typeof window === 'undefined' ? undefined : window.scrollY;
    return typeof scrollY === 'number' && Number.isFinite(scrollY) ? scrollY : undefined;
  }

  function syncQueueCapacity(): void {
    if (deps.maxPendingQueue !== undefined) return;
    const batchLimit = scheduler.currentBatchLimit;
    const pendingAndNextBatch = Math.min(
      Number.MAX_SAFE_INTEGER,
      queue.pendingCount + countPendingAdmitExpands() + batchLimit,
    );
    const nextCap = Math.max(50, configuredBatchSize, batchLimit, pendingAndNextBatch);
    setQueueCapacity(nextCap);
  }

  function setQueueCapacity(nextCap: number): void {
    queue.setMaxPending(nextCap);
    maxPendingCacheLookups = Math.max(100, Math.min(Number.MAX_SAFE_INTEGER, queue.currentMaxPending * 2));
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
    if (!isEntryExpired(entry, nowFn(), cacheTtlMs)) {
      if (isSourceCompatible(entry, source)) return entry;
      if (entry.tier === 'llm' && isTruncatedPrefixOfFull(entry, source)) return null;
    }

    memoryCache.delete(tweetId);
    return null;
  }

  function setMemoryCache(entry: TranslationCacheEntry): TranslationCacheEntry {
    const { tweetId } = entry;
    const existing = memoryCache.get(tweetId);
    if (existing && canUseCachedEntry(existing, entry) &&
        ((existing.tier === 'llm' && entry.tier === 'free') || preservesFullTranslation(existing, entry))) {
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
    const root = textEl.nextElementSibling;
    if (root?.getAttribute('data-xat-root') === tweetId && !llmStatusOwner.has(root)) clearLoadingState(textEl);
  }

  function hasAttemptedExpand(article: Element, tweetId: string): boolean {
    return attemptedExpandArticles.get(article) === tweetId;
  }

  function hasPendingAdmitExpand(tweetId: string, textEl: HTMLElement): boolean {
    const pending = pendingExpands.get(tweetId);
    return pending?.mode === 'admit' && pending.textEl === textEl;
  }

  function hasLivePendingAdmitExpand(tweetId: string): boolean {
    const pending = pendingExpands.get(tweetId);
    return pending?.mode === 'admit' && pending.article.isConnected;
  }

  function countPendingAdmitExpands(): number {
    let count = 0;
    for (const pending of pendingExpands.values()) {
      if (pending.mode === 'admit') count++;
    }
    return count;
  }

  function cancelPendingExpand(tweetId: string, expectedMode?: PendingExpand['mode']): void {
    const pending = pendingExpands.get(tweetId);
    if (pending && (expectedMode === undefined || pending.mode === expectedMode)) pending.cancel();
  }

  function restoreHiddenTextEl(textEl: HTMLElement): void {
    mountedCacheMeta.delete(textEl);
    textEl.style.display = textEl.getAttribute('data-xat-prev-display') ?? '';
    textEl.removeAttribute('data-xat-hidden');
    textEl.removeAttribute('data-xat-prev-display');
  }

  function removeStaleTranslationRoot(article: Element, textEl: HTMLElement): Element | undefined {
    const root = textEl.nextElementSibling;
    if (!root) return;
    const owner = rootOwnerTextEl.get(root);
    if (!owner || owner === textEl) return;
    const pending = pendingExpands.get(root.getAttribute('data-xat-root') ?? '');
    if (pending?.mode === 'cache-hit' && pending.textEl === owner && pending.article === article) return;
    root.remove();
    if (owner.hasAttribute('data-xat-hidden')) restoreHiddenTextEl(owner);
    if (mountedArticleRoots.get(article)?.root === root) mountedArticleRoots.delete(article);
    return root;
  }

  function isShowingOriginal(root?: Element): boolean {
    return root?.getAttribute('data-xat-state') === 'translated' &&
      root.querySelector<HTMLElement>('[data-xat-body]')?.style.display === 'none';
  }

  function clearArticleRoots(article: Element, tweetId: string, textEl: HTMLElement, onlyLoading: boolean): void {
    for (const root of article.querySelectorAll('[data-xat-root]')) {
      if (root.getAttribute('data-xat-root') === tweetId &&
          (!onlyLoading || (root.getAttribute('data-xat-state') === 'loading' && !llmStatusOwner.has(root)))) root.remove();
    }
    if (onlyLoading) {
      clearTargetLoading(tweetId, textEl);
    } else {
      const sibling = textEl.nextElementSibling;
      if (sibling?.getAttribute('data-xat-root') === tweetId) sibling.remove();
    }
  }

  function isArticleExpanded(article: Element, tweetId: string): 'expanded' | 'pending' | 'recycled' {
    if (extractTweetId(article) !== tweetId) return 'recycled';
    if (isTruncatedFoldedArticle(article)) return 'pending';
    const outer = findOuterTweetText(article);
    return outer && (outer.textContent ?? '').trim().length > 0 ? 'expanded' : 'pending';
  }

  function startArticleExpand({
    tweetId, mode, article, textEl, button, runGeneration, extraTargets, onDone,
  }: {
    tweetId: string;
    mode: PendingExpand['mode'];
    article: Element;
    textEl: HTMLElement;
    button: HTMLButtonElement;
    runGeneration: number;
    extraTargets?: Set<HTMLElement>;
    onDone: (outcome: ExpandOutcome, extraTargets?: Set<HTMLElement>) => void;
  }): void {
    if (extractTweetId(article) !== tweetId) {
      if (mode === 'admit') clearArticleRoots(article, tweetId, textEl, true);
      return;
    }
    let settled = false;
    let observer: MutationObserver | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const entry: PendingExpand = {
      mode, article, textEl, extraTargets,
      cancel() {
        if (settled) return;
        settled = true;
        cleanup();
        if (mode === 'admit') clearArticleRoots(article, tweetId, textEl, true);
      },
    };

    function cleanup(): void {
      observer?.disconnect();
      if (timerId !== null) clearTimeout(timerId);
      if (pendingExpands.get(tweetId) === entry) pendingExpands.delete(tweetId);
    }

    function finish(outcome: ExpandOutcome): void {
      if (settled) return;
      settled = true;
      cleanup();
      onDone(outcome, entry.extraTargets);
    }

    attemptedExpandArticles.set(article, tweetId);
    let clickFailed = false;
    try {
      button.click();
    } catch {
      clickFailed = true;
    }
    if (!isCurrentRun(runGeneration)) {
      if (mode === 'admit') clearArticleRoots(article, tweetId, textEl, true);
      return;
    }
    if (clickFailed) {
      finish('timeout');
      return;
    }
    const syncState = isArticleExpanded(article, tweetId);
    if (syncState !== 'pending') {
      finish(syncState);
      return;
    }
    if (expandTimeoutMs <= 0) {
      finish('timeout');
      return;
    }

    pendingExpands.set(tweetId, entry);
    if (mode === 'admit') syncQueueCapacity();
    observer = createMutationObserver(() => {
      if (settled) return;
      if (!isCurrentRun(runGeneration)) {
        entry.cancel();
        return;
      }
      if (!article.isConnected) {
        if (mode === 'admit') finish('recycled');
        else entry.cancel();
        return;
      }
      const state = isArticleExpanded(article, tweetId);
      if (state !== 'pending') finish(state);
    });
    observer.observe(article, { childList: true, subtree: true, characterData: true });
    timerId = setTimeout(() => finish('timeout'), expandTimeoutMs);
    if (typeof timerId === 'object' && typeof timerId.unref === 'function') timerId.unref();
  }

  function matchesTweetSource(tweetId: string, targetEl: HTMLElement, expectedSource: SourceFingerprint): boolean {
    if (!targetEl.isConnected) return false;
    const article = targetEl.closest(ARTICLE_SELECTOR);
    const candidate = article && extractFeedCandidate(article);
    if (candidate?.tweetId !== tweetId || candidate.textEl !== targetEl ||
        candidate.isTruncated !== expectedSource.sourceTruncated) return false;
    return fingerprintSource(targetEl, candidate.isTruncated).sourceHash === expectedSource.sourceHash;
  }

  function mountCacheEntry(textEl: HTMLElement, entry: TranslationCacheEntry): HTMLElement {
    const root = mountTranslation(textEl, entry.translated, {
      tier: entry.tier,
      onLlmRetranslate: () => retranslateWithLlm(entry.tweetId, textEl),
    });
    rememberMountedRoot(textEl, root);
    mountedCacheMeta.set(textEl, entry);
    const pending = pendingLlmTargets.get(entry.tweetId);
    if (pending?.targets.has(textEl)) showLlmLoading(textEl, pending);
    return root;
  }

  function mountFailedEntry(textEl: HTMLElement, tweetId: string, error: StructuredError, sourceHash: string): void {
    const root = mountErrorState(textEl, tweetId, error, () => retryTweet(tweetId, textEl, error, sourceHash), {
      onLlmRetranslate: () => retranslateWithLlm(tweetId, textEl, { error, sourceHash }),
    });
    mountedFailedMeta.set(root, { error, sourceHash });
    rememberMountedRoot(textEl, root);
  }

  function rebindFailedEntry(root: Element, tweetId: string, textEl: HTMLElement, source: SourceFingerprint): void {
    if (root.getAttribute('data-xat-root') !== tweetId) return;
    const failed = mountedFailedMeta.get(root);
    if (failed?.sourceHash === source.sourceHash) mountFailedEntry(textEl, tweetId, failed.error, failed.sourceHash);
  }

  function rememberMountedRoot(textEl: HTMLElement, root: Element): void {
    rootOwnerTextEl.set(root, textEl);
    const article = textEl.closest(ARTICLE_SELECTOR);
    if (article) mountedArticleRoots.set(article, { textEl, root, routeKey: currentRouteKey });
  }

  function mountCachedTranslation(textEl: HTMLElement, cached: TranslationCacheEntry, showOriginal = false): void {
    const scheduled = pendingMountFrames;
    if (scheduled.has(textEl)) return;
    scheduled.add(textEl);
    const runGeneration = queue.currentGeneration;
    const existingSibling = textEl.nextElementSibling;
    const article = textEl.closest(ARTICLE_SELECTOR);
    scheduleFrame(() => {
      scheduled.delete(textEl);
      if (!isCurrentRun(runGeneration)) return;
      const target = getLiveLookupTarget(cached.tweetId, textEl);
      if (!target) {
        const currentArticle = textEl.closest(ARTICLE_SELECTOR) ?? article;
        const currentTweetId = currentArticle?.isConnected && extractTweetId(currentArticle);
        if (currentArticle && currentTweetId && currentTweetId !== cached.tweetId) handleArticleVisible(currentArticle);
        return;
      }
      if (!canUseCachedEntry(cached, target.source)) {
        handleArticleVisible(target.article);
        return;
      }
      if (textEl.nextElementSibling !== existingSibling) return;
      const root = mountCacheEntry(textEl, cached);
      if (showOriginal) root.querySelector<HTMLButtonElement>('[data-xat-toggle]')?.click();
      maybeExpandCacheHit(textEl, cached, runGeneration);
    });
  }

  function maybeExpandCacheHit(textEl: HTMLElement, cached: TranslationCacheEntry, runGeneration: number): void {
    const { tweetId } = cached;
    const article = textEl.closest(ARTICLE_SELECTOR);
    if (!article?.isConnected || pendingLlmTargets.has(tweetId) || pendingTargets.has(tweetId) ||
        failedExpandTweetIds.has(tweetId) || hasAttemptedExpand(article, tweetId)) return;

    const pending = pendingExpands.get(tweetId);
    if (pending?.mode === 'admit' || pending?.article.isConnected) return;
    cancelPendingExpand(tweetId, 'cache-hit');
    const button = findInPlaceExpandButton(article);
    if (!button) return;

    startArticleExpand({ tweetId, mode: 'cache-hit', article, textEl, button, runGeneration, onDone: finishCacheHitExpand });

    function finishCacheHitExpand(outcome: ExpandOutcome): void {
      if (outcome === 'timeout') {
        failedExpandTweetIds.add(tweetId);
        return;
      }
      if (!isCurrentRun(runGeneration) || !article?.isConnected ||
          pendingLlmTargets.has(tweetId) || pendingTargets.has(tweetId)) return;

      const nextCandidate = outcome === 'recycled' ? null : extractFeedCandidate(article);
      if (outcome === 'recycled' || nextCandidate?.tweetId !== tweetId) {
        clearArticleRoots(article, tweetId, textEl, false);
        restoreHiddenTextEl(textEl);
        if (outcome === 'recycled' || nextCandidate) handleArticleVisible(article);
        return;
      }

      const nextSource = fingerprintSource(nextCandidate.textEl, nextCandidate.isTruncated);
      const latestCached = readMemoryCache(tweetId, nextSource) ??
        (canUseCachedEntry(cached, nextSource) ? cached : null);
      const wasShowingOriginal = textEl.style.display !== 'none';
      const oldRoot = mountedArticleRoots.get(article)?.root;
      const active = doc.activeElement;
      const focusSelector = active && oldRoot?.contains(active)
        ? ['[data-xat-toggle]', '[data-xat-llm-retranslate]'].find((selector) => active.matches(selector))
        : undefined;
      if (nextCandidate.textEl !== textEl) {
        clearArticleRoots(article, tweetId, textEl, false);
        restoreHiddenTextEl(textEl);
      }
      if (!latestCached) {
        handleArticleVisible(article);
        return;
      }
      const root = mountCacheEntry(nextCandidate.textEl, latestCached);
      if (wasShowingOriginal) root.querySelector<HTMLButtonElement>('[data-xat-toggle="true"]')?.click();
      if (focusSelector) root.querySelector<HTMLButtonElement>(focusSelector)?.focus?.();
    }
  }

  function retryTweet(tweetId: string, textEl: HTMLElement, failedError: StructuredError, failedSourceHash: string): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !textEl.isConnected || !textEl.parentElement) return;

    const sibling = textEl.nextElementSibling;
    if (sibling?.getAttribute('data-xat-root') !== tweetId || sibling.getAttribute('data-xat-state') !== 'failed') return;
    const article = textEl.closest(ARTICLE_SELECTOR);
    const candidate = article && extractFeedCandidate(article);
    if (candidate?.tweetId !== tweetId || candidate.textEl !== textEl) return;
    if (pendingLlmTargets.has(tweetId) || hasLivePendingAdmitExpand(tweetId)) return;
    cancelPendingExpand(tweetId, 'cache-hit');
    clearLlmInlineStatus(textEl, tweetId);
    const source = fingerprintSource(textEl, candidate.isTruncated);
    const cached = readMemoryCache(tweetId, source);
    if (cached) {
      mountCachedTranslation(textEl, cached);
    } else {
      if (failedError.code === 'CHROME_OFFLINE_NEEDS_DOWNLOAD' || failedError.code === 'CHROME_OFFLINE_DOWNLOADING' ||
          (failedError.code === 'CHROME_OFFLINE_ERROR' && failedError.offlineStage === 'download')) {
        const resolveCurrentLanguage = () => freeTierTranslator.resolveOfflineSourceLanguageSync(textEl, candidate.lang);
        const sourceLanguage = failedSourceHash === source.sourceHash
          ? failedError.sourceLanguage ?? resolveCurrentLanguage()
          : resolveCurrentLanguage() ?? failedError.sourceLanguage;
        if (sourceLanguage) freeTierTranslator.prewarmOffline(sourceLanguage);
      }
      if (deps.maxPendingQueue === undefined) {
        const pendingWithRetry = Math.min(Number.MAX_SAFE_INTEGER, queue.pendingCount + 1);
        setQueueCapacity(Math.max(queue.currentMaxPending, pendingWithRetry));
      }
      enqueueTranslation(tweetId, textEl, source);
    }
  }

  function syncPageHideListener(): void {
    const shouldBind = pendingLlmTargets.size > 0 || articleController.hasPendingLlm();
    if (shouldBind === pageHideBound) return;
    pageHideBound = shouldBind;
    if (shouldBind) routeWin?.addEventListener('pagehide', onPageHide);
    else routeWin?.removeEventListener('pagehide', onPageHide);
  }

  function removePendingLlm(tweetId: string): void {
    if (pendingLlmTargets.delete(tweetId)) syncPageHideListener();
  }

  function cancelPendingLlmRequests(): void {
    if (pendingLlmTargets.size > 0) {
      for (const pending of pendingLlmTargets.values()) {
        pending.cancelled = true;
        for (const textEl of pending.targets) {
          const root = textEl.nextElementSibling;
          if (root && llmStatusOwner.get(root) === pending) root.remove();
        }
        try {
          void sendMessage({ type: 'CANCEL_OPENAI_REQUEST', requestId: pending.requestId }).catch(() => {});
        } catch {
          // The extension runtime can disconnect during teardown.
        }
      }
      pendingLlmTargets.clear();
      syncPageHideListener();
    }
    clearAllLlmLoadingStates(doc);
  }

  function onPageHide(): void {
    cancelPendingLlmRequests();
    articleController.cancelPending('pagehide');
  }

  function showLlmLoading(textEl: HTMLElement, pending: PendingLlmRequest): void {
    const row = setLlmInlineStatus(textEl, pending.tweetId, { kind: 'loading' });
    if (row) llmStatusOwner.set(row, pending);
  }

  function showLlmResult(
    textEl: HTMLElement,
    pending: PendingLlmRequest,
    status: Exclude<Parameters<typeof setLlmInlineStatus>[2], { kind: 'loading' }>,
    expandedSourceHash?: string,
  ): void {
    const root = textEl.nextElementSibling;
    if (root && llmStatusOwner.get(root) === pending) {
      llmStatusOwner.delete(root);
      mountFailedEntry(textEl, pending.tweetId,
        pending.originError?.error ?? { code: 'X_NATIVE_UNAVAILABLE', message: '暂未翻译' }, pending.source.sourceHash);
    }
    const preserveHash = expandedSourceHash ??
      (mountedCacheMeta.get(textEl)?.sourceTruncated && !pending.source.sourceTruncated ? pending.source.sourceHash : undefined);
    const row = setLlmInlineStatus(textEl, pending.tweetId, status);
    if (row && preserveHash !== undefined) preservedLlmHintSourceHash.set(row, preserveHash);
  }

  function retranslateWithLlm(tweetId: string, textEl: HTMLElement, originError?: PendingLlmRequest['originError']): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !textEl.isConnected || !textEl.parentElement) return;
    if (pendingLlmTargets.has(tweetId) || pendingTargets.has(tweetId) || hasLivePendingAdmitExpand(tweetId)) return;

    const sibling = textEl.nextElementSibling;
    if (sibling?.getAttribute('data-xat-root') !== tweetId) return;
    const state = sibling.getAttribute('data-xat-state');
    if (state !== 'translated' && state !== 'failed') return;
    const article = textEl.closest(ARTICLE_SELECTOR);
    const candidate = article && extractFeedCandidate(article);
    if (candidate?.tweetId !== tweetId || candidate.textEl !== textEl) return;

    const source = fingerprintSource(textEl, candidate.isTruncated);
    const encoded = encodePostForOpenAI(tweetId, textEl);
    const originEntry = state === 'translated' ? mountedCacheMeta.get(textEl) : undefined;
    if (!encoded.encodedText.trim()) return;
    cancelPendingExpand(tweetId, 'cache-hit');
    const pending: PendingLlmRequest = {
      requestId: createRequestId(), tweetId, source, encoded,
      originState: state, originEntry, originError,
      targets: new Set([textEl]), generation: queue.currentGeneration, cancelled: false,
    };
    pendingLlmTargets.set(tweetId, pending);
    syncPageHideListener();
    showLlmLoading(textEl, pending);
    void finishLlmRequest(pending);
  }

  async function finishLlmRequest(pending: PendingLlmRequest): Promise<void> {
    const { requestId, tweetId, source, encoded, generation } = pending;
    let response: ExtensionResponse | undefined;
    try {
      response = await sendMessage({ type: 'TRANSLATE_WITH_OPENAI', requestId, tweetId, encodedText: encoded.encodedText });
    } catch {
      // A disconnected runtime is handled by the same inline error as a missing response.
    }
    if (pending.cancelled || !isCurrentRun(generation)) return;

    let error: OpenAIError | undefined;
    if (response?.ok === true && 'openaiTranslation' in response &&
        response.openaiTranslation?.tweetId === tweetId && typeof response.openaiTranslation.content === 'string') {
      const translated = decodeOpenAITranslation(encoded, response.openaiTranslation.content);
      if (translated) {
        const entry = { tweetId, ...source, tier: 'llm', provider: 'openai', translated } as const;
        const nowMs = nowFn();
        const record: TranslationCacheEntry = {
          ...entry, schemaVersion: CACHE_SCHEMA_VERSION, createdAt: nowMs, updatedAt: nowMs,
        };
        setMemoryCache(record);
        void persistentCache?.set(entry).catch((err) => warnCacheFailure(tweetId, 'set', err));
        updateLlmTargets(pending, (targetEl) => mountCacheEntry(targetEl, record));
        return;
      }
      const code = 'OPENAI_INVALID_RESPONSE';
      error = { code, message: formatOpenAIErrorMessage(code) };
    } else if (response?.ok === false && response.openaiError) {
      const candidate = response.openaiError;
      if (typeof candidate.message === 'string' && typeof formatOpenAIErrorMessage(candidate.code) === 'string' &&
          (candidate.httpStatus === undefined || Number.isFinite(candidate.httpStatus))) error = candidate;
    }

    if (error?.code === 'OPENAI_CANCELLED') {
      updateLlmTargets(pending, (targetEl) => clearLlmInlineStatus(targetEl, tweetId), 'clear');
      return;
    }
    const status = error ? formatOpenAIInlineError(error)
      : { kind: 'error' as const, message: '扩展后台连接中断，请点击重试' };
    if (error && status.kind === 'error') {
      const { code, httpStatus } = error;
      warnFn('[x-auto-translate] llm translation failed', { tweetId, code, ...(httpStatus !== undefined ? { httpStatus } : {}) });
    }
    updateLlmTargets(pending, (targetEl, expandedSourceHash) => {
      showLlmResult(targetEl, pending, status.kind === 'hint' ? { kind: 'hint', message: status.message } : {
        ...status,
        kind: 'error',
        onRetry: () => retranslateWithLlm(tweetId, targetEl, pending.originError),
      }, expandedSourceHash);
    }, status.kind === 'hint' ? 'keep-result' : 'retry');
  }

  function updateLlmTargets(
    pending: PendingLlmRequest,
    update: (textEl: HTMLElement, expandedSourceHash?: string) => void,
    onExpanded: 'retry' | 'keep-result' | 'clear' = 'retry',
  ): void {
    const { tweetId, source, generation, targets } = pending;
    scheduleFrame(() => {
      if (pending.cancelled || !isCurrentRun(generation)) return;
      if (pendingLlmTargets.get(tweetId) === pending) removePendingLlm(tweetId);
      for (const textEl of targets) {
        const root = textEl.nextElementSibling;
        const placeholderOwner = root && llmStatusOwner.get(root);
        const placeholder = placeholderOwner === pending;
        const loading = root?.querySelector('[data-xat-llm-status="loading"]');
        const owner = placeholderOwner ?? (loading && llmStatusOwner.get(loading));
        if (placeholder && onExpanded === 'clear') {
          root?.remove();
          continue;
        }
        if (matchesTweetSource(tweetId, textEl, source)) {
          if (!owner || owner === pending) update(textEl);
          continue;
        }
        if (owner !== pending) continue;
        const live = onExpanded !== 'clear' && source.sourceTruncated ? getLiveLookupTarget(tweetId, textEl) : undefined;
        if (live && !live.source.sourceTruncated) {
          if (onExpanded === 'keep-result') update(textEl, live.source.sourceHash);
          else {
            showLlmResult(textEl, pending, {
              kind: 'error',
              message: '正文已展开，请重试全文',
              onRetry: () => retranslateWithLlm(tweetId, textEl, pending.originError),
            }, live.source.sourceHash);
          }
        } else if (placeholder) {
          root?.remove();
        } else {
          clearLlmInlineStatus(textEl, tweetId);
        }
      }
    });
  }

  function enqueueTranslation(
    tweetId: string,
    textEl: HTMLElement,
    source: SourceFingerprint,
    { extraTargets, refreshArticle }: { extraTargets?: Set<HTMLElement>; refreshArticle?: Element } = {},
  ): void {
    cancelPendingExpand(tweetId, 'cache-hit');
    if (!textEl.isConnected || !textEl.parentElement) return;
    const existingTargets = pendingTargets.get(tweetId);
    const targets = existingTargets ?? new Set<HTMLElement>();
    if (existingTargets) pruneAndCheckConnected(tweetId, targets);
    targets.add(textEl);
    mountLoadingState(textEl, tweetId);
    for (const extraTextEl of extraTargets ?? []) {
      if (targets.has(extraTextEl) || !getLiveLookupTarget(tweetId, extraTextEl) ||
          pendingMountFrames.has(extraTextEl) || hasSettledRoot(tweetId, extraTextEl)) continue;
      targets.add(extraTextEl);
      mountLoadingState(extraTextEl, tweetId);
    }
    if (existingTargets) return;

    const runGeneration = queue.currentGeneration;
    pendingTargets.set(tweetId, targets);
    const clearTargets = (): void => {
      if (pendingTargets.get(tweetId) === targets) {
        for (const targetEl of targets) clearTargetLoading(tweetId, targetEl);
        pendingTargets.delete(tweetId);
      }
      targets.clear();
    };

    void (async () => {
      let activeTextEl = textEl;
      let activeArticle: Element | null = null;
      let sourceInvalid = false;
      function findCurrentTarget(): HTMLElement | undefined {
        if (matchesTweetSource(tweetId, activeTextEl, source)) return activeTextEl;
        return [...targets].find((targetEl) => matchesTweetSource(tweetId, targetEl, source));
      }
      function isSourceCurrent(): boolean {
        const current = findCurrentTarget();
        if (current) {
          activeTextEl = current;
          activeArticle = current.closest(ARTICLE_SELECTOR);
          return true;
        }
        sourceInvalid = true;
        return false;
      }
      const result = await queue.enqueue<FreeTierTranslation>(
        (signal) => {
          if (!isSourceCurrent()) {
            return Promise.resolve(errResult('CANCELLED', 'Translation source changed'));
          }
          return freeTierTranslator.translate({
            tweetId,
            get textEl() { return activeTextEl; },
            get lang() { return activeTextEl.getAttribute('lang'); },
            isSourceCurrent,
          }, signal);
        },
        {
          shouldRun: () => isEnabled && getRouteKey() === currentRouteKey &&
            (pruneAndCheckConnected(tweetId, targets) || refreshArticle?.isConnected === true),
          onCancel: clearTargets,
        },
      );
      if (!isCurrentRun(runGeneration) || (!result.ok && result.error.code === 'CANCELLED' && !sourceInvalid)) {
        clearTargets();
        return;
      }
      let translatedEntry: TranslationCacheEntry | undefined;
      const cacheableEntry = result.ok && (result.data.provider !== 'chrome-offline' || isSourceCurrent());
      if (result.ok) {
        const nowMs = nowFn();
        const { provider, translated } = result.data;
        const entry = { tweetId, ...source, tier: 'free', provider, translated } as const;
        const record: TranslationCacheEntry = {
          ...entry,
          schemaVersion: CACHE_SCHEMA_VERSION,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        translatedEntry = record;
        if (cacheableEntry) {
          translatedEntry = setMemoryCache(record);
          void persistentCache?.set(entry).then((status) => {
            if (status === 'skipped_llm_priority' && memoryCache.get(tweetId) === record) {
              memoryCache.delete(tweetId);
            }
          }).catch((err) => warnCacheFailure(tweetId, 'set', err));
        }
      } else if (result.error.code !== 'CANCELLED') {
        const context: Record<string, unknown> = { tweetId, code: result.error.code };
        if (result.error.httpStatus !== undefined) context.httpStatus = result.error.httpStatus;
        if (result.error.sourceLanguage !== undefined) context.sourceLanguage = result.error.sourceLanguage;
        if (result.error.fallbackFromCode !== undefined) context.fallbackFromCode = result.error.fallbackFromCode;
        if (result.error.offlineStage !== undefined) context.offlineStage = result.error.offlineStage;
        warnFn('[x-auto-translate] translation failed', context);
      }

      scheduleFrame(() => {
        const expandedArticles = new Set<Element>();
        const expandedExtras: HTMLElement[] = [];
        const mountedExtras: HTMLElement[] = [];
        let refreshed: StandbyTarget | undefined;
        try {
          if (!isCurrentRun(runGeneration)) return;
          if (refreshArticle?.isConnected) {
            const candidate = extractFeedCandidate(refreshArticle);
            if (candidate?.tweetId === tweetId && !candidate.isTruncated) {
              const freshSource = fingerprintSource(candidate.textEl, false);
              if (freshSource.sourceHash !== source.sourceHash || candidate.textEl !== textEl) {
                refreshed = { article: refreshArticle, textEl: candidate.textEl, source: freshSource };
              }
            }
          }
          for (const targetEl of targets) {
            const extra = extraTargets?.has(targetEl) ? getLiveLookupTarget(tweetId, targetEl) : undefined;
            if (extra && (refreshed || (translatedEntry && !cacheableEntry && extra.source.sourceTruncated))) continue;
            const compatibleExtra = extra && translatedEntry && canUseCachedEntry(translatedEntry, extra.source);
            const failedExtra = extra && !result.ok && result.error.code !== 'CANCELLED';
            if (!compatibleExtra && !failedExtra && !matchesTweetSource(tweetId, targetEl, source)) {
              clearTargetLoading(tweetId, targetEl);
              if (source.sourceTruncated && extra && !extra.source.sourceTruncated) {
                expandedExtras.push(targetEl);
              } else if (source.sourceTruncated) {
                const article = targetEl.closest(ARTICLE_SELECTOR) ?? (targetEl === activeTextEl ? activeArticle : null);
                const candidate = article && extractFeedCandidate(article);
                if (article?.isConnected && article !== refreshed?.article &&
                    candidate?.tweetId === tweetId && !candidate.isTruncated) {
                  clearTargetLoading(tweetId, candidate.textEl);
                  expandedArticles.add(article);
                }
              }
              continue;
            }
            const sibling = targetEl.nextElementSibling;
            if (sibling?.getAttribute('data-xat-root') !== tweetId || sibling.getAttribute('data-xat-state') !== 'loading') continue;
            if (translatedEntry) {
              mountCacheEntry(targetEl, translatedEntry);
              if (extra && !translatedEntry.sourceTruncated) mountedExtras.push(targetEl);
            } else if (!result.ok && result.error.code !== 'CANCELLED') {
              mountFailedEntry(targetEl, tweetId, result.error, extra?.source.sourceHash ?? source.sourceHash);
            }
          }
        } finally {
          clearTargets();
        }
        if (refreshed) {
          clearArticleRoots(refreshed.article, tweetId, textEl, true);
          queueExpandedTranslation(tweetId, refreshed, extraTargets);
        }
        for (const extraTextEl of expandedExtras) {
          if (!isCurrentRun(runGeneration)) return;
          const target = getLiveLookupTarget(tweetId, extraTextEl);
          if (!target) continue;
          scheduler.syncMemberArticle(tweetId, target.article);
          admitForTranslation(tweetId, target.article, extraTextEl, target.source);
        }
        if (translatedEntry) {
          for (const extraTextEl of mountedExtras) {
            if (!isCurrentRun(runGeneration)) return;
            maybeExpandCacheHit(extraTextEl, translatedEntry, runGeneration);
          }
        }
        for (const article of expandedArticles) {
          if (!isCurrentRun(runGeneration)) return;
          handleArticleVisible(article);
        }
      });
    })();
  }

  function mountCacheHit(
    tweetId: string, article: Element, textEl: HTMLElement, cached: TranslationCacheEntry, showOriginal = false,
  ): void {
    scheduler.syncMemberArticle(tweetId, article);
    mountCachedTranslation(textEl, cached, showOriginal);
  }

  function admitOrPark(tweetId: string, { article, textEl, source }: StandbyTarget, fromStandby = false): void {
    if (!article.isConnected || !textEl.isConnected || !textEl.parentElement) return;
    cancelPendingExpand(tweetId, 'cache-hit');
    const pending = pendingExpands.get(tweetId);
    if (pending?.mode === 'admit') {
      scheduler.syncMemberArticle(tweetId, article);
      if (pending.article.isConnected) {
        if (textEl !== pending.textEl) (pending.extraTargets ??= new Set()).add(textEl);
      } else {
        pending.cancel();
        pending.extraTargets?.delete(textEl);
        admitForTranslation(tweetId, article, textEl, source, pending.extraTargets);
      }
      return;
    }
    if (pendingTargets.has(tweetId)) {
      scheduler.syncMemberArticle(tweetId, article);
      enqueueTranslation(tweetId, textEl, source);
      return;
    }
    const admission = scheduler.registerMiss(tweetId, article, textEl, source, standbyRefreshPending && !fromStandby);
    if (admission.openedNewBatch) syncQueueCapacity();
    if (admission.action === 'admit') admitForTranslation(tweetId, article, textEl, source);
  }

  function admitForTranslation(
    tweetId: string, article: Element, textEl: HTMLElement, source: SourceFingerprint, extraTargets?: Set<HTMLElement>,
  ): void {
    const button = source.sourceTruncated && !failedExpandTweetIds.has(tweetId) && !hasAttemptedExpand(article, tweetId)
      ? findInPlaceExpandButton(article)
      : null;
    if (!button) {
      enqueueTranslation(tweetId, textEl, source, { extraTargets });
      return;
    }

    const runGeneration = queue.currentGeneration;
    mountLoadingState(textEl, tweetId);
    startArticleExpand({ tweetId, mode: 'admit', article, textEl, button, runGeneration, extraTargets, onDone: finishAdmitExpand });

    function finishAdmitExpand(outcome: ExpandOutcome, extras?: Set<HTMLElement>): void {
      if (!isCurrentRun(runGeneration)) {
        clearArticleRoots(article, tweetId, textEl, true);
        return;
      }
      if (!article.isConnected) {
        clearArticleRoots(article, tweetId, textEl, true);
        const live = [...(extras ?? [])].flatMap((extra) => {
          const target = getLiveLookupTarget(tweetId, extra);
          return target ? [target] : [];
        });
        const [next, ...rest] = live;
        if (next) {
          scheduler.syncMemberArticle(tweetId, next.article);
          admitForTranslation(tweetId, next.article, next.textEl, next.source, new Set(rest.map((target) => target.textEl)));
        }
        return;
      }
      const nextCandidate = outcome === 'recycled' ? null : extractFeedCandidate(article);
      if (outcome === 'recycled' || nextCandidate?.tweetId !== tweetId) {
        clearArticleRoots(article, tweetId, textEl, true);
        if (outcome === 'recycled' || nextCandidate) handleArticleVisible(article);
        return;
      }

      const { textEl: nextTextEl, isTruncated } = nextCandidate;
      if (nextTextEl !== textEl) clearArticleRoots(article, tweetId, textEl, true);
      const nextSource = fingerprintSource(nextTextEl, isTruncated);
      if (outcome !== 'expanded' || isTruncated) {
        failedExpandTweetIds.add(tweetId);
        if (attachPendingLlmTarget(tweetId, article, nextTextEl, nextSource)) {
          clearArticleRoots(article, tweetId, nextTextEl, true);
        } else {
          enqueueTranslation(tweetId, nextTextEl, nextSource, { extraTargets: extras });
        }
        return;
      }

      queueExpandedTranslation(tweetId, { article, textEl: nextTextEl, source: nextSource }, extras, article);
    }
  }

  function queueExpandedTranslation(
    tweetId: string, { article, textEl, source }: StandbyTarget, extraTargets?: Set<HTMLElement>, refreshArticle?: Element,
  ): void {
    if (attachPendingLlmTarget(tweetId, article, textEl, source)) {
      clearArticleRoots(article, tweetId, textEl, true);
      return;
    }
    if (pendingMountFrames.has(textEl) || hasSettledRoot(tweetId, textEl)) return;
    const cached = readMemoryCache(tweetId, source);
    if (cached) {
      clearArticleRoots(article, tweetId, textEl, true);
      mountCacheHit(tweetId, article, textEl, cached);
      for (const extraTextEl of extraTargets ?? []) {
        if (extraTextEl === textEl || pendingMountFrames.has(extraTextEl) || hasSettledRoot(tweetId, extraTextEl)) continue;
        const extra = getLiveLookupTarget(tweetId, extraTextEl);
        if (extra && canUseCachedEntry(cached, extra.source)) mountCacheHit(tweetId, extra.article, extraTextEl, cached);
      }
      return;
    }
    if (deps.maxPendingQueue === undefined && queue.pendingCount >= queue.currentMaxPending) {
      setQueueCapacity(queue.pendingCount + 1);
    }
    enqueueTranslation(tweetId, textEl, source, { extraTargets, refreshArticle });
  }

  function getCacheLookup(tweetId: string): CacheLookup | undefined {
    return pendingCacheLookups.get(tweetId) ?? queuedScanLookups.get(tweetId);
  }

  function hasSettledRoot(tweetId: string, textEl: HTMLElement): boolean {
    const root = textEl.nextElementSibling;
    return root?.getAttribute('data-xat-root') === tweetId &&
      (root.getAttribute('data-xat-state') === 'translated' || root.getAttribute('data-xat-state') === 'failed');
  }

  function attachPendingLlmTarget(tweetId: string, article: Element, textEl: HTMLElement, source: SourceFingerprint): boolean {
    const pending = pendingLlmTargets.get(tweetId);
    if (!pending || pending.source.sourceHash !== source.sourceHash || pending.source.sourceTruncated !== source.sourceTruncated) {
      return false;
    }
    pending.targets.add(textEl);
    const root = textEl.nextElementSibling;
    if (root && llmStatusOwner.get(root) === pending) return true;
    clearTargetLoading(tweetId, textEl);
    if (hasSettledRoot(tweetId, textEl)) {
      const loading = textEl.nextElementSibling?.querySelector('[data-xat-llm-status="loading"]');
      if (!loading || llmStatusOwner.get(loading) !== pending) showLlmLoading(textEl, pending);
    } else if (pending.originState === 'failed' && pending.originError) {
      const { error, sourceHash } = pending.originError;
      mountFailedEntry(textEl, tweetId, error, sourceHash);
      showLlmLoading(textEl, pending);
    } else {
      const { originEntry } = pending;
      const cached = readMemoryCache(tweetId, source) ??
        (originEntry && canUseCachedEntry(originEntry, source) ? originEntry : null);
      if (cached) {
        mountCacheHit(tweetId, article, textEl, cached);
      } else {
        const placeholder = mountLoadingState(textEl, tweetId);
        rememberMountedRoot(textEl, placeholder);
        const status = placeholder.querySelector('[data-xat-status="loading"]');
        if (status) status.textContent = '大模型翻译中…';
        llmStatusOwner.set(placeholder, pending);
      }
    }
    return true;
  }

  function getLiveLookupTarget(tweetId: string, textEl: HTMLElement): StandbyTarget | undefined {
    if (!textEl.isConnected) return;
    const article = textEl.closest(ARTICLE_SELECTOR);
    if (!article) return;
    const candidate = extractFeedCandidate(article);
    if (candidate?.tweetId !== tweetId || candidate.textEl !== textEl) return;
    return { article, textEl, source: fingerprintSource(textEl, candidate.isTruncated) };
  }

  function checkBatchUnlock(): void {
    if (standbyRefreshPending || !scheduler.isCurrentBatchFull() || !scheduler.shouldUnlock(false)) return;
    if (scheduler.unlockNextBatch().openedNewBatch) wakeStandby();
  }

  function commitLookup(lookup: CacheLookup, persisted: TranslationCacheEntry | null, generation: number, fromStandby = false): void {
    const { tweetId, source, targets } = lookup;
    if (!isCurrentRun(generation) || pendingCacheLookups.get(tweetId) !== lookup) return;
    pendingCacheLookups.delete(tweetId);

    for (const textEl of targets) {
      if (!isCurrentRun(generation)) return;
      const target = getLiveLookupTarget(tweetId, textEl);
      if (!target) continue;
      const { article, source: currentSource } = target;
      if (attachPendingLlmTarget(tweetId, article, textEl, currentSource)) continue;
      if (pendingMountFrames.has(textEl) || hasSettledRoot(tweetId, textEl)) continue;
      if (persisted && canUseCachedEntry(persisted, currentSource)) {
        const cached = setMemoryCache(persisted);
        mountCacheHit(tweetId, article, textEl, cached);
      } else if (source.sourceHash !== currentSource.sourceHash || source.sourceTruncated !== currentSource.sourceTruncated) {
        handleArticleVisible(article);
      } else {
        const cached = readMemoryCache(tweetId, currentSource);
        if (cached) mountCacheHit(tweetId, article, textEl, cached);
        else admitOrPark(tweetId, target, fromStandby);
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
    const outerTextEl = candidate?.textEl ?? findOuterTweetText(article);
    const staleRoot = outerTextEl ? removeStaleTranslationRoot(article, outerTextEl) : undefined;
    if (!candidate) return;

    const { tweetId, textEl, isTruncated } = candidate;
    const replacementSource = staleRoot ? fingerprintSource(textEl, isTruncated) : undefined;
    if (staleRoot && replacementSource) rebindFailedEntry(staleRoot, tweetId, textEl, replacementSource);
    const runGeneration = queue.currentGeneration;
    scheduler.syncMemberArticle(tweetId, article);
    const hasPendingLlm = pendingLlmTargets.has(tweetId);
    let keepCurrentState = pendingMountFrames.has(textEl) || hasPendingAdmitExpand(tweetId, textEl);
    if (keepCurrentState && !hasPendingLlm) return;
    const sibling = textEl.nextElementSibling;
    const targets = pendingTargets.get(tweetId);
    let state: string | null = null;
    let mounted: TranslationCacheEntry | undefined;
    let llmRow: Element | null = null;
    if (sibling?.getAttribute('data-xat-root') === tweetId) {
      state = sibling.getAttribute('data-xat-state');
      llmRow = sibling.querySelector('[data-xat-llm-status]');
      const llmOwner = llmStatusOwner.get(llmRow ?? sibling);
      if (llmOwner && !llmOwner.cancelled && pendingLlmTargets.get(tweetId) === llmOwner &&
          (state === 'loading' || (llmOwner.source.sourceTruncated && !isTruncated))) return;
      if (!hasPendingLlm && llmRow?.getAttribute('data-xat-llm-status') === 'loading') {
        clearLlmInlineStatus(textEl, tweetId);
      }
      if (state === 'translated') {
        mounted = mountedCacheMeta.get(textEl);
        keepCurrentState ||= !mounted;
      } else if (state === 'loading' && !targets && !hasPendingAdmitExpand(tweetId, textEl)) {
        // A cloned article can carry the loading marker without being a request target.
        clearLoadingState(textEl);
      } else {
        keepCurrentState ||= state !== 'loading' || targets?.has(textEl) === true;
      }
    }
    const canUpgradeFailed = !hasPendingLlm && state === 'failed';
    if (keepCurrentState && !hasPendingLlm && !canUpgradeFailed) return;

    const source = replacementSource ?? fingerprintSource(textEl, isTruncated);
    if (attachPendingLlmTarget(tweetId, article, textEl, source)) return;
    if (llmRow && preservedLlmHintSourceHash.get(llmRow) === source.sourceHash) {
      const cached = readMemoryCache(tweetId, source);
      if (cached?.tier === 'llm' && cached !== mounted) {
        mountCacheHit(tweetId, article, textEl, cached, isShowingOriginal(sibling ?? undefined));
      }
      return;
    }
    if (!hasPendingLlm && (canUpgradeFailed || mounted?.tier === 'free')) {
      const cached = readMemoryCache(tweetId, source);
      if (cached?.tier === 'llm') {
        mountCacheHit(tweetId, article, textEl, cached);
        return;
      }
    }
    if (keepCurrentState) return;
    if (mounted) {
      if (canUseCachedEntry(mounted, source)) return;
      cancelPendingExpand(tweetId, 'cache-hit');
      restoreHiddenTextEl(textEl);
      sibling?.remove();
    }
    const cached = readMemoryCache(tweetId, source);
    if (cached) {
      const showOriginal = staleRoot?.getAttribute('data-xat-root') === tweetId && isShowingOriginal(staleRoot);
      mountCacheHit(tweetId, article, textEl, cached, showOriginal);
      return;
    }
    if (!persistentCache || targets || pendingExpands.get(tweetId)?.mode === 'admit') {
      admitOrPark(tweetId, { article, textEl, source });
      if (isCurrentRun(runGeneration)) checkBatchUnlock();
      return;
    }

    const existingLookup = getCacheLookup(tweetId);
    if (existingLookup) {
      existingLookup.targets.add(textEl);
      return;
    }
    startSingleLookup(persistentCache, tweetId, textEl, source);
  }

  async function readAndCommitLookups(
    cache: TranslationCacheStore,
    chunk: CacheLookup[],
    generation: number,
    fromStandby = false,
  ): Promise<void> {
    const active: CacheLookup[] = [];
    for (const lookup of chunk) {
      const { tweetId, targets } = lookup;
      if (!fromStandby) {
        if (queuedScanLookups.get(tweetId) !== lookup) continue;
        queuedScanLookups.delete(tweetId);
      }
      for (const textEl of targets) {
        if (!textEl.isConnected) targets.delete(textEl);
      }
      if (targets.size === 0) continue;
      pendingCacheLookups.set(tweetId, lookup);
      active.push(lookup);
    }
    if (active.length === 0) return;

    const requests = active.map(({ tweetId, source }) => ({ tweetId, source }));
    let hits: Map<string, TranslationCacheEntry> | undefined;
    try {
      hits = await cache.getMany(requests);
    } catch (err) {
      warnCacheFailure(requests[0].tweetId, 'get', err, requests.length);
    }
    if (!isCurrentRun(generation)) return;
    if (fromStandby) syncQueueCapacity();
    for (const lookup of active) {
      commitLookup(lookup, hits?.get(lookup.tweetId) ?? null, generation, fromStandby);
    }
  }

  async function commitScan(cache: TranslationCacheStore, lookups: CacheLookup[], generation: number): Promise<void> {
    let offset = 0;
    while (offset < lookups.length && isCurrentRun(generation)) {
      const chunk = lookups.slice(offset, offset + maxPendingCacheLookups);
      offset += chunk.length;
      await readAndCommitLookups(cache, chunk, generation);
      if (isCurrentRun(generation)) checkBatchUnlock();
    }
  }

  function scheduleScanCommit(run: () => Promise<void>, onError: (err: unknown) => void): void {
    const commit = scanCommitPending ? scanCommitTail.then(run) : run();
    scanCommitPending = true;
    const finish = (): void => {
      if (scanCommitTail === tail) scanCommitPending = false;
    };
    const tail = commit.then(finish, (err: unknown) => {
      finish();
      onError(err);
    });
    scanCommitTail = tail;
  }

  function prepareStandbyLookup(item: StandbyItem, cache: TranslationCacheStore | null, generation: number): CacheLookup | undefined {
    const { tweetId, targets } = item;
    let lookup: CacheLookup | undefined;
    for (const { textEl } of targets) {
      if (!isCurrentRun(generation)) return;
      const target = getLiveLookupTarget(tweetId, textEl);
      if (!target) continue;
      const { article, source } = target;
      if (attachPendingLlmTarget(tweetId, article, textEl, source)) continue;
      if (pendingMountFrames.has(textEl) || hasSettledRoot(tweetId, textEl) || hasPendingAdmitExpand(tweetId, textEl)) continue;
      const cached = readMemoryCache(tweetId, source);
      if (cached) {
        mountCacheHit(tweetId, article, textEl, cached);
      } else if (!pendingTargets.get(tweetId)?.has(textEl)) {
        if (!cache || pendingTargets.has(tweetId) || pendingExpands.get(tweetId)?.mode === 'admit') {
          admitOrPark(tweetId, target, true);
        } else if (lookup) lookup.targets.add(textEl);
        else lookup = { tweetId, source, targets: new Set([textEl]), fromScan: true };
      }
    }
    if (lookup) {
      // This older standby slot takes precedence over reads scheduled for a newer duplicate.
      for (const textEl of pendingCacheLookups.get(tweetId)?.targets ?? []) lookup.targets.add(textEl);
      for (const textEl of queuedScanLookups.get(tweetId)?.targets ?? []) lookup.targets.add(textEl);
      queuedScanLookups.delete(tweetId);
    }
    return lookup;
  }

  async function refillStandby(cache: TranslationCacheStore | null, generation: number): Promise<void> {
    try {
      while (isCurrentRun(generation) && !scheduler.isCurrentBatchFull()) {
        const { currentBatchLimit, currentBatchUsed } = scheduler.getSnapshot();
        const items = scheduler.takeStandby(Math.min(currentBatchLimit - currentBatchUsed, maxPendingCacheLookups));
        if (items.length === 0) break;
        const lookups: CacheLookup[] = [];
        for (const item of items) {
          if (!isCurrentRun(generation)) break;
          const lookup = prepareStandbyLookup(item, cache, generation);
          if (lookup) lookups.push(lookup);
        }
        if (cache && lookups.length > 0 && isCurrentRun(generation)) {
          await readAndCommitLookups(cache, lookups, generation, true);
        }
      }
    } finally {
      if (isCurrentRun(generation)) {
        standbyRefreshPending = false;
        scheduler.snapshotSuppressedIntersecting();
      }
    }
  }

  function wakeStandby(): void {
    syncQueueCapacity();
    standbyRefreshPending = true;
    const generation = queue.currentGeneration;
    const run = () => refillStandby(persistentCache, generation);
    const reportFailure = (err: unknown): void => {
      const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
      warnFn('[x-auto-translate] standby refresh failed', { errorName });
    };
    if (persistentCache) scheduleScanCommit(run, reportFailure);
    else void run().catch(reportFailure);
  }

  function scanArticles(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage() || !intersectionObserver) {
      return;
    }
    const scanGen = queue.currentGeneration;
    const candidates = new Map<string, Array<StandbyTarget & { showOriginal: boolean }>>();
    for (const article of doc.querySelectorAll(ARTICLE_SELECTOR)) {
      const observed = observedArticles.has(article);
      const mounted = mountedArticleRoots.get(article);
      const replaced = mounted && !mounted.textEl.isConnected && mounted.routeKey === currentRouteKey;
      if (observed && !replaced) continue;
      if (!observed) {
        observedArticles.add(article);
        intersectionObserver.observe(article);
      }
      const candidate = extractFeedCandidate(article);
      if (!candidate) continue;
      const { tweetId, textEl, isTruncated } = candidate;
      let staleRoot: Element | undefined;
      if (replaced) {
        const pending = pendingExpands.get(mounted.root.getAttribute('data-xat-root') ?? '');
        if (pending?.mode === 'cache-hit' && pending.article === article && pending.textEl === mounted.textEl) continue;
        staleRoot = mounted.root;
        mounted.root.remove();
        mountedArticleRoots.delete(article);
        if (mounted.textEl.hasAttribute('data-xat-hidden')) restoreHiddenTextEl(mounted.textEl);
      } else {
        staleRoot = removeStaleTranslationRoot(article, textEl);
      }
      const replacementSource = staleRoot ? fingerprintSource(textEl, isTruncated) : undefined;
      if (staleRoot && replacementSource) rebindFailedEntry(staleRoot, tweetId, textEl, replacementSource);
      scheduler.syncMemberArticle(tweetId, article);
      if ((!pendingLlmTargets.has(tweetId) && hasSettledRoot(tweetId, textEl)) ||
          pendingTargets.get(tweetId)?.has(textEl) || pendingMountFrames.has(textEl) ||
          hasPendingAdmitExpand(tweetId, textEl)) continue;

      const showOriginal = staleRoot?.getAttribute('data-xat-root') === tweetId && isShowingOriginal(staleRoot);
      const target = { article, textEl, source: replacementSource ?? fingerprintSource(textEl, isTruncated), showOriginal };
      const group = candidates.get(tweetId);
      if (group) group.push(target);
      else candidates.set(tweetId, [target]);
    }

    const newLookups: CacheLookup[] = [];
    for (const [tweetId, targets] of candidates) {
      for (const target of targets) {
        if (!isCurrentRun(scanGen)) return;
        const { article, textEl, source, showOriginal } = target;
        if (attachPendingLlmTarget(tweetId, article, textEl, source)) continue;
        if (hasSettledRoot(tweetId, textEl)) continue;
        const cached = readMemoryCache(tweetId, source);
        if (cached) {
          mountCacheHit(tweetId, article, textEl, cached, showOriginal);
        } else if (!persistentCache || pendingTargets.has(tweetId) || pendingExpands.get(tweetId)?.mode === 'admit') {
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
    if (!isCurrentRun(scanGen)) return;
    if (persistentCache && newLookups.length > 0) {
      const cache = persistentCache;
      scheduleScanCommit(() => commitScan(cache, newLookups, scanGen),
        (err) => warnCacheFailure(newLookups[0].tweetId, 'get', err, newLookups.length));
    }
    checkBatchUnlock();
    articleController.sync(currentRouteKey, { dirty: articleDirty });
    articleDirty = false;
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
        const changes = entries.map(({ target, isIntersecting }) => ({
          target,
          isIntersecting,
          tweetId: isIntersecting ? extractTweetId(target) : null,
        }));
        if (scheduler.handleIntersectionChanges(changes).openedNewBatch) wakeStandby();
        for (const { target, tweetId } of changes) {
          if (!isCurrentRun(observerGeneration)) return;
          if (tweetId === null || scheduler.isStandbyArticle(target, tweetId)) continue;
          const pending = pendingExpands.get(tweetId);
          if (pending?.mode === 'admit' && pending.article === target && target.isConnected) continue;
          scheduler.syncMemberArticle(tweetId, target);
          if (!pendingTargets.has(tweetId) && !getCacheLookup(tweetId)) handleArticleVisible(target);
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
    cancelPendingLlmRequests();
    queue.cancelAll();
    for (const pending of [...pendingExpands.values()]) pending.cancel();
    pendingExpands.clear();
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
    standbyRefreshPending = false;
    syncQueueCapacity();
  }

  function handleRouteChange(nextRouteKey: string, prevRouteKey: string): void {
    const wasSkipped = isSkippedPage(prevRouteKey);
    currentRouteKey = nextRouteKey;
    articleDirty = true;
    if (!isEnabled) {
      return;
    }

    cancelPendingTranslations();
    failedExpandTweetIds.clear();
    resetBatches();
    const willSkip = isSkippedPage(nextRouteKey);
    detachIntersectionObserver(wasSkipped && !willSkip);
    articleController.handleRouteChange(nextRouteKey, prevRouteKey);
    if (willSkip) {
      return;
    }

    attachIntersectionObserver();
  }

  function onScroll(): void {
    routeObserver?.checkNow();
    if (!isEnabled || isSkippedPage()) return;
    if (scheduler.handleScroll(readScrollY()).openedNewBatch) wakeStandby();
  }

  function start(): void {
    if (isEnabled) {
      return;
    }
    isEnabled = true;
    articleDirty = true;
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
    mutationObserver = createMutationObserver((records = []) => {
      if (!articleDirty && records.some(affectsArticleReadView)) articleDirty = true;
      routeObserver?.checkNow();
      if (!isSkippedPage()) {
        scheduleScan();
      }
    });

    if (doc.body) {
      mutationObserver.observe(doc.body, { childList: true, subtree: true, characterData: true });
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
    failedExpandTweetIds.clear();
    attemptedExpandArticles = new WeakMap<Element, string>();
    articleController.stop();
    freeTierTranslator.stop();
    resetBatches();
    mountedCacheMeta = new WeakMap<HTMLElement, TranslationCacheEntry>();
    mountedArticleRoots = new WeakMap();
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

  async function readInitialEnabled(): Promise<boolean> {
    try {
      return await readEnabledFn();
    } catch (err) {
      const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
      warnFn('[x-auto-translate] enabled setting read failed', { errorName });
      return false;
    }
  }

  function toggleSettingsPanel(): boolean {
    settingsModal ??= (deps.createSettingsModal ?? ((offlinePacks) => createDefaultSettingsModal(offlinePacks, { doc })))(freeTierTranslator.offlinePacks);
    return settingsModal?.toggle() ?? false;
  }

  function handleRuntimeMessage(
    message: unknown,
    _sender: unknown,
    sendResponse: (response: ContentCommandResponse) => void,
  ): void {
    if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== TOGGLE_SETTINGS_PANEL) return;
    try {
      const open = toggleSettingsPanel();
      sendResponse(settingsModal ? { ok: true, open } : { ok: false, error: 'SETTINGS_PANEL_UNAVAILABLE' });
    } catch (error) {
      const errorName = error instanceof Error && error.name ? error.name : 'UnknownError';
      warnFn('[x-auto-translate] settings panel toggle failed', { errorName });
      sendResponse({ ok: false, error: 'SETTINGS_PANEL_TOGGLE_FAILED' });
    }
  }

  async function bootstrap(): Promise<void> {
    if (!hasRuntimeMessageListener) {
      addRuntimeMessageListener(handleRuntimeMessage);
      hasRuntimeMessageListener = true;
    }
    let latestEnabledUpdate: boolean | undefined;
    let hasBatchSizeUpdate = false;
    let batchSizeReady = false;
    let enablePending = false;

    function startFromStorageUpdate(): void {
      if (enablePending && (hasBatchSizeUpdate || batchSizeReady)) {
        enablePending = false;
        start();
      }
    }

    addStorageChangeListener((changes, areaName) => {
      if (areaName !== 'local') {
        return;
      }
      for (const [key, change] of Object.entries(changes)) {
        if (!isCacheKey(key)) continue;
        const cacheId = key.slice(CACHE_KEY_PREFIX.length);
        if (cacheId.startsWith(ARTICLE_CACHE_ID_PREFIX)) continue;
        const entry = change?.newValue;
        if (isValidCacheEntry(entry, cacheId) &&
            entry.tier === 'llm' && !isEntryExpired(entry, nowFn(), cacheTtlMs)) {
          setMemoryCache(entry);
        }
      }
      const batchSize = changes[STORAGE_KEYS.BATCH_SIZE]?.newValue;
      if (typeof batchSize === 'number' && parseBatchSize(batchSize) !== null) {
        hasBatchSizeUpdate = true;
        applyBatchSize(batchSize);
      }
      const enabled = changes[STORAGE_KEYS.ENABLED]?.newValue;
      if (typeof enabled === 'boolean') {
        latestEnabledUpdate = enabled;
        enablePending = enabled;
      }
      if (enabled === false) stop();
      else startFromStorageUpdate();
    });

    const enabledPromise = readInitialEnabled();
    const batchSizePromise = readInitialBatchSize().then((initialBatchSize) => {
      if (!hasBatchSizeUpdate) applyBatchSize(initialBatchSize);
      batchSizeReady = true;
      startFromStorageUpdate();
    });
    const [initialEnabled] = await Promise.all([enabledPromise, batchSizePromise]);
    if (latestEnabledUpdate === undefined && initialEnabled) {
      start();
    }
  }

  return {
    bootstrap,
    start,
    stop,
    checkRouteChange: () => routeObserver?.checkNow() ?? false,
    handleArticleVisible,
    toggleSettingsPanel,
    getOfflinePackController: () => freeTierTranslator.offlinePacks,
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
