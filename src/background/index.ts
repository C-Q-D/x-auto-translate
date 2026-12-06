import {
  CACHE_CLEANUP_ALARM_NAME,
  CACHE_CLEANUP_PERIOD_MINUTES,
  createPersistentTranslationCache,
} from '../shared/cache.ts';
import type { TranslationCacheStore } from '../shared/cache.ts';
import type { ContentCommandMessage, ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_ENABLED,
  STORAGE_KEYS,
  parseBatchSize,
  readBatchSize,
  readEnabled,
  readStorage,
  writeBatchSize,
  writeEnabled,
  writeStorage,
} from '../shared/storage.ts';
import type { StorageAreaLike } from '../shared/storage.ts';

export interface AlarmLike {
  name: string;
}

export interface AlarmsApiLike {
  create(name: string, alarmInfo: { periodInMinutes: number }): Promise<void> | void;
  onAlarm: {
    addListener(callback: (alarm: AlarmLike) => void): void;
  };
}

interface ActionTab {
  id?: number;
  url?: string;
}

interface WindowLike {
  id?: number;
  state?: string;
  tabs?: ActionTab[];
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

const FALLBACK_WIDTH = 388;
const FALLBACK_HEIGHT = 500;

export interface BackgroundDeps {
  storageArea?: StorageAreaLike;
  cacheStore?: TranslationCacheStore;
  alarms?: AlarmsApiLike;
  action?: { onClicked?: { addListener(callback: (tab: ActionTab) => void): void } };
  tabs?: { sendMessage(tabId: number, message: ContentCommandMessage): Promise<unknown> };
  windows?: {
    create(options: {
      url: string; type: 'popup'; width: number; height: number; focused: boolean; left?: number; top?: number;
    }): Promise<WindowLike | undefined>;
    update(id: number, options: { focused: boolean; state?: 'normal' }): Promise<WindowLike | undefined>;
    getCurrent(): Promise<WindowLike>;
    getAll?(options: { populate: boolean; windowTypes: ['popup'] }): Promise<WindowLike[]>;
    onRemoved?: { addListener(callback: (id: number) => void): void };
  };
  runtime?: {
    getURL?(path: string): string;
    onInstalled: { addListener(callback: () => void): void };
    onStartup?: { addListener(callback: () => void): void };
    onMessage: {
      addListener(
        callback: (
          message: ExtensionMessage,
          sender: unknown,
          sendResponse: (response: ExtensionResponse) => void,
        ) => boolean | void,
      ): void;
    };
  };
  warn?: (message: string, context: Record<string, unknown>) => void;
}

export function isSupportedXUrl(url: string | undefined): boolean {
  return url !== undefined && /^https:\/\/(?:x|twitter)\.com(?:\/|\?|#|$)/i.test(url);
}

const storageWriteTails = new WeakMap<StorageAreaLike, Promise<void>>();

function runStorageWriteInOrder(area: StorageAreaLike, write: () => Promise<void>): Promise<void> {
  const result = (storageWriteTails.get(area) ?? Promise.resolve()).then(write);
  storageWriteTails.set(area, result.then(() => undefined, () => undefined));
  return result;
}

export async function initializeDefaultState(storageArea: StorageAreaLike = chrome.storage.local): Promise<void> {
  return runStorageWriteInOrder(storageArea, async () => {
    const existing = await readStorage(storageArea, [STORAGE_KEYS.ENABLED, STORAGE_KEYS.BATCH_SIZE]);
    const defaults: Record<string, unknown> = {};
    if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
      defaults[STORAGE_KEYS.ENABLED] = DEFAULT_ENABLED;
    }
    const batchSize = existing[STORAGE_KEYS.BATCH_SIZE];
    if (typeof batchSize !== 'number' || parseBatchSize(batchSize) === null) {
      defaults[STORAGE_KEYS.BATCH_SIZE] = DEFAULT_BATCH_SIZE;
    }
    if (Object.keys(defaults).length > 0) await writeStorage(storageArea, defaults);
  });
}

export async function ensureCleanupAlarm(
  alarms: AlarmsApiLike | undefined = typeof chrome === 'undefined' ? undefined : chrome.alarms,
): Promise<void> {
  await alarms?.create(CACHE_CLEANUP_ALARM_NAME, { periodInMinutes: CACHE_CLEANUP_PERIOD_MINUTES });
}

export async function handleMessage(
  message: unknown,
  storageArea?: StorageAreaLike,
  warn?: BackgroundDeps['warn'],
): Promise<ExtensionResponse> {
  try {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return { ok: false, error: 'INVALID_MESSAGE' };
    }
    if (!('type' in message)) return { ok: false, error: 'Unknown message type' };
    if (message.type === 'GET_ENABLED') {
      const enabled = await readEnabled(storageArea);
      return { ok: true, enabled };
    }
    if (message.type === 'SET_ENABLED') {
      const enabled = 'enabled' in message && Boolean(message.enabled);
      const area = storageArea ?? chrome.storage.local;
      await runStorageWriteInOrder(area, () => writeEnabled(enabled, area));
      return { ok: true, enabled };
    }
    if (message.type === 'GET_BATCH_SIZE') {
      return { ok: true, batchSize: await readBatchSize(storageArea) };
    }
    if (message.type === 'SET_BATCH_SIZE') {
      const parsed = 'batchSize' in message && typeof message.batchSize === 'number'
        ? parseBatchSize(message.batchSize) : null;
      if (parsed === null) return { ok: false, error: 'INVALID_BATCH_SIZE' };
      const area = storageArea ?? chrome.storage.local;
      await runStorageWriteInOrder(area, () => writeBatchSize(parsed, area));
      return { ok: true, batchSize: parsed };
    }
    return { ok: false, error: 'Unknown message type' };
  } catch (err) {
    const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
    warn?.('[x-auto-translate] background operation failed', { operation: 'handle_message', errorName });
    return { ok: false, error: errorName };
  }
}

export function registerBackgroundListeners(deps: BackgroundDeps = {}): void {
  const api = typeof chrome === 'undefined' ? undefined : chrome;
  const runtime = deps.runtime ?? api?.runtime;
  const alarms = deps.alarms ?? api?.alarms;
  const action = deps.action ?? api?.action;
  const tabs = deps.tabs ?? api?.tabs;
  const windows = deps.windows ?? api?.windows;
  const cacheStore = deps.cacheStore ?? createPersistentTranslationCache();
  const warn = deps.warn ?? console.warn;
  let fallbackWindowId: number | undefined;
  let openingFallbackPromise: Promise<void> | undefined;

  function reportFailure(operation: string, err: unknown): void {
    const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
    warn('[x-auto-translate] background operation failed', { operation, errorName });
  }

  function cleanCache(): void {
    void cacheStore.cleanupExpiredAndEvict().catch((err) => reportFailure('cleanup_cache', err));
  }

  function initialize(): void {
    void initializeDefaultState(deps.storageArea).catch((err) => reportFailure('initialize_enabled', err));
    void ensureCleanupAlarm(alarms).catch((err) => reportFailure('create_cleanup_alarm', err));
    cleanCache();
  }

  async function openFallback(): Promise<void> {
    if (!windows) return;
    const popupUrl = runtime?.getURL?.('popup/popup.html');
    if (!popupUrl) return;

    let existing: WindowLike | undefined;
    try {
      const popups = await windows.getAll?.({ populate: true, windowTypes: ['popup'] });
      existing = fallbackWindowId === undefined
        ? popups?.find((popup) => popup.tabs?.some((tab) => tab.url === popupUrl))
        : popups?.find((popup) => popup.id === fallbackWindowId);
    } catch (err) {
      reportFailure('find_settings_window', err);
    }

    const targetId = fallbackWindowId ?? existing?.id;
    if (targetId !== undefined) {
      fallbackWindowId = targetId;
      try {
        await windows.update(targetId, existing?.state === 'minimized' ? { focused: true, state: 'normal' } : { focused: true });
        return;
      } catch (err) {
        fallbackWindowId = undefined;
        reportFailure('focus_settings_window', err);
      }
    }

    const position: { left?: number; top?: number } = {};
    try {
      const { left, top, width, height } = await windows.getCurrent();
      if (typeof left === 'number' && Number.isFinite(left) && typeof top === 'number' && Number.isFinite(top) &&
          typeof width === 'number' && Number.isFinite(width) && typeof height === 'number' && Number.isFinite(height)) {
        position.left = Math.max(0, Math.round(left + (width - FALLBACK_WIDTH) / 2));
        position.top = Math.max(0, Math.round(top + (height - FALLBACK_HEIGHT) / 2));
      }
    } catch (err) {
      reportFailure('locate_settings_window', err);
    }
    const popup = await windows.create({
      url: popupUrl, type: 'popup', width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT, focused: true, ...position,
    });
    fallbackWindowId = popup?.id;
  }

  async function handleActionClick(tab: ActionTab): Promise<void> {
    if (typeof tab?.id === 'number' && (tab.url === undefined || isSupportedXUrl(tab.url))) {
      try {
        const response: unknown = await tabs?.sendMessage(tab.id, { type: 'TOGGLE_SETTINGS_PANEL' });
        if (typeof response === 'object' && response !== null && 'ok' in response && response.ok === true) return;
      } catch (err) {
        reportFailure('toggle_settings_panel', err);
      }
    }
    openingFallbackPromise ??= openFallback()
      .catch((err) => reportFailure('open_settings_window', err))
      .finally(() => { openingFallbackPromise = undefined; });
    await openingFallbackPromise;
  }

  action?.onClicked?.addListener(handleActionClick);
  windows?.onRemoved?.addListener((id) => {
    if (id === fallbackWindowId) fallbackWindowId = undefined;
  });
  runtime?.onInstalled.addListener(initialize);
  runtime?.onStartup?.addListener(initialize);
  alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === CACHE_CLEANUP_ALARM_NAME) cleanCache();
  });
  runtime?.onMessage.addListener((message: ExtensionMessage, _sender: unknown, sendResponse: (response: ExtensionResponse) => void) => {
    void handleMessage(message, deps.storageArea, warn).then(sendResponse);
    return true;
  });
}

if (
  typeof chrome !== 'undefined' &&
  Boolean(chrome.runtime?.onMessage) &&
  Boolean(chrome.storage?.local)
) {
  registerBackgroundListeners();
}
