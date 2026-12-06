import { createChromeOfflineAdapter } from '../content/chrome-offline-adapter.ts';
import { getDefaultTranslatorCtor } from '../shared/offline-languages.ts';
import type { OfflinePackController } from '../shared/offline-languages.ts';
import { bindSettingsPanel } from './panel-ui.ts';
import type { SendMessageFn, SettingsPanelHandle } from './panel-ui.ts';

export interface PopupDeps {
  doc?: Document;
  win?: Window;
  sendMessage?: SendMessageFn;
  readEnabledFn?: () => Promise<boolean>;
  writeEnabledFn?: (enabled: boolean) => Promise<void>;
  readBatchSizeFn?: () => Promise<number>;
  writeBatchSizeFn?: (batchSize: number) => Promise<void>;
  offlinePacks?: OfflinePackController;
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
  let handle: SettingsPanelHandle | null = null;
  const onPageHide = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    handle?.dispose();
    localAdapter?.stop();
  };

  if (typeof win?.addEventListener === 'function') {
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
      offlinePacks,
    });
    if (cleanedUp) {
      handle.dispose();
    }
  } catch (error) {
    if (typeof win?.removeEventListener === 'function') {
      win.removeEventListener('pagehide', onPageHide);
    }
    localAdapter?.stop();
    throw error;
  }
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && Boolean(chrome.storage?.local)) {
  void initPopup();
}
