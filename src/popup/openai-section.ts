import { formatOpenAIErrorMessage } from '../shared/errors.ts';
import type { OpenAIError, OpenAIErrorCode } from '../shared/errors.ts';
import type { ExtensionResponse } from '../shared/messages.ts';
import {
  OPENAI_BASE_URL_PLACEHOLDER,
  isOpenAIConfigPayload,
  parseStoredOpenAIConfig,
  readOpenAIConfig,
  validateAndNormalizeApiKey,
  validateAndNormalizeBaseUrl,
  validateOpenAIConfigForTest,
  writeOpenAIConfig,
} from '../shared/openai-config.ts';
import type { OpenAIConfig, OpenAIConfigField } from '../shared/openai-config.ts';
import type { SendMessageFn, SettingsPanelMode } from './panel-ui.ts';

export const OPENAI_SAVE_DEBOUNCE_MS = 300;

export type RequestHostPermissionFn = (originPattern: string) => Promise<boolean>;
export type WriteOpenAIConfigFn = (config: OpenAIConfig) => Promise<OpenAIConfig | void>;

export interface OpenAISectionDeps {
  mode: SettingsPanelMode;
  sendMessage: SendMessageFn;
  readOpenAIConfigFn?: () => Promise<OpenAIConfig>;
  writeOpenAIConfigFn?: WriteOpenAIConfigFn;
  requestHostPermissionFn?: RequestHostPermissionFn;
  debounceMs?: number;
}

export interface OpenAISectionHandle {
  load(options?: { preserveDraft?: boolean }): Promise<void>;
  flush(options?: { silent?: boolean }): Promise<void>;
  handleStorageChange(newValue: unknown): void;
  resetApiKeyVisibility(): void;
  dispose(): void;
}

interface OpenAISectionElements {
  baseUrlInput: HTMLInputElement;
  apiKeyInput: HTMLInputElement;
  apiKeyToggleBtn: HTMLButtonElement;
  modelInput: HTMLInputElement;
  testBtn: HTMLButtonElement;
  feedback: HTMLElement;
}

interface PendingFlushDraft {
  baseUrl: string;
  apiKey: string;
  model: string;
  baseUrlEdited: boolean;
  apiKeyEdited: boolean;
  modelEdited: boolean;
}

type FeedbackTone = 'neutral' | 'error' | 'success';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TESTING_MESSAGE = '正在测试连接…';
const TEST_SUCCESS_MESSAGE = '连接成功，配置已保存';
const TEST_SUCCESS_KEPT_NEWER_MESSAGE = '连接成功（检测到期间有更新的配置，已保留最新配置）';
const AUTO_SAVED_MESSAGE = '已自动保存';
const SAVE_FAILURE_MESSAGE = '配置保存失败，请稍后重试';
const FALLBACK_TEST_FAILURE_MESSAGE = '连接测试失败或配置保存失败，请稍后重试';
const SHOW_KEY_LABEL = '显示密钥';
const HIDE_KEY_LABEL = '隐藏密钥';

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
  OPENAI_SERVER_ERROR: true,
  OPENAI_REDIRECT_BLOCKED: true,
  OPENAI_TIMEOUT: true,
  OPENAI_NETWORK_ERROR: true,
  OPENAI_INVALID_RESPONSE: true,
  OPENAI_CANCELLED: true,
};

function hasAsciiControlChars(value: string): boolean {
  return /[\u0000-\u001F\u007F]/u.test(value);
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

function validateBaseUrlDraft(
  raw: string,
): { ok: true; normalized: string } | { ok: false; message: string } {
  if (!hasAsciiControlChars(raw) && raw.trim() === '') {
    return { ok: true, normalized: '' };
  }
  const result = validateAndNormalizeBaseUrl(raw);
  return result.ok ? { ok: true, normalized: result.normalized } : { ok: false, message: result.message };
}

function configsEqual(a: OpenAIConfig, b: OpenAIConfig): boolean {
  return a.baseUrl === b.baseUrl && a.apiKey === b.apiKey && a.model === b.model;
}

function isConfigEmpty(config: OpenAIConfig): boolean {
  return config.baseUrl === '' && config.apiKey === '' && config.model === '';
}

function createEyeIcon(doc: Document, revealed: boolean): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  if (!revealed) {
    const outline = doc.createElementNS(SVG_NS, 'path');
    outline.setAttribute(
      'd',
      'M1.75 8C3.15 5.25 5.4 3.75 8 3.75C10.6 3.75 12.85 5.25 14.25 8C12.85 10.75 10.6 12.25 8 12.25C5.4 12.25 3.15 10.75 1.75 8Z',
    );
    outline.setAttribute('stroke', 'currentColor');
    outline.setAttribute('stroke-width', '1.4');
    outline.setAttribute('stroke-linecap', 'round');
    outline.setAttribute('stroke-linejoin', 'round');

    const pupil = doc.createElementNS(SVG_NS, 'circle');
    pupil.setAttribute('cx', '8');
    pupil.setAttribute('cy', '8');
    pupil.setAttribute('r', '2');
    pupil.setAttribute('stroke', 'currentColor');
    pupil.setAttribute('stroke-width', '1.4');

    svg.append(outline, pupil);
    return svg;
  }

  const slash = doc.createElementNS(SVG_NS, 'path');
  slash.setAttribute('d', 'M2.25 2.25L13.75 13.75');
  slash.setAttribute('stroke', 'currentColor');
  slash.setAttribute('stroke-width', '1.4');
  slash.setAttribute('stroke-linecap', 'round');

  const upper = doc.createElementNS(SVG_NS, 'path');
  upper.setAttribute(
    'd',
    'M6.4 4.02C6.92 3.84 7.45 3.75 8 3.75C10.6 3.75 12.85 5.25 14.25 8C13.66 9.16 12.89 10.12 11.98 10.84',
  );
  upper.setAttribute('stroke', 'currentColor');
  upper.setAttribute('stroke-width', '1.4');
  upper.setAttribute('stroke-linecap', 'round');
  upper.setAttribute('stroke-linejoin', 'round');

  const lower = doc.createElementNS(SVG_NS, 'path');
  lower.setAttribute(
    'd',
    'M9.72 11.94C9.17 12.14 8.6 12.25 8 12.25C5.4 12.25 3.15 10.75 1.75 8C2.41 6.7 3.31 5.65 4.38 4.9',
  );
  lower.setAttribute('stroke', 'currentColor');
  lower.setAttribute('stroke-width', '1.4');
  lower.setAttribute('stroke-linecap', 'round');
  lower.setAttribute('stroke-linejoin', 'round');

  const iris = doc.createElementNS(SVG_NS, 'path');
  iris.setAttribute(
    'd',
    'M6.59 6.59C6.22 6.96 6 7.46 6 8C6 9.1 6.9 10 8 10C8.54 10 9.04 9.78 9.41 9.41',
  );
  iris.setAttribute('stroke', 'currentColor');
  iris.setAttribute('stroke-width', '1.4');
  iris.setAttribute('stroke-linecap', 'round');
  iris.setAttribute('stroke-linejoin', 'round');

  svg.append(slash, upper, lower, iris);
  return svg;
}

function setApiKeyToggleIcon(button: HTMLButtonElement, revealed: boolean): void {
  const doc = button.ownerDocument;
  while (button.firstChild) {
    button.firstChild.remove();
  }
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
  const apiKeyInput = root.querySelector<HTMLInputElement>('#openai-api-key-input');
  const apiKeyToggleBtn = root.querySelector<HTMLButtonElement>('#openai-api-key-toggle');
  if (apiKeyInput) {
    apiKeyInput.type = 'password';
    apiKeyInput.setAttribute('type', 'password');
  }
  if (apiKeyToggleBtn) {
    const needsIconUpdate =
      apiKeyToggleBtn.getAttribute('aria-pressed') !== 'false' ||
      apiKeyToggleBtn.querySelector('svg') === null;
    apiKeyToggleBtn.setAttribute('aria-pressed', 'false');
    apiKeyToggleBtn.setAttribute('aria-label', SHOW_KEY_LABEL);
    apiKeyToggleBtn.setAttribute('title', SHOW_KEY_LABEL);
    if (needsIconUpdate) {
      setApiKeyToggleIcon(apiKeyToggleBtn, false);
    }
  }
}

function defaultRequestHostPermission(originPattern: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.permissions?.request !== 'function') {
    return Promise.resolve(false);
  }
  return Promise.resolve(chrome.permissions.request({ origins: [originPattern] }));
}

function getOpenAISectionElements(root: ParentNode): OpenAISectionElements {
  const baseUrlInput = root.querySelector<HTMLInputElement>('#openai-base-url-input');
  const apiKeyInput = root.querySelector<HTMLInputElement>('#openai-api-key-input');
  const apiKeyToggleBtn = root.querySelector<HTMLButtonElement>('#openai-api-key-toggle');
  const modelInput = root.querySelector<HTMLInputElement>('#openai-model-input');
  const testBtn = root.querySelector<HTMLButtonElement>('#openai-test-btn');
  const feedback = root.querySelector<HTMLElement>('#openai-config-feedback');

  if (!baseUrlInput || !apiKeyInput || !apiKeyToggleBtn || !modelInput || !testBtn || !feedback) {
    throw new Error('OpenAI section elements missing');
  }

  return {
    baseUrlInput,
    apiKeyInput,
    apiKeyToggleBtn,
    modelInput,
    testBtn,
    feedback,
  };
}

function setFieldInvalid(input: HTMLInputElement, invalid: boolean): void {
  input.setAttribute('aria-invalid', invalid ? 'true' : 'false');
  if (invalid) {
    input.classList.add('is-invalid');
  } else {
    input.classList.remove('is-invalid');
  }
}

export function buildOpenAISectionElement(doc: Document): HTMLElement {
  const section = doc.createElement('section');
  section.className = 'setting-section openai-section';
  section.setAttribute('aria-labelledby', 'openai-config-title');

  const title = doc.createElement('span');
  title.id = 'openai-config-title';
  title.className = 'setting-label';
  title.textContent = 'OpenAI 兼容模型';

  const baseUrlLabel = doc.createElement('label');
  baseUrlLabel.className = 'field-label';
  baseUrlLabel.setAttribute('for', 'openai-base-url-input');
  baseUrlLabel.textContent = '接口地址（Base URL）';

  const baseUrlInput = doc.createElement('input');
  baseUrlInput.id = 'openai-base-url-input';
  baseUrlInput.className = 'text-input';
  baseUrlInput.type = 'text';
  baseUrlInput.setAttribute('type', 'text');
  baseUrlInput.setAttribute('inputmode', 'url');
  baseUrlInput.setAttribute('autocomplete', 'off');
  baseUrlInput.setAttribute('spellcheck', 'false');
  baseUrlInput.placeholder = OPENAI_BASE_URL_PLACEHOLDER;
  baseUrlInput.setAttribute('placeholder', OPENAI_BASE_URL_PLACEHOLDER);
  baseUrlInput.setAttribute('aria-describedby', 'openai-config-feedback');
  baseUrlInput.setAttribute('aria-invalid', 'false');

  const apiKeyLabel = doc.createElement('label');
  apiKeyLabel.className = 'field-label';
  apiKeyLabel.setAttribute('for', 'openai-api-key-input');
  apiKeyLabel.textContent = '密钥（API Key）';

  const secretWrap = doc.createElement('div');
  secretWrap.className = 'secret-input-wrap';

  const apiKeyInput = doc.createElement('input');
  apiKeyInput.id = 'openai-api-key-input';
  apiKeyInput.className = 'text-input secret-input';
  apiKeyInput.type = 'password';
  apiKeyInput.setAttribute('type', 'password');
  apiKeyInput.setAttribute('autocomplete', 'new-password');
  apiKeyInput.setAttribute('spellcheck', 'false');
  apiKeyInput.placeholder = 'sk-...';
  apiKeyInput.setAttribute('placeholder', 'sk-...');
  apiKeyInput.setAttribute('aria-describedby', 'openai-config-feedback');
  apiKeyInput.setAttribute('aria-invalid', 'false');

  const apiKeyToggleBtn = doc.createElement('button');
  apiKeyToggleBtn.id = 'openai-api-key-toggle';
  apiKeyToggleBtn.className = 'icon-toggle-btn';
  apiKeyToggleBtn.type = 'button';
  apiKeyToggleBtn.setAttribute('type', 'button');
  apiKeyToggleBtn.setAttribute('aria-label', SHOW_KEY_LABEL);
  apiKeyToggleBtn.setAttribute('aria-pressed', 'false');
  apiKeyToggleBtn.setAttribute('title', SHOW_KEY_LABEL);
  apiKeyToggleBtn.append(createEyeIcon(doc, false));

  secretWrap.append(apiKeyInput, apiKeyToggleBtn);

  const modelLabel = doc.createElement('label');
  modelLabel.className = 'field-label';
  modelLabel.setAttribute('for', 'openai-model-input');
  modelLabel.textContent = '模型名（Model）';

  const modelInput = doc.createElement('input');
  modelInput.id = 'openai-model-input';
  modelInput.className = 'text-input';
  modelInput.type = 'text';
  modelInput.setAttribute('type', 'text');
  modelInput.setAttribute('autocomplete', 'off');
  modelInput.setAttribute('spellcheck', 'false');
  modelInput.placeholder = '例如 gpt-4o-mini / deepseek-chat';
  modelInput.setAttribute('placeholder', '例如 gpt-4o-mini / deepseek-chat');
  modelInput.setAttribute('aria-describedby', 'openai-config-feedback');
  modelInput.setAttribute('aria-invalid', 'false');

  const actions = doc.createElement('div');
  actions.className = 'openai-actions';

  const testBtn = doc.createElement('button');
  testBtn.id = 'openai-test-btn';
  testBtn.className = 'primary-btn openai-test-btn';
  testBtn.type = 'button';
  testBtn.setAttribute('type', 'button');

  const testBtnLabel = doc.createElement('span');
  testBtnLabel.className = 'btn-label';
  testBtnLabel.textContent = '测试连接';
  testBtn.append(testBtnLabel);
  actions.append(testBtn);

  const feedback = doc.createElement('p');
  feedback.id = 'openai-config-feedback';
  feedback.className = 'setting-feedback';
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');

  section.append(
    title,
    baseUrlLabel,
    baseUrlInput,
    apiKeyLabel,
    secretWrap,
    modelLabel,
    modelInput,
    actions,
    feedback,
  );
  return section;
}

export function bindOpenAISection(root: ParentNode, deps: OpenAISectionDeps): OpenAISectionHandle {
  const { mode, sendMessage } = deps;
  const readOpenAIConfigFn = deps.readOpenAIConfigFn ?? (() => readOpenAIConfig());
  const writeOpenAIConfigFn: WriteOpenAIConfigFn =
    deps.writeOpenAIConfigFn ?? ((config) => writeOpenAIConfig(config));
  const requestHostPermissionFn = deps.requestHostPermissionFn ?? defaultRequestHostPermission;
  const debounceMs =
    typeof deps.debounceMs === 'number' && Number.isFinite(deps.debounceMs) && deps.debounceMs >= 0
      ? deps.debounceMs
      : OPENAI_SAVE_DEBOUNCE_MS;

  const {
    baseUrlInput,
    apiKeyInput,
    apiKeyToggleBtn,
    modelInput,
    testBtn,
    feedback,
  } = getOpenAISectionElements(root);

  let disposed = false;
  let draftSeq = 0;
  let saveSeq = 0;
  let latestValidSaveSeq = 0;
  let latestCommittedSeq = 0;
  let latestFallbackWriteSeq = 0;
  let storageUpdateSeq = 0;
  let pendingWriteCount = 0;
  let testSeq = 0;
  let testing = false;
  let dirty = false;
  let fallbackWriteChain: Promise<void> = Promise.resolve();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  let lastValidBaseUrl = '';
  let lastValidApiKey = '';
  let lastValidModel = '';
  let hasCommittedBaseline = false;
  let lastDispatched: OpenAIConfig | null = null;
  let lastDispatchedDraftSeq = 0;
  let latestStorageDuringTest: OpenAIConfig | null = null;
  let activeLoadPromise: Promise<void> | null = null;
  let pendingFlushAfterLoad = false;
  let pendingFlushSilent = false;
  let pendingFlushDraft: PendingFlushDraft | null = null;
  let hasValidationFeedback = false;
  let hasUnsavedSaveFailure = false;

  let baseUrlSyntaxInvalid = false;
  let apiKeySyntaxInvalid = false;
  let baseUrlDraftEdited = false;
  let apiKeyDraftEdited = false;
  let modelDraftEdited = false;

  const hasInvalidDraft = (): boolean => baseUrlSyntaxInvalid || apiKeySyntaxInvalid;

  const cancelDebounceTimer = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const setFeedback = (message: string, tone: FeedbackTone): void => {
    feedback.classList.remove('is-error', 'is-success');
    if (tone === 'error') {
      feedback.classList.add('is-error');
    } else if (tone === 'success') {
      feedback.classList.add('is-success');
    }
    feedback.textContent = message;
  };

  const setInputsDisabled = (disabled: boolean): void => {
    baseUrlInput.disabled = disabled;
    apiKeyInput.disabled = disabled;
    modelInput.disabled = disabled;
  };

  const readDraftFromInputs = (): OpenAIConfig => ({
    baseUrl: baseUrlInput.value,
    apiKey: apiKeyInput.value,
    model: modelInput.value,
  });

  const getLastValidConfig = (): OpenAIConfig => ({
    baseUrl: lastValidBaseUrl,
    apiKey: lastValidApiKey,
    model: lastValidModel,
  });

  const clearPendingFlush = (): void => {
    pendingFlushAfterLoad = false;
    pendingFlushSilent = false;
    pendingFlushDraft = null;
  };

  const capturePendingFlushDraft = (): PendingFlushDraft => ({
    baseUrl: baseUrlInput.value,
    apiKey: apiKeyInput.value,
    model: modelInput.value,
    baseUrlEdited: baseUrlDraftEdited,
    apiKeyEdited: apiKeyDraftEdited,
    modelEdited: modelDraftEdited,
  });

  const syncInputFromStorage = (input: HTMLInputElement, value: string): void => {
    const changed = input.value !== value;
    if (changed) {
      input.value = value;
    }
    if (changed || !hasValidationFeedback) {
      setFieldInvalid(input, false);
    }
  };

  const updateMemoryBaseline = (stored: OpenAIConfig): void => {
    lastValidBaseUrl = stored.baseUrl;
    lastValidApiKey = stored.apiKey;
    lastValidModel = stored.model;
    hasCommittedBaseline = true;
  };

  const syncBaselineFromStorage = (stored: OpenAIConfig): void => {
    updateMemoryBaseline(stored);

    if (disposed) {
      return;
    }
    if (!baseUrlDraftEdited && !apiKeyDraftEdited) {
      syncInputFromStorage(baseUrlInput, stored.baseUrl);
      syncInputFromStorage(apiKeyInput, stored.apiKey);
    }
    if (!modelDraftEdited) {
      syncInputFromStorage(modelInput, stored.model);
    }
  };

  const assemblePayload = (draft: PendingFlushDraft, fallbackBase: OpenAIConfig) => {
    const baseCheck = validateBaseUrlDraft(draft.baseUrl);
    const keyCheck = validateAndNormalizeApiKey(draft.apiKey);
    const baseUrl =
      draft.baseUrlEdited && baseCheck.ok
        ? baseCheck.normalized
        : !draft.baseUrlEdited &&
            draft.apiKeyEdited &&
            keyCheck.ok &&
            baseCheck.ok &&
            baseCheck.normalized !== '' &&
            baseCheck.normalized !== fallbackBase.baseUrl
          ? baseCheck.normalized
          : fallbackBase.baseUrl;
    const apiKey =
      draft.apiKeyEdited && keyCheck.ok
        ? keyCheck.normalized
        : !draft.apiKeyEdited &&
            draft.baseUrlEdited &&
            baseCheck.ok &&
            baseCheck.normalized !== fallbackBase.baseUrl &&
            keyCheck.ok &&
            keyCheck.normalized !== ''
          ? keyCheck.normalized
          : fallbackBase.apiKey;
    const model = draft.modelEdited ? draft.model.trim() : fallbackBase.model;
    const hasValidEditedField =
      (draft.baseUrlEdited && baseCheck.ok) ||
      (draft.apiKeyEdited && keyCheck.ok) ||
      draft.modelEdited;
    return {
      payload: { baseUrl, apiKey, model },
      baseCheck,
      keyCheck,
      hasValidEditedField,
    };
  };

  const resetApiKeyVisibility = (): void => {
    applyApiKeyVisibility(apiKeyInput, apiKeyToggleBtn, false);
  };

  const enqueueFallbackWrite = (seq: number, config: OpenAIConfig): Promise<'saved' | 'stale'> => {
    if (seq < latestValidSaveSeq || seq <= latestCommittedSeq || seq < latestFallbackWriteSeq) {
      return Promise.resolve('stale');
    }
    const run = fallbackWriteChain.then(async (): Promise<'saved' | 'stale'> => {
      if (seq < latestValidSaveSeq || seq <= latestCommittedSeq || seq < latestFallbackWriteSeq) {
        return 'stale';
      }
      if (testing && dirty) {
        return 'stale';
      }
      latestFallbackWriteSeq = seq;
      await writeOpenAIConfigFn(config);
      return 'saved';
    });
    fallbackWriteChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const flushDraftWithBaseline = (
    draft: PendingFlushDraft,
    fallbackBase: OpenAIConfig,
    silent: boolean,
    allowWhenDisposed: boolean,
  ): Promise<void> => {
    if ((disposed && !allowWhenDisposed) || !dirty) {
      return Promise.resolve();
    }

    const { payload, baseCheck, keyCheck, hasValidEditedField } = assemblePayload(draft, fallbackBase);
    baseUrlSyntaxInvalid = !baseCheck.ok;
    apiKeySyntaxInvalid = !keyCheck.ok;

    if (pendingWriteCount === 0) {
      if (hasCommittedBaseline && configsEqual(payload, getLastValidConfig())) {
        dirty = false;
        hasUnsavedSaveFailure = false;
        if (baseCheck.ok) baseUrlDraftEdited = false;
        if (keyCheck.ok) apiKeyDraftEdited = false;
        modelDraftEdited = false;
        syncBaselineFromStorage(getLastValidConfig());
        return Promise.resolve();
      }
      if (!hasCommittedBaseline && !hasValidEditedField) {
        dirty = false;
        return Promise.resolve();
      }
    } else if (lastDispatched && configsEqual(payload, lastDispatched)) {
      if (baseCheck.ok && keyCheck.ok) {
        lastDispatchedDraftSeq = draftSeq;
      }
      dirty = false;
      return Promise.resolve();
    } else if (!hasValidEditedField) {
      dirty = false;
      return Promise.resolve();
    }

    const startDraftSeq = draftSeq;
    const flushedBaseUrlValid = baseCheck.ok;
    const flushedApiKeyValid = keyCheck.ok;
    dirty = false;
    saveSeq += 1;
    const seq = saveSeq;
    latestValidSaveSeq = seq;
    lastDispatched = payload;
    lastDispatchedDraftSeq = startDraftSeq;
    pendingWriteCount += 1;

    let sendPromise: Promise<ExtensionResponse | null | undefined>;
    try {
      sendPromise = Promise.resolve(sendMessage({ type: 'SET_OPENAI_CONFIG', config: payload }));
    } catch (error) {
      sendPromise = Promise.reject(error);
    }

    return (async (): Promise<void> => {
      let outcome: 'saved' | 'stale' | 'failed' = 'failed';
      let committed: OpenAIConfig = payload;
      let serverError: OpenAIError | null = null;
      try {
        const response = await sendPromise;
        if (response == null) {
          outcome = await enqueueFallbackWrite(seq, payload);
        } else if (response.ok) {
          outcome = 'saved';
          if ('openaiConfig' in response && isOpenAIConfigPayload(response.openaiConfig)) {
            committed = parseStoredOpenAIConfig(response.openaiConfig);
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
        return;
      }

      const matchesCurrentDraft =
        draftSeq === startDraftSeq || (seq === saveSeq && draftSeq === lastDispatchedDraftSeq);

      if (outcome === 'saved') {
        if (seq > latestCommittedSeq) {
          latestCommittedSeq = seq;
          lastValidBaseUrl = committed.baseUrl;
          lastValidApiKey = committed.apiKey;
          lastValidModel = committed.model;
          hasCommittedBaseline = true;
          hasUnsavedSaveFailure = false;
          if (pendingWriteCount === 0) {
            lastDispatched = null;
          }
          if (matchesCurrentDraft) {
            if (flushedBaseUrlValid && !baseUrlSyntaxInvalid) baseUrlDraftEdited = false;
            if (flushedApiKeyValid && !apiKeySyntaxInvalid) apiKeyDraftEdited = false;
            modelDraftEdited = false;
          }
        }
        if (
          !disposed &&
          !silent &&
          !testing &&
          seq === saveSeq &&
          matchesCurrentDraft &&
          !hasInvalidDraft() &&
          !hasValidationFeedback
        ) {
          setFeedback(isConfigEmpty(committed) ? '' : AUTO_SAVED_MESSAGE, 'neutral');
        }
        return;
      }

      if (seq === saveSeq) {
        lastDispatched = null;
        if (matchesCurrentDraft) {
          dirty = true;
          hasUnsavedSaveFailure = true;
        }
        if (
          !disposed &&
          !silent &&
          !testing &&
          matchesCurrentDraft &&
          !hasInvalidDraft() &&
          !hasValidationFeedback
        ) {
          setFeedback(serverError ? serverError.message : SAVE_FAILURE_MESSAGE, 'error');
        }
      }
    })();
  };

  const consumePendingFlushIfReady = (loaded: OpenAIConfig): void => {
    if (!pendingFlushAfterLoad || !dirty) {
      return;
    }
    const nextSilent = pendingFlushSilent;
    const snapshot = disposed && pendingFlushDraft ? pendingFlushDraft : capturePendingFlushDraft();
    clearPendingFlush();
    const fallbackBase = pendingWriteCount > 0 && lastDispatched ? lastDispatched : loaded;
    void flushDraftWithBaseline(snapshot, fallbackBase, nextSilent, disposed);
  };

  const flush = (options?: { silent?: boolean }): Promise<void> => {
    cancelDebounceTimer();
    if (disposed || !dirty) {
      return Promise.resolve();
    }

    const silent = options?.silent === true;
    const draft = capturePendingFlushDraft();
    const baseCheck = validateBaseUrlDraft(draft.baseUrl);
    const keyCheck = validateAndNormalizeApiKey(draft.apiKey);
    baseUrlSyntaxInvalid = !baseCheck.ok;
    apiKeySyntaxInvalid = !keyCheck.ok;

    if (
      !hasCommittedBaseline &&
      !(draft.baseUrlEdited && baseCheck.ok && draft.apiKeyEdited && keyCheck.ok && draft.modelEdited)
    ) {
      pendingFlushAfterLoad = true;
      pendingFlushSilent = pendingFlushSilent || silent;
      pendingFlushDraft = draft;
      return activeLoadPromise
        ? activeLoadPromise.then(
            () => undefined,
            () => undefined,
          )
        : Promise.resolve();
    }

    clearPendingFlush();
    const fallbackBase = pendingWriteCount > 0 && lastDispatched ? lastDispatched : getLastValidConfig();
    return flushDraftWithBaseline(draft, fallbackBase, silent, false);
  };

  const scheduleDebouncedFlush = (): void => {
    cancelDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flush({ silent: false });
    }, debounceMs);
  };

  const applyValidationHighlights = (error: OpenAIError, draft: OpenAIConfig): void => {
    const baseCheck = validateBaseUrlDraft(draft.baseUrl);
    const keyCheck = validateAndNormalizeApiKey(draft.apiKey);
    baseUrlSyntaxInvalid = !baseCheck.ok;
    apiKeySyntaxInvalid = !keyCheck.ok;

    setFieldInvalid(baseUrlInput, baseUrlSyntaxInvalid);
    setFieldInvalid(apiKeyInput, apiKeySyntaxInvalid);
    setFieldInvalid(modelInput, false);

    if (error.code === 'OPENAI_NOT_CONFIGURED' && Array.isArray(error.missingFields)) {
      for (const field of error.missingFields) {
        if (field === 'baseUrl') setFieldInvalid(baseUrlInput, true);
        if (field === 'apiKey') setFieldInvalid(apiKeyInput, true);
        if (field === 'model') setFieldInvalid(modelInput, true);
      }
    } else if (error.code === 'OPENAI_INVALID_BASE_URL') {
      baseUrlSyntaxInvalid = true;
      setFieldInvalid(baseUrlInput, true);
    } else if (error.code === 'OPENAI_INVALID_API_KEY') {
      apiKeySyntaxInvalid = true;
      setFieldInvalid(apiKeyInput, true);
    }
  };

  const handleSupersededTestResult = (
    testSaveSeq: number,
    message: string,
    tone: FeedbackTone,
    stashedStorage: OpenAIConfig | null,
  ): void => {
    latestValidSaveSeq = Math.max(latestValidSaveSeq, testSaveSeq);
    latestCommittedSeq = Math.max(latestCommittedSeq, testSaveSeq);
    lastDispatched = null;
    dirty = false;
    baseUrlDraftEdited = false;
    apiKeyDraftEdited = false;
    modelDraftEdited = false;
    baseUrlSyntaxInvalid = false;
    apiKeySyntaxInvalid = false;
    hasUnsavedSaveFailure = false;
    clearPendingFlush();

    if (!disposed) {
      setFieldInvalid(baseUrlInput, false);
      setFieldInvalid(apiKeyInput, false);
      setFieldInvalid(modelInput, false);
      setFeedback(message, tone);
    }

    if (stashedStorage !== null) {
      syncBaselineFromStorage(stashedStorage);
    } else if (!disposed) {
      hasCommittedBaseline = false;
      void load({ preserveDraft: true });
    }
  };

  const finishTestConnection = async (
    currentTestSeq: number,
    testSaveSeq: number,
    validatedConfig: OpenAIConfig,
    responsePromise: Promise<ExtensionResponse | null | undefined>,
  ): Promise<void> => {
    let response: ExtensionResponse | null = null;
    try {
      const raw = await responsePromise;
      response = raw ?? null;
    } catch {
      response = null;
    }

    if (currentTestSeq !== testSeq) {
      return;
    }
    testing = false;
    const stashedStorage = latestStorageDuringTest;
    latestStorageDuringTest = null;

    if (!disposed) {
      setInputsDisabled(false);
      testBtn.disabled = false;
      testBtn.setAttribute('aria-busy', 'false');
    }

    if (
      response !== null &&
      response.ok &&
      'openaiTest' in response &&
      response.openaiTest?.connected === true
    ) {
      if (response.openaiTest.configSaved === false) {
        handleSupersededTestResult(
          testSaveSeq,
          TEST_SUCCESS_KEPT_NEWER_MESSAGE,
          'success',
          stashedStorage,
        );
        return;
      }

      latestValidSaveSeq = Math.max(latestValidSaveSeq, testSaveSeq);
      latestCommittedSeq = Math.max(latestCommittedSeq, testSaveSeq);
      const savedBaseUrl =
        typeof response.openaiTest.baseUrl === 'string' && response.openaiTest.baseUrl.length > 0
          ? response.openaiTest.baseUrl
          : validatedConfig.baseUrl;
      const savedModel =
        typeof response.openaiTest.model === 'string' && response.openaiTest.model.length > 0
          ? response.openaiTest.model
          : validatedConfig.model;

      lastValidBaseUrl = savedBaseUrl;
      lastValidApiKey = validatedConfig.apiKey;
      lastValidModel = savedModel;
      hasCommittedBaseline = true;
      hasUnsavedSaveFailure = false;
      clearPendingFlush();
      lastDispatched = null;
      dirty = false;
      baseUrlDraftEdited = false;
      apiKeyDraftEdited = false;
      modelDraftEdited = false;
      baseUrlSyntaxInvalid = false;
      apiKeySyntaxInvalid = false;

      if (!disposed) {
        baseUrlInput.value = savedBaseUrl;
        modelInput.value = savedModel;
        setFieldInvalid(baseUrlInput, false);
        setFieldInvalid(apiKeyInput, false);
        setFieldInvalid(modelInput, false);
        setFeedback(TEST_SUCCESS_MESSAGE, 'success');
      }
      return;
    }

    const openaiError =
      response !== null && !response.ok && 'openaiError' in response && isOpenAIErrorPayload(response.openaiError)
        ? response.openaiError
        : null;

    if (openaiError?.code === 'OPENAI_PERMISSION_NEEDS_GESTURE') {
      if (openaiError.configSuperseded === true) {
        handleSupersededTestResult(testSaveSeq, openaiError.message, 'error', stashedStorage);
        return;
      }
      if (openaiError.configSaved !== false) {
        latestValidSaveSeq = Math.max(latestValidSaveSeq, testSaveSeq);
        latestCommittedSeq = Math.max(latestCommittedSeq, testSaveSeq);
        lastValidBaseUrl = validatedConfig.baseUrl;
        lastValidApiKey = validatedConfig.apiKey;
        lastValidModel = validatedConfig.model;
        hasCommittedBaseline = true;
        hasUnsavedSaveFailure = false;
        clearPendingFlush();
        lastDispatched = null;
        dirty = false;
        baseUrlDraftEdited = false;
        apiKeyDraftEdited = false;
        modelDraftEdited = false;
      } else {
        dirty = true;
        if (stashedStorage !== null && pendingWriteCount === 0) {
          updateMemoryBaseline(stashedStorage);
        }
      }
      if (!disposed) {
        setFeedback(openaiError.message, 'error');
      }
      return;
    }

    if (stashedStorage !== null && pendingWriteCount === 0) {
      updateMemoryBaseline(stashedStorage);
    }

    if (!disposed) {
      if (openaiError) {
        if (
          openaiError.code === 'OPENAI_NOT_CONFIGURED' ||
          openaiError.code === 'OPENAI_INVALID_BASE_URL' ||
          openaiError.code === 'OPENAI_INVALID_API_KEY'
        ) {
          applyValidationHighlights(openaiError, readDraftFromInputs());
        }
        setFeedback(openaiError.message, 'error');
      } else {
        setFeedback(FALLBACK_TEST_FAILURE_MESSAGE, 'error');
      }
    }

    if (dirty && !disposed && stashedStorage === null) {
      void flush({ silent: true });
    }
  };

  const handleFieldEdit = (field: OpenAIConfigField, event: Event): void => {
    if (disposed || testing) {
      return;
    }
    if (event.type === 'input' && (event as InputEvent).isComposing === true) {
      return;
    }

    draftSeq += 1;
    dirty = true;
    hasValidationFeedback = false;
    if (field === 'baseUrl') baseUrlDraftEdited = true;
    if (field === 'apiKey') apiKeyDraftEdited = true;
    if (field === 'model') modelDraftEdited = true;

    const baseCheck = validateBaseUrlDraft(baseUrlInput.value);
    const keyCheck = validateAndNormalizeApiKey(apiKeyInput.value);
    baseUrlSyntaxInvalid = !baseCheck.ok;
    apiKeySyntaxInvalid = !keyCheck.ok;

    setFieldInvalid(baseUrlInput, baseUrlSyntaxInvalid);
    setFieldInvalid(apiKeyInput, apiKeySyntaxInvalid);
    setFieldInvalid(modelInput, false);

    if (field === 'apiKey' && !keyCheck.ok) {
      setFeedback(keyCheck.message, 'error');
    } else if (!baseCheck.ok) {
      setFeedback(baseCheck.message, 'error');
    } else if (!keyCheck.ok) {
      setFeedback(keyCheck.message, 'error');
    } else {
      setFeedback('', 'neutral');
    }

    scheduleDebouncedFlush();
  };

  const handleFieldBlur = (event: Event): void => {
    if (disposed || testing || !dirty) {
      return;
    }
    const relatedTarget = (event as FocusEvent).relatedTarget;
    if (relatedTarget === testBtn) {
      return;
    }
    void flush({ silent: false });
  };

  const handleToggleApiKeyClick = (): void => {
    if (disposed) {
      return;
    }
    const currentlyRevealed =
      apiKeyInput.getAttribute('type') === 'text' || apiKeyInput.type === 'text';
    applyApiKeyVisibility(apiKeyInput, apiKeyToggleBtn, !currentlyRevealed);
  };

  const handleTestClick = (): void => {
    cancelDebounceTimer();
    if (disposed || testing) {
      return;
    }

    const draft = readDraftFromInputs();
    const validated = validateOpenAIConfigForTest(draft);
    if (!validated.ok) {
      hasValidationFeedback = true;
      applyValidationHighlights(validated.error, draft);
      setFeedback(validated.error.message, 'error');
      if (dirty) {
        void flush({ silent: true });
      }
      return;
    }

    draftSeq += 1;
    saveSeq += 1;
    const testSaveSeq = saveSeq;
    testSeq += 1;
    const currentTestSeq = testSeq;
    testing = true;
    latestStorageDuringTest = null;
    hasValidationFeedback = false;

    baseUrlSyntaxInvalid = false;
    apiKeySyntaxInvalid = false;
    setFieldInvalid(baseUrlInput, false);
    setFieldInvalid(apiKeyInput, false);
    setFieldInvalid(modelInput, false);

    setInputsDisabled(true);
    testBtn.disabled = true;
    testBtn.setAttribute('aria-busy', 'true');
    setFeedback(TESTING_MESSAGE, 'neutral');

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

        if (currentTestSeq !== testSeq) {
          return;
        }

        if (!granted) {
          testing = false;
          const stashedStorage = latestStorageDuringTest;
          latestStorageDuringTest = null;
          if (stashedStorage !== null && pendingWriteCount === 0) {
            updateMemoryBaseline(stashedStorage);
          }
          if (!disposed) {
            setInputsDisabled(false);
            testBtn.disabled = false;
            testBtn.setAttribute('aria-busy', 'false');
            setFeedback(formatOpenAIErrorMessage('OPENAI_PERMISSION_DENIED'), 'error');
          }
          if (dirty && !disposed && stashedStorage === null) {
            void flush({ silent: true });
          }
          return;
        }

        if (disposed) {
          testing = false;
          latestStorageDuringTest = null;
          return;
        }

        let responsePromise: Promise<ExtensionResponse | null | undefined>;
        try {
          responsePromise = Promise.resolve(
            sendMessage({
              type: 'TEST_OPENAI_CONNECTION',
              config: validated.config,
              requestPermission: false,
            }),
          );
        } catch {
          responsePromise = Promise.resolve(null);
        }

        await finishTestConnection(currentTestSeq, testSaveSeq, validated.config, responsePromise);
      })();
      return;
    }

    let responsePromise: Promise<ExtensionResponse | null | undefined>;
    try {
      responsePromise = Promise.resolve(
        sendMessage({
          type: 'TEST_OPENAI_CONNECTION',
          config: validated.config,
          requestPermission: true,
        }),
      );
    } catch {
      responsePromise = Promise.resolve(null);
    }

    void finishTestConnection(currentTestSeq, testSaveSeq, validated.config, responsePromise);
  };

  const runLoad = async (options?: { preserveDraft?: boolean }): Promise<void> => {
    const preserveDraft = options?.preserveDraft === true;
    if (!preserveDraft) {
      resetApiKeyVisibility();
    }

    const startDraftSeq = draftSeq;
    const startSaveSeq = saveSeq;
    const startStorageSeq = storageUpdateSeq;

    let response: ExtensionResponse | null = null;
    try {
      const raw = await sendMessage({ type: 'GET_OPENAI_CONFIG' });
      response = raw ?? null;
    } catch {
      response = null;
    }

    let loaded: OpenAIConfig | null = null;
    if (
      response !== null &&
      response.ok &&
      'openaiConfig' in response &&
      isOpenAIConfigPayload(response.openaiConfig)
    ) {
      loaded = parseStoredOpenAIConfig(response.openaiConfig);
    } else {
      try {
        const fallback = await readOpenAIConfigFn();
        if (isOpenAIConfigPayload(fallback)) {
          loaded = parseStoredOpenAIConfig(fallback);
        }
      } catch {
        loaded = null;
      }
    }

    if (
      testing ||
      saveSeq !== startSaveSeq ||
      storageUpdateSeq !== startStorageSeq ||
      loaded === null
    ) {
      return;
    }

    if (disposed) {
      if (pendingFlushAfterLoad && dirty && pendingWriteCount === 0) {
        syncBaselineFromStorage(loaded);
        consumePendingFlushIfReady(loaded);
      }
      return;
    }

    if (draftSeq !== startDraftSeq || (pendingFlushAfterLoad && dirty)) {
      if (pendingWriteCount === 0) {
        syncBaselineFromStorage(loaded);
        consumePendingFlushIfReady(loaded);
      }
      return;
    }

    if (preserveDraft && (dirty || hasInvalidDraft() || pendingWriteCount > 0)) {
      if (pendingWriteCount === 0) {
        syncBaselineFromStorage(loaded);
      }
      return;
    }

    if (pendingWriteCount > 0) {
      return;
    }

    if (hasUnsavedSaveFailure && dirty) {
      syncBaselineFromStorage(loaded);
      hasValidationFeedback = false;
      setFeedback(SAVE_FAILURE_MESSAGE, 'error');
      return;
    }

    lastDispatched = null;
    dirty = false;
    baseUrlDraftEdited = false;
    apiKeyDraftEdited = false;
    modelDraftEdited = false;
    baseUrlSyntaxInvalid = false;
    apiKeySyntaxInvalid = false;

    if (!preserveDraft) {
      hasValidationFeedback = false;
    }
    syncBaselineFromStorage(loaded);
    if (!preserveDraft) {
      setFeedback('', 'neutral');
    }
  };

  const load = (options?: { preserveDraft?: boolean }): Promise<void> => {
    if (disposed) {
      return Promise.resolve();
    }
    const run = runLoad(options);
    activeLoadPromise = run;
    return run.finally(() => {
      if (activeLoadPromise === run) {
        activeLoadPromise = null;
      }
    });
  };

  const handleStorageChange = (newValue: unknown): void => {
    if (disposed) {
      return;
    }
    storageUpdateSeq += 1;
    const parsed = parseStoredOpenAIConfig(newValue);

    if (testing) {
      latestStorageDuringTest = parsed;
      return;
    }

    if (!dirty && !hasInvalidDraft() && pendingWriteCount === 0) {
      lastDispatched = null;
      baseUrlDraftEdited = false;
      apiKeyDraftEdited = false;
      modelDraftEdited = false;
      syncBaselineFromStorage(parsed);
      return;
    }

    if (pendingWriteCount === 0) {
      syncBaselineFromStorage(parsed);
      consumePendingFlushIfReady(parsed);
    }
  };

  const onBaseUrlEdit = (event: Event): void => handleFieldEdit('baseUrl', event);
  const onApiKeyEdit = (event: Event): void => handleFieldEdit('apiKey', event);
  const onModelEdit = (event: Event): void => handleFieldEdit('model', event);
  const stopClipboardPropagation = (event: Event): void => {
    event.stopPropagation();
  };

  baseUrlInput.addEventListener('input', onBaseUrlEdit);
  baseUrlInput.addEventListener('compositionend', onBaseUrlEdit);
  baseUrlInput.addEventListener('blur', handleFieldBlur);
  apiKeyInput.addEventListener('input', onApiKeyEdit);
  apiKeyInput.addEventListener('compositionend', onApiKeyEdit);
  apiKeyInput.addEventListener('blur', handleFieldBlur);
  if (mode === 'modal') {
    apiKeyInput.addEventListener('paste', stopClipboardPropagation);
    apiKeyInput.addEventListener('copy', stopClipboardPropagation);
    apiKeyInput.addEventListener('cut', stopClipboardPropagation);
  }
  modelInput.addEventListener('input', onModelEdit);
  modelInput.addEventListener('compositionend', onModelEdit);
  modelInput.addEventListener('blur', handleFieldBlur);
  apiKeyToggleBtn.addEventListener('click', handleToggleApiKeyClick);
  testBtn.addEventListener('click', handleTestClick);

  return {
    load,
    flush,
    handleStorageChange,
    resetApiKeyVisibility,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      cancelDebounceTimer();
      baseUrlInput.removeEventListener('input', onBaseUrlEdit);
      baseUrlInput.removeEventListener('compositionend', onBaseUrlEdit);
      baseUrlInput.removeEventListener('blur', handleFieldBlur);
      apiKeyInput.removeEventListener('input', onApiKeyEdit);
      apiKeyInput.removeEventListener('compositionend', onApiKeyEdit);
      apiKeyInput.removeEventListener('blur', handleFieldBlur);
      if (mode === 'modal') {
        apiKeyInput.removeEventListener('paste', stopClipboardPropagation);
        apiKeyInput.removeEventListener('copy', stopClipboardPropagation);
        apiKeyInput.removeEventListener('cut', stopClipboardPropagation);
      }
      modelInput.removeEventListener('input', onModelEdit);
      modelInput.removeEventListener('compositionend', onModelEdit);
      modelInput.removeEventListener('blur', handleFieldBlur);
      apiKeyToggleBtn.removeEventListener('click', handleToggleApiKeyClick);
      testBtn.removeEventListener('click', handleTestClick);
    },
  };
}
