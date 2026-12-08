import { formatOpenAIErrorMessage } from '../shared/errors.ts';
import type { OpenAIError, OpenAIErrorCode } from '../shared/errors.ts';
import type { ExtensionResponse } from '../shared/messages.ts';
import {
  DEFAULT_OPENAI_REASONING_MODE,
  EMPTY_OPENAI_MODELS_STORE,
  MAX_OPENAI_LISTED_MODELS,
  MAX_OPENAI_MODEL_PROFILES,
  OPENAI_BASE_URL_PLACEHOLDER,
  OPENAI_PRESET_ENDPOINTS,
  isOpenAIModelsStorePayload,
  parseReasoningMode,
  parseStoredOpenAIModelsStore,
  readOpenAIModelsStore,
  validateAndNormalizeApiKey,
  validateAndNormalizeBaseUrl,
  validateOpenAIConfigForListModels,
  validateOpenAIConfigForTest,
  validateOpenAIModelsStoreForSave,
  writeOpenAIModelsStore,
} from '../shared/openai-config.ts';
import type {
  OpenAIConfig,
  OpenAIModelListItem,
  OpenAIModelProfile,
  OpenAIModelsStore,
  OpenAIReasoningMode,
} from '../shared/openai-config.ts';
import { getSelectValue, setSelectValue } from './panel-ui.ts';
import type { SendMessageFn, SettingsPanelMode } from './panel-ui.ts';

export type RequestHostPermissionFn = (originPattern: string) => Promise<boolean>;
export type WriteOpenAIModelsStoreFn = (store: OpenAIModelsStore) => Promise<OpenAIModelsStore | void>;

export interface ReasoningOption {
  readonly value: OpenAIReasoningMode;
  readonly label: string;
  readonly short: string;
}

export const REASONING_OPTIONS: ReadonlyArray<ReasoningOption> = Object.freeze([
  Object.freeze({ value: 'default', label: '默认（跟随模型）', short: '默认' }),
  Object.freeze({ value: 'off', label: '关闭思考', short: '关闭思考' }),
  Object.freeze({ value: 'minimal', label: '极低', short: '极低推理' }),
  Object.freeze({ value: 'low', label: '低', short: '低推理' }),
  Object.freeze({ value: 'medium', label: '中', short: '中推理' }),
  Object.freeze({ value: 'high', label: '高', short: '高推理' }),
]);

const REASONING_OPTION_MAP = new Map<OpenAIReasoningMode, ReasoningOption>(
  REASONING_OPTIONS.map((option) => [option.value, option]),
);

export function getReasoningOption(mode: OpenAIReasoningMode | undefined): ReasoningOption {
  if (mode !== undefined) {
    const found = REASONING_OPTION_MAP.get(mode);
    if (found) {
      return found;
    }
  }
  return REASONING_OPTIONS[0];
}

export interface OpenAISectionStorageChanges {
  models?: { newValue?: unknown };
  legacyConfig?: { newValue?: unknown };
}

export interface OpenAISectionDeps {
  mode: SettingsPanelMode;
  sendMessage: SendMessageFn;
  readOpenAIModelsStoreFn?: () => Promise<OpenAIModelsStore>;
  writeOpenAIModelsStoreFn?: WriteOpenAIModelsStoreFn;
  requestHostPermissionFn?: RequestHostPermissionFn;
  onStoreChange?: (store: OpenAIModelsStore, loaded: boolean) => void;
  onToast?: (message: string, isError?: boolean) => void;
  generateProfileId?: () => string;
}

export interface OpenAISectionHandle {
  load(options?: { preserveDraft?: boolean }): Promise<void>;
  handleStorageChange(changes: OpenAISectionStorageChanges): void;
  resetApiKeyVisibility(): void;
  closePopconfirm(): void;
  dispose(): void;
}

interface OpenAISectionElements {
  emptyState: HTMLElement;
  emptyAddBtn: HTMLButtonElement;
  modelsList: HTMLElement;
  newModelSlot: HTMLElement;
  addModelBtn: HTMLButtonElement;
  statusFeedback: HTMLElement;
}

type FeedbackTone = 'neutral' | 'error' | 'success';
type PersistOutcome =
  | { status: 'saved'; store: OpenAIModelsStore }
  | { status: 'stale' }
  | { status: 'failed'; message: string };

const SVG_NS = 'http://www.w3.org/2000/svg';
const NEW_PROFILE_SENTINEL = '__new__';
const MODELS_SUBTITLE = '仅在手动触发大模型翻译时调用，日常刷推绝不消耗额度';
const TESTING_MESSAGE = '正在测试连接…';
const TEST_SUCCESS_UNSAVED_MESSAGE = '连接成功（尚未保存，请点击「保存模型」生效）';
const TEST_SUCCESS_SAVED_MESSAGE = '连接成功（已校验当前思考/推理设置）';
const SAVE_FAILURE_MESSAGE = '模型配置保存失败，请稍后重试';
const STALE_SAVE_MESSAGE = '检测到更新的配置变更，请核对后重试保存';
const LOAD_FAILURE_MESSAGE = '读取模型列表失败，请重新打开设置面板后重试';
const ACTIVATE_FAILURE_MESSAGE = '切换启用模型失败，请稍后重试';
const STALE_ACTIVATE_MESSAGE = '模型列表已更新，请重新选择启用模型';
const DELETE_FAILURE_MESSAGE = '删除模型失败，请稍后重试';
const FALLBACK_TEST_FAILURE_MESSAGE = '连接测试失败，请稍后重试';
const FALLBACK_LIST_FAILURE_MESSAGE = '获取模型列表失败，可直接手动输入模型名';
const INVALID_NAME_MESSAGE = '备注名不能包含换行或控制字符';
const SHOW_KEY_LABEL = '显示密钥';
const HIDE_KEY_LABEL = '隐藏密钥';
const TRUNCATED_LIST_HINT = `仅展示前 ${MAX_OPENAI_LISTED_MODELS} 个，可直接手动输入模型名`;

const VALID_OPENAI_ERROR_CODES: Readonly<Record<OpenAIErrorCode, true>> = {
  OPENAI_NOT_CONFIGURED: true,
  OPENAI_INVALID_BASE_URL: true,
  OPENAI_INVALID_API_KEY: true,
  OPENAI_PERMISSION_DENIED: true,
  OPENAI_PERMISSION_NEEDS_GESTURE: true,
  OPENAI_AUTH_FAILED: true,
  OPENAI_QUOTA_EXCEEDED: true,
  OPENAI_RATE_LIMITED: true,
  OPENAI_MODEL_OR_ENDPOINT_NOT_FOUND: true,
  OPENAI_BAD_REQUEST: true,
  OPENAI_UNSUPPORTED_THINKING_OFF: true,
  OPENAI_UNSUPPORTED_REASONING: true,
  OPENAI_SERVER_ERROR: true,
  OPENAI_REDIRECT_BLOCKED: true,
  OPENAI_TIMEOUT: true,
  OPENAI_NETWORK_ERROR: true,
  OPENAI_INVALID_RESPONSE: true,
  OPENAI_CANCELLED: true,
};

let fallbackIdCounter = 0;

function hasAsciiControlChars(value: string): boolean {
  return /[\u0000-\u001F\u007F]/u.test(value);
}

function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return pathname.slice(0, end);
}

function extractHost(urlStr: string): string {
  const trimmed = urlStr.trim();
  if (!trimmed) {
    return '未填地址';
  }
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = stripTrailingSlashes(parsed.pathname);
    return parsed.host + (cleanedPath && cleanedPath !== '/' ? cleanedPath : '');
  } catch {
    return trimmed;
  }
}

function cloneStore(store: OpenAIModelsStore): OpenAIModelsStore {
  return {
    version: 2,
    activeId: store.activeId,
    profiles: store.profiles.map((profile) => ({ ...profile })),
  };
}

function clearChildren(node: Element): void {
  while (node.firstChild) {
    node.firstChild.remove();
  }
}

function setElementHidden(el: HTMLElement, hidden: boolean): void {
  el.hidden = hidden;
  if (hidden) {
    el.setAttribute('hidden', '');
  } else {
    el.removeAttribute('hidden');
  }
}

function isOpenAIErrorPayload(value: unknown): value is OpenAIError {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === 'string' &&
    Object.prototype.hasOwnProperty.call(VALID_OPENAI_ERROR_CODES, candidate.code) &&
    typeof candidate.message === 'string' &&
    candidate.message.trim().length > 0
  );
}

function isComposingInput(event: Event): boolean {
  return event.type === 'input' && (event as InputEvent).isComposing === true;
}

function createStrokeSvg(doc: Document, pathDefs: ReadonlyArray<string>, size: number, strokeWidth = '1.5'): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of pathDefs) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function createEyeIcon(doc: Document, revealed: boolean): SVGElement {
  if (!revealed) {
    const svg = createStrokeSvg(
      doc,
      ['M1.8 8C3.2 5.3 5.4 3.8 8 3.8c2.6 0 4.8 1.5 6.2 4.2-1.4 2.7-3.6 4.2-6.2 4.2-2.6 0-4.8-1.5-6.2-4.2z'],
      14,
      '1.4',
    );
    const pupil = doc.createElementNS(SVG_NS, 'circle');
    pupil.setAttribute('cx', '8');
    pupil.setAttribute('cy', '8');
    pupil.setAttribute('r', '1.8');
    svg.append(pupil);
    return svg;
  }
  return createStrokeSvg(
    doc,
    [
      'M2.25 2.25L13.75 13.75',
      'M6.4 4.02C6.92 3.84 7.45 3.75 8 3.75C10.6 3.75 12.85 5.25 14.25 8C13.66 9.16 12.89 10.12 11.98 10.84',
      'M9.72 11.94C9.17 12.14 8.6 12.25 8 12.25C5.4 12.25 3.15 10.75 1.75 8C2.41 6.7 3.31 5.65 4.38 4.9',
      'M6.59 6.59C6.22 6.96 6 7.46 6 8C6 9.1 6.9 10 8 10C8.54 10 9.04 9.78 9.41 9.41',
    ],
    14,
    '1.4',
  );
}

function setApiKeyToggleIcon(button: HTMLButtonElement, revealed: boolean): void {
  const doc = button.ownerDocument;
  clearChildren(button);
  button.append(createEyeIcon(doc, revealed));
}

function applyApiKeyVisibility(
  apiKeyInput: HTMLInputElement,
  apiKeyToggleBtn: HTMLButtonElement,
  revealed: boolean,
): void {
  const nextType = revealed ? 'text' : 'password';
  const nextLabel = revealed ? HIDE_KEY_LABEL : SHOW_KEY_LABEL;
  const nextPressed = revealed ? 'true' : 'false';
  const needsIconUpdate =
    apiKeyToggleBtn.getAttribute('aria-pressed') !== nextPressed ||
    apiKeyToggleBtn.querySelector('svg') === null;

  apiKeyInput.type = nextType;
  apiKeyInput.setAttribute('type', nextType);
  apiKeyToggleBtn.setAttribute('aria-pressed', nextPressed);
  apiKeyToggleBtn.setAttribute('aria-label', nextLabel);
  apiKeyToggleBtn.setAttribute('title', nextLabel);
  if (needsIconUpdate) {
    setApiKeyToggleIcon(apiKeyToggleBtn, revealed);
  }
}

export function resetApiKeyVisibilityElements(root: ParentNode): void {
  const secretInputs = root.querySelectorAll<HTMLInputElement>('[data-xat-secret-input="true"]');
  for (const input of Array.from(secretInputs)) {
    input.type = 'password';
    input.setAttribute('type', 'password');
  }
  const secretToggles = root.querySelectorAll<HTMLButtonElement>('[data-xat-secret-toggle="true"]');
  for (const button of Array.from(secretToggles)) {
    const needsIconUpdate =
      button.getAttribute('aria-pressed') !== 'false' ||
      button.querySelector('svg') === null;
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', SHOW_KEY_LABEL);
    button.setAttribute('title', SHOW_KEY_LABEL);
    if (needsIconUpdate) {
      setApiKeyToggleIcon(button, false);
    }
  }
}

function defaultRequestHostPermission(originPattern: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.request !== 'function') {
    return Promise.resolve(false);
  }
  return Promise.resolve(chrome.permissions.request({ origins: [originPattern] }));
}

function defaultGenerateProfileId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let candidate: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      candidate = `m-${crypto.randomUUID()}`;
    } else {
      fallbackIdCounter += 1;
      candidate = `m-${Date.now().toString(36)}-${fallbackIdCounter}`;
    }
    if (!existingIds.has(candidate) && !hasAsciiControlChars(candidate)) {
      return candidate;
    }
  }
  fallbackIdCounter += 1;
  return `m-${Date.now().toString(36)}-${fallbackIdCounter}-${existingIds.size}`;
}

function createEmptyIllustration(doc: Document): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 160 120');
  svg.setAttribute('width', '160');
  svg.setAttribute('height', '120');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const defs = doc.createElementNS(SVG_NS, 'defs');
  const pattern = doc.createElementNS(SVG_NS, 'pattern');
  pattern.setAttribute('id', 'lumno-hatch');
  pattern.setAttribute('width', '8');
  pattern.setAttribute('height', '8');
  pattern.setAttribute('patternUnits', 'userSpaceOnUse');
  pattern.setAttribute('patternTransform', 'rotate(45)');
  const line = doc.createElementNS(SVG_NS, 'line');
  line.setAttribute('x1', '0');
  line.setAttribute('y1', '0');
  line.setAttribute('x2', '0');
  line.setAttribute('y2', '8');
  line.setAttribute('stroke', 'var(--empty-hatch)');
  line.setAttribute('stroke-width', '1.5');
  pattern.append(line);
  defs.append(pattern);

  const outerTile = doc.createElementNS(SVG_NS, 'rect');
  outerTile.setAttribute('x', '10');
  outerTile.setAttribute('y', '10');
  outerTile.setAttribute('width', '140');
  outerTile.setAttribute('height', '100');
  outerTile.setAttribute('rx', '16');
  outerTile.setAttribute('fill', 'var(--empty-tile)');
  outerTile.setAttribute('stroke', 'var(--surface-border)');

  const hatchOverlay = doc.createElementNS(SVG_NS, 'rect');
  hatchOverlay.setAttribute('x', '10');
  hatchOverlay.setAttribute('y', '10');
  hatchOverlay.setAttribute('width', '140');
  hatchOverlay.setAttribute('height', '100');
  hatchOverlay.setAttribute('rx', '16');
  hatchOverlay.setAttribute('fill', 'url(#lumno-hatch)');

  const innerCard = doc.createElementNS(SVG_NS, 'rect');
  innerCard.setAttribute('x', '30');
  innerCard.setAttribute('y', '28');
  innerCard.setAttribute('width', '100');
  innerCard.setAttribute('height', '64');
  innerCard.setAttribute('rx', '11');
  innerCard.setAttribute('fill', 'var(--empty-card)');
  innerCard.setAttribute('stroke', 'var(--surface-border)');

  const dots = [42, 50, 58].map((cx) => {
    const circle = doc.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', String(cx));
    circle.setAttribute('cy', '39');
    circle.setAttribute('r', '2.2');
    circle.setAttribute('fill', 'var(--empty-line)');
    return circle;
  });

  const bar1 = doc.createElementNS(SVG_NS, 'rect');
  bar1.setAttribute('x', '40');
  bar1.setAttribute('y', '50');
  bar1.setAttribute('width', '52');
  bar1.setAttribute('height', '6');
  bar1.setAttribute('rx', '3');
  bar1.setAttribute('fill', 'var(--empty-line)');

  const bar2 = doc.createElementNS(SVG_NS, 'rect');
  bar2.setAttribute('x', '40');
  bar2.setAttribute('y', '62');
  bar2.setAttribute('width', '76');
  bar2.setAttribute('height', '5');
  bar2.setAttribute('rx', '2.5');
  bar2.setAttribute('fill', 'var(--empty-line)');
  bar2.setAttribute('opacity', '0.7');

  const cta = doc.createElementNS(SVG_NS, 'rect');
  cta.setAttribute('x', '40');
  cta.setAttribute('y', '73');
  cta.setAttribute('width', '38');
  cta.setAttribute('height', '10');
  cta.setAttribute('rx', '5');
  cta.setAttribute('fill', 'var(--accent-brand)');

  const plus = doc.createElementNS(SVG_NS, 'path');
  plus.setAttribute('d', 'M55 78h8M59 74v8');
  plus.setAttribute('stroke', '#ffffff');
  plus.setAttribute('stroke-width', '1.5');
  plus.setAttribute('stroke-linecap', 'round');

  svg.append(defs, outerTile, hatchOverlay, innerCard, ...dots, bar1, bar2, cta, plus);
  return svg;
}

export function buildOpenAISectionElement(doc: Document): HTMLElement {
  const section = doc.createElement('section');
  section.id = 'openai-section';
  section.className = 'section-block openai-section';
  section.setAttribute('aria-labelledby', 'openai-config-title');

  const head = doc.createElement('div');
  head.className = 'section-head';

  const title = doc.createElement('h2');
  title.id = 'openai-config-title';
  title.className = 'section-title';

  const titleIcon = doc.createElementNS(SVG_NS, 'svg');
  titleIcon.setAttribute('viewBox', '0 0 16 16');
  titleIcon.setAttribute('width', '15');
  titleIcon.setAttribute('height', '15');
  titleIcon.setAttribute('fill', 'none');
  titleIcon.setAttribute('stroke', 'currentColor');
  titleIcon.setAttribute('stroke-width', '1.5');
  titleIcon.setAttribute('stroke-linecap', 'round');
  titleIcon.setAttribute('stroke-linejoin', 'round');
  titleIcon.setAttribute('aria-hidden', 'true');
  const titleRect = doc.createElementNS(SVG_NS, 'rect');
  titleRect.setAttribute('x', '2.5');
  titleRect.setAttribute('y', '3');
  titleRect.setAttribute('width', '11');
  titleRect.setAttribute('height', '10');
  titleRect.setAttribute('rx', '2.5');
  const titlePath = doc.createElementNS(SVG_NS, 'path');
  titlePath.setAttribute('d', 'M5.5 7h5M5.5 9.5h3');
  titleIcon.append(titleRect, titlePath);

  const titleText = doc.createElement('span');
  titleText.textContent = 'OpenAI 兼容模型';
  title.append(titleIcon, titleText);
  head.append(title);

  const sub = doc.createElement('p');
  sub.className = 'section-sub';
  sub.textContent = MODELS_SUBTITLE;

  const emptyState = doc.createElement('div');
  emptyState.id = 'models-empty';
  emptyState.className = 'empty-state';
  setElementHidden(emptyState, true);

  const emptyTitle = doc.createElement('p');
  emptyTitle.className = 'empty-title';
  emptyTitle.textContent = '还没有配置大模型';

  const emptyDesc = doc.createElement('p');
  emptyDesc.className = 'empty-desc';
  emptyDesc.textContent = '添加 DeepSeek 或 GPT 等 OpenAI 兼容模型，随时手动精翻推文与长文';

  const emptyAddBtn = doc.createElement('button');
  emptyAddBtn.id = 'empty-add-btn';
  emptyAddBtn.type = 'button';
  emptyAddBtn.className = 'btn btn-primary';
  emptyAddBtn.textContent = '添加第一个模型';

  emptyState.append(createEmptyIllustration(doc), emptyTitle, emptyDesc, emptyAddBtn);

  const modelsList = doc.createElement('div');
  modelsList.id = 'models-list';
  modelsList.className = 'models-list';

  const newModelSlot = doc.createElement('div');
  newModelSlot.id = 'new-model-slot';

  const addModelBtn = doc.createElement('button');
  addModelBtn.id = 'add-model-btn';
  addModelBtn.type = 'button';
  addModelBtn.className = 'add-dashed-btn';
  const addText = doc.createElement('span');
  addText.textContent = '添加新模型';
  addModelBtn.append(createStrokeSvg(doc, ['M8 3.2v9.6M3.2 8h9.6'], 15, '1.7'), addText);

  const statusFeedback = doc.createElement('p');
  statusFeedback.id = 'models-status-feedback';
  statusFeedback.className = 'inline-feedback';
  statusFeedback.setAttribute('role', 'status');
  statusFeedback.setAttribute('aria-live', 'polite');

  section.append(head, sub, emptyState, modelsList, newModelSlot, addModelBtn, statusFeedback);
  return section;
}

function getOpenAISectionElements(root: ParentNode): OpenAISectionElements {
  const emptyState = root.querySelector<HTMLElement>('#models-empty');
  const emptyAddBtn = root.querySelector<HTMLButtonElement>('#empty-add-btn');
  const modelsList = root.querySelector<HTMLElement>('#models-list');
  const newModelSlot = root.querySelector<HTMLElement>('#new-model-slot');
  const addModelBtn = root.querySelector<HTMLButtonElement>('#add-model-btn');
  const statusFeedback = root.querySelector<HTMLElement>('#models-status-feedback');

  if (!emptyState || !emptyAddBtn || !modelsList || !newModelSlot || !addModelBtn || !statusFeedback) {
    throw new Error('OpenAI section elements missing');
  }

  return {
    emptyState,
    emptyAddBtn,
    modelsList,
    newModelSlot,
    addModelBtn,
    statusFeedback,
  };
}

function setFieldInvalid(input: HTMLInputElement, invalid: boolean, wrapper?: HTMLElement | null): void {
  input.setAttribute('aria-invalid', invalid ? 'true' : 'false');
  if (invalid) {
    input.classList.add('is-invalid');
  } else {
    input.classList.remove('is-invalid');
  }
  if (wrapper) {
    wrapper.setAttribute('data-invalid', invalid ? 'true' : 'false');
  }
}

function setFeedbackElement(el: HTMLElement, message: string, tone: FeedbackTone): void {
  el.classList.remove('is-error', 'is-success');
  if (tone === 'error') {
    el.classList.add('is-error');
  } else if (tone === 'success') {
    el.classList.add('is-success');
  }
  el.textContent = message;
}

interface IndexedModelListItem extends OpenAIModelListItem {
  readonly lowerId: string;
}

function normalizeModelListItems(raw: unknown): IndexedModelListItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: IndexedModelListItem[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.id === 'string' && record.id.trim().length > 0 && !hasAsciiControlChars(record.id)) {
      result.push({ id: record.id, lowerId: record.id.toLowerCase(), chat: Boolean(record.chat) });
    }
  }
  return result;
}

function isProfileUnchanged(saved: OpenAIModelProfile, draft: {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoning: OpenAIReasoningMode;
}): boolean {
  const effectiveName = draft.name.trim() || draft.model;
  return (
    saved.name === effectiveName &&
    saved.baseUrl === draft.baseUrl &&
    saved.apiKey === draft.apiKey &&
    saved.model === draft.model &&
    saved.reasoning === draft.reasoning
  );
}

export function bindOpenAISection(root: ParentNode, deps: OpenAISectionDeps): OpenAISectionHandle {
  const { mode, sendMessage } = deps;
  const readOpenAIModelsStoreFn = deps.readOpenAIModelsStoreFn ?? (() => readOpenAIModelsStore());
  const writeOpenAIModelsStoreFn: WriteOpenAIModelsStoreFn =
    deps.writeOpenAIModelsStoreFn ?? ((store) => writeOpenAIModelsStore(store));
  const requestHostPermissionFn = deps.requestHostPermissionFn ?? defaultRequestHostPermission;
  const onStoreChange = deps.onStoreChange;
  const onToast = deps.onToast;

  const {
    emptyState,
    emptyAddBtn,
    modelsList,
    newModelSlot,
    addModelBtn,
    statusFeedback,
  } = getOpenAISectionElements(root);

  const doc = modelsList.ownerDocument;
  const rootEventTarget = root as EventTarget;

  let disposed = false;
  let loaded = false;
  let loadFailed = false;
  let hasV2ModelsKey = false;
  let store: OpenAIModelsStore = cloneStore(EMPTY_OPENAI_MODELS_STORE);
  let committedActiveId: string | null = null;
  let editingId: string | null = null;
  let popconfirmId: string | null = null;

  let saveSeq = 0;
  let latestValidSaveSeq = 0;
  let latestCommittedSeq = 0;
  let latestFallbackWriteSeq = 0;
  let pendingWriteCount = 0;
  let storageUpdateSeq = 0;
  let loadSeq = 0;
  let listSeq = 0;
  let editorTestSeq = 0;
  let testingEditor = false;
  let savingEditor = false;
  let fallbackWriteChain: Promise<void> = Promise.resolve();
  const quickTestSeqById = new Map<string, number>();
  const inFlightQuickTestIds = new Set<string>();

  let activeEditorCleanup: (() => void) | null = null;

  const teardownEditorListeners = (): void => {
    if (activeEditorCleanup) {
      activeEditorCleanup();
      activeEditorCleanup = null;
    }
    testingEditor = false;
    savingEditor = false;
  };

  const notifyStore = (): void => {
    onStoreChange?.(cloneStore(store), loaded);
  };

  const emitToast = (message: string, isError = false): void => {
    onToast?.(message, isError);
  };

  const updateAddButtonState = (): void => {
    const hasModels = store.profiles.length > 0;
    const showingNewForm = editingId === NEW_PROFILE_SENTINEL;
    const atLimit = store.profiles.length >= MAX_OPENAI_MODEL_PROFILES;

    setElementHidden(emptyState, !loaded || hasModels || showingNewForm);
    setElementHidden(addModelBtn, showingNewForm || (loaded && !hasModels));
    addModelBtn.disabled = !loaded || atLimit;
    emptyAddBtn.disabled = !loaded || atLimit;
    if (!loaded) {
      addModelBtn.setAttribute('title', loadFailed ? LOAD_FAILURE_MESSAGE : '正在读取模型列表…');
    } else if (atLimit) {
      addModelBtn.setAttribute('title', `最多支持保存 ${MAX_OPENAI_MODEL_PROFILES} 套模型配置`);
    } else {
      addModelBtn.removeAttribute('title');
    }
  };

  const syncPopconfirmDom = (): void => {
    const popconfirms = modelsList.querySelectorAll<HTMLElement>('.popconfirm');
    for (const pop of Array.from(popconfirms)) {
      const id = pop.getAttribute('data-model-id');
      setElementHidden(pop, popconfirmId === null || id !== popconfirmId);
    }
  };

  const findDeleteButtonById = (id: string): HTMLButtonElement | null => {
    const cards = modelsList.querySelectorAll<HTMLElement>('.model-item');
    for (const card of Array.from(cards)) {
      if (card.getAttribute('data-model-id') === id) {
        return card.querySelector<HTMLButtonElement>('button[data-action="delete-model"]');
      }
    }
    return null;
  };

  const closePopconfirm = (restoreFocus = false): void => {
    if (popconfirmId === null) {
      return;
    }
    const targetId = popconfirmId;
    popconfirmId = null;
    syncPopconfirmDom();
    if (restoreFocus) {
      const delBtn = findDeleteButtonById(targetId);
      if (delBtn && delBtn.isConnected && typeof delBtn.focus === 'function') {
        delBtn.focus();
      }
    }
  };

  const syncActiveRowDom = (): void => {
    const cards = modelsList.querySelectorAll<HTMLElement>('.model-item');
    for (const card of Array.from(cards)) {
      const id = card.getAttribute('data-model-id');
      const isActive = id !== null && id === store.activeId;
      card.setAttribute('data-active', isActive ? 'true' : 'false');
      const selectArea = card.querySelector<HTMLElement>('.model-select-area');
      if (selectArea) {
        selectArea.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      }
      const headLine = card.querySelector<HTMLElement>('.model-head-line');
      if (!headLine) {
        continue;
      }
      const existingPill = headLine.querySelector<HTMLElement>('.active-pill');
      if (isActive && !existingPill) {
        const pill = doc.createElement('span');
        pill.className = 'active-pill';
        pill.textContent = '当前启用';
        const nameSpan = headLine.querySelector('.model-name');
        if (nameSpan && nameSpan.nextSibling) {
          headLine.insertBefore(pill, nameSpan.nextSibling);
        } else {
          headLine.append(pill);
        }
      } else if (!isActive && existingPill) {
        existingPill.remove();
      }
    }
  };

  const enqueueFallbackWrite = (
    seq: number,
    startStorageSeq: number,
    nextStore: OpenAIModelsStore,
  ): Promise<'saved' | 'stale'> => {
    const isStale = (): boolean =>
      seq < latestValidSaveSeq ||
      seq <= latestCommittedSeq ||
      seq < latestFallbackWriteSeq ||
      storageUpdateSeq !== startStorageSeq;
    if (isStale()) {
      return Promise.resolve('stale');
    }
    const run = fallbackWriteChain.then(async (): Promise<'saved' | 'stale'> => {
      if (isStale()) {
        return 'stale';
      }
      latestFallbackWriteSeq = seq;
      await writeOpenAIModelsStoreFn(nextStore);
      return 'saved';
    });
    fallbackWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const persistStore = (candidate: OpenAIModelsStore, fallbackErrMsg: string): Promise<PersistOutcome> => {
    const validated = validateOpenAIModelsStoreForSave(candidate);
    if (!validated.ok) {
      return Promise.resolve({ status: 'failed', message: validated.error.message });
    }

    const payload = cloneStore(validated.store);
    saveSeq += 1;
    const seq = saveSeq;
    const startStorageSeq = storageUpdateSeq;
    latestValidSaveSeq = seq;
    pendingWriteCount += 1;

    let sendPromise: Promise<ExtensionResponse | null | undefined>;
    try {
      sendPromise = Promise.resolve(sendMessage({ type: 'SET_OPENAI_MODELS', store: payload }));
    } catch (error) {
      sendPromise = Promise.reject(error);
    }

    return (async (): Promise<PersistOutcome> => {
      let outcome: 'saved' | 'stale' | 'failed' = 'failed';
      let committed: OpenAIModelsStore = payload;
      let serverError: OpenAIError | null = null;
      try {
        const response = await sendPromise;
        if (response == null) {
          outcome = await enqueueFallbackWrite(seq, startStorageSeq, payload);
        } else if (response.ok) {
          outcome = 'saved';
          if ('openaiModels' in response && isOpenAIModelsStorePayload(response.openaiModels)) {
            committed = parseStoredOpenAIModelsStore(response.openaiModels);
          }
        } else if ('openaiError' in response && isOpenAIErrorPayload(response.openaiError)) {
          serverError = response.openaiError;
        }
      } catch {
        outcome = 'failed';
      } finally {
        pendingWriteCount -= 1;
      }

      if (outcome === 'stale') {
        return { status: 'stale' };
      }
      if (outcome === 'saved') {
        hasV2ModelsKey = true;
        loaded = true;
        loadFailed = false;
        if (seq > latestCommittedSeq) {
          latestCommittedSeq = seq;
          store = cloneStore(committed);
          committedActiveId = committed.activeId;
          notifyStore();
        }
        return { status: 'saved', store: cloneStore(committed) };
      }
      return {
        status: 'failed',
        message: serverError ? serverError.message : fallbackErrMsg,
      };
    })();
  };

  const resetApiKeyVisibility = (): void => {
    resetApiKeyVisibilityElements(root);
  };

  const closeEditorWithoutSaving = (): void => {
    resetApiKeyVisibility();
    listSeq += 1;
    editorTestSeq += 1;
    editingId = null;
    renderModels();
  };

  const buildEditor = (profile: OpenAIModelProfile, isNew: boolean): HTMLElement => {
    const cleanups: Array<() => void> = [];
    const listen = (target: EventTarget, type: string, handler: EventListener): void => {
      target.addEventListener(type, handler);
      cleanups.push(() => target.removeEventListener(type, handler));
    };

    const card = doc.createElement('div');
    card.className = isNew ? 'editor-card is-new' : 'editor-card';
    card.setAttribute('data-editor-mode', isNew ? 'new' : 'edit');
    if (!isNew) {
      card.setAttribute('data-profile-id', profile.id);
    }

    let fetchedModels: IndexedModelListItem[] = [];
    let fetchedChatCount = 0;
    let fetchedTruncated = false;
    let showAllModels = false;
    let pickerOpen = false;
    let fetchingModels = false;

    const uid = isNew ? 'new' : profile.id;
    const feedbackId = `model-feedback-${uid}`;

    const presetButtons: HTMLButtonElement[] = [];
    if (isNew) {
      const presetBar = doc.createElement('div');
      presetBar.className = 'preset-bar';
      const pLabel = doc.createElement('span');
      pLabel.className = 'preset-label';
      pLabel.textContent = '快捷填入：';
      presetBar.append(pLabel);

      for (const preset of OPENAI_PRESET_ENDPOINTS) {
        const pBtn = doc.createElement('button');
        pBtn.type = 'button';
        pBtn.className = 'preset-pill';
        pBtn.setAttribute('data-preset-id', preset.id);
        pBtn.textContent = preset.label;
        listen(pBtn, 'click', () => {
          if (disposed || testingEditor || savingEditor) {
            return;
          }
          nameInput.value = preset.defaultName;
          urlInput.value = preset.baseUrl;
          modelInput.value = preset.defaultModel;
          setSelectValue(reasoningSelect, preset.defaultReasoning);
          setFieldInvalid(nameInput, false);
          setFieldInvalid(urlInput, false);
          setFieldInvalid(modelInput, false);
          invalidatePendingModelFetch();
          closePicker();
          setFeedbackElement(feedback, '', 'neutral');
        });
        presetButtons.push(pBtn);
        presetBar.append(pBtn);
      }
      card.append(presetBar);
    }

    const grid = doc.createElement('div');
    grid.className = 'field-grid';

    // 1. Base URL
    const urlField = doc.createElement('div');
    urlField.className = 'field full';
    const urlLabel = doc.createElement('label');
    urlLabel.className = 'field-label';
    urlLabel.setAttribute('for', `model-url-${uid}`);
    urlLabel.textContent = '接口地址（Base URL）';
    const urlInput = doc.createElement('input');
    urlInput.id = `model-url-${uid}`;
    urlInput.name = 'model-base-url';
    urlInput.type = 'text';
    urlInput.setAttribute('type', 'text');
    urlInput.setAttribute('inputmode', 'url');
    urlInput.setAttribute('autocomplete', 'off');
    urlInput.setAttribute('spellcheck', 'false');
    urlInput.className = 'text-input is-mono';
    urlInput.placeholder = OPENAI_BASE_URL_PLACEHOLDER;
    urlInput.setAttribute('placeholder', OPENAI_BASE_URL_PLACEHOLDER);
    urlInput.setAttribute('aria-describedby', feedbackId);
    urlInput.setAttribute('aria-invalid', 'false');
    urlInput.value = profile.baseUrl;
    urlField.append(urlLabel, urlInput);

    // 2. API Key
    const keyField = doc.createElement('div');
    keyField.className = 'field full';
    const keyLabel = doc.createElement('label');
    keyLabel.className = 'field-label';
    keyLabel.setAttribute('for', `model-key-${uid}`);
    keyLabel.textContent = '密钥（API Key）';
    const secretWrap = doc.createElement('div');
    secretWrap.className = 'secret-wrap';
    secretWrap.setAttribute('data-invalid', 'false');

    const keyInput = doc.createElement('input');
    keyInput.id = `model-key-${uid}`;
    keyInput.name = 'model-api-key';
    keyInput.type = 'password';
    keyInput.setAttribute('type', 'password');
    keyInput.setAttribute('autocomplete', 'new-password');
    keyInput.setAttribute('spellcheck', 'false');
    keyInput.setAttribute('data-xat-secret-input', 'true');
    keyInput.className = 'text-input is-mono';
    keyInput.placeholder = 'sk-...';
    keyInput.setAttribute('placeholder', 'sk-...');
    keyInput.setAttribute('aria-describedby', feedbackId);
    keyInput.setAttribute('aria-invalid', 'false');
    keyInput.value = profile.apiKey;

    const eyeBtn = doc.createElement('button');
    eyeBtn.type = 'button';
    eyeBtn.className = 'icon-btn';
    eyeBtn.setAttribute('data-xat-secret-toggle', 'true');
    eyeBtn.setAttribute('aria-label', SHOW_KEY_LABEL);
    eyeBtn.setAttribute('aria-pressed', 'false');
    eyeBtn.setAttribute('title', SHOW_KEY_LABEL);
    eyeBtn.append(createEyeIcon(doc, false));

    listen(eyeBtn, 'click', () => {
      if (disposed) {
        return;
      }
      const currentlyRevealed = keyInput.getAttribute('type') === 'text' || keyInput.type === 'text';
      applyApiKeyVisibility(keyInput, eyeBtn, !currentlyRevealed);
    });

    if (mode === 'modal') {
      const stopClipboardPropagation: EventListener = (event) => {
        event.stopPropagation();
      };
      listen(keyInput, 'paste', stopClipboardPropagation);
      listen(keyInput, 'copy', stopClipboardPropagation);
      listen(keyInput, 'cut', stopClipboardPropagation);
    }

    secretWrap.append(keyInput, eyeBtn);
    keyField.append(keyLabel, secretWrap);

    // 3. Model + Fetch Models button + Picker Panel
    const modelField = doc.createElement('div');
    modelField.className = 'field full';
    const modelLabel = doc.createElement('label');
    modelLabel.className = 'field-label';
    modelLabel.setAttribute('for', `model-id-${uid}`);
    modelLabel.textContent = '模型名（Model）';

    const modelInputRow = doc.createElement('div');
    modelInputRow.className = 'model-input-row';

    const modelInput = doc.createElement('input');
    modelInput.id = `model-id-${uid}`;
    modelInput.name = 'model-id';
    modelInput.type = 'text';
    modelInput.setAttribute('type', 'text');
    modelInput.setAttribute('autocomplete', 'off');
    modelInput.setAttribute('spellcheck', 'false');
    modelInput.className = 'text-input is-mono';
    modelInput.placeholder = '可直接输入，或点右侧获取模型列表';
    modelInput.setAttribute('placeholder', '可直接输入，或点右侧获取模型列表');
    modelInput.setAttribute('aria-describedby', feedbackId);
    modelInput.setAttribute('aria-invalid', 'false');
    modelInput.value = profile.model;

    const fetchBtn = doc.createElement('button');
    fetchBtn.type = 'button';
    fetchBtn.className = 'btn btn-secondary btn-sm';
    fetchBtn.setAttribute('data-action', 'fetch-models');
    fetchBtn.setAttribute('aria-busy', 'false');
    const fetchBtnText = doc.createElement('span');
    fetchBtnText.className = 'btn-text';
    fetchBtnText.append(createStrokeSvg(doc, ['M13.5 8a5.5 5.5 0 11-1.4-3.7', 'M13.5 2.8v2.7h-2.7'], 13, '1.5'));
    const fetchLabelSpan = doc.createElement('span');
    fetchLabelSpan.textContent = '获取模型';
    fetchBtnText.append(fetchLabelSpan);
    const fetchSpinner = doc.createElement('span');
    fetchSpinner.className = 'btn-spinner';
    fetchSpinner.setAttribute('aria-hidden', 'true');
    fetchBtn.append(fetchBtnText, fetchSpinner);

    modelInputRow.append(modelInput, fetchBtn);

    const pickerPanel = doc.createElement('div');
    pickerPanel.className = 'model-picker-panel';
    pickerPanel.setAttribute('data-show-all', 'false');
    setElementHidden(pickerPanel, true);

    const pickerToolbar = doc.createElement('div');
    pickerToolbar.className = 'picker-toolbar';

    const pickerSearch = doc.createElement('input');
    pickerSearch.id = `model-search-${uid}`;
    pickerSearch.name = 'model-search';
    pickerSearch.type = 'search';
    pickerSearch.setAttribute('type', 'search');
    pickerSearch.setAttribute('autocomplete', 'off');
    pickerSearch.setAttribute('spellcheck', 'false');
    pickerSearch.className = 'picker-search';
    pickerSearch.placeholder = '筛选模型名称…';
    pickerSearch.setAttribute('aria-label', '筛选模型名称');

    const pickerClose = doc.createElement('button');
    pickerClose.type = 'button';
    pickerClose.className = 'icon-btn';
    pickerClose.setAttribute('aria-label', '关闭模型列表');
    pickerClose.append(createStrokeSvg(doc, ['M4 4l8 8', 'M12 4l-8 8'], 13, '1.5'));
    pickerToolbar.append(pickerSearch, pickerClose);

    const pickerMeta = doc.createElement('div');
    pickerMeta.className = 'picker-meta';
    const pickerCountText = doc.createElement('span');
    pickerCountText.className = 'lumno-num-tabular';
    const pickerToggleAll = doc.createElement('button');
    pickerToggleAll.type = 'button';
    pickerToggleAll.className = 'picker-toggle-btn';
    setElementHidden(pickerToggleAll, true);
    pickerMeta.append(pickerCountText, pickerToggleAll);

    const pickerTruncatedHint = doc.createElement('p');
    pickerTruncatedHint.className = 'picker-truncated-hint';
    pickerTruncatedHint.textContent = TRUNCATED_LIST_HINT;
    setElementHidden(pickerTruncatedHint, true);

    const pickerList = doc.createElement('div');
    pickerList.className = 'picker-list';
    pickerList.setAttribute('role', 'listbox');
    pickerList.setAttribute('aria-label', '可选模型列表');

    pickerPanel.append(pickerToolbar, pickerMeta, pickerTruncatedHint, pickerList);
    modelField.append(modelLabel, modelInputRow, pickerPanel);

    // 4. Display Name (left) + Reasoning/Thinking Control (right)
    const nameField = doc.createElement('div');
    nameField.className = 'field';
    const nameLabel = doc.createElement('label');
    nameLabel.className = 'field-label';
    nameLabel.setAttribute('for', `model-name-${uid}`);
    nameLabel.textContent = '备注名（选填）';
    const nameInput = doc.createElement('input');
    nameInput.id = `model-name-${uid}`;
    nameInput.name = 'model-display-name';
    nameInput.type = 'text';
    nameInput.setAttribute('type', 'text');
    nameInput.setAttribute('autocomplete', 'off');
    nameInput.className = 'text-input';
    nameInput.placeholder = '例如 DeepSeek 极速';
    nameInput.setAttribute('placeholder', '例如 DeepSeek 极速');
    nameInput.setAttribute('aria-invalid', 'false');
    nameInput.value = profile.name;
    nameField.append(nameLabel, nameInput);

    const reasonField = doc.createElement('div');
    reasonField.className = 'field';
    const reasonLabelRow = doc.createElement('div');
    reasonLabelRow.className = 'field-label-row';
    const reasonLabel = doc.createElement('label');
    reasonLabel.className = 'field-label';
    reasonLabel.setAttribute('for', `model-reasoning-${uid}`);
    reasonLabel.textContent = '思考 / 推理控制';

    const infoWrap = doc.createElement('span');
    infoWrap.className = 'info-wrap';
    const infoBtn = doc.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'info-btn';
    infoBtn.setAttribute('aria-label', '查看思考与推理说明');
    const tooltipId = `model-reasoning-tip-${uid}`;
    infoBtn.setAttribute('aria-describedby', tooltipId);
    infoBtn.append(createStrokeSvg(doc, ['M8 14A6 6 0 108 2a6 6 0 000 12z', 'M8 7.5v3.2', 'M8 5.2h.01'], 14, '1.5'));

    const tooltip = doc.createElement('span');
    tooltip.id = tooltipId;
    tooltip.className = 'paper-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.textContent = '用于控制推理模型的思考深度。翻译场景建议选「关闭思考」或「极低」以加快速度；普通非推理模型选「默认」即可。';
    infoWrap.append(infoBtn, tooltip);
    reasonLabelRow.append(reasonLabel, infoWrap);

    const reasoningSelect = doc.createElement('select');
    reasoningSelect.id = `model-reasoning-${uid}`;
    reasoningSelect.className = 'lumno-select';
    reasoningSelect.setAttribute('name', 'model-reasoning');
    const initialReasoning = parseReasoningMode(profile.reasoning) ?? DEFAULT_OPENAI_REASONING_MODE;
    for (const option of REASONING_OPTIONS) {
      const optEl = doc.createElement('option');
      optEl.value = option.value;
      optEl.textContent = option.label;
      if (option.value === initialReasoning) {
        optEl.selected = true;
        optEl.setAttribute('selected', '');
      }
      reasoningSelect.append(optEl);
    }
    setSelectValue(reasoningSelect, initialReasoning);
    reasonField.append(reasonLabelRow, reasoningSelect);

    grid.append(urlField, keyField, modelField, nameField, reasonField);
    card.append(grid);

    const feedback = doc.createElement('p');
    feedback.id = feedbackId;
    feedback.className = 'editor-feedback';
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    card.append(feedback);

    const actions = doc.createElement('div');
    actions.className = 'editor-actions';

    const testBtn = doc.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'btn btn-secondary btn-sm';
    testBtn.setAttribute('data-action', 'test-model');
    testBtn.setAttribute('aria-busy', 'false');
    const testText = doc.createElement('span');
    testText.className = 'btn-text';
    testText.textContent = '测试连接';
    const testSpinner = doc.createElement('span');
    testSpinner.className = 'btn-spinner';
    testSpinner.setAttribute('aria-hidden', 'true');
    testBtn.append(testText, testSpinner);

    const rightBtns = doc.createElement('div');
    rightBtns.className = 'editor-actions-right';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-sm';
    cancelBtn.setAttribute('data-action', 'cancel-model');
    cancelBtn.textContent = '取消';

    const saveBtn = doc.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary btn-sm';
    saveBtn.setAttribute('data-action', 'save-model');
    saveBtn.textContent = '保存模型';

    rightBtns.append(cancelBtn, saveBtn);
    actions.append(testBtn, rightBtns);
    card.append(actions);

    const setEditorControlsDisabled = (disabled: boolean): void => {
      urlInput.disabled = disabled;
      keyInput.disabled = disabled;
      modelInput.disabled = disabled;
      nameInput.disabled = disabled;
      reasoningSelect.disabled = disabled;
      fetchBtn.disabled = disabled || fetchingModels;
      testBtn.disabled = disabled;
      saveBtn.disabled = disabled;
      for (const presetBtn of presetButtons) {
        presetBtn.disabled = disabled;
      }
    };

    const closePicker = (): void => {
      pickerOpen = false;
      setElementHidden(pickerPanel, true);
    };

    const invalidatePendingModelFetch = (): void => {
      if (fetchingModels) {
        listSeq += 1;
        fetchingModels = false;
        fetchBtn.setAttribute('aria-busy', 'false');
        fetchBtn.disabled = testingEditor || savingEditor;
      }
    };

    const renderPickerList = (): void => {
      clearChildren(pickerList);
      const query = pickerSearch.value.trim().toLowerCase();
      const chatCount = fetchedChatCount;
      const hasFilteredOut = fetchedModels.length > chatCount;

      pickerPanel.setAttribute('data-show-all', showAllModels ? 'true' : 'false');
      setElementHidden(pickerTruncatedHint, !fetchedTruncated);

      const visible: IndexedModelListItem[] = [];
      for (const entry of fetchedModels) {
        if (!showAllModels && !entry.chat) {
          continue;
        }
        if (query && !entry.lowerId.includes(query)) {
          continue;
        }
        visible.push(entry);
      }

      pickerCountText.textContent = showAllModels
        ? `全部模型 ${visible.length} 个`
        : `共 ${visible.length} 个可用对话模型`;

      setElementHidden(pickerToggleAll, !hasFilteredOut);
      if (hasFilteredOut) {
        pickerToggleAll.textContent = showAllModels
          ? `仅看对话模型 (${chatCount})`
          : `显示全部 (${fetchedModels.length})`;
      }

      if (visible.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'picker-empty';
        empty.textContent =
          fetchedModels.length === 0
            ? '接口返回了空模型列表，可直接手动输入模型名'
            : '没有匹配的模型，也可直接在上方输入框手填';
        pickerList.append(empty);
        return;
      }

      const currentVal = modelInput.value.trim();
      const fragment = doc.createDocumentFragment();
      for (const entry of visible) {
        const optBtn = doc.createElement('button');
        optBtn.type = 'button';
        optBtn.className = 'picker-option';
        optBtn.setAttribute('role', 'option');
        optBtn.setAttribute('data-model-option', entry.id);
        optBtn.title = entry.id;
        optBtn.setAttribute('aria-selected', entry.id === currentVal ? 'true' : 'false');

        const idSpan = doc.createElement('span');
        idSpan.className = 'picker-option-id';
        idSpan.textContent = entry.id;
        optBtn.append(idSpan);

        if (!entry.chat) {
          const tag = doc.createElement('span');
          tag.className = 'picker-tag';
          tag.textContent = '非翻译';
          optBtn.append(tag);
        }

        fragment.append(optBtn);
      }
      pickerList.append(fragment);
    };

    const applyErrorHighlights = (error: OpenAIError): void => {
      setFieldInvalid(urlInput, false);
      setFieldInvalid(keyInput, false, secretWrap);
      setFieldInvalid(modelInput, false);

      if (error.code === 'OPENAI_NOT_CONFIGURED' && Array.isArray(error.missingFields)) {
        for (const field of error.missingFields) {
          if (field === 'baseUrl') setFieldInvalid(urlInput, true);
          if (field === 'apiKey') setFieldInvalid(keyInput, true, secretWrap);
          if (field === 'model') setFieldInvalid(modelInput, true);
        }
      } else if (error.code === 'OPENAI_INVALID_BASE_URL') {
        setFieldInvalid(urlInput, true);
      } else if (error.code === 'OPENAI_INVALID_API_KEY') {
        setFieldInvalid(keyInput, true, secretWrap);
      }
    };

    const validateLiveSyntax = (changedField: 'baseUrl' | 'apiKey' | 'model' | 'name', event: Event): void => {
      if (disposed || testingEditor || savingEditor || isComposingInput(event)) {
        return;
      }
      if (changedField === 'baseUrl' || changedField === 'apiKey') {
        invalidatePendingModelFetch();
        if (pickerOpen) {
          closePicker();
        }
      }

      const urlRaw = urlInput.value;
      const urlCheck = !hasAsciiControlChars(urlRaw) && urlRaw.trim() === ''
        ? { ok: true as const }
        : validateAndNormalizeBaseUrl(urlRaw);
      const keyCheck = validateAndNormalizeApiKey(keyInput.value);
      const nameInvalid = hasAsciiControlChars(nameInput.value);

      setFieldInvalid(urlInput, !urlCheck.ok);
      setFieldInvalid(keyInput, !keyCheck.ok, secretWrap);
      setFieldInvalid(nameInput, nameInvalid);
      if (changedField === 'model') {
        setFieldInvalid(modelInput, false);
      }

      if (changedField === 'name' && nameInvalid) {
        setFeedbackElement(feedback, INVALID_NAME_MESSAGE, 'error');
      } else if (changedField === 'apiKey' && !keyCheck.ok) {
        setFeedbackElement(feedback, keyCheck.message, 'error');
      } else if (!urlCheck.ok) {
        setFeedbackElement(feedback, urlCheck.message, 'error');
      } else if (!keyCheck.ok) {
        setFeedbackElement(feedback, keyCheck.message, 'error');
      } else if (nameInvalid) {
        setFeedbackElement(feedback, INVALID_NAME_MESSAGE, 'error');
      } else {
        setFeedbackElement(feedback, '', 'neutral');
      }
    };

    listen(urlInput, 'input', (e) => validateLiveSyntax('baseUrl', e));
    listen(urlInput, 'compositionend', (e) => validateLiveSyntax('baseUrl', e));
    listen(keyInput, 'input', (e) => validateLiveSyntax('apiKey', e));
    listen(keyInput, 'compositionend', (e) => validateLiveSyntax('apiKey', e));
    listen(modelInput, 'input', (e) => validateLiveSyntax('model', e));
    listen(modelInput, 'compositionend', (e) => validateLiveSyntax('model', e));
    listen(nameInput, 'input', (e) => validateLiveSyntax('name', e));
    listen(nameInput, 'compositionend', (e) => validateLiveSyntax('name', e));

    listen(pickerSearch, 'input', () => renderPickerList());
    listen(pickerClose, 'click', () => closePicker());
    listen(pickerToggleAll, 'click', () => {
      showAllModels = !showAllModels;
      renderPickerList();
    });
    listen(pickerList, 'click', (event) => {
      if (disposed || testingEditor || savingEditor) {
        return;
      }
      const optBtn = (event.target as Element | null)?.closest?.('.picker-option') as HTMLButtonElement | null;
      if (!optBtn) {
        return;
      }
      const selectedId = optBtn.getAttribute('data-model-option');
      if (!selectedId) {
        return;
      }
      modelInput.value = selectedId;
      setFieldInvalid(modelInput, false);
      closePicker();
      setFeedbackElement(feedback, `已选择模型 ${selectedId}，点击「保存模型」生效`, 'success');
    });
    listen(pickerList, 'keydown', (event) => {
      if (disposed || testingEditor || savingEditor) {
        return;
      }
      const keyEvent = event as KeyboardEvent;
      const currentOpt = (event.target as Element | null)?.closest?.('[role="option"]') as HTMLButtonElement | null;
      if (!currentOpt) {
        return;
      }
      const options = Array.from(pickerList.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      const idx = options.indexOf(currentOpt);
      if (idx === -1 || options.length === 0) {
        return;
      }
      let nextIdx = idx;
      if (keyEvent.key === 'ArrowDown') {
        nextIdx = (idx + 1) % options.length;
      } else if (keyEvent.key === 'ArrowUp') {
        nextIdx = (idx - 1 + options.length) % options.length;
      } else if (keyEvent.key === 'Home') {
        nextIdx = 0;
      } else if (keyEvent.key === 'End') {
        nextIdx = options.length - 1;
      } else {
        return;
      }
      keyEvent.preventDefault();
      if (typeof options[nextIdx].focus === 'function') {
        options[nextIdx].focus();
      }
    });

    const finishListModels = async (
      currentListSeq: number,
      responsePromise: Promise<ExtensionResponse | null | undefined>,
    ): Promise<void> => {
      let response: ExtensionResponse | null = null;
      try {
        response = (await responsePromise) ?? null;
      } catch {
        response = null;
      }

      if (disposed || currentListSeq !== listSeq) {
        return;
      }

      fetchingModels = false;
      fetchBtn.setAttribute('aria-busy', 'false');
      fetchBtn.disabled = testingEditor || savingEditor;

      if (
        response !== null &&
        response.ok &&
        'openaiModelList' in response &&
        Array.isArray(response.openaiModelList?.models)
      ) {
        fetchedModels = normalizeModelListItems(response.openaiModelList.models);
        fetchedChatCount = 0;
        for (const item of fetchedModels) {
          if (item.chat) {
            fetchedChatCount += 1;
          }
        }
        fetchedTruncated = response.openaiModelList.truncated === true;
        const chatCount = fetchedChatCount;
        showAllModels = fetchedModels.length > 0 && chatCount === 0;
        pickerSearch.value = '';
        pickerOpen = true;
        setElementHidden(pickerPanel, false);
        renderPickerList();

        if (fetchedModels.length === 0) {
          setFeedbackElement(feedback, '接口返回了空模型列表，可直接手动输入模型名', 'neutral');
        } else if (chatCount === 0) {
          setFeedbackElement(
            feedback,
            `已获取 ${fetchedModels.length} 个模型（未识别到常规对话模型，已自动显示全部）`,
            'success',
          );
        } else if (fetchedModels.length > chatCount) {
          setFeedbackElement(
            feedback,
            `已获取 ${fetchedModels.length} 个模型，已默认筛出 ${chatCount} 个对话模型`,
            'success',
          );
        } else {
          setFeedbackElement(feedback, `已获取 ${fetchedModels.length} 个可用模型`, 'success');
        }
        return;
      }

      const openaiError =
        response !== null && !response.ok && 'openaiError' in response && isOpenAIErrorPayload(response.openaiError)
          ? response.openaiError
          : null;
      if (openaiError) {
        if (
          openaiError.code === 'OPENAI_NOT_CONFIGURED' ||
          openaiError.code === 'OPENAI_INVALID_BASE_URL' ||
          openaiError.code === 'OPENAI_INVALID_API_KEY'
        ) {
          applyErrorHighlights(openaiError);
        }
        setFeedbackElement(feedback, openaiError.message, 'error');
      } else {
        setFeedbackElement(feedback, FALLBACK_LIST_FAILURE_MESSAGE, 'error');
      }
    };

    listen(fetchBtn, 'click', () => {
      if (disposed || fetchingModels || testingEditor || savingEditor) {
        return;
      }
      const validated = validateOpenAIConfigForListModels({
        baseUrl: urlInput.value,
        apiKey: keyInput.value,
      });
      if (!validated.ok) {
        applyErrorHighlights(validated.error);
        setFeedbackElement(feedback, validated.error.message, 'error');
        return;
      }

      setFieldInvalid(urlInput, false);
      setFieldInvalid(keyInput, false, secretWrap);
      listSeq += 1;
      const currentListSeq = listSeq;
      fetchingModels = true;
      fetchBtn.disabled = true;
      fetchBtn.setAttribute('aria-busy', 'true');
      setFeedbackElement(feedback, '正在获取模型列表…', 'neutral');

      if (mode === 'window') {
        let permissionPromise: Promise<boolean>;
        try {
          permissionPromise = Promise.resolve(requestHostPermissionFn(validated.originPattern));
        } catch {
          permissionPromise = Promise.resolve(false);
        }

        void (async (): Promise<void> => {
          let granted = false;
          try {
            granted = (await permissionPromise) === true;
          } catch {
            granted = false;
          }
          if (disposed || currentListSeq !== listSeq) {
            return;
          }
          if (!granted) {
            fetchingModels = false;
            fetchBtn.setAttribute('aria-busy', 'false');
            fetchBtn.disabled = testingEditor || savingEditor;
            setFeedbackElement(feedback, formatOpenAIErrorMessage('OPENAI_PERMISSION_DENIED'), 'error');
            return;
          }

          let responsePromise: Promise<ExtensionResponse | null | undefined>;
          try {
            responsePromise = Promise.resolve(
              sendMessage({
                type: 'LIST_OPENAI_MODELS',
                baseUrl: validated.baseUrl,
                apiKey: validated.apiKey,
                requestPermission: false,
              }),
            );
          } catch {
            responsePromise = Promise.resolve(null);
          }
          await finishListModels(currentListSeq, responsePromise);
        })();
        return;
      }

      let responsePromise: Promise<ExtensionResponse | null | undefined>;
      try {
        responsePromise = Promise.resolve(
          sendMessage({
            type: 'LIST_OPENAI_MODELS',
            baseUrl: validated.baseUrl,
            apiKey: validated.apiKey,
            requestPermission: true,
          }),
        );
      } catch {
        responsePromise = Promise.resolve(null);
      }
      void finishListModels(currentListSeq, responsePromise);
    });

    const finishEditorTest = async (
      currentTestSeq: number,
      draftSnapshot: {
        name: string;
        baseUrl: string;
        apiKey: string;
        model: string;
        reasoning: OpenAIReasoningMode;
      },
      responsePromise: Promise<ExtensionResponse | null | undefined>,
    ): Promise<void> => {
      let response: ExtensionResponse | null = null;
      try {
        response = (await responsePromise) ?? null;
      } catch {
        response = null;
      }

      if (disposed || currentTestSeq !== editorTestSeq) {
        return;
      }

      testingEditor = false;
      setEditorControlsDisabled(false);
      testBtn.setAttribute('aria-busy', 'false');

      if (
        response !== null &&
        response.ok &&
        'openaiTest' in response &&
        response.openaiTest?.connected === true
      ) {
        const unchanged = !isNew && isProfileUnchanged(profile, draftSnapshot);
        setFeedbackElement(
          feedback,
          unchanged ? TEST_SUCCESS_SAVED_MESSAGE : TEST_SUCCESS_UNSAVED_MESSAGE,
          'success',
        );
        return;
      }

      const openaiError =
        response !== null && !response.ok && 'openaiError' in response && isOpenAIErrorPayload(response.openaiError)
          ? response.openaiError
          : null;
      if (openaiError) {
        if (
          openaiError.code === 'OPENAI_NOT_CONFIGURED' ||
          openaiError.code === 'OPENAI_INVALID_BASE_URL' ||
          openaiError.code === 'OPENAI_INVALID_API_KEY'
        ) {
          applyErrorHighlights(openaiError);
        }
        setFeedbackElement(feedback, openaiError.message, 'error');
      } else {
        setFeedbackElement(feedback, FALLBACK_TEST_FAILURE_MESSAGE, 'error');
      }
    };

    listen(testBtn, 'click', () => {
      if (disposed || testingEditor || savingEditor) {
        return;
      }
      const selectedReasoning =
        parseReasoningMode(getSelectValue(reasoningSelect, DEFAULT_OPENAI_REASONING_MODE)) ??
        DEFAULT_OPENAI_REASONING_MODE;
      const validated = validateOpenAIConfigForTest({
        baseUrl: urlInput.value,
        apiKey: keyInput.value,
        model: modelInput.value,
        reasoning: selectedReasoning,
      });
      if (!validated.ok) {
        applyErrorHighlights(validated.error);
        setFeedbackElement(feedback, validated.error.message, 'error');
        return;
      }

      const testConfig: OpenAIConfig = {
        baseUrl: validated.config.baseUrl,
        apiKey: validated.config.apiKey,
        model: validated.config.model,
        reasoning: selectedReasoning,
      };
      const draftSnapshot = {
        name: nameInput.value,
        baseUrl: testConfig.baseUrl,
        apiKey: testConfig.apiKey,
        model: testConfig.model,
        reasoning: selectedReasoning,
      };

      setFieldInvalid(urlInput, false);
      setFieldInvalid(keyInput, false, secretWrap);
      setFieldInvalid(modelInput, false);

      invalidatePendingModelFetch();
      closePicker();
      editorTestSeq += 1;
      const currentTestSeq = editorTestSeq;
      testingEditor = true;
      setEditorControlsDisabled(true);
      testBtn.setAttribute('aria-busy', 'true');
      setFeedbackElement(feedback, TESTING_MESSAGE, 'neutral');

      if (mode === 'window') {
        let permissionPromise: Promise<boolean>;
        try {
          permissionPromise = Promise.resolve(requestHostPermissionFn(validated.originPattern));
        } catch {
          permissionPromise = Promise.resolve(false);
        }

        void (async (): Promise<void> => {
          let granted = false;
          try {
            granted = (await permissionPromise) === true;
          } catch {
            granted = false;
          }
          if (disposed || currentTestSeq !== editorTestSeq) {
            return;
          }
          if (!granted) {
            testingEditor = false;
            setEditorControlsDisabled(false);
            testBtn.setAttribute('aria-busy', 'false');
            setFeedbackElement(feedback, formatOpenAIErrorMessage('OPENAI_PERMISSION_DENIED'), 'error');
            return;
          }

          let responsePromise: Promise<ExtensionResponse | null | undefined>;
          try {
            responsePromise = Promise.resolve(
              sendMessage({
                type: 'TEST_OPENAI_CONNECTION',
                config: testConfig,
                requestPermission: false,
                skipSave: true,
              }),
            );
          } catch {
            responsePromise = Promise.resolve(null);
          }
          await finishEditorTest(currentTestSeq, draftSnapshot, responsePromise);
        })();
        return;
      }

      let responsePromise: Promise<ExtensionResponse | null | undefined>;
      try {
        responsePromise = Promise.resolve(
          sendMessage({
            type: 'TEST_OPENAI_CONNECTION',
            config: testConfig,
            requestPermission: true,
            skipSave: true,
          }),
        );
      } catch {
        responsePromise = Promise.resolve(null);
      }
      void finishEditorTest(currentTestSeq, draftSnapshot, responsePromise);
    });

    listen(cancelBtn, 'click', () => {
      if (disposed || savingEditor) {
        return;
      }
      closeEditorWithoutSaving();
    });

    listen(saveBtn, 'click', () => {
      if (disposed || !loaded || testingEditor || savingEditor || pendingWriteCount > 0) {
        return;
      }
      if (hasAsciiControlChars(nameInput.value)) {
        setFieldInvalid(nameInput, true);
        setFeedbackElement(feedback, INVALID_NAME_MESSAGE, 'error');
        return;
      }
      setFieldInvalid(nameInput, false);

      const selectedReasoning =
        parseReasoningMode(getSelectValue(reasoningSelect, DEFAULT_OPENAI_REASONING_MODE)) ??
        DEFAULT_OPENAI_REASONING_MODE;
      const validated = validateOpenAIConfigForTest({
        baseUrl: urlInput.value,
        apiKey: keyInput.value,
        model: modelInput.value,
        reasoning: selectedReasoning,
      });
      if (!validated.ok) {
        applyErrorHighlights(validated.error);
        setFeedbackElement(feedback, validated.error.message, 'error');
        return;
      }

      const existingIndex = isNew
        ? -1
        : store.profiles.findIndex((entry) => entry.id === profile.id);
      if (existingIndex === -1 && store.profiles.length >= MAX_OPENAI_MODEL_PROFILES) {
        setFeedbackElement(feedback, `最多支持保存 ${MAX_OPENAI_MODEL_PROFILES} 套模型配置`, 'error');
        return;
      }

      const existingIds = new Set(store.profiles.map((entry) => entry.id));
      const nextId = isNew
        ? (deps.generateProfileId ? deps.generateProfileId() : defaultGenerateProfileId(existingIds))
        : profile.id;
      const nextProfile: OpenAIModelProfile = {
        id: nextId,
        name: nameInput.value.trim() || validated.config.model,
        baseUrl: validated.config.baseUrl,
        apiKey: validated.config.apiKey,
        model: validated.config.model,
        reasoning: selectedReasoning,
      };

      const nextProfiles = store.profiles.map((entry) => ({ ...entry }));
      if (existingIndex === -1) {
        nextProfiles.push(nextProfile);
      } else {
        nextProfiles[existingIndex] = nextProfile;
      }
      const nextActiveId =
        store.activeId !== null && nextProfiles.some((entry) => entry.id === store.activeId)
          ? store.activeId
          : nextProfiles[0]?.id ?? null;

      invalidatePendingModelFetch();
      closePicker();
      savingEditor = true;
      setEditorControlsDisabled(true);
      cancelBtn.disabled = true;
      setFeedbackElement(feedback, '保存中…', 'neutral');

      void persistStore(
        { version: 2, activeId: nextActiveId, profiles: nextProfiles },
        SAVE_FAILURE_MESSAGE,
      ).then((result) => {
        if (disposed) {
          return;
        }
        savingEditor = false;
        if (result.status === 'saved') {
          resetApiKeyVisibility();
          listSeq += 1;
          editorTestSeq += 1;
          if (!isNew) {
            quickTestSeqById.set(nextProfile.id, (quickTestSeqById.get(nextProfile.id) ?? 0) + 1);
            inFlightQuickTestIds.delete(nextProfile.id);
          }
          editingId = null;
          setFeedbackElement(statusFeedback, '', 'neutral');
          renderModels();
          emitToast(isNew ? `已添加模型「${nextProfile.name}」` : `已更新模型「${nextProfile.name}」`);
          return;
        }
        setEditorControlsDisabled(false);
        cancelBtn.disabled = false;
        setFeedbackElement(
          feedback,
          result.status === 'failed' ? result.message : STALE_SAVE_MESSAGE,
          'error',
        );
      });
    });

    activeEditorCleanup = () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };

    return card;
  };

  const applyQuickTestButtonState = (button: HTMLButtonElement, busy: boolean): void => {
    button.disabled = busy;
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    const textEl = button.querySelector<HTMLElement>('.btn-text');
    if (textEl) {
      textEl.textContent = busy ? '测试中…' : '测试';
    }
  };

  const syncQuickTestButtonById = (id: string, busy: boolean): void => {
    const cards = modelsList.querySelectorAll<HTMLElement>('.model-item');
    for (const card of Array.from(cards)) {
      if (card.getAttribute('data-model-id') !== id) {
        continue;
      }
      const btn = card.querySelector<HTMLButtonElement>('button[data-action="quick-test"]');
      if (btn) {
        applyQuickTestButtonState(btn, busy);
      }
    }
  };

  const runQuickTest = (item: OpenAIModelProfile, button: HTMLButtonElement): void => {
    if (disposed || button.disabled || inFlightQuickTestIds.has(item.id)) {
      return;
    }
    const validated = validateOpenAIConfigForTest({
      baseUrl: item.baseUrl,
      apiKey: item.apiKey,
      model: item.model,
      reasoning: item.reasoning,
    });
    if (!validated.ok) {
      const msg = `「${item.name}」${validated.error.message}`;
      setFeedbackElement(statusFeedback, msg, 'error');
      emitToast(msg, true);
      return;
    }

    const testConfig: OpenAIConfig = {
      baseUrl: validated.config.baseUrl,
      apiKey: validated.config.apiKey,
      model: validated.config.model,
      reasoning: item.reasoning,
    };

    const nextSeq = (quickTestSeqById.get(item.id) ?? 0) + 1;
    quickTestSeqById.set(item.id, nextSeq);
    inFlightQuickTestIds.add(item.id);
    applyQuickTestButtonState(button, true);
    setFeedbackElement(statusFeedback, `正在测试「${item.name}」连接…`, 'neutral');
    emitToast(`正在测试「${item.name}」连接…`);

    const finishQuickTest = async (
      responsePromise: Promise<ExtensionResponse | null | undefined>,
    ): Promise<void> => {
      let response: ExtensionResponse | null = null;
      try {
        response = (await responsePromise) ?? null;
      } catch {
        response = null;
      }
      if (disposed || quickTestSeqById.get(item.id) !== nextSeq) {
        return;
      }
      inFlightQuickTestIds.delete(item.id);
      applyQuickTestButtonState(button, false);
      syncQuickTestButtonById(item.id, false);

      if (
        response !== null &&
        response.ok &&
        'openaiTest' in response &&
        response.openaiTest?.connected === true
      ) {
        const okMsg = `「${item.name}」连接成功`;
        setFeedbackElement(statusFeedback, okMsg, 'success');
        emitToast(okMsg);
        return;
      }

      const openaiError =
        response !== null && !response.ok && 'openaiError' in response && isOpenAIErrorPayload(response.openaiError)
          ? response.openaiError
          : null;
      const errMsg = openaiError ? openaiError.message : FALLBACK_TEST_FAILURE_MESSAGE;
      setFeedbackElement(statusFeedback, errMsg, 'error');
      emitToast(errMsg, true);
    };

    if (mode === 'window') {
      let permissionPromise: Promise<boolean>;
      try {
        permissionPromise = Promise.resolve(requestHostPermissionFn(validated.originPattern));
      } catch {
        permissionPromise = Promise.resolve(false);
      }

      void (async (): Promise<void> => {
        let granted = false;
        try {
          granted = (await permissionPromise) === true;
        } catch {
          granted = false;
        }
        if (disposed || quickTestSeqById.get(item.id) !== nextSeq) {
          return;
        }
        if (!granted) {
          inFlightQuickTestIds.delete(item.id);
          applyQuickTestButtonState(button, false);
          syncQuickTestButtonById(item.id, false);
          const deniedMsg = formatOpenAIErrorMessage('OPENAI_PERMISSION_DENIED');
          setFeedbackElement(statusFeedback, deniedMsg, 'error');
          emitToast(deniedMsg, true);
          return;
        }

        let responsePromise: Promise<ExtensionResponse | null | undefined>;
        try {
          responsePromise = Promise.resolve(
            sendMessage({
              type: 'TEST_OPENAI_CONNECTION',
              config: testConfig,
              requestPermission: false,
              skipSave: true,
            }),
          );
        } catch {
          responsePromise = Promise.resolve(null);
        }
        await finishQuickTest(responsePromise);
      })();
      return;
    }

    let responsePromise: Promise<ExtensionResponse | null | undefined>;
    try {
      responsePromise = Promise.resolve(
        sendMessage({
          type: 'TEST_OPENAI_CONNECTION',
          config: testConfig,
          requestPermission: true,
          skipSave: true,
        }),
      );
    } catch {
      responsePromise = Promise.resolve(null);
    }
    void finishQuickTest(responsePromise);
  };

  function renderModels(): void {
    teardownEditorListeners();
    clearChildren(modelsList);
    clearChildren(newModelSlot);

    updateAddButtonState();

    for (const item of store.profiles) {
      const isActive = item.id === store.activeId;
      const isEditing = editingId === item.id;
      const reasoningOpt = getReasoningOption(item.reasoning);

      const card = doc.createElement('div');
      card.className = 'model-item';
      card.setAttribute('data-model-id', item.id);
      card.setAttribute('data-active', isActive ? 'true' : 'false');

      const row = doc.createElement('div');
      row.className = 'model-row';

      const selectArea = doc.createElement('div');
      selectArea.className = 'model-select-area';
      selectArea.setAttribute('role', 'button');
      selectArea.setAttribute('tabindex', '0');
      selectArea.setAttribute('aria-pressed', isActive ? 'true' : 'false');

      const activateProfile = (): void => {
        if (disposed || !loaded || savingEditor || pendingWriteCount > 0 || store.activeId === item.id) {
          return;
        }
        const nextStore: OpenAIModelsStore = {
          version: 2,
          activeId: item.id,
          profiles: store.profiles.map((entry) => ({ ...entry })),
        };
        store = cloneStore(nextStore);
        syncActiveRowDom();
        notifyStore();

        const targetSeq = saveSeq + 1;
        void persistStore(nextStore, ACTIVATE_FAILURE_MESSAGE).then((result) => {
          if (disposed) {
            return;
          }
          if (result.status === 'saved') {
            setFeedbackElement(statusFeedback, '', 'neutral');
            emitToast(`已切换启用模型为「${item.name}」`);
            return;
          }
          if (result.status === 'stale' && targetSeq === saveSeq) {
            if (editingId === null) {
              popconfirmId = null;
              renderModels();
            } else {
              syncActiveRowDom();
            }
            notifyStore();
            setFeedbackElement(statusFeedback, STALE_ACTIVATE_MESSAGE, 'neutral');
            return;
          }
          if (result.status === 'failed' && targetSeq === saveSeq) {
            store = {
              ...store,
              activeId: committedActiveId,
            };
            syncActiveRowDom();
            notifyStore();
            setFeedbackElement(statusFeedback, result.message, 'error');
            emitToast(result.message, true);
          }
        });
      };

      selectArea.addEventListener('click', activateProfile);
      selectArea.addEventListener('keydown', (event) => {
        const keyEvent = event as KeyboardEvent;
        if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
          keyEvent.preventDefault();
          activateProfile();
        }
      });

      const radio = doc.createElement('span');
      radio.className = 'radio-dot';
      radio.setAttribute('aria-hidden', 'true');

      const info = doc.createElement('div');
      info.className = 'model-info';

      const headLine = doc.createElement('div');
      headLine.className = 'model-head-line';

      const nameSpan = doc.createElement('span');
      nameSpan.className = 'model-name';
      nameSpan.textContent = item.name;
      headLine.append(nameSpan);

      if (isActive) {
        const activeBadge = doc.createElement('span');
        activeBadge.className = 'active-pill';
        activeBadge.textContent = '当前启用';
        headLine.append(activeBadge);
      }

      const chip = doc.createElement('span');
      chip.className = 'param-chip';
      chip.setAttribute('data-mode', item.reasoning === 'default' ? 'default' : 'active');
      chip.textContent = reasoningOpt.short;
      headLine.append(chip);

      if (!validateOpenAIConfigForTest(item).ok) {
        const incompleteChip = doc.createElement('span');
        incompleteChip.className = 'param-chip';
        incompleteChip.setAttribute('data-mode', 'default');
        incompleteChip.textContent = '待补全';
        headLine.append(incompleteChip);
      }

      const subLine = doc.createElement('div');
      subLine.className = 'model-sub-line';
      subLine.textContent = `${item.model || '未填模型'} · ${extractHost(item.baseUrl)}`;

      info.append(headLine, subLine);
      selectArea.append(radio, info);

      const actions = doc.createElement('div');
      actions.className = 'model-actions';

      const quickTestBusy = inFlightQuickTestIds.has(item.id);
      const quickTestBtn = doc.createElement('button');
      quickTestBtn.type = 'button';
      quickTestBtn.className = 'btn btn-ghost btn-sm';
      quickTestBtn.setAttribute('data-action', 'quick-test');
      quickTestBtn.disabled = quickTestBusy;
      quickTestBtn.setAttribute('aria-busy', quickTestBusy ? 'true' : 'false');
      const quickTestText = doc.createElement('span');
      quickTestText.className = 'btn-text';
      quickTestText.textContent = quickTestBusy ? '测试中…' : '测试';
      const quickTestSpinner = doc.createElement('span');
      quickTestSpinner.className = 'btn-spinner';
      quickTestSpinner.setAttribute('aria-hidden', 'true');
      quickTestBtn.append(quickTestText, quickTestSpinner);
      quickTestBtn.addEventListener('click', () => runQuickTest(item, quickTestBtn));

      const editBtn = doc.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'icon-btn';
      editBtn.setAttribute('data-action', 'edit-model');
      editBtn.setAttribute('aria-label', isEditing ? '收起编辑' : `编辑 ${item.name}`);
      editBtn.setAttribute('aria-expanded', isEditing ? 'true' : 'false');
      editBtn.setAttribute('title', isEditing ? '收起编辑' : '编辑');
      editBtn.append(createStrokeSvg(doc, ['M11.4 2.6l2 2-7.8 7.8-2.6.6.6-2.6 7.8-7.8z'], 14, '1.5'));
      editBtn.addEventListener('click', () => {
        if (disposed || !loaded || savingEditor || pendingWriteCount > 0) {
          return;
        }
        popconfirmId = null;
        resetApiKeyVisibility();
        listSeq += 1;
        editorTestSeq += 1;
        editingId = isEditing ? null : item.id;
        renderModels();
      });

      const delBtn = doc.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'icon-btn';
      delBtn.setAttribute('data-action', 'delete-model');
      delBtn.setAttribute('aria-label', `删除 ${item.name}`);
      delBtn.setAttribute('title', '删除');
      delBtn.append(
        createStrokeSvg(
          doc,
          [
            'M2.8 4.2h10.4',
            'M6 4.2V3a1 1 0 011-1h2a1 1 0 011 1v1.2',
            'M4.2 4.2l.6 8.4a1.2 1.2 0 001.2 1.1h4a1.2 1.2 0 001.2-1.1l.6-8.4',
          ],
          14,
          '1.5',
        ),
      );
      delBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (disposed || !loaded || savingEditor || pendingWriteCount > 0) {
          return;
        }
        popconfirmId = popconfirmId === item.id ? null : item.id;
        syncPopconfirmDom();
      });

      // Inline Popconfirm (Slate Pebble primary confirm, zero solid red delete button)
      const pop = doc.createElement('div');
      pop.className = 'popconfirm';
      pop.setAttribute('data-model-id', item.id);
      pop.setAttribute('role', 'group');
      pop.setAttribute('aria-label', `确认删除 ${item.name}`);
      setElementHidden(pop, popconfirmId !== item.id);

      const popMsg = doc.createElement('p');
      popMsg.className = 'popconfirm-msg';
      popMsg.textContent = `确认删除「${item.name}」？`;

      const popBtns = doc.createElement('div');
      popBtns.className = 'popconfirm-btns';

      const popCancel = doc.createElement('button');
      popCancel.type = 'button';
      popCancel.className = 'btn btn-secondary btn-sm';
      popCancel.setAttribute('data-action', 'popconfirm-cancel');
      popCancel.textContent = '取消';
      popCancel.addEventListener('click', (event) => {
        event.stopPropagation();
        closePopconfirm();
      });

      const popOk = doc.createElement('button');
      popOk.type = 'button';
      popOk.className = 'btn btn-primary btn-sm';
      popOk.setAttribute('data-action', 'popconfirm-confirm');
      popOk.textContent = '删除';
      popOk.addEventListener('click', (event) => {
        event.stopPropagation();
        if (disposed || !loaded || savingEditor || pendingWriteCount > 0 || popOk.disabled) {
          return;
        }
        const remaining = store.profiles
          .filter((entry) => entry.id !== item.id)
          .map((entry) => ({ ...entry }));
        const nextActiveId =
          store.activeId === item.id
            ? remaining[0]?.id ?? null
            : store.activeId !== null && remaining.some((entry) => entry.id === store.activeId)
              ? store.activeId
              : remaining[0]?.id ?? null;

        popOk.disabled = true;
        popCancel.disabled = true;

        void persistStore(
          { version: 2, activeId: nextActiveId, profiles: remaining },
          DELETE_FAILURE_MESSAGE,
        ).then((result) => {
          if (disposed) {
            return;
          }
          if (result.status === 'saved') {
            popconfirmId = null;
            setFeedbackElement(statusFeedback, '', 'neutral');
            if (editingId === item.id) {
              resetApiKeyVisibility();
              listSeq += 1;
              editorTestSeq += 1;
              editingId = null;
              renderModels();
            } else if (editingId !== null) {
              // Preserve the unrelated open editor DOM and draft while removing only the deleted row.
              card.remove();
              syncActiveRowDom();
              updateAddButtonState();
            } else {
              renderModels();
            }
            emitToast(`已删除「${item.name}」`);
            return;
          }
          popOk.disabled = false;
          popCancel.disabled = false;
          popconfirmId = null;
          syncPopconfirmDom();
          const errMessage = result.status === 'failed' ? result.message : STALE_SAVE_MESSAGE;
          setFeedbackElement(statusFeedback, errMessage, 'error');
          emitToast(errMessage, true);
        });
      });

      popBtns.append(popCancel, popOk);
      pop.append(popMsg, popBtns);

      actions.append(quickTestBtn, editBtn, delBtn, pop);
      row.append(selectArea, actions);
      card.append(row);

      if (isEditing) {
        card.append(buildEditor(item, false));
      }

      modelsList.append(card);
    }

    if (editingId === NEW_PROFILE_SENTINEL) {
      newModelSlot.append(
        buildEditor(
          {
            id: '',
            name: '',
            baseUrl: '',
            apiKey: '',
            model: '',
            reasoning: DEFAULT_OPENAI_REASONING_MODE,
          },
          true,
        ),
      );
    }
  }

  const openNewModelEditor = (): void => {
    if (disposed || !loaded || savingEditor || pendingWriteCount > 0) {
      return;
    }
    if (store.profiles.length >= MAX_OPENAI_MODEL_PROFILES) {
      const msg = `最多支持保存 ${MAX_OPENAI_MODEL_PROFILES} 套模型配置`;
      setFeedbackElement(statusFeedback, msg, 'error');
      emitToast(msg, true);
      return;
    }
    popconfirmId = null;
    resetApiKeyVisibility();
    listSeq += 1;
    editorTestSeq += 1;
    editingId = NEW_PROFILE_SENTINEL;
    setFeedbackElement(statusFeedback, '', 'neutral');
    renderModels();
  };

  const handleRootClick: EventListener = (event) => {
    if (disposed || popconfirmId === null) {
      return;
    }
    const target = event.target as Element | null;
    if (!target?.closest?.('.model-actions')) {
      closePopconfirm();
    }
  };

  const handleRootKeyDown: EventListener = (event) => {
    if (disposed || popconfirmId === null) {
      return;
    }
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key !== 'Escape') {
      return;
    }
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    closePopconfirm(true);
  };

  const load = async (options?: { preserveDraft?: boolean }): Promise<void> => {
    if (disposed) {
      return;
    }
    const preserveDraft = options?.preserveDraft === true;
    if (!preserveDraft) {
      resetApiKeyVisibility();
      closePopconfirm();
    }

    loadSeq += 1;
    const currentLoadSeq = loadSeq;
    const startSaveSeq = saveSeq;
    const startStorageSeq = storageUpdateSeq;

    let response: ExtensionResponse | null = null;
    try {
      response = (await sendMessage({ type: 'GET_OPENAI_MODELS' })) ?? null;
    } catch {
      response = null;
    }

    let nextStore: OpenAIModelsStore | null = null;
    let receivedV2Payload = false;
    if (
      response !== null &&
      response.ok &&
      'openaiModels' in response &&
      isOpenAIModelsStorePayload(response.openaiModels)
    ) {
      nextStore = parseStoredOpenAIModelsStore(response.openaiModels);
      receivedV2Payload = true;
    } else {
      try {
        const fallback = await readOpenAIModelsStoreFn();
        if (isOpenAIModelsStorePayload(fallback)) {
          nextStore = parseStoredOpenAIModelsStore(fallback);
          receivedV2Payload = fallback.profiles.some((entry) => entry.id !== 'migrated-v1');
        }
      } catch {
        nextStore = null;
      }
    }

    if (
      disposed ||
      currentLoadSeq !== loadSeq ||
      saveSeq !== startSaveSeq ||
      storageUpdateSeq !== startStorageSeq ||
      pendingWriteCount > 0
    ) {
      return;
    }

    if (nextStore === null) {
      if (!loaded) {
        loadFailed = true;
        updateAddButtonState();
        setFeedbackElement(statusFeedback, LOAD_FAILURE_MESSAGE, 'error');
      }
      return;
    }

    const wasLoadFailed = loadFailed;
    store = cloneStore(nextStore);
    committedActiveId = nextStore.activeId;
    loaded = true;
    loadFailed = false;
    if (wasLoadFailed && statusFeedback.textContent === LOAD_FAILURE_MESSAGE) {
      setFeedbackElement(statusFeedback, '', 'neutral');
    }
    if (receivedV2Payload) {
      hasV2ModelsKey = true;
    }
    notifyStore();

    if (testingEditor || savingEditor) {
      return;
    }
    if (editingId !== null && preserveDraft) {
      updateAddButtonState();
      return;
    }
    if (!preserveDraft) {
      listSeq += 1;
      editorTestSeq += 1;
      editingId = null;
      setFeedbackElement(statusFeedback, '', 'neutral');
      renderModels();
      return;
    }
    renderModels();
  };

  const handleStorageChange = (changes: OpenAISectionStorageChanges): void => {
    if (disposed) {
      return;
    }
    const hasModelsChange = changes.models !== undefined;
    const hasLegacyChange = changes.legacyConfig !== undefined;
    if (!hasModelsChange && !hasLegacyChange) {
      return;
    }

    let nextStore: OpenAIModelsStore;
    if (hasModelsChange) {
      const rawModels = changes.models?.newValue;
      hasV2ModelsKey = isOpenAIModelsStorePayload(rawModels);
      nextStore = parseStoredOpenAIModelsStore(rawModels, changes.legacyConfig?.newValue);
    } else if (!hasV2ModelsKey) {
      nextStore = parseStoredOpenAIModelsStore(undefined, changes.legacyConfig?.newValue);
    } else {
      return;
    }

    storageUpdateSeq += 1;
    store = cloneStore(nextStore);
    committedActiveId = nextStore.activeId;
    loaded = true;
    if (loadFailed && statusFeedback.textContent === LOAD_FAILURE_MESSAGE) {
      setFeedbackElement(statusFeedback, '', 'neutral');
    }
    loadFailed = false;
    notifyStore();

    // Never destroy or overwrite an active editor draft during cross-window updates.
    if (editingId !== null || pendingWriteCount > 0) {
      updateAddButtonState();
      return;
    }
    popconfirmId = null;
    renderModels();
  };

  updateAddButtonState();
  addModelBtn.addEventListener('click', openNewModelEditor);
  emptyAddBtn.addEventListener('click', openNewModelEditor);
  if (typeof rootEventTarget.addEventListener === 'function') {
    rootEventTarget.addEventListener('click', handleRootClick);
    rootEventTarget.addEventListener('keydown', handleRootKeyDown);
  }

  return {
    load,
    handleStorageChange,
    resetApiKeyVisibility,
    closePopconfirm(): void {
      closePopconfirm(false);
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      listSeq += 1;
      editorTestSeq += 1;
      quickTestSeqById.clear();
      inFlightQuickTestIds.clear();
      teardownEditorListeners();
      addModelBtn.removeEventListener('click', openNewModelEditor);
      emptyAddBtn.removeEventListener('click', openNewModelEditor);
      if (typeof rootEventTarget.removeEventListener === 'function') {
        rootEventTarget.removeEventListener('click', handleRootClick);
        rootEventTarget.removeEventListener('keydown', handleRootKeyDown);
      }
    },
  };
}
