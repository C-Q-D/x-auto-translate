import { resetApiKeyVisibilityElements } from '../popup/openai-section.ts';
import { SETTINGS_PANEL_CSS } from '../popup/panel-styles.ts';
import { bindSettingsPanel, buildSettingsPanelElement } from '../popup/panel-ui.ts';
import type { MediaQueryListLike, PanelWindowLike, SettingsPanelDeps, SettingsPanelHandle } from '../popup/panel-ui.ts';
import type { OfflinePackController } from '../shared/offline-languages.ts';
import { DEFAULT_PANEL_THEME } from '../shared/storage.ts';
import type { PanelTheme } from '../shared/storage.ts';
import type { SettingsModalController } from './index.ts';

export const SETTINGS_HOST_ID = 'xat-settings-host';

export type SettingsModalWindowLike = {
  readonly HTMLDialogElement?: { readonly prototype: object };
  getComputedStyle?: (element: Element) => { readonly backgroundColor?: string; readonly paddingLeft?: string };
  matchMedia?: (query: string) => MediaQueryListLike;
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
};

export interface SettingsModalDeps extends Omit<SettingsPanelDeps, 'mode' | 'offlinePacks' | 'win' | 'resolveSystemTheme' | 'onThemeChange'> {
  doc?: Document;
  win?: SettingsModalWindowLike | null;
  onMountRoot?: (root: ParentNode) => void;
}

function parseRgbLuminance(color: string): number | null {
  const match =
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?%?))?\s*\)/i.exec(
      color,
    );
  if (!match) {
    return null;
  }
  const alphaRaw = match[4];
  if (alphaRaw !== undefined) {
    const alpha = alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw);
    if (!Number.isFinite(alpha) || alpha <= 0.05) {
      return null;
    }
  }
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return null;
  }
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function readElementLuminance(target: Element, win: SettingsModalWindowLike): number | null {
  if (typeof win.getComputedStyle !== 'function') {
    return null;
  }
  try {
    const bg = win.getComputedStyle(target).backgroundColor;
    return typeof bg === 'string' ? parseRgbLuminance(bg) : null;
  } catch {
    return null;
  }
}

function matchesDarkColorScheme(win: SettingsModalWindowLike): boolean {
  if (typeof win.matchMedia !== 'function') {
    return false;
  }
  try {
    return Boolean(win.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch {
    return false;
  }
}

function detectTheme(doc: Document, win: SettingsModalWindowLike | null): 'light' | 'dark' {
  if (!win) {
    return 'light';
  }
  for (const target of [doc.body, doc.documentElement]) {
    if (!target) continue;
    const luminance = readElementLuminance(target, win);
    if (luminance !== null) {
      return luminance < 0.5 ? 'dark' : 'light';
    }
  }
  return matchesDarkColorScheme(win) ? 'dark' : 'light';
}

function isDialogOpen(dialog: HTMLDialogElement | null): boolean {
  if (!dialog) {
    return false;
  }
  return Boolean(dialog.open || dialog.hasAttribute('open'));
}

function showDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
    return;
  }
  dialog.setAttribute('open', '');
}

function closeDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === 'function') {
    dialog.close();
    return;
  }
  dialog.removeAttribute('open');
}

function resolveWindow(doc: Document, injected?: SettingsModalWindowLike | null): SettingsModalWindowLike | null {
  if (injected !== undefined) {
    return injected;
  }
  if (doc.defaultView) {
    return doc.defaultView as unknown as SettingsModalWindowLike;
  }
  return typeof window === 'undefined' ? null : (window as unknown as SettingsModalWindowLike);
}

export function createSettingsModal(
  offlinePacks: OfflinePackController,
  deps?: SettingsModalDeps,
): SettingsModalController {
  let host: HTMLElement | null = null;
  let shadowRoot: ShadowRoot | null = null;
  let dialog: HTMLDialogElement | null = null;
  let panelElement: HTMLElement | null = null;
  let panelHandle: SettingsPanelHandle | null = null;
  let backdropClickHandler: ((event: Event) => void) | null = null;
  let dialogCloseHandler: (() => void) | null = null;
  let currentTheme: PanelTheme = DEFAULT_PANEL_THEME;
  let hiddenHandled = false;
  let pendingHide = false;
  let pendingRefresh = false;
  let disposed = false;

  const getDoc = (): Document => deps?.doc ?? document;

  // Apply theme strictly onto the closed Shadow DOM <dialog>, never mutating host document or <meta name="color-scheme">.
  const applyDialogTheme = (targetDialog: HTMLDialogElement, doc: Document, win: SettingsModalWindowLike | null): void => {
    const resolved = currentTheme === 'system' ? detectTheme(doc, win) : currentTheme;
    targetDialog.setAttribute('data-theme', resolved);
  };

  const handleDialogClosed = (): void => {
    if (hiddenHandled) {
      return;
    }
    hiddenHandled = true;
    if (panelHandle) {
      void panelHandle.onPanelHide();
      return;
    }
    pendingHide = true;
    if (panelElement) {
      resetApiKeyVisibilityElements(panelElement);
    }
  };

  const close = (): void => {
    if (!dialog || !isDialogOpen(dialog)) {
      return;
    }
    closeDialog(dialog);
    handleDialogClosed();
  };

  const ensureMounted = (doc: Document, win: SettingsModalWindowLike | null): boolean => {
    if (host && dialog) {
      if (!host.isConnected) {
        const mountTarget = doc.documentElement ?? doc.body;
        mountTarget?.append(host);
      }
      return false;
    }

    const nextHost = doc.createElement('div');
    nextHost.id = SETTINGS_HOST_ID;
    nextHost.setAttribute('data-xat-ui', 'true');

    const attachedShadow =
      typeof nextHost.attachShadow === 'function' ? nextHost.attachShadow({ mode: 'closed' }) : null;
    const container: ParentNode = attachedShadow ?? nextHost;

    const style = doc.createElement('style');
    style.textContent = SETTINGS_PANEL_CSS;

    const nextDialog = doc.createElement('dialog') as HTMLDialogElement;
    nextDialog.className = 'xat-modal-dialog';
    nextDialog.setAttribute('closedby', 'any');
    nextDialog.setAttribute('aria-labelledby', 'xat-panel-title');

    const panel = buildSettingsPanelElement(doc, {
      mode: 'modal',
      onClose: close,
    });
    nextDialog.append(panel);

    const onDialogClose = (): void => {
      if (isDialogOpen(nextDialog)) {
        return;
      }
      handleDialogClosed();
    };
    dialogCloseHandler = onDialogClose;
    nextDialog.addEventListener('close', onDialogClose);

    const dialogCtor =
      win?.HTMLDialogElement ?? (typeof HTMLDialogElement === 'undefined' ? undefined : HTMLDialogElement);
    const supportsClosedBy = Boolean(dialogCtor && 'closedBy' in dialogCtor.prototype);

    if (!supportsClosedBy) {
      const onBackdropClick = (event: Event): void => {
        if (event.target !== nextDialog) {
          return;
        }
        const pointer = event as MouseEvent;
        if (typeof pointer.clientX !== 'number' || typeof pointer.clientY !== 'number') {
          return;
        }
        if (typeof nextDialog.getBoundingClientRect !== 'function') {
          return;
        }
        const rect = nextDialog.getBoundingClientRect();
        const isDialogContent =
          rect.top <= pointer.clientY &&
          pointer.clientY <= rect.top + rect.height &&
          rect.left <= pointer.clientX &&
          pointer.clientX <= rect.left + rect.width;
        if (isDialogContent) {
          return;
        }
        close();
      };
      backdropClickHandler = onBackdropClick;
      nextDialog.addEventListener('click', onBackdropClick);
    }

    container.append(style, nextDialog);
    const mountTarget = doc.documentElement ?? doc.body;
    if (!mountTarget) {
      throw new Error('Cannot mount settings modal without a root element');
    }
    mountTarget.append(nextHost);

    host = nextHost;
    shadowRoot = attachedShadow;
    dialog = nextDialog;
    panelElement = panel;
    deps?.onMountRoot?.(shadowRoot ?? nextHost);

    void bindSettingsPanel(panel, {
      mode: 'modal',
      win: win as PanelWindowLike | null,
      offlinePacks,
      sendMessage: deps?.sendMessage,
      readEnabledFn: deps?.readEnabledFn,
      writeEnabledFn: deps?.writeEnabledFn,
      readBatchSizeFn: deps?.readBatchSizeFn,
      writeBatchSizeFn: deps?.writeBatchSizeFn,
      readPanelThemeFn: deps?.readPanelThemeFn,
      writePanelThemeFn: deps?.writePanelThemeFn,
      resolveSystemTheme: () => detectTheme(getDoc(), resolveWindow(getDoc(), deps?.win)),
      onThemeChange: (nextTheme) => {
        currentTheme = nextTheme;
        if (!disposed && dialog === nextDialog) {
          applyDialogTheme(nextDialog, getDoc(), resolveWindow(getDoc(), deps?.win));
        }
      },
      readOpenAIModelsStoreFn: deps?.readOpenAIModelsStoreFn,
      writeOpenAIModelsStoreFn: deps?.writeOpenAIModelsStoreFn,
      requestHostPermissionFn: deps?.requestHostPermissionFn,
      generateProfileId: deps?.generateProfileId,
      addStorageChangeListener: deps?.addStorageChangeListener,
      removeStorageChangeListener: deps?.removeStorageChangeListener,
      scheduleFrame: deps?.scheduleFrame,
    }).then(
      (handle) => {
        if (disposed || dialog !== nextDialog) {
          if (pendingHide) {
            pendingHide = false;
            void handle.onPanelHide();
          }
          handle.dispose();
          return;
        }
        panelHandle = handle;
        if (pendingHide && !isDialogOpen(nextDialog)) {
          pendingHide = false;
          void handle.onPanelHide();
        } else if (pendingRefresh && isDialogOpen(nextDialog)) {
          pendingRefresh = false;
          void handle.refresh();
        }
      },
      () => {
        // Initial storage or DOM read errors are handled internally; ignore teardown rejections.
      },
    );

    return true;
  };

  const open = (): void => {
    if (disposed) {
      return;
    }
    const doc = getDoc();
    const win = resolveWindow(doc, deps?.win);
    const justMounted = ensureMounted(doc, win);
    if (!dialog) {
      return;
    }
    hiddenHandled = false;
    pendingHide = false;
    applyDialogTheme(dialog, doc, win);
    if (!isDialogOpen(dialog)) {
      showDialog(dialog);
    }
    if (!justMounted) {
      if (panelHandle) {
        void panelHandle.refresh();
      } else {
        pendingRefresh = true;
      }
    }
  };

  const isOpen = (): boolean => !disposed && isDialogOpen(dialog);

  const toggle = (): boolean => {
    if (disposed) {
      return false;
    }
    if (isOpen()) {
      close();
      return false;
    }
    open();
    return isOpen();
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    pendingRefresh = false;
    close();
    if (dialog && dialogCloseHandler) {
      dialog.removeEventListener('close', dialogCloseHandler);
    }
    dialogCloseHandler = null;
    if (dialog && backdropClickHandler) {
      dialog.removeEventListener('click', backdropClickHandler);
    }
    backdropClickHandler = null;
    panelHandle?.dispose();
    panelHandle = null;
    host?.remove();
    host = null;
    shadowRoot = null;
    dialog = null;
    panelElement = null;
    currentTheme = DEFAULT_PANEL_THEME;
    hiddenHandled = false;
  };

  return {
    toggle,
    open,
    close,
    isOpen,
    dispose,
  };
}
