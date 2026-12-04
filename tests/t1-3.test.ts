import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { extractFeedCandidate } from '../src/content/extractor.ts';
import { extractOriginalAnchors, extractOriginalSnapshot, normalizeHrefKey, sanitizeImageSrc } from '../src/content/format-guard.ts';
import { createContentController } from '../src/content/index.ts';
import { clearAllLoadingStates, clearLoadingState, mountTranslation } from '../src/content/renderer.ts';
import { parseNativeTranslationResponse } from '../src/content/x-native-adapter.ts';
import { errResult } from '../src/shared/errors.ts';
import type { Result, StructuredError, TranslatedPost } from '../src/shared/errors.ts';

const fixtures = resolve(import.meta.dirname, 'fixtures/x-dom');
const plainFixture = 'foreign-plain-and-links.html';
const mentionFixture = 'foreign-mention-and-quote.html';
const cardFixture = 'foreign-with-link-card.html';
const emojiFixture = 'skip-chinese-and-emoji.html';
const plainTweetId = '1000000000000000001';
const sampleUrl = 'https://t.co/sampleLink01';
const nativeResponse: unknown = JSON.parse(readFileSync(resolve(fixtures, 'native-translate-response.sample.json'), 'utf8'));

function loadFixture(name: string): Document {
  const html = readFileSync(resolve(fixtures, name), 'utf8');
  return parseHTML(`<!doctype html><html><body>${html}</body></html>`).document as unknown as Document;
}

function find<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector);
  assert.ok(element, selector);
  return element;
}

function originalText(doc: Document): HTMLElement {
  return find(doc, '[data-testid="tweetText"]');
}

function indices(text: string, token: string): [number, number] {
  const index = text.indexOf(token);
  assert.ok(index >= 0, token);
  const start = Array.from(text.slice(0, index)).length;
  return [start, start + Array.from(token).length];
}

function translated(text: string, entities: Partial<TranslatedPost['entities']> = {}): TranslatedPost {
  return { tweetId: plainTweetId, text, entities: { urls: [], userMentions: [], hashtags: [], ...entities } };
}

function renderAndCheck(
  original: HTMLElement,
  post: TranslatedPost,
  expected: { hrefs: string[]; paragraphs: number; listItems: number; images: number },
): HTMLElement {
  const originalSnapshot = extractOriginalSnapshot(original);
  assert.deepEqual([...new Set(originalSnapshot.anchors.map(({ href }) => href))].sort(), [...expected.hrefs].sort());
  assert.equal(originalSnapshot.layout.paragraphCount, expected.paragraphs);
  assert.equal(originalSnapshot.layout.blankLineCount, expected.paragraphs - 1);
  assert.equal(originalSnapshot.layout.listItemCount, expected.listItems);
  assert.equal(originalSnapshot.emojis.length, expected.images);

  const root = mountTranslation(original, post);
  assert.equal(root.getAttribute('data-xat-state'), 'translated');
  assert.equal(original.nextElementSibling, root);
  assert.equal(original.style.display, 'none');
  const body = find(root, '[data-xat-body]');
  const paragraphs = [...body.querySelectorAll<HTMLElement>('[data-xat-paragraph]')];
  assert.ok(paragraphs.length >= expected.paragraphs, `paragraphs: ${paragraphs.length} < ${expected.paragraphs}`);
  assert.ok(body.querySelectorAll('[data-xat-line][data-xat-list-item]').length >= expected.listItems);
  for (const paragraph of paragraphs.slice(1)) assert.equal(paragraph.style.marginTop, '0.75em');
  assert.equal(body.querySelectorAll('img[data-xat-emoji="true"]').length, expected.images);

  const anchors = [...body.querySelectorAll<HTMLAnchorElement>('a[href]')];
  for (const href of expected.hrefs) {
    const matches = anchors.filter((anchor) => anchor.getAttribute('href') === href);
    assert.equal(matches.length, 1, href);
    const [anchor] = matches;
    assert.ok(anchor.textContent?.trim(), href);
    for (let el: HTMLElement | null = anchor; el && el !== root.parentElement; el = el.parentElement) {
      assert.notEqual(el.style.display, 'none', href);
      assert.equal(el.hasAttribute('hidden'), false, href);
    }
    if (/^https?:/i.test(href)) {
      assert.equal(anchor.getAttribute('target'), '_blank');
      assert.equal(anchor.getAttribute('rel'), 'noopener noreferrer nofollow');
    }
    let parentClicks = 0;
    const onParentClick = () => { parentClicks += 1; };
    root.addEventListener('click', onParentClick);
    anchor.click();
    root.removeEventListener('click', onParentClick);
    assert.equal(parentClicks, 0, href);
  }
  return body;
}

test('single external link keeps the exact split-label X shortlink and paragraph spacing', () => {
  const original = originalText(loadFixture(plainFixture));
  assert.ok(original.querySelector('a[href] span[aria-hidden="true"]'));
  const text = `全球更新。\n\n包含多个地区。\n\n正在上线。\n\n${sampleUrl}`;
  const body = renderAndCheck(original, translated(text, {
    urls: [{ indices: indices(text, sampleUrl), url: sampleUrl, displayUrl: 'example.com/index/bringing' }],
  }), { hrefs: [sampleUrl], paragraphs: 4, listItems: 0, images: 0 });
  assert.equal(find(body, '[data-xat-line] a').textContent, 'example.com/index/bringing');
  assert.equal(body.querySelector('[data-xat-preserved-links]'), null);
});

test('multiple external links keep case-sensitive shortlink paths and reuse original host spelling', () => {
  const original = originalText(loadFixture(plainFixture));
  const anchor = find<HTMLAnchorElement>(original, 'a[href]');
  const upperPath = 'HTTPS://T.CO/AbCdEf';
  const lowerPath = 'https://t.co/abcdef';
  anchor.setAttribute('href', upperPath);
  const second = anchor.cloneNode(true) as HTMLAnchorElement;
  second.setAttribute('href', lowerPath);
  second.textContent = 'example.com/second';
  anchor.after(' · ', second);
  const nativeUpper = 'https://t.co/AbCdEf';
  const text = `🎉 全球更新。\n\n包含多个地区。\n\n正在上线。\n\n${nativeUpper} 和 ${lowerPath}`;
  const body = renderAndCheck(original, translated(text, {
    urls: [lowerPath, nativeUpper].map((url) => ({ indices: indices(text, url), url })),
  }), { hrefs: [upperPath, lowerPath], paragraphs: 4, listItems: 0, images: 0 });
  assert.deepEqual([...body.querySelectorAll('[data-xat-line] a')].map((a) => a.getAttribute('href')), [upperPath, lowerPath]);
  assert.equal(body.querySelector('[data-xat-preserved-links]'), null);
});

function addHashtag(original: HTMLElement, href: string, label: string): HTMLAnchorElement {
  const anchor = find<HTMLAnchorElement>(original, 'a[href]').cloneNode(false) as HTMLAnchorElement;
  anchor.setAttribute('href', href);
  anchor.textContent = label;
  original.append(' ', anchor);
  return anchor;
}

test('mention and both hashtag URL forms reuse exact X hrefs without a duplicate fallback', () => {
  const original = originalText(loadFixture(mentionFixture));
  assert.ok(original.querySelector('div a[href="/sample_partner"]'));
  assert.deepEqual(extractOriginalAnchors(original).map(({ normalizedKey, matchTokens }) => ({ normalizedKey, matchTokens })), [
    { normalizedKey: 'mention:sample_partner', matchTokens: ['@sample_partner'] },
  ]);
  const hashtag = '/hashtag/AI?src=hashtag_click';
  const search = '/search?q=%23CloudAI&src=hashtag_click#ignored';
  addHashtag(original, hashtag, '#AI');
  addHashtag(original, search, '#CloudAI');
  assert.deepEqual(normalizeHrefKey('/hashtag/%41I?src=hashtag_click#ignored', false), { kind: 'hashtag', key: 'hashtag:ai' });
  assert.deepEqual(normalizeHrefKey(search, false), { kind: 'hashtag', key: 'hashtag:cloudai' });

  const text = '客户可以在自己的数据中心运行模型。\n\n与 @SAMPLE_PARTNER 合作，支持 #ai 和 ＃CloudAI。';
  const body = renderAndCheck(original, translated(text, {
    userMentions: [{ indices: indices(text, '@SAMPLE_PARTNER'), screenName: 'SAMPLE_PARTNER' }],
    hashtags: [{ indices: indices(text, '#ai'), text: 'ai' }, { indices: indices(text, '＃CloudAI'), text: 'CloudAI' }],
  }), { hrefs: ['/sample_partner', hashtag, search], paragraphs: 2, listItems: 0, images: 0 });
  assert.equal(body.querySelector('[data-xat-preserved-links]'), null);
  assert.equal(body.querySelectorAll('[data-xat-line]').length, 2, 'inline mention wrapper creates no line break');
});

test('Twemoji images replace matching glyphs in place, preserve duplicate counts, and fall back to the original paragraph edges', () => {
  const doc = loadFixture(emojiFixture);
  const image = find<HTMLImageElement>(doc, '[data-testid="tweetText"] img');
  const original = image.parentElement;
  assert.ok(original);
  const src = 'https://abs.twimg.com/emoji/v2/svg/1f924.svg';
  assert.equal(image.getAttribute('src'), src);
  assert.equal(image.getAttribute('alt'), '🤤');
  assert.match(originalText(doc).textContent ?? '', /🤣🤣/u);

  const span = find(original, 'span');
  const [first, second] = (span.textContent ?? '').replace(/\r\n/g, '\n').split('\n\n');
  assert.ok(first && second);
  const leading = image.cloneNode(true) as HTMLImageElement;
  leading.setAttribute('alt', '🤤\uFE0F');
  span.replaceChildren(leading, `${first} 🤤\n\n`, image.cloneNode(true), second);
  const unsafe = image.cloneNode(true) as HTMLImageElement;
  unsafe.setAttribute('src', '//example.com/emoji.svg');
  original.appendChild(unsafe);
  assert.deepEqual(extractOriginalSnapshot(original).emojis.map(({ paragraphIndex, position }) => [paragraphIndex, position]), [
    [0, 'leading'], [1, 'leading'], [1, 'trailing'],
  ]);

  const expected = { hrefs: [], paragraphs: 2, listItems: 0, images: 3 };
  const inline = renderAndCheck(original, translated('🤤 第一段保留原生 🤤 和 🤣。\n\n🤤 第二段内容 🤤\uFE0F'), expected);
  const lines = inline.querySelectorAll('[data-xat-line]');
  assert.equal(lines[0].firstChild?.nodeName, 'IMG');
  assert.equal(lines[0].textContent?.trim(), '第一段保留原生 🤤 和 🤣。');
  assert.equal(lines[1].firstChild?.nodeName, 'IMG');
  assert.equal(lines[1].lastChild?.nodeName, 'IMG');
  assert.equal(lines[1].textContent?.trim(), '第二段内容');
  const images = [...inline.querySelectorAll('img')];
  assert.deepEqual(images.map((img) => img.getAttribute('alt')), ['🤤\uFE0F', '🤤', '🤤']);
  assert.ok(images.every((img) => img.getAttribute('src') === src && img.getAttribute('draggable') === 'false'));

  const fallback = renderAndCheck(original, translated('第一段含一个原生 🤤。\n\n第二段丢了表情。'), expected);
  const fallbackLines = fallback.querySelectorAll('[data-xat-line]');
  assert.equal(fallbackLines[0].firstChild?.nodeName, 'IMG');
  assert.equal(fallbackLines[0].textContent, '第一段含一个原生 🤤。');
  assert.equal(fallbackLines[1].firstChild?.nodeName, 'IMG');
  assert.equal(fallbackLines[1].lastChild?.nodeName, 'IMG');
  assert.equal(fallbackLines[1].textContent, '第二段丢了表情。');
  for (const value of ['javascript:alert(1)', 'data:image/png;base64,abc', '/emoji.svg', '//example.com/emoji.svg', 'https://example.com/\u0000emoji.svg']) {
    assert.equal(sanitizeImageSrc(value), null, value);
  }

  image.setAttribute('alt', '🤤🤣');
  const compound = renderAndCheck(original, translated('🤤 第一段保留原生 🤤。\n\n🤤 第二段内容 🤤🤣 后续'), expected);
  const finalLine = compound.querySelectorAll('[data-xat-line]')[1];
  const compoundImage = find(finalLine, 'img[alt="🤤🤣"]');
  assert.equal(compoundImage.previousSibling?.textContent, ' 第二段内容 ');
  assert.equal(compoundImage.nextSibling?.textContent, ' 后续');
});

test('blank lines survive intact and collapsed paragraphs recover at safe sentence or clause boundaries', () => {
  const original = originalText(loadFixture(plainFixture));
  const expected = { hrefs: [sampleUrl], paragraphs: 4, listItems: 0, images: 0 };
  const preserved = renderAndCheck(original, translated(`全球更新。\r\n\r\n覆盖多个地区。\r\n\r\n正在上线。\r\n\r\n${sampleUrl}`), expected);
  assert.equal(preserved.querySelectorAll('[data-xat-paragraph]').length, 4);
  const singleBreaks = renderAndCheck(original, translated(`全球更新\n覆盖多个地区\n正在上线\n${sampleUrl}`), expected);
  assert.equal(singleBreaks.querySelectorAll('[data-xat-paragraph]').length, 4);

  const collapsed = renderAndCheck(original, translated(`他们说「全球更新！」覆盖多个地区；正在上线。${sampleUrl}`), expected);
  const paragraphs = [...collapsed.querySelectorAll('[data-xat-paragraph]')];
  assert.deepEqual(paragraphs.slice(0, 3).map((part) => part.textContent), ['他们说「全球更新！」', '覆盖多个地区；', '正在上线。']);
  assert.equal(find(paragraphs[3], 'a').getAttribute('href'), sampleUrl);
});

test('list markers survive normal and collapsed line breaks without touching inline links', () => {
  const original = originalText(loadFixture(plainFixture));
  const doc = original.ownerDocument;
  const span = find(original, 'span');
  span.replaceChildren('Release notes:\r\n- Global coverage', doc.createElement('br'), '• Regional rollout', doc.createElement('br'), '1. Details ');
  assert.equal(extractOriginalSnapshot(original).layout.lineCount, 4);
  const expected = { hrefs: [sampleUrl], paragraphs: 1, listItems: 3, images: 0 };
  for (const text of [
    `更新内容：\n- 全球覆盖\n• 地区上线\n1. ${sampleUrl}`,
    `更新内容： - 全球覆盖• 地区上线 1. ${sampleUrl}`,
  ]) {
    const body = renderAndCheck(original, translated(text), expected);
    const lines = [...body.querySelectorAll('[data-xat-list-item]')];
    assert.deepEqual(lines.map((line) => line.textContent?.trim().slice(0, 2)), ['- ', '• ', '1.']);
    assert.equal(find(lines[2], 'a').getAttribute('href'), sampleUrl);
    assert.equal(body.querySelectorAll('[data-xat-paragraph]').length, 1);
  }
});

test('missing links are restored once and plain text links are revived without cutting longer tokens', () => {
  const original = originalText(loadFixture(mentionFixture));
  const hashtag = '/hashtag/AI?src=hashtag_click';
  const tag = addHashtag(original, hashtag, '#AI');
  original.append(' ', tag.cloneNode(true));
  const shortlink = find<HTMLAnchorElement>(originalText(loadFixture(plainFixture)), 'a[href]');
  original.append(' ', original.ownerDocument.importNode(shortlink, true));
  const expected = { hrefs: ['/sample_partner', hashtag, sampleUrl], paragraphs: 2, listItems: 0, images: 0 };

  const missing = renderAndCheck(original, translated('客户可以在自己的数据中心运行模型。\n\n请查看详情。'), expected);
  assert.equal(find(missing, '[data-xat-preserved-links]').querySelectorAll('a[href]').length, 3);

  const text = `请保留 #AIAgent、mail@sample_partner 和 ${sampleUrl}Suffix。\n\n联系 ＠SAMPLE_PARTNER，看 ＃Ai 或 ${sampleUrl}。`;
  const revived = renderAndCheck(original, translated(text, {
    urls: [{ indices: [1, 8], url: sampleUrl }],
  }), expected);
  assert.equal(revived.querySelector('[data-xat-preserved-links]'), null);
  assert.deepEqual([...revived.querySelectorAll('[data-xat-line] a')].map((a) => a.textContent), [
    '＠SAMPLE_PARTNER', '＃Ai', 'example.com/index/bringing',
  ]);
  assert.equal(find(revived, '[data-xat-line]').textContent, `请保留 #AIAgent、mail@sample_partner 和 ${sampleUrl}Suffix。`);

  const readable = renderAndCheck(original, translated('请查看产品更新。\n\n联系 @sample_partner 看 #AI 和 example.com/index/bringing。'), expected);
  assert.equal(readable.querySelector('[data-xat-preserved-links]'), null);
  assert.equal(find(readable, '[data-xat-line] a[href^="https:"]').textContent, 'example.com/index/bringing');
});

function addPost(doc: Document, fixture: string): HTMLElement {
  const article = doc.importNode(find(loadFixture(fixture), 'article[data-testid="tweet"]'), true);
  doc.body.appendChild(article);
  return article;
}

function candidate(article: Element): NonNullable<ReturnType<typeof extractFeedCandidate>> {
  const extracted = extractFeedCandidate(article);
  assert.ok(extracted);
  return extracted;
}

function stateOf(textEl: HTMLElement, state: 'loading' | 'failed' | 'translated'): HTMLElement {
  const stateEl = textEl.nextElementSibling;
  assert.ok(stateEl?.matches(`[data-xat-root][data-xat-state="${state}"]`), state);
  return stateEl as HTMLElement;
}

function assertLoading(textEl: HTMLElement): HTMLElement {
  assert.notEqual(textEl.style.display, 'none');
  assert.equal(textEl.hasAttribute('data-xat-hidden'), false);
  const root = stateOf(textEl, 'loading');
  assert.equal(root.getAttribute('role'), 'status');
  assert.equal(root.getAttribute('aria-live'), 'polite');
  assert.equal(find(root, '[data-xat-status="loading"]').textContent, '翻译中…');
  assert.equal(root.querySelector('button, [role="dialog"]'), null);
  return root;
}

function createHarness(doc: Document, initialRoute = '/home') {
  let route = initialRoute;
  const win = new EventTarget();
  const frames: Array<() => void> = [];
  const calls: Array<{ tweetId: string; signal: AbortSignal; complete: (result: Result<TranslatedPost>) => void }> = [];
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];
  const controller = createContentController({
    doc,
    win,
    getRouteKey: () => route,
    scheduleFrame: (callback) => { frames.push(callback); },
    createIntersectionObserver: () => ({
      root: null, rootMargin: '', thresholds: [], observe() {}, unobserve() {}, disconnect() {}, takeRecords: () => [],
    }),
    createMutationObserver: () => ({ observe() {}, disconnect() {}, takeRecords: () => [] }),
    translate: (tweetId, signal) => new Promise((complete) => calls.push({ tweetId, signal, complete })),
    warn: (message, context) => warnings.push({ message, context }),
  });
  controller.start();
  return {
    controller, calls, warnings, frames,
    navigate: (next: string) => { route = next; win.dispatchEvent(new Event('popstate')); },
    flushFrames: () => frames.splice(0).forEach((callback) => callback()),
    succeed: (call: number) => {
      const request = calls[call];
      const result = parseNativeTranslationResponse(request.tweetId, nativeResponse);
      assert.equal(result.ok, true);
      request.complete(result);
    },
  };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

const failureCases: ReadonlyArray<{ code: StructuredError['code']; label: string; httpStatus?: number }> = [
  { code: 'X_NATIVE_UNAVAILABLE', label: '暂无法获取 X 原生翻译' },
  { code: 'X_NATIVE_RATE_LIMITED', label: '翻译暂时受限', httpStatus: 429 },
  { code: 'NETWORK_ERROR', label: '网络异常，翻译失败' },
  { code: 'INVALID_RESPONSE', label: '翻译结果异常', httpStatus: 200 },
];

for (const { code, label, httpStatus } of failureCases) {
  test(`${code} keeps the original, warns with redacted fields and translates once after retry`, async (t) => {
    const doc = loadFixture(plainFixture);
    const article = find(doc, 'article');
    const { textEl, tweetId } = candidate(article);
    const original = textEl.textContent;
    const h = createHarness(doc);
    t.after(h.controller.stop);

    h.controller.handleArticleVisible(article);
    assert.equal(assertLoading(textEl).getAttribute('data-xat-root'), tweetId);
    assert.equal(h.frames.length, 0, 'loading mounts synchronously');
    assert.equal(textEl.textContent, original);
    h.calls[0].complete(errResult(code, 'ct0=SENSITIVE_RESPONSE_BODY', httpStatus));
    await settle();
    assert.equal(h.frames.length, 1);
    h.flushFrames();

    const failed = stateOf(textEl, 'failed');
    clearLoadingState(textEl);
    assert.equal(stateOf(textEl, 'failed'), failed);
    assert.notEqual(textEl.style.display, 'none');
    assert.equal(textEl.textContent, original);
    assert.equal(find(failed, '[data-xat-status="failed"]').textContent, label);
    assert.deepEqual(h.warnings, [{
      message: '[x-auto-translate] translation failed',
      context: httpStatus === undefined ? { tweetId, code } : { tweetId, code, httpStatus },
    }]);
    h.controller.handleArticleVisible(article);
    assert.equal(h.calls.length, 1, 'visible failure does not automatically retry');
    assert.equal(stateOf(textEl, 'failed'), failed);

    const retry = find<HTMLButtonElement>(failed, 'button[data-xat-retry="true"]');
    assert.equal(retry.textContent, '重试');
    assert.equal(retry.getAttribute('type'), 'button');
    assert.ok(doc.defaultView);
    const event = new doc.defaultView.Event('click', { bubbles: true, cancelable: true });
    let cardClicks = 0;
    article.addEventListener('click', () => { cardClicks += 1; });
    retry.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(cardClicks, 0);
    const loading = assertLoading(textEl);
    retry.click();
    h.controller.handleArticleVisible(article);
    assert.equal(stateOf(textEl, 'loading'), loading);
    assert.deepEqual(h.calls.map((call) => call.tweetId), [tweetId, tweetId]);

    h.succeed(1);
    await settle();
    h.controller.handleArticleVisible(article);
    assert.equal(h.frames.length, 1);
    h.flushFrames();
    const root = stateOf(textEl, 'translated');
    clearLoadingState(textEl);
    assert.equal(stateOf(textEl, 'translated'), root);
    assert.match(find(root, '[data-xat-body]').textContent ?? '', /我们正在扩大/);
    assert.equal(textEl.style.display, 'none');
    assert.equal(textEl.textContent, original);
    assert.equal(doc.querySelectorAll('[data-xat-root]').length, 1);
    assert.equal(h.controller.getState().pendingTargetCount, 0);
  });
}

test('duplicate targets share one request and a CANCELLED response clears loading without warning', async (t) => {
  const doc = loadFixture(plainFixture);
  const article = find(doc, 'article');
  const textEl = candidate(article).textEl;
  const h = createHarness(doc);
  t.after(h.controller.stop);
  h.controller.handleArticleVisible(article);
  const copy = doc.body.appendChild(article.cloneNode(true) as HTMLElement);
  const copyText = candidate(copy).textEl;
  h.controller.handleArticleVisible(copy);
  assertLoading(textEl);
  assertLoading(copyText);
  assert.equal(h.calls.length, 1);

  h.calls[0].complete(errResult('CANCELLED', 'cancelled'));
  await settle();
  assert.equal(h.frames.length, 0);
  assert.deepEqual(h.warnings, []);
  assert.equal(doc.querySelectorAll('[data-xat-root]').length, 0);
  assert.equal(h.controller.getState().pendingTargetCount, 0);
});

for (const nextRoute of ['/compose/post', '/i/chat', '/sample_org/status/1000000000000000003']) {
  test(`switching to ${nextRoute} clears loading awaiting its render frame and preserves background states`, async (t) => {
    const doc = loadFixture(plainFixture);
    const successPost = find(doc, 'article');
    const failPost = addPost(doc, mentionFixture);
    const waitingPost = addPost(doc, cardFixture);
    const successText = candidate(successPost).textEl;
    const failText = candidate(failPost).textEl;
    const waitingText = candidate(waitingPost).textEl;
    const h = createHarness(doc);
    t.after(h.controller.stop);

    h.controller.handleArticleVisible(successPost);
    h.succeed(0);
    await settle();
    h.flushFrames();
    const success = stateOf(successText, 'translated');
    h.controller.handleArticleVisible(failPost);
    h.calls[1].complete(errResult('NETWORK_ERROR', 'network failed'));
    await settle();
    h.flushFrames();
    const failed = stateOf(failText, 'failed');
    h.controller.handleArticleVisible(waitingPost);
    assertLoading(waitingText);
    h.calls[2].complete(errResult('INVALID_RESPONSE', 'waiting for frame'));
    await settle();
    assert.equal(h.frames.length, 1);
    assertLoading(waitingText);

    h.navigate(nextRoute);
    assert.equal(doc.querySelectorAll('[data-xat-state="loading"]').length, 0, 'cleared before the stale frame runs');
    assert.equal(stateOf(successText, 'translated'), success);
    assert.equal(stateOf(failText, 'failed'), failed);
    if (nextRoute.startsWith('/sample_org/')) {
      h.controller.handleArticleVisible(waitingPost);
      const newLoading = assertLoading(waitingText);
      h.flushFrames();
      assert.equal(stateOf(waitingText, 'loading'), newLoading, 'stale frame leaves new generation alone');
      h.calls[3].complete(errResult('CANCELLED', 'cancelled'));
      await settle();
    } else {
      find<HTMLButtonElement>(failed, 'button[data-xat-retry]').click();
      h.flushFrames();
      assert.equal(h.calls.length, 3, 'retry is inactive on skipped routes');
    }
    assert.equal(waitingPost.querySelector('[data-xat-root]'), null);
    assert.equal(h.controller.getState().pendingTargetCount, 0);
  });
}

for (const route of ['/sample_org/status/1000000000000000001', '/sample_org']) {
  test(`stop restores all originals and removes all three injected states on ${route}`, async (t) => {
    const doc = loadFixture(plainFixture);
    const successPost = find(doc, 'article');
    const failPost = addPost(doc, mentionFixture);
    const activePost = addPost(doc, cardFixture);
    const originals = [successPost, failPost, activePost].map((article) => candidate(article).textEl);
    originals[0].style.display = 'inline-block';
    const originalText = originals.map((element) => element.textContent);
    const h = createHarness(doc, route);
    t.after(h.controller.stop);

    h.controller.handleArticleVisible(successPost);
    h.succeed(0);
    await settle();
    h.flushFrames();
    const success = stateOf(originals[0], 'translated');
    h.controller.handleArticleVisible(failPost);
    h.calls[1].complete(errResult('NETWORK_ERROR', 'network failed'));
    await settle();
    h.flushFrames();
    const failed = stateOf(originals[1], 'failed');
    h.controller.handleArticleVisible(activePost);
    assertLoading(originals[2]);
    assert.equal(doc.querySelectorAll('[data-xat-root]').length, 3);
    clearAllLoadingStates(doc);
    assert.equal(stateOf(originals[0], 'translated'), success);
    assert.equal(stateOf(originals[1], 'failed'), failed);
    assert.equal(activePost.querySelector('[data-xat-root]'), null);
    h.controller.handleArticleVisible(activePost);
    assertLoading(originals[2]);

    h.controller.stop();
    assert.equal(h.calls[2].signal.aborted, true);
    h.succeed(2);
    await settle();
    h.flushFrames();
    assert.equal(doc.querySelectorAll('[data-xat-root], [data-xat-hidden], [data-xat-prev-display]').length, 0);
    assert.deepEqual(originals.map((element) => element.textContent), originalText);
    assert.equal(originals[0].style.display, 'inline-block');
    for (const element of originals) assert.notEqual(element.style.display, 'none');
    assert.equal(h.controller.getState().pendingTargetCount, 0);
  });
}
