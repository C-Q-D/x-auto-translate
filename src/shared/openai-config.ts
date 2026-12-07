import { formatOpenAIErrorMessage } from './errors.ts';
import type { BaseUrlErrorDetail, OpenAIError } from './errors.ts';
import { readStorage, STORAGE_KEYS, writeStorage } from './storage.ts';
import type { StorageAreaLike } from './storage.ts';

export interface OpenAIConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type OpenAIConfigField = keyof OpenAIConfig;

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
  if (!isOpenAIConfigPayload(input)) {
    const code = 'OPENAI_BAD_REQUEST';
    return { ok: false, error: { code, message: formatOpenAIErrorMessage(code) } };
  }

  const baseUrl = isBlankConfigField(input.baseUrl)
    ? { ok: true as const, normalized: '' }
    : validateAndNormalizeBaseUrl(input.baseUrl);
  if (!baseUrl.ok) {
    return { ok: false, error: { code: baseUrl.code, message: baseUrl.message } };
  }
  const apiKey = validateAndNormalizeApiKey(input.apiKey);
  if (!apiKey.ok) return { ok: false, error: { code: apiKey.code, message: apiKey.message } };

  return { ok: true, config: { baseUrl: baseUrl.normalized, apiKey: apiKey.normalized, model: input.model.trim() } };
}

function missingConfigFields(missingFields: ReadonlyArray<OpenAIConfigField>): OpenAIConfigTestResult {
  const code = 'OPENAI_NOT_CONFIGURED';
  return { ok: false, error: { code, missingFields, message: formatOpenAIErrorMessage(code, { missingFields }) } };
}

export function validateOpenAIConfigForTest(input: unknown): OpenAIConfigTestResult {
  if (!isOpenAIConfigPayload(input)) return missingConfigFields(['baseUrl', 'apiKey', 'model']);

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
    config: { baseUrl: baseUrl.normalized, apiKey: apiKey.normalized, model: input.model.trim() },
    originPattern: toHostPermissionOrigin(baseUrl.normalized)!,
    endpointUrl: toChatCompletionsUrl(baseUrl.normalized)!,
  };
}

export function isOpenAIConfigComplete(config: OpenAIConfig | null | undefined): boolean {
  return validateOpenAIConfigForTest(config).ok;
}

export function isOpenAIConfigPayload(raw: unknown): raw is OpenAIConfig {
  return isPlainObject(raw) && typeof raw.baseUrl === 'string' &&
    typeof raw.apiKey === 'string' && typeof raw.model === 'string';
}

export function parseStoredOpenAIConfig(raw: unknown): OpenAIConfig {
  if (!isPlainObject(raw)) return { ...EMPTY_OPENAI_CONFIG };
  const baseUrl = typeof raw.baseUrl === 'string' ? validateAndNormalizeBaseUrl(raw.baseUrl) : null;
  const apiKey = typeof raw.apiKey === 'string' ? validateAndNormalizeApiKey(raw.apiKey) : null;
  return {
    baseUrl: baseUrl?.ok ? baseUrl.normalized : '',
    apiKey: apiKey?.ok ? apiKey.normalized : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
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
