export const STORAGE_KEYS = {
  ENABLED: 'xat_enabled',
  BATCH_SIZE: 'xat_batch_size',
} as const;

export const DEFAULT_ENABLED = true;
export const DEFAULT_BATCH_SIZE = 20;
export const DEFAULT_STORAGE_READ_TIMEOUT_MS = 3_000;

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

export async function readStorage(
  area: StorageAreaLike,
  keys: string | string[],
  timeoutMs = DEFAULT_STORAGE_READ_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('Settings storage read timed out');
        error.name = 'TimeoutError';
        reject(error);
      }, timeoutMs);
    });
    return await Promise.race([area.get(keys), timeout]);
  } finally {
    clearTimeout(timer);
  }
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
): Promise<void> {
  await area.set({ [STORAGE_KEYS.ENABLED]: enabled });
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
): Promise<void> {
  const parsed = typeof batchSize === 'number' ? parseBatchSize(batchSize) : null;
  if (parsed === null) throw new RangeError('Batch size must be a positive safe integer');
  await area.set({ [STORAGE_KEYS.BATCH_SIZE]: parsed });
}
