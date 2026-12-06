export const STORAGE_KEYS = {
  ENABLED: 'xat_enabled',
} as const;

export const DEFAULT_ENABLED = true;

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

export async function readEnabled(area: StorageAreaLike = getDefaultStorageArea()): Promise<boolean> {
  const stored = await area.get(STORAGE_KEYS.ENABLED);
  const value = stored[STORAGE_KEYS.ENABLED];
  return typeof value === 'boolean' ? value : DEFAULT_ENABLED;
}

export async function writeEnabled(
  enabled: boolean,
  area: StorageAreaLike = getDefaultStorageArea(),
): Promise<void> {
  await area.set({ [STORAGE_KEYS.ENABLED]: enabled });
}
