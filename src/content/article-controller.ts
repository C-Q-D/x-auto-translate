import { buildSourceFingerprint, makeArticleCacheId } from '../shared/cache.ts';
import type { CacheTier, SourceFingerprint, TranslationCacheStore } from '../shared/cache.ts';
import { formatOpenAIErrorMessage } from '../shared/errors.ts';
import type { OpenAIError, StructuredError, TranslatedPost } from '../shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import {
  applyArticleTranslations, mountArticleControlBar, removeAllArticleUi, restoreArticleBlocks, setArticleViewMode,
} from './article-renderer.ts';
import type { ArticleBarStatus, ArticleBarViewState, ArticleBlockMountTarget, ArticleControlBarHandle } from './article-renderer.ts';
import { cleanLanguageText, isChineseDominant, isInsideNonTargetRegion } from './extractor.ts';
import { extractCanonicalSourceText, extractSourceDomSegments } from './format-guard.ts';
import type { SourceDomSegment } from './format-guard.ts';
import type { FreeTierTranslator } from './free-tier-translator.ts';
import {
  ARTICLE_MAX_CHUNK_BLOCKS, ARTICLE_MAX_CHUNK_CHARS, ARTICLE_MAX_SINGLE_BLOCK_CHARS, countArticleSegmentChars,
  decodeArticleChunkForOpenAI, encodeArticleChunkForOpenAI, mergeTranslatedParts, splitLongBlockSegments,
} from './openai-codec.ts';
import { formatErrorMessage, formatOpenAIInlineError } from './renderer.ts';
import { extractPathnameFromRouteKey, isSkippedPathname } from './route-observer.ts';

export const ARTICLE_READ_VIEW_SELECTOR = '[data-testid="twitterArticleReadView"]';
const RICH_VIEW = '[data-testid="twitterArticleRichTextView"]';
const TITLE = '[data-testid="twitter-article-title"]';
const TWEET = 'article[data-testid="tweet"]';
const SIMPLE_TWEET = '[data-testid="simpleTweet"]';
const QUOTE_OR_CARD = '[data-testid="quoteTweet"], [data-testid="card.wrapper"]';
const LINK_CARD = '[role="link"][tabindex="0"]';
const EMBEDDED_TWEET = `${TWEET}, ${SIMPLE_TWEET}, ${QUOTE_OR_CARD}`;
export const ARTICLE_UI_SELECTOR = '[data-xat-article-bar], [data-xat-article-block-body]';
const CAPTION = '.twitter-article-media-caption-id';
const DRAFT_BLOCK = '[data-block="true"]';
const CODE_CONTAINER = 'pre, .longform-code-block, .public-DraftStyleDefault-pre';

export interface ArticleBlock extends ArticleBlockMountTarget {
  blockLang: string | null;
  segments: SourceDomSegment[];
  plainText: string;
  translatable: boolean;
}

export interface ArticleDocument {
  articleId: string;
  readView: HTMLElement;
  richView: HTMLElement;
  blocks: ArticleBlock[];
  source: SourceFingerprint;
}

function hasAncestorWithin(node: Node, stopBefore: Element | null, predicate: (el: Element) => boolean): boolean {
  for (let el = node.parentElement; el && el !== stopBefore; el = el.parentElement) {
    if (predicate(el)) return true;
  }
  return false;
}

function isInsideQuoteOrCardWithin(host: Element, node: Element): boolean {
  return hasAncestorWithin(node, host, (el) => el.matches(`${QUOTE_OR_CARD}, ${TWEET}, ${LINK_CARD}`));
}

function hostTweetOf(readView: Element): Element | null {
  return readView.parentElement?.closest(TWEET) ?? null;
}

export function isValidReadView(readView: Element): boolean {
  if (!readView.matches(ARTICLE_READ_VIEW_SELECTOR) || isInsideNonTargetRegion(readView) ||
      readView.parentElement?.closest(ARTICLE_READ_VIEW_SELECTOR) || readView.closest(`${SIMPLE_TWEET}, ${QUOTE_OR_CARD}`)) return false;
  const host = hostTweetOf(readView);
  return host
    ? !host.parentElement?.closest(TWEET) && !isInsideQuoteOrCardWithin(host, readView)
    : !readView.parentElement?.closest(LINK_CARD);
}

export function isInsideEmbeddedTweet(node: Element, readView: Element): boolean {
  return readView.contains(node) && node !== readView &&
    (node.matches(EMBEDDED_TWEET) || hasAncestorWithin(node, readView, (el) => el.matches(EMBEDDED_TWEET)));
}

function isRelativeArticlePath(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//') && !href.includes('\\');
}

export function resolveArticleId(readView: Element, richView: Element, routeKey: string, doc: Document): string | null {
  const host = hostTweetOf(readView);
  let analyticsId: string | undefined;
  let timeId: string | undefined;
  for (const scope of host ? [readView, host] : [readView]) {
    for (const anchor of scope.querySelectorAll('a[href]')) {
      const owner = anchor.closest(ARTICLE_READ_VIEW_SELECTOR);
      if ((scope === readView ? owner !== readView : owner !== null) || richView.contains(anchor) ||
          anchor.closest(`${ARTICLE_UI_SELECTOR}, ${TITLE}`) ||
          isInsideNonTargetRegion(anchor) || (scope === readView && isInsideEmbeddedTweet(anchor, readView)) ||
          isInsideQuoteOrCardWithin(scope, anchor) || hasAncestorWithin(anchor, scope, (el) => el.matches(SIMPLE_TWEET))) continue;
      const href = anchor.getAttribute('href') ?? '';
      if (!isRelativeArticlePath(href)) continue;
      const domArticleId = href.match(/^\/[^/?#]+\/article\/(\d+)(?:\/|[?#]|$)/)?.[1];
      if (domArticleId) return domArticleId;
      analyticsId ??= href.match(/^\/[^/?#]+\/status\/(\d+)\/analytics(?:[?#]|$)/)?.[1];
      if (anchor.querySelector('time')) timeId ??= href.match(/^\/[^/?#]+\/status\/(\d+)(?:\/|[?#]|$)/)?.[1];
    }
  }
  const domId = analyticsId ?? timeId;
  if (domId) return domId;

  const pathname = extractPathnameFromRouteKey(routeKey);
  const routeId = isRelativeArticlePath(pathname)
    ? pathname.match(/^\/(?:i\/article|[^/]+\/(?:status|article))\/(\d+)(?:\/|$)/)?.[1]
    : undefined;
  if (routeId) return routeId;

  for (const anchor of richView.querySelectorAll('a[href]')) {
    if (isInsideEmbeddedTweet(anchor, readView) || isInsideNonTargetRegion(anchor) || anchor.closest(ARTICLE_UI_SELECTOR) ||
        anchor.closest(ARTICLE_READ_VIEW_SELECTOR) !== readView) continue;
    const href = anchor.getAttribute('href') ?? '';
    const mediaId = isRelativeArticlePath(href)
      ? href.match(/^\/[^/?#]+\/article\/(\d+)\/media\/\d+(?:\/|[?#]|$)/)?.[1]
      : undefined;
    if (mediaId) return mediaId;
  }

  const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href')?.trim();
  if (!canonical || canonical.startsWith('//') || canonical.includes('\\')) return null;
  const canonicalPath = canonical.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/, 1)[0];
  return canonicalPath.match(/\/(?:status|article)\/(\d+)(?:\/|$)/)?.[1] ?? null;
}

function everyNonBlankText(root: Element, predicate: (node: Node) => boolean): boolean {
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */);
  let found = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    found = true;
    if (!predicate(node)) return false;
  }
  return found;
}

function articleLang(node: Element, boundary: Element): string | null {
  for (let el: Element | null = node; el; el = el.parentElement) {
    const lang = el.getAttribute('lang')?.trim();
    if (lang) return lang;
    if (el === boundary) break;
  }
  return null;
}

function shouldSkipDraftBlock(el: HTMLElement, readView: Element, richView: Element): boolean {
  if (el.closest(ARTICLE_UI_SELECTOR) || isInsideNonTargetRegion(el) || isInsideEmbeddedTweet(el, readView) ||
      el.closest(ARTICLE_READ_VIEW_SELECTOR) !== readView || el.localName === 'section') return true;
  const section = el.parentElement?.closest('section');
  const caption = el.closest(CAPTION);
  if (section && section !== richView && richView.contains(section) &&
      (!caption || !section.contains(caption))) return true;

  return el.querySelector(`${DRAFT_BLOCK}, ${EMBEDDED_TWEET}`) !== null || el.matches('pre, code') ||
    hasAncestorWithin(el, richView, (ancestor) => ancestor.matches(CODE_CONTAINER)) ||
    everyNonBlankText(el, (node) => hasAncestorWithin(node, el, (ancestor) => ancestor.matches('pre, code')));
}

function asArticleBlock(blockEl: HTMLElement, isTitle: boolean, langBoundary: Element): ArticleBlock | null {
  const originalChildren = Array.from(blockEl.children).filter((child) => !child.hasAttribute('data-xat-article-block-body'));
  const hasDirectText = Array.from(blockEl.childNodes).some((node) => node.nodeType === 3 && node.textContent?.trim());
  const inner = originalChildren.length === 1 && !hasDirectText;
  const sourceEl = inner ? originalChildren[0] as HTMLElement : blockEl;
  const segments = extractSourceDomSegments(sourceEl);
  if (!segments.some((segment) => segment.type === 'anchor' || (segment.type === 'text' && segment.text.trim()))) return null;
  const plainText = segments.flatMap((segment) => segment.type === 'text' ? [segment.text] : []).join(' ');
  const blockLang = articleLang(sourceEl, langBoundary);
  const isWholeBlockBold = everyNonBlankText(sourceEl, (node) =>
    hasAncestorWithin(node, sourceEl.parentElement, (el) => {
      const weight = (el as HTMLElement).style?.fontWeight;
      return el.matches('b, strong') || weight === 'bold' || Number(weight) >= 600;
    }));
  return {
    blockEl, sourceEl, mountMode: inner ? 'inner' : 'sibling', isWholeBlockBold, isTitle, blockLang,
    segments, plainText, translatable: !!cleanLanguageText(plainText) && !isChineseDominant(plainText, blockLang),
  };
}

export function extractArticleDocument(readView: HTMLElement, routeKey: string, doc: Document): ArticleDocument | null {
  if (!isValidReadView(readView)) return null;
  const firstOwned = (selector: string) => Array.from(readView.querySelectorAll<HTMLElement>(selector)).find((el) =>
    el.closest(ARTICLE_READ_VIEW_SELECTOR) === readView && !isInsideNonTargetRegion(el) && !isInsideEmbeddedTweet(el, readView) &&
    !el.closest(ARTICLE_UI_SELECTOR));
  const richView = firstOwned(RICH_VIEW);
  if (!richView) return null;
  const articleId = resolveArticleId(readView, richView, routeKey, doc);
  if (!articleId) return null;

  const boundary = hostTweetOf(readView) ?? readView;
  const blocks: ArticleBlock[] = [];
  const title = firstOwned(TITLE);
  if (title) {
    const block = asArticleBlock(title, true, boundary);
    if (block) blocks.push(block);
  }
  for (const el of richView.querySelectorAll<HTMLElement>(DRAFT_BLOCK)) {
    if (el === title || title?.contains(el) || shouldSkipDraftBlock(el, readView, richView)) continue;
    const block = asArticleBlock(el, false, boundary);
    if (block) blocks.push(block);
  }
  const plainText = blocks.map((block) => block.plainText).join(' ');
  if (!blocks.some((block) => block.translatable) || !cleanLanguageText(plainText) ||
      isChineseDominant(plainText, articleLang(readView, boundary))) return null;

  const canonical = blocks.map((block) =>
    `${block.isTitle ? 'title' : block.blockEl.localName}:${extractCanonicalSourceText(block.sourceEl)}`,
  ).join('\u001e');
  return { articleId, readView, richView, blocks, source: buildSourceFingerprint(canonical, plainText, false) };
}

interface LlmItem {
  blockIndex: number;
  segments: ReadonlyArray<SourceDomSegment>;
}

function buildArticleLlmTasks(blocks: ReadonlyArray<ArticleBlock>) {
  const tasks: LlmItem[][] = [];
  const splitSeparators = new Map<number, string[]>();
  let pending: LlmItem[] = [];
  let pendingChars = 0;
  function flush(): void {
    if (pending.length) tasks.push(pending);
    pending = [];
    pendingChars = 0;
  }

  for (const [blockIndex, block] of blocks.entries()) {
    if (!block.translatable) continue;
    const { segments } = block;
    const length = countArticleSegmentChars(segments);
    if (length > ARTICLE_MAX_CHUNK_CHARS) {
      flush();
      if (length <= ARTICLE_MAX_SINGLE_BLOCK_CHARS) tasks.push([{ blockIndex, segments }]);
      else {
        const { parts, separators } = splitLongBlockSegments(segments);
        for (const part of parts) tasks.push([{ blockIndex, segments: part }]);
        splitSeparators.set(blockIndex, separators);
      }
    } else {
      if (pending.length >= ARTICLE_MAX_CHUNK_BLOCKS || pendingChars + length > ARTICLE_MAX_CHUNK_CHARS) flush();
      pending.push({ blockIndex, segments });
      pendingChars += length;
    }
  }
  flush();
  return { tasks, splitSeparators };
}

type InFlight = { generation: number; aborted: boolean } & (
  { tier: 'free'; controller: AbortController } | { tier: 'llm'; activeRequestId: string | null }
);

interface ActiveArticle extends ArticleBarViewState {
  doc: ArticleDocument;
  cacheId: string;
  bar: ArticleControlBarHandle;
  inFlight: InFlight | null;
  cacheLookupState: 'pending' | 'done' | 'interrupted';
  needsOfflinePrewarm: boolean;
  lastMissingOfflineLang?: string;
}

interface ArticleControllerDeps {
  doc: Document;
  freeTierTranslator: FreeTierTranslator;
  sendMessage: (message: ExtensionMessage) => Promise<ExtensionResponse>;
  createRequestId: () => string;
  persistentCache?: TranslationCacheStore | null;
  warn: (message: string, context: Record<string, unknown>) => void;
  isActive: () => boolean;
  onPendingLlmChange: () => void;
}

function sameArticle(current: ArticleDocument, next: ArticleDocument): boolean {
  return current.readView === next.readView && current.richView === next.richView &&
    current.articleId === next.articleId && current.source.sourceHash === next.source.sourceHash &&
    current.blocks.length === next.blocks.length &&
    current.blocks.every((block, index) =>
      block.sourceEl === next.blocks[index].sourceEl && block.translatable === next.blocks[index].translatable &&
      block.blockLang === next.blocks[index].blockLang);
}

function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^(?:Error|TypeError|RangeError|TimeoutError|AbortError|QuotaExceededError)$/.test(name) ? name : 'UnknownError';
}

const INVALID_RESPONSE: OpenAIError = {
  code: 'OPENAI_INVALID_RESPONSE',
  message: formatOpenAIErrorMessage('OPENAI_INVALID_RESPONSE'),
};

export function createArticleController(deps: ArticleControllerDeps) {
  const { doc, freeTierTranslator, persistentCache, sendMessage, warn, isActive, onPendingLlmChange } = deps;
  let active: ActiveArticle | null = null;
  let sessionGeneration = 0;
  let currentRouteKey = '/';
  let lastSyncedRouteKey: string | null = null;
  let skippedReadView: HTMLElement | null = null;

  function setStatus(entry: ActiveArticle, status: ArticleBarStatus): void {
    entry.status = status;
    entry.bar.update(entry);
  }

  function isCurrent(entry: ActiveArticle, generation: number): boolean {
    return isActive() && generation === sessionGeneration && active === entry &&
      entry.bar.element.isConnected && entry.doc.readView.isConnected && entry.doc.richView.isConnected &&
      entry.doc.blocks.every((block) => block.sourceEl.isConnected);
  }

  function sourceStillMatches(entry: ActiveArticle): boolean {
    const current = extractArticleDocument(entry.doc.readView, currentRouteKey, doc);
    return current !== null && sameArticle(entry.doc, current);
  }

  function isRunCurrent(entry: ActiveArticle, run: InFlight): boolean {
    return isCurrent(entry, run.generation) && !run.aborted && entry.inFlight === run;
  }

  function showTranslations(entry: ActiveArticle, tier: CacheTier, blocks: ReadonlyArray<TranslatedPost | null>): void {
    applyArticleTranslations(entry.doc.blocks, blocks, true);
    entry.renderedTier = tier;
    entry.showingTranslated = true;
    setStatus(entry, { kind: 'idle' });
  }

  function warnCache(entry: ActiveArticle, operation: 'cache_read' | 'cache_write' | 'cache_delete', error: unknown): void {
    warn('[x-auto-translate] article cache operation failed', {
      articleId: entry.doc.articleId, operation, errorName: safeErrorName(error),
    });
  }

  async function showCachedArticle(entry: ActiveArticle, gen: number): Promise<void> {
    entry.cacheLookupState = 'pending';
    try {
      const hit = await persistentCache?.getArticle?.(entry.cacheId, entry.doc.source);
      if (!isCurrent(entry, gen) || !hit || entry.inFlight || entry.renderedTier || entry.status.kind !== 'idle' ||
          !sourceStillMatches(entry)) return;
      if (hit.blocks.length !== entry.doc.blocks.length) {
        try {
          await persistentCache?.delete?.(entry.cacheId);
        } catch (error) {
          warnCache(entry, 'cache_delete', error);
        }
        return;
      }
      showTranslations(entry, hit.tier, hit.blocks);
    } catch (error) {
      warnCache(entry, 'cache_read', error);
    } finally {
      if (active === entry && gen === sessionGeneration) entry.cacheLookupState = 'done';
    }
  }

  function resumeInterruptedCacheLookup(entry: ActiveArticle): void {
    if (entry.cacheLookupState === 'interrupted' && entry.renderedTier === null &&
        entry.inFlight === null && entry.status.kind === 'idle') {
      void showCachedArticle(entry, sessionGeneration);
    }
  }

  async function writeCache(entry: ActiveArticle, tier: CacheTier, blocks: ReadonlyArray<TranslatedPost | null>): Promise<void> {
    try {
      await persistentCache?.setArticle?.({
        tweetId: entry.cacheId, ...entry.doc.source, tier, provider: tier === 'free' ? 'chrome-offline' : 'openai', blocks,
      });
    } catch (error) {
      warnCache(entry, 'cache_write', error);
    }
  }

  function finishTranslation(entry: ActiveArticle, run: InFlight, translated: ReadonlyArray<TranslatedPost | null>): void {
    if (!isRunCurrent(entry, run) || !sourceStillMatches(entry)) return;
    showTranslations(entry, run.tier, translated);
    if (run.tier === 'free') {
      entry.needsOfflinePrewarm = false;
      entry.lastMissingOfflineLang = undefined;
    }
    void writeCache(entry, run.tier, translated);
  }

  function showOfflineFailure(entry: ActiveArticle, error: StructuredError): void {
    if (error.code === 'CANCELLED') return;
    const { code, httpStatus, sourceLanguage, offlineStage } = error;
    entry.needsOfflinePrewarm = code === 'CHROME_OFFLINE_NEEDS_DOWNLOAD' || code === 'CHROME_OFFLINE_DOWNLOADING' ||
      (code === 'CHROME_OFFLINE_ERROR' && offlineStage === 'download');
    entry.lastMissingOfflineLang = entry.needsOfflinePrewarm ? sourceLanguage : undefined;
    setStatus(entry, { kind: 'error', tier: 'free', message: formatErrorMessage(error) });
    warn('[x-auto-translate] article offline translation failed', {
      articleId: entry.doc.articleId, code,
      ...(Number.isFinite(httpStatus) ? { httpStatus } : {}),
      ...(sourceLanguage && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(sourceLanguage) ? { sourceLanguage } : {}),
      ...(offlineStage ? { offlineStage } : {}),
    });
  }

  async function translateFree(entry: ActiveArticle, run: Extract<InFlight, { tier: 'free' }>): Promise<void> {
    const supported = freeTierTranslator.translateOfflineOnly;
    if (!supported) {
      showOfflineFailure(entry, { code: 'CHROME_OFFLINE_UNAVAILABLE', message: 'Offline translator unavailable' });
      return;
    }
    const blocks = entry.doc.blocks.map((block, index) => ({ block, index })).filter(({ block }) => block.translatable);
    if (entry.needsOfflinePrewarm) {
      const firstBlock = blocks[0]?.block;
      const language = entry.lastMissingOfflineLang ?? (firstBlock &&
        freeTierTranslator.resolveOfflineSourceLanguageSync(firstBlock.sourceEl, firstBlock.blockLang));
      if (language) freeTierTranslator.prewarmOffline(language);
    }

    const translated = entry.doc.blocks.map<TranslatedPost | null>(() => null);
    for (const [i, { block, index }] of blocks.entries()) {
      if (!isRunCurrent(entry, run) || run.controller.signal.aborted) return;
      setStatus(entry, { kind: 'loading', tier: 'free', current: i + 1, total: blocks.length });
      const result = await supported.call(freeTierTranslator, {
        tweetId: entry.cacheId, textEl: block.sourceEl, lang: block.blockLang,
        isSourceCurrent: () => isRunCurrent(entry, run) && block.sourceEl.isConnected,
      }, run.controller.signal);
      if (!isRunCurrent(entry, run) || run.controller.signal.aborted) return;
      if (!result.ok) {
        showOfflineFailure(entry, result.error);
        return;
      }
      if (result.data.translated.tweetId !== entry.cacheId || !result.data.translated.text.trim()) {
        showOfflineFailure(entry, { code: 'INVALID_RESPONSE', message: 'Invalid offline translation' });
        return;
      }
      translated[index] = result.data.translated;
    }
    finishTranslation(entry, run, translated);
  }

  function showLlmFailure(entry: ActiveArticle, error: OpenAIError): void {
    if (error.code === 'OPENAI_CANCELLED') return;
    const status = formatOpenAIInlineError(error);
    if (status.kind === 'hint') {
      setStatus(entry, { kind: 'hint', message: status.message });
    } else {
      setStatus(entry, { kind: 'error', tier: 'llm', message: status.message });
      const { code, httpStatus } = error;
      warn('[x-auto-translate] article llm translation failed', {
        articleId: entry.doc.articleId, code, ...(Number.isFinite(httpStatus) ? { httpStatus } : {}),
      });
    }
  }

  async function translateLlm(entry: ActiveArticle, run: Extract<InFlight, { tier: 'llm' }>): Promise<void> {
    const { tasks, splitSeparators } = buildArticleLlmTasks(entry.doc.blocks);
    const translated = new Map<number, TranslatedPost[]>();
    for (const [i, task] of tasks.entries()) {
      if (!isRunCurrent(entry, run)) return;
      setStatus(entry, { kind: 'loading', tier: 'llm', current: i + 1, total: tasks.length });
      const encoded = encodeArticleChunkForOpenAI(entry.cacheId, task.map((item) => item.segments));
      const requestId = deps.createRequestId();
      run.activeRequestId = requestId;
      let response: ExtensionResponse | undefined;
      try {
        response = await sendMessage({
          type: 'TRANSLATE_WITH_OPENAI', requestId, tweetId: entry.cacheId, encodedText: encoded.encodedText,
        });
      } catch {
        if (isRunCurrent(entry, run)) {
          setStatus(entry, { kind: 'error', tier: 'llm', message: '扩展后台连接中断，请点击重试' });
        }
        return;
      } finally {
        run.activeRequestId = null;
      }
      if (!isRunCurrent(entry, run)) return;
      if (!response || response.ok === false) {
        const candidate = response?.openaiError;
        if (candidate && typeof candidate.message === 'string' &&
            typeof formatOpenAIErrorMessage(candidate.code) === 'string' &&
            (candidate.httpStatus === undefined || Number.isFinite(candidate.httpStatus))) {
          showLlmFailure(entry, candidate);
        } else {
          setStatus(entry, { kind: 'error', tier: 'llm', message: '扩展后台连接中断，请点击重试' });
        }
        return;
      }
      const payload = response.ok === true && 'openaiTranslation' in response ? response.openaiTranslation : null;
      const decoded = payload?.tweetId === entry.cacheId && typeof payload.content === 'string'
        ? decodeArticleChunkForOpenAI(encoded, payload.content) : null;
      if (!decoded) {
        showLlmFailure(entry, INVALID_RESPONSE);
        return;
      }
      for (const [j, { blockIndex }] of task.entries()) {
        const parts = translated.get(blockIndex);
        if (parts) parts.push(decoded[j]);
        else translated.set(blockIndex, [decoded[j]]);
      }
    }
    const blocks = entry.doc.blocks.map((_, blockIndex) => {
      const parts = translated.get(blockIndex);
      return parts ? mergeTranslatedParts(entry.cacheId, parts, splitSeparators.get(blockIndex) ?? []) : null;
    });
    finishTranslation(entry, run, blocks);
  }

  async function startTranslation(entry: ActiveArticle, tier: CacheTier): Promise<void> {
    if (!isCurrent(entry, sessionGeneration) || entry.inFlight) return;
    const base = { generation: sessionGeneration, aborted: false };
    const run: InFlight = tier === 'free'
      ? { ...base, tier, controller: new AbortController() }
      : { ...base, tier, activeRequestId: null };
    entry.inFlight = run;
    if (run.tier === 'llm') onPendingLlmChange();
    try {
      if (run.tier === 'free') await translateFree(entry, run);
      else await translateLlm(entry, run);
    } catch (error) {
      if (!isRunCurrent(entry, run)) return;
      warn('[x-auto-translate] article translation failed', {
        articleId: entry.doc.articleId,
        operation: run.tier === 'free' ? 'free_translate' : 'llm_translate',
        errorName: safeErrorName(error),
      });
      if (run.tier === 'free') {
        entry.needsOfflinePrewarm = false;
        entry.lastMissingOfflineLang = undefined;
        setStatus(entry, {
          kind: 'error', tier: 'free',
          message: formatErrorMessage({ code: 'CHROME_OFFLINE_ERROR', message: 'Offline translation failed' }),
        });
      } else {
        setStatus(entry, { kind: 'error', tier: 'llm', message: '长文翻译失败，请点击重试' });
      }
    } finally {
      if (active?.inFlight === run) {
        active.inFlight = null;
        if (entry.status.kind === 'loading') setStatus(entry, { kind: 'idle' });
        if (run.tier === 'llm') onPendingLlmChange();
      }
    }
  }

  function cancelPending(_reason: 'route_change' | 'stop' | 'pagehide' | 'document_change'): void {
    sessionGeneration += 1;
    const entry = active;
    if (entry?.cacheLookupState === 'pending') entry.cacheLookupState = 'interrupted';
    const run = entry?.inFlight;
    if (!entry || !run) return;
    run.aborted = true;
    entry.inFlight = null;
    if (run.tier === 'free') run.controller.abort();
    else if (run.activeRequestId !== null) {
      try {
        void sendMessage({ type: 'CANCEL_OPENAI_REQUEST', requestId: run.activeRequestId }).catch(() => {
          // The runtime may already have disconnected during teardown.
        });
      } catch {
        // The runtime may already have disconnected during teardown.
      }
    }
    if (entry.status.kind === 'loading') setStatus(entry, { kind: 'idle' });
    onPendingLlmChange();
  }

  function clearActive(): void {
    if (!active) return;
    cancelPending('document_change');
    restoreArticleBlocks(active.doc.readView);
    active.bar.remove();
    active = null;
  }

  function sync(routeKey: string, options?: { dirty?: boolean }): void {
    if (!isActive()) return;
    currentRouteKey = routeKey;
    if (options?.dirty === false && routeKey === lastSyncedRouteKey) {
      if (active?.doc.readView.isConnected && active.bar.element.isConnected) {
        resumeInterruptedCacheLookup(active);
        return;
      }
      if (!active && skippedReadView?.isConnected) return;
    }

    lastSyncedRouteKey = routeKey;
    skippedReadView = null;
    let next: ArticleDocument | null = null;
    for (const readView of doc.querySelectorAll<HTMLElement>(ARTICLE_READ_VIEW_SELECTOR)) {
      next = extractArticleDocument(readView, routeKey, doc);
      if (next) break;
      skippedReadView ??= readView;
    }
    if (next && active?.bar.element.isConnected && sameArticle(active.doc, next)) {
      resumeInterruptedCacheLookup(active);
      return;
    }
    clearActive();
    if (!next) return;

    const free = () => { void startTranslation(entry, 'free'); };
    const llm = () => { void startTranslation(entry, 'llm'); };
    const bar = mountArticleControlBar(next.articleId, next.richView, {
      onFreeClick: free, onFreeRetry: free, onLlmClick: llm, onLlmRetry: llm,
      onToggleView: () => {
        if (!isCurrent(entry, sessionGeneration) || entry.renderedTier === null) return;
        entry.showingTranslated = !entry.showingTranslated;
        setArticleViewMode(entry.doc.blocks, entry.showingTranslated);
        entry.bar.update(entry);
      },
    });
    if (!bar) return;
    const entry: ActiveArticle = {
      doc: next, cacheId: makeArticleCacheId(next.articleId), bar, inFlight: null, cacheLookupState: 'pending',
      needsOfflinePrewarm: false, renderedTier: null, showingTranslated: false, status: { kind: 'idle' },
    };
    active = entry;
    sessionGeneration += 1;
    void showCachedArticle(entry, sessionGeneration);
  }

  return {
    sync,
    cancelPending,
    handleRouteChange(nextRouteKey: string, _prevRouteKey: string): void {
      cancelPending('route_change');
      currentRouteKey = nextRouteKey;
      if (!isSkippedPathname(nextRouteKey) && active && !active.doc.readView.isConnected) clearActive();
    },
    stop(): void {
      cancelPending('stop');
      removeAllArticleUi(doc);
      active = null;
      skippedReadView = null;
      lastSyncedRouteKey = null;
    },
    hasPendingLlm: () => active?.inFlight?.tier === 'llm',
  };
}
