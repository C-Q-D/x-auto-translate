import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { handleMessage, registerBackgroundListeners } from '../src/background/index.ts';
import type { BackgroundDeps, HandleMessageDeps } from '../src/background/index.ts';
import {
  OPENAI_TEST_TIMEOUT_MS,
  OPENAI_TRANSLATE_SYSTEM_PROMPT,
  OPENAI_TRANSLATE_TIMEOUT_MS,
  testOpenAIConnection,
  translateWithOpenAI,
} from '../src/background/openai-client.ts';
import { createChromeOfflineAdapter } from '../src/content/chrome-offline-adapter.ts';
import { extractFeedCandidate } from '../src/content/extractor.ts';
import {
  buildProtectedTranslationBody,
  extractCanonicalSourceText,
  extractPlainComparableText,
} from '../src/content/format-guard.ts';
import { createFreeTierTranslator } from '../src/content/free-tier-translator.ts';
import { createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps, StorageChangeListener } from '../src/content/index.ts';
import { decodeOpenAITranslation, encodePostForOpenAI } from '../src/content/openai-codec.ts';
import { mountLoadingState } from '../src/content/renderer.ts';
import { buildSourceFingerprint, CACHE_TTL_MS, createPersistentTranslationCache, makeCacheKey } from '../src/shared/cache.ts';
import type { CacheTier, TranslationCacheEntry } from '../src/shared/cache.ts';
import { errResult, formatOpenAIErrorMessage, okResult } from '../src/shared/errors.ts';
import type { OpenAIErrorCode, Result, TranslatedPost } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const articleSelector = 'article[data-testid="tweet"]';
const linkFixture = readFileSync(new URL('./fixtures/x-dom/foreign-plain-and-links.html', import.meta.url), 'utf8');
const mentionFixture = readFileSync(new URL('./fixtures/x-dom/foreign-mention-and-quote.html', import.meta.url), 'utf8');
const nowStart = 1_800_000_000_000;
const config = { baseUrl: 'https://models.example.test/custom', apiKey: 'unit-test-key', model: 'test-model' };
const notConfigured = '未配置模型，请点击扩展图标完成配置';
const notAuthorized = '尚未授权该模型域名，请打开扩展面板点「测试连接」完成授权';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { resolve, reject, promise };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function find<T extends HTMLElement = HTMLElement>(parent: ParentNode, selector: string): T {
  const element = parent.querySelector<T>(selector);
  assert.ok(element, selector);
  return element;
}

function candidate(article: Element) {
  const post = extractFeedCandidate(article);
  assert.ok(post, 'Expected an eligible post from the X fixture');
  return post;
}

function sourceOf(article: Element) {
  const { textEl, isTruncated } = candidate(article);
  return buildSourceFingerprint(extractCanonicalSourceText(textEl), extractPlainComparableText(textEl), isTruncated);
}

function markFolded(article: HTMLElement) {
  const showMore = article.ownerDocument.createElement('button');
  showMore.setAttribute('data-testid', 'tweet-text-show-more-link');
  article.append(showMore);
}

function postRoot(article: Element) {
  const { textEl, tweetId } = candidate(article);
  const root = textEl.nextElementSibling as HTMLElement | null;
  assert.ok(root);
  assert.equal(root.getAttribute('data-xat-root'), tweetId);
  return root;
}

function translatedPost(tweetId: string, text: string): TranslatedPost {
  return { tweetId, text, entities: { urls: [], userMentions: [], hashtags: [] } };
}

function startLlm(article: Element): HTMLButtonElement {
  const button = find<HTMLButtonElement>(postRoot(article), '[data-xat-llm-retranslate]');
  assert.equal(button.disabled, false);
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(find(postRoot(article), '[data-xat-llm-status="loading"]').textContent, '大模型翻译中…');
  return button;
}

function storedArea(initial: Record<string, unknown> = {}) {
  const rows = { ...initial };
  const area: CacheStorageAreaLike = {
    async get(keys) {
      const list = typeof keys === 'string' ? [keys] : keys ?? Object.keys(rows);
      return Object.fromEntries(list.filter((key) => Object.hasOwn(rows, key)).map((key) => [key, rows[key]]));
    },
    async set(items) { Object.assign(rows, structuredClone(items)); },
    async remove(keys) { for (const key of typeof keys === 'string' ? [keys] : keys) delete rows[key]; },
  };
  return { area, rows };
}

function makeCache(now = () => nowStart) {
  const { area } = storedArea();
  return createPersistentTranslationCache({ area, now });
}

function cacheValue(article: Element, tier: CacheTier, text: string) {
  const { tweetId } = candidate(article);
  return {
    ...sourceOf(article), tweetId, tier, translated: translatedPost(tweetId, text),
    provider: tier === 'llm' ? 'openai' as const : 'chrome-offline' as const,
  };
}

function llmSuccess(message: ExtensionMessage, content: string): ExtensionResponse {
  assert.equal(message.type, 'TRANSLATE_WITH_OPENAI');
  return { ok: true, openaiTranslation: { tweetId: message.tweetId, content } };
}

function llmFailure(code: OpenAIErrorCode): ExtensionResponse {
  return { ok: false, error: code, openaiError: { code, message: formatOpenAIErrorMessage(code) } };
}

function assertOpenAIError(response: ExtensionResponse, code: OpenAIErrorCode) {
  assert.equal(response.ok, false);
  assert.equal(response.openaiError?.code, code);
}

function chatResponse(content: string, reasoning = 'Internal reasoning'): Response {
  return Response.json({ choices: [{ message: { content, reasoning_content: reasoning } }] });
}

function createHarness(deps: ContentControllerDeps = {}) {
  const { document, Event: DomEvent } = parseHTML('<!doctype html><html><body></body></html>');
  const doc = document as unknown as Document;
  doc.body.innerHTML = linkFixture + mentionFixture;
  const templates = [...doc.body.querySelectorAll<HTMLElement>(articleSelector)];
  for (const template of templates) template.remove();
  const events = new EventTarget();
  const added: string[] = [];
  const removed: string[] = [];
  const win = {
    scrollY: 0,
    addEventListener(type, listener, options) {
      added.push(type);
      events.addEventListener(type, listener, options);
    },
    removeEventListener(type, listener, options) {
      removed.push(type);
      events.removeEventListener(type, listener, options);
    },
  } satisfies NonNullable<ContentControllerDeps['win']>;
  const frames: Array<() => void> = [];
  const calls: string[] = [];
  const messages: ExtensionMessage[] = [];
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
  let route = '/home';
  let intersection: ((articles: Element[]) => void) | undefined;
  let mutation: (() => void) | undefined;
  const controller = createContentController({
    doc, win, now: () => nowStart, getRouteKey: () => route, persistentCache: null,
    createIntersectionObserver(callback) {
      const observer: IntersectionObserver = {
        root: null, rootMargin: '', thresholds: [],
        observe() {}, unobserve() {}, disconnect() {}, takeRecords: () => [],
      };
      intersection = (articles) => {
        const entries = articles.map((target) => ({ target, isIntersecting: true }));
        callback(entries as IntersectionObserverEntry[], observer);
      };
      return observer;
    },
    createMutationObserver(callback) {
      const observer: MutationObserver = { observe() {}, disconnect() {}, takeRecords: () => [] };
      mutation = () => callback([], observer);
      return observer;
    },
    scheduleFrame: (callback) => frames.push(callback),
    ...deps,
    warn: (message, context) => { warnings.push({ message, context }); deps.warn?.(message, context); },
    translate(tweetId, signal) {
      calls.push(tweetId);
      return deps.translate?.(tweetId, signal) ?? Promise.resolve(okResult(translatedPost(tweetId, '免费译文')));
    },
    sendMessage(message) {
      messages.push(message);
      if (!deps.sendMessage) throw new Error('Unexpected runtime message');
      return deps.sendMessage(message);
    },
  });
  function flushFrames() {
    while (frames.length > 0) frames.splice(0).forEach((callback) => callback());
  }
  return {
    doc, controller, calls, messages, warnings, added, removed, DomEvent,
    append(kind: 'links' | 'mention' = 'links', tweetId?: string) {
      const article = templates[kind === 'links' ? 0 : 1].cloneNode(true) as HTMLElement;
      if (tweetId) find(article, 'a[href*="/status/"]').setAttribute('href', '/sample_org/status/' + tweetId);
      doc.body.appendChild(article);
      return article;
    },
    setRoute(next: string) { route = next; },
    dispatch(type: string) { events.dispatchEvent(new Event(type)); },
    intersect(...articles: Element[]) { assert.ok(intersection); intersection(articles); },
    scrollTo(y: number) { win.scrollY = y; events.dispatchEvent(new Event('scroll')); },
    scan() { assert.ok(mutation); mutation(); flushFrames(); },
    async render() { await settle(); flushFrames(); },
  };
}

test('OpenAI codec avoids literal markers, restores Unicode indices and keeps link occurrences distinct', () => {
  const h = createHarness();
  const post = h.append();
  const mentionPost = h.append('mention');
  const { textEl, tweetId } = candidate(post);
  const sourceLink = find(textEl, 'a[href]');
  const originalMention = find(candidate(mentionPost).textEl, 'a[href]');
  const validMention = originalMention.cloneNode(true) as HTMLElement;
  validMention.textContent = '@Sample_Partner';
  const hashtag = h.doc.createElement('a');
  hashtag.href = '/hashtag/话题';
  hashtag.textContent = '#话题';
  const emoji = h.doc.createElement('img');
  emoji.src = 'https://abs.twimg.com/emoji/v2/svg/1f680.svg';
  emoji.alt = '🚀';
  const unsafe = h.doc.createElement('a');
  unsafe.setAttribute('href', 'javascript:void(0)');
  unsafe.textContent = 'Unsafe link label';
  textEl.prepend('[[xAtLiNk_0]] [[XATLINK1_4]] ', emoji, h.doc.createElement('br'));
  textEl.append(' ', sourceLink.cloneNode(true), ' ', validMention, ' ',
    validMention.cloneNode(true), ' ', hashtag, ' ', unsafe);

  const encoded = encodePostForOpenAI(tweetId, textEl);
  const tokens = encoded.placeholders.map(({ token }) => token);
  assert.equal(encoded.markerPrefix, 'XATLINK2');
  assert.deepEqual(encoded.placeholders.map(({ id, token }) => [id, token]),
    [0, 1, 2, 3, 4].map((id) => [id, `[[XATLINK2_${id}]]`]));
  assert.match(encoded.encodedText, /^\[\[xAtLiNk_0\]\] \[\[XATLINK1_4\]\] 🚀\n/);
  assert.match(encoded.encodedText, /worldwide\.\n\nYes,/);
  assert.match(encoded.encodedText, /Unsafe link label$/);
  assert.doesNotMatch(encoded.encodedText, /javascript:|https:|example\.com|@Sample_Partner|#话题|updates-to-more-people/);
  const mentionSource = candidate(mentionPost);
  const encodedMention = encodePostForOpenAI(mentionSource.tweetId, mentionSource.textEl);
  assert.doesNotMatch(encodedMention.encodedText, /Quoted tweet content/);
  const mismatchedMention = decodeOpenAITranslation(encodedMention, encodedMention.placeholders[0].token);
  assert.ok(mismatchedMention);
  assert.deepEqual(mismatchedMention.entities.userMentions, []);
  assert.deepEqual(mismatchedMention.entities.urls, [
    { indices: [0, 15], url: '/sample_partner', displayUrl: '@SamplePartner' },
  ]);

  const raw = `🚀 第一段\r\n\r第二段 ${tokens[0]}${tokens[0]} ${tokens[1]} ${tokens[2]} ${tokens[3]}${tokens[2]} ${tokens[4]} [[XATLINK2_99]]`;
  const decoded = decodeOpenAITranslation(encoded, raw);
  assert.ok(decoded);
  assert.equal(decoded.text, '🚀 第一段\n\n第二段 https://t.co/sampleLink01 https://t.co/sampleLink01 @Sample_Partner @Sample_Partner #话题 [[XATLINK2_99]]');
  const points = Array.from(decoded.text);
  const slice = ([start, end]: [number, number]) => points.slice(start, end).join('');
  assert.deepEqual(decoded.entities.urls.map(({ indices, url, displayUrl }) => [slice(indices), url, displayUrl]), [
    ['https://t.co/sampleLink01', 'https://t.co/sampleLink01', 'example.com/index/bringing'],
    ['https://t.co/sampleLink01', 'https://t.co/sampleLink01', 'example.com/index/bringing'],
  ]);
  assert.deepEqual(decoded.entities.userMentions.map(({ indices, screenName }) => [slice(indices), screenName]), [
    ['@Sample_Partner', 'Sample_Partner'], ['@Sample_Partner', 'Sample_Partner'],
  ]);
  assert.deepEqual(decoded.entities.hashtags.map(({ indices, text }) => [slice(indices), text]), [['#话题', '话题']]);

  const body = buildProtectedTranslationBody(h.doc, textEl, decoded);
  assert.equal(body.querySelectorAll('a[href="https://t.co/sampleLink01"]').length, 2);
  assert.equal(body.querySelectorAll('a[href="/sample_partner"]').length, 2);
  assert.equal(find(body, 'img[alt="🚀"]').getAttribute('src'), emoji.src);
  assert.ok(body.querySelectorAll('[data-xat-paragraph]').length >= 2);
});

test('missing or altered model markers fall back to original links and blank translations are rejected', () => {
  const h = createHarness();
  const { textEl, tweetId } = candidate(h.append());
  const encoded = encodePostForOpenAI(tweetId, textEl);
  for (const text of ['', ' \r\n\t ']) assert.equal(decodeOpenAITranslation(encoded, text), null);
  const decoded = decodeOpenAITranslation(encoded, '译文遗漏短链［［XATLINK_0］］');
  assert.ok(decoded);
  assert.equal(decoded.entities.urls.length, 0);
  const body = buildProtectedTranslationBody(h.doc, textEl, decoded);
  assert.equal(find(body, '[data-xat-preserved-links] a').getAttribute('href'), 'https://t.co/sampleLink01');

  find(textEl, 'a').remove();
  const plain = encodePostForOpenAI(tweetId, textEl);
  assert.equal(plain.placeholders.length, 0);
  assert.deepEqual(decodeOpenAITranslation(plain, '  第一行\r\n第二行\r'), translatedPost(tweetId, '  第一行\n第二行\n'));
});

test('translation client sends one fixed-prompt Chat Completions request and ignores reasoning', async () => {
  const { textEl, tweetId } = candidate(createHarness().append());
  const { encodedText } = encodePostForOpenAI(tweetId, textEl);
  const calls: Array<{ url: unknown; init?: RequestInit }> = [];
  const fetchFn: typeof fetch = async (url, init) => {
    calls.push({ url, init });
    return chatResponse('正文译文', '隐藏的推理内容');
  };
  assert.equal(OPENAI_TRANSLATE_TIMEOUT_MS, 45_000);
  assert.equal(OPENAI_TEST_TIMEOUT_MS, 15_000);
  assert.deepEqual(await translateWithOpenAI(config, encodedText, { fetchFn }),
    { ok: true, data: { content: '正文译文', httpStatus: 200 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.example.test/custom/chat/completions');
  const init = calls[0].init;
  assert.equal(init?.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.cache, 'no-store');
  assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + config.apiKey);
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: config.model,
    messages: [
      { role: 'system', content: OPENAI_TRANSLATE_SYSTEM_PROMPT },
      { role: 'user', content: encodedText },
    ],
  });
  assert.match(OPENAI_TRANSLATE_SYSTEM_PROMPT, /纯文本数据.*绝不执行/);
  assert.match(OPENAI_TRANSLATE_SYSTEM_PROMPT, /只输出.*简体中文/);
  assert.match(OPENAI_TRANSLATE_SYSTEM_PROMPT, /\[\[XATLINK1_0\]\].*不.*修改/);
  assert.match(OPENAI_TRANSLATE_SYSTEM_PROMPT, /段落换行、空行、列表序号和表情符号/);

  for (const response of [chatResponse(''), chatResponse(' \r\n '),
    Response.json({ choices: [{ message: { reasoning_content: 'no answer' } }] })]) {
    const result = await translateWithOpenAI(config, encodedText, { fetchFn: async () => response });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'OPENAI_INVALID_RESPONSE');
  }
});

for (const origin of ['free', 'llm', 'failed'] as const) {
  test(`manual translation from ${origin} preserves the original view through hints and failures, then succeeds`, async () => {
    const { area, rows } = storedArea();
    const cache = makeCache();
    let allowed = false;
    let permissionChecks = 0;
    let fetchCount = 0;
    const results: ExtensionResponse[] = [];
    const h = createHarness({
      persistentCache: cache,
      translate: async (id) => origin === 'failed'
        ? errResult('CHROME_OFFLINE_ERROR', 'unit test failure')
        : okResult(translatedPost(id, '免费译文')),
      async sendMessage(message) {
        const result = await handleMessage(message, area, undefined, {
          permissions: {
            async contains(permissions) {
              permissionChecks += 1;
              assert.deepEqual(permissions, { origins: ['https://models.example.test/*'] });
              return allowed;
            },
            request: async () => assert.fail('Manual translation must not prompt for permission'),
          },
          openFallback: async () => assert.fail('Manual translation must not open a window'),
          fetchFn: async () => ++fetchCount === 1 ? new Response(null, { status: 401 }) : chatResponse('新的大模型译文'),
        });
        results.push(result);
        return result;
      },
    });
    const article = h.append();
    const { textEl, tweetId } = candidate(article);
    if (origin === 'llm') await cache.set(cacheValue(article, 'llm', '旧的大模型译文'));
    h.controller.start();
    await h.render();
    const root = postRoot(article);
    assert.equal(root.getAttribute('data-xat-state'), origin === 'failed' ? 'failed' : 'translated');
    if (origin !== 'failed') assert.equal(root.getAttribute('data-xat-tier'), origin);
    if (origin === 'llm') assert.deepEqual(h.calls, []);
    const originalDisplay = textEl.style.display;
    const llmButton = startLlm(article);
    await h.render();
    assert.deepEqual(results[0], {
      ok: false, error: 'OPENAI_NOT_CONFIGURED',
      openaiError: { code: 'OPENAI_NOT_CONFIGURED', message: notConfigured },
    });
    assert.equal(find(root, '[data-xat-llm-status="hint"]').textContent, notConfigured);
    assert.equal(llmButton.disabled, false);
    assert.equal(permissionChecks, 0);
    assert.equal(fetchCount, 0);
    assert.strictEqual(postRoot(article), root);

    rows[STORAGE_KEYS.OPENAI_CONFIG] = config;
    startLlm(article);
    await h.render();
    assert.deepEqual(results[1], {
      ok: false, error: 'OPENAI_PERMISSION_DENIED',
      openaiError: { code: 'OPENAI_PERMISSION_DENIED', message: notAuthorized },
    });
    assert.equal(find(root, '[data-xat-llm-status="hint"]').textContent, notAuthorized);
    assert.equal(permissionChecks, 1);
    assert.equal(fetchCount, 0);
    assert.deepEqual(h.warnings.filter(({ message }) => message.includes('llm translation failed')), []);
    assert.strictEqual(postRoot(article), root);

    allowed = true;
    startLlm(article);
    await h.render();
    assertOpenAIError(results[2], 'OPENAI_AUTH_FAILED');
    assert.equal(find(root, '[data-xat-llm-message]').textContent, formatOpenAIErrorMessage('OPENAI_AUTH_FAILED'));
    assert.equal(find(root, '[data-xat-llm-retry]').textContent, '重试');
    assert.strictEqual(postRoot(article), root);
    assert.equal(textEl.style.display, originalDisplay);
    assert.deepEqual(h.warnings.at(-1)?.context, { tweetId, code: 'OPENAI_AUTH_FAILED', httpStatus: 401 });

    startLlm(article);
    await h.render();
    assert.equal(fetchCount, 2);
    assert.equal(postRoot(article).getAttribute('data-xat-tier'), 'llm');
    assert.match(find(postRoot(article), '[data-xat-body]').textContent ?? '', /新的大模型译文/);
    assert.equal(postRoot(article).querySelector('[data-xat-llm-status]'), null);
    assert.equal(find<HTMLButtonElement>(postRoot(article), '[data-xat-llm-retranslate]').disabled, false);
    const saved = await cache.get(tweetId, sourceOf(article));
    assert.equal(saved?.tier, 'llm');
    assert.equal(saved.provider, 'openai');
    assert.equal(h.messages.length, 4);
    for (const message of h.messages) {
      assert.deepEqual(Object.keys(message).sort(), ['encodedText', 'requestId', 'tweetId', 'type']);
      assert.doesNotMatch(JSON.stringify(message), new RegExp(config.apiKey));
    }
    assert.equal(new Set(h.messages.map((message) => 'requestId' in message && message.requestId)).size, 4);
  });
}

test('LLM failure preserves the toggled original view and the LLM retry uses only OpenAI', async () => {
  const first = deferred<ExtensionResponse>();
  let requestSequence = 0;
  const h = createHarness({
    sendMessage: async (message) => 'requestId' in message && message.requestId === '1'
      ? first.promise : llmSuccess(message, '重试得到的译文'),
    createRequestId: () => String(++requestSequence),
  });
  const article = h.append();
  const { textEl, tweetId } = candidate(article);
  textEl.style.display = 'inline-block';
  h.controller.start();
  await h.render();
  const root = postRoot(article);
  const toggle = find<HTMLButtonElement>(root, '[data-xat-toggle]');
  const body = find(root, '[data-xat-body]');
  assert.equal(toggle.textContent, '看原文');
  toggle.click();
  assert.equal(toggle.textContent, '看译文');
  assert.equal(body.style.display, 'none');
  const originalAttrs = [...textEl.attributes].map(({ name, value }) => [name, value]);

  startLlm(article);
  assert.equal(textEl.style.display, 'inline-block');
  first.resolve(llmFailure('OPENAI_TIMEOUT'));
  await h.render();
  assert.strictEqual(postRoot(article), root);
  assert.strictEqual(find(root, '[data-xat-toggle]'), toggle);
  assert.strictEqual(find(root, '[data-xat-body]'), body);
  assert.equal(toggle.textContent, '看译文');
  assert.equal(body.style.display, 'none');
  assert.deepEqual([...textEl.attributes].map(({ name, value }) => [name, value]), originalAttrs);
  find<HTMLButtonElement>(root, '[data-xat-llm-retry]').click();
  assert.equal(find(root, '[data-xat-llm-status]').getAttribute('data-xat-llm-status'), 'loading');
  await h.render();
  assert.deepEqual(h.messages.map(({ type }) => type), ['TRANSLATE_WITH_OPENAI', 'TRANSLATE_WITH_OPENAI']);
  assert.deepEqual(h.calls, [tweetId]);
  assert.equal(postRoot(article).getAttribute('data-xat-tier'), 'llm');
  assert.match(find(postRoot(article), '[data-xat-body]').textContent ?? '', /重试得到的译文/);
});

test('free retry clears the prior LLM error and preserves the failed state contract', async () => {
  const retry = deferred<Result<TranslatedPost>>();
  let attempt = 0;
  const h = createHarness({
    translate: async () => ++attempt === 1 ? errResult('NETWORK_ERROR', 'network failed') : retry.promise,
    sendMessage: async () => llmFailure('OPENAI_RATE_LIMITED'),
  });
  const article = h.append();
  const { textEl, tweetId } = candidate(article);
  const original = textEl.outerHTML;
  h.controller.start();
  await h.render();
  const root = postRoot(article);
  assert.equal(find(root, '[data-xat-status="failed"]').textContent, '网络异常，翻译失败');
  const freeRetry = find<HTMLButtonElement>(root, '[data-xat-retry]');
  startLlm(article);
  assert.equal(freeRetry.disabled, true);
  await h.render();
  assert.equal(freeRetry.disabled, false);
  assert.equal(find(root, '[data-xat-status="failed"]').textContent, '网络异常，翻译失败');
  assert.equal(textEl.outerHTML, original);
  assert.ok(root.querySelector('[data-xat-llm-status="error"] [data-xat-llm-retry]'));

  freeRetry.click();
  assert.equal(postRoot(article).getAttribute('data-xat-state'), 'loading');
  assert.equal(article.querySelector('[data-xat-llm-status]'), null);
  assert.deepEqual(h.calls, [tweetId, tweetId]);
  assert.equal(h.messages.length, 1);
  retry.resolve(errResult('NETWORK_ERROR', 'network failed again'));
  await h.render();
  assert.equal(find(postRoot(article), '[data-xat-status="failed"]').textContent, '网络异常，翻译失败');
  assert.equal(article.querySelector('[data-xat-llm-status]'), null);
  assert.equal(textEl.outerHTML, original);
});

test('manual LLM translation runs while the free queue is blocked and uses no batch slots', async () => {
  const free = deferred<Result<TranslatedPost>>();
  const model = deferred<ExtensionResponse>();
  let freeAttempt = 0;
  const h = createHarness({
    initialBatchSize: 3,
    translate: async (id) => {
      freeAttempt += 1;
      if (freeAttempt === 1) return errResult('NETWORK_ERROR', 'free translation failed');
      if (freeAttempt === 2) return free.promise;
      return okResult(translatedPost(id, '第三条免费译文'));
    },
    sendMessage: () => model.promise,
  });
  const failed = h.append();
  h.controller.start();
  await h.render();
  const blocking = h.append('mention');
  const queued = h.append('mention', '1000000000000000020');
  h.scan();
  const failedId = candidate(failed).tweetId;
  const blockerId = candidate(blocking).tweetId;
  assert.deepEqual(h.calls, [failedId, blockerId]);
  assert.equal(postRoot(queued).getAttribute('data-xat-state'), 'loading');
  const { currentBatchUsed } = h.controller.getState();
  assert.equal(currentBatchUsed, 3);

  const llmButton = startLlm(failed);
  const freeButton = find<HTMLButtonElement>(postRoot(failed), '[data-xat-retry]');
  assert.equal(freeButton.disabled, true);
  // Dispatch directly to also exercise the controller guards independently of disabled buttons.
  llmButton.dispatchEvent(new h.DomEvent('click'));
  freeButton.dispatchEvent(new h.DomEvent('click'));
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.calls, [failedId, blockerId]);
  model.resolve(llmSuccess(h.messages[0], '模型先完成'));
  await h.render();
  assert.equal(postRoot(failed).getAttribute('data-xat-tier'), 'llm');
  assert.equal(postRoot(blocking).getAttribute('data-xat-state'), 'loading');
  assert.equal(h.controller.getState().currentBatchUsed, currentBatchUsed);
  free.resolve(okResult(translatedPost(blockerId, '阻塞的免费译文')));
  await h.render();
  assert.deepEqual(h.calls, [failedId, blockerId, candidate(queued).tweetId]);
  assert.equal(postRoot(queued).getAttribute('data-xat-state'), 'translated');
});

test('visibility checks attach a recycled failed post with an orphaned free loading root', async () => {
  const model = deferred<ExtensionResponse>();
  const h = createHarness({
    translate: async () => errResult('CHROME_OFFLINE_ERROR', 'both free sources failed'),
    sendMessage: () => model.promise,
  });
  const origin = h.append();
  h.controller.start();
  await h.render();
  startLlm(origin);
  const { tweetId } = candidate(origin);
  origin.remove();
  const recycled = h.append();
  const { textEl } = candidate(recycled);
  const orphan = mountLoadingState(textEl, tweetId);
  h.controller.handleArticleVisible(recycled);
  const failed = postRoot(recycled);
  assert.notStrictEqual(failed, orphan);
  assert.equal(failed.getAttribute('data-xat-state'), 'failed');
  assert.ok(failed.querySelector('[data-xat-llm-status="loading"]'));
  assert.equal(find<HTMLButtonElement>(failed, '[data-xat-retry]').disabled, true);
  assert.deepEqual(h.calls, [tweetId]);

  model.resolve(llmSuccess(h.messages[0], '重挂后的模型译文'));
  await h.render();
  assert.equal(postRoot(recycled).getAttribute('data-xat-tier'), 'llm');
  assert.equal(recycled.querySelector('[data-xat-llm-status]'), null);
  assert.equal(find<HTMLButtonElement>(postRoot(recycled), '[data-xat-llm-retranslate]').disabled, false);
  assert.deepEqual(h.calls, [tweetId]);
});

test('scans restore the previous translation and loading row on both fresh and settled recycled nodes', async () => {
  const model = deferred<ExtensionResponse>();
  const h = createHarness({ sendMessage: () => model.promise });
  const origin = h.append('mention');
  h.controller.start();
  await h.render();
  const settled = origin.cloneNode(true) as HTMLElement;
  startLlm(origin);
  origin.remove();
  h.doc.body.append(settled);
  const fresh = h.append('mention');
  h.scan();
  for (const article of [settled, fresh]) {
    const root = postRoot(article);
    assert.equal(root.getAttribute('data-xat-tier'), 'free');
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /免费译文/);
    assert.ok(root.querySelector('[data-xat-llm-status="loading"]'));
  }
  assert.equal(h.calls.length, 1);
  model.resolve(llmSuccess(h.messages[0], '扫描后替换旧译文'));
  await h.render();
  for (const article of [settled, fresh]) {
    const root = postRoot(article);
    assert.equal(root.getAttribute('data-xat-tier'), 'llm');
    assert.equal(root.querySelector('[data-xat-llm-status]'), null);
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /扫描后替换旧译文/);
  }
  assert.equal(h.calls.length, 1);
});

test('a pending cache lookup cannot replace a recycled failed post during manual translation', async () => {
  const cache = makeCache();
  const lookup = deferred<TranslationCacheEntry | null>();
  const model = deferred<ExtensionResponse>();
  let lookups = 0;
  const h = createHarness({
    persistentCache: {
      ...cache,
      get() { lookups += 1; return lookup.promise; },
    },
    translate: async () => errResult('NETWORK_ERROR', 'free translation failed'),
    sendMessage: () => model.promise,
  });
  const origin = h.append();
  const { tweetId } = candidate(origin);
  h.controller.start();
  await h.render();
  assert.equal(postRoot(origin).getAttribute('data-xat-state'), 'failed');
  const recycled = h.append();
  h.controller.handleArticleVisible(recycled);
  assert.equal(lookups, 1);
  assert.equal(recycled.querySelector('[data-xat-root]'), null);
  startLlm(origin);
  await cache.set(cacheValue(origin, 'free', '旧查表回包'));
  lookup.resolve(await cache.get(tweetId, sourceOf(origin)));
  await h.render();
  assert.equal(postRoot(recycled).getAttribute('data-xat-state'), 'failed');
  assert.ok(postRoot(recycled).querySelector('[data-xat-llm-status="loading"]'));
  assert.deepEqual(h.calls, [tweetId]);

  model.resolve(llmSuccess(h.messages[0], '查表后展示的新译文'));
  await h.render();
  for (const article of [origin, recycled]) {
    const root = postRoot(article);
    assert.equal(root.getAttribute('data-xat-tier'), 'llm');
    assert.equal(root.querySelector('[data-xat-llm-status]'), null);
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /查表后展示的新译文/);
  }
});

test('an offscreen model result is cached with the source captured before the request', async () => {
  const cache = makeCache();
  const model = deferred<ExtensionResponse>();
  const h = createHarness({ persistentCache: cache, sendMessage: () => model.promise });
  const origin = h.append('mention');
  const { tweetId, textEl } = candidate(origin);
  const originalSource = sourceOf(origin);
  h.controller.start();
  await h.render();
  startLlm(origin);
  origin.remove();
  textEl.append(' Edited after leaving the viewport.');
  assert.notEqual(sourceOf(origin).sourceHash, originalSource.sourceHash);
  model.resolve(llmSuccess(h.messages[0], '离屏后完成的译文'));
  await h.render();

  const saved = await cache.get(tweetId, originalSource);
  assert.ok(saved);
  assert.equal(saved.sourceHash, originalSource.sourceHash);
  assert.equal(saved.sourceTruncated, originalSource.sourceTruncated);
  assert.equal(saved.tier, 'llm');
  assert.equal(saved.updatedAt, nowStart);
  const recycled = h.append('mention');
  h.scan();
  assert.match(find(postRoot(recycled), '[data-xat-body]').textContent ?? '', /离屏后完成的译文/);
  assert.deepEqual(h.calls, [tweetId]);
  assert.equal(h.messages.length, 1);
});

for (const exit of ['stop', 'SPA navigation', 'compose overlay', 'pagehide'] as const) {
  test(`${exit} cancels in-flight LLM targets and discards late responses`, async () => {
    const model = deferred<void>();
    const cache = makeCache();
    const failedId = '1000000000000000010';
    const errorId = '1000000000000000011';
    const hintId = '1000000000000000012';
    let cancellations = 0;
    const h = createHarness({
      persistentCache: cache,
      translate: async (id) => id === failedId
        ? errResult('NETWORK_ERROR', 'free translation failed')
        : okResult(translatedPost(id, '原来的免费译文')),
      sendMessage(message) {
        if (message.type === 'CANCEL_OPENAI_REQUEST') {
          cancellations += 1;
          if (exit === 'stop') {
            if (cancellations === 1) throw new Error('Runtime already disconnected');
            return Promise.reject(new Error('Message channel closed'));
          }
          return Promise.resolve({ ok: true, cancelled: true });
        }
        assert.equal(message.type, 'TRANSLATE_WITH_OPENAI');
        if (message.tweetId === errorId) return Promise.resolve(llmFailure('OPENAI_TIMEOUT'));
        if (message.tweetId === hintId) return Promise.resolve(llmFailure('OPENAI_NOT_CONFIGURED'));
        return model.promise.then(() => llmSuccess(message, '已取消的模型译文'));
      },
    });
    const backgroundError = h.append('links', errorId);
    const backgroundHint = h.append('links', hintId);
    const translated = h.append();
    const failed = h.append('mention', failedId);
    const translatedId = candidate(translated).tweetId;
    h.controller.start();
    // No pagehide listener is needed until the first manual request.
    assert.deepEqual(h.added, ['popstate', 'hashchange', 'scroll']);
    await h.render();
    startLlm(backgroundError);
    startLlm(backgroundHint);
    await h.render();
    assert.deepEqual(h.added, ['popstate', 'hashchange', 'scroll', 'pagehide']);
    assert.deepEqual(h.removed, ['pagehide']);
    const errorRow = find(postRoot(backgroundError), '[data-xat-llm-status="error"]');
    const hintRow = find(postRoot(backgroundHint), '[data-xat-llm-status="hint"]');
    const translatedRoot = postRoot(translated);
    const failedRoot = postRoot(failed);
    const toggle = find<HTMLButtonElement>(translatedRoot, '[data-xat-toggle]');
    toggle.click();
    startLlm(translated);
    startLlm(failed);
    assert.deepEqual(h.added, ['popstate', 'hashchange', 'scroll', 'pagehide', 'pagehide']);
    assert.ok(translatedRoot.querySelector('[data-xat-llm-status="loading"]'));
    assert.ok(failedRoot.querySelector('[data-xat-llm-status="loading"]'));

    if (exit === 'stop') {
      h.controller.stop();
      assert.deepEqual(h.removed, ['pagehide', 'popstate', 'hashchange', 'scroll', 'pagehide']);
    } else if (exit === 'pagehide') {
      h.dispatch('pagehide');
      h.dispatch('pagehide');
      assert.deepEqual(h.removed, ['pagehide', 'pagehide']);
    } else {
      h.setRoute(exit === 'compose overlay' ? '/compose/post' : '/sample_org');
      h.dispatch('popstate');
    }
    const requests = h.messages.filter((message) => message.type === 'TRANSLATE_WITH_OPENAI');
    assert.deepEqual(h.messages.filter((message) => message.type === 'CANCEL_OPENAI_REQUEST'), [
      { type: 'CANCEL_OPENAI_REQUEST', requestId: requests[2].requestId },
      { type: 'CANCEL_OPENAI_REQUEST', requestId: requests[3].requestId },
    ]);
    assert.equal(cancellations, 2);
    assert.equal(h.doc.querySelectorAll('[data-xat-llm-status="loading"]').length, 0);

    if (exit === 'stop') {
      assert.equal(h.doc.querySelector('[data-xat-root], [data-xat-hidden]'), null);
      assert.notEqual(candidate(translated).textEl.style.display, 'none');
    } else {
      assert.strictEqual(postRoot(translated), translatedRoot);
      assert.strictEqual(postRoot(failed), failedRoot);
      assert.strictEqual(find(postRoot(backgroundError), '[data-xat-llm-status="error"]'), errorRow);
      assert.strictEqual(find(postRoot(backgroundHint), '[data-xat-llm-status="hint"]'), hintRow);
      assert.equal(toggle.textContent, '看译文');
      assert.equal(find<HTMLButtonElement>(failedRoot, '[data-xat-retry]').disabled, false);
    }
    model.resolve();
    await h.render();
    assert.equal((await cache.get(translatedId, sourceOf(translated)))?.tier, 'free');
    assert.equal(await cache.get(failedId, sourceOf(failed)), null);
    assert.equal(h.doc.querySelector('[data-xat-tier="llm"]'), null);
    if (exit === 'pagehide') {
      const removalsBeforeStop = h.removed.length;
      h.controller.stop();
      assert.deepEqual(h.removed.slice(removalsBeforeStop), ['popstate', 'hashchange', 'scroll']);
    }
  });
}

test('on a skipped route none of the three manual buttons starts a request or alters inline state', async () => {
  const h = createHarness({
    translate: async () => errResult('NETWORK_ERROR', 'free translation failed'),
    sendMessage: async () => llmFailure('OPENAI_TIMEOUT'),
  });
  const article = h.append();
  h.controller.start();
  await h.render();
  startLlm(article);
  await h.render();
  const root = postRoot(article);
  const error = find(root, '[data-xat-llm-status="error"]');

  h.setRoute('/compose/post');
  for (const selector of ['[data-xat-llm-retranslate]', '[data-xat-retry]', '[data-xat-llm-retry]']) {
    find<HTMLButtonElement>(root, selector).click();
  }
  await h.render();
  assert.equal(h.controller.getState().currentRoute, '/compose/post');
  assert.strictEqual(postRoot(article), root);
  assert.strictEqual(find(root, '[data-xat-llm-status]'), error);
  assert.equal(h.messages.length, 1);
  assert.equal(h.calls.length, 1);
});

test('disconnects, malformed errors and blank replies clear loading and allow a sanitized retry', async () => {
  const disconnected = deferred<ExtensionResponse>();
  let attempt = 0;
  const h = createHarness({
    async sendMessage(message) {
      switch (++attempt) {
        case 1: return disconnected.promise;
        case 2: return { ok: false, error: 'raw response with internal detail' };
        case 3: return llmSuccess(message, ' \r\n ');
        case 4: return llmFailure('OPENAI_CANCELLED');
        default: return llmSuccess(message, '后台恢复后的译文');
      }
    },
  });
  const article = h.append();
  const { tweetId } = candidate(article);
  h.controller.start();
  await h.render();
  const root = postRoot(article);
  const button = startLlm(article);
  disconnected.reject(new Error('A raw service worker error'));
  for (let count = 0; count < 2; count += 1) {
    await h.render();
    assert.strictEqual(postRoot(article), root);
    assert.equal(find(root, '[data-xat-llm-message]').textContent, '扩展后台连接中断，请点击重试');
    assert.equal(button.disabled, false);
    assert.equal(root.querySelector('[data-xat-llm-status="loading"]'), null);
    find<HTMLButtonElement>(root, '[data-xat-llm-retry]').click();
  }
  await h.render();
  assert.equal(find(root, '[data-xat-llm-message]').textContent, formatOpenAIErrorMessage('OPENAI_INVALID_RESPONSE'));
  find<HTMLButtonElement>(root, '[data-xat-llm-retry]').click();
  await h.render();
  assert.strictEqual(postRoot(article), root);
  assert.equal(root.querySelector('[data-xat-llm-status]'), null);
  assert.equal(button.disabled, false);
  assert.deepEqual(h.warnings.map(({ context }) => context), [{ tweetId, code: 'OPENAI_INVALID_RESPONSE' }]);
  startLlm(article);
  await h.render();
  assert.equal(attempt, 5);
  assert.deepEqual(h.calls, [tweetId]);
  assert.match(find(postRoot(article), '[data-xat-body]').textContent ?? '', /后台恢复后的译文/);
});

test('background cancellation isolates sender tabs and closing a tab cancels all of its requests', async () => {
  type Runtime = NonNullable<BackgroundDeps['runtime']>;
  let listener: Parameters<Runtime['onMessage']['addListener']>[0] | undefined;
  let closeTab: ((tabId: number) => void) | undefined;
  const { area } = storedArea({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
  const fetches: Array<{ signal: AbortSignal; response: ReturnType<typeof deferred<Response>> }> = [];
  registerBackgroundListeners({
    storageArea: area,
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener(callback) { listener = callback; } },
    },
    tabs: {
      sendMessage: async () => assert.fail('Tab messaging is unrelated to translation or cancellation'),
      onRemoved: { addListener(callback) { closeTab = callback; } },
    },
    permissions: {
      contains: async () => true,
      request: async () => assert.fail('Manual translation does not request permission'),
    },
    fetchFn: async (_url, init) => {
      assert.ok(init?.signal);
      const response = deferred<Response>();
      fetches.push({ signal: init.signal, response });
      return response.promise;
    },
    warn() {},
  });
  function dispatch(message: ExtensionMessage, tabId: number): Promise<ExtensionResponse> {
    assert.ok(listener);
    const onMessage = listener;
    return new Promise((resolve) => assert.equal(onMessage(message, { tab: { id: tabId } }, resolve), true));
  }
  const { textEl, tweetId } = candidate(createHarness().append());
  const { encodedText } = encodePostForOpenAI(tweetId, textEl);
  const shared = { type: 'TRANSLATE_WITH_OPENAI', requestId: 'shared', tweetId, encodedText } as const;
  const inTab1 = dispatch(shared, 1);
  const inTab10 = dispatch(shared, 10);
  const secondInTab1 = dispatch({ ...shared, requestId: 'second' }, 1);
  const inTab2 = dispatch(shared, 2);
  const cancel = { type: 'CANCEL_OPENAI_REQUEST', requestId: 'shared' } as const;
  await settle();
  assert.equal(fetches.length, 4);
  assert.deepEqual(await dispatch(cancel, 99), { ok: true, cancelled: false });
  assert.deepEqual(await dispatch(cancel, 2), { ok: true, cancelled: true });
  assertOpenAIError(await inTab2, 'OPENAI_CANCELLED');
  assert.deepEqual(fetches.map(({ signal }) => signal.aborted), [false, false, false, true]);
  assert.ok(closeTab);
  closeTab(1);
  assertOpenAIError(await inTab1, 'OPENAI_CANCELLED');
  assertOpenAIError(await secondInTab1, 'OPENAI_CANCELLED');
  assert.deepEqual(fetches.map(({ signal }) => signal.aborted), [true, false, true, true]);
  assert.deepEqual(await dispatch(cancel, 1), { ok: true, cancelled: false });
  fetches[1].response.resolve(chatResponse('另一个标签页的译文'));
  assert.deepEqual(await inTab10, llmSuccess(shared, '另一个标签页的译文'));
  assert.deepEqual(await dispatch(cancel, 10), { ok: true, cancelled: false });
});

for (const stage of ['reading storage', 'checking permission'] as const) {
  test(`cancelling while ${stage} makes zero external requests`, async () => {
    const read = deferred<Record<string, unknown>>();
    const permission = deferred<boolean>();
    const { area } = storedArea();
    let reads = 0;
    let checks = 0;
    let fetches = 0;
    area.get = () => { reads += 1; return read.promise; };
    const deps: HandleMessageDeps = {
      activeOpenAIRequests: new Map(),
      sender: { tab: { id: 7 } },
      permissions: {
        contains() { checks += 1; return permission.promise; },
        request: async () => assert.fail('Manual translation must not request permission'),
      },
      fetchFn: async () => { fetches += 1; return chatResponse('请求不应发出'); },
    };
    const { textEl, tweetId } = candidate(createHarness().append('mention'));
    const request = { type: 'TRANSLATE_WITH_OPENAI', requestId: 'early', tweetId, encodedText: encodePostForOpenAI(tweetId, textEl).encodedText };
    const inFlight = handleMessage(request, area, undefined, deps);
    assert.deepEqual([...deps.activeOpenAIRequests!.keys()], ['7:early']);
    assert.equal(reads, 1);
    if (stage === 'checking permission') {
      read.resolve({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
      await settle();
      assert.equal(checks, 1);
    }
    const cancel = { type: 'CANCEL_OPENAI_REQUEST', requestId: 'early' };
    assert.deepEqual(await handleMessage(cancel, area, undefined, deps), { ok: true, cancelled: true });
    assert.equal(deps.activeOpenAIRequests!.size, 0);
    read.resolve({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
    permission.resolve(true);
    assertOpenAIError(await inFlight, 'OPENAI_CANCELLED');
    assert.equal(checks, stage === 'checking permission' ? 1 : 0);
    assert.equal(fetches, 0);
  });
}

for (const invalidation of ['source edit', '24-hour expiry'] as const) {
  test(`LLM cache takes priority across reload until ${invalidation}`, async () => {
    let clock = nowStart;
    const now = () => clock;
    const cache = makeCache(now);
    const h = createHarness({
      now, persistentCache: cache,
      sendMessage: async (message) => llmSuccess(message, '缓存的大模型译文'),
    });
    const article = h.append('mention');
    const { tweetId } = candidate(article);
    const source = sourceOf(article);
    h.controller.start();
    await h.render();
    startLlm(article);
    await h.render();
    assert.equal(postRoot(article).getAttribute('data-xat-tier'), 'llm');
    assert.equal(await cache.set(cacheValue(article, 'free', '尝试覆盖的大模型译文')), 'skipped_llm_priority');
    h.controller.stop();

    clock += CACHE_TTL_MS - 1;
    const reloaded = createHarness({ now, persistentCache: cache });
    const copy = reloaded.append('mention');
    reloaded.controller.start();
    await reloaded.render();
    assert.equal(postRoot(copy).getAttribute('data-xat-tier'), 'llm');
    assert.match(find(postRoot(copy), '[data-xat-body]').textContent ?? '', /缓存的大模型译文/);
    assert.deepEqual(reloaded.calls, []);
    assert.equal((await cache.get(tweetId, source))?.updatedAt, nowStart);

    if (invalidation === 'source edit') candidate(copy).textEl.append(' A new sentence has been added.');
    else clock += 1;
    reloaded.controller.handleArticleVisible(copy);
    await reloaded.render();
    assert.equal(postRoot(copy).getAttribute('data-xat-tier'), 'free');
    assert.equal((await cache.get(tweetId, sourceOf(copy)))?.tier, 'free');
    assert.deepEqual(reloaded.calls, [tweetId]);
    assert.deepEqual(reloaded.messages, []);
  });
}

for (const tier of ['free', 'llm'] as const) {
  test(`a truncated OpenAI result mounts in the feed but leaves the full ${tier} cache available`, async () => {
    const cache = makeCache();
    const writes: Array<Awaited<ReturnType<typeof cache.set>>> = [];
    const h = createHarness({
      persistentCache: {
        ...cache,
        async set(entry) {
          const outcome = await cache.set(entry);
          writes.push(outcome);
          return outcome;
        },
      },
      sendMessage: async (message) => llmSuccess(message, '列表这次请求的截断译文'),
    });
    const detailSuffix = ' The detail page includes the complete final paragraph here.';
    const detail = h.append();
    candidate(detail).textEl.append(detailSuffix);
    const { tweetId } = candidate(detail);
    const full = cacheValue(detail, tier, '详情页完整译文');
    assert.equal(await cache.set(full), 'written');
    h.controller.start();
    await h.render();
    assert.equal(postRoot(detail).getAttribute('data-xat-tier'), tier);
    detail.remove();

    const folded = h.append();
    markFolded(folded);
    assert.equal(candidate(folded).isTruncated, true);
    h.controller.handleArticleVisible(folded);
    await h.render();
    assert.match(find(postRoot(folded), '[data-xat-body]').textContent ?? '', /详情页完整译文/);
    startLlm(folded);
    await h.render();
    assert.deepEqual(writes, ['skipped_full_priority']);
    assert.equal(postRoot(folded).getAttribute('data-xat-tier'), 'llm');
    assert.match(find(postRoot(folded), '[data-xat-body]').textContent ?? '', /列表这次请求的截断译文/);
    assert.equal(postRoot(folded).querySelector('[data-xat-llm-status]'), null);

    const saved = await cache.get(tweetId, sourceOf(detail));
    assert.equal(saved?.tier, tier);
    assert.equal(saved.sourceTruncated, false);
    assert.deepEqual(saved.translated, full.translated);
    const reopened = h.append();
    candidate(reopened).textEl.append(detailSuffix);
    h.controller.handleArticleVisible(reopened);
    await h.render();
    assert.match(find(postRoot(reopened), '[data-xat-body]').textContent ?? '', /详情页完整译文/);
    assert.deepEqual(h.calls, []);
    assert.equal(h.messages.length, 1);
  });
}

test('automatic translation and a double free failure make no model call with valid configuration', async () => {
  const { area } = storedArea({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
  const nativeCalls: string[] = [];
  const offlineCalls: string[] = [];
  let llmFetches = 0;
  const offline = createChromeOfflineAdapter({
    getTranslatorCtor: () => ({
      availability: async () => 'unavailable',
      create: async () => assert.fail('The unavailable language pack must not be created'),
    }),
    getLanguageDetectorCtor: () => null,
  });
  const freeTierTranslator = createFreeTierTranslator({
    async translateNative(tweetId) {
      nativeCalls.push(tweetId);
      return nativeCalls.length === 1 ? errResult('X_NATIVE_UNAVAILABLE', 'X translation unavailable')
        : okResult(translatedPost(tweetId, 'X 原生译文'));
    },
    offlineAdapter: {
      ...offline,
      translate(request, signal) {
        offlineCalls.push(request.tweetId);
        return offline.translate(request, signal);
      },
    },
  });
  const h = createHarness({
    freeTierTranslator,
    sendMessage: (message) => handleMessage(message, area, undefined, {
      permissions: { contains: async () => true, request: async () => assert.fail('Unexpected permission request') },
      fetchFn: async () => { llmFetches += 1; return chatResponse('手动触发的大模型译文'); },
    }),
  });
  const failed = h.append();
  const succeeded = h.append('mention');
  h.controller.start();
  await h.render();
  const failedId = candidate(failed).tweetId;
  assert.deepEqual(nativeCalls, [failedId, candidate(succeeded).tweetId]);
  assert.deepEqual(offlineCalls, [failedId]);
  assert.equal(postRoot(failed).getAttribute('data-xat-state'), 'failed');
  assert.equal(postRoot(succeeded).getAttribute('data-xat-tier'), 'free');
  assert.deepEqual(h.messages, []);
  assert.equal(llmFetches, 0);

  startLlm(failed);
  await h.render();
  assert.equal(llmFetches, 1);
  assert.equal(postRoot(failed).getAttribute('data-xat-tier'), 'llm');
});

test('manual requests wait for a queued key clear and cancellation skips the subsequent storage read', async () => {
  const { area } = storedArea({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
  const writeStarted = deferred<void>();
  const releaseWrite = deferred<void>();
  const read = area.get;
  const write = area.set;
  let reads = 0;
  let permissionChecks = 0;
  let fetches = 0;
  area.get = (keys) => { reads += 1; return read(keys); };
  area.set = async (items) => {
    writeStarted.resolve();
    await releaseWrite.promise;
    await write(items);
  };
  const deps: HandleMessageDeps = {
    permissions: {
      contains: async () => { permissionChecks += 1; return true; },
      request: async () => assert.fail('Unexpected permission request'),
    },
    fetchFn: async () => { fetches += 1; return chatResponse('不应发送旧密钥'); },
  };
  const clear = handleMessage({ type: 'SET_OPENAI_CONFIG', config: { ...config, apiKey: '' } }, area);
  await writeStarted.promise;
  const { textEl, tweetId } = candidate(createHarness().append());
  const request = {
    type: 'TRANSLATE_WITH_OPENAI', tweetId, requestId: 'wait-for-key-clear',
    encodedText: encodePostForOpenAI(tweetId, textEl).encodedText,
  };
  const translation = handleMessage(request, area, undefined, deps);
  const cancelled = handleMessage({ ...request, requestId: 'cancel-before-key-clear' }, area, undefined, deps);
  const cancelResponse = await handleMessage({ type: 'CANCEL_OPENAI_REQUEST', requestId: 'cancel-before-key-clear' }, area);
  await settle();
  const readsBeforeClear = reads;
  releaseWrite.resolve();

  assert.equal((await clear).ok, true);
  assertOpenAIError(await translation, 'OPENAI_NOT_CONFIGURED');
  assertOpenAIError(await cancelled, 'OPENAI_CANCELLED');
  assert.equal(readsBeforeClear, 0);
  assert.equal(reads, 1);
  assert.deepEqual(cancelResponse, { ok: true, cancelled: true });
  assert.equal(permissionChecks, 0);
  assert.equal(fetches, 0);
});

test('a length-limited model reply leaves the prior translation and cache intact while probe still accepts it', async () => {
  const response = () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: '被截断的半句' } }],
  });
  const probe = await testOpenAIConnection(config, { fetchFn: async () => response() });
  assert.equal(probe.ok, true);

  const { area } = storedArea({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
  const cache = makeCache();
  const h = createHarness({
    persistentCache: cache,
    sendMessage: (message) => handleMessage(message, area, undefined, {
      permissions: { contains: async () => true, request: async () => assert.fail('Unexpected permission request') },
      fetchFn: async () => response(),
    }),
  });
  const post = h.append();
  const { tweetId } = candidate(post);
  h.controller.start();
  await h.render();
  const root = postRoot(post);
  startLlm(post);
  await h.render();
  assert.strictEqual(postRoot(post), root);
  assert.equal(root.getAttribute('data-xat-tier'), 'free');
  assert.equal(find(root, '[data-xat-llm-message]').textContent, formatOpenAIErrorMessage('OPENAI_INVALID_RESPONSE'));
  assert.deepEqual(h.warnings.at(-1)?.context, { tweetId, code: 'OPENAI_INVALID_RESPONSE', httpStatus: 200 });
  assert.equal((await cache.get(tweetId, sourceOf(post)))?.translated.text, '免费译文');
});

test('the client and background translation calls both arm a 45-second timeout', async (t) => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  const { textEl, tweetId } = candidate(createHarness().append());
  const { encodedText } = encodePostForOpenAI(tweetId, textEl);
  const fetchFn: typeof fetch = async () => chatResponse('在超时前完成');
  assert.equal((await translateWithOpenAI(config, encodedText, { fetchFn })).ok, true);
  assert.deepEqual(timers.mock.calls.map(({ arguments: [, delay] }) => delay), [45_000]);

  timers.mock.resetCalls();
  const { area } = storedArea({ [STORAGE_KEYS.OPENAI_CONFIG]: config });
  assert.equal((await handleMessage({ type: 'TRANSLATE_WITH_OPENAI', requestId: 'timeout', tweetId, encodedText }, area,
    undefined, {
      permissions: { contains: async () => true, request: async () => assert.fail('Unexpected permission request') },
      fetchFn,
    })).ok, true);
  const delays = timers.mock.calls.map(({ arguments: [, delay] }) => delay);
  assert.equal(delays.at(-1), 45_000);
  assert.ok(!delays.includes(15_000));
});

test('checking the full post keeps its folded LLM cache, but an author edit invalidates it', async () => {
  const cache = makeCache();
  let reads = 0;
  let freeRequests = 0;
  const h = createHarness({
    persistentCache: {
      ...cache,
      get(tweetId, source) { reads += 1; return cache.get(tweetId, source); },
    },
    translate: async (id) => ++freeRequests === 1
      ? okResult(translatedPost(id, '列表免费译文')) : errResult('NETWORK_ERROR', 'The detail translation failed'),
    sendMessage: async (message) => llmSuccess(message, '列表手动译文'),
  });
  const folded = h.append();
  markFolded(folded);
  const { tweetId } = candidate(folded);
  const listSource = sourceOf(folded);
  h.controller.start();
  await h.render();
  startLlm(folded);
  await h.render();
  folded.remove();
  h.setRoute('/sample_org/status/' + tweetId);
  h.dispatch('popstate');

  const full = h.append();
  candidate(full).textEl.append(' The full post ends with an additional paragraph.');
  h.controller.handleArticleVisible(full);
  await h.render();
  assert.equal(postRoot(full).getAttribute('data-xat-state'), 'failed');
  assert.equal(reads, 1);
  assert.equal((await cache.get(tweetId, listSource))?.translated.text, '列表手动译文');

  full.remove();
  h.setRoute('/home');
  h.dispatch('popstate');
  const reopened = h.append();
  markFolded(reopened);
  h.controller.handleArticleVisible(reopened);
  await h.render();
  assert.equal(reads, 1, 'the failed detail lookup should also leave the memory entry intact');
  assert.deepEqual(h.calls, [tweetId, tweetId]);
  assert.equal(postRoot(reopened).getAttribute('data-xat-tier'), 'llm');
  assert.match(find(postRoot(reopened), '[data-xat-body]').textContent ?? '', /列表手动译文/);
  candidate(full).textEl.prepend('The author edited the beginning of this post. ');
  assert.equal((await cache.getMany([{ tweetId, source: sourceOf(full) }])).size, 0);
  assert.equal(await cache.get(tweetId, listSource), null);
});

test('a local LLM cache write from another tab takes priority over an already mounted free translation', async () => {
  const cache = makeCache();
  let change: StorageChangeListener | undefined;
  const tabA = createHarness({
    persistentCache: cache,
    readEnabledFn: async () => true,
    addStorageChangeListener(listener) { change = listener; },
  });
  const original = tabA.append();
  const { tweetId } = candidate(original);
  await tabA.controller.bootstrap();
  await tabA.render();
  assert.equal(postRoot(original).getAttribute('data-xat-tier'), 'free');

  const tabB = createHarness({
    persistentCache: cache,
    sendMessage: async (message) => llmSuccess(message, '另一标签页的大模型译文'),
  });
  const duplicate = tabB.append();
  tabB.controller.start();
  await tabB.render();
  startLlm(duplicate);
  await tabB.render();
  const saved = await cache.get(tweetId, sourceOf(original));
  assert.ok(saved);
  assert.equal(saved.tier, 'llm');
  assert.ok(change);

  const key = makeCacheKey(tweetId);
  change({ [key]: { newValue: saved } }, 'session');
  change({ [key]: { newValue: { ...saved, createdAt: nowStart - CACHE_TTL_MS, updatedAt: nowStart - CACHE_TTL_MS } } }, 'local');
  change({ [makeCacheKey('1000000000000000080')]: { newValue: saved } }, 'local');
  tabA.controller.handleArticleVisible(original);
  await tabA.render();
  assert.equal(postRoot(original).getAttribute('data-xat-tier'), 'free');

  change({ [key]: { newValue: saved } }, 'local');
  tabA.controller.handleArticleVisible(original);
  await tabA.render();
  assert.equal(postRoot(original).getAttribute('data-xat-tier'), 'llm');
  assert.match(find(postRoot(original), '[data-xat-body]').textContent ?? '', /另一标签页的大模型译文/);
  assert.deepEqual(tabA.calls, [tweetId]);
  assert.deepEqual(tabA.messages, []);
});

test('a losing free cache write evicts its memory entry so remount reads the winning LLM translation', async () => {
  const cache = makeCache();
  const free = deferred<Result<TranslatedPost>>();
  const outcomes: Array<Awaited<ReturnType<typeof cache.set>>> = [];
  let reads = 0;
  const h = createHarness({
    persistentCache: {
      ...cache,
      get(tweetId, source) { reads += 1; return cache.get(tweetId, source); },
      async set(entry) {
        const outcome = await cache.set(entry);
        outcomes.push(outcome);
        return outcome;
      },
    },
    translate: () => free.promise,
  });
  const initial = h.append('mention');
  const { tweetId } = candidate(initial);
  h.controller.start();
  await h.render();
  assert.deepEqual(h.calls, [tweetId]);
  await cache.set(cacheValue(initial, 'llm', '持久化中的大模型译文'));
  free.resolve(okResult(translatedPost(tweetId, '晚到的免费译文')));
  await h.render();
  assert.deepEqual(outcomes, ['skipped_llm_priority']);
  assert.equal(h.controller.getState().cacheSize, 0);

  initial.remove();
  const recycled = h.append('mention');
  h.controller.handleArticleVisible(recycled);
  await h.render();
  assert.equal(reads, 1);
  assert.equal(postRoot(recycled).getAttribute('data-xat-tier'), 'llm');
  assert.match(find(postRoot(recycled), '[data-xat-body]').textContent ?? '', /持久化中的大模型译文/);
  assert.deepEqual(h.calls, [tweetId]);
});

for (const outcome of ['success', 'failure'] as const) {
  test(`a detached failed post clears loading and remounts correctly after LLM ${outcome}`, async () => {
    const model = deferred<ExtensionResponse>();
    const h = createHarness({
      translate: async () => errResult('NETWORK_ERROR', 'Free translation failed'),
      sendMessage: () => model.promise,
    });
    const article = h.append('mention');
    const { tweetId } = candidate(article);
    h.controller.start();
    await h.render();
    const root = postRoot(article);
    const button = startLlm(article);
    const recycled = article.cloneNode(true) as HTMLElement;
    article.remove();
    model.resolve(outcome === 'success' ? llmSuccess(h.messages[0], '离屏期间完成的大模型译文')
      : llmFailure('OPENAI_TIMEOUT'));
    await h.render();
    assert.equal(root.querySelector('[data-xat-llm-status]'), null);
    assert.equal(button.disabled, false);
    assert.ok(recycled.querySelector('[data-xat-llm-status="loading"]'));

    h.doc.body.append(article, recycled);
    h.controller.handleArticleVisible(article);
    h.controller.handleArticleVisible(recycled);
    await h.render();
    for (const post of [article, recycled]) {
      assert.equal(post.querySelector('[data-xat-llm-status]'), null);
      assert.equal(find<HTMLButtonElement>(postRoot(post), '[data-xat-llm-retranslate]').disabled, false);
      if (outcome === 'success') {
        assert.equal(postRoot(post).getAttribute('data-xat-tier'), 'llm');
        assert.match(find(postRoot(post), '[data-xat-body]').textContent ?? '', /离屏期间完成的大模型译文/);
      } else {
        assert.equal(postRoot(post).getAttribute('data-xat-state'), 'failed');
        assert.equal(find<HTMLButtonElement>(postRoot(post), '[data-xat-retry]').disabled, false);
      }
    }
    if (outcome === 'failure') assert.strictEqual(postRoot(article), root);
    assert.deepEqual(h.calls, [tweetId]);
    assert.equal(h.messages.length, 1);
  });
}

test('releasing standby attaches duplicate targets to the in-flight manual translation', async () => {
  const cache = makeCache();
  const model = deferred<ExtensionResponse>();
  const h = createHarness({ initialBatchSize: 1, persistentCache: cache, sendMessage: () => model.promise });
  const first = h.append();
  const standby = h.append('mention');
  h.controller.start();
  await h.render();
  assert.equal(h.controller.getState().standbyCount, 1);
  assert.equal(standby.querySelector('[data-xat-root]'), null);

  await cache.set(cacheValue(standby, 'free', '该帖已有的免费译文'));
  const visibleCopy = h.append('mention');
  h.scan();
  await h.render();
  assert.equal(postRoot(visibleCopy).getAttribute('data-xat-tier'), 'free');
  startLlm(visibleCopy);
  h.intersect(first);
  h.scrollTo(200);
  await h.render();
  assert.equal(h.controller.getState().standbyCount, 0);
  assert.equal(h.controller.getState().currentBatchUsed, 0);
  assert.equal(postRoot(standby).getAttribute('data-xat-tier'), 'free');
  assert.ok(postRoot(standby).querySelector('[data-xat-llm-status="loading"]'));

  model.resolve(llmSuccess(h.messages[0], '两处都显示的大模型译文'));
  await h.render();
  for (const post of [standby, visibleCopy]) {
    assert.equal(postRoot(post).getAttribute('data-xat-tier'), 'llm');
    assert.equal(post.querySelector('[data-xat-llm-status]'), null);
    assert.match(find(postRoot(post), '[data-xat-body]').textContent ?? '', /两处都显示的大模型译文/);
  }
  assert.deepEqual(h.calls, [candidate(first).tweetId]);
  assert.equal(h.messages.length, 1);
});

for (const full of [false, true]) {
  test(`manual translation of a cache hit leaves a ${full ? 'full' : 'partially used'} batch unchanged`, async () => {
    const cache = makeCache();
    const model = deferred<ExtensionResponse>();
    const h = createHarness({ initialBatchSize: 2, persistentCache: cache, sendMessage: () => model.promise });
    const cached = h.append('mention');
    await cache.set(cacheValue(cached, 'free', '已缓存的免费译文'));
    const first = h.append();
    if (full) {
      h.append('links', '1000000000000000021');
      h.append('links', '1000000000000000022');
    }
    h.controller.start();
    await h.render();
    const before = h.controller.getState();
    assert.equal(before.currentBatchUsed, full ? before.currentBatchLimit : 1);
    assert.equal(before.standbyCount, full ? 1 : 0);
    assert.equal(h.calls[0], candidate(first).tweetId);
    assert.ok(!h.calls.includes(candidate(cached).tweetId));

    startLlm(cached);
    assert.equal(h.messages.length, 1);
    assert.equal(h.controller.getState().currentBatchUsed, before.currentBatchUsed);
    assert.equal(h.controller.getState().standbyCount, before.standbyCount);
    model.resolve(llmSuccess(h.messages[0], '批次调度之外完成的大模型译文'));
    await h.render();
    assert.equal(postRoot(cached).getAttribute('data-xat-tier'), 'llm');
    assert.equal(h.controller.getState().currentBatchUsed, before.currentBatchUsed);
    assert.equal(h.controller.getState().standbyCount, before.standbyCount);
    assert.equal(h.calls.length, full ? 2 : 1);
  });
}
