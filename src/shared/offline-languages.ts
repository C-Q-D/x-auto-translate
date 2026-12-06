export const OFFLINE_TARGET_LANGUAGE = 'zh-Hans' as const;

export const PRESET_OFFLINE_LANGUAGES = [
  { code: 'en', label: '英语' },
  { code: 'ja', label: '日语' },
  { code: 'ko', label: '韩语' },
  { code: 'fr', label: '法语' },
  { code: 'de', label: '德语' },
  { code: 'es', label: '西班牙语' },
  { code: 'ru', label: '俄语' },
] as const;

export type PresetOfflineLanguageCode = (typeof PRESET_OFFLINE_LANGUAGES)[number]['code'];

export type ChromeTranslatorAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';
export type ChromeDownloadProgressEvent = { readonly loaded: number; readonly total?: number };

export type ChromeTranslatorMonitor = {
  addEventListener(type: 'downloadprogress', listener: (event: ChromeDownloadProgressEvent) => void): void;
  removeEventListener?(type: 'downloadprogress', listener: (event: ChromeDownloadProgressEvent) => void): void;
};

export type ChromeTranslatorCreateOptions = {
  sourceLanguage: string;
  targetLanguage: string;
  signal?: AbortSignal;
  monitor?: (monitor: ChromeTranslatorMonitor) => void;
};

export type ChromeTranslator = {
  translate(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  destroy?(): void;
};

export type ChromeTranslatorConstructor = {
  availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<ChromeTranslatorAvailability>;
  create(options: ChromeTranslatorCreateOptions): Promise<ChromeTranslator>;
};

export type ChromeLanguageDetectorResult = { detectedLanguage?: string; confidence?: number };
export type ChromeLanguageDetector = {
  detect(input: string, options?: { signal?: AbortSignal }): Promise<ChromeLanguageDetectorResult[]>;
  destroy?(): void;
};

export type ChromeLanguageDetectorConstructor = {
  availability?(): Promise<ChromeTranslatorAvailability>;
  create(options?: { signal?: AbortSignal }): Promise<ChromeLanguageDetector>;
};

export type OfflinePackState = 'unsupported' | 'checking' | ChromeTranslatorAvailability | 'error';
export type OfflinePackSnapshot = { sourceLanguage: string; state: OfflinePackState; progress: number | null };

export interface OfflinePackController {
  getAvailability(sourceLanguage: string): Promise<OfflinePackSnapshot>;
  startDownload(sourceLanguage: string): OfflinePackSnapshot;
  getSnapshot(sourceLanguage: string): OfflinePackSnapshot | null;
  subscribe(listener: (snapshot: OfflinePackSnapshot) => void): () => void;
}

export function computeDownloadPercent({ loaded, total }: ChromeDownloadProgressEvent): number | null {
  if (!Number.isFinite(loaded) || loaded < 0) return null;
  if (total !== undefined && (!Number.isFinite(total) || total < 0)) return null;
  if (!total && loaded > 1) return null;
  const ratio = total ? loaded / total : loaded;
  return Math.round(Math.min(1, Math.max(0, ratio)) * 100);
}

function isApiObject(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function isTranslatorCtor(value: unknown): value is ChromeTranslatorConstructor {
  return isApiObject(value) && typeof value.create === 'function' && typeof value.availability === 'function';
}

function isLanguageDetectorCtor(value: unknown): value is ChromeLanguageDetectorConstructor {
  return isApiObject(value) && typeof value.create === 'function' &&
    (value.availability === undefined || typeof value.availability === 'function');
}

export function getDefaultTranslatorCtor(): ChromeTranslatorConstructor | null {
  const globals: object = globalThis;
  const value = 'Translator' in globals ? globals.Translator : undefined;
  return isTranslatorCtor(value) ? value : null;
}

export function getDefaultLanguageDetectorCtor(): ChromeLanguageDetectorConstructor | null {
  const globals: object = globalThis;
  const value = 'LanguageDetector' in globals ? globals.LanguageDetector : undefined;
  return isLanguageDetectorCtor(value) ? value : null;
}
