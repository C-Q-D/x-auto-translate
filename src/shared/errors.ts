export type ErrorCode =
  | 'X_NATIVE_UNAVAILABLE'
  | 'X_NATIVE_RATE_LIMITED'
  | 'CANCELLED'
  | 'INVALID_RESPONSE'
  | 'NETWORK_ERROR'
  | 'CHROME_OFFLINE_UNAVAILABLE'
  | 'CHROME_OFFLINE_NEEDS_DOWNLOAD'
  | 'CHROME_OFFLINE_DOWNLOADING'
  | 'CHROME_OFFLINE_ERROR';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  httpStatus?: number;
  sourceLanguage?: string;
  fallbackFromCode?: ErrorCode;
  offlineStage?: 'availability' | 'download' | 'translate';
}

export interface TranslationEntityUrl {
  indices: [number, number];
  url: string;
  expandedUrl?: string;
  displayUrl?: string;
}

export interface TranslationEntityMention {
  indices: [number, number];
  screenName: string;
  name?: string;
}

export interface TranslationEntityHashtag {
  indices: [number, number];
  text: string;
}

export interface TranslatedPost {
  tweetId: string;
  text: string;
  entities: {
    urls: TranslationEntityUrl[];
    userMentions: TranslationEntityMention[];
    hashtags: TranslationEntityHashtag[];
  };
}

export type FreeTierProvider = 'x-native' | 'chrome-offline';

export interface FreeTierTranslation {
  provider: FreeTierProvider;
  translated: TranslatedPost;
}

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: StructuredError };

export function okResult<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function errResult<T>(
  code: ErrorCode,
  message: string,
  httpStatus?: number,
  sourceLanguage?: string,
  offlineStage?: StructuredError['offlineStage'],
): Result<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(sourceLanguage !== undefined ? { sourceLanguage } : {}),
      ...(code === 'CHROME_OFFLINE_ERROR' && offlineStage !== undefined ? { offlineStage } : {}),
    },
  };
}
