export const STORAGE_KEYS = {
  ENABLED: 'xat_enabled',
} as const;

export const DEFAULT_ENABLED = true;

export interface StorageAreaLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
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
