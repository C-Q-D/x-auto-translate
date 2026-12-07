import { createChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import { getDefaultTranslatorCtor } from '../shared/offline-languages.ts';
import type { OfflinePackController } from '../shared/offline-languages.ts';
import type { OpenAIConfig } from '../shared/openai-config.ts';
import { resetApiKeyVisibilityElements } from './openai-section.ts';
import type { RequestHostPermissionFn, WriteOpenAIConfigFn } from './openai-section.ts';
import { bindSettingsPanel } from './panel-ui.ts';
import type { PanelStorageChangeListener, SendMessageFn, SettingsPanelHandle } from './panel-ui.ts';

export interface PopupDeps {
  doc?: Document;
  win?: Window;
  sendMessage?: SendMessageFn;
  readEnabledFn?: () => Promise<boolean>;
  writeEnabledFn?: (enabled: boolean) => Promise<void>;
  readBatchSizeFn?: () => Promise<number>;
  writeBatchSizeFn?: (batchSize: number) => Promise<void>;
  readOpenAIConfigFn?: () => Promise<OpenAIConfig>;
  writeOpenAIConfigFn?: WriteOpenAIConfigFn;
  requestHostPermissionFn?: RequestHostPermissionFn;
  openaiSaveDebounceMs?: number;
  offlinePacks?: OfflinePackController;
  addStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
  removeStorageChangeListener?: (listener: PanelStorageChangeListener) => void;
}

export async function initPopup(deps?: PopupDeps): Promise<void> {
  const doc = deps?.doc ?? document;
  const win = deps?.win ?? doc.defaultView ?? (typeof window === 'undefined' ? undefined : window);
  const localAdapter =
    deps?.offlinePacks === undefined && getDefaultTranslatorCtor()
      ? createChromeOfflineAdapter()
      : null;
  const offlinePacks: OfflinePackController | null = deps?.offlinePacks ?? localAdapter;

  let cleanedUp = false;
  let pendingFocusRefresh = false;
  let handle: SettingsPanelHandle | null = null;
  const onFocus = (): void => {
    if (cleanedUp) return;
    if (handle) {
      void handle.refresh({ preserveDraft: true, preserveOfflineError: true });
    } else {
      pendingFocusRefresh = true;
    }
  };
  const onPageHide = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('focus', onFocus);
    }
    if (handle) {
      void handle.onPanelHide();
      handle.dispose();
    } else {
      resetApiKeyVisibilityElements(doc);
    }
    localAdapter?.stop();
  };

  if (typeof win?.addEventListener === 'function') {
    win.addEventListener('focus', onFocus);
    win.addEventListener('pagehide', onPageHide, { once: true });
  }

  try {
    handle = await bindSettingsPanel(doc, {
      mode: 'window',
      sendMessage: deps?.sendMessage,
      readEnabledFn: deps?.readEnabledFn,
      writeEnabledFn: deps?.writeEnabledFn,
      readBatchSizeFn: deps?.readBatchSizeFn,
      writeBatchSizeFn: deps?.writeBatchSizeFn,
      readOpenAIConfigFn: deps?.readOpenAIConfigFn,
      writeOpenAIConfigFn: deps?.writeOpenAIConfigFn,
      requestHostPermissionFn: deps?.requestHostPermissionFn,
      openaiSaveDebounceMs: deps?.openaiSaveDebounceMs,
      offlinePacks,
      addStorageChangeListener: deps?.addStorageChangeListener,
      removeStorageChangeListener: deps?.removeStorageChangeListener,
    });
    if (cleanedUp) {
      void handle.onPanelHide();
      handle.dispose();
    } else if (pendingFocusRefresh) {
      pendingFocusRefresh = false;
      void handle.refresh({ preserveDraft: true, preserveOfflineError: true });
    }
  } catch (error) {
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('focus', onFocus);
      win.removeEventListener('pagehide', onPageHide);
    }
    localAdapter?.stop();
    throw error;
  }
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && Boolean(chrome.storage?.local)) {
  void initPopup();
}
