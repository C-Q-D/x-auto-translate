import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import {
  applyArticleTranslations,
  mountArticleControlBar,
  removeAllArticleUi,
  restoreArticleBlocks,
  setArticleViewMode,
} from '../src/content/article-renderer.ts';
import type {
  ArticleBarCallbacks,
  ArticleBarStatus,
  ArticleBarViewState,
  ArticleBlockMountTarget,
  ArticleControlBarHandle,
  ArticleMountMode,
} from '../src/content/article-renderer.ts';
import { mountTranslation, restoreAllTranslations } from '../src/content/renderer.ts';
import type { TranslatedPost } from '../src/shared/errors.ts';

const ARTICLE_FIXTURE = readFileSync(
  new URL('./fixtures/x-dom/x-article-reader-full.html', import.meta.url),
  'utf8',
);
const RENDERER_SOURCE = readFileSync(
  new URL('../src/content/article-renderer.ts', import.meta.url),
  'utf8',
);
const ARTICLE_ID = '1000000000000000011';
const ARTICLE_CACHE_ID = `article:${ARTICLE_ID}`;

function parseArticleFixture(): {
  document: Document;
  readView: HTMLElement;
  richView: HTMLElement;
  EventCtor: typeof Event;
} {
  const { document, Event: EventCtor } = parseHTML(`<!doctype html><html><body>${ARTICLE_FIXTURE}</body></html>`);
  const readView = document.querySelector<HTMLElement>('[data-testid="twitterArticleReadView"]');
  const richView = document.querySelector<HTMLElement>('[data-testid="twitterArticleRichTextView"]');
  assert.ok(readView, 'twitterArticleReadView should exist in fixture');
  assert.ok(richView, 'twitterArticleRichTextView should exist in fixture');
  return { document, readView, richView, EventCtor };
}

function makeTranslatedPost(text: string, tweetId = ARTICLE_CACHE_ID): TranslatedPost {
  return {
    tweetId,
    text,
    entities: {
      urls: [],
      userMentions: [],
      hashtags: [],
    },
  };
}

function makeCallbacks(): {
  callbacks: ArticleBarCallbacks;
  counts: Record<'free' | 'llm' | 'freeRetry' | 'llmRetry' | 'toggle', number>;
} {
  const counts = {
    free: 0,
    llm: 0,
    freeRetry: 0,
    llmRetry: 0,
    toggle: 0,
  };
  return {
    counts,
    callbacks: {
      onFreeClick: () => {
        counts.free += 1;
      },
      onLlmClick: () => {
        counts.llm += 1;
      },
      onFreeRetry: () => {
        counts.freeRetry += 1;
      },
      onLlmRetry: () => {
        counts.llmRetry += 1;
      },
      onToggleView: () => {
        counts.toggle += 1;
      },
    },
  };
}

function dispatchCancelableClick(target: Element, EventCtor: typeof Event): Event {
  const event = new EventCtor('click', { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function makeTarget(
  blockEl: HTMLElement,
  sourceEl: HTMLElement,
  mountMode: ArticleMountMode,
  options?: { isWholeBlockBold?: boolean; isTitle?: boolean },
): ArticleBlockMountTarget {
  return {
    blockEl,
    sourceEl,
    mountMode,
    isWholeBlockBold: options?.isWholeBlockBold ?? false,
    isTitle: options?.isTitle ?? false,
  };
}

test('article-renderer source satisfies DOM, selector, attribute isolation, and resource redlines', () => {
  assert.equal(RENDERER_SOURCE.includes('innerHTML'), false, 'must not use innerHTML');
  assert.equal(RENDERER_SOURCE.includes(':scope >'), false, 'must not use :scope > selector');
  assert.equal(/https?:\/\//i.test(RENDERER_SOURCE), false, 'must not contain external http(s) URLs');
  assert.equal(RENDERER_SOURCE.includes('data-xat-root'), false, 'must not reuse data-xat-root');
  assert.equal(RENDERER_SOURCE.includes('data-xat-hidden'), false, 'must not reuse data-xat-hidden');
  assert.equal(RENDERER_SOURCE.includes('data-xat-prev-display'), false, 'must not reuse data-xat-prev-display');
  assert.equal(RENDERER_SOURCE.includes('OpenAIError'), false, 'must not import unused OpenAIError');
  assert.equal(RENDERER_SOURCE.includes('StructuredError'), false, 'must not import unused StructuredError');
});

test('mountArticleControlBar handles detached richView, mounts above richView, replaces duplicate, and removes cleanly', () => {
  const { document, readView, richView } = parseArticleFixture();
  const { callbacks } = makeCallbacks();

  const detachedRichView = document.createElement('div');
  assert.equal(mountArticleControlBar(ARTICLE_ID, detachedRichView, callbacks), null);

  const first: ArticleControlBarHandle | null = mountArticleControlBar(ARTICLE_ID, richView, callbacks);
  assert.ok(first);
  assert.equal(richView.previousElementSibling, first.element);
  assert.equal(first.element.getAttribute('data-xat-article-bar'), ARTICLE_ID);
  assert.equal(first.element.getAttribute('role'), 'region');
  assert.equal(first.element.getAttribute('aria-label'), '长文翻译');
  assert.equal(first.element.hasAttribute('data-xat-article-tier'), false);
  assert.equal(first.element.style.color, 'inherit');
  assert.equal(first.element.style.border, '1px solid rgba(113, 118, 123, 0.35)');

  const freeBtn = first.element.querySelector<HTMLButtonElement>('[data-xat-article-free="true"]');
  const llmBtn = first.element.querySelector<HTMLButtonElement>('[data-xat-article-llm="true"]');
  assert.ok(freeBtn);
  assert.ok(llmBtn);
  assert.equal(freeBtn.type, 'button');
  assert.equal(llmBtn.type, 'button');
  assert.equal(freeBtn.textContent, '免费翻译');
  assert.equal(llmBtn.textContent, '大模型翻译');
  assert.equal(freeBtn.disabled, false);
  assert.equal(llmBtn.disabled, false);
  assert.equal(freeBtn.style.color, 'rgb(29, 155, 240)');
  assert.equal(llmBtn.style.color, 'rgb(29, 155, 240)');

  assert.equal(first.element.querySelector('[data-xat-article-toggle]'), null);
  assert.equal(first.element.querySelector('[data-xat-article-badge]'), null);
  assert.equal(first.element.querySelector('[data-xat-article-status]'), null);
  assert.equal(first.element.querySelector('a'), null);
  assert.equal(first.element.querySelector('img'), null);
  assert.equal(/https?:\/\//i.test(first.element.outerHTML), false);

  const second = mountArticleControlBar('2000000000000000022', richView, callbacks);
  assert.ok(second);
  assert.notEqual(second.element, first.element);
  assert.equal(first.element.isConnected, false);
  assert.equal(richView.previousElementSibling, second.element);
  assert.equal(readView.querySelectorAll('[data-xat-article-bar]').length, 1);
  assert.equal(second.element.getAttribute('data-xat-article-bar'), '2000000000000000022');

  second.remove();
  assert.equal(second.element.isConnected, false);
  assert.equal(readView.querySelectorAll('[data-xat-article-bar]').length, 0);
});

test('mountArticleControlBar transitions through idle, loading, hint, error, and dual retry states with event isolation', () => {
  const { readView, richView, EventCtor } = parseArticleFixture();
  const { callbacks, counts } = makeCallbacks();
  const handle = mountArticleControlBar(ARTICLE_ID, richView, callbacks);
  assert.ok(handle);

  let parentClickCount = 0;
  readView.addEventListener('click', () => {
    parentClickCount += 1;
  });

  const bar = handle.element;
  const freeBtn = bar.querySelector<HTMLButtonElement>('[data-xat-article-free="true"]');
  const llmBtn = bar.querySelector<HTMLButtonElement>('[data-xat-article-llm="true"]');
  assert.ok(freeBtn && llmBtn);

  const freeClickEvent = dispatchCancelableClick(freeBtn, EventCtor);
  assert.equal(freeClickEvent.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.free, 1);

  const llmClickEvent = dispatchCancelableClick(llmBtn, EventCtor);
  assert.equal(llmClickEvent.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.llm, 1);

  // Loading (free) without rendered tier
  const freeLoading: ArticleBarStatus = { kind: 'loading', tier: 'free', current: 1, total: 30 };
  const loadingState: ArticleBarViewState = {
    renderedTier: null,
    showingTranslated: false,
    status: freeLoading,
  };
  handle.update(loadingState);
  assert.equal(freeBtn.disabled, true);
  assert.equal(llmBtn.disabled, true);
  assert.equal(freeBtn.style.opacity, '0.5');
  assert.equal(llmBtn.style.opacity, '0.5');
  assert.equal(freeBtn.style.cursor, 'default');
  assert.equal(llmBtn.style.cursor, 'default');
  assert.equal(bar.querySelector('[data-xat-article-toggle]'), null);
  assert.equal(bar.querySelector('[data-xat-article-badge]'), null);

  const statusRow1 = bar.querySelector<HTMLElement>('[data-xat-article-status="loading"]');
  assert.ok(statusRow1);
  assert.equal(statusRow1.getAttribute('role'), 'status');
  assert.equal(statusRow1.getAttribute('aria-live'), 'polite');
  const msg1 = statusRow1.querySelector<HTMLElement>('[data-xat-article-message="true"]');
  assert.ok(msg1);
  assert.equal(msg1.textContent, '免费翻译中 1/30…');
  assert.equal(msg1.style.color, 'rgb(113, 118, 123)');
  assert.equal(freeBtn.textContent, '免费翻译');
  assert.equal(llmBtn.textContent, '大模型翻译');

  // Updating loading progress keeps the same statusRow and message element in place
  handle.update({
    renderedTier: null,
    showingTranslated: false,
    status: { kind: 'loading', tier: 'free', current: 2, total: 30 },
  });
  assert.equal(bar.querySelector('[data-xat-article-status="loading"]'), statusRow1);
  assert.equal(statusRow1.querySelector('[data-xat-article-message="true"]'), msg1);
  assert.equal(msg1.textContent, '免费翻译中 2/30…');

  // Verify disabled buttons do not invoke callbacks even when clicked directly in linkedom
  const disabledClick = dispatchCancelableClick(freeBtn, EventCtor);
  assert.equal(disabledClick.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.free, 1);

  // Rendered free tier, idle, showing translated -> toggle to original
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'idle' },
  });
  assert.equal(bar.getAttribute('data-xat-article-tier'), 'free');
  assert.equal(bar.querySelector('[data-xat-article-status]'), null);
  assert.equal(freeBtn.disabled, false);
  assert.equal(llmBtn.disabled, false);
  assert.equal(freeBtn.style.opacity, '');
  assert.equal(freeBtn.style.cursor, 'pointer');

  const toggleBtn = bar.querySelector<HTMLButtonElement>('[data-xat-article-toggle="true"]');
  const badgeEl = bar.querySelector<HTMLElement>('[data-xat-article-badge="true"]');
  assert.ok(toggleBtn && badgeEl);
  assert.equal(toggleBtn.type, 'button');
  assert.equal(toggleBtn.disabled, false);
  assert.equal(toggleBtn.textContent, '看原文');
  assert.equal(badgeEl.textContent, '已译（离线）');

  const toggleEvent = dispatchCancelableClick(toggleBtn, EventCtor);
  assert.equal(toggleEvent.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.toggle, 1);

  // Rendered free tier, showing original, while LLM translation is loading
  handle.update({
    renderedTier: 'free',
    showingTranslated: false,
    status: { kind: 'loading', tier: 'llm', current: 2, total: 5 },
  });
  assert.equal(freeBtn.disabled, true);
  assert.equal(llmBtn.disabled, true);
  assert.equal(toggleBtn.disabled, false);
  assert.equal(toggleBtn.textContent, '看译文');
  const llmLoadingRow = bar.querySelector<HTMLElement>('[data-xat-article-status="loading"]');
  assert.ok(llmLoadingRow);
  const llmLoadingMsg = llmLoadingRow.querySelector<HTMLElement>('[data-xat-article-message="true"]');
  assert.equal(llmLoadingMsg?.textContent, '大模型翻译中 2/5…');
  dispatchCancelableClick(toggleBtn, EventCtor);
  assert.equal(counts.toggle, 2);

  // Toggling view while loading preserves the existing statusRow node
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'loading', tier: 'llm', current: 2, total: 5 },
  });
  assert.equal(toggleBtn.textContent, '看原文');
  assert.equal(bar.querySelector('[data-xat-article-status="loading"]'), llmLoadingRow);

  // Hint state (replaces loading statusRow because kind changed)
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'hint', message: '未配置模型，请点击扩展图标完成配置' },
  });
  assert.equal(freeBtn.disabled, false);
  assert.equal(llmBtn.disabled, false);
  const hintRow = bar.querySelector<HTMLElement>('[data-xat-article-status="hint"]');
  assert.ok(hintRow);
  assert.notEqual(hintRow, llmLoadingRow);
  const hintMsg = hintRow.querySelector<HTMLElement>('[data-xat-article-message="true"]');
  assert.equal(hintMsg?.textContent, '未配置模型，请点击扩展图标完成配置');
  assert.equal(hintMsg?.style.color, 'rgb(113, 118, 123)');
  assert.equal(hintRow.querySelector('button'), null);

  // Same-kind hint updates message in place
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'hint', message: '尚未授权该模型域名，请打开扩展面板完成授权' },
  });
  assert.equal(bar.querySelector('[data-xat-article-status="hint"]'), hintRow);
  assert.equal(hintMsg?.textContent, '尚未授权该模型域名，请打开扩展面板完成授权');

  // Error state (free retry)
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'error', tier: 'free', message: '离线语言包未下载，点重试下载' },
  });
  assert.equal(freeBtn.disabled, false);
  assert.equal(llmBtn.disabled, false);
  const freeErrRow = bar.querySelector<HTMLElement>('[data-xat-article-status="error"]');
  assert.ok(freeErrRow);
  assert.notEqual(freeErrRow, hintRow);
  const freeErrMsg = freeErrRow.querySelector<HTMLElement>('[data-xat-article-message="true"]');
  assert.equal(freeErrMsg?.textContent, '离线语言包未下载，点重试下载');
  assert.equal(freeErrMsg?.style.color, 'rgb(244, 33, 46)');
  const freeRetryBtn = freeErrRow.querySelector<HTMLButtonElement>('[data-xat-article-free-retry="true"]');
  assert.ok(freeRetryBtn);
  assert.equal(freeRetryBtn.textContent, '重试');
  assert.equal(freeErrRow.querySelector('[data-xat-article-llm-retry]'), null);

  // Same-tier error updates message in place without rebuilding row or retry button
  handle.update({
    renderedTier: 'free',
    showingTranslated: true,
    status: { kind: 'error', tier: 'free', message: '离线翻译失败' },
  });
  assert.equal(bar.querySelector('[data-xat-article-status="error"]'), freeErrRow);
  assert.equal(freeErrRow.querySelector('[data-xat-article-free-retry="true"]'), freeRetryBtn);
  assert.equal(freeErrMsg?.textContent, '离线翻译失败');

  const freeRetryEvent = dispatchCancelableClick(freeRetryBtn, EventCtor);
  assert.equal(freeRetryEvent.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.freeRetry, 1);
  assert.equal(counts.llmRetry, 0);

  // Error state (llm retry) replaces statusRow because retry tier changed + rendered llm tier badge
  handle.update({
    renderedTier: 'llm',
    showingTranslated: true,
    status: { kind: 'error', tier: 'llm', message: '请求超时，请重试' },
  });
  assert.equal(bar.getAttribute('data-xat-article-tier'), 'llm');
  assert.equal(badgeEl.textContent, '已译（大模型）');
  assert.equal(freeBtn.disabled, false);
  assert.equal(llmBtn.disabled, false);
  const llmErrRow = bar.querySelector<HTMLElement>('[data-xat-article-status="error"]');
  assert.ok(llmErrRow);
  assert.notEqual(llmErrRow, freeErrRow);
  const llmRetryBtn = llmErrRow.querySelector<HTMLButtonElement>('[data-xat-article-llm-retry="true"]');
  assert.ok(llmRetryBtn);
  assert.equal(llmRetryBtn.textContent, '重试');
  assert.equal(llmErrRow.querySelector('[data-xat-article-free-retry]'), null);

  const llmRetryEvent = dispatchCancelableClick(llmRetryBtn, EventCtor);
  assert.equal(llmRetryEvent.defaultPrevented, true);
  assert.equal(parentClickCount, 0);
  assert.equal(counts.llmRetry, 1);
  assert.equal(counts.freeRetry, 1);

  // Resetting renderedTier to null removes tier attribute, toggle, and badge
  handle.update({
    renderedTier: null,
    showingTranslated: false,
    status: { kind: 'idle' },
  });
  assert.equal(bar.hasAttribute('data-xat-article-tier'), false);
  assert.equal(bar.querySelector('[data-xat-article-toggle]'), null);
  assert.equal(bar.querySelector('[data-xat-article-badge]'), null);
  assert.equal(bar.querySelector('[data-xat-article-status]'), null);
  assert.equal(bar.querySelector('a'), null);
  assert.equal(bar.querySelector('img'), null);
});

test('applyArticleTranslations validates length and detached targets before any DOM mutation', () => {
  const { document, richView } = parseArticleFixture();
  const firstBlock = richView.querySelector<HTMLElement>('[data-block="true"]');
  assert.ok(firstBlock);
  const firstSource = firstBlock.firstElementChild as HTMLElement;
  assert.ok(firstSource);

  // Empty arrays are a no-op
  applyArticleTranslations([], []);

  // Length mismatch throws RangeError with zero DOM mutation
  const snapshotBefore = richView.innerHTML;
  assert.throws(
    () => applyArticleTranslations([makeTarget(firstBlock, firstSource, 'inner')], []),
    RangeError,
  );
  assert.equal(richView.innerHTML, snapshotBefore);

  // Detached non-null target throws exact Error and does not touch earlier valid targets
  const detachedBlock = document.createElement('div');
  const detachedSource = document.createElement('div');
  detachedSource.textContent = 'Detached block';
  assert.throws(
    () =>
      applyArticleTranslations(
        [
          makeTarget(firstBlock, firstSource, 'inner'),
          makeTarget(detachedBlock, detachedSource, 'sibling'),
        ],
        [makeTranslatedPost('第一段译文'), makeTranslatedPost('游离段译文')],
      ),
    (err: unknown) => err instanceof Error && err.message === 'Cannot mount article block on detached element',
  );
  assert.equal(firstSource.hasAttribute('data-xat-article-hidden'), false);
  assert.equal(firstSource.style.display, '');
  assert.equal(richView.querySelectorAll('[data-xat-article-block-body]').length, 0);

  // Detached null (skipped) target does not throw
  applyArticleTranslations(
    [
      makeTarget(firstBlock, firstSource, 'inner'),
      makeTarget(detachedBlock, detachedSource, 'sibling'),
    ],
    [makeTranslatedPost('第一段译文'), null],
  );
  assert.equal(richView.querySelectorAll('[data-xat-article-block-body="true"]').length, 1);
  assert.equal(firstSource.style.display, 'none');
});

test('applyArticleTranslations handles inner mode on real X Article fixture including bold, links, media section, and skipped blocks', () => {
  const { readView, richView } = parseArticleFixture();
  const titleEl = readView.querySelector<HTMLElement>('[data-testid="twitter-article-title"]');
  const introBlock = richView.querySelector<HTMLElement>('[data-offset-key="ao0fl-0-0"][data-block="true"]');
  const boldHeadingBlock = richView.querySelector<HTMLElement>('[data-offset-key="7sogf-0-0"][data-block="true"]');
  const linkParaBlock = richView.querySelector<HTMLElement>('[data-offset-key="f7ns0-0-0"][data-block="true"]');
  const dividerBlock = richView.querySelector<HTMLElement>('[data-offset-key="dq2lv-0-0"][data-block="true"]');
  const pureLinkLi = richView.querySelector<HTMLElement>('li[data-offset-key="cacfk-0-0"]');
  const captionBlock = richView.querySelector<HTMLElement>('.twitter-article-media-caption-id [data-block="true"]');
  const mediaSection = richView.querySelector<HTMLElement>('section[data-block="true"]');

  assert.ok(titleEl && introBlock && boldHeadingBlock && linkParaBlock && dividerBlock && pureLinkLi && captionBlock && mediaSection);

  const titleSource = titleEl.firstElementChild as HTMLElement;
  const introSource = introBlock.firstElementChild as HTMLElement;
  const boldSource = boldHeadingBlock.firstElementChild as HTMLElement;
  const linkSource = linkParaBlock.firstElementChild as HTMLElement;
  const dividerSource = dividerBlock.firstElementChild as HTMLElement;
  const pureLinkSource = pureLinkLi.firstElementChild as HTMLElement;
  const captionSource = captionBlock.firstElementChild as HTMLElement;

  introSource.style.display = 'flex';
  dividerSource.style.display = 'block';

  const targets: ArticleBlockMountTarget[] = [
    makeTarget(titleEl, titleSource, 'inner', { isTitle: true }),
    makeTarget(introBlock, introSource, 'inner'),
    makeTarget(boldHeadingBlock, boldSource, 'inner', { isWholeBlockBold: true }),
    makeTarget(linkParaBlock, linkSource, 'inner'),
    makeTarget(dividerBlock, dividerSource, 'inner'),
    makeTarget(pureLinkLi, pureLinkSource, 'inner'),
    makeTarget(captionBlock, captionSource, 'inner'),
  ];

  const translatedLinkText = '正如我在今年 YC 演讲中所强调的（transcript 和 video），Cursor 等应用负责编排调用：';
  applyArticleTranslations(targets, [
    makeTranslatedPost('2025 大语言模型年度回顾'),
    makeTranslatedPost('2025 年是大语言模型进展强劲的一年。'),
    makeTranslatedPost('1. 基于可验证奖励的强化学习（RLVR）'),
    makeTranslatedPost(translatedLinkText),
    null,
    null,
    makeTranslatedPost('人类智能：蓝色，AI 智能：红色。'),
  ]);

  // Bold block keeps font = inherit before fontWeight = bold
  const boldMount = boldSource.nextElementSibling as HTMLElement;
  assert.ok(boldMount);
  assert.equal(boldMount.getAttribute('data-xat-article-block-body'), 'true');
  assert.equal(boldMount.style.color, 'inherit');
  assert.equal(boldMount.style.fontWeight, 'bold');
  const boldStyleAttr = (boldMount.getAttribute('style') ?? '').toLowerCase();
  const fontPos = boldStyleAttr.indexOf('font:');
  const fontWeightPos = boldStyleAttr.indexOf('font-weight:');
  assert.ok(fontPos >= 0 && fontWeightPos > fontPos, `expected font before font-weight in "${boldStyleAttr}"`);

  // Non-bold block does not force bold
  const introMount = introSource.nextElementSibling as HTMLElement;
  assert.equal(introMount.style.color, 'inherit');
  assert.equal(introMount.style.fontWeight, '');
  assert.equal(introMount.style.display, '');
  assert.equal(introSource.getAttribute('data-xat-article-hidden'), 'true');
  assert.equal(introSource.getAttribute('data-xat-article-prev-display'), 'flex');
  assert.equal(introSource.style.display, 'none');

  // Protected links remain clickable with safe hrefs
  const linkMount = linkSource.nextElementSibling as HTMLElement;
  const hrefs = Array.from(linkMount.querySelectorAll('a')).map((a) => a.getAttribute('href'));
  assert.deepEqual(hrefs, ['https://example.com/articles/sample-talk', 'https://example.com/watch?v=sample']);

  // Media section image stays untouched and visible
  assert.equal(mediaSection.style.display, '');
  assert.ok(mediaSection.querySelector('img'));

  // Skipped blocks stay visible and untagged
  assert.equal(dividerSource.style.display, 'block');
  assert.equal(dividerSource.hasAttribute('data-xat-article-hidden'), false);
  assert.equal(dividerSource.nextElementSibling, null);
  assert.equal(pureLinkSource.style.display, '');
  assert.equal(pureLinkSource.hasAttribute('data-xat-article-hidden'), false);

  // Free -> LLM re-translation preserves original prev-display ('flex', not 'none')
  applyArticleTranslations(targets, [
    makeTranslatedPost('2025 年 LLM 年度回顾（大模型）'),
    makeTranslatedPost('2025 年是 LLM 强劲发展的一年（大模型）。'),
    makeTranslatedPost('1. 可验证奖励强化学习（大模型）'),
    makeTranslatedPost(translatedLinkText),
    null,
    null,
    makeTranslatedPost('人类智能为蓝，AI 智能为红（大模型）。'),
  ]);
  assert.equal(introSource.getAttribute('data-xat-article-prev-display'), 'flex');
  assert.equal(introSource.style.display, 'none');
  assert.match(introSource.nextElementSibling?.textContent ?? '', /大模型/);
  assert.equal(readView.querySelectorAll('[data-xat-article-block-body="true"]').length, 5);

  // setArticleViewMode toggles original/translated without hiding skipped blocks
  setArticleViewMode(targets, false);
  assert.equal(introSource.style.display, 'flex');
  assert.equal((introSource.nextElementSibling as HTMLElement).style.display, 'none');
  assert.equal(dividerSource.style.display, 'block');
  assert.equal(pureLinkSource.style.display, '');

  setArticleViewMode(targets, true);
  assert.equal(introSource.style.display, 'none');
  assert.equal((introSource.nextElementSibling as HTMLElement).style.display, '');
  assert.equal(dividerSource.style.display, 'block');
  assert.equal(pureLinkSource.style.display, '');

  // Passing null for a previously translated block removes its mount and restores prev-display
  applyArticleTranslations([targets[1]], [null]);
  assert.equal(introSource.nextElementSibling, null);
  assert.equal(introSource.style.display, 'flex');
  assert.equal(introSource.hasAttribute('data-xat-article-hidden'), false);
  assert.equal(introSource.hasAttribute('data-xat-article-prev-display'), false);
});

test('applyArticleTranslations sibling mode creates tag-matched wrappers without data-block and cleans only nextElementSibling', () => {
  const { document } = parseHTML(`<!doctype html><html><body>
    <div id="container">
      <h1 class="heading-one" data-block="true" data-editor="e1" id="orig-h1">Title One<span>!</span></h1>
      <h2 class="heading-two" data-block="true" data-offset-key="k2">Title Two</h2>
      <h3 class="heading-three" data-block="true">Title Three</h3>
      <blockquote class="quote-cls" data-block="true">A famous quote</blockquote>
      <div class="plain-div" data-block="true">Plain text block</div>
      <ol id="list">
        <li class="li-a" data-block="true" data-offset-key="li1">Item A</li>
        <li class="li-b" data-block="true" data-offset-key="li2">Item B</li>
        <li class="li-c" data-block="true" data-offset-key="li3">Item C</li>
      </ol>
    </div>
  </body></html>`);

  const h1 = document.querySelector<HTMLElement>('h1')!;
  const h2 = document.querySelector<HTMLElement>('h2')!;
  const h3 = document.querySelector<HTMLElement>('h3')!;
  const blockquote = document.querySelector<HTMLElement>('blockquote')!;
  const plainDiv = document.querySelector<HTMLElement>('.plain-div')!;
  const list = document.querySelector<HTMLElement>('#list')!;
  const liA = document.querySelector<HTMLElement>('.li-a')!;
  const liB = document.querySelector<HTMLElement>('.li-b')!;
  const liC = document.querySelector<HTMLElement>('.li-c')!;

  const targets = [h1, h2, h3, blockquote, plainDiv, liA, liB, liC].map((el) =>
    makeTarget(el, el, 'sibling'),
  );

  applyArticleTranslations(targets, [
    makeTranslatedPost('一级标题'),
    makeTranslatedPost('二级标题'),
    makeTranslatedPost('三级标题'),
    makeTranslatedPost('一句名言'),
    makeTranslatedPost('普通段落'),
    makeTranslatedPost('列表项 A'),
    null,
    makeTranslatedPost('列表项 C'),
  ]);

  const wrappedCases: Array<[HTMLElement, string, string]> = [
    [h1, 'h1', 'heading-one'],
    [h2, 'h2', 'heading-two'],
    [h3, 'h3', 'heading-three'],
    [blockquote, 'blockquote', 'quote-cls'],
    [liA, 'li', 'li-a'],
    [liC, 'li', 'li-c'],
  ];

  for (const [orig, expectedTag, expectedClass] of wrappedCases) {
    const mountEl = orig.nextElementSibling as HTMLElement;
    assert.ok(mountEl, `missing mountEl for ${expectedTag}`);
    assert.equal(mountEl.localName, expectedTag);
    assert.equal(mountEl.className, expectedClass);
    assert.equal(mountEl.getAttribute('data-xat-article-block-body'), 'true');
    assert.equal(mountEl.hasAttribute('data-block'), false);
    assert.equal(mountEl.hasAttribute('data-editor'), false);
    assert.equal(mountEl.hasAttribute('data-offset-key'), false);
    assert.equal(mountEl.hasAttribute('id'), false);
    const innerBody = mountEl.firstElementChild as HTMLElement;
    assert.ok(innerBody);
    assert.equal(innerBody.hasAttribute('data-xat-article-block-body'), false);
    assert.equal(innerBody.getAttribute('data-xat-body'), 'true');
  }

  // Non-wrapper tag (div) mounts bodyEl directly with data-xat-article-block-body="true"
  const divMount = plainDiv.nextElementSibling as HTMLElement;
  assert.equal(divMount.localName, 'div');
  assert.equal(divMount.getAttribute('data-xat-article-block-body'), 'true');
  assert.equal(divMount.getAttribute('data-xat-body'), 'true');

  // Re-translating only liA must NOT remove liC's sibling translation in the same <ol>
  applyArticleTranslations([makeTarget(liA, liA, 'sibling')], [makeTranslatedPost('列表项 A 新译文')]);
  assert.equal(list.querySelectorAll('[data-xat-article-block-body="true"]').length, 2);
  assert.match(liA.nextElementSibling?.textContent ?? '', /列表项 A 新译文/);
  assert.match(liC.nextElementSibling?.textContent ?? '', /列表项 C/);
  assert.equal(liB.style.display, '');
  assert.equal(liB.nextElementSibling, liC);

  // Applying with showTranslated = false keeps source visible and hides mountEl
  applyArticleTranslations([makeTarget(liB, liB, 'sibling')], [makeTranslatedPost('列表项 B')], false);
  assert.equal(liB.style.display, '');
  assert.equal(liB.getAttribute('data-xat-article-hidden'), 'true');
  assert.equal((liB.nextElementSibling as HTMLElement).style.display, 'none');

  setArticleViewMode([makeTarget(liB, liB, 'sibling')], true);
  assert.equal(liB.style.display, 'none');
  assert.equal((liB.nextElementSibling as HTMLElement).style.display, '');
});

test('applyArticleTranslations sibling mode wraps isTitle with className and inline color without copying data-testid or data-block', () => {
  const { document, readView } = parseArticleFixture();
  const titleEl = readView.querySelector<HTMLElement>('[data-testid="twitter-article-title"]');
  assert.ok(titleEl);
  // Append a second direct child & data-block to simulate multi-child title mounted in sibling mode
  const extraSpan = document.createElement('span');
  extraSpan.textContent = ' — Part 2';
  titleEl.appendChild(extraSpan);
  titleEl.setAttribute('data-block', 'true');

  const expectedClassName = titleEl.className;
  assert.ok(expectedClassName.length > 0);
  assert.equal(titleEl.style.color, 'rgb(231, 233, 234)');

  const target = makeTarget(titleEl, titleEl, 'sibling', { isTitle: true });
  applyArticleTranslations([target], [makeTranslatedPost('2025 大语言模型年度回顾 — 第二部分')]);

  const mountEl = titleEl.nextElementSibling as HTMLElement;
  assert.ok(mountEl);
  assert.equal(mountEl.localName, titleEl.localName);
  assert.equal(mountEl.className, expectedClassName);
  assert.equal(mountEl.style.color, 'rgb(231, 233, 234)');
  assert.equal(mountEl.getAttribute('data-xat-article-block-body'), 'true');
  assert.equal(mountEl.hasAttribute('data-testid'), false);
  assert.equal(mountEl.hasAttribute('data-block'), false);

  const innerBody = mountEl.firstElementChild as HTMLElement;
  assert.ok(innerBody);
  assert.equal(innerBody.hasAttribute('data-xat-article-block-body'), false);
  assert.equal(innerBody.getAttribute('data-xat-body'), 'true');
  assert.equal(innerBody.style.color, 'inherit');

  // Title without inline color does not synthesize an inline color style
  const plainTitle = document.createElement('div');
  plainTitle.className = 'article-title-no-color';
  plainTitle.setAttribute('data-testid', 'twitter-article-title');
  plainTitle.textContent = 'Plain Title';
  titleEl.parentElement!.appendChild(plainTitle);
  applyArticleTranslations(
    [makeTarget(plainTitle, plainTitle, 'sibling', { isTitle: true })],
    [makeTranslatedPost('无内联色标题')],
  );
  const plainMount = plainTitle.nextElementSibling as HTMLElement;
  assert.equal(plainMount.localName, 'div');
  assert.equal(plainMount.className, 'article-title-no-color');
  assert.equal(plainMount.style.color, '');
  assert.equal(plainMount.getAttribute('data-xat-article-block-body'), 'true');
  assert.equal(plainMount.hasAttribute('data-testid'), false);
});

test('restoreArticleBlocks and removeAllArticleUi leave zero article leftovers and stay isolated from tweet translations', () => {
  const { document, readView, richView } = parseArticleFixture();
  const { callbacks } = makeCallbacks();

  // Add a sibling comment tweet translated via tweet renderer
  const commentArticle = document.createElement('article');
  commentArticle.setAttribute('data-testid', 'tweet');
  const tweetTextEl = document.createElement('div');
  tweetTextEl.setAttribute('data-testid', 'tweetText');
  tweetTextEl.style.display = 'inline-block';
  tweetTextEl.textContent = 'Great article!';
  commentArticle.appendChild(tweetTextEl);
  document.body.appendChild(commentArticle);

  mountTranslation(tweetTextEl, makeTranslatedPost('很棒的文章！', '9000000000000000099'));
  assert.ok(commentArticle.querySelector('[data-xat-root="9000000000000000099"]'));
  assert.equal(tweetTextEl.getAttribute('data-xat-hidden'), 'true');
  assert.equal(tweetTextEl.style.display, 'none');

  // Mount article control bar and translate one block
  const bar = mountArticleControlBar(ARTICLE_ID, richView, callbacks);
  assert.ok(bar);
  const block = richView.querySelector<HTMLElement>('[data-block="true"]')!;
  const source = block.firstElementChild as HTMLElement;
  source.style.display = 'grid';
  applyArticleTranslations([makeTarget(block, source, 'inner')], [makeTranslatedPost('译文段落')]);

  // restoreArticleBlocks removes article blocks only, preserves bar and tweet translation
  restoreArticleBlocks(document);
  assert.equal(document.querySelectorAll('[data-xat-article-block-body]').length, 0);
  assert.equal(document.querySelectorAll('[data-xat-article-hidden]').length, 0);
  assert.equal(document.querySelectorAll('[data-xat-article-prev-display]').length, 0);
  assert.equal(source.style.display, 'grid');
  assert.equal(readView.querySelectorAll('[data-xat-article-bar]').length, 1);
  assert.ok(commentArticle.querySelector('[data-xat-root="9000000000000000099"]'));
  assert.equal(tweetTextEl.getAttribute('data-xat-hidden'), 'true');
  assert.equal(tweetTextEl.style.display, 'none');

  // Re-apply article translation, then verify tweet restoreAllTranslations does not affect article UI
  applyArticleTranslations([makeTarget(block, source, 'inner')], [makeTranslatedPost('再次译文')]);
  restoreAllTranslations(document);
  assert.equal(commentArticle.querySelector('[data-xat-root]'), null);
  assert.equal(tweetTextEl.style.display, 'inline-block');
  assert.equal(readView.querySelectorAll('[data-xat-article-bar]').length, 1);
  assert.equal(readView.querySelectorAll('[data-xat-article-block-body="true"]').length, 1);
  assert.equal(source.style.display, 'none');

  // Re-mount tweet translation and run removeAllArticleUi
  mountTranslation(tweetTextEl, makeTranslatedPost('很棒的文章！', '9000000000000000099'));
  removeAllArticleUi(document);
  assert.equal(document.querySelectorAll('[data-xat-article-bar]').length, 0);
  assert.equal(document.querySelectorAll('[data-xat-article-block-body]').length, 0);
  assert.equal(document.querySelectorAll('[data-xat-article-hidden]').length, 0);
  assert.equal(document.querySelectorAll('[data-xat-article-prev-display]').length, 0);
  assert.equal(source.style.display, 'grid');
  assert.ok(commentArticle.querySelector('[data-xat-root="9000000000000000099"]'));
  assert.equal(tweetTextEl.getAttribute('data-xat-hidden'), 'true');
  assert.equal(tweetTextEl.getAttribute('data-xat-prev-display'), 'inline-block');
  assert.equal(tweetTextEl.style.display, 'none');
});
