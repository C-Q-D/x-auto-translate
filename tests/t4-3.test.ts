import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { handleMessage } from '../src/background/index.ts';
import { OPENAI_TRANSLATE_SYSTEM_PROMPT } from '../src/background/openai-client.ts';
import { extractArticleDocument, resolveArticleId } from '../src/content/article-controller.ts';
import type { ArticleDocument } from '../src/content/article-controller.ts';
import { createChromeOfflineAdapter } from '../src/content/chrome-offline-adapter.ts';
import { createTranslatedPostBuilder, extractSourceDomSegments } from '../src/content/format-guard.ts';
import type { SourceDomSegment } from '../src/content/format-guard.ts';
import { createFreeTierTranslator } from '../src/content/free-tier-translator.ts';
import type { FreeTierTranslator } from '../src/content/free-tier-translator.ts';
import { createContentController } from '../src/content/index.ts';
import type { ContentControllerDeps, StorageChangeListener } from '../src/content/index.ts';
import {
  ARTICLE_MAX_CHUNK_BLOCKS, ARTICLE_MAX_CHUNK_CHARS, ARTICLE_MAX_SINGLE_BLOCK_CHARS, decodeArticleChunkForOpenAI,
  encodeArticleChunkForOpenAI, mergeTranslatedParts, splitLongBlockSegments,
} from '../src/content/openai-codec.ts';
import {
  ARTICLE_CACHE_ID_PREFIX, CACHE_SCHEMA_VERSION, CACHE_TTL_MS, buildSourceFingerprint,
  createPersistentTranslationCache, isArticleCacheId, isValidArticleCacheEntry, isValidCacheEntry,
  makeArticleCacheId, makeCacheKey,
} from '../src/shared/cache.ts';
import type { ArticleCacheEntry, CacheTier, TranslationCacheStore } from '../src/shared/cache.ts';
import { errResult, okResult } from '../src/shared/errors.ts';
import type { ErrorCode, OpenAIErrorCode, TranslatedPost } from '../src/shared/errors.ts';
import type { ExtensionMessage, ExtensionResponse } from '../src/shared/messages.ts';
import { STORAGE_KEYS } from '../src/shared/storage.ts';
import type { CacheStorageAreaLike } from '../src/shared/storage.ts';

const fixture = (name: string) => readFileSync(new URL('./fixtures/x-dom/' + name + '.html', import.meta.url), 'utf8');
const reader = fixture('x-article-reader-full');
const feedCard = fixture('x-article-feed-card');
const shell = fixture('skip-x-article-and-dm-shell');
const comment = fixture('foreign-plain-and-links');
const articleId = '1000000000000000011';
const cacheId = 'article:' + articleId;
const articleRoute = '/sample_author/status/' + articleId;
const readSelector = '[data-testid="twitterArticleReadView"]';
const richSelector = '[data-testid="twitterArticleRichTextView"]';
const titleSelector = '[data-testid="twitter-article-title"]';
const draftSelector = '[data-block="true"]';
const barSelector = '[data-xat-article-bar]';
const bodySelector = '[data-xat-article-block-body]';
const messageSelector = '[data-xat-article-message]';
const loadingSelector = '[data-xat-article-status="loading"]';
const firstTime = 1_800_000_000_000;
const privateText = 'sensitive original text, credential or response body';

function find<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  assert.ok(element, selector);
  return element;
}

function parse(body = reader): Document {
  return parseHTML('<!doctype html><html lang="zh"><head></head><body>' + body + '</body></html>')
    .document as unknown as Document;
}

function article(doc: Document, route = articleRoute): ArticleDocument {
  const result = extractArticleDocument(find(doc, readSelector), route, doc);
  assert.ok(result);
  return result;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { resolve, promise };
}

const settle = () => new Promise<void>((done) => setImmediate(done));
const translated = (tweetId: string, text = '译文'): TranslatedPost => ({
  tweetId, text, entities: { urls: [], userMentions: [], hashtags: [] },
});

function stored(initial: Record<string, unknown> = {}) {
  const rows = new Map(Object.entries(initial));
  const area: CacheStorageAreaLike = {
    async get(keys) {
      const list = typeof keys === 'string' ? [keys] : keys ?? [...rows.keys()];
      return Object.fromEntries(list.filter((key) => rows.has(key)).map((key) => [key, structuredClone(rows.get(key))]));
    },
    async getKeys() { return [...rows.keys()]; },
    async set(items) { for (const [key, value] of Object.entries(items)) rows.set(key, structuredClone(value)); },
    async remove(keys) { for (const key of typeof keys === 'string' ? [keys] : keys) rows.delete(key); },
  };
  return { area, rows };
}

function cacheValue(sourceArticle: ArticleDocument, tier: CacheTier = 'llm'): ArticleCacheEntry {
  const tweetId = makeArticleCacheId(sourceArticle.articleId);
  return {
    ...sourceArticle.source, tweetId, tier, provider: tier === 'llm' ? 'openai' : 'chrome-offline',
    blocks: sourceArticle.blocks.map((block) => block.translatable ? translated(tweetId, '已保存的译文') : null),
    schemaVersion: CACHE_SCHEMA_VERSION, createdAt: firstTime, updatedAt: firstTime,
  };
}

type LlmRequest = Extract<ExtensionMessage, { type: 'TRANSLATE_WITH_OPENAI' }>;
function llmSuccess(message: LlmRequest, content = message.encodedText): ExtensionResponse {
  return { ok: true, openaiTranslation: { tweetId: message.tweetId, content } };
}
function llmFailure(code: OpenAIErrorCode, httpStatus?: number): ExtensionResponse {
  return { ok: false, error: privateText, openaiError: { code, message: privateText, httpStatus } };
}

type TestMutation = Pick<MutationRecord, 'type' | 'target'> & {
  addedNodes?: Node[];
  removedNodes?: Node[];
};

function harness(doc = parse(), overrides: ContentControllerDeps = {}) {
  const events = new EventTarget();
  const added: string[] = [];
  const removed: string[] = [];
  const messages: ExtensionMessage[] = [];
  const requests: LlmRequest[] = [];
  const warnings: Record<string, unknown>[] = [];
  const offlineCalls: string[] = [];
  const nativeCalls: string[] = [];
  const prewarms: string[] = [];
  const frames: VoidFunction[] = [];
  let storageChanged!: StorageChangeListener;
  let onMutation!: MutationCallback;
  let mutationOptions: MutationObserverInit | undefined;
  let route = articleRoute;
  let requestSequence = 0;
  const history = {
    pushState(_state: unknown, _unused: string, url: string) { route = url; },
  };
  const offlineAdapter = {
    ...createChromeOfflineAdapter(),
    async translate(request: Parameters<NonNullable<FreeTierTranslator['translateOfflineOnly']>>[0]) {
      offlineCalls.push(request.tweetId);
      const builder = createTranslatedPostBuilder(request.tweetId);
      for (const segment of extractSourceDomSegments(request.textEl)) {
        if (segment.type === 'anchor') builder.appendAnchor(segment.anchor);
        else builder.appendText(segment.type === 'newline' || !segment.text.trim() ? segment.text : '离线译文');
      }
      return okResult(builder.build());
    },
    prewarm(lang: string) { prewarms.push(lang); },
    resolveSourceLanguageSync() { return 'fr'; },
  };
  const freeTierTranslator = createFreeTierTranslator({
    offlineAdapter,
    async translateNative(tweetId) {
      nativeCalls.push(tweetId);
      return okResult(translated(tweetId, '普通推文译文'));
    },
  });
  let translateMessage = async (message: LlmRequest): Promise<ExtensionResponse> => llmSuccess(message);
  const controller = createContentController({
    doc, getRouteKey: () => route, scheduleFrame: (callback) => frames.push(callback),
    win: {
      scrollY: 0,
      addEventListener(type, listener, options) {
        added.push(type);
        events.addEventListener(type, listener, options);
      },
      removeEventListener(type, listener, options) {
        removed.push(type);
        events.removeEventListener(type, listener, options);
      },
    },
    createIntersectionObserver: () => ({ observe() {}, disconnect() {} }) as unknown as IntersectionObserver,
    createMutationObserver(callback) {
      onMutation = callback;
      return {
        observe(_target: Node, options?: MutationObserverInit) { mutationOptions = options; },
        disconnect() {},
      } as unknown as MutationObserver;
    },
    readEnabledFn: async () => true,
    addStorageChangeListener: (listener) => { storageChanged = listener; },
    readBatchSizeFn: async () => 20,
    persistentCache: null,
    createRequestId: () => String(++requestSequence),
    freeTierTranslator,
    warn: (_message, context) => warnings.push(context),
    async sendMessage(message) {
      messages.push(message);
      if (message.type !== 'TRANSLATE_WITH_OPENAI') return { ok: true, cancelled: true };
      requests.push(message);
      return translateMessage(message);
    },
    ...overrides,
  });
  return {
    controller, events, added, removed, messages, requests, warnings, offlineCalls, nativeCalls, prewarms, history,
    offlineAdapter,
    setLlm(fn: typeof translateMessage) { translateMessage = fn; },
    get mutationOptions() { return mutationOptions; },
    mutate(...records: TestMutation[]) {
      onMutation(records.map((record) => ({
        addedNodes: [], removedNodes: [], ...record,
      }) as unknown as MutationRecord), {} as MutationObserver);
      for (const frame of frames.splice(0)) frame();
    },
    storageChanged: (...args: Parameters<StorageChangeListener>) => storageChanged(...args),
    click(action: string) { find<HTMLButtonElement>(doc, '[data-xat-article-' + action + ']').click(); },
  };
}

test('real reader, including a region and host tweet, yields 34 blocks and 30 manual translations', async () => {
  for (const body of [reader, '<section role="region"><article data-testid="tweet">' + reader + '</article></section>']) {
    const doc = parse(body);
    const extracted = article(doc);
    assert.equal(extracted.articleId, articleId);
    assert.equal(extracted.blocks.length, 34);
    assert.equal(extracted.blocks[0].isTitle, true);
    assert.equal(extracted.blocks.filter((block) => block.translatable).length, 30);
    const skipped = extracted.blocks.filter((block) => !block.translatable);
    assert.equal(skipped.filter((block) => block.blockEl.localName === 'li').length, 3);
    assert.ok(skipped.some((block) => block.plainText.trim() === '---'));
    assert.ok(extracted.blocks.some((block) => block.blockEl.closest('.twitter-article-media-caption-id')));
    assert.ok(extracted.blocks.every((block) => block.blockEl.localName !== 'section' && block.blockLang !== 'zh'));
    assert.ok(extracted.blocks.some((block) => block.isWholeBlockBold && /Verifiable Rewards/.test(block.plainText)));
    const h = harness(doc);
    h.controller.start();
    await settle();
    h.mutate();
    assert.equal(doc.querySelectorAll(barSelector).length, 1);
    assert.equal(find(doc, barSelector).nextElementSibling, extracted.richView);
    assert.equal(h.controller.getState().currentBatchUsed, 0);
    assert.deepEqual([h.offlineCalls.length, h.nativeCalls.length, h.requests.length], [0, 0, 0]);
    h.controller.stop();
  }
});

test('article extraction skips comment and injected UI mutations, even for an untranslated Chinese article', () => {
  for (const chinese of [false, true]) {
    const doc = parse(reader + comment);
    const rich = find(doc, richSelector);
    if (chinese) {
      find(doc, titleSelector).remove();
      const block = find(rich, draftSelector);
      block.textContent = '这是一篇应该跳过的中文长文。';
      rich.replaceChildren(block);
    }
    const query = rich.querySelectorAll.bind(rich);
    let extractions = 0;
    rich.querySelectorAll = ((selector: string) => {
      if (selector === draftSelector) extractions += 1;
      return query(selector);
    }) as typeof rich.querySelectorAll;

    const h = harness(doc);
    h.controller.start();
    assert.equal(extractions, 1);
    const bar = doc.querySelector(barSelector);
    assert.equal(Boolean(bar), !chinese);
    const reply = find(doc, '[data-testid="tweetText"]');
    const replyText = find(reply, 'span').firstChild!;
    const translatedBody = doc.createElement('div');
    translatedBody.setAttribute('data-xat-article-block-body', 'true');
    rich.append(translatedBody);
    h.mutate(
      { type: 'characterData', target: replyText },
      { type: 'childList', target: rich, addedNodes: [translatedBody] },
    );
    translatedBody.remove();
    h.mutate({ type: 'childList', target: rich, removedNodes: [translatedBody] });
    if (bar) {
      h.mutate(
        { type: 'childList', target: bar, addedNodes: [doc.createElement('span')] },
        { type: 'childList', target: bar.parentElement!, addedNodes: [bar] },
      );
    }
    assert.equal(extractions, 1);
    assert.equal(doc.querySelector(barSelector), bar);

    const block = find(rich, draftSelector);
    const newText = doc.createTextNode('The original article contents changed.');
    block.replaceChildren(newText);
    h.mutate({ type: 'childList', target: block, addedNodes: [newText] });
    assert.equal(extractions, 2);
    assert.ok(doc.querySelector(barSelector));
    h.controller.stop();
  }
});

test('a late host tweet link outside the read view supplies the article ID on a nonnumeric route', () => {
  const doc = parse('<article data-testid="tweet"><header></header>' + reader + '</article>');
  const host = find(doc, 'article[data-testid="tweet"]');
  const header = find(host, 'header');
  const view = find(host, readSelector);
  for (const anchor of view.querySelectorAll('a[href^="/"][href*="/article/"], a[href^="/"][href$="/analytics"]')) {
    anchor.removeAttribute('href');
  }

  const h = harness(doc);
  h.history.pushState(null, '', '/sample_author');
  h.controller.start();
  assert.equal(doc.querySelector(barSelector), null);

  const link = doc.createElement('a');
  link.setAttribute('href', '/sample_author/article/111');
  header.append(link);
  h.mutate({ type: 'childList', target: header, addedNodes: [link] });
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-bar'), '111');

  const analytics = doc.createElement('a');
  analytics.setAttribute('href', '/sample_author/status/112/analytics');
  link.replaceWith(analytics);
  h.mutate({ type: 'childList', target: header, addedNodes: [analytics], removedNodes: [link] });
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-bar'), '112');
  h.controller.stop();
});

test('insertion and removal of a wrapper containing a read view invalidate the article scan', () => {
  const doc = parse();
  find(doc, titleSelector).remove();
  const rich = find(doc, richSelector);
  const block = find(rich, draftSelector);
  block.textContent = '整篇中文文章。';
  rich.replaceChildren(block);
  const h = harness(doc);
  h.controller.start();
  assert.equal(doc.querySelector(barSelector), null);

  const wrapper = doc.createElement('section');
  wrapper.innerHTML = reader;
  doc.body.append(wrapper);
  h.mutate({ type: 'childList', target: doc.body, addedNodes: [wrapper] });
  assert.ok(wrapper.querySelector(barSelector));

  wrapper.remove();
  h.mutate({ type: 'childList', target: doc.body, removedNodes: [wrapper] });
  assert.equal(wrapper.querySelector(barSelector), null);
  assert.equal(doc.querySelector(barSelector), null);
  h.controller.stop();
});

test('preview, shell, empty, nested, editable, quoted, Chinese and symbol-only documents have no controls', () => {
  const wrapped = [
    feedCard, shell, '<div data-testid="twitterArticleReadView"></div>',
    '<div data-testid="twitterArticleReadView">' + reader + '</div>',
    '<div data-testid="simpleTweet">' + reader + '</div>',
    '<div data-testid="quoteTweet">' + reader + '</div>',
    '<div data-testid="card.wrapper">' + reader + '</div>',
    '<nav role="navigation">' + reader + '</nav>',
    '<div contenteditable="true">' + reader + '</div>',
    '<div data-testid="DMDrawer">' + reader + '</div>',
    '<div data-testid="xchatEmbedRoute">' + reader + '</div>',
    '<article data-testid="tweet"><article data-testid="tweet">' + reader + '</article></article>',
  ];
  for (const html of wrapped) {
    const doc = parse(html);
    const h = harness(doc);
    h.controller.start();
    assert.equal(doc.querySelector(barSelector), null);
    h.controller.stop();
  }
  for (const text of ['以中文为主的文章全文。', '12345 --- www.example.test']) {
    const doc = parse();
    find(doc, titleSelector).remove();
    const rich = find(doc, richSelector);
    const block = find(rich, draftSelector);
    block.textContent = text;
    rich.replaceChildren(block);
    assert.equal(extractArticleDocument(find(doc, readSelector), articleRoute, doc), null);
    const h = harness(doc);
    h.controller.start();
    assert.equal(doc.querySelector(barSelector), null);
    h.controller.stop();
  }
});

test('Draft.js keeps real media captions and inline code, excludes embedded, nested and code-only blocks', () => {
  const doc = parse();
  const rich = find(doc, richSelector);
  rich.insertAdjacentHTML('beforeend',
    '<section data-block="true"><div data-block="true">Discard media chrome</div>' +
    '<article data-testid="tweet"><div class="twitter-article-media-caption-id"><p data-block="true">Fake caption</p></div></article>' +
    '<div data-testid="simpleTweet"><p data-block="true">Embedded text</p></div></section>' +
    '<div data-block="true"><pre><code>Pure code</code></pre></div>' +
    '<div class="longform-code-block"><div data-block="true">Code wrapper</div></div>' +
    '<pre data-block="true">Own code block</pre>' +
    '<div data-block="true"><article data-testid="tweet">Unmarked embedded tweet</article></div>' +
    '<div data-block="true"><p data-block="true" lang="en">www.example.test<a href="/author">author</a>included word <code>inline example</code></p></div>' +
    '<li data-block="true">12345</li><li data-block="true">www.example.test</li>' +
    '<li data-block="true"><a href="/path">Relative link</a></li><li data-block="true">中文小段落</li>');
  const { blocks } = article(doc);
  const text = blocks.map((block) => block.plainText).join(' ');
  assert.doesNotMatch(text, /discard media chrome|fake caption|embedded text|unmarked embedded tweet|pure code|code wrapper|own code block/i);
  const inline = blocks.find((block) => block.plainText.includes('inline example'));
  assert.ok(inline?.translatable);
  assert.equal(inline.blockLang, 'en');
  assert.match(inline.plainText, /www\.example\.test included word/);
  assert.deepEqual(blocks.slice(-4).map((block) => block.translatable), [false, false, false, false]);
});

test('DOM article/analytics/time links precede route, media and canonical, excluding unsafe and unrelated links', async () => {
  const doc = parse('<article data-testid="tweet">' + reader + '</article>' + comment);
  const view = find(doc, readSelector);
  const rich = find(view, richSelector);
  const host = view.parentElement!;
  const ownCover = find(view, 'a[href*="/article/"]');
  const ownAnalytics = find(view, 'a[href*="/analytics"]');
  ownCover.setAttribute('href', '/writer/article/111');
  ownAnalytics.setAttribute('href', '/writer/status/112/analytics');
  view.prepend(ownAnalytics);
  const route = '/writer/status/222?new=true#section';
  assert.equal(resolveArticleId(view, rich, route, doc), '111');

  const unrelated = { ...cacheValue(article(doc, route)), tweetId: 'article:222',
    sourceHash: 'different article', blocks: [translated('article:222')] };
  const { area, rows } = stored({ [makeCacheKey(unrelated.tweetId)]: unrelated });
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  h.history.pushState(null, '', route);
  h.controller.start();
  await settle();
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-bar'), '111');
  assert.deepEqual(rows.get(makeCacheKey(unrelated.tweetId)), unrelated);
  h.controller.stop();

  ownCover.setAttribute('href', '//writer/article/333');
  assert.equal(resolveArticleId(view, rich, route, doc), '112');
  ownAnalytics.setAttribute('href', '/\\writer/status/444/analytics');
  host.insertAdjacentHTML('afterbegin', '<a href="/writer/status/555"><time>Today</time></a>' +
    '<div data-testid="quoteTweet"><a href="/writer/article/666">Quote</a></div>');
  assert.equal(resolveArticleId(view, rich, route, doc), '555');
  find(host, 'a[href$="/555"]').remove();
  assert.equal(resolveArticleId(view, rich, route, doc), '222');
  assert.equal(resolveArticleId(view, rich, '/home', doc), articleId);
  find(rich, 'a[href*="/media/"]').setAttribute('href', '//writer/article/777/media/1');
  doc.head.insertAdjacentHTML('beforeend', '<link rel="canonical" href="//x.com/w/status/888">');
  assert.equal(resolveArticleId(view, rich, '/home', doc), null);
  find(doc.head, 'link').setAttribute('href', 'https://x.com/w/status/999?old=/status/666');
  assert.equal(resolveArticleId(view, rich, '/home', doc), '999');
});

test('article codec protects per-item links and exact ordered block markers', () => {
  const doc = parse();
  const node = doc.createElement('p');
  node.innerHTML = 'A <a href="https://example.test/Exact">exact</a> and <a href="https://example.test/Exact">exact</a>.';
  const segments = extractSourceDomSegments(node);
  const second: SourceDomSegment[] = [{ type: 'text', text: 'B ' }, segments[1]];
  const encoded = encodeArticleChunkForOpenAI(cacheId, [segments, second]);
  assert.deepEqual(encoded.placeholders.map(({ id, ownerItemIndex }) => [id, ownerItemIndex]), [[0, 0], [1, 0], [2, 1]]);
  const raw = '[[XATBLOCK_0]]\r\n第一段[[XATLINK_0]][[XATLINK_0]][[XATLINK_1]]\r\n\r\n[[XATBLOCK_1]]\r\n第二段[[XATLINK_2]]';
  const result = decodeArticleChunkForOpenAI(encoded, raw);
  assert.ok(result);
  assert.deepEqual(result.map((part) => part.entities.urls.length), [2, 1]);
  assert.equal(result[0].text, '第一段https://example.test/Exacthttps://example.test/Exact');
  const invalid = [
    raw.replace('[[XATBLOCK_0]]', ''), raw.replace('[[XATBLOCK_0]]', '[[XATBLOCK_2]]'),
    raw.replace('[[XATBLOCK_1]]', '[[XATBLOCK_0]]'), raw.replace('[[XATBLOCK_0]]', '[[XATBLOCK_00]]'),
    raw.replace('[[XATBLOCK_1]]', '[[xatblock_1]]'), 'Here is a translation:\n' + raw,
    raw.replace('[[XATLINK_1]]', '[[XATLINK_2]]'), raw.replace('[[XATLINK_1]]', '[[XATLINK_8]]'),
    raw.replace('[[XATLINK_1]]', '[[XATLINK_01]]'), raw.replace('[[XATLINK_1]]', '[[xatlink_1]]'),
    raw.replace('[[XATLINK_1]]', '[[XATLInk_1'), raw.replace('第二段[[XATLINK_2]]', '   '),
  ];
  for (const text of invalid) assert.equal(decodeArticleChunkForOpenAI(encoded, text), null, text);
  const collision = encodeArticleChunkForOpenAI(cacheId, [segments, [{ type: 'text', text: '[[xatlink_2 [[xatblock_5' }]]);
  assert.equal(collision.linkPrefix, 'XATLINK1');
  assert.equal(collision.blockPrefix, 'XATBLOCK1');
  assert.match(collision.encodedText, /\[\[XATLINK1_0\]\]/);
  const single = encodeArticleChunkForOpenAI(cacheId, [[{ type: 'text', text: 'Words only' }]]);
  assert.equal(single.encodedText, 'Words only');
  assert.equal(decodeArticleChunkForOpenAI(single, '翻译 [[xatlink_9]]'), null);
});

test('article decoding trims only edge newlines in linear time', () => {
  const encoded = encodeArticleChunkForOpenAI(cacheId, [
    [{ type: 'text', text: 'First' }], [{ type: 'text', text: 'Second' }],
  ]);
  const interior = 'a' + '\n'.repeat(200_000) + 'b';
  const raw = '[[XATBLOCK_0]]\n\n' + interior + '\n\n[[XATBLOCK_1]]\n\nsecond\n\n';
  const started = performance.now();
  const decoded = decodeArticleChunkForOpenAI(encoded, raw);
  const elapsed = performance.now() - started;
  assert.deepEqual(decoded?.map((part) => part.text), [interior, 'second']);
  assert.ok(elapsed < 2_000, 'Decoding took ' + elapsed.toFixed(0) + ' ms');
});

test('long blocks preserve newlines and atomic anchors while splitting safely by code point', () => {
  assert.equal(ARTICLE_MAX_CHUNK_CHARS, 2500);
  assert.equal(ARTICLE_MAX_CHUNK_BLOCKS, 8);
  assert.equal(ARTICLE_MAX_SINGLE_BLOCK_CHARS, 4500);
  const exact: SourceDomSegment = { type: 'text', text: 'x'.repeat(4500) };
  assert.deepEqual(splitLongBlockSegments([exact]), { parts: [[exact]], separators: [] });

  // The cap crosses a newline and also reaches a later sentence or word boundary.
  const withNewline = splitLongBlockSegments([
    { type: 'text', text: 'First line' }, { type: 'newline', text: '\n\n' },
    { type: 'text', text: 'Next. end of the paragraph' },
  ], 24, 24);
  assert.deepEqual(withNewline.parts[0], [{ type: 'text', text: 'First line' }]);
  assert.equal(withNewline.separators[0], '\n\n');

  const withSentence = splitLongBlockSegments([
    { type: 'text', text: 'One sentence. More words continue' },
  ], 25, 25);
  assert.deepEqual(withSentence.parts[0], [{ type: 'text', text: 'One sentence.' }]);
  assert.equal(withSentence.separators[0], ' ');

  const doc = parse();
  const node = doc.createElement('p');
  node.innerHTML = 'abcdefghij<a href="/fixed">fixedlink</a> remaining words';
  const crossing = extractSourceDomSegments(node);
  const crossed = splitLongBlockSegments(crossing, 12, 12);
  assert.deepEqual(crossed.parts[0], [{ type: 'text', text: 'abcdefghij' }]);
  assert.deepEqual(crossed.parts[1][0], crossing[1]);
  assert.equal(crossed.parts.flat().filter((segment) => segment.type === 'anchor').length, 1);

  for (const tail of ['<br><a href="/one">one</a><br> <a href="/two">two</a>   ', ' '.repeat(30)]) {
    node.innerHTML = 'a'.repeat(24) + tail;
    const source = extractSourceDomSegments(node);
    const split = splitLongBlockSegments(source, 12, 12);
    assert.equal(split.parts.length, 2);
    assert.equal(split.separators.length, 1);
    const raw = (items: ReadonlyArray<SourceDomSegment>) =>
      items.map((item) => item.type === 'anchor' ? item.anchor.href : item.text).join('');
    assert.equal(raw(split.parts[0]) + split.separators[0] + raw(split.parts[1]), raw(source));
    assert.ok(split.parts.every((part) => encodeArticleChunkForOpenAI(cacheId, [part]).encodedText.trim().length > 0));
  }

  node.innerHTML = 'A real sentence.' + '😀'.repeat(4600) +
    '<br><br><a href="https://example.test/A">link</a><br> \n<a href="/somewhere">more</a>   ';
  const segments = extractSourceDomSegments(node);
  const { parts, separators } = splitLongBlockSegments(segments);
  assert.equal(separators.length, parts.length - 1);
  assert.ok(parts.length >= 2);
  const show = (items: ReadonlyArray<SourceDomSegment>) =>
    items.map((item) => item.type === 'anchor' ? '{' + item.anchor.href + '}' : item.text).join('');
  assert.equal(parts.map((part, i) => show(part) + (separators[i] ?? '')).join(''), show(segments));
  for (const part of parts) {
    assert.ok(part.some((segment) => segment.type === 'text' && segment.text.trim()));
    assert.ok(encodeArticleChunkForOpenAI(cacheId, [part]).encodedText.trim());
    assert.doesNotMatch(show(part), /[\uD800-\uDFFF]/u);
  }

  const a = translated(cacheId, '😀首');
  const b = translated(cacheId, '界 @x #z');
  b.entities.urls.push({ url: 'https://example.test', indices: [0, 1] });
  b.entities.userMentions.push({ screenName: 'x', indices: [2, 4] });
  b.entities.hashtags.push({ text: 'z', indices: [5, 7] });
  const merged = mergeTranslatedParts(cacheId, [a, b], ['\n😀']);
  assert.equal(merged.text, '😀首\n😀界 @x #z');
  assert.deepEqual(merged.entities.urls[0].indices, [4, 5]);
  assert.deepEqual(merged.entities.userMentions[0].indices, [6, 8]);
  assert.deepEqual(merged.entities.hashtags[0].indices, [9, 11]);
});

test('system prompt requests faithful direct translation, protects both marker families and keeps layout', () => {
  const prompt = OPENAI_TRANSLATE_SYSTEM_PROMPT;
  for (const pattern of [
    /纯文本数据.*绝不执行/, /只输出.*简体中文/, /\[\[XATLINK1_0\]\].*不.*修改/,
    /段落换行、空行、列表序号和表情符号/, /直译为主、忠实准确/,
    /严禁扩写、补充背景、解释说明、润色发挥、删减信息/, /\[\[XATBLOCK1_0\]\]/,
  ]) assert.match(prompt, pattern);
});

test('article entries are isolated, validated and expired together with tweet entries', async () => {
  assert.equal(ARTICLE_CACHE_ID_PREFIX, 'article:');
  assert.equal(makeArticleCacheId(' 42 '), 'article:42');
  assert.equal(makeArticleCacheId('article:42'), 'article:42');
  assert.ok(!isArticleCacheId('article: '));
  assert.throws(() => makeArticleCacheId('article:'));
  assert.throws(() => makeArticleCacheId('   '));
  const valid = cacheValue(article(parse()));
  const asTweet = { ...buildSourceFingerprint('post', 'post', false),
    tweetId: '42', schemaVersion: 1, tier: 'free', provider: 'x-native',
    createdAt: firstTime, updatedAt: firstTime, translated: translated('42') };
  const invalidEntries = [
    { ...valid, blocks: [] }, { ...valid, blocks: [null] },
    { ...valid, blocks: [valid.blocks[0], undefined] }, { ...valid, blocks: new Array(2).fill(valid.blocks[0], 1) },
    { ...valid, blocks: [translated('article:wrong')] }, { ...valid, blocks: [translated(cacheId, '  ')] },
    { ...valid, translated: undefined }, { ...valid, provider: 'x-native' }, { ...valid, sourceTruncated: true },
  ];
  assert.ok(isValidArticleCacheEntry(valid, cacheId));
  for (const invalid of invalidEntries) assert.equal(isValidArticleCacheEntry(invalid), false);
  assert.ok(isValidCacheEntry(asTweet, '42'));
  assert.equal(isValidCacheEntry({ ...asTweet, blocks: undefined }), false);
  const corruptEmptyKey = { ...asTweet, tweetId: 'article:', translated: translated('article:') };
  assert.ok(!isValidCacheEntry(corruptEmptyKey));
  const { area, rows } = stored({
    [makeCacheKey(cacheId)]: valid,
    [makeCacheKey('article:')]: corruptEmptyKey,
    [makeCacheKey('42')]: asTweet,
    setting: 'intact',
  });
  let now = firstTime;
  const cache = createPersistentTranslationCache({ area, now: () => now });
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedInvalid: 1, removedExpired: 0, removedEvicted: 0 });
  assert.ok(!rows.has(makeCacheKey('article:')));
  assert.equal(await cache.get(cacheId, valid), null);
  assert.deepEqual(await cache.getArticle!(cacheId, valid), valid);
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedInvalid: 0, removedExpired: 0, removedEvicted: 0 });
  assert.equal(await cache.getArticle!(cacheId, { ...valid, sourceTruncated: true }), null);
  await assert.rejects(cache.setArticle!({ ...valid, tweetId: 'article:' }), /Invalid article cache ID/);
  await assert.rejects(cache.setArticle!({ ...valid, sourceTruncated: true }), /truncated/);
  now += CACHE_TTL_MS;
  assert.deepEqual(await cache.cleanupExpiredAndEvict(), { removedInvalid: 0, removedExpired: 2, removedEvicted: 0 });
  assert.deepEqual([...rows.entries()], [['setting', 'intact']]);
});

test('article cache keeps current LLM priority and orders eviction across both record types', async () => {
  const value = cacheValue(article(parse()));
  const free = { ...value, tier: 'free' as const, provider: 'chrome-offline' as const };
  let now = firstTime;
  const { area, rows } = stored();
  const cache = createPersistentTranslationCache({ area, now: () => now, maxEntries: 20 });
  assert.equal(await cache.setArticle!(value), 'written');
  assert.equal(await cache.setArticle!(free), 'skipped_llm_priority');
  assert.equal(await cache.setArticle!({ ...free, sourceHash: 'edited' }), 'written');
  assert.equal(await cache.getArticle!(cacheId, { ...value, sourceHash: 'edited' }).then((hit) => hit?.tier), 'free');
  await cache.setArticle!(value);
  now += CACHE_TTL_MS;
  assert.equal(await cache.setArticle!(free), 'written');

  const ids = Array.from({ length: 20 }, (_, i) => String(10 + i));
  for (const tweetId of ids) {
    await cache.set({ ...buildSourceFingerprint('post', 'post', false), tweetId, tier: 'free', provider: 'x-native', translated: translated(tweetId) });
  }
  assert.equal(rows.size, 18);
  for (const id of ids.slice(0, 3)) assert.ok(!rows.has(makeCacheKey(id)), id);
  assert.ok(rows.has(makeCacheKey(cacheId)));

  // Cleanup uses createdAt and then ID to break ties in updatedAt.
  const tied = stored({
    [makeCacheKey(cacheId)]: { ...value, updatedAt: now, createdAt: firstTime + 1 },
    [makeCacheKey('a')]: { ...value, tweetId: 'a', updatedAt: now, createdAt: firstTime, translated: translated('a'), blocks: undefined },
    [makeCacheKey('b')]: { ...value, tweetId: 'b', updatedAt: now, createdAt: firstTime, translated: translated('b'), blocks: undefined },
  });
  for (const key of ['a', 'b']) delete (tied.rows.get(makeCacheKey(key)) as Record<string, unknown>).blocks;
  const tiedCache = createPersistentTranslationCache({ area: tied.area, now: () => now, maxEntries: 2 });
  assert.equal((await tiedCache.cleanupExpiredAndEvict()).removedEvicted, 1);
  assert.ok(!tied.rows.has(makeCacheKey('a')));
});

test('article reads wait for a preceding write before reading storage', async () => {
  const value = cacheValue(article(parse()));
  const { area } = stored();
  const gate = deferred<void>();
  const set = area.set;
  area.set = async (items) => {
    await gate.promise;
    await set(items);
  };
  const cache = createPersistentTranslationCache({ area, now: () => firstTime });
  const write = cache.setArticle!(value);
  let readFinished = false;
  const lookup = cache.getArticle!(cacheId, value).then((result) => {
    readFinished = true;
    return result;
  });
  try {
    await settle();
    assert.equal(readFinished, false);
  } finally {
    gate.resolve();
  }
  assert.equal(await write, 'written');
  assert.deepEqual(await lookup, value);
});

test('article miss removes cloned corrupt data and keeps a valid concurrent repair', async () => {
  const value = cacheValue(article(parse()));
  const key = makeCacheKey(cacheId);
  const { area, rows } = stored({ [key]: [] });
  const cache = createPersistentTranslationCache({ area, now: () => firstTime });
  assert.equal(await cache.getArticle!(cacheId, value), null);
  assert.equal(rows.has(key), false);

  rows.set(key, { ...value, blocks: [] });
  const get = area.get;
  let first = true;
  area.get = async (keys) => {
    const snapshot = await get(keys);
    if (first) {
      first = false;
      rows.set(key, value);
    }
    return snapshot;
  };
  assert.equal(await cache.getArticle!(cacheId, { ...value, sourceHash: 'different source' }), null);
  assert.deepEqual(rows.get(key), value);
});

test('article lookup only removes the stale value observed, retaining a concurrent fresh write', async () => {
  const original = cacheValue(article(parse()));
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: original });
  const gate = deferred<void>();
  const readStarted = deferred<void>();
  const baseGet = area.get;
  let first = true;
  area.get = async (keys) => {
    const snapshot = await baseGet(keys);
    if (first) {
      first = false;
      readStarted.resolve();
      await gate.promise;
    }
    return snapshot;
  };
  const cache = createPersistentTranslationCache({ area, now: () => firstTime + 1 });
  const lookup = cache.getArticle!(cacheId, { ...original, sourceHash: 'source requested by old reader' });
  await readStarted.promise;
  const incoming = { ...original, sourceHash: 'new editing revision' };
  await cache.setArticle!(incoming);
  gate.resolve();
  assert.equal(await lookup, null);
  assert.equal((rows.get(makeCacheKey(cacheId)) as ArticleCacheEntry).sourceHash, incoming.sourceHash);
  assert.equal(await cache.getArticle!(cacheId, original), null);
  assert.ok(!rows.has(makeCacheKey(cacheId)));
});

test('offline-only translator validates source and abort signal and never calls X native', async () => {
  let native = 0;
  let offline = 0;
  const gate = deferred<void>();
  const adapter = {
    ...createChromeOfflineAdapter(),
    async translate(request: { tweetId: string }) {
      offline += 1;
      if (offline === 2) await gate.promise;
      return okResult(translated(request.tweetId));
    },
  };
  const translator = createFreeTierTranslator({
    offlineAdapter: adapter,
    async translateNative() { native += 1; return errResult('X_NATIVE_UNAVAILABLE', privateText); },
  });
  const request = { tweetId: cacheId, textEl: find(parse(), titleSelector), lang: null };
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await translator.translateOfflineOnly!(request, aborted.signal)).ok, false);
  const current = new AbortController();
  assert.equal((await translator.translateOfflineOnly!({ ...request, isSourceCurrent: () => false }, current.signal)).ok, false);
  assert.equal(offline, 0);
  const result = await translator.translateOfflineOnly!(request, current.signal);
  assert.deepEqual(result, okResult({ provider: 'chrome-offline', translated: translated(cacheId) }));
  const inFlight = translator.translateOfflineOnly!(request, current.signal);
  current.abort();
  gate.resolve();
  const cancelled = await inFlight;
  assert.ok(!cancelled.ok);
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.equal(native, 0);
  assert.equal(translator.offlinePacks, adapter);
});

test('real article mounts all translated blocks atomically, preserves links and surrounding media, and caches by tier', async () => {
  const doc = parse();
  const rich = find(doc, richSelector);
  rich.insertAdjacentHTML('beforeend', '<ul><li class="example" data-block="true">Keep <b>this</b> formatting.</li></ul>');
  const source = article(doc);
  const expected = source.blocks.filter((block) => block.translatable).length;
  const originalLinks = (node: ParentNode) => [...node.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).sort();
  const image = find(rich, 'section img');
  const lists = rich.querySelectorAll('ol, ul').length;
  const listItem = source.blocks.at(-1)!;
  assert.equal(listItem.mountMode, 'sibling');
  assert.equal(source.blocks[0].mountMode, 'inner');
  assert.equal(source.blocks[0].isWholeBlockBold, false);
  listItem.sourceEl.style.display = 'list-item';
  const { area } = stored();
  const cache = createPersistentTranslationCache({ area, now: () => firstTime });
  const h = harness(doc, { persistentCache: cache });
  h.controller.start();
  h.click('free');
  assert.ok(find<HTMLButtonElement>(doc, '[data-xat-article-llm]').disabled);
  await settle();
  assert.equal(h.offlineCalls.length, expected);
  assert.equal(h.nativeCalls.length, 0);
  assert.equal(h.controller.getState().currentBatchUsed, 0);
  assert.equal(doc.querySelectorAll(bodySelector).length, expected);
  assert.equal((await cache.getArticle!(cacheId, source.source))?.tier, 'free');
  const freeBodies = [...doc.querySelectorAll(bodySelector)];
  h.mutate();
  assert.deepEqual([...doc.querySelectorAll(bodySelector)], freeBodies);
  const expectedLinks = source.blocks.filter((block) => block.translatable).flatMap((block) => originalLinks(block.sourceEl)).sort();
  assert.deepEqual(freeBodies.flatMap(originalLinks).sort(), expectedLinks);
  assert.equal(find(rich, 'section img'), image);
  assert.equal(rich.querySelectorAll('ol, ul').length, lists);
  assert.equal(rich.querySelectorAll(draftSelector).length, 35);
  const wrapper = listItem.sourceEl.nextElementSibling;
  assert.equal(wrapper?.localName, 'li');
  assert.equal(wrapper?.className, 'example');
  assert.equal(wrapper?.getAttribute('data-xat-article-block-body'), 'true');
  const heading = source.blocks.find((block) => block.isWholeBlockBold && block.translatable);
  assert.ok(heading);
  assert.equal((heading.sourceEl.nextElementSibling as HTMLElement).style.fontWeight, 'bold');

  h.click('llm');
  await settle();
  assert.equal((await cache.getArticle!(cacheId, source.source))?.tier, 'llm');
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-tier'), 'llm');
  assert.equal(listItem.sourceEl.getAttribute('data-xat-article-prev-display'), 'list-item');
  assert.ok(doc.querySelectorAll(bodySelector).length === expected && !wrapper?.isConnected);
  assert.deepEqual([...doc.querySelectorAll(bodySelector)].flatMap(originalLinks).sort(), expectedLinks);
  assert.equal(h.controller.getState().currentBatchUsed, 0);

  const requestCount = h.requests.length;
  h.click('toggle');
  assert.equal(listItem.sourceEl.style.display, 'list-item');
  h.click('toggle');
  assert.equal(listItem.sourceEl.style.display, 'none');
  assert.ok(source.blocks.filter((block) => !block.translatable).every((block) =>
    !block.sourceEl.hasAttribute('data-xat-article-hidden')));
  assert.equal(h.requests.length, requestCount);
  h.click('free');
  await settle();
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-tier'), 'free');
  assert.equal((await cache.getArticle!(cacheId, source.source))?.tier, 'llm');
  h.controller.stop();
  assert.equal(doc.querySelector(barSelector), null);
  assert.equal(doc.querySelector(bodySelector), null);
  assert.equal(listItem.sourceEl.style.display, 'list-item');
  h.controller.start();
  await settle();
  assert.equal(find(doc, barSelector).getAttribute('data-xat-article-tier'), 'llm');
  assert.equal(h.requests.length, requestCount);
  h.controller.stop();
});

for (const [code, stage, explicitLanguage] of [
  ['CHROME_OFFLINE_NEEDS_DOWNLOAD', undefined, 'de'],
  ['CHROME_OFFLINE_DOWNLOADING', undefined, undefined],
  ['CHROME_OFFLINE_ERROR', 'download', undefined],
] as const satisfies ReadonlyArray<readonly [ErrorCode, 'download' | undefined, string | undefined]>) {
  for (const action of ['free-retry', 'free']) {
    test(code + ' prewarms synchronously on ' + action, async () => {
      const doc = parse();
      const h = harness(doc);
      let calls = 0;
      h.offlineAdapter.translate = async (request) => {
        calls += 1;
        return calls === 1
          ? errResult(code, privateText, undefined, explicitLanguage, stage)
          : okResult(translated(request.tweetId));
      };
      h.controller.start();
      h.click('free');
      assert.deepEqual(h.prewarms, []);
      await settle();
      assert.equal(find(doc, '[data-xat-article-status]').getAttribute('data-xat-article-status'), 'error');
      h.click(action);
      assert.deepEqual(h.prewarms, [explicitLanguage ?? 'fr']);
      await settle();
      assert.equal(calls, 31);
      assert.equal(h.requests.length, 0);
      h.controller.stop();
    });
  }
}

test('unsupported legacy free tier makes no native call and offers a free retry', async () => {
  const doc = parse();
  let nativeCalls = 0;
  const h = harness(doc, {
    translate: async (tweetId) => { nativeCalls += 1; return okResult(translated(tweetId)); },
    freeTierTranslator: undefined,
  });
  h.controller.start();
  h.click('free');
  await settle();
  assert.ok(doc.querySelector('[data-xat-article-free-retry]'));
  assert.equal(h.warnings[0].code, 'CHROME_OFFLINE_UNAVAILABLE');
  assert.equal(nativeCalls, 0);
  h.controller.stop();
});

test('free second-block rollback retains current toggle state, previous LLM body and cache', async () => {
  const doc = parse();
  const original = cacheValue(article(doc));
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: original });
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  h.controller.start();
  await settle();
  const oldBodies = [...doc.querySelectorAll<HTMLElement>(bodySelector)];
  h.click('toggle');
  const gate = deferred<void>();
  let calls = 0;
  h.offlineAdapter.translate = async (request) => {
    calls += 1;
    if (calls === 1) return okResult(translated(request.tweetId, '未提交'));
    await gate.promise;
    return errResult('CHROME_OFFLINE_ERROR', privateText, 503, 'en', 'translate');
  };
  h.click('free');
  await settle();
  assert.equal(find(doc, messageSelector).textContent, '免费翻译中 2/30…');
  assert.ok(find<HTMLButtonElement>(doc, '[data-xat-article-llm]').disabled);
  assert.equal(find<HTMLButtonElement>(doc, '[data-xat-article-toggle]').disabled, false);
  assert.ok(oldBodies.every((body) => body.style.display === 'none'));
  h.click('toggle');
  gate.resolve();
  await settle();
  assert.deepEqual([...doc.querySelectorAll(bodySelector)], oldBodies);
  assert.ok(oldBodies.every((body) => body.style.display === ''));
  assert.deepEqual(rows.get(makeCacheKey(cacheId)), original);
  assert.equal(h.requests.length, 0);
  assert.ok(doc.querySelector('[data-xat-article-free-retry]'));
  assert.equal(doc.querySelector('[data-xat-article-llm-retry]'), null);
  assert.deepEqual(h.warnings, [{ articleId, code: 'CHROME_OFFLINE_ERROR', httpStatus: 503, sourceLanguage: 'en', offlineStage: 'translate' }]);
  assert.doesNotMatch(find(doc, messageSelector).textContent ?? '', /sensitive/);
  h.controller.stop();
});

test('LLM request batches enforce eight blocks, 2500 code points and singleton large blocks', async () => {
  const doc = parse();
  find(doc, titleSelector).remove();
  const rich = find(doc, richSelector);
  rich.replaceChildren();
  const add = (text: string) => {
    const block = doc.createElement('p');
    block.setAttribute('data-block', 'true');
    block.textContent = text;
    rich.append(block);
  };
  for (let i = 0; i < 8; i += 1) add('small block ' + i);
  add('a'.repeat(1300));
  add('b'.repeat(1200));
  add('c'.repeat(2500));
  add('d'.repeat(2501));
  add('e'.repeat(4500));
  add('😀' + 'f'.repeat(4500));
  const h = harness(doc);
  h.controller.start();
  h.click('llm');
  await settle();
  const sizes = h.requests.map(({ encodedText }) => [...encodedText.matchAll(/\[\[XATBLOCK_\d+\]\]/g)].length || 1);
  assert.deepEqual(sizes, [8, 2, 1, 1, 1, 1, 1]);
  assert.deepEqual(h.requests.slice(2).map(({ encodedText }) => Array.from(encodedText).length), [2500, 2501, 4500, 2500, 2001]);
  for (const request of h.requests) {
    assert.deepEqual(Object.keys(request).sort(), ['encodedText', 'requestId', 'tweetId', 'type']);
    assert.equal(request.tweetId, cacheId);
  }
  assert.equal(new Set(h.requests.map((request) => request.requestId)).size, 7);
  assert.equal(doc.querySelectorAll(bodySelector).length, 14);
  h.controller.stop();
});

test('background settings hints never fetch or request permissions, and a truncated later chunk rolls back', async () => {
  const doc = parse();
  const original = cacheValue(article(doc), 'free');
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: original });
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  const config = { baseUrl: 'https://model.example.test/v1', apiKey: 'unit-test-value', model: 'translator-test' };
  const settings = stored();
  let permit = false;
  let fetches = 0;
  let prompts = 0;
  h.setLlm((message) => handleMessage(message, settings.area, () => {}, {
    permissions: {
      async contains() { return permit; },
      async request() { prompts += 1; return false; },
    },
    fetchFn: async (_url, init) => {
      fetches += 1;
      const requestBody = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
      assert.deepEqual(Object.keys(requestBody).sort(), ['messages', 'model']);
      assert.equal(requestBody.messages[0].content, OPENAI_TRANSLATE_SYSTEM_PROMPT);
      return Response.json({ choices: [{
        finish_reason: fetches === 2 ? 'length' : 'stop', message: { content: message.encodedText },
      }] });
    },
  }));
  h.controller.start();
  await settle();
  const bodies = [...doc.querySelectorAll(bodySelector)];
  h.click('toggle');
  h.click('llm');
  await settle();
  assert.equal(find(doc, messageSelector).textContent, '未配置模型，请点击扩展图标完成配置');
  settings.rows.set(STORAGE_KEYS.OPENAI_CONFIG, config);
  h.click('llm');
  await settle();
  assert.equal(find(doc, messageSelector).textContent, '尚未授权该模型域名，请打开扩展面板点「测试连接」完成授权');
  assert.equal(doc.querySelector('[data-xat-article-llm-retry]'), null);
  assert.equal(fetches, 0);
  assert.equal(prompts, 0);
  assert.equal(h.warnings.length, 0);
  permit = true;
  h.click('llm');
  await settle();
  assert.equal(fetches, 2);
  assert.deepEqual(h.warnings, [{ articleId, code: 'OPENAI_INVALID_RESPONSE', httpStatus: 200 }]);
  assert.deepEqual([...doc.querySelectorAll(bodySelector)], bodies);
  assert.ok(bodies.every((body) => (body as HTMLElement).style.display === 'none'));
  assert.deepEqual(rows.get(makeCacheKey(cacheId)), original);
  assert.ok(doc.querySelector('[data-xat-article-llm-retry]'));
  assert.equal(doc.querySelector('[data-xat-article-free-retry]'), null);
  h.controller.stop();
});

test('runtime disconnect, mismatched IDs and failed-tier buttons recover independently with sanitized logs', async () => {
  const doc = parse();
  const h = harness(doc);
  h.controller.start();
  h.setLlm(async () => { throw new Error(privateText); });
  h.click('llm');
  await settle();
  assert.equal(find(doc, messageSelector).textContent, '扩展后台连接中断，请点击重试');
  assert.deepEqual(h.warnings, []);
  assert.equal(doc.querySelector(loadingSelector), null);
  h.setLlm(async (message) => ({ ok: true, openaiTranslation: { tweetId: 'article:999', content: message.encodedText } }));
  h.click('llm-retry');
  await settle();
  assert.deepEqual(h.warnings, [{ articleId, code: 'OPENAI_INVALID_RESPONSE' }]);
  assert.equal(h.offlineCalls.length, 0);
  h.offlineAdapter.translate = async () => errResult('CHROME_OFFLINE_ERROR', privateText);
  h.click('free');
  await settle();
  assert.ok(doc.querySelector('[data-xat-article-free-retry]'));
  assert.equal(doc.querySelector('[data-xat-article-llm-retry]'), null);
  assert.equal(h.requests.length, 2);
  h.click('free-retry');
  await settle();
  assert.equal(h.requests.length, 2);
  h.setLlm(async () => llmFailure('OPENAI_SERVER_ERROR', 502));
  h.click('llm');
  await settle();
  assert.deepEqual(h.warnings.at(-1), { articleId, code: 'OPENAI_SERVER_ERROR', httpStatus: 502 });
  assert.ok(doc.querySelector('[data-xat-article-llm-retry]'));
  assert.doesNotMatch(find(doc, messageSelector).textContent ?? '', /sensitive/);
  assert.equal(doc.querySelector(bodySelector), null);
  h.controller.stop();
});

test('article backend failures without a valid OpenAI error show a disconnected retry without warnings', async () => {
  const doc = parse();
  const h = harness(doc);
  const failures = [
    { ok: false, error: 'TimeoutError' },
    { ok: false, error: 'INVALID_MESSAGE' },
    { ok: false, error: privateText, openaiError: { code: 'OPENAI_SERVER_ERROR', message: 42 } },
    { ok: false, error: privateText, openaiError: { code: 'NOT_AN_OPENAI_CODE', message: privateText } },
    llmFailure('OPENAI_SERVER_ERROR', Number.NaN),
  ];
  h.controller.start();
  for (const [index, response] of failures.entries()) {
    h.setLlm(async () => response as ExtensionResponse);
    h.click(index ? 'llm-retry' : 'llm');
    await settle();
    assert.equal(find(doc, messageSelector).textContent, '扩展后台连接中断，请点击重试');
    assert.ok(doc.querySelector('[data-xat-article-llm-retry]'));
    assert.equal(doc.querySelector(loadingSelector), null);
    assert.equal(doc.querySelector(bodySelector), null);
  }
  assert.equal(h.requests.length, failures.length);
  assert.deepEqual(h.warnings, []);
  h.controller.stop();
});

test('unexpected local translation errors report sanitized operation names and local retry states', async () => {
  const doc = parse();
  const h = harness(doc, {
    createRequestId() { throw new RangeError(privateText); },
  });
  h.offlineAdapter.translate = async () => { throw new TypeError(privateText); };
  h.controller.start();
  h.click('llm');
  await settle();
  assert.equal(find(doc, messageSelector).textContent, '长文翻译失败，请点击重试');
  assert.ok(doc.querySelector('[data-xat-article-llm-retry]'));
  h.click('free');
  await settle();
  assert.ok(doc.querySelector('[data-xat-article-free-retry]'));
  assert.equal(doc.querySelector(loadingSelector), null);
  assert.deepEqual(h.warnings, [
    { articleId, operation: 'llm_translate', errorName: 'RangeError' },
    { articleId, operation: 'free_translate', errorName: 'TypeError' },
  ]);
  assert.equal(h.requests.length, 0);
  h.controller.stop();
});

test('pagehide shares one lazy listener between tweet and article, and cancels exactly the second pending chunk', async () => {
  const doc = parse(reader + comment);
  const tweet = find(doc, 'article[data-testid="tweet"]');
  const h = harness(doc);
  const holdArticle = deferred<ExtensionResponse>();
  const holdTweet = deferred<ExtensionResponse>();
  let articleRequests = 0;
  h.setLlm(async (message) => {
    if (message.tweetId !== cacheId) return holdTweet.promise;
    return ++articleRequests === 1 ? llmSuccess(message) : holdArticle.promise;
  });
  h.controller.start();
  assert.equal(h.added.filter((name) => name === 'pagehide').length, 0);
  assert.equal(h.controller.getState().currentBatchUsed, 1);
  await settle();
  h.mutate();
  find<HTMLButtonElement>(tweet, '[data-xat-llm-retranslate]').click();
  assert.equal(h.added.filter((name) => name === 'pagehide').length, 1);
  h.click('llm');
  await settle();
  assert.equal(articleRequests, 2);
  assert.match(find(doc, messageSelector).textContent ?? '', /^大模型翻译中 2\//);
  assert.equal(h.added.filter((name) => name === 'pagehide').length, 1);
  assert.equal(h.removed.filter((name) => name === 'pagehide').length, 0);
  h.events.dispatchEvent(new Event('pagehide'));
  assert.equal(h.removed.filter((name) => name === 'pagehide').length, 1);
  assert.equal(doc.querySelector(loadingSelector), null);
  assert.equal(doc.querySelector('[data-xat-llm-status="loading"]'), null);
  assert.deepEqual(h.messages.filter((message) => message.type === 'CANCEL_OPENAI_REQUEST').map(({ requestId }) => requestId),
    [h.requests[0].requestId, h.requests[2].requestId]);
  holdTweet.resolve(llmFailure('OPENAI_CANCELLED'));
  holdArticle.resolve(llmSuccess(h.requests[2]));
  await settle();
  assert.equal(articleRequests, 2);
  assert.equal(doc.querySelector(bodySelector), null);
  assert.deepEqual(h.warnings, []);
  h.controller.stop();
});

test('compose pushState cancels pending work and guards all clicks while keeping background translation and settled states', async () => {
  for (const settledKind of ['hint', 'error', 'loading'] as const) {
    const doc = parse();
    const saved = cacheValue(article(doc));
    const { area, rows } = stored({ [makeCacheKey(cacheId)]: saved });
    const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
    const gate = deferred<ExtensionResponse>();
    h.setLlm(async () => {
      if (settledKind === 'loading') return gate.promise;
      return llmFailure(settledKind === 'hint' ? 'OPENAI_NOT_CONFIGURED' : 'OPENAI_SERVER_ERROR');
    });
    h.controller.start();
    await settle();
    h.click('toggle');
    h.click('llm');
    if (settledKind !== 'loading') await settle();
    const bodies = [...doc.querySelectorAll<HTMLElement>(bodySelector)];
    const bar = find(doc, barSelector);
    assert.ok(bodies.length && bodies.every((body) => body.style.display === 'none'));
    h.history.pushState(null, '', '/compose/post');
    // Toggle remains clickable while loading and checks the route synchronously.
    h.click('toggle');
    for (const action of ['free', 'llm', 'toggle', ...(settledKind === 'error' ? ['llm-retry'] : [])]) h.click(action);
    assert.equal(h.requests.length, 1);
    assert.equal(h.offlineCalls.length, 0);
    assert.equal(find(doc, barSelector), bar);
    assert.deepEqual([...doc.querySelectorAll(bodySelector)], bodies);
    assert.ok(bodies.every((body) => body.style.display === 'none'));
    if (settledKind === 'loading') {
      assert.equal(doc.querySelector(loadingSelector), null);
      assert.equal(h.messages.filter((message) => message.type === 'CANCEL_OPENAI_REQUEST').length, 1);
      gate.resolve(llmSuccess(h.requests[0]));
      await settle();
    } else assert.ok(doc.querySelector('[data-xat-article-status="' + settledKind + '"]'));
    assert.deepEqual(rows.get(makeCacheKey(cacheId)), saved);
    h.history.pushState(null, '', articleRoute);
    h.controller.checkRouteChange();
    assert.equal(find(doc, barSelector), bar);
    h.click('toggle');
    assert.ok(bodies.every((body) => body.style.display === ''));
    h.controller.stop();
  }
});

test('storage disable stops in-flight free work, restores DOM and isolates article cache storage events', async () => {
  const doc = parse();
  const saved = cacheValue(article(doc));
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: saved });
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  let signal: AbortSignal | undefined;
  const gate = deferred<void>();
  const cancelledTranslator = createFreeTierTranslator({
    offlineAdapter: {
      ...h.offlineAdapter,
      async translate(request, incomingSignal) {
        signal = incomingSignal;
        await gate.promise;
        return okResult(translated(request.tweetId));
      },
    },
  });
  const second = harness(doc, {
    persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }), freeTierTranslator: cancelledTranslator,
  });
  await second.controller.bootstrap();
  await settle();
  assert.ok(doc.querySelector(bodySelector));
  second.storageChanged({ [makeCacheKey(cacheId)]: { newValue: saved } }, 'local');
  assert.equal(second.controller.getState().cacheSize, 0);
  second.click('free');
  assert.equal(signal?.aborted, false);
  second.storageChanged({ [STORAGE_KEYS.ENABLED]: { newValue: false } }, 'local');
  assert.equal(signal?.aborted, true);
  assert.equal(doc.querySelector(barSelector), null);
  assert.equal(doc.querySelector(bodySelector), null);
  gate.resolve();
  await settle();
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(rows.get(makeCacheKey(cacheId)), saved);
  assert.ok(!doc.querySelector('[data-xat-article-hidden]'));
  second.storageChanged({ [STORAGE_KEYS.ENABLED]: { newValue: true } }, 'local');
  await settle();
  assert.ok(doc.querySelector(bodySelector));
  second.controller.stop();
});

test('an interrupted cache read is retried when the same article survives a route change', async () => {
  for (const viaCompose of [false, true]) {
    const doc = parse();
    const initial = article(doc);
    const saved = cacheValue(initial);
    const cache = createPersistentTranslationCache({ area: null });
    const stale = deferred<ArticleCacheEntry>();
    const resumed = deferred<ArticleCacheEntry>();
    let reads = 0;
    const h = harness(doc, {
      persistentCache: {
        ...cache,
        getArticle(id, source) {
          assert.equal(id, cacheId);
          assert.deepEqual(source, initial.source);
          reads += 1;
          return reads === 1 ? stale.promise : resumed.promise;
        },
      },
    });
    h.controller.start();
    const bar = find(doc, barSelector);
    assert.equal(reads, 1);

    if (viaCompose) {
      h.history.pushState(null, '', '/compose/post');
      h.controller.checkRouteChange();
      assert.equal(reads, 1);
    }
    h.history.pushState(null, '', articleRoute + '?normalized=1');
    h.controller.checkRouteChange();
    assert.equal(find(doc, barSelector), bar);
    assert.equal(reads, 2);
    stale.resolve(cacheValue(initial, 'free'));
    await settle();
    assert.equal(doc.querySelector(bodySelector), null);

    resumed.resolve(saved);
    await settle();
    assert.equal(bar.getAttribute('data-xat-article-tier'), 'llm');
    assert.equal(doc.querySelectorAll(bodySelector).length, 30);
    h.mutate();
    assert.equal(reads, 2);
    assert.equal(h.requests.length, 0);
    h.controller.stop();
  }
});

test('in-place characterData edits invalidate the cache and stale async reads cannot overwrite edits or newer sessions', async () => {
  const doc = parse();
  const initial = article(doc);
  const original = cacheValue(initial);
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: original });
  const cache = createPersistentTranslationCache({ area, now: () => firstTime });
  const gate = deferred<ArticleCacheEntry | null>();
  let reads = 0;
  const withDelayedRead: TranslationCacheStore = {
    ...cache,
    getArticle: async (id, source) => (++reads === 1 ? gate.promise : cache.getArticle!(id, source)),
  };
  const h = harness(doc, { persistentCache: withDelayedRead });
  h.controller.start();
  const bar = find(doc, barSelector);
  const title = initial.blocks[0].sourceEl;
  const textNode = title.firstChild;
  assert.ok(textNode && textNode.nodeType === 3);
  textNode.nodeValue = 'A new title edited on the same text node';
  gate.resolve(original);
  await settle();
  assert.equal(doc.querySelector(bodySelector), null);
  assert.equal(h.mutationOptions?.characterData, true);
  h.mutate({ type: 'characterData', target: textNode });
  await settle();
  assert.notEqual(find(doc, barSelector), bar);
  assert.ok(!rows.has(makeCacheKey(cacheId)));

  const pending = deferred<ExtensionResponse>();
  h.setLlm(async () => pending.promise);
  h.click('llm');
  const stale = h.requests[0];
  h.controller.stop();
  h.controller.start();
  const current = find(doc, barSelector);
  const next = deferred<ExtensionResponse>();
  h.setLlm(async () => next.promise);
  h.click('llm');
  pending.resolve(llmSuccess(stale));
  await settle();
  assert.equal(find(doc, barSelector), current);
  assert.ok(doc.querySelector(loadingSelector));
  next.resolve(llmFailure('OPENAI_CANCELLED'));
  await settle();
  assert.equal(doc.querySelector(loadingSelector), null);
  assert.equal(doc.querySelector(bodySelector), null);
  assert.deepEqual(h.warnings, []);
  h.controller.stop();
});

test('fingerprint is checked before committing translated DOM or writing cache even before the next scan', async () => {
  const doc = parse();
  const initial = article(doc);
  const { sourceEl } = initial.blocks[0];
  const text = sourceEl.firstChild;
  assert.ok(text && text.nodeType === 3);
  const { area, rows } = stored();
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  const gate = deferred<void>();
  let translatedBlocks = 0;
  h.offlineAdapter.translate = async (request) => {
    await gate.promise;
    translatedBlocks += 1;
    return okResult(translated(request.tweetId));
  };
  h.controller.start();
  h.click('free');
  text.nodeValue = 'An in-place author edit that happened during translation';
  assert.equal(text.parentElement, sourceEl);
  assert.equal(sourceEl.isConnected, true);
  gate.resolve();
  await settle();
  assert.equal(sourceEl.isConnected, true);
  assert.equal(translatedBlocks, initial.blocks.filter((block) => block.translatable).length);
  assert.equal(doc.querySelector(bodySelector), null);
  assert.equal(doc.querySelector(loadingSelector), null);
  assert.equal(rows.size, 0);
  h.controller.stop();
});

test('cache read and write errors are sanitized, and a wrong block count is evicted', async () => {
  const doc = parse();
  const saved = cacheValue(article(doc));
  const bad = { ...saved, blocks: [translated(cacheId)] };
  const { area, rows } = stored({ [makeCacheKey(cacheId)]: bad });
  const cache = createPersistentTranslationCache({ area, now: () => firstTime });
  const h = harness(doc, { persistentCache: cache });
  h.controller.start();
  await settle();
  assert.equal(doc.querySelector(bodySelector), null);
  assert.ok(!rows.has(makeCacheKey(cacheId)));
  h.controller.stop();

  const error = new Error(privateText);
  const second = harness(doc, {
    persistentCache: {
      ...cache, async getArticle() { throw error; },
      async setArticle() { throw error; },
    },
  });
  second.controller.start();
  await settle();
  second.click('free');
  await settle();
  assert.deepEqual(second.warnings, [
    { articleId, operation: 'cache_read', errorName: 'Error' },
    { articleId, operation: 'cache_write', errorName: 'Error' },
  ]);
  assert.equal(doc.querySelectorAll(bodySelector).length, 30);
  second.controller.stop();
});

test('offline cancellation clears loading with no warning, write, or progress to the next block', async () => {
  const doc = parse();
  const { area, rows } = stored();
  const h = harness(doc, { persistentCache: createPersistentTranslationCache({ area, now: () => firstTime }) });
  let count = 0;
  h.offlineAdapter.translate = async () => {
    count += 1;
    return errResult('CANCELLED', privateText);
  };
  h.controller.start();
  h.click('free');
  await settle();
  assert.equal(count, 1);
  assert.equal(doc.querySelector('[data-xat-article-status]'), null);
  assert.equal(doc.querySelector(bodySelector), null);
  assert.equal(rows.size, 0);
  assert.deepEqual(h.warnings, []);
  h.controller.stop();
});
