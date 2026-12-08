import type { CacheTier } from '../shared/cache.ts';
import type { TranslatedPost } from '../shared/errors.ts';
import { buildProtectedTranslationBody } from './format-guard.ts';

export type ArticleMountMode = 'inner' | 'sibling';

export interface ArticleBlockMountTarget {
  blockEl: HTMLElement;
  sourceEl: HTMLElement;
  mountMode: ArticleMountMode;
  isWholeBlockBold: boolean;
  isTitle: boolean;
}

export type ArticleBarStatus =
  | { kind: 'idle' }
  | { kind: 'loading'; tier: CacheTier; current: number; total: number }
  | { kind: 'hint'; message: string }
  | { kind: 'error'; tier: CacheTier; message: string };

export interface ArticleBarViewState {
  renderedTier: CacheTier | null;
  showingTranslated: boolean;
  status: ArticleBarStatus;
}

export interface ArticleBarCallbacks {
  onFreeClick: () => void;
  onLlmClick: () => void;
  onFreeRetry: () => void;
  onLlmRetry: () => void;
  onToggleView: () => void;
}

export interface ArticleControlBarHandle {
  readonly element: HTMLElement;
  update(state: ArticleBarViewState): void;
  remove(): void;
}

const PRIMARY_COLOR = 'rgb(29, 155, 240)';
const SECONDARY_COLOR = 'rgb(113, 118, 123)';
const ERROR_COLOR = 'rgb(244, 33, 46)';
const BORDER_STYLE = '1px solid rgba(113, 118, 123, 0.35)';

const ATTR_BAR = 'data-xat-article-bar';
const ATTR_TIER = 'data-xat-article-tier';
const ATTR_ACTIONS = 'data-xat-article-actions';
const ATTR_FREE = 'data-xat-article-free';
const ATTR_LLM = 'data-xat-article-llm';
const ATTR_TOGGLE = 'data-xat-article-toggle';
const ATTR_BADGE = 'data-xat-article-badge';
const ATTR_STATUS = 'data-xat-article-status';
const ATTR_MESSAGE = 'data-xat-article-message';
const ATTR_FREE_RETRY = 'data-xat-article-free-retry';
const ATTR_LLM_RETRY = 'data-xat-article-llm-retry';
const ATTR_BLOCK_BODY = 'data-xat-article-block-body';
const ATTR_HIDDEN = 'data-xat-article-hidden';
const ATTR_PREV_DISPLAY = 'data-xat-article-prev-display';

const SIBLING_WRAPPER_TAGS: ReadonlySet<string> = new Set(['li', 'h1', 'h2', 'h3', 'blockquote']);

function bindActionClick(button: HTMLButtonElement, onClick: () => void): void {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    if (button.disabled) return;
    onClick();
  });
}

function createPrimaryActionButton(
  doc: Document,
  label: string,
  dataAttr: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = doc.createElement('button');
  button.type = 'button';
  button.setAttribute(dataAttr, 'true');
  button.textContent = label;
  button.style.background = 'transparent';
  button.style.border = BORDER_STYLE;
  button.style.borderRadius = '9999px';
  button.style.padding = '4px 12px';
  button.style.cursor = 'pointer';
  button.style.fontSize = '13px';
  button.style.lineHeight = '1.3';
  button.style.fontWeight = '600';
  button.style.color = PRIMARY_COLOR;
  bindActionClick(button, onClick);
  return button;
}

function createInlineActionButton(
  doc: Document,
  label: string,
  dataAttr: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = doc.createElement('button');
  button.type = 'button';
  button.setAttribute(dataAttr, 'true');
  button.textContent = label;
  button.style.background = 'transparent';
  button.style.border = 'none';
  button.style.padding = '0';
  button.style.cursor = 'pointer';
  button.style.fontSize = '12px';
  button.style.lineHeight = '1.4';
  button.style.color = PRIMARY_COLOR;
  bindActionClick(button, onClick);
  return button;
}

function setButtonDisabled(button: HTMLButtonElement, disabled: boolean): void {
  button.disabled = disabled;
  button.style.opacity = disabled ? '0.5' : '';
  button.style.cursor = disabled ? 'default' : 'pointer';
}

function restoreHiddenSourceElement(el: HTMLElement): void {
  if (!el.hasAttribute(ATTR_HIDDEN)) return;
  el.style.display = el.getAttribute(ATTR_PREV_DISPLAY) ?? '';
  el.removeAttribute(ATTR_HIDDEN);
  el.removeAttribute(ATTR_PREV_DISPLAY);
}

export function mountArticleControlBar(
  articleId: string,
  richView: HTMLElement,
  callbacks: ArticleBarCallbacks,
): ArticleControlBarHandle | null {
  const parent = richView.parentElement;
  if (parent === null) return null;

  const doc = richView.ownerDocument;
  const bar = doc.createElement('div');
  bar.setAttribute(ATTR_BAR, articleId);
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '长文翻译');
  bar.style.display = 'flex';
  bar.style.flexDirection = 'column';
  bar.style.gap = '6px';
  bar.style.margin = '12px 0';
  bar.style.padding = '8px 12px';
  bar.style.border = BORDER_STYLE;
  bar.style.borderRadius = '12px';
  bar.style.background = 'transparent';
  bar.style.color = 'inherit';
  bar.style.fontSize = '13px';
  bar.style.lineHeight = '1.4';

  const actionsRow = doc.createElement('div');
  actionsRow.setAttribute(ATTR_ACTIONS, 'true');
  actionsRow.style.display = 'flex';
  actionsRow.style.alignItems = 'center';
  actionsRow.style.flexWrap = 'wrap';
  actionsRow.style.gap = '8px';

  const freeBtn = createPrimaryActionButton(doc, '免费翻译', ATTR_FREE, callbacks.onFreeClick);
  const llmBtn = createPrimaryActionButton(doc, '大模型翻译', ATTR_LLM, callbacks.onLlmClick);
  const toggleBtn = createInlineActionButton(doc, '看原文', ATTR_TOGGLE, callbacks.onToggleView);

  const badgeEl = doc.createElement('span');
  badgeEl.setAttribute(ATTR_BADGE, 'true');
  badgeEl.style.fontSize = '12px';
  badgeEl.style.color = SECONDARY_COLOR;

  actionsRow.append(freeBtn, llmBtn);
  bar.appendChild(actionsRow);

  let statusRow: HTMLElement | null = null;

  function update(state: ArticleBarViewState): void {
    if (state.renderedTier !== null) {
      bar.setAttribute(ATTR_TIER, state.renderedTier);
      toggleBtn.textContent = state.showingTranslated ? '看原文' : '看译文';
      toggleBtn.disabled = false;
      badgeEl.textContent = state.renderedTier === 'free' ? '已译（离线）' : '已译（大模型）';
      if (toggleBtn.parentElement !== actionsRow) {
        actionsRow.appendChild(toggleBtn);
      }
      if (badgeEl.parentElement !== actionsRow) {
        actionsRow.appendChild(badgeEl);
      }
    } else {
      bar.removeAttribute(ATTR_TIER);
      if (toggleBtn.parentElement !== null) {
        toggleBtn.remove();
      }
      if (badgeEl.parentElement !== null) {
        badgeEl.remove();
      }
    }

    const isLoading = state.status.kind === 'loading';
    setButtonDisabled(freeBtn, isLoading);
    setButtonDisabled(llmBtn, isLoading);

    if (state.status.kind === 'idle') {
      if (statusRow !== null) {
        statusRow.remove();
        statusRow = null;
      }
      return;
    }

    const messageText = state.status.kind === 'loading'
      ? `${state.status.tier === 'free' ? '免费翻译中' : '大模型翻译中'} ${state.status.current}/${state.status.total}…`
      : state.status.message;
    const retryAttr = state.status.kind === 'error'
      ? (state.status.tier === 'free' ? ATTR_FREE_RETRY : ATTR_LLM_RETRY)
      : null;

    if (
      statusRow !== null
      && statusRow.parentElement === bar
      && statusRow.getAttribute(ATTR_STATUS) === state.status.kind
      && (retryAttr === null || statusRow.querySelector(`[${retryAttr}="true"]`) !== null)
    ) {
      const existingMessage = statusRow.querySelector<HTMLElement>(`[${ATTR_MESSAGE}="true"]`);
      if (existingMessage !== null) {
        if (existingMessage.textContent !== messageText) {
          existingMessage.textContent = messageText;
        }
        return;
      }
    }

    const row = doc.createElement('div');
    row.setAttribute(ATTR_STATUS, state.status.kind);
    row.setAttribute('role', 'status');
    row.setAttribute('aria-live', 'polite');
    row.style.display = 'flex';
    row.style.alignItems = 'center';
    row.style.flexWrap = 'wrap';
    row.style.gap = '8px';
    row.style.fontSize = '12px';
    row.style.lineHeight = '1.4';

    const messageEl = doc.createElement('span');
    messageEl.setAttribute(ATTR_MESSAGE, 'true');
    messageEl.textContent = messageText;

    if (state.status.kind === 'loading' || state.status.kind === 'hint') {
      row.style.color = SECONDARY_COLOR;
      messageEl.style.color = SECONDARY_COLOR;
      row.appendChild(messageEl);
    } else {
      row.style.color = ERROR_COLOR;
      messageEl.style.color = ERROR_COLOR;
      const onRetry = state.status.tier === 'free' ? callbacks.onFreeRetry : callbacks.onLlmRetry;
      const retryBtn = createInlineActionButton(doc, '重试', retryAttr!, onRetry);
      row.append(messageEl, retryBtn);
    }

    if (statusRow !== null && statusRow.parentElement === bar) {
      statusRow.replaceWith(row);
    } else {
      if (statusRow !== null) {
        statusRow.remove();
      }
      bar.appendChild(row);
    }
    statusRow = row;
  }

  const existingBar = richView.previousElementSibling;
  if (existingBar?.hasAttribute(ATTR_BAR)) {
    existingBar.replaceWith(bar);
  } else {
    parent.insertBefore(bar, richView);
  }

  update({ renderedTier: null, showingTranslated: false, status: { kind: 'idle' } });

  return {
    element: bar,
    update,
    remove(): void {
      bar.remove();
    },
  };
}

export function applyArticleTranslations(
  targets: ReadonlyArray<ArticleBlockMountTarget>,
  translatedBlocks: ReadonlyArray<TranslatedPost | null>,
  showTranslated = true,
): void {
  if (targets.length !== translatedBlocks.length) {
    throw new RangeError(
      `Expected targets length (${targets.length}) to match translatedBlocks length (${translatedBlocks.length})`,
    );
  }

  for (let i = 0; i < targets.length; i += 1) {
    if (translatedBlocks[i] !== null && targets[i].sourceEl.parentElement === null) {
      throw new Error('Cannot mount article block on detached element');
    }
  }

  const constructed: Array<HTMLElement | null> = new Array<HTMLElement | null>(targets.length).fill(null);

  for (let i = 0; i < targets.length; i += 1) {
    const translated = translatedBlocks[i];
    if (translated === null) continue;

    const target = targets[i];
    const doc = target.sourceEl.ownerDocument;
    const bodyEl = buildProtectedTranslationBody(doc, target.sourceEl, translated);
    bodyEl.style.color = 'inherit';
    bodyEl.style.font = 'inherit';
    if (target.isWholeBlockBold) {
      bodyEl.style.fontWeight = 'bold';
    }

    const blockTag = (target.blockEl.localName || 'div').toLowerCase();
    let mountEl: HTMLElement;
    if (target.mountMode === 'sibling' && (SIBLING_WRAPPER_TAGS.has(blockTag) || target.isTitle)) {
      const wrapper = doc.createElement(blockTag);
      if (target.blockEl.className) {
        wrapper.className = target.blockEl.className;
      }
      if (target.isTitle && target.blockEl.style.color) {
        wrapper.style.color = target.blockEl.style.color;
      }
      wrapper.appendChild(bodyEl);
      mountEl = wrapper;
    } else {
      mountEl = bodyEl;
    }

    mountEl.setAttribute(ATTR_BLOCK_BODY, 'true');
    mountEl.style.display = showTranslated ? '' : 'none';
    constructed[i] = mountEl;
  }

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const mountEl = constructed[i];
    const prev = target.sourceEl.nextElementSibling;
    const existingMount = prev?.hasAttribute(ATTR_BLOCK_BODY) ? prev : null;

    if (mountEl === null) {
      if (existingMount !== null) {
        existingMount.remove();
      }
      restoreHiddenSourceElement(target.sourceEl);
      continue;
    }

    const parent = target.sourceEl.parentElement;
    if (parent === null) {
      throw new Error('Cannot mount article block on detached element');
    }

    if (existingMount !== null) {
      existingMount.replaceWith(mountEl);
    } else {
      parent.insertBefore(mountEl, target.sourceEl.nextSibling);
    }

    if (!target.sourceEl.hasAttribute(ATTR_HIDDEN)) {
      target.sourceEl.setAttribute(ATTR_PREV_DISPLAY, target.sourceEl.style.display || '');
      target.sourceEl.setAttribute(ATTR_HIDDEN, 'true');
    }

    target.sourceEl.style.display = showTranslated
      ? 'none'
      : (target.sourceEl.getAttribute(ATTR_PREV_DISPLAY) ?? '');
  }
}

export function setArticleViewMode(
  targets: ReadonlyArray<ArticleBlockMountTarget>,
  showTranslated: boolean,
): void {
  for (const target of targets) {
    const mountEl = target.sourceEl.nextElementSibling;
    if (!mountEl || !mountEl.hasAttribute(ATTR_BLOCK_BODY)) continue;
    const mountHtmlEl = mountEl as HTMLElement;
    if (showTranslated) {
      target.sourceEl.style.display = 'none';
      mountHtmlEl.style.display = '';
    } else {
      target.sourceEl.style.display = target.sourceEl.getAttribute(ATTR_PREV_DISPLAY) ?? '';
      mountHtmlEl.style.display = 'none';
    }
  }
}

export function restoreArticleBlocks(root: ParentNode = document): void {
  const injectedBlocks = Array.from(root.querySelectorAll(`[${ATTR_BLOCK_BODY}]`));
  for (const el of injectedBlocks) {
    el.remove();
  }

  const hiddenOriginals = Array.from(root.querySelectorAll(`[${ATTR_HIDDEN}="true"]`)) as HTMLElement[];
  for (const el of hiddenOriginals) {
    restoreHiddenSourceElement(el);
  }
}

export function removeAllArticleUi(root: ParentNode = document): void {
  const bars = Array.from(root.querySelectorAll(`[${ATTR_BAR}]`));
  for (const bar of bars) {
    bar.remove();
  }
  restoreArticleBlocks(root);
}
