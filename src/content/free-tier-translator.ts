import { errResult, okResult } from '../shared/errors.ts';
import type { FreeTierTranslation, Result, TranslatedPost } from '../shared/errors.ts';
import type { OfflinePackController } from '../shared/offline-languages.ts';
import { createChromeOfflineAdapter } from './chrome-offline-adapter.ts';
import type { ChromeOfflineAdapter, OfflineTranslateRequest } from './chrome-offline-adapter.ts';
import { translateWithXNative } from './x-native-adapter.ts';

export type FreeTierTranslateRequest = OfflineTranslateRequest;

export interface FreeTierTranslator {
  translate(request: FreeTierTranslateRequest, signal: AbortSignal): Promise<Result<FreeTierTranslation>>;
  translateOfflineOnly?(request: FreeTierTranslateRequest, signal: AbortSignal): Promise<Result<FreeTierTranslation>>;
  prewarmOffline(sourceLanguage: string): void;
  resolveOfflineSourceLanguageSync(textEl: HTMLElement, lang: string | null): string | null;
  offlinePacks: OfflinePackController;
  stop(): void;
}

interface FreeTierTranslatorDeps {
  translateNative?: (tweetId: string, signal: AbortSignal) => Promise<Result<TranslatedPost>>;
  offlineAdapter?: ChromeOfflineAdapter;
}

export function createFreeTierTranslator(deps: FreeTierTranslatorDeps = {}): FreeTierTranslator {
  const translateNative = deps.translateNative ?? translateWithXNative;
  const offlineAdapter = deps.offlineAdapter ?? createChromeOfflineAdapter();
  return {
    async translate(request, signal) {
      if (signal.aborted) return errResult('CANCELLED', 'Translation cancelled');
      const native = await translateNative(request.tweetId, signal);
      if (signal.aborted) return errResult('CANCELLED', 'Translation cancelled');
      if (native.ok) return okResult({ provider: 'x-native', translated: native.data });
      if (native.error.code === 'CANCELLED') return native;
      if (request.isSourceCurrent?.() === false) return errResult('CANCELLED', 'Translation source changed');

      const offline = await offlineAdapter.translate(request, signal);
      if (signal.aborted) return errResult('CANCELLED', 'Translation cancelled');
      if (offline.ok) return okResult({ provider: 'chrome-offline', translated: offline.data });
      if (offline.error.code === 'CANCELLED') return offline;
      const httpStatus = offline.error.httpStatus ?? native.error.httpStatus;
      return {
        ok: false,
        error: {
          ...offline.error,
          fallbackFromCode: native.error.code,
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
      };
    },
    async translateOfflineOnly(request, signal) {
      if (signal.aborted) return errResult('CANCELLED', 'Translation cancelled');
      if (request.isSourceCurrent?.() === false) return errResult('CANCELLED', 'Translation source changed');
      const offline = await offlineAdapter.translate(request, signal);
      if (signal.aborted) return errResult('CANCELLED', 'Translation cancelled');
      if (request.isSourceCurrent?.() === false) return errResult('CANCELLED', 'Translation source changed');
      return offline.ok ? okResult({ provider: 'chrome-offline', translated: offline.data }) : offline;
    },
    prewarmOffline: (lang) => offlineAdapter.prewarm(lang),
    resolveOfflineSourceLanguageSync: (textEl, lang) => offlineAdapter.resolveSourceLanguageSync(textEl, lang),
    offlinePacks: offlineAdapter,
    stop: () => offlineAdapter.stop(),
  };
}
