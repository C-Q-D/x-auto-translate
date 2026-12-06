import { errResult, okResult } from '../shared/errors.ts';
import type { ErrorCode, Result, StructuredError, TranslatedPost } from '../shared/errors.ts';
import {
  computeDownloadPercent,
  getDefaultLanguageDetectorCtor,
  getDefaultTranslatorCtor,
  OFFLINE_TARGET_LANGUAGE,
} from '../shared/offline-languages.ts';
import type {
  ChromeLanguageDetector,
  ChromeLanguageDetectorConstructor,
  ChromeTranslator,
  ChromeTranslatorAvailability,
  ChromeTranslatorConstructor,
  OfflinePackController,
  OfflinePackSnapshot,
  OfflinePackState,
} from '../shared/offline-languages.ts';
import { cleanLanguageText, countLanguageScripts, PLAIN_SOURCE_TOKEN } from './extractor.ts';
import { extractSourceDomSegments, safeEncodeURIComponent } from './format-guard.ts';
import type { OriginalAnchor, SourceDomSegment } from './format-guard.ts';

export const DEFAULT_OFFLINE_TRANSLATE_TIMEOUT_MS = 15_000;
export const DEFAULT_OFFLINE_DOWNLOAD_WAIT_MS = 45_000;

export interface ChromeOfflineAdapterDeps {
  getTranslatorCtor?: () => ChromeTranslatorConstructor | null;
  getLanguageDetectorCtor?: () => ChromeLanguageDetectorConstructor | null;
  hasUserActivation?: () => boolean;
  translateTimeoutMs?: number;
  downloadWaitMs?: number;
}

export interface OfflineTranslateRequest {
  tweetId: string;
  textEl: HTMLElement;
  lang: string | null;
  isSourceCurrent?: () => boolean;
}

export interface ChromeOfflineAdapter extends OfflinePackController {
  translate(request: OfflineTranslateRequest, signal: AbortSignal): Promise<Result<TranslatedPost>>;
  prewarm(sourceLanguage: string): void;
  resolveSourceLanguageSync(textEl: HTMLElement, lang: string | null): string | null;
  stop(): void;
}

const LEGACY_LANGUAGES = new Map([['in', 'id'], ['iw', 'he'], ['ji', 'yi'], ['jw', 'jv']]);
const PLACEHOLDER_LANGUAGES = new Set(['zh', 'und', 'zxx', 'qme', 'qht', 'qam', 'art', 'qst', 'qct', 'mul']);
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;
const SCRIPT_LANGUAGES = [
  ['th', /\p{Script=Thai}/gu],
  ['el', /\p{Script=Greek}/gu],
  ['he', /\p{Script=Hebrew}/gu],
  ['ka', /\p{Script=Georgian}/gu],
  ['hy', /\p{Script=Armenian}/gu],
  ['ar', /\p{Script=Arabic}/gu],
  ['hi', /\p{Script=Devanagari}/gu],
  ['ru', /\p{Script=Cyrillic}/gu],
  ['en', /\p{Script=Latin}/gu],
] as const;

function normalizeLanguage(lang: string | null | undefined): string | null {
  const [primary, ...parts] = (lang ?? '').trim().toLowerCase().replace(/_/g, '-').split('-');
  const tag = [LEGACY_LANGUAGES.get(primary) ?? primary, ...parts].join('-');
  if (PLACEHOLDER_LANGUAGES.has(primary) || /^q[a-t][a-z]$/.test(primary)) return null;
  return LANGUAGE_TAG.test(tag) ? tag : null;
}

function analyzeLanguage(segments: SourceDomSegment[], lang: string | null) {
  const text = segments.flatMap((segment) => segment.type === 'text' ? [segment.text] : []).join(' ');
  const letters = cleanLanguageText(text);
  const { totalChars, hanCount, kanaCount, hangulCount } = countLanguageScripts(letters);
  const nonHanLetters = totalChars - hanCount;

  let preferred = normalizeLanguage(lang);
  function isStrongScript(count: number, competingCount: number): boolean {
    return (count >= 2 || (count === 1 && nonHanLetters === 1)) && count > competingCount && (
      count >= nonHanLetters - count ||
      (preferred === null && count >= 3 && count / nonHanLetters >= 0.4) ||
      ((count + hanCount) / totalChars >= 0.5 && count / nonHanLetters >= 0.3)
    );
  }
  if (isStrongScript(kanaCount, hangulCount)) {
    preferred = 'ja';
  } else if (isStrongScript(hangulCount, kanaCount)) {
    preferred = 'ko';
  }

  let heuristic: string | null = kanaCount > 0 && kanaCount >= hangulCount ? 'ja' : hangulCount > 0 ? 'ko' : null;
  let maxLetters = Math.max(kanaCount, hangulCount);
  for (const [language, script] of SCRIPT_LANGUAGES) {
    const count = letters.match(script)?.length ?? 0;
    if (count > maxLetters) {
      heuristic = language;
      maxLetters = count;
    }
  }
  return { text, preferred, heuristic, nonHanLetters };
}

type PlainTextPiece = { type: 'text'; text: string; protected: boolean };
type TranslationPiece = Exclude<SourceDomSegment, { type: 'text' }> | PlainTextPiece;

function splitPlainText(text: string): PlainTextPiece[] {
  const pieces: PlainTextPiece[] = [];
  let cursor = 0;
  for (const match of text.matchAll(PLAIN_SOURCE_TOKEN)) {
    if (cursor < match.index) pieces.push({ type: 'text', text: text.slice(cursor, match.index), protected: false });
    pieces.push({ type: 'text', text: match[0], protected: true });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) pieces.push({ type: 'text', text: text.slice(cursor), protected: false });
  return pieces;
}

function canTranslate(text: string, sourceLanguage: string): boolean {
  const primary = sourceLanguage.split('-', 1)[0];
  if (primary === 'ja' || primary === 'ko') return /\p{Letter}|\p{Script=Han}/u.test(text);
  return /(?=\p{Letter})\P{Script=Han}/u.test(text);
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name : undefined;
}

function failureState(error: unknown): 'downloadable' | 'unavailable' | 'error' {
  const name = errorName(error);
  if (name === 'NotAllowedError') return 'downloadable';
  if (name === 'NotSupportedError') return 'unavailable';
  return 'error';
}

const ERROR_DETAILS = {
  CANCELLED: 'Translation cancelled',
  CHROME_OFFLINE_UNAVAILABLE: 'Chrome offline translation unavailable',
  CHROME_OFFLINE_NEEDS_DOWNLOAD: 'Chrome offline language pack requires a download',
  CHROME_OFFLINE_DOWNLOADING: 'Chrome offline language pack is downloading',
  CHROME_OFFLINE_ERROR: 'Chrome offline translation failed',
} satisfies Partial<Record<ErrorCode, string>>;

type OfflineErrorCode = keyof typeof ERROR_DETAILS;
type OfflineStage = NonNullable<StructuredError['offlineStage']>;

function fail(code: OfflineErrorCode, sourceLanguage?: string, offlineStage?: OfflineStage): Result<TranslatedPost> {
  return errResult(code, ERROR_DETAILS[code], undefined, sourceLanguage, offlineStage);
}

class WaitInterrupted extends Error {
  readonly code: OfflineErrorCode;
  readonly offlineStage?: OfflineStage;

  constructor(code: OfflineErrorCode, offlineStage?: OfflineStage) {
    super(ERROR_DETAILS[code]);
    this.code = code;
    this.offlineStage = offlineStage;
  }
}

function acquisitionError(error: unknown, stage: 'availability' | 'download'): WaitInterrupted {
  if (error instanceof WaitInterrupted && error.code !== 'CHROME_OFFLINE_ERROR') return error;
  const state = failureState(error);
  if (state === 'downloadable') return new WaitInterrupted('CHROME_OFFLINE_NEEDS_DOWNLOAD');
  if (state === 'unavailable') return new WaitInterrupted('CHROME_OFFLINE_UNAVAILABLE');
  return new WaitInterrupted('CHROME_OFFLINE_ERROR', stage);
}

async function waitFor<T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
  timeout?: { ms: number; code: OfflineErrorCode },
  onInterrupt?: () => void,
): Promise<T> {
  if (signal?.aborted) throw new WaitInterrupted('CANCELLED');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    const interrupt = (code: OfflineErrorCode) => {
      reject(new WaitInterrupted(code));
      onInterrupt?.();
    };
    onAbort = () => interrupt('CANCELLED');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeout && timeout.ms > 0) {
      timer = setTimeout(() => interrupt(timeout.code), timeout.ms);
    }
  });
  try {
    // The race attaches rejection handlers even when Chrome settles after we stop waiting.
    return await Promise.race([Promise.resolve().then(() => {
      if (signal?.aborted) throw new WaitInterrupted('CANCELLED');
      return operation();
    }), interrupted]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safeDestroy(instance: { destroy?(): void } | null): boolean {
  try {
    instance?.destroy?.();
    return true;
  } catch {
    return false;
  }
}

function anchorToken(anchor: OriginalAnchor): string | null {
  const prefix = anchor.kind === 'mention' ? /^[@＠]/ : /^[#＃]/;
  if (anchor.kind === 'url' || !prefix.test(anchor.label)) return null;
  const stripped = anchor.label.slice(1);
  if (!stripped || stripped.toLowerCase() !== anchor.normalizedKey.slice(anchor.kind.length + 1)) return null;
  return safeEncodeURIComponent(stripped) === null ? null : stripped;
}

export function createChromeOfflineAdapter(deps: ChromeOfflineAdapterDeps = {}): ChromeOfflineAdapter {
  const getTranslatorCtor = deps.getTranslatorCtor ?? getDefaultTranslatorCtor;
  const getLanguageDetectorCtor = deps.getLanguageDetectorCtor ?? getDefaultLanguageDetectorCtor;
  const hasUserActivation = deps.hasUserActivation ?? (() => globalThis.navigator?.userActivation?.isActive === true);
  const translateTimeoutMs = deps.translateTimeoutMs ?? DEFAULT_OFFLINE_TRANSLATE_TIMEOUT_MS;
  const operationTimeout = { ms: translateTimeoutMs, code: 'CHROME_OFFLINE_ERROR' } as const;
  const downloadWaitMs = deps.downloadWaitMs ?? DEFAULT_OFFLINE_DOWNLOAD_WAIT_MS;
  let stopGeneration = 0;
  const instances = new Map<string, ChromeTranslator>();
  const creatingPromises = new Map<string, Promise<ChromeTranslator>>();
  const prewarmedLangs = new Set<string>();
  const prewarmFailures = new Map<string, 'error' | 'unavailable'>();
  const translateAvailabilityProbes = new Map<string, Promise<ChromeTranslatorAvailability>>();
  const availabilityRequests = new Map<string, symbol>();
  const snapshots = new Map<string, OfflinePackSnapshot>();
  const listeners = new Set<(snapshot: OfflinePackSnapshot) => void>();
  let detectorInstance: ChromeLanguageDetector | null = null;
  let detectorPromise: Promise<ChromeLanguageDetector | null> | null = null;
  let detectorAvailabilityProbe: Promise<ChromeTranslatorAvailability> | null = null;

  function publish(sourceLanguage: string, state: OfflinePackState, progress: number | null = null): OfflinePackSnapshot {
    const snapshot = { sourceLanguage, state, progress };
    snapshots.set(sourceLanguage, snapshot);
    for (const listener of listeners) listener(snapshot);
    return snapshot;
  }

  function activeSnapshot(lang: string): OfflinePackSnapshot | null {
    if (instances.has(lang)) return { sourceLanguage: lang, state: 'available', progress: 100 };
    if (creatingPromises.has(lang)) return snapshots.get(lang) ?? { sourceLanguage: lang, state: 'downloading', progress: null };
    return null;
  }

  function refreshAfterStaleCreate(lang: string): void {
    if (!creatingPromises.has(lang) && !instances.has(lang)) void getAvailability(lang);
  }

  function startCreate(lang: string, ctor: ChromeTranslatorConstructor): Promise<ChromeTranslator> {
    const gen = stopGeneration;
    prewarmFailures.delete(lang);
    let promise: Promise<ChromeTranslator> | undefined;
    let creation: Promise<ChromeTranslator>;
    try {
      creation = ctor.create({
        sourceLanguage: lang,
        targetLanguage: OFFLINE_TARGET_LANGUAGE,
        monitor(monitor) {
          monitor.addEventListener('downloadprogress', (event) => {
            if (!promise || gen !== stopGeneration || creatingPromises.get(lang) !== promise) return;
            const progress = computeDownloadPercent(event);
            if (progress !== null) publish(lang, 'downloading', progress);
          });
        },
      });
    } catch (error) {
      creation = Promise.reject(error);
    }
    promise = Promise.resolve(creation).then((instance) => {
      if (gen !== stopGeneration || creatingPromises.get(lang) !== promise) {
        safeDestroy(instance);
        if (gen !== stopGeneration) refreshAfterStaleCreate(lang);
        return instance;
      }
      creatingPromises.delete(lang);
      prewarmedLangs.delete(lang);
      const previous = instances.get(lang);
      if (previous && previous !== instance) safeDestroy(previous);
      instances.set(lang, instance);
      publish(lang, 'available', 100);
      return instance;
    }, (error: unknown) => {
      if (gen !== stopGeneration) {
        refreshAfterStaleCreate(lang);
      } else if (creatingPromises.get(lang) === promise) {
        creatingPromises.delete(lang);
        const wasPrewarmed = prewarmedLangs.delete(lang);
        const state = failureState(error);
        if (wasPrewarmed && state !== 'downloadable' && errorName(error) !== 'AbortError') prewarmFailures.set(lang, state);
        publish(lang, state);
      }
      throw error;
    });
    creatingPromises.set(lang, promise);
    // The download can outlive every caller. Its rejection still publishes a failure snapshot.
    void promise.catch(() => {});
    publish(lang, 'downloading');
    return promise;
  }

  function startDownload(sourceLanguage: string): OfflinePackSnapshot {
    const lang = normalizeLanguage(sourceLanguage);
    if (!lang) return { sourceLanguage, state: 'unavailable', progress: null };
    const active = activeSnapshot(lang);
    if (active) return active;
    const ctor = getTranslatorCtor();
    if (!ctor) return publish(lang, 'unsupported');
    startCreate(lang, ctor);
    return snapshots.get(lang) ?? { sourceLanguage: lang, state: 'downloading', progress: null };
  }

  function prewarm(sourceLanguage: string): void {
    const lang = normalizeLanguage(sourceLanguage);
    if (!lang) return;
    prewarmedLangs.add(lang);
    startDownload(lang);
    if (!creatingPromises.has(lang)) prewarmedLangs.delete(lang);
  }

  async function getAvailability(sourceLanguage: string): Promise<OfflinePackSnapshot> {
    const lang = normalizeLanguage(sourceLanguage);
    if (!lang) return { sourceLanguage, state: 'unavailable', progress: null };
    const active = activeSnapshot(lang);
    if (active) return active;
    const ctor = getTranslatorCtor();
    if (!ctor) return publish(lang, 'unsupported');
    const gen = stopGeneration;
    const previous = snapshots.get(lang);
    const request = Symbol();
    availabilityRequests.set(lang, request);
    let state: OfflinePackState;
    try {
      state = await waitFor(
        () => ctor.availability({ sourceLanguage: lang, targetLanguage: OFFLINE_TARGET_LANGUAGE }),
        undefined, operationTimeout,
      );
    } catch (error) {
      state = failureState(error);
    }
    const latest = activeSnapshot(lang) ?? snapshots.get(lang);
    const isLatest = availabilityRequests.get(lang) === request;
    if (isLatest) availabilityRequests.delete(lang);
    if (gen !== stopGeneration || !isLatest || latest !== previous) {
      return latest ?? { sourceLanguage: lang, state: 'checking', progress: null };
    }
    if (previous?.state === 'error' && state === 'downloadable') {
      return previous;
    }
    return publish(lang, state, state === 'available' ? 100 : null);
  }

  function probeTranslatorAvailability(lang: string, ctor: ChromeTranslatorConstructor): Promise<ChromeTranslatorAvailability> {
    const pending = translateAvailabilityProbes.get(lang);
    if (pending) return pending;
    const probe = Promise.resolve().then(() =>
      ctor.availability({ sourceLanguage: lang, targetLanguage: OFFLINE_TARGET_LANGUAGE }),
    ).finally(() => {
      if (translateAvailabilityProbes.get(lang) === probe) translateAvailabilityProbes.delete(lang);
    });
    translateAvailabilityProbes.set(lang, probe);
    void probe.catch(() => {});
    return probe;
  }

  function probeDetectorAvailability(ctor: ChromeLanguageDetectorConstructor): Promise<ChromeTranslatorAvailability> {
    if (detectorAvailabilityProbe) return detectorAvailabilityProbe;
    const probe = Promise.resolve().then(() => ctor.availability?.() ?? 'unavailable').finally(() => {
      if (detectorAvailabilityProbe === probe) detectorAvailabilityProbe = null;
    });
    detectorAvailabilityProbe = probe;
    void probe.catch(() => {});
    return probe;
  }

  function waitForChrome<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    const controller = new AbortController();
    return waitFor(() => operation(controller.signal), signal, operationTimeout, () => controller.abort());
  }

  function acquireDetector(signal: AbortSignal): Promise<ChromeLanguageDetector | null> {
    if (detectorInstance) return Promise.resolve(detectorInstance);
    if (detectorPromise) return detectorPromise;
    const ctor = getLanguageDetectorCtor();
    if (!ctor?.availability) return Promise.resolve(null);
    const gen = stopGeneration;
    const pending = Promise.resolve().then(async () => {
      if (gen !== stopGeneration || detectorPromise !== pending) return null;
      const availability = await waitFor(() => probeDetectorAvailability(ctor), signal, operationTimeout);
      if (availability !== 'available' || gen !== stopGeneration || detectorPromise !== pending) return null;
      return waitForChrome((childSignal) => ctor.create({ signal: childSignal }).then((instance) => {
        if (childSignal.aborted || gen !== stopGeneration || detectorPromise !== pending) {
          safeDestroy(instance);
          return null;
        }
        detectorInstance = instance;
        return instance;
      }), signal);
    }).finally(() => {
      if (detectorPromise === pending) detectorPromise = null;
    });
    detectorPromise = pending;
    return pending;
  }

  async function resolveSourceLanguage(
    analysis: ReturnType<typeof analyzeLanguage>,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (analysis.preferred) return analysis.preferred;
    if (analysis.nonHanLetters === 0) return null;
    try {
      const detector = await waitFor(() => acquireDetector(signal), signal);
      if (detector && detector === detectorInstance) {
        const results = await waitForChrome((childSignal) => detector.detect(analysis.text, { signal: childSignal }), signal);
        for (const result of results) {
          const lang = normalizeLanguage(result.detectedLanguage);
          if (lang && (result.confidence ?? 0) >= 0.5) return lang;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      // Language detection is optional. The local script rules still apply if Chrome fails.
    }
    return analysis.heuristic;
  }

  async function acquireTranslator(lang: string, signal: AbortSignal, gen: number): Promise<ChromeTranslator> {
    const cached = instances.get(lang);
    if (cached) return cached;
    let pending = creatingPromises.get(lang);
    if (!pending) {
      const ctor = getTranslatorCtor();
      if (!ctor) throw new WaitInterrupted('CHROME_OFFLINE_UNAVAILABLE');
      let availability: ChromeTranslatorAvailability;
      try {
        availability = await waitFor(() => probeTranslatorAvailability(lang, ctor), signal, operationTimeout);
      } catch (error) {
        throw acquisitionError(error, 'availability');
      }
      if (signal.aborted || gen !== stopGeneration) throw new WaitInterrupted('CANCELLED');
      const ready = instances.get(lang);
      if (ready) return ready;
      pending = creatingPromises.get(lang);
      if (!pending) {
        if (availability === 'unavailable') throw new WaitInterrupted('CHROME_OFFLINE_UNAVAILABLE');
        if (availability !== 'available' && !hasUserActivation()) {
          const prewarmFailure = prewarmFailures.get(lang);
          if (availability === 'downloadable' && prewarmFailure) {
            prewarmFailures.delete(lang);
            throw prewarmFailure === 'unavailable'
              ? new WaitInterrupted('CHROME_OFFLINE_UNAVAILABLE')
              : new WaitInterrupted('CHROME_OFFLINE_ERROR', 'download');
          }
          throw new WaitInterrupted(availability === 'downloading' ? 'CHROME_OFFLINE_DOWNLOADING' : 'CHROME_OFFLINE_NEEDS_DOWNLOAD');
        }
        pending = startCreate(lang, ctor);
      }
    }
    try {
      return await waitFor(() => pending, signal, { ms: downloadWaitMs, code: 'CHROME_OFFLINE_DOWNLOADING' });
    } catch (error) {
      throw acquisitionError(error, 'download');
    }
  }

  async function translateLine(translator: ChromeTranslator, core: string, signal: AbortSignal): Promise<string> {
    const translated = await waitForChrome((childSignal) => translator.translate(core, { signal: childSignal }), signal).catch((error) => {
      if (error instanceof WaitInterrupted && error.code === 'CANCELLED') throw error;
      throw new WaitInterrupted('CHROME_OFFLINE_ERROR', 'translate');
    });
    if (!translated.trim()) throw new WaitInterrupted('CHROME_OFFLINE_ERROR', 'translate');
    return translated.replace(/[\r\n]+/g, ' ');
  }

  async function translate(request: OfflineTranslateRequest, signal: AbortSignal): Promise<Result<TranslatedPost>> {
    if (signal.aborted || request.isSourceCurrent?.() === false) return fail('CANCELLED');
    const gen = stopGeneration;
    const segments = extractSourceDomSegments(request.textEl);
    let sourceLanguage: string | null = null;
    try {
      sourceLanguage = await resolveSourceLanguage(analyzeLanguage(segments, request.lang), signal);
      if (signal.aborted || gen !== stopGeneration) return fail('CANCELLED');
      if (!sourceLanguage) return fail('CHROME_OFFLINE_UNAVAILABLE');
      const lang = sourceLanguage;
      const pieces = segments.flatMap<TranslationPiece>((segment) =>
        segment.type === 'text' ? splitPlainText(segment.text) : [segment]);
      if (!pieces.some((piece) => piece.type === 'text' && !piece.protected && canTranslate(piece.text, lang))) {
        return fail('CHROME_OFFLINE_UNAVAILABLE', lang);
      }
      const translator = await acquireTranslator(lang, signal, gen);
      const entities: TranslatedPost['entities'] = { urls: [], userMentions: [], hashtags: [] };
      const outputParts: string[] = [];
      let codePointCursor = 0;

      function append(piece: string): [number, number] {
        const start = codePointCursor;
        outputParts.push(piece);
        codePointCursor += Array.from(piece).length;
        return [start, codePointCursor];
      }

      for (const segment of pieces) {
        if (signal.aborted || gen !== stopGeneration) return fail('CANCELLED');
        if (segment.type === 'newline') {
          append(segment.text);
        } else if (segment.type === 'anchor') {
          const { anchor } = segment;
          const token = anchorToken(anchor);
          if (anchor.kind === 'mention' && token !== null) {
            entities.userMentions.push({ indices: append(anchor.label), screenName: token });
          } else if (anchor.kind === 'hashtag' && token !== null) {
            entities.hashtags.push({ indices: append(anchor.label), text: token });
          } else {
            entities.urls.push({ indices: append(anchor.href), url: anchor.href, displayUrl: anchor.label });
          }
        } else if (!segment.protected && canTranslate(segment.text, lang)) {
          const start = segment.text.length - segment.text.trimStart().length;
          const end = segment.text.trimEnd().length;
          const core = segment.text.slice(start, end);
          append(segment.text.slice(0, start) + await translateLine(translator, core, signal) + segment.text.slice(end));
        } else {
          append(segment.text);
        }
      }
      if (signal.aborted || gen !== stopGeneration) return fail('CANCELLED');
      return okResult({ tweetId: request.tweetId, text: outputParts.join(''), entities });
    } catch (error) {
      if (signal.aborted || gen !== stopGeneration) return fail('CANCELLED');
      if (error instanceof WaitInterrupted) return fail(error.code, sourceLanguage ?? undefined, error.offlineStage);
      const state = failureState(error);
      return fail(state === 'downloadable' ? 'CHROME_OFFLINE_NEEDS_DOWNLOAD'
        : state === 'unavailable' ? 'CHROME_OFFLINE_UNAVAILABLE' : 'CHROME_OFFLINE_ERROR', sourceLanguage ?? undefined);
    }
  }

  function stop(): void {
    const inFlightLangs = [...creatingPromises.keys()];
    stopGeneration += 1;
    for (const instance of instances.values()) safeDestroy(instance);
    safeDestroy(detectorInstance);
    instances.clear();
    creatingPromises.clear();
    prewarmedLangs.clear();
    prewarmFailures.clear();
    availabilityRequests.clear();
    detectorInstance = null;
    detectorPromise = null;
    snapshots.clear();
    for (const lang of inFlightLangs) {
      publish(lang, 'checking');
      void getAvailability(lang);
    }
  }

  return {
    translate,
    startDownload,
    prewarm,
    getAvailability,
    getSnapshot(sourceLanguage) {
      const lang = normalizeLanguage(sourceLanguage);
      return lang ? snapshots.get(lang) ?? null : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    resolveSourceLanguageSync(textEl, lang) {
      const analysis = analyzeLanguage(extractSourceDomSegments(textEl), lang);
      return analysis.preferred ?? analysis.heuristic;
    },
    stop,
  };
}
