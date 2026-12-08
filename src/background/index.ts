import {
  CACHE_CLEANUP_ALARM_NAME,
  CACHE_CLEANUP_PERIOD_MINUTES,
  createPersistentTranslationCache,
} from '../shared/cache.ts';
import type { TranslationCacheStore } from '../shared/cache.ts';
import { formatOpenAIErrorMessage } from '../shared/errors.ts';
import type { OpenAIError } from '../shared/errors.ts';
import type { ContentCommandMessage, ExtensionMessage, ExtensionResponse } from '../shared/messages.ts';
import {
  getActiveOpenAIConfig,
  getDefaultOpenAIStorageArea,
  readOpenAIConfig,
  readOpenAIModelsStore,
  validateOpenAIConfigForListModels,
  validateOpenAIConfigForSave,
  validateOpenAIConfigForTest,
  validateOpenAIModelsStoreForSave,
  writeOpenAIConfig,
  writeOpenAIModelsStore,
} from '../shared/openai-config.ts';
import type { OpenAIConfig } from '../shared/openai-config.ts';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_ENABLED,
  STORAGE_KEYS,
  parseBatchSize,
  parsePanelTheme,
  readBatchSize,
  readEnabled,
  readPanelTheme,
  readStorage,
  writeBatchSize,
  writeEnabled,
  writePanelTheme,
  writeStorage,
} from '../shared/storage.ts';
import type { StorageAreaLike } from '../shared/storage.ts';
import { OPENAI_TRANSLATE_TIMEOUT_MS, listOpenAIModels, testOpenAIConnection, translateWithOpenAI } from './openai-client.ts';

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

export const FALLBACK_WIDTH = 556;
export const FALLBACK_HEIGHT = 740;
export const MIN_CLAMPED_FALLBACK_HEIGHT = 500;
const FALLBACK_HEIGHT_MARGIN = 64;

export function computeFallbackHeight(currentWindowHeight: number | undefined): number {
  if (typeof currentWindowHeight !== 'number' || !Number.isFinite(currentWindowHeight)) {
    return FALLBACK_HEIGHT;
  }
  return Math.min(
    FALLBACK_HEIGHT,
    Math.max(MIN_CLAMPED_FALLBACK_HEIGHT, Math.floor(currentWindowHeight - FALLBACK_HEIGHT_MARGIN)),
  );
}

export interface PermissionsApiLike {
  contains(permissions: { origins: string[] }): Promise<boolean>;
  request(permissions: { origins: string[] }): Promise<boolean>;
}

export interface MessageSenderLike {
  tab?: { id?: number };
}

export interface HandleMessageDeps {
  permissions?: PermissionsApiLike | null;
  fetchFn?: typeof fetch;
  openaiTimeoutMs?: number;
  openaiTranslateTimeoutMs?: number;
  openFallback?: () => Promise<void>;
  sender?: MessageSenderLike;
  activeOpenAIRequests?: Map<string, AbortController>;
}

export interface BackgroundDeps {
  storageArea?: StorageAreaLike;
  cacheStore?: TranslationCacheStore;
  alarms?: AlarmsApiLike;
  permissions?: PermissionsApiLike | null;
  fetchFn?: typeof fetch;
  openaiTimeoutMs?: number;
  openaiTranslateTimeoutMs?: number;
  action?: { onClicked?: { addListener(callback: (tab: ActionTab) => void): void } };
  tabs?: {
    sendMessage(tabId: number, message: ContentCommandMessage): Promise<unknown>;
    onRemoved?: { addListener(callback: (tabId: number) => void): void };
  };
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
const openAIConfigArrivalSeq = new WeakMap<StorageAreaLike, number>();
const openAIConfigCommittedSeq = new WeakMap<StorageAreaLike, number>();
const defaultActiveOpenAIRequests = new Map<string, AbortController>();

function runStorageWriteInOrder<T>(area: StorageAreaLike, write: () => Promise<T>): Promise<T> {
  const result = (storageWriteTails.get(area) ?? Promise.resolve()).then(write);
  storageWriteTails.set(area, result.then(() => undefined, () => undefined));
  return result;
}

function allocateOpenAIConfigSeq(area: StorageAreaLike): number {
  const seq = (openAIConfigArrivalSeq.get(area) ?? 0) + 1;
  openAIConfigArrivalSeq.set(area, seq);
  return seq;
}

function writeOpenAIConfigIfLatest(
  config: OpenAIConfig,
  area: StorageAreaLike,
  seq: number,
): Promise<'saved' | 'superseded'> {
  return runStorageWriteInOrder(area, async () => {
    if (seq <= (openAIConfigCommittedSeq.get(area) ?? 0)) return 'superseded';
    await writeOpenAIConfig(config, area);
    openAIConfigCommittedSeq.set(area, seq);
    return 'saved';
  });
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

function openAIErrorResponse(openaiError: OpenAIError): ExtensionResponse {
  return { ok: false, error: openaiError.code, openaiError };
}

function permissionDenied(): ExtensionResponse {
  const code = 'OPENAI_PERMISSION_DENIED';
  return openAIErrorResponse({ code, message: formatOpenAIErrorMessage(code) });
}

function isUserGesturePermissionError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'NotAllowedError') return true;
  return typeof error === 'object' && error !== null && 'message' in error &&
    typeof error.message === 'string' && /user\s*gesture/i.test(error.message);
}

const safeErrorNames = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'AbortError', 'InvalidStateError', 'NotAllowedError', 'SecurityError', 'TimeoutError',
]);

function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return safeErrorNames.has(name) ? name : 'UnknownError';
}

function reportSanitizedFailure(warn: BackgroundDeps['warn'], operation: string, error: unknown): string {
  const errorName = safeErrorName(error);
  warn?.('[x-auto-translate] background operation failed', { operation, errorName });
  return errorName;
}

function resolvePermissions(deps?: HandleMessageDeps): PermissionsApiLike | null | undefined {
  return deps && 'permissions' in deps
    ? deps.permissions
    : (typeof chrome === 'undefined' ? null : chrome.permissions);
}

async function checkOriginPermission(
  permissions: PermissionsApiLike | null | undefined,
  originPattern: string,
  warn?: BackgroundDeps['warn'],
): Promise<boolean | null> {
  if (permissions == null) return false;
  try {
    return await permissions.contains({ origins: [originPattern] });
  } catch (error) {
    reportSanitizedFailure(warn, 'openai_permission_contains', error);
    return null;
  }
}

async function acquireOriginPermission(
  permissions: PermissionsApiLike | null | undefined,
  originPattern: string,
  requestPermission: boolean,
  warn?: BackgroundDeps['warn'],
): Promise<'granted' | 'denied' | 'needs_gesture'> {
  if (!permissions) return 'denied';
  if (requestPermission) {
    try {
      // The request must start before the message listener loses the user gesture.
      return await permissions.request({ origins: [originPattern] }) ? 'granted' : 'denied';
    } catch (error) {
      if (!isUserGesturePermissionError(error)) {
        reportSanitizedFailure(warn, 'openai_permission_request', error);
        return 'denied';
      }
    }
  }

  const alreadyGranted = await checkOriginPermission(permissions, originPattern, warn);
  if (alreadyGranted === true) return 'granted';
  return requestPermission && alreadyGranted === false ? 'needs_gesture' : 'denied';
}

async function openSettingsFallback(
  openFallback: HandleMessageDeps['openFallback'],
  warn?: BackgroundDeps['warn'],
): Promise<boolean> {
  if (!openFallback) return false;
  try {
    await openFallback();
    return true;
  } catch (error) {
    reportSanitizedFailure(warn, 'open_settings_window', error);
    return false;
  }
}

function permissionNeedsGesture(options: Pick<OpenAIError,
  'configSaved' | 'configSuperseded' | 'fallbackOpened' | 'skipSave' | 'action'
>): ExtensionResponse {
  const code = 'OPENAI_PERMISSION_NEEDS_GESTURE';
  return openAIErrorResponse({ code, ...options, message: formatOpenAIErrorMessage(code, options) });
}

function isMessageSender(sender: unknown): sender is MessageSenderLike {
  return typeof sender === 'object' && sender !== null && 'tab' in sender &&
    typeof sender.tab === 'object' && sender.tab !== null && 'id' in sender.tab && typeof sender.tab.id === 'number';
}

function cancelTabOpenAIRequests(requests: Map<string, AbortController>, tabId: number): void {
  const prefix = `${tabId}:`;
  for (const [key, controller] of requests) {
    if (!key.startsWith(prefix)) continue;
    requests.delete(key);
    controller.abort();
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

async function handleOpenAIConnectionTest(
  input: unknown,
  requestPermission: boolean,
  skipSave: boolean,
  storageArea?: StorageAreaLike,
  warn?: BackgroundDeps['warn'],
  extraDeps?: HandleMessageDeps,
): Promise<ExtensionResponse> {
  const validated = validateOpenAIConfigForTest(input);
  if (!validated.ok) return openAIErrorResponse(validated.error);

  const versionArea = skipSave ? null : storageArea ?? getDefaultOpenAIStorageArea();
  const testSeq = versionArea ? allocateOpenAIConfigSeq(versionArea) : 0;
  const permission = await acquireOriginPermission(
    resolvePermissions(extraDeps), validated.originPattern, requestPermission, warn,
  );
  if (permission === 'denied') return permissionDenied();
  if (permission === 'needs_gesture') {
    if (skipSave) {
      const fallbackOpened = await openSettingsFallback(extraDeps?.openFallback, warn);
      return permissionNeedsGesture({ skipSave: true, fallbackOpened });
    }

    let configSaved = false;
    let configSuperseded = false;
    try {
      if (versionArea) {
        const writeStatus = await writeOpenAIConfigIfLatest(validated.config, versionArea, testSeq);
        configSaved = writeStatus === 'saved';
        configSuperseded = writeStatus === 'superseded';
      }
    } catch (error) {
      reportSanitizedFailure(warn, 'save_openai_config_before_fallback', error);
    }
    const fallbackOpened = await openSettingsFallback(extraDeps?.openFallback, warn);
    return permissionNeedsGesture({
      configSaved,
      ...(configSuperseded ? { configSuperseded } : {}),
      fallbackOpened,
    });
  }

  const result = await testOpenAIConnection(validated.config, {
    fetchFn: extraDeps?.fetchFn,
    timeoutMs: extraDeps?.openaiTimeoutMs,
    warn,
  });
  if (!result.ok) return openAIErrorResponse(result.error);

  let configSuperseded = false;
  if (!skipSave) {
    try {
      if (!versionArea) throw new Error('Storage area unavailable');
      configSuperseded = await writeOpenAIConfigIfLatest(validated.config, versionArea, testSeq) === 'superseded';
    } catch (error) {
      return { ok: false, error: reportSanitizedFailure(warn, 'save_openai_config_after_test', error) };
    }
  }
  const { baseUrl, model } = validated.config;
  return {
    ok: true,
    openaiTest: { connected: true, baseUrl, model, ...(configSuperseded ? { configSaved: false } : {}) },
  };
}

async function handleOpenAIModelList(
  input: unknown,
  requestPermission: boolean,
  warn?: BackgroundDeps['warn'],
  extraDeps?: HandleMessageDeps,
): Promise<ExtensionResponse> {
  const validated = validateOpenAIConfigForListModels(input);
  if (!validated.ok) return openAIErrorResponse(validated.error);

  const permission = await acquireOriginPermission(
    resolvePermissions(extraDeps), validated.originPattern, requestPermission, warn,
  );
  if (permission === 'denied') return permissionDenied();
  if (permission === 'needs_gesture') {
    const fallbackOpened = await openSettingsFallback(extraDeps?.openFallback, warn);
    return permissionNeedsGesture({ action: 'list_models', fallbackOpened });
  }

  const result = await listOpenAIModels({ baseUrl: validated.baseUrl, apiKey: validated.apiKey }, {
    fetchFn: extraDeps?.fetchFn,
    timeoutMs: extraDeps?.openaiTimeoutMs,
    warn,
  });
  return result.ok ? { ok: true, openaiModelList: result.data } : openAIErrorResponse(result.error);
}

export async function handleMessage(
  message: unknown,
  storageArea?: StorageAreaLike,
  warn?: BackgroundDeps['warn'],
  extraDeps?: HandleMessageDeps,
): Promise<ExtensionResponse> {
  let handlingOpenAI = false;
  let operation = 'handle_message';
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
    if (message.type === 'GET_THEME') {
      operation = 'get_theme';
      return { ok: true, theme: await readPanelTheme(storageArea) };
    }
    if (message.type === 'SET_THEME') {
      operation = 'set_theme';
      const theme = parsePanelTheme('theme' in message ? message.theme : undefined);
      if (theme === null) return { ok: false, error: 'INVALID_THEME' };
      const area = storageArea ?? (typeof chrome === 'undefined' ? undefined : chrome.storage?.local);
      if (!area) throw new Error('Storage area unavailable');
      await runStorageWriteInOrder(area, () => writePanelTheme(theme, area));
      return { ok: true, theme };
    }
    handlingOpenAI = message.type === 'GET_OPENAI_CONFIG' || message.type === 'SET_OPENAI_CONFIG' ||
      message.type === 'GET_OPENAI_MODELS' || message.type === 'SET_OPENAI_MODELS' || message.type === 'LIST_OPENAI_MODELS' ||
      message.type === 'TEST_OPENAI_CONNECTION' || message.type === 'TRANSLATE_WITH_OPENAI' ||
      message.type === 'CANCEL_OPENAI_REQUEST';
    if (message.type === 'GET_OPENAI_CONFIG') {
      operation = 'get_openai_config';
      return { ok: true, openaiConfig: await readOpenAIConfig(storageArea) };
    }
    if (message.type === 'SET_OPENAI_CONFIG') {
      operation = 'set_openai_config';
      const validated = validateOpenAIConfigForSave('config' in message ? message.config : undefined);
      if (!validated.ok) return openAIErrorResponse(validated.error);
      const area = storageArea ?? getDefaultOpenAIStorageArea();
      if (!area) throw new Error('Storage area unavailable');
      const seq = allocateOpenAIConfigSeq(area);
      const saved = await runStorageWriteInOrder(area, async () => {
        const config = await writeOpenAIConfig(validated.config, area);
        openAIConfigCommittedSeq.set(area, Math.max(openAIConfigCommittedSeq.get(area) ?? 0, seq));
        return config;
      });
      return { ok: true, openaiConfig: saved };
    }
    if (message.type === 'GET_OPENAI_MODELS') {
      operation = 'get_openai_models';
      return { ok: true, openaiModels: await readOpenAIModelsStore(storageArea) };
    }
    if (message.type === 'SET_OPENAI_MODELS') {
      operation = 'set_openai_models';
      const validated = validateOpenAIModelsStoreForSave('store' in message ? message.store : undefined);
      if (!validated.ok) return openAIErrorResponse(validated.error);
      const area = storageArea ?? getDefaultOpenAIStorageArea();
      if (!area) throw new Error('Storage area unavailable');
      const seq = allocateOpenAIConfigSeq(area);
      const saved = await runStorageWriteInOrder(area, async () => {
        const store = await writeOpenAIModelsStore(validated.store, area);
        openAIConfigCommittedSeq.set(area, Math.max(openAIConfigCommittedSeq.get(area) ?? 0, seq));
        return store;
      });
      return { ok: true, openaiModels: saved };
    }
    if (message.type === 'LIST_OPENAI_MODELS') {
      operation = 'list_openai_models';
      return await handleOpenAIModelList(
        message,
        'requestPermission' in message && message.requestPermission === true,
        warn,
        extraDeps,
      );
    }
    if (message.type === 'TEST_OPENAI_CONNECTION') {
      operation = 'test_openai_connection';
      return await handleOpenAIConnectionTest(
        'config' in message ? message.config : undefined,
        'requestPermission' in message && message.requestPermission === true,
        'skipSave' in message && message.skipSave === true,
        storageArea,
        warn,
        extraDeps,
      );
    }
    if (message.type === 'TRANSLATE_WITH_OPENAI' || message.type === 'CANCEL_OPENAI_REQUEST') {
      if (!('requestId' in message) || !isNonBlankString(message.requestId)) {
        return { ok: false, error: 'INVALID_MESSAGE' };
      }
      const tabId = extraDeps?.sender?.tab?.id;
      const key = `${typeof tabId === 'number' ? tabId : 'unknown'}:${message.requestId}`;
      const requests = extraDeps?.activeOpenAIRequests ?? defaultActiveOpenAIRequests;
      if (message.type === 'CANCEL_OPENAI_REQUEST') {
        operation = 'cancel_openai_request';
        const controller = requests.get(key);
        if (!controller) return { ok: true, cancelled: false };
        requests.delete(key);
        controller.abort();
        return { ok: true, cancelled: true };
      }

      operation = 'translate_with_openai';
      if (!('tweetId' in message) || !isNonBlankString(message.tweetId) ||
          !('encodedText' in message) || !isNonBlankString(message.encodedText)) {
        return { ok: false, error: 'INVALID_MESSAGE' };
      }
      const { tweetId, encodedText } = message;
      const controller = new AbortController();
      requests.get(key)?.abort();
      requests.set(key, controller);
      const cancelledResponse = () => openAIErrorResponse({
        code: 'OPENAI_CANCELLED', message: formatOpenAIErrorMessage('OPENAI_CANCELLED'),
      });
      try {
        const area = storageArea ?? getDefaultOpenAIStorageArea();
        const pendingWrite = area ? storageWriteTails.get(area) : undefined;
        if (pendingWrite) {
          await pendingWrite;
          if (controller.signal.aborted) return cancelledResponse();
        }
        const store = await readOpenAIModelsStore(area);
        if (controller.signal.aborted) return cancelledResponse();
        const validated = validateOpenAIConfigForTest(getActiveOpenAIConfig(store));
        if (!validated.ok) {
          const { code } = validated.error;
          return openAIErrorResponse(code === 'OPENAI_NOT_CONFIGURED'
            ? { code, message: formatOpenAIErrorMessage(code) }
            : validated.error);
        }
        const permitted = await checkOriginPermission(resolvePermissions(extraDeps), validated.originPattern, warn);
        if (controller.signal.aborted) return cancelledResponse();
        if (permitted !== true) {
          return openAIErrorResponse({
            code: 'OPENAI_PERMISSION_DENIED',
            message: '尚未授权该模型域名，请打开扩展面板点「测试连接」完成授权',
          });
        }
        const result = await translateWithOpenAI(validated.config, encodedText, {
          fetchFn: extraDeps?.fetchFn,
          timeoutMs: extraDeps?.openaiTranslateTimeoutMs ?? OPENAI_TRANSLATE_TIMEOUT_MS,
          signal: controller.signal,
          warn,
        });
        return result.ok
          ? { ok: true, openaiTranslation: { tweetId, content: result.data.content } }
          : openAIErrorResponse(result.error);
      } finally {
        if (requests.get(key) === controller) requests.delete(key);
      }
    }
    return { ok: false, error: 'Unknown message type' };
  } catch (err) {
    const errorName = handlingOpenAI ? safeErrorName(err)
      : err instanceof Error && err.name ? err.name : 'UnknownError';
    warn?.('[x-auto-translate] background operation failed', { operation, errorName });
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
  const activeOpenAIRequests = new Map<string, AbortController>();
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
    const popupUrl = runtime?.getURL?.('popup/popup.html');
    if (!windows || !popupUrl) throw new Error('Settings window unavailable');

    let existing: WindowLike | undefined;
    try {
      const popups = await windows.getAll?.({ populate: true, windowTypes: ['popup'] });
      existing = fallbackWindowId === undefined
        ? popups?.find((popup) => popup.tabs?.some((tab) => tab.url === popupUrl))
        : popups?.find((popup) => popup.id === fallbackWindowId);
    } catch (err) {
      reportSanitizedFailure(warn, 'find_settings_window', err);
    }

    const targetId = fallbackWindowId ?? existing?.id;
    if (targetId !== undefined) {
      fallbackWindowId = targetId;
      try {
        await windows.update(targetId, existing?.state === 'minimized' ? { focused: true, state: 'normal' } : { focused: true });
        return;
      } catch (err) {
        fallbackWindowId = undefined;
        reportSanitizedFailure(warn, 'focus_settings_window', err);
      }
    }

    let popupHeight = FALLBACK_HEIGHT;
    const position: { left?: number; top?: number } = {};
    try {
      const { left, top, width, height } = await windows.getCurrent();
      popupHeight = computeFallbackHeight(height);
      if (typeof left === 'number' && Number.isFinite(left) && typeof top === 'number' && Number.isFinite(top) &&
          typeof width === 'number' && Number.isFinite(width) && typeof height === 'number' && Number.isFinite(height)) {
        position.left = Math.round(left + (width - FALLBACK_WIDTH) / 2);
        position.top = Math.round(top + (height - popupHeight) / 2);
      }
    } catch (err) {
      reportSanitizedFailure(warn, 'locate_settings_window', err);
    }
    const popup = await windows.create({
      url: popupUrl, type: 'popup', width: FALLBACK_WIDTH, height: popupHeight, focused: true, ...position,
    });
    fallbackWindowId = popup?.id;
  }

  function requestOpenFallback(): Promise<void> {
    openingFallbackPromise ??= openFallback().finally(() => { openingFallbackPromise = undefined; });
    return openingFallbackPromise;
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
    try {
      await requestOpenFallback();
    } catch (err) {
      reportSanitizedFailure(warn, 'open_settings_window', err);
    }
  }

  action?.onClicked?.addListener(handleActionClick);
  tabs?.onRemoved?.addListener((tabId) => cancelTabOpenAIRequests(activeOpenAIRequests, tabId));
  windows?.onRemoved?.addListener((id) => {
    if (id === fallbackWindowId) fallbackWindowId = undefined;
  });
  runtime?.onInstalled.addListener(initialize);
  runtime?.onStartup?.addListener(initialize);
  alarms?.onAlarm.addListener((alarm) => {
    if (alarm.name === CACHE_CLEANUP_ALARM_NAME) cleanCache();
  });
  const messageDeps: HandleMessageDeps = {
    ...('permissions' in deps ? { permissions: deps.permissions } : {}),
    fetchFn: deps.fetchFn,
    openaiTimeoutMs: deps.openaiTimeoutMs,
    openaiTranslateTimeoutMs: deps.openaiTranslateTimeoutMs,
    activeOpenAIRequests,
    openFallback: requestOpenFallback,
  };
  runtime?.onMessage.addListener((message: ExtensionMessage, sender: unknown, sendResponse: (response: ExtensionResponse) => void) => {
    void handleMessage(message, deps.storageArea, warn, {
      ...messageDeps, sender: isMessageSender(sender) ? sender : undefined,
    }).then(sendResponse);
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
