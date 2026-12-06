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

function formatBatchErrorText(kind: BatchErrorKind, fallbackBatchSize: number): string {
  switch (kind) {
    case 'empty':
      return `请输入大于 0 的整数，当前仍沿用 ${fallbackBatchSize} 条`;
    case 'overflow':
      return `数值过大，请输入安全范围内的正整数，当前仍沿用 ${fallbackBatchSize} 条`;
    case 'invalid':
      return `仅支持正整数（如 20），不支持 0、负数、小数或非数字，当前仍沿用 ${fallbackBatchSize} 条`;
  }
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

async function loadInitialEnabled(
  sendMessage: SendMessageFn,
  readEnabledFn: () => Promise<boolean>,
): Promise<boolean> {
  try {
    const response = await sendMessage({ type: 'GET_ENABLED' });
    if (response == null) {
      const stored = await readEnabledFn();
      return typeof stored === 'boolean' ? stored : DEFAULT_ENABLED;
    }
    if (response.ok && 'enabled' in response && typeof response.enabled === 'boolean') {
      return response.enabled;
    }
    return DEFAULT_ENABLED;
  } catch {
    return DEFAULT_ENABLED;
  }
}

async function loadInitialBatchSize(
  sendMessage: SendMessageFn,
  readBatchSizeFn: () => Promise<number>,
): Promise<number> {
  try {
    const response = await sendMessage({ type: 'GET_BATCH_SIZE' });
    if (response == null) {
      const stored = await readBatchSizeFn();
      return typeof stored === 'number' ? (parseBatchSize(stored) ?? DEFAULT_BATCH_SIZE) : DEFAULT_BATCH_SIZE;
    }
    if (response.ok && 'batchSize' in response && typeof response.batchSize === 'number') {
      return parseBatchSize(response.batchSize) ?? DEFAULT_BATCH_SIZE;
    }
    return DEFAULT_BATCH_SIZE;
  } catch {
    return DEFAULT_BATCH_SIZE;
  }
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

  let lastEnabled = DEFAULT_ENABLED;
  let lastValidBatchSize = DEFAULT_BATCH_SIZE;

  try {
    const [initialEnabled, initialBatchSize] = await Promise.all([
      loadInitialEnabled(sendMessage, readEnabledFn),
      loadInitialBatchSize(sendMessage, readBatchSizeFn),
    ]);
    lastEnabled = initialEnabled;
    lastValidBatchSize = initialBatchSize;

    renderState(toggle, status, lastEnabled);
    batchInput.value = String(lastValidBatchSize);
    setBatchFeedback(batchInput, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
  } finally {
    toggle.disabled = false;
    batchInput.disabled = false;
  }

  let saveSeq = 0;
  let pendingWriteSeq = 0;
  let pendingTargetBatchSize: number | null = null;
  let activeErrorKind: BatchErrorKind | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const processBatchInput = (): void => {
    const raw = batchInput.value;
    const parsed = parseBatchSize(raw);
    saveSeq += 1;
    const seq = saveSeq;

    if (parsed === null) {
      const errorKind = classifyBatchError(raw);
      activeErrorKind = errorKind;
      setBatchFeedback(batchInput, batchFeedback, true, formatBatchErrorText(errorKind, lastValidBatchSize));
      return;
    }

    activeErrorKind = null;
    if (parsed === lastValidBatchSize && pendingTargetBatchSize === null) {
      setBatchFeedback(batchInput, batchFeedback, false, formatCurrentBatchText(lastValidBatchSize));
      return;
    }

    setBatchFeedback(batchInput, batchFeedback, false, '保存中…');
    pendingTargetBatchSize = parsed;
    pendingWriteSeq = seq;

    const op = async (): Promise<void> => {
      let saved = false;
      try {
        const resp = await sendMessage({ type: 'SET_BATCH_SIZE', batchSize: parsed });
        if (resp == null) {
          await writeBatchSizeFn(parsed);
          saved = true;
        } else if (resp.ok) {
          saved = true;
        }
      } catch {
        saved = false;
      }

      if (pendingWriteSeq === seq) {
        pendingTargetBatchSize = null;
      }

      if (saved) {
        lastValidBatchSize = parsed;
        if (seq === saveSeq) {
          setBatchFeedback(batchInput, batchFeedback, false, formatSavedBatchText(parsed));
        } else if (activeErrorKind !== null) {
          setBatchFeedback(
            batchInput,
            batchFeedback,
            true,
            formatBatchErrorText(activeErrorKind, lastValidBatchSize),
          );
        }
        return;
      }

      if (seq === saveSeq) {
        setBatchFeedback(batchInput, batchFeedback, true, `保存失败，当前仍沿用 ${lastValidBatchSize} 条`);
      }
    };

    writeChain = writeChain.then(op).then(() => undefined, () => undefined);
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
      const nextEnabled = toggle.checked;
      toggle.disabled = true;
      try {
        const updateResp = await sendMessage({ type: 'SET_ENABLED', enabled: nextEnabled });
        if (updateResp == null) {
          await writeEnabledFn(nextEnabled);
        } else if (!updateResp.ok) {
          renderState(toggle, status, lastEnabled);
          return;
        }
        lastEnabled = nextEnabled;
        renderState(toggle, status, nextEnabled);
      } catch {
        renderState(toggle, status, lastEnabled);
      } finally {
        toggle.disabled = false;
      }
    })();
  });
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && Boolean(chrome.storage?.local)) {
  void initPopup();
}
