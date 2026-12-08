import { formatOpenAIErrorMessage } from './errors.ts';
import type { BaseUrlErrorDetail, OpenAIError } from './errors.ts';
import { readStorage, STORAGE_KEYS, writeStorage } from './storage.ts';
import type { StorageAreaLike } from './storage.ts';

export const OPENAI_REASONING_MODES = ['default', 'off', 'minimal', 'low', 'medium', 'high'] as const;
export type OpenAIReasoningMode = (typeof OPENAI_REASONING_MODES)[number];
export const DEFAULT_OPENAI_REASONING_MODE: OpenAIReasoningMode = 'default';
export const MAX_OPENAI_MODEL_PROFILES = 20;
export const MAX_OPENAI_LISTED_MODELS = 1000;

export interface OpenAIConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoning?: OpenAIReasoningMode;
}

export type OpenAIConfigField = 'baseUrl' | 'apiKey' | 'model';

export interface OpenAIModelProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoning: OpenAIReasoningMode;
}

export interface OpenAIModelsStore {
  version: 2;
  activeId: string | null;
  profiles: OpenAIModelProfile[];
}

export const EMPTY_OPENAI_MODELS_STORE: Readonly<OpenAIModelsStore> = Object.freeze({
  version: 2,
  activeId: null,
  profiles: [],
});

export interface OpenAIModelListItem {
  id: string;
  chat: boolean;
}

export interface OpenAIPresetEndpoint {
  readonly id: 'deepseek' | 'openai';
  readonly label: string;
  readonly defaultName: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly defaultReasoning: OpenAIReasoningMode;
}

export const OPENAI_PRESET_ENDPOINTS: ReadonlyArray<OpenAIPresetEndpoint> = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek 官方',
    defaultName: 'DeepSeek 极速',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    defaultReasoning: 'off',
  }),
  Object.freeze({
    id: 'openai',
    label: 'OpenAI 官方',
    defaultName: 'GPT 精翻',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5.2',
    defaultReasoning: 'off',
  }),
]);

export type BaseUrlValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; code: 'OPENAI_INVALID_BASE_URL'; detail: BaseUrlErrorDetail; message: string };

export type ApiKeyValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; code: 'OPENAI_INVALID_API_KEY'; message: string };

export const EMPTY_OPENAI_CONFIG: Readonly<OpenAIConfig> = Object.freeze({
  baseUrl: '',
  apiKey: '',
  model: '',
});

export const OPENAI_BASE_URL_PLACEHOLDER = 'https://api.openai.com/v1';

function hasAsciiControlChars(value: string): boolean {
  return /[\u0000-\u001F\u007F]/u.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidBaseUrl(detail: BaseUrlErrorDetail): Extract<BaseUrlValidationResult, { ok: false }> {
  const code = 'OPENAI_INVALID_BASE_URL';
  return { ok: false, code, detail, message: formatOpenAIErrorMessage(code, { detail }) };
}

function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return pathname.slice(0, end);
}

export function validateAndNormalizeBaseUrl(raw: string): BaseUrlValidationResult {
  if (hasAsciiControlChars(raw)) return invalidBaseUrl('control_chars');
  const trimmed = raw.trim();
  if (trimmed === '') return invalidBaseUrl('malformed');
  if (trimmed.includes('?') || trimmed.includes('#')) return invalidBaseUrl('query_or_hash');
  if (!/^https?:\/\//iu.test(trimmed)) return invalidBaseUrl('malformed');

  const authority = trimmed.slice(trimmed.indexOf('://') + 3).split(/[/\\]/u, 1)[0];
  if (authority === '') return invalidBaseUrl('malformed');
  if (authority.includes('@')) return invalidBaseUrl('credentials');
  if (authority.startsWith('[')) return invalidBaseUrl('ipv6_loopback');

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return invalidBaseUrl('malformed');
  }
  if (url.search !== '' || url.hash !== '') return invalidBaseUrl('query_or_hash');
  if (url.username !== '' || url.password !== '') return invalidBaseUrl('credentials');
  if (url.hostname.startsWith('[') || url.hostname.includes(':')) return invalidBaseUrl('ipv6_loopback');
  if (url.hostname === '' || url.hostname.includes('*')) return invalidBaseUrl('malformed');
  if (url.hostname.endsWith('.')) return invalidBaseUrl('trailing_dot');
  if (url.protocol === 'http:') {
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return invalidBaseUrl('http_non_loopback');
  } else if (url.protocol !== 'https:') {
    return invalidBaseUrl('malformed');
  }
  const strippedPath = stripTrailingSlashes(url.pathname);
  return { ok: true, normalized: `${url.protocol}//${url.host}${strippedPath}` };
}

function invalidApiKey(): Extract<ApiKeyValidationResult, { ok: false }> {
  const code = 'OPENAI_INVALID_API_KEY';
  return { ok: false, code, message: formatOpenAIErrorMessage(code) };
}

export function validateAndNormalizeApiKey(raw: string): ApiKeyValidationResult {
  if (hasAsciiControlChars(raw)) return invalidApiKey();
  const normalized = raw.trim();
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized.charCodeAt(i) > 0xff) return invalidApiKey();
  }
  return { ok: true, normalized };
}

export function toHostPermissionOrigin(baseUrl: string): string | null {
  const result = validateAndNormalizeBaseUrl(baseUrl);
  if (!result.ok) return null;
  const url = new URL(result.normalized);
  return `${url.protocol}//${url.hostname}/*`;
}

export function toChatCompletionsUrl(baseUrl: string): string | null {
  const result = validateAndNormalizeBaseUrl(baseUrl);
  if (!result.ok) return null;
  const url = new URL(result.normalized);
  const strippedPath = stripTrailingSlashes(url.pathname);
  return strippedPath.endsWith('/chat/completions')
    ? result.normalized
    : `${result.normalized}/chat/completions`;
}

export function parseReasoningMode(raw: unknown): OpenAIReasoningMode | null {
  return OPENAI_REASONING_MODES.find((mode) => mode === raw) ?? null;
}

export function isDeepSeekTarget(baseUrl: string, model: string): boolean {
  const matchesModel = model.trim().toLowerCase().includes('deepseek');
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === 'deepseek.com' || hostname.endsWith('.deepseek.com') || matchesModel;
  } catch {
    return matchesModel;
  }
}

export function buildReasoningRequestFields(
  baseUrl: string,
  model: string,
  mode?: OpenAIReasoningMode,
): Record<string, unknown> {
  if (mode === undefined || mode === 'default') return {};
  if (mode === 'off') {
    return isDeepSeekTarget(baseUrl, model)
      ? { thinking: { type: 'disabled' } }
      : { reasoning_effort: 'none' };
  }
  return { reasoning_effort: mode };
}

export function toModelsUrl(baseUrl: string): string | null {
  const result = validateAndNormalizeBaseUrl(baseUrl);
  if (!result.ok) return null;

  const { normalized } = result;
  const { pathname } = new URL(normalized);
  const chatSuffix = '/chat/completions';
  // Match the suffix within the path so removing it cannot change the origin.
  if (pathname.endsWith(chatSuffix)) return normalized.slice(0, -chatSuffix.length) + '/models';
  return pathname.endsWith('/models') ? normalized : `${normalized}/models`;
}

export function isLikelyChatModelId(id: string): boolean {
  return !/(?:^|[-_/:.])(?:embedding|text-embedding|whisper|tts|dall-e|image|gpt-image|chatgpt-image|moderation|omni-moderation|transcribe|realtime|audio|sora|babbage|davinci)(?:$|[-_/:.])/i.test(id);
}

type InvalidOpenAIConfig = { ok: false; error: OpenAIError };

function invalidConfig(options?: { action?: 'list_models' }): InvalidOpenAIConfig {
  const code = 'OPENAI_BAD_REQUEST';
  return { ok: false, error: { code, message: formatOpenAIErrorMessage(code, options), ...options } };
}

type OpenAIConfigSaveResult =
  | { ok: true; config: OpenAIConfig }
  | { ok: false; error: OpenAIError };

type OpenAIConfigTestResult =
  | { ok: true; config: OpenAIConfig; originPattern: string; endpointUrl: string }
  | { ok: false; error: OpenAIError };

function isBlankConfigField(value: string): boolean {
  return !hasAsciiControlChars(value) && value.trim() === '';
}

export function validateOpenAIConfigForSave(input: unknown): OpenAIConfigSaveResult {
  if (!isOpenAIConfigPayload(input)) return invalidConfig();

  const baseUrl = isBlankConfigField(input.baseUrl)
    ? { ok: true as const, normalized: '' }
    : validateAndNormalizeBaseUrl(input.baseUrl);
  if (!baseUrl.ok) {
    return { ok: false, error: { code: baseUrl.code, message: baseUrl.message } };
  }
  const apiKey = validateAndNormalizeApiKey(input.apiKey);
  if (!apiKey.ok) return { ok: false, error: { code: apiKey.code, message: apiKey.message } };

  const reasoning = parseReasoningMode(input.reasoning);
  return {
    ok: true,
    config: {
      baseUrl: baseUrl.normalized,
      apiKey: apiKey.normalized,
      model: input.model.trim(),
      ...(reasoning === null ? {} : { reasoning }),
    },
  };
}

function missingConfigFields(missingFields: ReadonlyArray<OpenAIConfigField>): OpenAIConfigTestResult {
  const code = 'OPENAI_NOT_CONFIGURED';
  return { ok: false, error: { code, missingFields, message: formatOpenAIErrorMessage(code, { missingFields }) } };
}

export function validateOpenAIConfigForTest(input: unknown): OpenAIConfigTestResult {
  if (!hasOpenAIConfigFields(input)) return missingConfigFields(['baseUrl', 'apiKey', 'model']);
  const reasoning = parseReasoningMode(input.reasoning);
  if ('reasoning' in input && reasoning === null) return invalidConfig();

  const missingFields: OpenAIConfigField[] = [];
  if (isBlankConfigField(input.baseUrl)) missingFields.push('baseUrl');
  if (isBlankConfigField(input.apiKey)) missingFields.push('apiKey');
  if (input.model.trim() === '') missingFields.push('model');
  if (missingFields.length > 0) return missingConfigFields(missingFields);

  const baseUrl = validateAndNormalizeBaseUrl(input.baseUrl);
  if (!baseUrl.ok) {
    return { ok: false, error: { code: baseUrl.code, message: baseUrl.message } };
  }
  const apiKey = validateAndNormalizeApiKey(input.apiKey);
  if (!apiKey.ok) return { ok: false, error: { code: apiKey.code, message: apiKey.message } };

  return {
    ok: true,
    config: {
      baseUrl: baseUrl.normalized,
      apiKey: apiKey.normalized,
      model: input.model.trim(),
      ...(reasoning === null ? {} : { reasoning }),
    },
    originPattern: toHostPermissionOrigin(baseUrl.normalized)!,
    endpointUrl: toChatCompletionsUrl(baseUrl.normalized)!,
  };
}

export function validateOpenAIConfigForListModels(input: unknown):
  | { ok: true; baseUrl: string; apiKey: string; originPattern: string; modelsUrl: string }
  | { ok: false; error: OpenAIError } {
  const action = 'list_models';
  if (!isPlainObject(input) || typeof input.baseUrl !== 'string' || typeof input.apiKey !== 'string') {
    return invalidConfig({ action });
  }

  const missingFields: OpenAIConfigField[] = [];
  const blankBaseUrl = isBlankConfigField(input.baseUrl);
  const blankApiKey = isBlankConfigField(input.apiKey);
  const baseUrl = blankBaseUrl ? null : validateAndNormalizeBaseUrl(input.baseUrl);
  if (baseUrl?.ok === false) {
    return { ok: false, error: { code: baseUrl.code, message: baseUrl.message, action } };
  }
  if (baseUrl === null) missingFields.push('baseUrl');
  const apiKey = validateAndNormalizeApiKey(input.apiKey);
  if (!apiKey.ok) return { ok: false, error: { code: apiKey.code, message: apiKey.message, action } };
  if (blankApiKey) missingFields.push('apiKey');
  if (baseUrl === null || missingFields.length > 0) {
    const code = 'OPENAI_NOT_CONFIGURED';
    return { ok: false, error: { code, missingFields, message: formatOpenAIErrorMessage(code, { missingFields }), action } };
  }

  return {
    ok: true,
    baseUrl: baseUrl.normalized,
    apiKey: apiKey.normalized,
    originPattern: toHostPermissionOrigin(baseUrl.normalized)!,
    modelsUrl: toModelsUrl(baseUrl.normalized)!,
  };
}

export function isOpenAIConfigComplete(config: OpenAIConfig | null | undefined): boolean {
  return validateOpenAIConfigForTest(config).ok;
}

function hasOpenAIConfigFields(raw: unknown): raw is Record<string, unknown> & Omit<OpenAIConfig, 'reasoning'> {
  return isPlainObject(raw) && typeof raw.baseUrl === 'string' &&
    typeof raw.apiKey === 'string' && typeof raw.model === 'string';
}

export function isOpenAIConfigPayload(raw: unknown): raw is OpenAIConfig {
  return hasOpenAIConfigFields(raw) && (!('reasoning' in raw) || parseReasoningMode(raw.reasoning) !== null);
}

export function parseStoredOpenAIConfig(raw: unknown): OpenAIConfig {
  if (!isPlainObject(raw)) return { ...EMPTY_OPENAI_CONFIG };
  const baseUrl = typeof raw.baseUrl === 'string' ? validateAndNormalizeBaseUrl(raw.baseUrl) : null;
  const apiKey = typeof raw.apiKey === 'string' ? validateAndNormalizeApiKey(raw.apiKey) : null;
  const reasoning = parseReasoningMode(raw.reasoning);
  return {
    baseUrl: baseUrl?.ok ? baseUrl.normalized : '',
    apiKey: apiKey?.ok ? apiKey.normalized : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
    ...(reasoning === null ? {} : { reasoning }),
  };
}

export function getDefaultOpenAIStorageArea(): StorageAreaLike | null {
  return typeof chrome === 'undefined' ? null : (chrome.storage?.local ?? null);
}

export async function readOpenAIConfig(area?: StorageAreaLike | null, timeoutMs?: number): Promise<OpenAIConfig> {
  const resolved = area === undefined ? getDefaultOpenAIStorageArea() : area;
  if (resolved === null) return { ...EMPTY_OPENAI_CONFIG };
  const stored = await readStorage(resolved, STORAGE_KEYS.OPENAI_CONFIG, timeoutMs);
  return parseStoredOpenAIConfig(stored[STORAGE_KEYS.OPENAI_CONFIG]);
}

export async function writeOpenAIConfig(
  config: OpenAIConfig,
  area?: StorageAreaLike | null,
  timeoutMs?: number,
): Promise<OpenAIConfig> {
  const validated = validateOpenAIConfigForSave(config);
  if (!validated.ok) throw new RangeError(validated.error.message);
  const resolved = area === undefined ? getDefaultOpenAIStorageArea() : area;
  if (resolved === null) throw new Error('Storage area unavailable');
  await writeStorage(resolved, { [STORAGE_KEYS.OPENAI_CONFIG]: validated.config }, timeoutMs);
  return validated.config;
}

function hasModelsStoreFields(raw: unknown): raw is Record<string, unknown> & { profiles: unknown[] } {
  return isPlainObject(raw) && raw.version === 2 && Array.isArray(raw.profiles);
}

function hasModelProfileFields(raw: unknown): raw is Record<string, unknown> & OpenAIModelProfile {
  return isOpenAIConfigPayload(raw) && 'id' in raw && typeof raw.id === 'string' &&
    'name' in raw && typeof raw.name === 'string' && parseReasoningMode(raw.reasoning) !== null;
}

function normalizeModelProfile(
  raw: unknown,
): { ok: true; profile: OpenAIModelProfile } | InvalidOpenAIConfig {
  if (!hasModelProfileFields(raw) || hasAsciiControlChars(raw.id) || hasAsciiControlChars(raw.name)) {
    return invalidConfig();
  }
  const id = raw.id.trim();
  if (id === '') return invalidConfig();

  const validated = validateOpenAIConfigForSave(raw);
  if (!validated.ok) return validated;
  const { baseUrl, apiKey, model } = validated.config;
  return {
    ok: true,
    profile: { id, name: raw.name.trim() || model || '默认模型', baseUrl, apiKey, model, reasoning: raw.reasoning },
  };
}

function normalizeModelsStore(profiles: OpenAIModelProfile[], activeId: unknown): OpenAIModelsStore {
  return {
    version: 2,
    activeId: profiles.find((profile) => profile.id === activeId)?.id ?? profiles[0]?.id ?? null,
    profiles,
  };
}

export function validateOpenAIModelsStoreForSave(input: unknown):
  | { ok: true; store: OpenAIModelsStore }
  | { ok: false; error: OpenAIError } {
  if (!hasModelsStoreFields(input) || input.profiles.length > MAX_OPENAI_MODEL_PROFILES) {
    return invalidConfig();
  }

  const ids = new Set<string>();
  const profiles: OpenAIModelProfile[] = [];
  for (const raw of input.profiles) {
    const result = normalizeModelProfile(raw);
    if (!result.ok) return result;
    if (ids.has(result.profile.id)) return invalidConfig();
    ids.add(result.profile.id);
    profiles.push(result.profile);
  }
  return { ok: true, store: normalizeModelsStore(profiles, input.activeId) };
}

export function isOpenAIModelsStorePayload(raw: unknown): raw is OpenAIModelsStore {
  if (!hasModelsStoreFields(raw) || (raw.activeId !== null && typeof raw.activeId !== 'string')) return false;
  for (const profile of raw.profiles) {
    if (!hasModelProfileFields(profile)) return false;
  }
  return true;
}

export function parseStoredOpenAIModelsStore(rawModels: unknown, rawLegacyConfig?: unknown): OpenAIModelsStore {
  if (hasModelsStoreFields(rawModels)) {
    const ids = new Set<string>();
    const profiles: OpenAIModelProfile[] = [];
    for (const raw of rawModels.profiles) {
      const result = normalizeModelProfile(raw);
      if (!result.ok || ids.has(result.profile.id)) continue;
      ids.add(result.profile.id);
      profiles.push(result.profile);
      if (profiles.length === MAX_OPENAI_MODEL_PROFILES) break;
    }
    return normalizeModelsStore(profiles, rawModels.activeId);
  }

  const { baseUrl, apiKey, model, reasoning } = parseStoredOpenAIConfig(rawLegacyConfig);
  if (baseUrl || apiKey || model) {
    const id = 'migrated-v1';
    return {
      version: 2,
      activeId: id,
      profiles: [{ id, name: model || '默认模型', baseUrl, apiKey, model, reasoning: reasoning ?? DEFAULT_OPENAI_REASONING_MODE }],
    };
  }
  return { ...EMPTY_OPENAI_MODELS_STORE, profiles: [] };
}

export function getActiveOpenAIConfig(store: OpenAIModelsStore): OpenAIConfig {
  const active = store.profiles.find((profile) => profile.id === store.activeId);
  if (active === undefined) return { ...EMPTY_OPENAI_CONFIG };
  const { baseUrl, apiKey, model, reasoning } = active;
  return { baseUrl, apiKey, model, reasoning };
}

export async function readOpenAIModelsStore(
  area?: StorageAreaLike | null,
  timeoutMs?: number,
): Promise<OpenAIModelsStore> {
  const resolved = area === undefined ? getDefaultOpenAIStorageArea() : area;
  if (resolved === null) return parseStoredOpenAIModelsStore(undefined);
  const stored = await readStorage(resolved, [STORAGE_KEYS.OPENAI_MODELS, STORAGE_KEYS.OPENAI_CONFIG], timeoutMs);
  return parseStoredOpenAIModelsStore(stored[STORAGE_KEYS.OPENAI_MODELS], stored[STORAGE_KEYS.OPENAI_CONFIG]);
}

export async function writeOpenAIModelsStore(
  store: OpenAIModelsStore,
  area?: StorageAreaLike | null,
  timeoutMs?: number,
): Promise<OpenAIModelsStore> {
  const validated = validateOpenAIModelsStoreForSave(store);
  if (!validated.ok) throw new RangeError(validated.error.message);
  const resolved = area === undefined ? getDefaultOpenAIStorageArea() : area;
  if (resolved === null) throw new Error('Storage area unavailable');
  await writeStorage(resolved, {
    [STORAGE_KEYS.OPENAI_MODELS]: validated.store,
    [STORAGE_KEYS.OPENAI_CONFIG]: getActiveOpenAIConfig(validated.store),
  }, timeoutMs);
  return validated.store;
}
