export const STORAGE_KEYS = {
  ENABLED: 'xat_enabled',
  BATCH_SIZE: 'xat_batch_size',
  OPENAI_CONFIG: 'xat_openai_config',
  OPENAI_MODELS: 'xat_openai_models',
  THEME: 'xat_theme',
} as const;

export const DEFAULT_ENABLED = true;
export const DEFAULT_BATCH_SIZE = 20;
export const PANEL_THEMES = ['system', 'light', 'dark'] as const;
export type PanelTheme = (typeof PANEL_THEMES)[number];
export const DEFAULT_PANEL_THEME: PanelTheme = 'system';
const DEFAULT_STORAGE_TIMEOUT_MS = 3_000;
export const DEFAULT_STORAGE_READ_TIMEOUT_MS = DEFAULT_STORAGE_TIMEOUT_MS;

export interface StorageAreaLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface CacheStorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  getKeys?: () => Promise<string[]>;
}

export function getDefaultCacheStorageArea(): CacheStorageAreaLike | null {
  const local = typeof chrome === 'undefined' ? undefined : chrome.storage?.local;
  if (!local) return null;

  const area: CacheStorageAreaLike = {
    get: (keys) => local.get(keys),
    set: (items) => local.set(items),
    remove: (keys) => local.remove(keys),
  };
  if (typeof local.getKeys === 'function') area.getKeys = () => local.getKeys();
  return area;
}

function getDefaultStorageArea(): StorageAreaLike {
  return chrome.storage.local;
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  kind: 'read' | 'write',
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Settings storage ${kind} timed out`);
        error.name = 'TimeoutError';
        reject(error);
      }, timeoutMs);
    });
    return await Promise.race([operation(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function readStorage(
  area: StorageAreaLike,
  keys: string | string[],
  timeoutMs = DEFAULT_STORAGE_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return withTimeout(() => area.get(keys), 'read', timeoutMs);
}

export function writeStorage(
  area: StorageAreaLike,
  items: Record<string, unknown>,
  timeoutMs = DEFAULT_STORAGE_TIMEOUT_MS,
): Promise<void> {
  return withTimeout(() => area.set(items), 'write', timeoutMs);
}

export async function readEnabled(
  area: StorageAreaLike = getDefaultStorageArea(),
  timeoutMs = DEFAULT_STORAGE_READ_TIMEOUT_MS,
): Promise<boolean> {
  const stored = await readStorage(area, STORAGE_KEYS.ENABLED, timeoutMs);
  const value = stored[STORAGE_KEYS.ENABLED];
  return typeof value === 'boolean' ? value : DEFAULT_ENABLED;
}

export async function writeEnabled(
  enabled: boolean,
  area: StorageAreaLike = getDefaultStorageArea(),
  timeoutMs = DEFAULT_STORAGE_TIMEOUT_MS,
): Promise<void> {
  await writeStorage(area, { [STORAGE_KEYS.ENABLED]: enabled }, timeoutMs);
}

export function parseBatchSize(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/u.test(raw)) return null;

  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 && String(parsed) === raw ? parsed : null;
}

export async function readBatchSize(
  area: StorageAreaLike = getDefaultStorageArea(),
  timeoutMs = DEFAULT_STORAGE_READ_TIMEOUT_MS,
): Promise<number> {
  const stored = await readStorage(area, STORAGE_KEYS.BATCH_SIZE, timeoutMs);
  const value = stored[STORAGE_KEYS.BATCH_SIZE];
  return typeof value === 'number' && parseBatchSize(value) !== null ? value : DEFAULT_BATCH_SIZE;
}

export async function writeBatchSize(
  batchSize: number,
  area: StorageAreaLike = getDefaultStorageArea(),
  timeoutMs = DEFAULT_STORAGE_TIMEOUT_MS,
): Promise<void> {
  const parsed = typeof batchSize === 'number' ? parseBatchSize(batchSize) : null;
  if (parsed === null) throw new RangeError('Batch size must be a positive safe integer');
  await writeStorage(area, { [STORAGE_KEYS.BATCH_SIZE]: parsed }, timeoutMs);
}

export function parsePanelTheme(raw: unknown): PanelTheme | null {
  return PANEL_THEMES.find((theme) => theme === raw) ?? null;
}

export async function readPanelTheme(area?: StorageAreaLike, timeoutMs?: number): Promise<PanelTheme> {
  const resolved = area ?? (typeof chrome === 'undefined' ? undefined : chrome.storage?.local);
  if (!resolved) return DEFAULT_PANEL_THEME;
  const stored = await readStorage(resolved, STORAGE_KEYS.THEME, timeoutMs);
  return parsePanelTheme(stored[STORAGE_KEYS.THEME]) ?? DEFAULT_PANEL_THEME;
}

export async function writePanelTheme(theme: PanelTheme, area?: StorageAreaLike, timeoutMs?: number): Promise<void> {
  const parsed = parsePanelTheme(theme);
  if (parsed === null) throw new RangeError('Invalid panel theme');
  const resolved = area ?? (typeof chrome === 'undefined' ? undefined : chrome.storage?.local);
  if (!resolved) throw new Error('Storage area unavailable');
  await writeStorage(resolved, { [STORAGE_KEYS.THEME]: parsed }, timeoutMs);
}
