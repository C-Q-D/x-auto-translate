import type { StructuredError, TranslatedPost } from '../shared/errors.ts';
import { buildProtectedTranslationBody } from './format-guard.ts';

export { sanitizeHref } from './format-guard.ts';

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
): HTMLElement {
  const root = createRoot(textEl, tweetId, 'failed');
  root.style.display = 'flex';
  root.style.alignItems = 'center';
  root.style.gap = '8px';

  const status = textEl.ownerDocument.createElement('span');
  status.setAttribute('data-xat-status', 'failed');
  status.style.color = 'rgb(244, 33, 46)';
  status.textContent = formatErrorMessage(error);
  const retry = textEl.ownerDocument.createElement('button');
  retry.type = 'button';
  retry.setAttribute('data-xat-retry', 'true');
  retry.textContent = '重试';
  retry.style.background = 'transparent';
  retry.style.border = 'none';
  retry.style.padding = '0';
  retry.style.cursor = 'pointer';
  retry.style.fontSize = '12px';
  retry.style.color = 'rgb(29, 155, 240)';
  retry.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    onRetry();
  });
  root.append(status, retry);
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

export function mountTranslation(textEl: HTMLElement, translated: TranslatedPost): HTMLElement {
  const doc = textEl.ownerDocument;
  const root = createRoot(textEl, translated.tweetId, 'translated');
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
  root.appendChild(controls);

  replaceRoot(textEl, root);
  if (!textEl.hasAttribute('data-xat-hidden')) {
    textEl.setAttribute('data-xat-prev-display', textEl.style.display || '');
    textEl.setAttribute('data-xat-hidden', 'true');
  }
  textEl.style.display = 'none';

  return root;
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
