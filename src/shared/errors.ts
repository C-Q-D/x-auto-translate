export type ErrorCode =
  | 'X_NATIVE_UNAVAILABLE'
  | 'X_NATIVE_RATE_LIMITED'
  | 'CANCELLED'
  | 'INVALID_RESPONSE'
  | 'NETWORK_ERROR';

export interface StructuredError {
  code: ErrorCode;
  message: string;
  httpStatus?: number;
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
): Result<T> {
  return {
    ok: false,
    error: httpStatus === undefined ? { code, message } : { code, message, httpStatus },
  };
}
