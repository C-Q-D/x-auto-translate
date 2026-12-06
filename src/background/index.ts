import {
  CACHE_CLEANUP_ALARM_NAME,
  CACHE_CLEANUP_PERIOD_MINUTES,
  createPersistentTranslationCache,
} from '../shared/cache.ts';
import type { TranslationCacheStore } from '../shared/cache.ts';
import type { ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import { DEFAULT_ENABLED, STORAGE_KEYS, readEnabled, writeEnabled } from '../shared/storage.ts';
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

export interface BackgroundDeps {
  storageArea?: StorageAreaLike;
  cacheStore?: TranslationCacheStore;
  alarms?: AlarmsApiLike;
  runtime?: {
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

export async function initializeDefaultState(storageArea: StorageAreaLike = chrome.storage.local): Promise<void> {
  const existing = await storageArea.get(STORAGE_KEYS.ENABLED);
  if (typeof existing[STORAGE_KEYS.ENABLED] !== 'boolean') {
    await writeEnabled(DEFAULT_ENABLED, storageArea);
  }
}

export async function ensureCleanupAlarm(
  alarms: AlarmsApiLike | undefined = typeof chrome === 'undefined' ? undefined : chrome.alarms,
): Promise<void> {
  await alarms?.create(CACHE_CLEANUP_ALARM_NAME, { periodInMinutes: CACHE_CLEANUP_PERIOD_MINUTES });
}

export async function handleMessage(
  message: ExtensionMessage,
  storageArea?: StorageAreaLike,
): Promise<ExtensionResponse> {
  try {
    if (message.type === 'GET_ENABLED') {
      const enabled = await readEnabled(storageArea);
      return { ok: true, enabled };
    }
    if (message.type === 'SET_ENABLED') {
      await writeEnabled(Boolean(message.enabled), storageArea);
      return { ok: true, enabled: Boolean(message.enabled) };
    }
    return { ok: false, error: 'Unknown message type' };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    return { ok: false, error: text };
  }
}

export function registerBackgroundListeners(deps: BackgroundDeps = {}): void {
  const api = typeof chrome === 'undefined' ? undefined : chrome;
  const runtime = deps.runtime ?? api?.runtime;
  const alarms = deps.alarms ?? api?.alarms;
  const cacheStore = deps.cacheStore ?? createPersistentTranslationCache();
  const warn = deps.warn ?? console.warn;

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

  runtime?.onInstalled.addListener(initialize);
  runtime?.onStartup?.addListener(initialize);
  alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === CACHE_CLEANUP_ALARM_NAME) cleanCache();
  });
  runtime?.onMessage.addListener((message: ExtensionMessage, _sender: unknown, sendResponse: (response: ExtensionResponse) => void) => {
    void handleMessage(message, deps.storageArea).then(sendResponse);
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
