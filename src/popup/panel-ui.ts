import { createChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import type { ChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import { getDefaultTranslatorCtor, PRESET_OFFLINE_LANGUAGES } from '../shared/offline-languages.ts';
import type { OfflinePackController, OfflinePackSnapshot, OfflinePackState } from '../shared/offline-languages.ts';
import type { OpenAIConfig } from '../shared/openai-config.ts';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_ENABLED,
  STORAGE_KEYS,
  parseBatchSize,
  readBatchSize,
  readEnabled,
  writeBatchSize,
  writeEnabled,
} from '../shared/storage.ts';
import { bindOpenAISection, buildOpenAISectionElement } from './openai-section.ts';
import type { RequestHostPermissionFn, WriteOpenAIConfigFn } from './openai-section.ts';

export type SendMessageFn = (message: ExtensionMessage) => Promise<ExtensionResponse | null | undefined>;
export type SettingsPanelMode = 'modal' | 'window';
export type PanelStorageChangeListener = (
  changes: Record<string, { newValue?: unknown }>,
  areaName: string,
) => void;
type BatchErrorKind = 'empty' | 'overflow' | 'invalid';
type LoadResult<T> = { ok: true; value: T } | { ok: false; fallback: T };

export interface SettingsPanelBuildOptions {
  mode: SettingsPanelMode;
  onClose?: () => void;
}

export interface SettingsPanelDeps {
  mode?: SettingsPanelMode;
  sendMessage?: SendMessageFn;
  readEnabledFn?: () => Promise<boolean>;
  writeEnabledFn?: (enabled: boolean) => Promise<void>;
  readBatchSizeFn?: () => Promise<number>;
  writeBatchSizeFn?: (batchSize: number) => Promise<void>;
  readOpenAIConfigFn?: () => Promise<OpenAIConfig>;
  writeOpenAIConfigFn?: WriteOpenAIConfigFn;
  requestHostPermissionFn?: RequestHostPermissionFn;
  openaiSaveDebounceMs?: number;
  offlinePacks?: OfflinePackController | null;
  addStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
  removeStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
  scheduleFrame?: (callback: () => void) => void;
}

export interface RefreshSettingsPanelOptions {
  preserveDraft?: boolean;
  preserveOfflineError?: boolean;
}

export interface SettingsPanelHandle {
  refresh(options?: RefreshSettingsPanelOptions): Promise<void>;
  onPanelHide(): Promise<void>;
  dispose(): void;
}

interface PanelElements {
  toggle: HTMLInputElement;
  status: HTMLElement;
  switchTrack: HTMLElement | null;
  batchInput: HTMLInputElement;
  batchFeedback: HTMLElement;
  offlineSelect: HTMLSelectElement;
  offlineStatus: HTMLElement;
  offlineDownloadBtn: HTMLButtonElement;
  offlineProgressWrap: HTMLElement;
  offlineProgressTrack: HTMLElement;
  offlineProgressText: HTMLElement;
  offlineFeedback: HTMLElement;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_OFFLINE_FEEDBACK = '列表外语种可在推文旁点「重试」下载';

export function setSelectValue(select: HTMLSelectElement, value: string): void {
  let matched: HTMLOptionElement | null = null;
  for (const option of Array.from(select.options)) {
    if (option.value === value && matched === null) {
      matched = option;
    } else if (option.selected) {
      option.selected = false;
    }
  }
  if (matched) {
    matched.selected = true;
  }
}

export function getSelectValue(select: HTMLSelectElement): string {
  const current = select.value;
  if (typeof current === 'string' && current.length > 0) {
    return current;
  }
  const selected = Array.from(select.options).find((option) => option.selected && option.value.length > 0);
  return selected?.value ?? select.options[0]?.value ?? PRESET_OFFLINE_LANGUAGES[0].code;
}

function formatOfflineLanguageLabel(code: string, label: string): string {
  return `${label} (${code}) → 简中`;
}

function syncOfflineLanguageOptions(select: HTMLSelectElement): void {
  const existing = Array.from(select.options);
  const inSync =
    existing.length === PRESET_OFFLINE_LANGUAGES.length &&
    PRESET_OFFLINE_LANGUAGES.every((language, index) => {
      const option = existing[index];
      return (
        option !== undefined &&
        option.value === language.code &&
        option.textContent === formatOfflineLanguageLabel(language.code, language.label)
      );
    });
  if (inSync) {
    return;
  }

  const currentValue = getSelectValue(select);
  const hasCurrent = PRESET_OFFLINE_LANGUAGES.some((language) => language.code === currentValue);
  const nextValue = hasCurrent ? currentValue : PRESET_OFFLINE_LANGUAGES[0].code;

  const doc = select.ownerDocument;
  while (select.firstChild) {
    select.firstChild.remove();
  }
  for (const language of PRESET_OFFLINE_LANGUAGES) {
    const option = doc.createElement('option');
    option.value = language.code;
    option.textContent = formatOfflineLanguageLabel(language.code, language.label);
    select.append(option);
  }
  setSelectValue(select, nextValue);
}

function createCloseIcon(doc: Document): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

export function buildSettingsPanelElement(doc: Document, options: SettingsPanelBuildOptions): HTMLElement {
  const main = doc.createElement('main');
  main.className = 'popup';

  const header = doc.createElement('header');
  header.className = 'popup-header';

  const title = doc.createElement('h1');
  title.id = 'xat-panel-title';
  title.className = 'popup-title';
  title.textContent = 'X Auto Translate';
  header.append(title);

  if (options.mode === 'modal') {
    const closeBtn = doc.createElement('button');
    closeBtn.className = 'close-btn';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭设置');
    closeBtn.append(createCloseIcon(doc));
    if (options.onClose) {
      closeBtn.addEventListener('click', options.onClose);
    }
    header.append(closeBtn);
  }

  const toggleRow = doc.createElement('label');
  toggleRow.className = 'toggle-row';
  toggleRow.setAttribute('for', 'master-toggle');

  const toggleMeta = doc.createElement('div');
  toggleMeta.className = 'toggle-meta';

  const toggleLabel = doc.createElement('span');
  toggleLabel.className = 'toggle-label';
  toggleLabel.textContent = '自动翻译总开关';

  const statusText = doc.createElement('span');
  statusText.id = 'status-text';
  statusText.className = 'toggle-status';
  statusText.setAttribute('role', 'status');
  statusText.setAttribute('aria-live', 'polite');
  statusText.textContent = '读取中…';
  toggleMeta.append(toggleLabel, statusText);

  const switchWrap = doc.createElement('span');
  switchWrap.className = 'switch';

  const toggleInput = doc.createElement('input');
  toggleInput.id = 'master-toggle';
  toggleInput.className = 'toggle-input';
  toggleInput.type = 'checkbox';
  toggleInput.setAttribute('role', 'switch');

  const switchSlider = doc.createElement('span');
  switchSlider.className = 'switch-slider';
  switchSlider.setAttribute('aria-hidden', 'true');

  switchWrap.append(toggleInput, switchSlider);
  toggleRow.append(toggleMeta, switchWrap);

  const batchSection = doc.createElement('section');
  batchSection.className = 'setting-card';

  const batchLabel = doc.createElement('label');
  batchLabel.className = 'setting-label';
  batchLabel.setAttribute('for', 'batch-size-input');
  batchLabel.textContent = '每批最大翻译条数';

  const batchInput = doc.createElement('input');
  batchInput.id = 'batch-size-input';
  batchInput.className = 'number-input';
  batchInput.type = 'text';
  batchInput.setAttribute('inputmode', 'numeric');
  batchInput.setAttribute('autocomplete', 'off');
  batchInput.setAttribute('spellcheck', 'false');
  batchInput.setAttribute('aria-describedby', 'batch-size-feedback');
  batchInput.setAttribute('aria-invalid', 'false');

  const batchFeedback = doc.createElement('p');
  batchFeedback.id = 'batch-size-feedback';
  batchFeedback.className = 'setting-feedback';
  batchFeedback.setAttribute('aria-live', 'polite');
  batchFeedback.textContent = '读取中…';

  batchSection.append(batchLabel, batchInput, batchFeedback);

  const offlineSection = doc.createElement('section');
  offlineSection.className = 'setting-section offline-pack-section';
  offlineSection.setAttribute('aria-labelledby', 'offline-pack-title');

  const offlineHeader = doc.createElement('div');
  offlineHeader.className = 'offline-pack-header';

  const offlineTitle = doc.createElement('span');
  offlineTitle.id = 'offline-pack-title';
  offlineTitle.className = 'setting-label';
  offlineTitle.textContent = '离线语言包';

  const offlineStatus = doc.createElement('span');
  offlineStatus.id = 'offline-pack-status';
  offlineStatus.className = 'status-badge';
  offlineStatus.setAttribute('data-state', 'checking');
  offlineStatus.setAttribute('role', 'status');
  offlineStatus.setAttribute('aria-live', 'polite');
  offlineStatus.textContent = '检测中…';
  offlineHeader.append(offlineTitle, offlineStatus);

  const offlineControls = doc.createElement('div');
  offlineControls.className = 'offline-pack-controls';

  const selectLabel = doc.createElement('label');
  selectLabel.className = 'sr-only';
  selectLabel.setAttribute('for', 'offline-lang-select');
  selectLabel.textContent = '选择离线语言包';

  const offlineSelect = doc.createElement('select');
  offlineSelect.id = 'offline-lang-select';
  offlineSelect.setAttribute('name', 'offline-language');
  offlineSelect.className = 'offline-select';

  PRESET_OFFLINE_LANGUAGES.forEach((language, index) => {
    const option = doc.createElement('option');
    option.value = language.code;
    option.textContent = formatOfflineLanguageLabel(language.code, language.label);
    if (index === 0) {
      option.selected = true;
      option.setAttribute('selected', '');
    }
    offlineSelect.append(option);
  });

  const downloadBtn = doc.createElement('button');
  downloadBtn.id = 'offline-download-btn';
  downloadBtn.className = 'primary-btn';
  downloadBtn.type = 'button';
  downloadBtn.disabled = true;
  downloadBtn.textContent = '检测中';

  offlineControls.append(selectLabel, offlineSelect, downloadBtn);

  const progressWrap = doc.createElement('div');
  progressWrap.id = 'offline-pack-progress-wrap';
  progressWrap.className = 'progress-wrap';
  progressWrap.hidden = true;
  progressWrap.setAttribute('hidden', '');

  const progressTrack = doc.createElement('div');
  progressTrack.id = 'offline-pack-progress';
  progressTrack.className = 'progress-track';
  progressTrack.setAttribute('role', 'progressbar');
  progressTrack.setAttribute('aria-valuemin', '0');
  progressTrack.setAttribute('aria-valuemax', '100');
  progressTrack.setAttribute('aria-label', '离线语言包下载进度');

  const progressFill = doc.createElement('div');
  progressFill.className = 'progress-fill';
  progressTrack.append(progressFill);

  const progressText = doc.createElement('span');
  progressText.id = 'offline-pack-progress-text';
  progressText.className = 'progress-text';
  progressWrap.append(progressTrack, progressText);

  const offlineFeedback = doc.createElement('p');
  offlineFeedback.id = 'offline-pack-feedback';
  offlineFeedback.className = 'setting-feedback';
  offlineFeedback.setAttribute('aria-live', 'polite');
  offlineFeedback.textContent = DEFAULT_OFFLINE_FEEDBACK;

  offlineSection.append(offlineHeader, offlineControls, progressWrap, offlineFeedback);
  const openaiSection = buildOpenAISectionElement(doc);
  main.append(header, toggleRow, batchSection, offlineSection, openaiSection);
  return main;
}

function getElements(root: ParentNode): PanelElements {
  const toggle = root.querySelector<HTMLInputElement>('#master-toggle');
  const status = root.querySelector<HTMLElement>('#status-text');
  const switchTrack = root.querySelector<HTMLElement>('.switch-slider');
  const batchInput = root.querySelector<HTMLInputElement>('#batch-size-input');
  const batchFeedback = root.querySelector<HTMLElement>('#batch-size-feedback');
  const offlineSelect = root.querySelector<HTMLSelectElement>('#offline-lang-select');
  const offlineStatus = root.querySelector<HTMLElement>('#offline-pack-status');
  const offlineDownloadBtn = root.querySelector<HTMLButtonElement>('#offline-download-btn');
  const offlineProgressWrap = root.querySelector<HTMLElement>('#offline-pack-progress-wrap');
  const offlineProgressTrack = root.querySelector<HTMLElement>('#offline-pack-progress');
  const offlineProgressText = root.querySelector<HTMLElement>('#offline-pack-progress-text');
  const offlineFeedback = root.querySelector<HTMLElement>('#offline-pack-feedback');

  if (
    !toggle ||
    !status ||
    !batchInput ||
    !batchFeedback ||
    !offlineSelect ||
    !offlineStatus ||
    !offlineDownloadBtn ||
    !offlineProgressWrap ||
    !offlineProgressTrack ||
    !offlineProgressText ||
    !offlineFeedback
  ) {
    throw new Error('Popup elements missing');
  }

  return {
    toggle,
    status,
    switchTrack,
    batchInput,
    batchFeedback,
    offlineSelect,
    offlineStatus,
    offlineDownloadBtn,
    offlineProgressWrap,
    offlineProgressTrack,
    offlineProgressText,
    offlineFeedback,
  };
}

function renderState(toggle: HTMLInputElement, status: HTMLElement, enabled: boolean): void {
  toggle.checked = enabled;
  status.textContent = enabled ? '已开启（自动翻译外语推文）' : '已暂停（页面已还原原文）';
}

function renderToggleFailure(
  toggle: HTMLInputElement,
  status: HTMLElement,
  previousEnabled: boolean,
  known: boolean,
): void {
  toggle.checked = previousEnabled;
  if (!known) {
    status.textContent = '保存失败，当前状态未知，请重试切换';
    return;
  }
  status.textContent = previousEnabled ? '保存失败，仍保持已开启' : '保存失败，仍保持已暂停';
}

function classifyBatchError(raw: string): BatchErrorKind {
  if (raw === '') return 'empty';
  if (/^[1-9]\d*$/u.test(raw)) return 'overflow';
  return 'invalid';
}

function formatCurrentBatchText(batchSize: number): string {
  return `当前生效：每批最多 ${batchSize} 条（对后续新批次生效）`;
}

function formatSavedBatchText(batchSize: number): string {
  return `已保存：每批最多 ${batchSize} 条（对后续新批次生效）`;
}

function formatBatchErrorText(kind: BatchErrorKind, knownBatchSize: number | null): string {
  const suffix = knownBatchSize === null
    ? '当前配置读取失败，尚未覆盖原值'
    : `当前仍沿用 ${knownBatchSize} 条`;
  switch (kind) {
    case 'empty':
      return `请输入大于 0 的整数，${suffix}`;
    case 'overflow':
      return `数值过大，请输入安全范围内的正整数，${suffix}`;
    case 'invalid':
      return `仅支持正整数（如 20），不支持 0、负数、小数或非数字，${suffix}`;
  }
}

function formatBatchSaveFailureText(knownBatchSize: number | null): string {
  if (knownBatchSize === null) {
    return '保存失败，当前配置未知，尚未覆盖原值';
  }
  return `保存失败，当前仍沿用 ${knownBatchSize} 条`;
}

function setBatchFeedback(
  input: HTMLInputElement,
  feedback: HTMLElement,
  isError: boolean,
  message: string,
): void {
  input.setAttribute('aria-invalid', isError ? 'true' : 'false');
  if (isError) {
    input.classList.add('is-invalid');
    feedback.classList.add('is-error');
  } else {
    input.classList.remove('is-invalid');
    feedback.classList.remove('is-error');
  }
  feedback.textContent = message;
}

function isComposingInput(event: Event): boolean {
  return event.type === 'input' && (event as InputEvent).isComposing === true;
}

async function sendToBackground(message: ExtensionMessage): Promise<ExtensionResponse | null> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return null;
  }
  try {
    const response = (await chrome.runtime.sendMessage(message)) as ExtensionResponse | null | undefined;
    return response ?? null;
  } catch {
    return null;
  }
}

async function sendMessageSafely(
  sendMessage: SendMessageFn,
  message: ExtensionMessage,
): Promise<ExtensionResponse | null> {
  try {
    const response = await sendMessage(message);
    return response ?? null;
  } catch {
    return null;
  }
}

async function loadInitialEnabled(
  sendMessage: SendMessageFn,
  readEnabledFn: () => Promise<boolean>,
): Promise<LoadResult<boolean>> {
  const response = await sendMessageSafely(sendMessage, { type: 'GET_ENABLED' });
  if (response !== null && response.ok && 'enabled' in response && typeof response.enabled === 'boolean') {
    return { ok: true, value: response.enabled };
  }
  try {
    const stored = await readEnabledFn();
    if (typeof stored === 'boolean') {
      return { ok: true, value: stored };
    }
  } catch {
    return { ok: false, fallback: DEFAULT_ENABLED };
  }
  return { ok: false, fallback: DEFAULT_ENABLED };
}

async function loadInitialBatchSize(
  sendMessage: SendMessageFn,
  readBatchSizeFn: () => Promise<number>,
): Promise<LoadResult<number>> {
  const response = await sendMessageSafely(sendMessage, { type: 'GET_BATCH_SIZE' });
  if (response !== null && response.ok && 'batchSize' in response && typeof response.batchSize === 'number') {
    const parsed = parseBatchSize(response.batchSize);
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  }
  try {
    const stored = await readBatchSizeFn();
    const parsed = typeof stored === 'number' ? parseBatchSize(stored) : null;
    if (parsed !== null) {
      return { ok: true, value: parsed };
    }
  } catch {
    return { ok: false, fallback: DEFAULT_BATCH_SIZE };
  }
  return { ok: false, fallback: DEFAULT_BATCH_SIZE };
}

interface OfflineViewCopy {
  badge: string;
  button: string;
  disabled: boolean;
  busy: boolean;
  feedback: string;
  isError: boolean;
}

function getOfflineViewCopy(state: OfflinePackState, mode: SettingsPanelMode): OfflineViewCopy {
  switch (state) {
    case 'checking':
      return {
        badge: '检测中…',
        button: '检测中',
        disabled: true,
        busy: true,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
    case 'downloadable':
      return {
        badge: '未下载',
        button: '下载',
        disabled: false,
        busy: false,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
    case 'downloading':
      return {
        badge: '下载中…',
        button: '下载中',
        disabled: true,
        busy: true,
        feedback: mode === 'modal' ? '关闭卡片后仍会在后台继续下载' : '下载期间请保持此窗口打开',
        isError: false,
      };
    case 'available':
      return {
        badge: '已就绪',
        button: '已就绪',
        disabled: true,
        busy: false,
        feedback: '该语种离线语言包已就绪',
        isError: false,
      };
    case 'error':
      return {
        badge: '下载失败',
        button: '重试下载',
        disabled: false,
        busy: false,
        feedback: '下载失败，请点击重试下载',
        isError: true,
      };
    case 'unsupported':
      return {
        badge: '暂不可用',
        button: '暂不可用',
        disabled: true,
        busy: false,
        feedback: '当前浏览器不支持内置离线翻译',
        isError: false,
      };
    case 'unavailable':
      return {
        badge: '暂不可用',
        button: '暂不可用',
        disabled: true,
        busy: false,
        feedback: DEFAULT_OFFLINE_FEEDBACK,
        isError: false,
      };
  }
}

function setDownloadButtonLabel(button: HTMLButtonElement, text: string): void {
  let label = button.querySelector<HTMLElement>('.btn-label');
  if (!label) {
    label = button.ownerDocument.createElement('span');
    label.className = 'btn-label';
    button.textContent = '';
    button.append(label);
  }
  label.textContent = text;
}

function defaultScheduleFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => callback());
    return;
  }
  queueMicrotask(callback);
}

function defaultAddStorageChangeListener(listener: PanelStorageChangeListener): void {
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.addListener === 'function') {
    chrome.storage.onChanged.addListener(listener);
  }
}

function defaultRemoveStorageChangeListener(listener: PanelStorageChangeListener): void {
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.removeListener === 'function') {
    chrome.storage.onChanged.removeListener(listener);
  }
}

export async function bindSettingsPanel(
  root: ParentNode,
  deps: SettingsPanelDeps = {},
): Promise<SettingsPanelHandle> {
  const mode: SettingsPanelMode = deps.mode ?? 'window';
  const sendMessage = deps.sendMessage ?? sendToBackground;
  const readEnabledFn = deps.readEnabledFn ?? readEnabled;
  const writeEnabledFn = deps.writeEnabledFn ?? writeEnabled;
  const readBatchSizeFn = deps.readBatchSizeFn ?? readBatchSize;
  const writeBatchSizeFn = deps.writeBatchSizeFn ?? writeBatchSize;
  const scheduleFrame = deps.scheduleFrame ?? defaultScheduleFrame;
  const hasCustomStorageListener = deps.addStorageChangeListener !== undefined;
  const addStorageChangeListener = deps.addStorageChangeListener ?? defaultAddStorageChangeListener;
  const removeStorageChangeListener = hasCustomStorageListener
    ? deps.removeStorageChangeListener
    : defaultRemoveStorageChangeListener;

  const {
    toggle,
    status,
    switchTrack,
    batchInput,
    batchFeedback,
    offlineSelect,
    offlineStatus,
    offlineDownloadBtn,
    offlineProgressWrap,
    offlineProgressTrack,
    offlineProgressText,
    offlineFeedback,
  } = getElements(root);

  syncOfflineLanguageOptions(offlineSelect);

  const openaiSection = bindOpenAISection(root, {
    mode,
    sendMessage,
    readOpenAIConfigFn: deps.readOpenAIConfigFn,
    writeOpenAIConfigFn: deps.writeOpenAIConfigFn,
    requestHostPermissionFn: deps.requestHostPermissionFn,
    debounceMs: deps.openaiSaveDebounceMs,
  });

  const ownedAdapter: ChromeOfflineAdapter | null =
    deps.offlinePacks === undefined && getDefaultTranslatorCtor()
      ? createChromeOfflineAdapter()
      : null;
  const offlinePacks: OfflinePackController | null = deps.offlinePacks ?? ownedAdapter;

  let disposed = false;
  let loadedEnabledKnown = false;
  let lastEnabled = DEFAULT_ENABLED;
  let loadedBatchSizeKnown = false;
  let lastValidBatchSize = DEFAULT_BATCH_SIZE;
  let loadSeq = 0;
  let toggleWriteSeq = 0;
  let toggleWriteInFlight = false;
  let storageEnabledUpdateSeq = 0;
  let storageBatchUpdateSeq = 0;
  let initFrameSeq = 0;

  let saveSeq = 0;
  let latestValidSaveSeq = 0;
  let latestCommittedSeq = 0;
  let latestFallbackWriteSeq = 0;
  let pendingWriteCount = 0;
  let activeErrorKind: BatchErrorKind | null = null;
  let saveErrorActive = false;
  let fallbackWriteChain: Promise<void> = Promise.resolve();

  let availabilitySeq = 0;
  let startDownloadEmittedLang: string | null = null;
  let preservedErrorSnapshot: OfflinePackSnapshot | null = null;
  let preservingErrorSeq: number | null = null;

  const suppressSwitchTransitionOnce = (): void => {
    if (!switchTrack) return;
    switchTrack.classList.add('is-initializing');
  };

  const releaseSwitchTransitionSoon = (): void => {
    if (!switchTrack) return;
    initFrameSeq += 1;
    const seq = initFrameSeq;
    scheduleFrame(() => {
      if (!disposed && seq === initFrameSeq) {
        switchTrack.classList.remove('is-initializing');
      }
    });
  };

  const renderOfflineSnapshot = (snapshot: OfflinePackSnapshot): void => {
    const copy = getOfflineViewCopy(snapshot.state, mode);
    offlineStatus.setAttribute('data-state', snapshot.state);
    offlineStatus.textContent = copy.badge;
    setDownloadButtonLabel(offlineDownloadBtn, copy.button);
    offlineDownloadBtn.disabled = copy.disabled;
    offlineDownloadBtn.setAttribute('aria-busy', copy.busy ? 'true' : 'false');
    offlineFeedback.textContent = copy.feedback;
    if (copy.isError) {
      offlineFeedback.classList.add('is-error');
    } else {
      offlineFeedback.classList.remove('is-error');
    }

    if (snapshot.state === 'downloading') {
      offlineProgressWrap.hidden = false;
      offlineProgressWrap.removeAttribute('hidden');
      if (snapshot.progress !== null && Number.isFinite(snapshot.progress)) {
        const clamped = Math.round(Math.min(100, Math.max(0, snapshot.progress)));
        offlineProgressTrack.classList.remove('is-indeterminate');
        offlineProgressTrack.setAttribute('aria-valuenow', String(clamped));
        offlineProgressTrack.style.setProperty('--progress', `${clamped}%`);
        offlineProgressText.textContent = `${clamped}%`;
      } else {
        offlineProgressTrack.classList.add('is-indeterminate');
        offlineProgressTrack.removeAttribute('aria-valuenow');
        offlineProgressTrack.style.removeProperty('--progress');
        offlineProgressText.textContent = '下载中…';
      }
      return;
    }

    offlineProgressWrap.hidden = true;
    offlineProgressWrap.setAttribute('hidden', '');
    offlineProgressTrack.classList.remove('is-indeterminate');
    offlineProgressTrack.removeAttribute('aria-valuenow');
    offlineProgressTrack.style.removeProperty('--progress');
    offlineProgressText.textContent = '';
  };

  const syncOfflinePack = (lang: string, preserveOfflineError = false): Promise<void> => {
    availabilitySeq += 1;
    const seq = availabilitySeq;
    const normalizedLang = lang.toLowerCase();

    if (!offlinePacks) {
      preservedErrorSnapshot = null;
      preservingErrorSeq = null;
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'unsupported', progress: null });
      return Promise.resolve();
    }

    const cachedSnapshot = offlinePacks.getSnapshot(lang);
    const trackedError =
      preserveOfflineError &&
      preservedErrorSnapshot &&
      preservedErrorSnapshot.sourceLanguage.toLowerCase() === normalizedLang &&
      (!cachedSnapshot || cachedSnapshot.state === 'error' || cachedSnapshot.state === 'downloadable')
        ? preservedErrorSnapshot
        : null;
    const errorToPreserve =
      preserveOfflineError && cachedSnapshot?.state === 'error' ? cachedSnapshot : trackedError;

    preservedErrorSnapshot = errorToPreserve;
    preservingErrorSeq = errorToPreserve ? seq : null;

    if (errorToPreserve) {
      renderOfflineSnapshot(errorToPreserve);
    } else if (cachedSnapshot) {
      renderOfflineSnapshot(cachedSnapshot);
    } else {
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'checking', progress: null });
    }

    let request: Promise<OfflinePackSnapshot>;
    try {
      request = Promise.resolve(offlinePacks.getAvailability(lang));
    } catch {
      preservedErrorSnapshot = null;
      preservingErrorSeq = null;
      renderOfflineSnapshot({ sourceLanguage: lang, state: 'error', progress: null });
      return Promise.resolve();
    }

    return request.then(
      (next) => {
        if (preservingErrorSeq === seq) {
          preservingErrorSeq = null;
        }
        if (disposed || seq !== availabilitySeq || getSelectValue(offlineSelect).toLowerCase() !== normalizedLang) {
          return;
        }
        if (preserveOfflineError && errorToPreserve && next.state === 'downloadable') {
          renderOfflineSnapshot(errorToPreserve);
          return;
        }
        preservedErrorSnapshot = next.state === 'error' ? next : null;
        renderOfflineSnapshot(next);
      },
      () => {
        if (preservingErrorSeq === seq) {
          preservingErrorSeq = null;
        }
        if (disposed || seq !== availabilitySeq || getSelectValue(offlineSelect).toLowerCase() !== normalizedLang) {
          return;
        }
        preservedErrorSnapshot = null;
        renderOfflineSnapshot({ sourceLanguage: lang, state: 'error', progress: null });
      },
    );
  };

  const unsubscribeOffline = offlinePacks
    ? offlinePacks.subscribe((snapshot) => {
        if (disposed) return;
        const selectedLang = getSelectValue(offlineSelect);
        if (snapshot.sourceLanguage.toLowerCase() !== selectedLang.toLowerCase()) {
          return;
        }
        if (
          preservingErrorSeq === availabilitySeq &&
          preservedErrorSnapshot &&
          preservedErrorSnapshot.sourceLanguage.toLowerCase() === selectedLang.toLowerCase() &&
          snapshot.state === 'downloadable'
        ) {
          renderOfflineSnapshot(preservedErrorSnapshot);
          return;
        }
        preservingErrorSeq = null;
        preservedErrorSnapshot = snapshot.state === 'error' ? snapshot : null;
        availabilitySeq += 1;
        startDownloadEmittedLang = selectedLang.toLowerCase();
        renderOfflineSnapshot(snapshot);
      })
    : null;

  const handleOfflineSelectChange = (): void => {
    if (disposed) return;
    preservedErrorSnapshot = null;
    preservingErrorSeq = null;
    void syncOfflinePack(getSelectValue(offlineSelect));
  };

  const handleDownloadClick = (): void => {
    if (disposed || !offlinePacks || offlineDownloadBtn.disabled) {
      return;
    }
    const selectedLang = getSelectValue(offlineSelect);
    preservedErrorSnapshot = null;
    preservingErrorSeq = null;
    availabilitySeq += 1;
    startDownloadEmittedLang = null;
    try {
      const snapshot = offlinePacks.startDownload(selectedLang);
      if (startDownloadEmittedLang !== selectedLang.toLowerCase()) {
        renderOfflineSnapshot(snapshot);
      }
    } catch {
      renderOfflineSnapshot({ sourceLanguage: selectedLang, state: 'error', progress: null });
    } finally {
      startDownloadEmittedLang = null;
    }
  };

  const enqueueFallbackWrite = (seq: number, batchSize: number): Promise<'saved' | 'stale'> => {
    if (seq < latestValidSaveSeq || seq <= latestCommittedSeq) {
      return Promise.resolve('stale');
    }
    const run = fallbackWriteChain.then(async (): Promise<'saved' | 'stale'> => {
      if (seq < latestValidSaveSeq || seq <= latestCommittedSeq || seq < latestFallbackWriteSeq) {
        return 'stale';
      }
      latestFallbackWriteSeq = seq;
      await writeBatchSizeFn(batchSize);
      return 'saved';
    });
    fallbackWriteChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const processBatchInput = (): void => {
    const raw = batchInput.value;
    const parsed = parseBatchSize(raw);
    saveSeq += 1;
    const seq = saveSeq;
    saveErrorActive = false;

    if (parsed === null) {
      const errorKind = classifyBatchError(raw);
      activeErrorKind = errorKind;
      setBatchFeedback(
        batchInput,
        batchFeedback,
        true,
        formatBatchErrorText(errorKind, loadedBatchSizeKnown ? lastValidBatchSize : null),
      );
      return;
    }

    activeErrorKind = null;
    if (loadedBatchSizeKnown && parsed === lastValidBatchSize && pendingWriteCount === 0) {
      setBatchFeedback(batchInput, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
      return;
    }

    latestValidSaveSeq = seq;
    setBatchFeedback(batchInput, batchFeedback, false, '保存中…');
    pendingWriteCount += 1;

    let sendPromise: Promise<ExtensionResponse | null | undefined>;
    try {
      sendPromise = Promise.resolve(sendMessage({ type: 'SET_BATCH_SIZE', batchSize: parsed }));
    } catch (err) {
      sendPromise = Promise.reject(err);
    }

    void (async (): Promise<void> => {
      let outcome: 'saved' | 'stale' | 'failed' = 'failed';
      try {
        const resp = await sendPromise;
        if (resp == null) {
          outcome = await enqueueFallbackWrite(seq, parsed);
        } else if (resp.ok) {
          outcome = 'saved';
        }
      } catch {
        outcome = 'failed';
      } finally {
        pendingWriteCount -= 1;
      }

      if (disposed || outcome === 'stale') {
        return;
      }

      if (outcome === 'saved') {
        if (seq > latestCommittedSeq) {
          latestCommittedSeq = seq;
          lastValidBatchSize = parsed;
          loadedBatchSizeKnown = true;
          if (seq === saveSeq) {
            saveErrorActive = false;
            setBatchFeedback(batchInput, batchFeedback, false, formatSavedBatchText(parsed));
          } else if (activeErrorKind !== null) {
            setBatchFeedback(
              batchInput,
              batchFeedback,
              true,
              formatBatchErrorText(activeErrorKind, lastValidBatchSize),
            );
          } else if (saveErrorActive) {
            setBatchFeedback(
              batchInput,
              batchFeedback,
              true,
              formatBatchSaveFailureText(lastValidBatchSize),
            );
          }
        }
        return;
      }

      if (seq === saveSeq) {
        saveErrorActive = true;
        setBatchFeedback(
          batchInput,
          batchFeedback,
          true,
          formatBatchSaveFailureText(loadedBatchSizeKnown ? lastValidBatchSize : null),
        );
      }
    })();
  };

  const handleBatchEvent = (event: Event): void => {
    if (disposed || batchInput.disabled || isComposingInput(event)) {
      return;
    }
    processBatchInput();
  };

  const handleToggleChange = (): void => {
    if (disposed || toggle.disabled) {
      return;
    }
    toggleWriteSeq += 1;
    toggleWriteInFlight = true;
    void (async () => {
      const previousEnabled = lastEnabled;
      const previousKnown = loadedEnabledKnown;
      const nextEnabled = toggle.checked;
      toggle.disabled = true;
      try {
        const updateResp = await sendMessage({ type: 'SET_ENABLED', enabled: nextEnabled });
        if (disposed) return;
        if (updateResp == null) {
          await writeEnabledFn(nextEnabled);
          if (disposed) return;
        } else if (!updateResp.ok) {
          renderToggleFailure(toggle, status, previousEnabled, previousKnown);
          return;
        }
        lastEnabled = nextEnabled;
        loadedEnabledKnown = true;
        renderState(toggle, status, nextEnabled);
      } catch {
        if (!disposed) {
          renderToggleFailure(toggle, status, previousEnabled, previousKnown);
        }
      } finally {
        toggleWriteInFlight = false;
        if (!disposed) {
          toggle.disabled = false;
        }
      }
    })();
  };

  const handleStorageChange: PanelStorageChangeListener = (changes, areaName) => {
    if (disposed || areaName !== 'local') {
      return;
    }

    if (STORAGE_KEYS.ENABLED in changes) {
      const nextEnabled = changes[STORAGE_KEYS.ENABLED]?.newValue;
      if (typeof nextEnabled === 'boolean') {
        storageEnabledUpdateSeq += 1;
        lastEnabled = nextEnabled;
        loadedEnabledKnown = true;
        if (!toggleWriteInFlight) {
          renderState(toggle, status, nextEnabled);
        }
      }
    }

    if (STORAGE_KEYS.BATCH_SIZE in changes) {
      const nextBatch = changes[STORAGE_KEYS.BATCH_SIZE]?.newValue;
      if (typeof nextBatch === 'number' && parseBatchSize(nextBatch) !== null) {
        storageBatchUpdateSeq += 1;
        const shouldSyncUi =
          !loadedBatchSizeKnown || nextBatch !== lastValidBatchSize || batchInput.value !== String(nextBatch);
        lastValidBatchSize = nextBatch;
        loadedBatchSizeKnown = true;
        if (pendingWriteCount === 0 && activeErrorKind === null && !saveErrorActive) {
          if (shouldSyncUi) {
            batchInput.value = String(nextBatch);
            setBatchFeedback(batchInput, batchFeedback, false, formatCurrentBatchText(nextBatch));
          }
        } else if (activeErrorKind !== null) {
          setBatchFeedback(
            batchInput,
            batchFeedback,
            true,
            formatBatchErrorText(activeErrorKind, lastValidBatchSize),
          );
        } else if (saveErrorActive) {
          setBatchFeedback(
            batchInput,
            batchFeedback,
            true,
            formatBatchSaveFailureText(lastValidBatchSize),
          );
        }
      }
    }

    if (STORAGE_KEYS.OPENAI_CONFIG in changes) {
      openaiSection.handleStorageChange(changes[STORAGE_KEYS.OPENAI_CONFIG]?.newValue);
    }
  };

  const loadSettings = async (isInitial: boolean, preserveDraft = false): Promise<void> => {
    loadSeq += 1;
    const seq = loadSeq;
    const startToggleSeq = toggleWriteSeq;
    const startSaveSeq = saveSeq;
    const startStorageEnabledSeq = storageEnabledUpdateSeq;
    const startStorageBatchSeq = storageBatchUpdateSeq;

    if (isInitial) {
      suppressSwitchTransitionOnce();
      toggle.disabled = true;
      batchInput.disabled = true;
    }

    try {
      const [enabledResult, batchResult] = await Promise.all([
        loadInitialEnabled(sendMessage, readEnabledFn),
        loadInitialBatchSize(sendMessage, readBatchSizeFn),
      ]);
      if (disposed || seq !== loadSeq) {
        return;
      }

      if (
        storageEnabledUpdateSeq === startStorageEnabledSeq &&
        (isInitial || (!toggleWriteInFlight && toggleWriteSeq === startToggleSeq))
      ) {
        if (!isInitial && enabledResult.ok && toggle.checked !== enabledResult.value) {
          suppressSwitchTransitionOnce();
          releaseSwitchTransitionSoon();
        }
        if (enabledResult.ok) {
          loadedEnabledKnown = true;
          lastEnabled = enabledResult.value;
          renderState(toggle, status, lastEnabled);
        } else {
          loadedEnabledKnown = false;
          lastEnabled = enabledResult.fallback;
          toggle.checked = lastEnabled;
          status.textContent = '读取开关状态失败，请重试切换';
        }
      }

      if (
        storageBatchUpdateSeq === startStorageBatchSeq &&
        (isInitial || (pendingWriteCount === 0 && saveSeq === startSaveSeq))
      ) {
        if (preserveDraft && (activeErrorKind !== null || saveErrorActive)) {
          if (batchResult.ok) {
            loadedBatchSizeKnown = true;
            lastValidBatchSize = batchResult.value;
            if (activeErrorKind !== null) {
              setBatchFeedback(
                batchInput,
                batchFeedback,
                true,
                formatBatchErrorText(activeErrorKind, lastValidBatchSize),
              );
            } else {
              setBatchFeedback(
                batchInput,
                batchFeedback,
                true,
                formatBatchSaveFailureText(lastValidBatchSize),
              );
            }
          }
        } else {
          activeErrorKind = null;
          saveErrorActive = false;
          if (batchResult.ok) {
            loadedBatchSizeKnown = true;
            lastValidBatchSize = batchResult.value;
            batchInput.value = String(lastValidBatchSize);
            setBatchFeedback(batchInput, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
          } else {
            loadedBatchSizeKnown = false;
            lastValidBatchSize = batchResult.fallback;
            batchInput.value = '';
            batchInput.setAttribute('aria-invalid', 'false');
            batchInput.classList.remove('is-invalid');
            batchFeedback.classList.add('is-error');
            batchFeedback.textContent = '读取当前配置失败，可输入新正整数保存';
          }
        }
      }
    } finally {
      if (isInitial && !disposed) {
        toggle.disabled = false;
        batchInput.disabled = false;
        releaseSwitchTransitionSoon();
      }
    }
  };

  addStorageChangeListener(handleStorageChange);
  offlineSelect.addEventListener('change', handleOfflineSelectChange);
  offlineDownloadBtn.addEventListener('click', handleDownloadClick);
  batchInput.addEventListener('input', handleBatchEvent);
  batchInput.addEventListener('compositionend', handleBatchEvent);
  toggle.addEventListener('change', handleToggleChange);

  // Start offline availability sync and OpenAI config load without blocking master toggle or batch input enablement.
  void syncOfflinePack(getSelectValue(offlineSelect));
  const initialSettingsLoad = loadSettings(true);
  void openaiSection.load();
  await initialSettingsLoad;

  return {
    async refresh(options?: RefreshSettingsPanelOptions): Promise<void> {
      if (disposed) return;
      const preserveDraft = options?.preserveDraft === true;
      const offlineSync = syncOfflinePack(
        getSelectValue(offlineSelect),
        options?.preserveOfflineError === true,
      );
      const openaiLoad = openaiSection.load({ preserveDraft });
      await loadSettings(false, preserveDraft);
      await Promise.all([offlineSync, openaiLoad]);
    },
    onPanelHide(): Promise<void> {
      openaiSection.resetApiKeyVisibility();
      if (disposed) return Promise.resolve();
      return openaiSection.flush({ silent: true });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      removeStorageChangeListener?.(handleStorageChange);
      unsubscribeOffline?.();
      offlineSelect.removeEventListener('change', handleOfflineSelectChange);
      offlineDownloadBtn.removeEventListener('click', handleDownloadClick);
      batchInput.removeEventListener('input', handleBatchEvent);
      batchInput.removeEventListener('compositionend', handleBatchEvent);
      toggle.removeEventListener('change', handleToggleChange);
      openaiSection.dispose();
      ownedAdapter?.stop();
    },
  };
}
