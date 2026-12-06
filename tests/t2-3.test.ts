import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { isSupportedXUrl, registerBackgroundListeners } from '../src/background/index.ts';
import type { BackgroundDeps } from '../src/background/index.ts';
import {
  createChromeOfflineAdapter,
  DEFAULT_OFFLINE_DOWNLOAD_WAIT_MS,
  DEFAULT_OFFLINE_TRANSLATE_TIMEOUT_MS,
} from '../src/content/chrome-offline-adapter.ts';
import type { ChromeOfflineAdapterDeps } from '../src/content/chrome-offline-adapter.ts';
import { extractAnalyzableText, extractFeedCandidate, isChineseDominant } from '../src/content/extractor.ts';
import { extractCanonicalSourceText, extractPlainComparableText, extractSourceDomSegments } from '../src/content/format-guard.ts';
import { createFreeTierTranslator } from '../src/content/free-tier-translator.ts';
import type { FreeTierTranslateRequest } from '../src/content/free-tier-translator.ts';
import { createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps } from '../src/content/index.ts';
import { mountTranslation } from '../src/content/renderer.ts';
import { translateWithXNative } from '../src/content/x-native-adapter.ts';
import { buildSourceFingerprint, CACHE_TTL_MS, createPersistentTranslationCache, isValidCacheEntry, makeCacheKey } from '../src/shared/cache.ts';
import { errResult, okResult } from '../src/shared/errors.ts';
import type { ErrorCode, Result, TranslatedPost } from '../src/shared/errors.ts';
import type { ContentCommandResponse } from '../src/shared/messages.ts';
import { computeDownloadPercent, OFFLINE_TARGET_LANGUAGE, PRESET_OFFLINE_LANGUAGES } from '../src/shared/offline-languages.ts';
import type {
  ChromeDownloadProgressEvent,
  ChromeLanguageDetector,
  ChromeTranslator,
  ChromeTranslatorConstructor,
  OfflinePackSnapshot,
} from '../src/shared/offline-languages.ts';

const fixtureDir = resolve(import.meta.dirname, 'fixtures/x-dom');
const popupUrl = 'chrome-extension://xat-unit-test/popup/popup.html';

function loadPost(file = 'foreign-plain-and-links.html') {
  const html = readFileSync(resolve(fixtureDir, file), 'utf8');
  const doc = parseHTML('<!doctype html><html><body></body></html>').document as unknown as Document;
  doc.body.innerHTML = html;
  const article = find(doc.body, 'article[data-testid="tweet"]');
  const request = extractFeedCandidate(article);
  assert.ok(request);
  return { doc, article, ...request };
}

function find(root: ParentNode, selector: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  assert.ok(el, selector);
  return el;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { resolve, reject, promise };
}

function expectError<T>(result: Result<T>, code: ErrorCode, sourceLanguage?: string) {
  assert.equal(result.ok, false);
  if (result.ok) assert.fail('Expected a structured failure');
  assert.equal(result.error.code, code);
  assert.equal(result.error.sourceLanguage, sourceLanguage);
  return result.error;
}

function buildAdapter(ctor?: ChromeTranslatorConstructor, extra: ChromeOfflineAdapterDeps = {}) {
  return createChromeOfflineAdapter({
    getTranslatorCtor: () => ctor ?? {
      availability: async () => 'available',
      create: async () => ({ translate: async (input) => input }),
    },
    getLanguageDetectorCtor: () => null,
    hasUserActivation: () => false,
    ...extra,
  });
}

function makeController(post: ReturnType<typeof loadPost>, deps: ContentControllerDeps = {}) {
  let route = '/home';
  const win = new EventTarget();
  const controller = createContentController({
    doc: post.doc,
    win,
    getRouteKey: () => route,
    persistentCache: null,
    createIntersectionObserver: () => ({
      root: null, rootMargin: '', thresholds: [],
      observe() {}, unobserve() {}, disconnect() {}, takeRecords: () => [],
    }),
    createMutationObserver: () => ({ observe() {}, disconnect() {}, takeRecords: () => [] }),
    scheduleFrame: (callback) => callback(),
    readEnabledFn: async () => true,
    addStorageChangeListener: () => {},
    warn: () => {},
    ...deps,
  });
  return { controller, navigate(next: string) {
    route = next;
    win.dispatchEvent(new Event('popstate'));
  } };
}

function clonePost(post: ReturnType<typeof loadPost>, tweetId: string) {
  const article = post.article.cloneNode(true) as Element;
  find(article, 'a[href*="/status/"]').setAttribute('href', '/sample_org/status/' + tweetId);
  post.doc.body.append(article);
  const extracted = extractFeedCandidate(article);
  assert.ok(extracted);
  return { article, ...extracted };
}

function makeCache(now?: () => number) {
  const storage = new Map<string, unknown>();
  const writes: unknown[] = [];
  const cache = createPersistentTranslationCache({
    now,
    area: {
      async get(keys) {
        const list = typeof keys === 'string' ? [keys] : keys ?? [...storage.keys()];
        return Object.fromEntries(list.filter((key) => storage.has(key)).map((key) => [key, storage.get(key)]));
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) {
          storage.set(key, structuredClone(value));
          writes.push(value);
        }
      },
      async remove(keys) {
        for (const key of typeof keys === 'string' ? [keys] : keys) storage.delete(key);
      },
    },
  });
  return { cache, storage, writes };
}

function isLoweredWithoutNewlines(input: string): string {
  return input.replace(/\n/g, '').toLowerCase();
}

test('free tier falls back on real X-adapter 429, 404, network and timeout results', async (t) => {
  const post = loadPost();
  for (const scenario of [429, 404, 'network', 'timeout'] as const) {
    await t.test(String(scenario), async () => {
      const calls: string[] = [];
      const offlineAdapter = buildAdapter({
        availability: async () => 'available',
        create: async (options) => {
          calls.push('chrome-offline');
          assert.equal(options.targetLanguage, OFFLINE_TARGET_LANGUAGE);
          assert.equal(options.sourceLanguage, 'en');
          return { translate: async () => '离线译文' };
        },
      });
      const free = createFreeTierTranslator({
        translateNative: (tweetId, abortSignal) => translateWithXNative(tweetId, abortSignal, {
          getCookie: () => 'ct0=t2-3-unit-test',
          timeoutMs: 10,
          fetchFn: async (input, options) => {
            calls.push('x-native');
            assert.equal(String(input), 'https://api.x.com/2/grok/translation.json');
            if (typeof scenario === 'number') return new Response(null, { status: scenario });
            if (scenario === 'network') throw new TypeError('Network failure');
            return new Promise<Response>((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')));
            });
          },
        }),
        offlineAdapter,
      });
      const result = await free.translate(post, signal());
      assert.ok(result.ok);
      assert.equal(result.data.provider, 'chrome-offline');
      assert.match(result.data.translated.text, /离线译文/);
      assert.deepEqual(calls, ['x-native', 'chrome-offline']);
      free.stop();
    });
  }
});

test('free tier returns native success and never falls back after cancellation', async () => {
  const post = loadPost();
  const calls: string[] = [];
  const offlineAdapter = buildAdapter(undefined, { getTranslatorCtor: () => {
    calls.push('offline');
    return null;
  } });
  const source = { tweetId: post.tweetId, text: '译文', entities: { urls: [], userMentions: [], hashtags: [] } };
  const completed = createFreeTierTranslator({ offlineAdapter, async translateNative() { return okResult(source); } });
  assert.deepEqual(await completed.translate(post, signal()), okResult({ provider: 'x-native', translated: source }));

  const cancelled = createFreeTierTranslator({
    offlineAdapter,
    async translateNative() {
      calls.push('native');
      return errResult('CANCELLED', 'Cancelled by X adapter');
    },
  });
  expectError(await cancelled.translate(post, signal()), 'CANCELLED');
  const stopped = AbortSignal.abort();
  expectError(await cancelled.translate(post, stopped), 'CANCELLED');
  const abort = new AbortController();
  const abortedDuringNative = createFreeTierTranslator({
    offlineAdapter,
    async translateNative() {
      abort.abort();
      return errResult('NETWORK_ERROR', 'Connection closed');
    },
  });
  expectError(await abortedDuringNative.translate(post, abort.signal), 'CANCELLED');
  assert.deepEqual(calls, ['native']);
});

test('real X DOM keeps short links, line breaks, paragraphs, lists and Twemoji with a lossy Translator', async () => {
  const post = loadPost();
  const originalLink = find(post.textEl, 'a[href]');
  const emoji = post.doc.createElement('img');
  emoji.alt = '🚀';
  emoji.src = 'https://abs-0.twimg.com/emoji/v2/svg/1f680.svg';
  post.textEl.prepend(emoji);
  post.textEl.append(post.doc.createTextNode('\n\n1. First item\r\n2. Second item'));
  const inputs: string[] = [];
  const adapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async (input) => {
      inputs.push(input);
      return isLoweredWithoutNewlines(input);
    } }),
  });
  const result = await adapter.translate(post, signal());
  assert.ok(result.ok);
  assert.equal(result.data.entities.urls.length, 1);
  assert.equal(result.data.entities.urls[0].url, 'https://t.co/sampleLink01');
  assert.match(result.data.text, /\n\n1\. first item\n2\. second item/);
  assert.ok(inputs.every((input) => !/[\r\n]|t\.co|example\.com/.test(input)));

  const root = mountTranslation(post.textEl, result.data);
  assert.equal(root.querySelector('[data-xat-preserved-links]'), null);
  const renderedLink = find(root, 'a[href]');
  assert.equal(root.querySelectorAll('a[href]').length, 1);
  assert.equal(renderedLink.getAttribute('href'), originalLink.getAttribute('href'));
  assert.equal(renderedLink.textContent, 'example.com/index/bringing');
  assert.ok(renderedLink.closest('[data-xat-line]'));
  assert.equal(root.querySelectorAll('[data-xat-paragraph]').length, 5);
  assert.equal(root.querySelectorAll('[data-xat-list-item]').length, 2);
  assert.equal(find(root, 'img').getAttribute('src'), emoji.src);
  assert.equal(find(root, 'img').getAttribute('alt'), emoji.alt);
  adapter.stop();
});

test('entity spans use Unicode code points, preserve mention and hashtag targets, and fall back to the original href', async () => {
  const post = loadPost();
  const malformed = post.doc.createElement('a');
  malformed.setAttribute('href', '/hashtag/\uD800');
  malformed.textContent = '#\uD800';
  post.textEl.innerHTML = '🚀𠮷 Lead <div><a href="/Alice">＠Alice</a></div> and <a href="/hashtag/%E8%AF%9D%E9%A2%98?src=hashtag_click">＃话题</a> then <a href="/Example">Profile name</a> ';
  post.textEl.append(malformed);
  const inputs: string[] = [];
  let newlineInjections = 0;
  const adapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async (input) => {
      inputs.push(input);
      if (input === 'and') {
        newlineInjections += 1;
        return 'a\r\nnd';
      }
      return input.toLowerCase();
    } }),
  });
  const result = await adapter.translate(post, signal());
  assert.ok(result.ok);
  const { text, entities } = result.data;
  assert.equal(text.includes('\n'), false);
  assert.ok(newlineInjections > 0);
  assert.match(text, /a nd/);
  assert.deepEqual(inputs, ['🚀𠮷 Lead', 'and', 'then']);
  const slice = ([start, end]: [number, number]) => Array.from(text).slice(start, end).join('');
  assert.deepEqual(entities.userMentions, [{ indices: [8, 14], screenName: 'Alice' }]);
  assert.equal(slice(entities.userMentions[0].indices), '＠Alice');
  assert.equal(slice(entities.hashtags[0].indices), '＃话题');
  assert.equal(entities.hashtags[0].text, '话题');
  assert.deepEqual(entities.urls.map(({ url, displayUrl, indices }) => [url, displayUrl, slice(indices)]),
    [['/Example', 'Profile name', '/Example'], ['/hashtag/\uD800', '#\uD800', '/hashtag/\uD800']]);
  const body = mountTranslation(post.textEl, result.data);
  assert.equal(body.querySelector('[data-xat-preserved-links]'), null);
  assert.deepEqual(Array.from(body.querySelectorAll('a'), (anchor) => anchor.getAttribute('href')),
    ['/Alice', '/hashtag/%E8%AF%9D%E9%A2%98?src=hashtag_click', '/Example', '/hashtag/\uD800']);
  adapter.stop();
});

test('DOM segments normalize line endings, ignore unsafe href and image src, and merge inline text', () => {
  const post = loadPost();
  const doc = post.doc;
  post.textEl.innerHTML = '<a href="javascript:alert(1)"><span aria-hidden="true">hidden</span>visible</a><a> inline</a><div> text</div><br><img src="javascript:x" alt="unsafe"><img src="https://abs-0.twimg.com/emoji.svg" alt="🚀">';
  post.textEl.prepend(doc.createTextNode('first\r\n\r'));
  assert.deepEqual(extractSourceDomSegments(post.textEl), [
    { type: 'text', text: 'first' }, { type: 'newline', text: '\n\n' },
    { type: 'text', text: 'visible inline text' }, { type: 'newline', text: '\n' }, { type: 'text', text: '🚀' },
  ]);
});

test('source language strips anchors and noise, overrides mislabeled strong scripts and normalizes language tags', async () => {
  const post = loadPost();
  const adapter = buildAdapter();
  const cases = [
    ['Hello dear readers welcome to this updated English version あ', 'en', 'en'],
    ['Привет мир сегодня ツ', 'ru', 'ru'],
    ['오늘은 한국어로 소식을 전합니다 の', 'ko', 'ko'],
    ['これは日本語です', 'en', 'ja'],
    ['仕様案内資料確認ですabc', 'en', 'ja'],
    ['한글 한국어 English', 'zh-Hant', 'ko'],
    ['한국어로 전하는 오늘의 소식', 'en', 'ko'],
    ['中文 English words in this post', ' zh_Hans ', 'en'],
    ['Привет мир', 'und', 'ru'],
    ['Γεια σου κόσμε', 'qme', 'el'],
    ['Bonjour tout le monde', 'qmx', 'en'],
    ['Bahasa Indonesia', ' In_ID ', 'id-id'],
    ['Hello', 'IW', 'he'],
    ['Hello', 'JI', 'yi'],
    ['Hello', 'JW', 'jv'],
    ['https://sample.example @hello #sample Καλημέρα', null, 'el'],
    ['只有漢字', null, null],
    ['🚀·123', null, null],
  ] as const;
  for (const [text, lang, expected] of cases) {
    post.textEl.textContent = text;
    assert.equal(adapter.resolveSourceLanguageSync(post.textEl, lang), expected, text);
  }
  post.textEl.innerHTML = 'これは日本語です<a href="https://t.co/En">many-long-english-words.example.com</a>';
  assert.equal(adapter.resolveSourceLanguageSync(post.textEl, 'en'), 'ja');

  const checked: string[] = [];
  const translatingAdapter = buildAdapter({
    availability: async ({ sourceLanguage }) => {
      checked.push(sourceLanguage);
      return 'available';
    },
    create: async () => ({ translate: async (text) => text.toUpperCase() }),
  });
  post.textEl.textContent = '中文\nEnglish';
  const mixed = await translatingAdapter.translate({ ...post, lang: 'en' }, signal());
  assert.ok(mixed.ok);
  assert.equal(mixed.data.text, '中文\nENGLISH');
  post.textEl.textContent = '只有漢字';
  expectError(await translatingAdapter.translate({ ...post, lang: 'en' }, signal()), 'CHROME_OFFLINE_UNAVAILABLE', 'en');
  post.textEl.textContent = '東京へ';
  const candidate = extractFeedCandidate(post.article);
  assert.ok(candidate);
  assert.equal(candidate.lang, 'en');
  const japanese = await translatingAdapter.translate(candidate, signal());
  assert.ok(japanese.ok);
  assert.equal(japanese.data.text, '東京へ');
  assert.deepEqual(checked, ['en', 'ja']);
});

test('the extractor admits zh-labeled Japanese for offline translation and skips Chinese loanword posts', async () => {
  const post = loadPost();
  const languages: string[] = [];
  const adapter = buildAdapter({
    availability: async ({ sourceLanguage }) => { languages.push(sourceLanguage); return 'available'; },
    create: async () => ({ translate: async (input) => input }),
  });
  for (const [text, lang] of [
    ['明日は東京で会議です', 'zh'],
    ['東京都新宿区の新店舗開店情報をお知らせします', 'zh-Hant'],
  ]) {
    post.textEl.textContent = text;
    post.textEl.setAttribute('lang', lang);
    assert.equal(isChineseDominant(text, lang), false);
    const candidate = extractFeedCandidate(post.article);
    assert.ok(candidate);
    assert.ok((await adapter.translate(candidate, signal())).ok);
  }
  assert.deepEqual(languages, ['ja']);
  for (const text of ['我刚买到了ポケモン的新卡', '我喜欢뉴진스的新歌', '我的の日常今天很开心']) {
    post.textEl.textContent = text;
    post.textEl.setAttribute('lang', 'zh');
    assert.equal(isChineseDominant(text, 'zh'), true);
    assert.equal(extractFeedCandidate(post.article), null);
  }
});

test('plain tags and URLs keep their spelling and entity offsets while email stays in its text segment', async () => {
  const post = loadPost();
  const padding = ' '.repeat(30_000);
  post.textEl.textContent = padding + '🚀 Follow #CloudAI and @SomeUser or ＃話題 at HTTPS://t.co/CasePath Contact A@B.com ' + padding;
  const anchor = post.doc.createElement('a');
  anchor.setAttribute('href', 'https://t.co/SafeLink');
  anchor.textContent = 'Original label';
  post.textEl.append(anchor);
  const inputs: string[] = [];
  const adapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async (input) => {
      inputs.push(input);
      return input.toLowerCase();
    } }),
  });
  const result = await adapter.translate(post, signal());
  assert.ok(result.ok);
  assert.deepEqual(inputs, ['🚀 Follow', 'and', 'or', 'at', 'Contact A@B.com']);
  assert.equal(result.data.text,
    padding + '🚀 follow #CloudAI and @SomeUser or ＃話題 at HTTPS://t.co/CasePath contact a@b.com ' + padding + 'https://t.co/SafeLink');
  assert.deepEqual(result.data.entities.hashtags, []);
  assert.deepEqual(result.data.entities.userMentions, []);
  const [url] = result.data.entities.urls;
  assert.equal(Array.from(result.data.text).slice(...url.indices).join(''), url.url);
  assert.equal(url.displayUrl, 'Original label');

  post.textEl.textContent = '#CloudAI @SomeUser https://t.co/CasePath';
  expectError(await adapter.translate(post, signal()), 'CHROME_OFFLINE_UNAVAILABLE', 'en');
});

test('language analysis separates DOM boundaries and strips East Asian tags without cutting emails', async () => {
  const post = loadPost();
  for (const [html, analyzable, eligible] of [
    ['<br>#中文话题', '#中文话题', false],
    ['Great<img alt="👍">#人工智能', 'Great #人工智能', true],
    ['好美<a href="/SamplePartner">@SamplePartner</a>', '好美 @SamplePartner', false],
    ['好美@SamplePartner', '好美@SamplePartner', false],
    ['Great<br>#人工智能', 'Great #人工智能', true],
    ['Read<a href="https://t.co/Case">omitted</a>today', 'Read today', true],
    ['Read<a href="/SamplePartner">@SamplePartner</a>today', 'Read @SamplePartner today', true],
  ] as const) {
    post.textEl.innerHTML = html;
    assert.equal(extractAnalyzableText(post.textEl), analyzable);
    assert.equal(extractFeedCandidate(post.article) !== null, eligible, html);
  }
  const inputs: string[] = [];
  post.textEl.textContent = '好美@SamplePartner and #人工智能 with A@B.com foo#bar C#12';
  const adapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async (input) => {
      inputs.push(input);
      return input.toLowerCase();
    } }),
  });
  const result = await adapter.translate(post, signal());
  assert.ok(result.ok);
  assert.deepEqual(inputs, ['and', 'with A@B.com foo#bar C#12']);
  assert.equal(result.data.text, '好美@SamplePartner and #人工智能 with a@b.com foo#bar c#12');
});

test('whitespace-only lines retain paragraph spacing and preserve indentation on the next line', async () => {
  const post = loadPost();
  post.textEl.textContent = 'Hello\n  \nWorld\n  Again';
  const result = await buildAdapter().translate(post, signal());
  assert.ok(result.ok);
  const root = mountTranslation(post.textEl, result.data);
  assert.deepEqual(Array.from(root.querySelectorAll('[data-xat-paragraph]'), (node) =>
    Array.from(node.querySelectorAll('[data-xat-line]'), (line) => line.textContent)),
  [['Hello'], ['World', '  Again']]);
});

test('a missing Twemoji at the end of the second paragraph returns after a whitespace-only break', async () => {
  const post = loadPost();
  post.textEl.innerHTML = 'First paragraph.\n  \nSecond paragraph.<img alt="👍" src="https://abs-0.twimg.com/emoji/v2/svg/1f44d.svg">';
  const adapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async (input) => input.replace('👍', '') }),
  });
  const result = await adapter.translate(post, signal());
  assert.ok(result.ok);
  assert.doesNotMatch(result.data.text, /👍/u);
  const root = mountTranslation(post.textEl, result.data);
  const [first, second] = root.querySelectorAll('[data-xat-paragraph]');
  assert.ok(first && second);
  assert.equal(root.querySelectorAll('[data-xat-paragraph]').length, 2);
  assert.equal(first.querySelector('img'), null);
  assert.equal(find(second, '[data-xat-line]').lastElementChild?.getAttribute('alt'), '👍');
});

test('LanguageDetector only creates when available and reuses the first confident eligible result', async () => {
  const post = loadPost();
  post.textEl.innerHTML = 'Bonjour <a href="https://t.co/Fr">example.com/domain</a> tout le monde';
  const pairs: string[] = [];
  const translatorCtor: ChromeTranslatorConstructor = {
    availability: async ({ sourceLanguage }) => {
      pairs.push(sourceLanguage);
      return 'available';
    },
    create: async () => ({ translate: async (input) => input }),
  };
  let detectorCreates = 0;
  let detectorDestroyed = 0;
  let unavailableCreateCalls = 0;
  const unavailable = buildAdapter(translatorCtor, { getLanguageDetectorCtor: () => ({
    availability: async () => 'downloadable',
    create: async () => {
      unavailableCreateCalls += 1;
      return { detect: async () => [] };
    },
  }) });
  const request = { ...post, lang: 'zh' };
  assert.ok((await unavailable.translate(request, signal())).ok);
  assert.equal(unavailableCreateCalls, 0);
  const available = buildAdapter(translatorCtor, { getLanguageDetectorCtor: () => ({
    availability: async () => 'available',
    create: async () => {
      detectorCreates += 1;
      return {
        detect: async (input) => {
          assert.match(input, /Bonjour\s+tout le monde/);
          assert.doesNotMatch(input, /example\.com/);
          return [
            { detectedLanguage: 'zh-Hans', confidence: 0.99 },
            { detectedLanguage: 'qme', confidence: 0.95 },
            { detectedLanguage: 'en', confidence: 0.49 },
            { detectedLanguage: 'FR', confidence: 0.5 },
            { detectedLanguage: 'de', confidence: 0.9 },
          ];
        },
        destroy() { detectorDestroyed += 1; },
      };
    },
  }) });
  assert.ok((await available.translate(request, signal())).ok);
  assert.ok((await available.translate(request, signal())).ok);
  assert.deepEqual(pairs, ['en', 'fr']);
  assert.equal(detectorCreates, 1);
  available.stop();
  assert.equal(detectorDestroyed, 1);
});

test('stalled availability is bounded for translator packs, queued posts, and detector checks', { timeout: 2000 }, async () => {
  const post = loadPost();
  const availability = held<'available'>();
  let creates = 0;
  const offline = buildAdapter({
    availability: () => availability.promise,
    create: async () => { creates += 1; return { translate: async (input) => input }; },
  }, { translateTimeoutMs: 10 });
  const status = offline.getAvailability('en');
  const timeout = expectError(await offline.translate(post, signal()), 'CHROME_OFFLINE_ERROR', 'en');
  assert.equal(timeout.offlineStage, 'availability');
  assert.deepEqual(await status, { sourceLanguage: 'en', state: 'error', progress: null });
  assert.equal(creates, 0);
  availability.resolve('available');

  const stuckFrench = held<'available'>();
  const nextTranslated = held<void>();
  const next = clonePost(post, '1000000000000000412');
  post.textEl.setAttribute('lang', 'fr');
  const queuedOffline = buildAdapter({
    availability: ({ sourceLanguage }) => sourceLanguage === 'fr' ? stuckFrench.promise : Promise.resolve('available'),
    create: async () => ({ translate: async (input) => { nextTranslated.resolve(); return input; } }),
  }, { translateTimeoutMs: 10 });
  const { controller } = makeController(post, { freeTierTranslator: createFreeTierTranslator({
    translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Not supported'),
    offlineAdapter: queuedOffline,
  }) });
  controller.start();
  controller.handleArticleVisible(post.article);
  controller.handleArticleVisible(next.article);
  await nextTranslated.promise;
  await settle();
  assert.ok(post.article.querySelector('[data-xat-state="failed"]'));
  assert.ok(next.article.querySelector('[data-xat-state="translated"]'));
  controller.stop();

  let detectorCreates = 0;
  const detectorAvailability = held<'available'>();
  const fallback = buildAdapter(undefined, {
    translateTimeoutMs: 10,
    getLanguageDetectorCtor: () => ({
      availability: () => detectorAvailability.promise,
      create: async () => { detectorCreates += 1; return { detect: async () => [] }; },
    }),
  });
  const result = await fallback.translate({ ...post, lang: 'und' }, signal());
  assert.ok(result.ok);
  detectorAvailability.resolve('available');
  await settle();
  assert.equal(detectorCreates, 0);
});

test('translation and detector availability probes remain shared until the browser settles them', { timeout: 2000 }, async () => {
  const post = loadPost();
  const stuckTranslator = held<'available'>();
  let translatorProbes = 0;
  const offline = buildAdapter({
    availability: () => ++translatorProbes === 1 ? stuckTranslator.promise : Promise.resolve('available'),
    create: async () => ({ translate: async (input) => input }),
  }, { translateTimeoutMs: 10 });
  for (const tweetId of [post.tweetId, '1000000000000000413', '1000000000000000414']) {
    const result = await offline.translate({ ...post, tweetId }, signal());
    assert.equal(expectError(result, 'CHROME_OFFLINE_ERROR', 'en').offlineStage, 'availability');
  }
  assert.equal(translatorProbes, 1);
  stuckTranslator.reject(new Error('Browser settled the old probe after callers had timed out'));
  await settle();
  assert.ok((await offline.translate(post, signal())).ok);
  assert.equal(translatorProbes, 2);

  const stuckDetector = held<'available'>();
  let detectorProbes = 0;
  let detectorCreates = 0;
  const detected = buildAdapter(undefined, {
    translateTimeoutMs: 10,
    getLanguageDetectorCtor: () => ({
      availability: () => ++detectorProbes === 1 ? stuckDetector.promise : Promise.resolve('available'),
      create: async () => {
        detectorCreates += 1;
        return { detect: async () => [{ detectedLanguage: 'fr', confidence: 1 }] };
      },
    }),
  });
  for (const tweetId of [post.tweetId, '1000000000000000413', '1000000000000000414']) {
    assert.ok((await detected.translate({ ...post, tweetId, lang: 'und' }, signal())).ok);
  }
  assert.equal(detectorProbes, 1);
  assert.equal(detectorCreates, 0);
  stuckDetector.resolve('available');
  await settle();
  assert.ok((await detected.translate({ ...post, lang: 'und' }, signal())).ok);
  assert.equal(detectorProbes, 2);
  assert.equal(detectorCreates, 1);
});

test('detector create and detect abort their own signals on timeout and external cancellation', { timeout: 2000 }, async () => {
  const post = { ...loadPost(), lang: 'und' };
  const creating = held<ChromeLanguageDetector>();
  let createSignal: AbortSignal | undefined;
  let destroyed = 0;
  const delayed = buildAdapter(undefined, {
    translateTimeoutMs: 10,
    getLanguageDetectorCtor: () => ({
      availability: async () => 'available',
      create: (options) => { createSignal = options?.signal; return creating.promise; },
    }),
  });
  const outer = new AbortController();
  assert.ok((await delayed.translate(post, outer.signal)).ok);
  assert.ok(createSignal);
  assert.notEqual(createSignal, outer.signal);
  assert.equal(createSignal.aborted, true);
  assert.equal(outer.signal.aborted, false);
  creating.resolve({ detect: async () => [], destroy: () => { destroyed += 1; } });
  await settle();
  assert.equal(destroyed, 1);

  const detectSignals: AbortSignal[] = [];
  const detects = held<[]>();
  const started = held<void>();
  const detector = buildAdapter(undefined, {
    translateTimeoutMs: 15,
    getLanguageDetectorCtor: () => ({
      availability: async () => 'available',
      create: async () => ({ detect: (_input, options) => {
        if (options?.signal) detectSignals.push(options.signal);
        if (detectSignals.length === 2) started.resolve();
        return detects.promise;
      } }),
    }),
  });
  assert.ok((await detector.translate(post, outer.signal)).ok);
  assert.notEqual(detectSignals[0], outer.signal);
  assert.equal(detectSignals[0].aborted, true);
  const cancelled = detector.translate(post, outer.signal);
  await started.promise;
  outer.abort();
  expectError(await cancelled, 'CANCELLED');
  assert.notEqual(detectSignals[1], outer.signal);
  assert.equal(detectSignals[1].aborted, true);
  detects.reject(new Error('Late detector rejection'));
  await settle();
});

test('download availability distinguishes unsupported, unavailable, and the two activation-gated states', async () => {
  const post = loadPost();
  const unsupported = buildAdapter(undefined, { getTranslatorCtor: () => null });
  assert.deepEqual(await unsupported.getAvailability(' EN '), { sourceLanguage: 'en', state: 'unsupported', progress: null });
  assert.equal(unsupported.startDownload('en').state, 'unsupported');
  assert.equal(unsupported.startDownload('zh').state, 'unavailable');
  expectError(await unsupported.translate(post, signal()), 'CHROME_OFFLINE_UNAVAILABLE', 'en');
  assert.deepEqual(PRESET_OFFLINE_LANGUAGES.map(({ code }) => code), ['en', 'ja', 'ko', 'fr', 'de', 'es', 'ru']);

  for (const state of ['unavailable', 'downloadable', 'downloading'] as const) {
    let activated = false;
    let creates = 0;
    const adapter = buildAdapter({
      availability: async () => state,
      create: async () => {
        creates += 1;
        assert.equal(activated, true);
        return { translate: async (input) => input };
      },
    }, { hasUserActivation: () => activated });
    assert.equal((await adapter.getAvailability('en')).state, state);
    const code = state === 'unavailable' ? 'CHROME_OFFLINE_UNAVAILABLE'
      : state === 'downloadable' ? 'CHROME_OFFLINE_NEEDS_DOWNLOAD' : 'CHROME_OFFLINE_DOWNLOADING';
    expectError(await adapter.translate(post, signal()), code, 'en');
    assert.equal(creates, 0);
    activated = true;
    if (state === 'unavailable') {
      expectError(await adapter.translate(post, signal()), code, 'en');
    } else {
      assert.ok((await adapter.translate(post, signal())).ok);
      assert.equal(creates, 1);
      assert.equal(adapter.getSnapshot('en')?.state, 'available');
    }
  }
});

test('progress accepts normalized and byte counts and clamps valid overflow', () => {
  const events: Array<[ChromeDownloadProgressEvent, number | null]> = [
    [{ loaded: 0.127 }, 13], [{ loaded: 0.5, total: 0 }, 50], [{ loaded: 3, total: 8 }, 38],
    [{ loaded: 200, total: 100 }, 100], [{ loaded: 0 }, 0], [{ loaded: 1.2 }, null], [{ loaded: 2, total: 0 }, null],
    [{ loaded: NaN, total: 10 }, null], [{ loaded: -1 }, null], [{ loaded: 1, total: Infinity }, null],
    [{ loaded: 1, total: -2 }, null], [{ loaded: 0, total: NaN }, null], [{ loaded: Infinity }, null],
  ];
  for (const [event, expected] of events) assert.equal(computeDownloadPercent(event), expected);
});

test('sharing a pack preserves its download when an individual post cancels or reaches the wait limit', { timeout: 1000 }, async () => {
  assert.equal(DEFAULT_OFFLINE_DOWNLOAD_WAIT_MS, 45_000);
  const post = loadPost();
  const download = held<ChromeTranslator>();
  const progressEvents: Array<(event: ChromeDownloadProgressEvent) => void> = [];
  const snapshots: OfflinePackSnapshot[] = [];
  let creates = 0;
  let availabilityCalls = 0;
  const adapter = buildAdapter({
    availability: async () => {
      availabilityCalls += 1;
      return 'downloadable';
    },
    create: (options) => {
      creates += 1;
      assert.equal(options.signal, undefined);
      options.monitor?.({ addEventListener: (_, listener) => { progressEvents.push(listener); } });
      return download.promise;
    },
  }, { downloadWaitMs: 20 });
  const unsubscribe = adapter.subscribe((snapshot) => snapshots.push(snapshot));
  assert.deepEqual(adapter.startDownload(' EN '), { sourceLanguage: 'en', state: 'downloading', progress: null });
  assert.equal(creates, 1, 'create should run in the same synchronous call');
  assert.equal(availabilityCalls, 0);
  adapter.prewarm('en');
  progressEvents[0]({ loaded: 0.20 });
  progressEvents[0]({ loaded: 16, total: 32 });
  progressEvents[0]({ loaded: NaN });
  assert.equal((await adapter.getAvailability('en')).progress, 50);
  const cancel = new AbortController();
  const first = adapter.translate(post, cancel.signal);
  const second = adapter.translate(post, signal());
  await settle();
  cancel.abort();
  expectError(await first, 'CANCELLED');
  expectError(await second, 'CHROME_OFFLINE_DOWNLOADING', 'en');
  assert.equal(adapter.getSnapshot('en')?.progress, 50);
  assert.equal(creates, 1);
  progressEvents[0]({ loaded: 200, total: 150 });
  const later = adapter.translate(post, signal());
  download.resolve({ translate: async (input) => input });
  assert.ok((await later).ok);
  assert.deepEqual(snapshots.map(({ state, progress }) => [state, progress]),
    [['downloading', null], ['downloading', 20], ['downloading', 50], ['downloading', 100], ['available', 100]]);
  unsubscribe();
  progressEvents[0]({ loaded: 0.1 });
  assert.equal(adapter.getSnapshot('en')?.progress, 100);
  assert.equal(availabilityCalls, 0);
  assert.equal(creates, 1);
  adapter.stop();
});

test('availability rechecks the shared pool after a concurrent prewarm', async () => {
  const post = loadPost();
  const availability = held<'downloadable'>();
  const download = held<ChromeTranslator>();
  let creates = 0;
  const adapter = buildAdapter({
    availability: () => availability.promise,
    create: () => { creates += 1; return download.promise; },
  });
  const translation = adapter.translate(post, signal());
  await settle();
  adapter.prewarm('en');
  availability.resolve('downloadable');
  download.resolve({ translate: async (input) => input });
  assert.ok((await translation).ok);
  assert.equal(creates, 1);
});

test('line timeout and cancellation settle even if Chrome ignores AbortSignal, while blank results fail', { timeout: 1000 }, async () => {
  assert.equal(DEFAULT_OFFLINE_TRANSLATE_TIMEOUT_MS, 15_000);
  const post = loadPost();
  let callSignal: AbortSignal | undefined;
  const late = held<string>();
  const stalledCtor: ChromeTranslatorConstructor = {
    availability: async () => 'available',
    create: async () => ({ translate: (_input, options) => {
      callSignal = options?.signal;
      return late.promise;
    } }),
  };
  const timed = buildAdapter(stalledCtor, { translateTimeoutMs: 15 });
  const timeout = expectError(await timed.translate(post, signal()), 'CHROME_OFFLINE_ERROR', 'en');
  assert.equal(timeout.offlineStage, 'translate');
  assert.equal(callSignal?.aborted, true);
  const cancellable = buildAdapter(stalledCtor, { translateTimeoutMs: 0 });
  const outer = new AbortController();
  const work = cancellable.translate(post, outer.signal);
  await settle();
  assert.equal(callSignal?.aborted, false);
  outer.abort();
  expectError(await work, 'CANCELLED');
  assert.equal(callSignal?.aborted, true);
  late.reject(new Error('Late rejection safely observed by the race'));
  await settle();
  const empty = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: async () => ' \r\n ' }),
  });
  const blank = expectError(await empty.translate(post, signal()), 'CHROME_OFFLINE_ERROR', 'en');
  assert.equal(blank.offlineStage, 'translate');
});

test('stop destroys live and late instances and refreshes download state without touching new generation', async () => {
  const post = loadPost();
  const oldFrench = held<ChromeTranslator>();
  const newFrench = held<ChromeTranslator>();
  const delayedGerman = held<ChromeTranslator>();
  const detector = held<ChromeLanguageDetector>();
  const detectorStarted = held<void>();
  const progress: Array<(event: ChromeDownloadProgressEvent) => void> = [];
  const availabilityChecks: string[] = [];
  const destroyed: string[] = [];
  const snapshots: OfflinePackSnapshot[] = [];
  let frenchCreates = 0;
  const translator = (name: string): ChromeTranslator => ({
    translate: async (input) => input,
    destroy: () => { destroyed.push(name); },
  });
  const adapter = buildAdapter({
    availability: async ({ sourceLanguage }) => {
      availabilityChecks.push(sourceLanguage);
      return sourceLanguage === 'en' ? 'available' : 'downloadable';
    },
    create: (options) => {
      options.monitor?.({ addEventListener: (_, listener) => { progress.push(listener); } });
      if (options.sourceLanguage === 'fr') {
        frenchCreates += 1;
        return frenchCreates === 1 ? oldFrench.promise : newFrench.promise;
      }
      if (options.sourceLanguage === 'de') return delayedGerman.promise;
      return Promise.resolve(translator('en'));
    },
  }, { getLanguageDetectorCtor: () => ({
    availability: async () => 'available',
    create: () => { detectorStarted.resolve(); return detector.promise; },
  }) });
  assert.ok((await adapter.translate(post, signal())).ok);
  adapter.subscribe((snapshot) => snapshots.push(snapshot));
  adapter.startDownload('fr');
  adapter.startDownload('de');
  progress[1]({ loaded: 0.7 });
  assert.equal(adapter.getSnapshot('fr')?.progress, 70);
  const detecting = adapter.translate({ ...post, lang: null }, signal());
  await detectorStarted.promise;
  adapter.stop();
  assert.deepEqual(destroyed, ['en']);
  assert.equal(adapter.getSnapshot('en'), null);
  assert.equal(adapter.getSnapshot('fr')?.state, 'checking');
  assert.equal(adapter.getSnapshot('de')?.state, 'checking');
  assert.equal(adapter.startDownload('fr').state, 'downloading');
  progress[1]({ loaded: 0.9 });
  oldFrench.resolve(translator('old-fr'));
  delayedGerman.resolve(translator('old-de'));
  detector.resolve({
    detect: async () => assert.fail('Old detector must be discarded'),
    destroy: () => { destroyed.push('old-detector'); },
  });
  expectError(await detecting, 'CANCELLED');
  await settle();
  assert.equal(adapter.getSnapshot('fr')?.progress, null);
  assert.equal(adapter.getSnapshot('fr')?.state, 'downloading');
  assert.equal(adapter.getSnapshot('de')?.state, 'downloadable');
  assert.deepEqual(destroyed, ['en', 'old-fr', 'old-de', 'old-detector']);
  assert.deepEqual(availabilityChecks, ['en', 'fr', 'de', 'de']);
  assert.ok(snapshots.some(({ sourceLanguage, state }) => sourceLanguage === 'fr' && state === 'checking'));
  newFrench.resolve(translator('new-fr'));
  assert.ok((await adapter.translate({ ...post, lang: 'fr' }, signal())).ok);
  assert.deepEqual(adapter.getSnapshot('fr'), { sourceLanguage: 'fr', state: 'available', progress: 100 });
  adapter.stop();
  assert.equal(destroyed.at(-1), 'new-fr');
});

test('create rejections publish the corresponding download state and leave the pack retryable', async () => {
  const post = loadPost();
  for (const [name, state, code] of [
    ['NotAllowedError', 'downloadable', 'CHROME_OFFLINE_NEEDS_DOWNLOAD'],
    ['NotSupportedError', 'unavailable', 'CHROME_OFFLINE_UNAVAILABLE'],
    ['OperationError', 'error', 'CHROME_OFFLINE_ERROR'],
  ] as const) {
    let creates = 0;
    const adapter = buildAdapter({
      availability: async () => 'available',
      create() {
        creates += 1;
        if (creates === 1) throw new DOMException('Test error', name);
        return Promise.resolve({ translate: async (text) => text });
      },
    });
    const error = expectError(await adapter.translate(post, signal()), code, 'en');
    assert.equal(error.offlineStage, code === 'CHROME_OFFLINE_ERROR' ? 'download' : undefined);
    assert.equal(adapter.getSnapshot('en')?.state, state);
    assert.equal(adapter.startDownload('en').state, 'downloading');
    await settle();
    assert.equal(adapter.getSnapshot('en')?.state, 'available');
    assert.equal(creates, 2);
  }
});

test('a failed prewarm is reported once when availability still says downloadable', async () => {
  const post = loadPost();
  for (const [name, code] of [
    ['OperationError', 'CHROME_OFFLINE_ERROR'],
    ['NotSupportedError', 'CHROME_OFFLINE_UNAVAILABLE'],
    ['NotAllowedError', 'CHROME_OFFLINE_NEEDS_DOWNLOAD'],
  ] as const) {
    let creates = 0;
    const offline = buildAdapter({
      availability: async () => 'downloadable',
      create: async () => {
        creates += 1;
        throw new DOMException('Download failed before queued translation started', name);
      },
    });
    if (name === 'OperationError') offline.startDownload('en');
    offline.prewarm('en');
    await settle();
    const error = expectError(await offline.translate(post, signal()), code, 'en');
    assert.equal(error.offlineStage, code === 'CHROME_OFFLINE_ERROR' ? 'download' : undefined);
    expectError(await offline.translate(post, signal()), 'CHROME_OFFLINE_NEEDS_DOWNLOAD', 'en');
    assert.equal(creates, 1);
    offline.prewarm('en');
    await settle();
    offline.stop();
    expectError(await offline.translate(post, signal()), 'CHROME_OFFLINE_NEEDS_DOWNLOAD', 'en');
  }
});

test('failed settings downloads keep their panel error without contaminating the next post', async () => {
  const post = loadPost();
  let availability: 'downloadable' | 'available' = 'downloadable';
  const offline = buildAdapter({
    availability: async () => availability,
    create: async () => { throw new DOMException('Download failed from settings', 'OperationError'); },
  });
  offline.startDownload('en');
  await settle();
  const failure = offline.getSnapshot('en');
  assert.equal(failure?.state, 'error');
  assert.equal(await offline.getAvailability('en'), failure);
  assert.equal(offline.getSnapshot('en'), failure);
  assert.equal(expectError(await offline.translate(post, signal()), 'CHROME_OFFLINE_NEEDS_DOWNLOAD', 'en').offlineStage, undefined);
  availability = 'available';
  assert.equal((await offline.getAvailability('en')).state, 'available');
  assert.equal(offline.getSnapshot('en')?.state, 'available');
});

test('late cancelled-generation downloads refresh state after resolving or rejecting', async (t) => {
  for (const outcome of ['resolve', 'reject'] as const) {
    for (const oldReturnsFirst of [true, false]) {
      await t.test(outcome + (oldReturnsFirst ? ', old probe first' : ', new probe first'), async () => {
        const late = held<ChromeTranslator>();
        const staleAvailability = held<'downloading'>();
        const freshAvailability = held<'available'>();
        let probes = 0;
        let destroys = 0;
        const offline = buildAdapter({
          availability: () => ++probes === 1 ? staleAvailability.promise : freshAvailability.promise,
          create: () => late.promise,
        });
        offline.startDownload('en');
        offline.stop();
        await settle();
        assert.equal(probes, 1);
        if (outcome === 'resolve') {
          late.resolve({ translate: async (text) => text, destroy() {
            destroys += 1;
            throw new Error('Already released by Chrome');
          } });
        } else {
          late.reject(new Error('Download failed after stop'));
        }
        await settle();
        assert.equal(probes, 2);
        assert.equal(destroys, outcome === 'resolve' ? 1 : 0);
        if (oldReturnsFirst) {
          staleAvailability.resolve('downloading');
          await settle();
          assert.equal(offline.getSnapshot('en')?.state, 'checking');
        }
        freshAvailability.resolve('available');
        await settle();
        assert.equal(offline.getSnapshot('en')?.state, 'available');
        if (!oldReturnsFirst) {
          staleAvailability.resolve('downloading');
          await settle();
          assert.equal(offline.getSnapshot('en')?.state, 'available');
        }
      });
    }
  }
});

test('retry uses click-time activation and picks the failed language only when the source stays the same', async (t) => {
  for (const edited of [false, true]) {
    await t.test(edited ? 'edited text recomputes language synchronously' : 'unchanged text uses failed language over markup', async () => {
      const post = loadPost();
      post.textEl.setAttribute('lang', 'fr');
      const downloads: string[] = [];
      let hasActivation = false;
      const offline = buildAdapter({
        availability: async () => 'downloadable',
        create: async ({ sourceLanguage }) => {
          assert.ok(hasActivation, 'offline create must run within the retry click');
          downloads.push(sourceLanguage);
          return { translate: async () => '重试译文' };
        },
      }, { hasUserActivation: () => hasActivation });
      let translations = 0;
      const realFree = createFreeTierTranslator({
        translateNative: async () => errResult('X_NATIVE_RATE_LIMITED', 'Too many requests', 429),
        offlineAdapter: offline,
      });
      const { controller } = makeController(post, {
        freeTierTranslator: {
          ...realFree,
          translate(request, abortSignal) {
            translations += 1;
            // The terminal failure carries the language found by the adapter, which may differ from the DOM tag.
            return realFree.translate(edited && translations > 1 ? request : { ...request, lang: 'de' }, abortSignal);
          },
        },
      });
      controller.start();
      controller.handleArticleVisible(post.article);
      await settle();
      const retry = find(post.article, 'button[data-xat-retry]');
      assert.equal(downloads.length, 0);
      if (edited) {
        post.textEl.textContent = 'Ceci est une mise à jour française';
      }
      const used = controller.getState().currentBatchUsed;
      hasActivation = true;
      retry.click();
      hasActivation = false;
      assert.deepEqual(downloads, [edited ? 'fr' : 'de']);
      assert.equal(controller.getState().currentBatchUsed, used);
      await settle();
      assert.equal(post.textEl.nextElementSibling?.getAttribute('data-xat-state'), 'translated');
      assert.equal(translations, 2);
      controller.stop();
    });
  }
});

test('the first retry after a download-stage error starts a new download in the click handler', async () => {
  const post = loadPost();
  let activated = false;
  const createActivations: boolean[] = [];
  const warnings: Record<string, unknown>[] = [];
  const offline = buildAdapter({
    availability: async () => createActivations.length === 0 ? 'available' : 'downloadable',
    create: async () => {
      createActivations.push(activated);
      if (createActivations.length === 1) throw new DOMException('Download error', 'OperationError');
      return { translate: async () => '点击后完成下载和翻译' };
    },
  }, { hasUserActivation: () => activated });
  const freeTierTranslator = createFreeTierTranslator({
    translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Missing native translation', 404),
    offlineAdapter: offline,
  });
  const { controller } = makeController(post, { freeTierTranslator, warn: (_, context) => warnings.push(context) });
  controller.start();
  controller.handleArticleVisible(post.article);
  await settle();
  assert.deepEqual(createActivations, [false]);
  assert.deepEqual(warnings, [{
    tweetId: post.tweetId, code: 'CHROME_OFFLINE_ERROR', sourceLanguage: 'en', offlineStage: 'download',
    httpStatus: 404, fallbackFromCode: 'X_NATIVE_UNAVAILABLE',
  }]);
  activated = true;
  find(post.article, 'button[data-xat-retry]').click();
  activated = false;
  assert.deepEqual(createActivations, [false, true]);
  await settle();
  assert.equal(post.textEl.nextElementSibling?.getAttribute('data-xat-state'), 'translated');
  controller.stop();
});

test('offline truncated cache is replaced by a newly translated full post after SPA navigation', async () => {
  const post = loadPost('folded-show-more-button.html');
  const { cache, storage } = makeCache();
  const inputs: string[] = [];
  let creates = 0;
  let destroys = 0;
  const offlineAdapter = buildAdapter({
    availability: async () => 'available',
    create: async () => {
      creates += 1;
      return {
        translate: async (input) => { inputs.push(input); return '完整译文 ' + input; },
        destroy: () => { destroys += 1; },
      };
    },
  });
  const freeTierTranslator = createFreeTierTranslator({
    offlineAdapter,
    translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Missing'),
  });
  const { controller, navigate } = makeController(post, { freeTierTranslator, persistentCache: cache });
  controller.start();
  controller.handleArticleVisible(post.article);
  await settle();
  const key = makeCacheKey(post.tweetId);
  const folded = storage.get(key);
  assert.ok(isValidCacheEntry(folded));
  assert.equal(folded.provider, 'chrome-offline');
  assert.equal(folded.tier, 'free');
  assert.equal(folded.sourceTruncated, true);
  assert.equal(inputs.length, 1);

  const detailArticle = post.article.cloneNode(true) as Element;
  detailArticle.querySelector('[data-xat-root]')?.remove();
  find(detailArticle, '[data-testid="tweet-text-show-more-link"]').remove();
  const fullText = find(detailArticle, '[data-testid="tweetText"]');
  fullText.removeAttribute('data-xat-hidden');
  fullText.style.display = '';
  fullText.textContent = (post.rawText.split(', truncated')[0]) + ', with newly visible details.';
  post.article.replaceWith(detailArticle);
  navigate('/sample_org/status/' + post.tweetId);
  controller.handleArticleVisible(detailArticle);
  await settle();
  assert.equal(creates, 1);
  assert.equal(destroys, 0);
  assert.equal(inputs.length, 2);
  assert.match(inputs[1], /newly visible details/);
  assert.equal(fullText.nextElementSibling?.getAttribute('data-xat-state'), 'translated');
  const full = storage.get(key);
  assert.ok(isValidCacheEntry(full));
  assert.equal(full.provider, 'chrome-offline');
  assert.equal(full.sourceTruncated, false);
  assert.notEqual(full.sourceHash, folded.sourceHash);
  controller.stop();
  assert.equal(destroys, 1);
});

test('queued translation uses the connected remount and its current language', async () => {
  const post = loadPost();
  const blocked = held<void>();
  const requests: FreeTierTranslateRequest[] = [];
  const offline = buildAdapter();
  const { controller } = makeController(post, {
    freeTierTranslator: {
      async translate(request) {
        requests.push(request);
        if (request.tweetId === post.tweetId) await blocked.promise;
        return errResult('CHROME_OFFLINE_UNAVAILABLE', 'Not supported');
      },
      offlinePacks: offline,
      prewarmOffline: offline.prewarm,
      resolveOfflineSourceLanguageSync: offline.resolveSourceLanguageSync,
      stop: offline.stop,
    },
  });
  controller.start();
  const otherTweetId = '1000000000000000012';
  const original = clonePost(post, otherTweetId);
  controller.handleArticleVisible(post.article);
  controller.handleArticleVisible(original.article);
  original.article.remove();
  const remount = clonePost(post, otherTweetId);
  remount.textEl.setAttribute('lang', 'fr');
  controller.handleArticleVisible(remount.article);
  blocked.resolve();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].textEl, remount.textEl);
  assert.equal(requests[1].lang, 'fr');
  controller.stop();
});

test('same-source remounts preserve offline fallback, rendering and both caches', async (t) => {
  for (const remountDuring of ['native', 'offline'] as const) {
    await t.test(remountDuring, async () => {
      const post = loadPost();
      post.textEl.textContent = 'The unchanged text of a virtualized post';
      const { cache, storage, writes } = makeCache();
      const native = held<Result<TranslatedPost>>();
      const chromeTranslation = held<string>();
      const translatedTargets: HTMLElement[] = [];
      const languages: string[] = [];
      let nativeCalls = 0;
      const offline = buildAdapter({
        availability: async ({ sourceLanguage }) => { languages.push(sourceLanguage); return 'available'; },
        create: async () => ({ translate: () => chromeTranslation.promise }),
      });
      const freeTierTranslator = createFreeTierTranslator({
        translateNative: () => { nativeCalls += 1; return native.promise; },
        offlineAdapter: {
          ...offline,
          translate(request, abortSignal) {
            translatedTargets.push(request.textEl);
            return offline.translate(request, abortSignal);
          },
        },
      });
      const { controller } = makeController(post, { freeTierTranslator, persistentCache: cache });
      controller.start();
      controller.handleArticleVisible(post.article);
      await settle();
      assert.equal(nativeCalls, 1);
      if (remountDuring === 'offline') {
        native.resolve(errResult('X_NATIVE_UNAVAILABLE', 'Missing native translation'));
        await settle();
        assert.deepEqual(translatedTargets, [post.textEl]);
      }
      const current = clonePost(post, post.tweetId);
      current.textEl.setAttribute('lang', 'fr');
      post.article.remove();
      controller.handleArticleVisible(current.article);
      if (remountDuring === 'native') {
        native.resolve(errResult('X_NATIVE_UNAVAILABLE', 'Missing native translation'));
        await settle();
        assert.deepEqual(translatedTargets, [current.textEl]);
      }
      assert.deepEqual(languages, [remountDuring === 'native' ? 'fr' : 'en']);
      chromeTranslation.resolve('重挂载后的译文');
      await settle();
      assert.equal(find(current.article, '[data-xat-body]').textContent, '重挂载后的译文');
      assert.equal(post.article.querySelector('[data-xat-state="translated"]'), null);
      const saved = storage.get(makeCacheKey(post.tweetId));
      assert.ok(isValidCacheEntry(saved));
      assert.equal(saved.provider, 'chrome-offline');
      assert.equal(writes.length, 1);
      assert.equal(controller.getState().cacheSize, 1);

      await cache.delete(post.tweetId);
      const hot = clonePost(post, post.tweetId);
      hot.article.querySelector('[data-xat-root]')?.remove();
      current.article.remove();
      controller.handleArticleVisible(hot.article);
      assert.equal(find(hot.article, '[data-xat-body]').textContent, '重挂载后的译文');
      assert.equal(nativeCalls, 1);
      controller.stop();
    });
  }
});

test('the fallback and adapter both validate source identity before reading tweet DOM', async () => {
  const post = loadPost();
  let checks = 0;
  let availabilityCalls = 0;
  const offlineAdapter = buildAdapter({
    availability: async () => { availabilityCalls += 1; return 'available'; },
    create: async () => ({ translate: async (input) => input }),
  });
  const translator = createFreeTierTranslator({
    offlineAdapter,
    translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Not supported'),
  });
  expectError(await translator.translate({ ...post, isSourceCurrent: () => ++checks === 1 }, signal()), 'CANCELLED');
  assert.equal(checks, 2);
  assert.equal(availabilityCalls, 0);
});

test('edits and recycled articles cancel before offline fallback and can never write another post under the old ID', async (t) => {
  for (const mutation of ['recycled', 'edited'] as const) {
    await t.test(mutation, async () => {
      const post = loadPost();
      const native = held<Result<TranslatedPost>>();
      const { cache, writes } = makeCache();
      const warnings: Record<string, unknown>[] = [];
      let translatorProbes = 0;
      const freeTierTranslator = createFreeTierTranslator({
        translateNative: () => native.promise,
        offlineAdapter: buildAdapter({
          availability: async () => { translatorProbes += 1; return 'available'; },
          create: async () => ({ translate: async (input) => input }),
        }),
      });
      const { controller } = makeController(post, { freeTierTranslator, persistentCache: cache, warn: (_, ctx) => warnings.push(ctx) });
      controller.start();
      controller.handleArticleVisible(post.article);
      await settle();
      assert.ok(post.article.querySelector('[data-xat-state="loading"]'));
      if (mutation === 'recycled') {
        find(post.article, 'a[href*="/status/"]').setAttribute('href', '/sample_org/status/1000000000000000888');
      }
      post.textEl.textContent = 'A different body after the native request started';
      native.resolve(errResult('NETWORK_ERROR', 'Native failed'));
      await settle();
      assert.equal(translatorProbes, 0);
      assert.equal(controller.getState().cacheSize, 0);
      assert.deepEqual(writes, []);
      assert.deepEqual(warnings, []);
      assert.equal(post.article.querySelector('[data-xat-root]'), null);
      controller.stop();
    });
  }
});

test('expanding a folded post during fallback or before its frame queues the full translation once', async (t) => {
  for (const changeAt of ['before-cache', 'before-mount'] as const) {
    await t.test(changeAt, async () => {
      const post = loadPost('folded-show-more-button.html');
      const { cache, writes } = makeCache();
      const first = held<string>();
      const requests: string[] = [];
      const frames: Array<() => void> = [];
      const offlineAdapter = buildAdapter({
        availability: async () => 'available',
        create: async () => ({ translate: (input) => {
          requests.push(input);
          return requests.length === 1 ? first.promise : Promise.resolve('完整译文');
        } }),
      });
      const { controller } = makeController(post, {
        freeTierTranslator: createFreeTierTranslator({
          offlineAdapter,
          translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Not supported'),
        }),
        persistentCache: cache,
        scheduleFrame: (frame) => frames.push(frame),
      });
      function flushFrames(): void {
        for (const frame of frames.splice(0)) frame();
      }
      controller.start();
      flushFrames();
      controller.handleArticleVisible(post.article);
      await settle();
      assert.equal(requests.length, 1);
      if (changeAt === 'before-mount') {
        first.resolve('截断译文');
        await settle();
        assert.equal(writes.length, 1);
        assert.equal(frames.length, 1);
      }

      find(post.article, '[data-testid="tweet-text-show-more-link"]').remove();
      const fullBody = post.textEl.cloneNode(false) as HTMLElement;
      fullBody.textContent = 'The same tweet with the full contents of the statement.';
      post.textEl.replaceWith(fullBody);
      if (changeAt === 'before-cache') {
        first.resolve('截断译文');
        await settle();
        assert.deepEqual(writes, []);
        assert.equal(controller.getState().cacheSize, 0);
      }

      flushFrames();
      assert.equal(post.article.querySelector('[data-xat-state="translated"]'), null);
      await settle();
      assert.deepEqual(requests.slice(1), [fullBody.textContent]);
      flushFrames();
      assert.equal(find(post.article, '[data-xat-body]').textContent, '完整译文');
      assert.deepEqual(writes.map((row) => {
        assert.ok(isValidCacheEntry(row));
        return row.sourceTruncated;
      }),
        changeAt === 'before-cache' ? [false] : [true, false]);
      controller.stop();
    });
  }
});

test('a display frame rechecks every target and clears a connected node reused by another post', async () => {
  const post = loadPost();
  const frames: Array<() => void> = [];
  const complete = held<string>();
  const offlineAdapter = buildAdapter({
    availability: async () => 'available',
    create: async () => ({ translate: () => complete.promise }),
  });
  const { controller } = makeController(post, {
    freeTierTranslator: createFreeTierTranslator({
      offlineAdapter,
      translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Not supported'),
    }),
    scheduleFrame: (frame) => frames.push(frame),
  });
  controller.start();
  for (const frame of frames.splice(0)) frame();
  const duplicate = clonePost(post, post.tweetId);
  controller.handleArticleVisible(post.article);
  controller.handleArticleVisible(duplicate.article);
  complete.resolve('译文');
  await settle();
  assert.equal(frames.length, 1);
  find(duplicate.article, 'a[href*="/status/"]').setAttribute('href', '/sample_org/status/1000000000000000888');
  for (const frame of frames.splice(0)) frame();
  assert.ok(post.article.querySelector('[data-xat-state="translated"]'));
  assert.equal(duplicate.article.querySelector('[data-xat-root]'), null);
  controller.stop();
});

test('a compatible full translation beats late truncated offline writes until expiry', async () => {
  const post = loadPost('folded-show-more-button.html');
  post.textEl.textContent = 'A compatible visible prefix of the post';
  const foldedSource = buildSourceFingerprint(
    extractCanonicalSourceText(post.textEl), extractPlainComparableText(post.textEl), true,
  );
  const fullText = 'A compatible visible prefix of the post with the complete statement.';
  const fullSource = buildSourceFingerprint(fullText, fullText, false);
  let now = 1000;
  const { cache, storage } = makeCache(() => now);
  const full: Parameters<typeof cache.set>[0] = {
    tweetId: post.tweetId, ...fullSource, provider: 'chrome-offline', tier: 'free',
    translated: { tweetId: post.tweetId, text: '全文缓存', entities: { urls: [], userMentions: [], hashtags: [] } },
  };
  const folded = { ...full, ...foldedSource, translated: { ...full.translated, text: '截断缓存' } };
  assert.equal(await cache.set(full), 'written');
  assert.equal(await cache.set(folded), 'skipped_full_priority');
  const saved = storage.get(makeCacheKey(post.tweetId));
  assert.ok(isValidCacheEntry(saved));
  assert.equal(saved.sourceTruncated, false);
  assert.equal(saved.translated.text, '全文缓存');

  const { controller } = makeController(post, { persistentCache: cache, now: () => now });
  controller.start();
  controller.handleArticleVisible(post.article);
  await settle();
  assert.equal(find(post.article, '[data-xat-body]').textContent, '全文缓存');
  const remount = clonePost(post, post.tweetId);
  remount.article.querySelector('[data-xat-root]')?.remove();
  controller.handleArticleVisible(remount.article);
  assert.equal(find(remount.article, '[data-xat-body]').textContent, '全文缓存');
  controller.stop();

  now += CACHE_TTL_MS;
  assert.equal(await cache.set(folded), 'written');
  assert.equal(await cache.set(full), 'written');
  assert.equal(await cache.set({ ...folded, provider: 'x-native' }), 'written');
});

test('a preferred persistent translation upgrades a folded retry and the hot cache', async (t) => {
  for (const scenario of [
    { tier: 'free', outcome: 'skipped_full_priority', display: 'after first frame' },
    { tier: 'llm', outcome: 'skipped_llm_priority', display: 'before first frame' },
    { tier: 'free', outcome: 'skipped_full_priority', display: 'original selected' },
  ] as const) {
    await t.test(scenario.outcome + ', ' + scenario.display, async () => {
      const post = loadPost('folded-show-more-button.html');
      post.textEl.textContent = 'A compatible visible prefix of the post';
      const fullText = post.textEl.textContent + ' with its full statement.';
      const fullSource = buildSourceFingerprint(fullText, fullText, false);
      const { cache } = makeCache();
      const allowPreferredRead = held<void>();
      const outcomes: Array<Awaited<ReturnType<typeof cache.set>>> = [];
      let preferredReads = 0;
      const persistentCache: typeof cache = {
        ...cache,
        async set(entry) {
          const outcome = await cache.set(entry);
          outcomes.push(outcome);
          return outcome;
        },
        async get(tweetId, source) {
          if (outcomes.length > 0) {
            preferredReads += 1;
            await allowPreferredRead.promise;
          }
          return cache.get(tweetId, source);
        },
      };
      let activated = false;
      const offline = buildAdapter({
        availability: async () => 'downloadable',
        create: async () => {
          assert.equal(activated, true);
          return { translate: async () => '截断译文' };
        },
      }, { hasUserActivation: () => activated });
      const frames: Array<() => void> = [];
      const { controller } = makeController(post, {
        persistentCache,
        scheduleFrame: (frame) => frames.push(frame),
        freeTierTranslator: createFreeTierTranslator({
          translateNative: async () => errResult('X_NATIVE_UNAVAILABLE', 'Missing native translation'),
          offlineAdapter: offline,
        }),
      });
      function flushFrames(): void {
        for (const frame of frames.splice(0)) frame();
      }
      controller.start();
      flushFrames();
      controller.handleArticleVisible(post.article);
      await settle();
      flushFrames();
      assert.ok(post.article.querySelector('[data-xat-state="failed"]'));
      assert.equal(await cache.set({
        tweetId: post.tweetId, ...fullSource, tier: scenario.tier,
        provider: scenario.tier === 'llm' ? 'openai' : 'chrome-offline',
        translated: { tweetId: post.tweetId, text: '优先全文译文', entities: { urls: [], userMentions: [], hashtags: [] } },
      }), 'written');

      activated = true;
      find(post.article, 'button[data-xat-retry]').click();
      activated = false;
      await settle();
      assert.deepEqual(outcomes, [scenario.outcome]);
      assert.equal(preferredReads, 1);
      if (scenario.display !== 'before first frame') {
        flushFrames();
        assert.equal(find(post.article, '[data-xat-body]').textContent, '截断译文');
        if (scenario.display === 'original selected') find(post.article, '[data-xat-toggle]').click();
      }

      allowPreferredRead.resolve();
      await settle();
      flushFrames();
      const body = find(post.article, '[data-xat-body]');
      if (scenario.display === 'original selected') {
        assert.equal(body.textContent, '截断译文');
        assert.equal(body.style.display, 'none');
        assert.notEqual(post.textEl.style.display, 'none');
      } else {
        assert.equal(body.textContent, '优先全文译文');
        assert.equal(post.textEl.style.display, 'none');
      }

      await cache.delete(post.tweetId);
      const remount = clonePost(post, post.tweetId);
      remount.article.querySelector('[data-xat-root]')?.remove();
      controller.handleArticleVisible(remount.article);
      flushFrames();
      assert.equal(find(remount.article, '[data-xat-body]').textContent, '优先全文译文');
      assert.equal(preferredReads, 1);
      controller.stop();
    });
  }
});

test('failed offline translation retains the native error code and prefers the offline HTTP status', async () => {
  const post = loadPost();
  const base = buildAdapter();
  const free = createFreeTierTranslator({
    translateNative: async () => errResult('X_NATIVE_RATE_LIMITED', 'Secret from X', 429),
    offlineAdapter: {
      ...base,
      translate: async () => errResult('CHROME_OFFLINE_ERROR', 'Offline error', 503, 'en'),
    },
  });
  assert.deepEqual(await free.translate(post, signal()), {
    ok: false,
    error: {
      code: 'CHROME_OFFLINE_ERROR', message: 'Offline error', sourceLanguage: 'en',
      httpStatus: 503, fallbackFromCode: 'X_NATIVE_RATE_LIMITED',
    },
  });
});

test('double failure keeps the original and manual retry with no third-party or model fetch', async (t) => {
  const post = loadPost();
  const requests: string[] = [];
  const warn: Record<string, unknown>[] = [];
  const original = post.textEl.innerHTML;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requests.push(String(input));
    return new Response(null, { status: 404 });
  });
  const freeTierTranslator = createFreeTierTranslator({
    offlineAdapter: buildAdapter(undefined, { getTranslatorCtor: () => null }),
    translateNative: (id, abortSignal) => translateWithXNative(id, abortSignal, { getCookie: () => 'ct0=TEST' }),
  });
  const { controller } = makeController(post, { freeTierTranslator, warn: (_, context) => warn.push(context) });
  controller.start();
  controller.handleArticleVisible(post.article);
  await settle();
  assert.equal(post.textEl.innerHTML, original);
  assert.notEqual(post.textEl.style.display, 'none');
  assert.equal(find(post.article, '[data-xat-status="failed"]').textContent, '离线翻译暂不可用');
  assert.equal(find(post.article, '[data-xat-retry]').textContent, '重试');
  find(post.article, '[data-xat-retry]').click();
  await settle();
  assert.equal(post.textEl.innerHTML, original);
  assert.deepEqual(requests, Array(2).fill('https://api.x.com/2/grok/translation.json'));
  assert.deepEqual(warn, Array(2).fill({
    tweetId: post.tweetId, code: 'CHROME_OFFLINE_UNAVAILABLE', sourceLanguage: 'en',
    httpStatus: 404, fallbackFromCode: 'X_NATIVE_UNAVAILABLE',
  }));
  assert.equal(post.article.querySelector('[data-xat-state="translated"]'), null);
  controller.stop();
});

function registerAction(deps: BackgroundDeps) {
  const clicks: Array<(tab: { id?: number; url?: string }) => void> = [];
  registerBackgroundListeners({
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      getURL(path) {
        assert.equal(path, 'popup/popup.html');
        return popupUrl;
      },
    },
    action: { onClicked: { addListener: (listener) => clicks.push(listener) } },
    ...deps,
  });
  assert.equal(clicks.length, 1);
  return clicks[0];
}

test('action toggles supported X and Twitter tabs, including tabs with undisclosed URLs', async () => {
  for (const url of ['https://x.com', 'HTTPS://X.COM/home', 'https://twitter.com?ref=x', 'https://x.com#section']) {
    assert.equal(isSupportedXUrl(url), true);
  }
  for (const url of [undefined, 'https://x.com.evil.test/', 'https://twitter.com:8443/', 'http://x.com/', 'https://example.com/x.com']) {
    assert.equal(isSupportedXUrl(url), false);
  }
  const received: Array<[number, string]> = [];
  let fallbacks = 0;
  const click = registerAction({
    tabs: {
      async sendMessage(id, message) {
        received.push([id, message.type]);
        return { ok: true, open: id !== 2 };
      },
    },
    windows: {
      create: async () => { fallbacks += 1; return { id: 99 }; },
      getCurrent: async () => ({}),
      update: async () => ({}),
    },
  });
  click({ id: 1, url: 'https://x.com/home' });
  click({ id: 2, url: 'https://twitter.com/home' });
  click({ id: 3 });
  await settle();
  assert.deepEqual(received, [[1, 'TOGGLE_SETTINGS_PANEL'], [2, 'TOGGLE_SETTINGS_PANEL'], [3, 'TOGGLE_SETTINGS_PANEL']]);
  assert.equal(fallbacks, 0);
});

test('non-X fallback creates one centered popup on concurrent clicks and forgets closed windows', async () => {
  const created: Array<{ left?: number; top?: number }> = [];
  const focused: Array<{ id: number; focused: boolean; state?: string }> = [];
  const removals: Array<(id: number) => void> = [];
  const opening = held<{ id: number }>();
  let minimized = false;
  const click = registerAction({
    tabs: { sendMessage: async () => assert.fail('Known non-X tab must not receive a message') },
    windows: {
      create: (options) => {
        created.push(options);
        return created.length === 1 ? opening.promise : Promise.resolve({ id: 92 });
      },
      getCurrent: async () => ({ left: -600, top: -400, width: 900, height: 701 }),
      getAll: async () => minimized ? [{ id: 91, state: 'minimized' }] : [],
      update: async (id, options) => { focused.push({ id, ...options }); return { id }; },
      onRemoved: { addListener: (listener) => removals.push(listener) },
    },
  });
  const outsideX = { id: 4, url: 'https://example.com/' };
  click(outsideX);
  click(outsideX);
  click(outsideX);
  await settle();
  assert.deepEqual(created, [{ url: popupUrl, type: 'popup', left: -344, top: -299, width: 388, height: 500, focused: true }]);
  opening.resolve({ id: 91 });
  await settle();

  minimized = true;
  click(outsideX);
  await settle();
  assert.deepEqual(focused, [{ id: 91, focused: true, state: 'normal' }]);
  minimized = false;
  assert.equal(removals.length, 1);
  removals[0](91);
  click(outsideX);
  await settle();
  assert.equal(created.length, 2);
});

test('action rediscovers a popup, recovers after message and focus errors, and skips invalid coordinates', async () => {
  const requests: Array<{ id: number; options: { focused: boolean; state?: string } }> = [];
  const created: Array<{ left?: number; top?: number }> = [];
  const warn: Record<string, unknown>[] = [];
  const click = registerAction({
    tabs: { async sendMessage() { throw new TypeError('SECRET_CONTENT'); } },
    windows: {
      getAll: async (options) => {
        assert.deepEqual(options, { populate: true, windowTypes: ['popup'] });
        return [
          { id: 75, tabs: [{ url: 'chrome-extension://different/popup/popup.html' }] },
          { id: 76, state: 'minimized', tabs: [{ url: popupUrl }] },
        ];
      },
      update: async (id, options) => {
        requests.push({ id, options });
        if (requests.length === 2) throw new RangeError('SECRET_FOCUS');
        return { id };
      },
      create: async (options) => { created.push(options); return { id: 77 }; },
      getCurrent: async () => ({ left: 3, top: 4, width: NaN, height: 800 }),
    },
    warn: (_, context) => warn.push(context),
  });
  click({ id: 2, url: 'https://x.com/home' });
  await settle();
  assert.deepEqual(requests, [{ id: 76, options: { focused: true, state: 'normal' } }]);
  assert.equal(created.length, 0);
  click({ url: 'https://example.com/' });
  await settle();
  assert.deepEqual(created, [{ url: popupUrl, type: 'popup', width: 388, height: 500, focused: true }]);
  assert.deepEqual(warn, [
    { operation: 'toggle_settings_panel', errorName: 'TypeError' },
    { operation: 'focus_settings_window', errorName: 'RangeError' },
  ]);
});

test('settings message and open card survive stop and use the same language pack controller', async () => {
  const post = loadPost();
  const host = post.doc.createElement('div');
  const offlineAdapter = buildAdapter();
  const translator = createFreeTierTranslator({ offlineAdapter });
  let opens = 0;
  let stops = 0;
  const received: ContentCommandResponse[] = [];
  type Listener = Parameters<NonNullable<ContentControllerDeps['addRuntimeMessageListener']>>[0];
  const listeners: Listener[] = [];
  const { controller } = makeController(post, {
    freeTierTranslator: { ...translator, stop() { stops += 1; translator.stop(); } },
    addRuntimeMessageListener: (listener) => listeners.push(listener),
    createSettingsModal(packs) {
      assert.equal(packs, offlineAdapter);
      opens += 1;
      const open = () => { post.doc.body.append(host); };
      const close = () => { host.remove(); };
      return {
        open, close, dispose: () => assert.fail('stop must not dispose settings'),
        isOpen: () => host.isConnected,
        toggle() { if (host.isConnected) close(); else open(); return host.isConnected; },
      };
    },
  });
  await controller.bootstrap();
  assert.equal(listeners.length, 1);
  assert.equal(controller.getOfflinePackController(), offlineAdapter);
  const send = (message: unknown) => listeners[0](message, {}, (response) => received.push(response));
  send({ type: 'IGNORED' });
  send({ type: 'TOGGLE_SETTINGS_PANEL' });
  assert.equal(host.isConnected, true);
  controller.stop();
  assert.equal(stops, 1);
  assert.equal(host.isConnected, true);
  send({ type: 'TOGGLE_SETTINGS_PANEL' });
  assert.equal(host.isConnected, false);
  send({ type: 'TOGGLE_SETTINGS_PANEL' });
  assert.equal(host.isConnected, true);
  assert.deepEqual(received, [{ ok: true, open: true }, { ok: true, open: false }, { ok: true, open: true }]);
  assert.equal(opens, 1);
});
