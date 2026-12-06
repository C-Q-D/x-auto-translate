import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import {
  extractAnalyzableText,
  extractFeedCandidate,
  extractTweetId,
  isInsideNonTargetRegion,
  isInsideQuoteOrCard,
  isXArticleContainer,
} from '../src/content/extractor.ts';
import { createContentController } from '../src/content/index.ts';
import {
  createRouteObserver,
  extractPathnameFromRouteKey,
  isSkippedPathname,
} from '../src/content/route-observer.ts';
import { translateWithXNative } from '../src/content/x-native-adapter.ts';
import type { Result, TranslatedPost } from '../src/shared/errors.ts';

const fixtureDir = resolve(import.meta.dirname, 'fixtures/x-dom');
const plainFixture = 'foreign-plain-and-links.html';
const quoteFixture = 'foreign-mention-and-quote.html';
const cardFixture = 'foreign-with-link-card.html';
const chineseFixture = 'skip-chinese-and-emoji.html';
const shellFixture = 'skip-x-article-and-dm-shell.html';
const nativeResponse = readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8');
const articleSelector = 'article[data-testid="tweet"]';
const textSelector = '[data-testid="tweetText"]';
const statusSelector = 'a[href*="/status/"]';
const quoteSelector = '[role="link"][tabindex="0"]';
const cardSelector = '[data-testid="card.wrapper"]';

function loadFixture(filename: string): Document {
  const html = readFileSync(resolve(fixtureDir, filename), 'utf8');
  const { document } = parseHTML('<!doctype html><html><body>' + html + '</body></html>');
  return document as unknown as Document;
}

function find<E extends Element = HTMLElement>(root: ParentNode, selector: string): E {
  const element = root.querySelector<E>(selector);
  assert.ok(element, 'Expected fixture element ' + selector);
  return element;
}

function loadForeignFixture(filename = plainFixture) {
  const doc = loadFixture(filename);
  const article = find(doc, articleSelector);
  const candidate = extractFeedCandidate(article);
  assert.ok(candidate, 'Unmodified fixture must be eligible: ' + filename);
  return { doc, article, candidate };
}

function cloneArticle(article: Element): HTMLElement {
  return article.cloneNode(true) as HTMLElement;
}

function tweetId(article: Element): string {
  const id = extractTweetId(article);
  assert.ok(id, 'Expected fixture article with a valid status link');
  return id;
}

test('unmodified real fixtures identify the main post and skip Chinese and X Article samples', () => {
  const fixtures = [
    [plainFixture, '1000000000000000001', /Product updates are now included/],
    [quoteFixture, '1000000000000000002', /Customers can now run our models/],
    [cardFixture, '1000000000000000003', /Our new release improves/],
  ] as const;
  for (const [file, id, text] of fixtures) {
    const { article, candidate } = loadForeignFixture(file);
    assert.equal(candidate.tweetId, id);
    assert.equal(candidate.textEl, find(article, textSelector));
    assert.match(candidate.rawText, text);
    assert.doesNotMatch(candidate.rawText, /Quoted tweet content|External Link Preview Card Title/);
  }

  const chinese = loadFixture(chineseFixture);
  const samples = Array.from(chinese.querySelectorAll(articleSelector));
  assert.equal(samples.length, 3);
  const { article: foreign } = loadForeignFixture();
  for (const original of samples) {
    assert.equal(extractFeedCandidate(original), null);
    const article = cloneArticle(original);
    article.prepend(chinese.importNode(find(foreign, statusSelector), true));
    assert.equal(tweetId(article), tweetId(foreign));
    assert.equal(extractFeedCandidate(article), null);
  }

  const article = find(loadFixture(shellFixture), articleSelector);
  assert.equal(isXArticleContainer(article), true);
  assert.equal(extractFeedCandidate(article), null);
});

test('Chinese variants, pure links, emoji, digits, punctuation and symbols skip valid status links', () => {
  const { article: original } = loadForeignFixture();
  const cases = [
    ['zh', '今天看到这个消息，真的很开心。'],
    ['zh-Hant', '這篇文章回顧了臺灣交通與歷史發展。'],
    ['zh-TW', '這次軟體更新改善了使用體驗。'],
    ['zh-HK', '今日讀到一篇關於社區圖書館的報道。'],
    ['en', '這個軟體終於修好了，有時間可以試試。'],
    ['en', '这个版本已经修好，可以试试 Chrome 的新功能。'],
    ['en', '今晚可以試試 Chrome，新的功能終於準備好了。'],
    ['en', 'https://t.co/sampleLink01'],
    ['en', '🔥🤣'],
    ['en', '👩🏽‍💻👨‍👩‍👧‍👦'],
    ['en', '123456'],
    ['en', '2026-12-04'],
    ['en', '100%'],
    ['en', '$$$'],
    ['en', '...?!'],
    ['en', '①②③'],
  ];
  for (const [lang, text] of cases) {
    const article = cloneArticle(original);
    const body = find(article, textSelector);
    body.setAttribute('lang', lang);
    body.textContent = text;
    assert.equal(tweetId(article), tweetId(original));
    assert.equal(extractAnalyzableText(body), text);
    assert.equal(extractFeedCandidate(article), null, lang + ' ' + text);
  }

  const article = cloneArticle(original);
  const body = find(article, textSelector);
  const emoji = article.ownerDocument.importNode(find(loadFixture(chineseFixture), 'img[alt]'), true);
  emoji.setAttribute('alt', '🔥');
  body.replaceChildren(emoji);
  assert.equal(extractAnalyzableText(body), '');
  assert.equal(extractFeedCandidate(article), null);
});

test('absolute anchor labels are excluded from language analysis while the original text and DOM are preserved', () => {
  const { article: original } = loadForeignFixture();
  const bareLabel = 'example.com/blog/this-is-a-long-english-slug-for-the-update…';
  const cases = [
    ['', '', '', false],
    ['更新上線了 ', '', '更新上線了 ', false],
    ['Read ', ' today.', 'Read  today.', true],
  ] as const;

  for (const [before, after, expectedText, eligible] of cases) {
    const article = cloneArticle(original);
    const body = find(article, textSelector);
    const anchor = find(body, 'a[href]');
    const span = find(anchor, 'span');
    span.textContent = bareLabel;
    anchor.replaceChildren(span);
    anchor.setAttribute('href', '  HtTpS://t.co/sampleLink01  ');
    body.replaceChildren(before, anchor, after);
    const originalMarkup = article.outerHTML;
    assert.equal(extractAnalyzableText(body), expectedText);
    const candidate = extractFeedCandidate(article);
    if (eligible) {
      assert.ok(candidate);
      assert.equal(candidate.rawText, before + bareLabel + after);
    } else {
      assert.equal(candidate, null);
    }
    assert.equal(article.outerHTML, originalMarkup);
  }

  const { article } = loadForeignFixture(quoteFixture);
  assert.match(extractAnalyzableText(find(article, textSelector)), /@SamplePartner.*with #CloudAI/);
});

test('media-only posts skip both absent and empty tweetText', () => {
  const { doc, article: original } = loadForeignFixture();
  for (const [tag, testId] of [['img', 'tweetPhoto'], ['video', 'videoPlayer']]) {
    const article = cloneArticle(original);
    const media = doc.createElement(tag);
    media.setAttribute('data-testid', testId);
    article.appendChild(media);
    const body = find(article, textSelector);
    body.replaceChildren();
    assert.equal(tweetId(article), tweetId(original));
    assert.equal(extractFeedCandidate(article), null, tag + ' with empty tweetText');
    body.remove();
    assert.equal(extractFeedCandidate(article), null, tag + ' without tweetText');
  }
});

test('multiple quote wrappers and card wrappers cannot supply the main body or status link', () => {
  for (const [file, selector] of [[quoteFixture, quoteSelector], [cardFixture, cardSelector]]) {
    const { article: original } = loadForeignFixture(file);
    const article = cloneArticle(original);
    const outerBody = find(article, textSelector);
    const outerStatus = find(article, statusSelector);
    const wrapper = find(article, selector);
    const first = wrapper.cloneNode(false) as HTMLElement;
    first.textContent = 'Link preview control';
    const extra = wrapper.cloneNode(true) as HTMLElement;
    article.prepend(first, wrapper, extra);

    for (const [index, group] of [wrapper, extra].entries()) {
      let innerBody = group.querySelector(textSelector);
      if (!innerBody) {
        innerBody = outerBody.cloneNode(true) as Element;
        group.appendChild(innerBody);
      }
      const innerStatus = outerStatus.cloneNode(true) as HTMLElement;
      innerStatus.setAttribute('href', '/sample_partner/status/' + (index + 1));
      group.prepend(innerStatus);
      for (const element of [innerBody, innerStatus, find(innerStatus, 'time')]) {
        assert.equal(isInsideQuoteOrCard(article, element), true);
      }
    }

    assert.equal(extractFeedCandidate(article)?.textEl, outerBody);
    assert.equal(extractTweetId(article), tweetId(original));
    find(outerStatus, 'time').remove();
    assert.equal(extractTweetId(article), tweetId(original), 'fall back to outer status anchor');
    outerStatus.remove();
    assert.equal(extractTweetId(article), null, 'nested time and status anchors are ineligible');
    article.appendChild(outerStatus);
    outerBody.remove();
    assert.equal(extractTweetId(article), tweetId(original));
    assert.equal(extractFeedCandidate(article), null, 'only nested bodies remain');
  }
});

test('each X Article descendant marker and an enclosing article reader block an eligible post', () => {
  const { doc, article: original } = loadForeignFixture();
  const shell = loadFixture(shellFixture);
  const reader = find(shell, '[data-testid="twitterArticleReadView"]');
  const testIds = [
    'twitterArticleReadView',
    'twitterArticleRichTextView',
    'longformRichTextComponent',
    'twitter-article-title',
    'article-cover-image',
  ];
  for (const testId of testIds) {
    const article = cloneArticle(original);
    const mark = doc.importNode(reader, false);
    mark.setAttribute('data-testid', testId);
    article.appendChild(mark);
    assert.equal(tweetId(article), tweetId(original));
    assert.equal(isXArticleContainer(article), true, testId);
    assert.equal(extractFeedCandidate(article), null, testId);
  }

  const article = cloneArticle(original);
  assert.equal(isXArticleContainer(article), false);
  assert.ok(extractFeedCandidate(article));
  const readerClone = doc.importNode(reader, false);
  readerClone.appendChild(article);
  assert.equal(article.querySelector('[data-testid="twitterArticleReadView"]'), null);
  assert.equal(isXArticleContainer(article), true);
  assert.equal(extractFeedCandidate(article), null);
});

test('X Article markers inside quotes and link cards do not block the outer post', () => {
  const cover = find(loadFixture(shellFixture), '[data-testid="article-cover-image"]');
  for (const [file, selector] of [[quoteFixture, quoteSelector], [cardFixture, cardSelector]]) {
    const { doc, article, candidate } = loadForeignFixture(file);
    const wrapper = find(article, selector);
    article.prepend(wrapper);
    const nestedCover = doc.importNode(cover, false);
    const nestedTitle = doc.importNode(cover, false);
    nestedTitle.setAttribute('data-testid', 'twitter-article-title');
    wrapper.append(nestedCover, nestedTitle);

    assert.equal(isInsideQuoteOrCard(article, nestedCover), true);
    assert.equal(isInsideQuoteOrCard(article, nestedTitle), true);
    assert.equal(isXArticleContainer(article), false, file);
    const extracted = extractFeedCandidate(article);
    assert.ok(extracted, file);
    assert.equal(extracted.tweetId, candidate.tweetId);
    assert.equal(extracted.textEl, candidate.textEl);
    assert.equal(extracted.rawText, candidate.rawText);

    article.appendChild(nestedTitle);
    assert.equal(isXArticleContainer(article), true, file);
    assert.equal(extractFeedCandidate(article), null, file);
  }
});

test('controller only changes the main body and leaves navigation, composer, DM and engagement UI untouched', async (t) => {
  const { doc, article, candidate } = loadForeignFixture();
  const shell = loadFixture(shellFixture);
  const nav = find(shell, 'nav[role="navigation"]');
  const composer = find(shell, '[data-testid="tweetTextarea_0"]');
  const chat = find(shell, '[data-testid="xchatEmbedRoute"]');
  const drawer = chat.cloneNode(false) as HTMLElement;
  drawer.setAttribute('data-testid', 'DMDrawer');
  const editable = composer.cloneNode(false) as HTMLElement;
  editable.removeAttribute('data-testid');
  const untouched = [find(article, '[data-testid="User-Name"]'), find(article, '[role="group"]')];
  const guardedPosts: HTMLElement[] = [];

  for (const original of [nav, composer, chat, drawer, editable]) {
    const region = doc.importNode(original, true);
    const guardedPost = cloneArticle(article);
    region.appendChild(guardedPost);
    doc.body.appendChild(region);
    assert.equal(isInsideNonTargetRegion(guardedPost), true);
    assert.equal(tweetId(guardedPost), candidate.tweetId);
    assert.equal(extractFeedCandidate(guardedPost), null);
    guardedPosts.push(guardedPost);
    untouched.push(region);
  }

  const draftPost = cloneArticle(article);
  const draftBody = find(draftPost, textSelector);
  const draftEditor = doc.importNode(composer, true);
  draftEditor.appendChild(draftBody);
  draftPost.appendChild(draftEditor);
  doc.body.appendChild(draftPost);
  assert.equal(isInsideNonTargetRegion(draftPost), false);
  assert.equal(tweetId(draftPost), candidate.tweetId);
  assert.equal(extractFeedCandidate(draftPost), null);
  untouched.push(draftPost);
  const draftBeforeMainBody = doc.importNode(draftEditor, true);
  article.prepend(draftBeforeMainBody);
  assert.equal(extractFeedCandidate(article)?.textEl, candidate.textEl);
  untouched.push(draftBeforeMainBody);
  const markup = untouched.map((el) => el.outerHTML);

  const h = createHarness(doc);
  t.after(h.controller.stop);
  h.controller.start();
  h.intersections[0].show(...guardedPosts, draftPost, article);
  await settle();
  h.flushFrames();
  assert.deepEqual(h.fetchIds, [candidate.tweetId]);
  assert.equal(doc.querySelectorAll('[data-xat-root]').length, 1);
  assert.ok(article.querySelector('[data-xat-root]'));
  assert.deepEqual(untouched.map((el) => el.outerHTML), markup);
});

test('profile, pinned post, detail and reply variants retain their main body regardless of tabindex', () => {
  const profile = loadForeignFixture();
  const detail = loadForeignFixture(quoteFixture);
  const reply = loadForeignFixture(cardFixture);
  const variants = [
    [profile, '0', true],
    [detail, '-1', false],
    [reply, '0', false],
  ] as const;
  for (const [{ doc, article: original, candidate }, tabIndex, pinned] of variants) {
    const article = cloneArticle(original);
    article.setAttribute('tabindex', tabIndex);
    if (pinned) {
      const context = doc.createElement('span');
      context.setAttribute('data-testid', 'socialContext');
      context.textContent = 'Pinned';
      article.prepend(context);
    }
    const extracted = extractFeedCandidate(article);
    assert.equal(extracted?.tweetId, candidate.tweetId);
    assert.equal(extracted?.textEl, find(article, textSelector));
    assert.equal(extracted?.rawText, candidate.rawText);
  }
});

test('route skipping follows exact path segments and strips query and hash', () => {
  for (const path of [
    '/messages', '/messages/123', '/i/chat', '/i/chat/room', '/compose/post', '/MESSAGES',
    '/compose', '/MESSAGES?t=1#start', '/i/chat#start?room=2',
  ]) {
    assert.equal(isSkippedPathname(path), true, path);
  }
  for (const path of [
    '/messages_bot', '/compose_demo', '/i/chatbot', '/home', '/OpenAI', '/OpenAI/status/123',
    '/home?next=/messages', '/home#/compose/post',
  ]) {
    assert.equal(isSkippedPathname(path), false, path);
  }
  assert.equal(extractPathnameFromRouteKey('/home?x=1#abc'), '/home');
  assert.equal(extractPathnameFromRouteKey('/home#abc?x=1'), '/home');
  assert.equal(extractPathnameFromRouteKey('#only'), '/');
  assert.equal(extractPathnameFromRouteKey(''), '/');
});

test('route observer compares full keys, coalesces captured clicks and disconnects idempotently', () => {
  const doc = loadFixture(plainFixture);
  const win = new EventTarget();
  const microtasks: Array<() => void> = [];
  const changes: Array<[string, string]> = [];
  const clickOptions: Array<boolean | EventListenerOptions | undefined> = [];
  let route = '/home';
  const observer = createRouteObserver({
    getRouteKey: () => route,
    onRouteChange: (next, prev) => changes.push([next, prev]),
    win,
    doc: {
      addEventListener: (type, listener, options) => {
        clickOptions.push(options);
        doc.addEventListener(type, listener, options);
      },
      removeEventListener: (type, listener, options) => {
        clickOptions.push(options);
        doc.removeEventListener(type, listener, options);
      },
    },
    scheduleMicrotask: (callback) => microtasks.push(callback),
  });
  assert.equal(observer.getCurrentRouteKey(), '/home');
  assert.equal(observer.checkNow(), false);
  doc.body.click();
  doc.body.click();
  assert.equal(microtasks.length, 1);
  route = '/home?following=1';
  microtasks.splice(0).forEach((callback) => callback());
  assert.deepEqual(changes, [[route, '/home']]);
  route += '#first';
  win.dispatchEvent(new Event('hashchange'));
  assert.deepEqual(changes[1], [route, '/home?following=1']);
  assert.equal(observer.getCurrentRouteKey(), route);

  doc.body.click();
  assert.equal(microtasks.length, 1);
  observer.disconnect();
  observer.disconnect();
  assert.deepEqual(clickOptions, [true, true]);
  route = '/not-observed';
  microtasks.splice(0).forEach((callback) => callback());
  doc.body.click();
  win.dispatchEvent(new Event('popstate'));
  win.dispatchEvent(new Event('hashchange'));
  assert.equal(microtasks.length, 0);
  assert.equal(observer.checkNow(), false);
  assert.equal(changes.length, 2);
});

function makeIntersectionObserver(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
  const observed = new Set<Element>();
  let disconnects = 0;
  const observer: IntersectionObserver = {
    root: options?.root ?? null,
    rootMargin: options?.rootMargin ?? '',
    thresholds: [],
    observe: (target) => observed.add(target),
    unobserve: (target) => observed.delete(target),
    disconnect: () => { disconnects += 1; },
    takeRecords: () => [],
  };
  return {
    observer,
    observed,
    get disconnects() { return disconnects; },
    show: (...targets: Element[]) => {
      const entries = targets.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry);
      callback(entries, observer);
    },
  };
}

function makeMutationObserver(callback: MutationCallback) {
  const observed: Node[] = [];
  let disconnects = 0;
  const observer: MutationObserver = {
    observe: (target) => observed.push(target),
    disconnect: () => { disconnects += 1; },
    takeRecords: () => [],
  };
  return {
    observer,
    observed,
    get disconnects() { return disconnects; },
    fire: () => callback([], observer),
  };
}

function createHarness(doc: Document, initialRoute = '/home', fetchFn: typeof fetch = async () => new Response(nativeResponse)) {
  let route = initialRoute;
  const win = Object.assign(new EventTarget(), { navigation: new EventTarget() });
  const frames: Array<() => void> = [];
  const microtasks: Array<() => void> = [];
  const intersections: Array<ReturnType<typeof makeIntersectionObserver>> = [];
  const mutations: Array<ReturnType<typeof makeMutationObserver>> = [];
  const adapterRuns: Array<Promise<Result<TranslatedPost>>> = [];
  const fetchIds: string[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  const controller = createContentController({
    doc,
    getRouteKey: () => route,
    win,
    scheduleFrame: (callback) => frames.push(callback),
    scheduleMicrotask: (callback) => microtasks.push(callback),
    createIntersectionObserver: (callback, options) => {
      const intersection = makeIntersectionObserver(callback, options);
      intersections.push(intersection);
      return intersection.observer;
    },
    createMutationObserver: (callback) => {
      const mutation = makeMutationObserver(callback);
      mutations.push(mutation);
      return mutation.observer;
    },
    translate: (id, signal) => {
      const result = translateWithXNative(id, signal, {
        getCookie: () => 'ct0=test_csrf',
        fetchFn: (input, init) => {
          const request = JSON.parse(String(init?.body)) as { id: string };
          fetchIds.push(request.id);
          return fetchFn(input, init);
        },
      });
      adapterRuns.push(result);
      return result;
    },
    warn: (_message, context) => warnings.push(context),
  });
  return {
    controller,
    win,
    frames,
    microtasks,
    intersections,
    mutations,
    adapterRuns,
    fetchIds,
    warnings,
    setRoute: (next: string) => { route = next; },
    flushFrames: () => frames.splice(0).forEach((callback) => callback()),
    flushMicrotasks: () => microtasks.splice(0).forEach((callback) => callback()),
  };
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

function waitForAbort(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });
}

function appendForeignFixture(doc: Document, file: string): HTMLElement {
  const post = doc.importNode(loadForeignFixture(file).article, true);
  doc.body.appendChild(post);
  return post;
}

for (const trigger of ['mutation', 'click', 'popstate', 'currententrychange'] as const) {
  test('SPA cancellation via ' + trigger + ' aborts active fetch and discards queued work', async (t) => {
    const { doc, article: activePost, candidate } = loadForeignFixture();
    const queuedPost = appendForeignFixture(doc, quoteFixture);
    let activeSignal: AbortSignal | undefined;
    let resolveNewFetch!: (response: Response) => void;
    const newFetch = new Promise<Response>((resolve) => { resolveNewFetch = resolve; });
    const h = createHarness(doc, '/home', (_input, init) => {
      if (activeSignal) {
        return newFetch;
      }
      const signal = init?.signal;
      assert.ok(signal);
      activeSignal = signal;
      return waitForAbort(signal);
    });
    t.after(h.controller.stop);
    h.controller.start();
    const generation = h.controller.getState().generation;
    const [oldObserver] = h.intersections;
    assert.equal(oldObserver.observer.rootMargin, '120px 0px');
    oldObserver.show(activePost, queuedPost);
    assert.deepEqual(h.fetchIds, [candidate.tweetId]);
    assert.equal(h.controller.getState().pendingTargetCount, 2);
    assert.ok(activeSignal);
    const requestSignal = activeSignal;
    const newPost = appendForeignFixture(doc, cardFixture);

    if (trigger === 'click') {
      doc.body.click();
      assert.equal(h.microtasks.length, 1);
    }
    h.setRoute('/sample_org/status/' + tweetId(newPost));
    assert.equal(requestSignal.aborted, false);
    switch (trigger) {
      case 'mutation': h.mutations[0].fire(); break;
      case 'click': h.flushMicrotasks(); break;
      case 'popstate': h.win.dispatchEvent(new Event(trigger)); break;
      case 'currententrychange': h.win.navigation.dispatchEvent(new Event(trigger)); break;
    }

    assert.equal(requestSignal.aborted, true);
    assert.equal(h.controller.getState().generation, generation + 1);
    assert.equal(h.controller.getState().pendingTargetCount, 1);
    assert.deepEqual(h.fetchIds, [candidate.tweetId]);
    assert.equal(oldObserver.disconnects, 1);
    assert.equal(h.intersections.length, 2);
    assert.equal(activePost.isConnected, true);
    assert.equal(queuedPost.isConnected, true);
    const newObserver = h.intersections[1];
    assert.equal(newObserver.observed.has(activePost), false);
    assert.equal(newObserver.observed.has(queuedPost), false);
    assert.equal(newObserver.observed.has(newPost), true);
    oldObserver.show(activePost, queuedPost);
    assert.equal(h.controller.getState().pendingTargetCount, 1);
    const result = await h.adapterRuns[0];
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'CANCELLED');
    await settle();
    h.flushFrames();
    assert.equal(queuedPost.isConnected, true);
    assert.deepEqual(h.fetchIds, [candidate.tweetId, tweetId(newPost)]);
    assert.equal(activePost.querySelector('[data-xat-root]'), null);
    assert.equal(queuedPost.querySelector('[data-xat-root]'), null);
    assert.equal(h.controller.getState().cacheSize, 0);

    newObserver.show(newPost);
    resolveNewFetch(new Response(nativeResponse));
    await settle();
    h.flushFrames();
    assert.deepEqual(h.fetchIds, [candidate.tweetId, tweetId(newPost)]);
    assert.equal(doc.querySelectorAll('[data-xat-root]').length, 1);
    assert.ok(newPost.querySelector('[data-xat-state="translated"]'));
    assert.deepEqual(h.warnings, []);
  });
}

test('response finishing before a route notification cannot start queued work or cache a stale success', async (t) => {
  const { doc, article, candidate } = loadForeignFixture();
  const queuedPost = appendForeignFixture(doc, quoteFixture);
  let resolveFetch!: (response: Response) => void;
  const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve; });
  let resolveNewFetch!: (response: Response) => void;
  const newFetch = new Promise<Response>((resolve) => { resolveNewFetch = resolve; });
  let fetchCount = 0;
  const h = createHarness(doc, '/home', () => fetchCount++ === 0 ? pendingFetch : newFetch);
  t.after(h.controller.stop);
  h.controller.start();
  h.intersections[0].show(article, queuedPost);
  assert.equal(h.controller.getState().pendingTargetCount, 2);
  const newPost = appendForeignFixture(doc, cardFixture);
  h.setRoute('/home?tab=following');
  resolveFetch(new Response(nativeResponse));
  assert.equal((await h.adapterRuns[0]).ok, true);
  await settle();
  h.flushFrames();
  assert.deepEqual(h.fetchIds, [candidate.tweetId, tweetId(newPost)]);
  assert.equal(h.controller.getState().currentRoute, '/home?tab=following');
  assert.equal(h.controller.getState().cacheSize, 0);
  assert.equal(h.controller.getState().pendingTargetCount, 1);
  assert.ok(h.intersections[1].observed.has(newPost));
  assert.equal(article.querySelector('[data-xat-root]'), null);
  assert.equal(queuedPost.querySelector('[data-xat-root]'), null);
  resolveNewFetch(new Response(nativeResponse));
  await settle();
  h.flushFrames();
  assert.ok(newPost.querySelector('[data-xat-state="translated"]'));
  assert.deepEqual(h.fetchIds, [candidate.tweetId, tweetId(newPost)]);
  assert.deepEqual(h.warnings, []);
});

test('a successful async translation waiting for its frame cannot mount after a route change', async (t) => {
  const { doc, article } = loadForeignFixture();
  const h = createHarness(doc);
  t.after(h.controller.stop);
  h.controller.start();
  h.intersections[0].show(article);
  await settle();
  assert.equal(h.frames.length, 1);
  assert.equal(h.controller.getState().cacheSize, 1);
  h.setRoute('/sample_org');
  h.flushFrames();
  assert.equal(h.controller.getState().currentRoute, '/sample_org');
  assert.equal(article.isConnected, true);
  assert.equal(article.querySelector('[data-xat-root]'), null);
  assert.equal(h.controller.getState().cacheSize, 1);
});

for (const next of ['/i/chat', '/sample_org']) {
  test('cache-hit frame refuses to mount after switching to ' + next, async (t) => {
    const { doc, article, candidate } = loadForeignFixture();
    const remount = cloneArticle(article);
    const h = createHarness(doc);
    t.after(h.controller.stop);
    h.controller.start();
    h.intersections[0].show(article);
    await settle();
    h.flushFrames();
    assert.ok(article.querySelector('[data-xat-root]'));

    doc.body.replaceChildren(remount);
    h.mutations[0].fire();
    h.flushFrames();
    assert.ok(h.intersections[0].observed.has(remount));
    h.intersections[0].show(remount);
    assert.equal(h.frames.length, 1);
    assert.equal(h.controller.getState().pendingTargetCount, 0);
    h.setRoute(next);
    h.flushFrames();
    assert.equal(h.controller.getState().currentRoute, next);
    assert.equal(remount.isConnected, true);
    assert.equal(remount.querySelector('[data-xat-root]'), null);
    assert.equal(h.controller.getState().cacheSize, 1);
    assert.deepEqual(h.fetchIds, [candidate.tweetId]);
  });
}

test('a stale scan frame cannot scan or reset a newer scheduled scan', (t) => {
  const { doc } = loadForeignFixture();
  const h = createHarness(doc);
  t.after(h.controller.stop);
  h.controller.start();
  h.mutations[0].fire();
  assert.equal(h.frames.length, 1);
  h.setRoute('/sample_org');
  h.win.dispatchEvent(new Event('popstate'));
  const newPost = appendForeignFixture(doc, cardFixture);
  h.mutations[0].fire();
  assert.equal(h.frames.length, 2);
  h.frames.shift()?.();
  assert.equal(h.intersections[1].observed.has(newPost), false);
  h.mutations[0].fire();
  assert.equal(h.frames.length, 1);
  h.flushFrames();
  assert.equal(h.intersections[1].observed.has(newPost), true);
});

for (const skippedRoute of ['/compose/post', '/i/chat']) {
  test('entering ' + skippedRoute + ' preserves the original view and returning resumes translation', async (t) => {
    const { doc, article, candidate } = loadForeignFixture();
    let holdNextFetch = false;
    let pendingSignal: AbortSignal | undefined;
    const h = createHarness(doc, '/home', (_input, init) => {
      if (holdNextFetch) {
        holdNextFetch = false;
        const signal = init?.signal;
        assert.ok(signal);
        pendingSignal = signal;
        return waitForAbort(signal);
      }
      return Promise.resolve(new Response(nativeResponse));
    });
    t.after(h.controller.stop);
    h.controller.start();
    const [oldObserver] = h.intersections;
    oldObserver.show(article);
    await settle();
    h.flushFrames();
    const translation = find(article, '[data-xat-root]');
    const toggle = find<HTMLButtonElement>(translation, '[data-xat-toggle]');
    const translatedBody = find(translation, '[data-xat-body]');
    assert.equal(candidate.textEl.style.display, 'none');
    assert.equal(toggle.textContent, '看原文');
    assert.notEqual(translatedBody.style.display, 'none');
    toggle.click();

    function assertOriginalIsShown(): void {
      assert.ok(article.querySelector('[data-xat-root]') === translation, 'keeps the same translation root');
      assert.equal(toggle.textContent, '看译文');
      assert.notEqual(candidate.textEl.style.display, 'none');
      assert.equal(translatedBody.style.display, 'none');
    }
    assertOriginalIsShown();

    holdNextFetch = true;
    const pendingPost = appendForeignFixture(doc, quoteFixture);
    const pendingId = tweetId(pendingPost);
    oldObserver.show(pendingPost);
    assert.ok(pendingSignal);
    assert.equal(pendingSignal.aborted, false);
    assert.deepEqual(h.fetchIds, [candidate.tweetId, pendingId]);

    h.setRoute(skippedRoute);
    h.win.navigation.dispatchEvent(new Event('currententrychange'));
    assert.equal(pendingSignal.aborted, true);
    const result = await h.adapterRuns[1];
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'CANCELLED');
    assert.equal(h.controller.getState().pendingTargetCount, 0);
    assertOriginalIsShown();
    assert.equal(oldObserver.disconnects, 1);
    assert.equal(h.intersections.length, 1);
    assert.deepEqual(h.mutations[0].observed, [doc.body]);
    assert.equal(h.mutations[0].disconnects, 0);
    assert.equal(h.controller.getState().isEnabled, true);
    const newPost = appendForeignFixture(doc, cardFixture);
    h.mutations[0].fire();
    oldObserver.show(article, pendingPost);
    assert.equal(h.frames.length, 0);
    assert.deepEqual(h.fetchIds, [candidate.tweetId, pendingId]);
    assert.equal(pendingPost.querySelector('[data-xat-root]'), null);
    assert.equal(newPost.querySelector('[data-xat-root]'), null);

    h.setRoute('/home');
    h.mutations[0].fire();
    assert.equal(h.intersections.length, 2);
    const newObserver = h.intersections[1];
    assert.ok(newObserver.observed.has(article));
    assert.ok(newObserver.observed.has(pendingPost));
    assert.ok(newObserver.observed.has(newPost));
    newObserver.show(article, pendingPost, newPost);
    await settle();
    h.flushFrames();
    assertOriginalIsShown();
    assert.ok(pendingPost.querySelector('[data-xat-root]'), 'retries cancelled post');
    assert.ok(newPost.querySelector('[data-xat-root]'), 'translates new post');
    assert.deepEqual(h.fetchIds, [candidate.tweetId, pendingId, pendingId, tweetId(newPost)]);
    assert.deepEqual(h.warnings, []);
  });
}

test('start on a skipped route and stop remove listeners and discard pending callbacks', (t) => {
  const { doc, article } = loadForeignFixture();
  const h = createHarness(doc, '/compose/post');
  const removeWindowListener = t.mock.method(h.win, 'removeEventListener');
  const removeNavigationListener = t.mock.method(h.win.navigation, 'removeEventListener');
  t.after(h.controller.stop);
  h.controller.start();
  assert.equal(h.intersections.length, 0);
  assert.deepEqual(h.mutations[0].observed, [doc.body]);
  h.setRoute('/home');
  h.win.dispatchEvent(new Event('popstate'));
  assert.equal(h.intersections.length, 1);
  assert.ok(h.intersections[0].observed.has(article));
  h.mutations[0].fire();
  doc.body.click();
  assert.equal(h.frames.length, 1);
  assert.equal(h.microtasks.length, 1);

  const fetchIdsBeforeStop = [...h.fetchIds];
  assert.deepEqual(fetchIdsBeforeStop, [tweetId(article)]);
  h.controller.stop();
  const state = h.controller.getState();
  assert.equal(state.isEnabled, false);
  assert.deepEqual(
    removeWindowListener.mock.calls.map((call) => call.arguments[0]),
    ['popstate', 'hashchange', 'scroll'],
  );
  assert.deepEqual(
    removeNavigationListener.mock.calls.map((call) => call.arguments[0]),
    ['currententrychange'],
  );
  assert.equal(h.intersections[0].disconnects, 1);
  assert.equal(h.mutations[0].disconnects, 1);
  h.setRoute('/sample_org');
  h.win.dispatchEvent(new Event('popstate'));
  h.win.navigation.dispatchEvent(new Event('currententrychange'));
  h.flushMicrotasks();
  doc.body.click();
  assert.equal(h.microtasks.length, 0);
  h.intersections[0].show(article);
  h.mutations[0].fire();
  h.flushFrames();
  assert.equal(h.controller.checkRouteChange(), false);
  assert.equal(h.intersections.length, 1);
  assert.equal(h.frames.length, 0);
  assert.deepEqual(h.controller.getState(), state);
  assert.deepEqual(h.fetchIds, fetchIdsBeforeStop);
  assert.equal(article.querySelector('[data-xat-root]'), null);
});
