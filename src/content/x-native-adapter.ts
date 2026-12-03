import {
  errResult,
  okResult,
  type Result,
  type TranslatedPost,
  type TranslationEntityHashtag,
  type TranslationEntityMention,
  type TranslationEntityUrl,
} from '../shared/errors.ts';

const X_TRANSLATION_ENDPOINT = 'https://api.x.com/2/grok/translation.json';
export const DEFAULT_X_NATIVE_TIMEOUT_MS = 15_000;

// Public non-secret X web client identifier used across x.com frontend requests.
// Actual user authentication comes from browser session cookies (credentials: 'include') + runtime ct0 CSRF cookie.
const X_WEB_PUBLIC_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

export interface NativeAdapterDeps {
  fetchFn?: typeof fetch;
  getCookie?: () => string;
  timeoutMs?: number;
}

export function readCsrfToken(cookieString: string): string | null {
  const parts = cookieString.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith('ct0=')) {
      const value = trimmed.slice(4).trim();
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseValidIndices(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) {
    return null;
  }
  const [start, end] = value;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start
  ) {
    return null;
  }
  return [start, end];
}

function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }

  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    response.text().then(
      (text) => {
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function parseNativeTranslationResponse(
  tweetId: string,
  payload: unknown,
): Result<TranslatedPost> {
  if (!isRecord(payload) || !isRecord(payload.result)) {
    return errResult('INVALID_RESPONSE', 'X native translation response missing result object');
  }

  const text = payload.result.text;
  if (typeof text !== 'string' || text.trim().length === 0) {
    return errResult('INVALID_RESPONSE', 'X native translation response missing result.text');
  }

  const rawEntities = isRecord(payload.result.entities) ? payload.result.entities : null;

  const urls: TranslationEntityUrl[] = [];
  if (Array.isArray(rawEntities?.urls)) {
    for (const item of rawEntities.urls) {
      if (!isRecord(item)) {
        continue;
      }
      const indices = parseValidIndices(item.indices);
      if (!indices || typeof item.url !== 'string' || item.url.length === 0) {
        continue;
      }
      urls.push({
        indices,
        url: item.url,
        expandedUrl: typeof item.expanded_url === 'string' ? item.expanded_url : undefined,
        displayUrl: typeof item.display_url === 'string' ? item.display_url : undefined,
      });
    }
  }

  const userMentions: TranslationEntityMention[] = [];
  if (Array.isArray(rawEntities?.user_mentions)) {
    for (const item of rawEntities.user_mentions) {
      if (!isRecord(item)) {
        continue;
      }
      const indices = parseValidIndices(item.indices);
      if (!indices || typeof item.screen_name !== 'string' || item.screen_name.length === 0) {
        continue;
      }
      userMentions.push({
        indices,
        screenName: item.screen_name,
        name: typeof item.name === 'string' ? item.name : undefined,
      });
    }
  }

  const hashtags: TranslationEntityHashtag[] = [];
  if (Array.isArray(rawEntities?.hashtags)) {
    for (const item of rawEntities.hashtags) {
      if (!isRecord(item)) {
        continue;
      }
      const indices = parseValidIndices(item.indices);
      if (!indices || typeof item.text !== 'string' || item.text.length === 0) {
        continue;
      }
      hashtags.push({
        indices,
        text: item.text,
      });
    }
  }

  return okResult({
    tweetId,
    text,
    entities: {
      urls,
      userMentions,
      hashtags,
    },
  });
}

export async function translateWithXNative(
  tweetId: string,
  signal?: AbortSignal,
  deps: NativeAdapterDeps = {},
): Promise<Result<TranslatedPost>> {
  const fetchFn = deps.fetchFn ?? fetch;
  const cookieString = deps.getCookie ? deps.getCookie() : document.cookie;
  const csrfToken = readCsrfToken(cookieString);

  if (!csrfToken) {
    return errResult('X_NATIVE_UNAVAILABLE', 'Missing X session CSRF token');
  }

  if (signal?.aborted) {
    return errResult('CANCELLED', 'Translation cancelled');
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_X_NATIVE_TIMEOUT_MS;
  const requestController = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    requestController.abort(signal?.reason);
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timerId =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          requestController.abort(new Error(`X native translation timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;

  try {
    const response = await fetchFn(X_TRANSLATION_ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      signal: requestController.signal,
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        authorization: X_WEB_PUBLIC_BEARER,
        'x-csrf-token': csrfToken,
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': 'zh-cn',
      },
      body: JSON.stringify({
        content_type: 'POST',
        id: tweetId,
        dst_lang: 'zh',
      }),
    });

    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      return errResult('X_NATIVE_RATE_LIMITED', 'X native translation rate limited', 429);
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return errResult(
        'X_NATIVE_UNAVAILABLE',
        `X native translation failed with HTTP ${response.status}`,
        response.status,
      );
    }

    const rawText = await readResponseTextWithAbort(response, requestController.signal);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return errResult('INVALID_RESPONSE', 'X native translation returned non-JSON body');
    }

    return parseNativeTranslationResponse(tweetId, parsed);
  } catch (err) {
    if (signal?.aborted) {
      return errResult('CANCELLED', 'Translation cancelled');
    }
    if (timedOut) {
      return errResult('NETWORK_ERROR', `X native translation timed out after ${timeoutMs}ms`);
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return errResult('CANCELLED', 'Translation cancelled');
    }
    const message = err instanceof Error ? err.message : String(err);
    return errResult('NETWORK_ERROR', message);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
