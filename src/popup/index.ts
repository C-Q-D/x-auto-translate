import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_ENABLED,
  parseBatchSize,
  readBatchSize,
  readEnabled,
  writeBatchSize,
  writeEnabled,
} from '../shared/storage.ts';

type SendMessageFn = (message: ExtensionMessage) => Promise<ExtensionResponse | null | undefined>;
type BatchErrorKind = 'empty' | 'overflow' | 'invalid';
type LoadResult<T> = { ok: true; value: T } | { ok: false; fallback: T };

export interface PopupDeps {
  doc?: Document;
  sendMessage?: SendMessageFn;
  readEnabledFn?: () => Promise<boolean>;
  writeEnabledFn?: (enabled: boolean) => Promise<void>;
  readBatchSizeFn?: () => Promise<number>;
  writeBatchSizeFn?: (batchSize: number) => Promise<void>;
}

interface PopupElements {
  toggle: HTMLInputElement;
  status: HTMLElement;
  batchInput: HTMLInputElement;
  batchFeedback: HTMLElement;
}

function getElements(doc: Document): PopupElements {
  const toggle = doc.getElementById('master-toggle') as HTMLInputElement | null;
  const status = doc.getElementById('status-text');
  const batchInput = doc.getElementById('batch-size-input') as HTMLInputElement | null;
  const batchFeedback = doc.getElementById('batch-size-feedback');
  if (!toggle || !status || !batchInput || !batchFeedback) {
    throw new Error('Popup elements missing');
  }
  return { toggle, status, batchInput, batchFeedback };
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

export async function initPopup(deps?: PopupDeps): Promise<void> {
  const doc = deps?.doc ?? document;
  const sendMessage = deps?.sendMessage ?? sendToBackground;
  const readEnabledFn = deps?.readEnabledFn ?? readEnabled;
  const writeEnabledFn = deps?.writeEnabledFn ?? writeEnabled;
  const readBatchSizeFn = deps?.readBatchSizeFn ?? readBatchSize;
  const writeBatchSizeFn = deps?.writeBatchSizeFn ?? writeBatchSize;

  const { toggle, status, batchInput, batchFeedback } = getElements(doc);
  toggle.disabled = true;
  batchInput.disabled = true;

  let loadedEnabledKnown = false;
  let lastEnabled = DEFAULT_ENABLED;
  let loadedBatchSizeKnown = false;
  let lastValidBatchSize = DEFAULT_BATCH_SIZE;

  try {
    const [enabledResult, batchResult] = await Promise.all([
      loadInitialEnabled(sendMessage, readEnabledFn),
      loadInitialBatchSize(sendMessage, readBatchSizeFn),
    ]);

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
  } finally {
    toggle.disabled = false;
    batchInput.disabled = false;
  }

  let saveSeq = 0;
  let latestValidSaveSeq = 0;
  let latestCommittedSeq = 0;
  let latestFallbackWriteSeq = 0;
  let pendingWriteCount = 0;
  let activeErrorKind: BatchErrorKind | null = null;
  let saveErrorActive = false;
  let fallbackWriteChain: Promise<void> = Promise.resolve();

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

      if (outcome === 'stale') {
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
    if (isComposingInput(event)) {
      return;
    }
    processBatchInput();
  };

  batchInput.addEventListener('input', handleBatchEvent);
  batchInput.addEventListener('compositionend', handleBatchEvent);

  toggle.addEventListener('change', () => {
    void (async () => {
      const previousEnabled = lastEnabled;
      const previousKnown = loadedEnabledKnown;
      const nextEnabled = toggle.checked;
      toggle.disabled = true;
      try {
        const updateResp = await sendMessage({ type: 'SET_ENABLED', enabled: nextEnabled });
        if (updateResp == null) {
          await writeEnabledFn(nextEnabled);
        } else if (!updateResp.ok) {
          renderToggleFailure(toggle, status, previousEnabled, previousKnown);
          return;
        }
        lastEnabled = nextEnabled;
        loadedEnabledKnown = true;
        renderState(toggle, status, nextEnabled);
      } catch {
        renderToggleFailure(toggle, status, previousEnabled, previousKnown);
      } finally {
        toggle.disabled = false;
      }
    })();
  });
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && Boolean(chrome.storage?.local)) {
  void initPopup();
}
