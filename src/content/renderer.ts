import type { CacheTier } from '../shared/cache.ts';
import type { OpenAIError, StructuredError, TranslatedPost } from '../shared/errors.ts';
import { formatOpenAIErrorMessage } from '../shared/errors.ts';
import { buildProtectedTranslationBody } from './format-guard.ts';

export { sanitizeHref } from './format-guard.ts';

export interface MountTranslationOptions {
  tier?: CacheTier;
  onLlmRetranslate?: () => void;
}

export interface MountErrorStateOptions {
  onLlmRetranslate?: () => void;
}

export type LlmInlineStatus =
  | { kind: 'loading' }
  | { kind: 'hint'; message: string }
  | { kind: 'error'; message: string; onRetry: () => void };

const ERROR_MESSAGES: Record<StructuredError['code'], string> = {
  X_NATIVE_RATE_LIMITED: '翻译暂时受限',
  X_NATIVE_UNAVAILABLE: '暂无法获取 X 原生翻译',
  NETWORK_ERROR: '网络异常，翻译失败',
  INVALID_RESPONSE: '翻译结果异常',
  CHROME_OFFLINE_UNAVAILABLE: '离线翻译暂不可用',
  CHROME_OFFLINE_NEEDS_DOWNLOAD: '离线语言包未下载，点重试下载',
  CHROME_OFFLINE_DOWNLOADING: '离线语言包下载中，请稍后重试',
  CHROME_OFFLINE_ERROR: '离线翻译失败',
  CANCELLED: '',
};

export function formatErrorMessage(error: StructuredError): string {
  return ERROR_MESSAGES[error.code];
}

export function formatOpenAIInlineError(error: OpenAIError): { kind: 'hint' | 'error'; message: string } {
  if (error.code === 'OPENAI_NOT_CONFIGURED') {
    return { kind: 'hint', message: '未配置模型，请点击扩展图标完成配置' };
  }
  if (error.code === 'OPENAI_PERMISSION_DENIED') {
    return { kind: 'hint', message: '尚未授权该模型域名，请打开扩展面板点「测试连接」完成授权' };
  }
  return {
    kind: 'error',
    message: formatOpenAIErrorMessage(
      error.code,
      error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : undefined,
    ),
  };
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
  button.style.color = 'rgb(29, 155, 240)';
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    onClick();
  });
  return button;
}

const LLM_ACTION_BUTTON_SELECTOR = '[data-xat-llm-retranslate="true"], [data-xat-retry="true"]';
const LLM_STATUS_SELECTOR = '[data-xat-llm-status]';
const LLM_LOADING_STATUS_SELECTOR = '[data-xat-root] [data-xat-llm-status="loading"]';

function setLlmActionButtonsDisabled(root: Element, disabled: boolean): void {
  const buttons = Array.from(root.querySelectorAll(LLM_ACTION_BUTTON_SELECTOR)) as HTMLButtonElement[];
  for (const button of buttons) {
    button.disabled = disabled;
    button.style.opacity = disabled ? '0.5' : '';
    button.style.cursor = disabled ? 'default' : 'pointer';
  }
}

function createRoot(textEl: HTMLElement, tweetId: string, state: 'translated' | 'loading' | 'failed'): HTMLElement {
  const root = textEl.ownerDocument.createElement('div');
  root.setAttribute('data-xat-root', tweetId);
  root.setAttribute('data-xat-state', state);
  root.style.marginTop = '2px';
  if (state !== 'translated') {
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.style.fontSize = '12px';
  }
  return root;
}

function replaceRoot(textEl: HTMLElement, root: HTMLElement): HTMLElement {
  const parent = textEl.parentElement;
  if (!parent) throw new Error('Cannot mount translation on detached element');

  const existing = textEl.nextElementSibling;
  if (existing?.hasAttribute('data-xat-root')) {
    existing.replaceWith(root);
  } else {
    parent.insertBefore(root, textEl.nextSibling);
  }
  return root;
}

export function mountLoadingState(textEl: HTMLElement, tweetId: string): HTMLElement {
  const root = createRoot(textEl, tweetId, 'loading');
  root.style.color = 'rgb(113, 118, 123)';
  const status = textEl.ownerDocument.createElement('span');
  status.setAttribute('data-xat-status', 'loading');
  status.textContent = '翻译中…';
  root.appendChild(status);
  return replaceRoot(textEl, root);
}

export function mountErrorState(
  textEl: HTMLElement,
  tweetId: string,
  error: StructuredError,
  onRetry: () => void,
  options?: MountErrorStateOptions,
): HTMLElement {
  const doc = textEl.ownerDocument;
  const root = createRoot(textEl, tweetId, 'failed');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.alignItems = 'flex-start';
  root.style.gap = '2px';

  const failedRow = doc.createElement('div');
  failedRow.setAttribute('data-xat-failed-row', 'true');
  failedRow.style.display = 'flex';
  failedRow.style.alignItems = 'center';
  failedRow.style.gap = '8px';
  failedRow.style.flexWrap = 'wrap';

  const status = doc.createElement('span');
  status.setAttribute('data-xat-status', 'failed');
  status.style.color = 'rgb(244, 33, 46)';
  status.textContent = formatErrorMessage(error);
  const retry = createInlineActionButton(doc, '重试', 'data-xat-retry', onRetry);
  failedRow.append(status, retry);
  if (options?.onLlmRetranslate) {
    failedRow.appendChild(
      createInlineActionButton(doc, '大模型重翻', 'data-xat-llm-retranslate', options.onLlmRetranslate),
    );
  }
  root.appendChild(failedRow);
  return replaceRoot(textEl, root);
}

const LOADING_SELECTOR = '[data-xat-root][data-xat-state="loading"]';

export function clearLoadingState(textEl: HTMLElement): void {
  const sibling = textEl.nextElementSibling;
  if (sibling?.matches(LOADING_SELECTOR)) sibling.remove();
}

export function clearAllLoadingStates(root: ParentNode = document): void {
  for (const loading of root.querySelectorAll(LOADING_SELECTOR)) loading.remove();
}

export function mountTranslation(
  textEl: HTMLElement,
  translated: TranslatedPost,
  options?: MountTranslationOptions,
): HTMLElement {
  const doc = textEl.ownerDocument;
  const root = createRoot(textEl, translated.tweetId, 'translated');
  root.setAttribute('data-xat-tier', options?.tier ?? 'free');
  const bodyEl = buildProtectedTranslationBody(doc, textEl, translated);
  root.appendChild(bodyEl);

  const controls = doc.createElement('div');
  controls.setAttribute('data-xat-controls', 'true');
  controls.style.marginTop = '4px';
  controls.style.marginBottom = '6px';
  controls.style.display = 'flex';
  controls.style.alignItems = 'center';
  controls.style.gap = '8px';

  const toggleBtn = doc.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('data-xat-toggle', 'true');
  toggleBtn.textContent = '看原文';
  toggleBtn.style.background = 'transparent';
  toggleBtn.style.border = 'none';
  toggleBtn.style.padding = '0';
  toggleBtn.style.cursor = 'pointer';
  toggleBtn.style.fontSize = '12px';
  toggleBtn.style.color = 'rgb(29, 155, 240)';

  let showingTranslated = true;
  toggleBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    showingTranslated = !showingTranslated;
    if (showingTranslated) {
      textEl.style.display = 'none';
      bodyEl.style.display = '';
      toggleBtn.textContent = '看原文';
    } else {
      textEl.style.display = textEl.getAttribute('data-xat-prev-display') ?? '';
      bodyEl.style.display = 'none';
      toggleBtn.textContent = '看译文';
    }
  });

  controls.appendChild(toggleBtn);
  if (options?.onLlmRetranslate) {
    controls.appendChild(
      createInlineActionButton(doc, '大模型重翻', 'data-xat-llm-retranslate', options.onLlmRetranslate),
    );
  }
  root.appendChild(controls);

  replaceRoot(textEl, root);
  if (!textEl.hasAttribute('data-xat-hidden')) {
    textEl.setAttribute('data-xat-prev-display', textEl.style.display || '');
    textEl.setAttribute('data-xat-hidden', 'true');
  }
  textEl.style.display = 'none';

  return root;
}

export function setLlmInlineStatus(
  textEl: HTMLElement,
  tweetId: string,
  status: LlmInlineStatus,
): HTMLElement | null {
  const sibling = textEl.nextElementSibling;
  if (!sibling || sibling.getAttribute('data-xat-root') !== tweetId) return null;
  const state = sibling.getAttribute('data-xat-state');
  if (state !== 'translated' && state !== 'failed') return null;

  for (const existing of Array.from(sibling.querySelectorAll(LLM_STATUS_SELECTOR))) {
    existing.remove();
  }

  const doc = textEl.ownerDocument;
  const row = doc.createElement('div');
  row.setAttribute('data-xat-llm-status', status.kind);
  row.setAttribute('role', 'status');
  row.setAttribute('aria-live', 'polite');
  row.style.fontSize = '12px';
  row.style.display = 'flex';
  row.style.alignItems = 'center';
  row.style.gap = '8px';
  row.style.flexWrap = 'wrap';
  row.style.marginTop = '2px';

  const messageEl = doc.createElement('span');
  messageEl.setAttribute('data-xat-llm-message', 'true');

  if (status.kind === 'loading') {
    const color = 'rgb(113, 118, 123)';
    row.style.color = color;
    messageEl.style.color = color;
    messageEl.textContent = '大模型翻译中…';
    row.appendChild(messageEl);
    setLlmActionButtonsDisabled(sibling, true);
  } else if (status.kind === 'hint') {
    const color = 'rgb(113, 118, 123)';
    row.style.color = color;
    messageEl.style.color = color;
    messageEl.textContent = status.message;
    row.appendChild(messageEl);
    setLlmActionButtonsDisabled(sibling, false);
  } else {
    const color = 'rgb(244, 33, 46)';
    row.style.color = color;
    messageEl.style.color = color;
    messageEl.textContent = status.message;
    const retryBtn = createInlineActionButton(doc, '重试', 'data-xat-llm-retry', status.onRetry);
    row.append(messageEl, retryBtn);
    setLlmActionButtonsDisabled(sibling, false);
  }

  sibling.appendChild(row);
  return row;
}

export function clearLlmInlineStatus(textEl: HTMLElement, tweetId?: string): void {
  const sibling = textEl.nextElementSibling;
  if (!sibling?.hasAttribute('data-xat-root')) return;
  if (tweetId !== undefined && sibling.getAttribute('data-xat-root') !== tweetId) return;

  for (const existing of Array.from(sibling.querySelectorAll(LLM_STATUS_SELECTOR))) {
    existing.remove();
  }
  setLlmActionButtonsDisabled(sibling, false);
}

export function clearAllLlmLoadingStates(root: ParentNode = document): void {
  const loadingRows = Array.from(root.querySelectorAll(LLM_LOADING_STATUS_SELECTOR));
  for (const loadingRow of loadingRows) {
    const xatRoot = loadingRow.closest('[data-xat-root]');
    if (xatRoot) {
      setLlmActionButtonsDisabled(xatRoot, false);
    }
    loadingRow.remove();
  }
}

export function restoreAllTranslations(root: ParentNode = document): void {
  const injectedRoots = Array.from(root.querySelectorAll('[data-xat-root]'));
  for (const el of injectedRoots) {
    el.remove();
  }

  const hiddenOriginals = Array.from(root.querySelectorAll('[data-xat-hidden="true"]')) as HTMLElement[];
  for (const el of hiddenOriginals) {
    const prevDisplay = el.getAttribute('data-xat-prev-display') ?? '';
    el.style.display = prevDisplay;
    el.removeAttribute('data-xat-hidden');
    el.removeAttribute('data-xat-prev-display');
  }
}
