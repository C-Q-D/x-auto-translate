import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseHTML } from 'linkedom';

import { extractFeedCandidate, isChineseDominant, isSkippableText } from '../src/content/extractor.ts';
import { createContentController, type StorageChangeListener } from '../src/content/index.ts';
import { SerialTranslationQueue } from '../src/content/queue.ts';
import { mountTranslation, restoreAllTranslations, sanitizeHref } from '../src/content/renderer.ts';
import {
  parseNativeTranslationResponse,
  readCsrfToken,
  translateWithXNative,
} from '../src/content/x-native-adapter.ts';
import { errResult, okResult, type Result, type TranslatedPost } from '../src/shared/errors.ts';
import { DEFAULT_ENABLED, STORAGE_KEYS, readEnabled, writeEnabled } from '../src/shared/storage.ts';

const rootDir = resolve(import.meta.dirname, '..');
const fixtureDir = resolve(rootDir, 'tests/fixtures/x-dom');

function loadFixtureDoc(filename: string): Document {
  const html = readFileSync(resolve(fixtureDir, filename), 'utf8');
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return document as unknown as Document;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

test('manifest.json enforces MV3 minimal permissions and valid popup/build targets', () => {
  const manifest = JSON.parse(readFileSync(resolve(rootDir, 'manifest.json'), 'utf8')) as {
    manifest_version: number;
    permissions: string[];
    host_permissions: string[];
    optional_host_permissions: string[];
    icons?: Record<string, string>;
    action?: { default_popup?: string; default_title?: string; default_icon?: Record<string, string> };
  };

  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
  assert.deepEqual(manifest.host_permissions, [
    'https://x.com/*',
    'https://twitter.com/*',
    'https://api.x.com/*',
  ]);
  assert.deepEqual(manifest.optional_host_permissions, [
    'https://*/*',
    'http://localhost/*',
    'http://127.0.0.1/*',
  ]);
  const expectedIcons = {
    '16': 'icons/icon-16.png',
    '32': 'icons/icon-32.png',
    '48': 'icons/icon-48.png',
    '128': 'icons/icon-128.png',
  };
  assert.deepEqual(manifest.icons, expectedIcons);
  assert.deepEqual(manifest.action?.default_icon, expectedIcons);
  for (const iconPath of Object.values(expectedIcons)) {
    assert.equal(existsSync(resolve(rootDir, iconPath)), true);
  }
  assert.equal(manifest.action?.default_popup, undefined);
  assert.equal(manifest.action?.default_title, 'X Auto Translate');

  // Verify dist build artifacts exist when build has run
  if (existsSync(resolve(rootDir, 'dist'))) {
    assert.equal(existsSync(resolve(rootDir, 'dist/manifest.json')), true);
    assert.equal(existsSync(resolve(rootDir, 'dist/popup/popup.html')), true);
    assert.equal(existsSync(resolve(rootDir, 'dist/popup/index.js')), true);
    assert.equal(existsSync(resolve(rootDir, 'dist/background/index.js')), true);
    assert.equal(existsSync(resolve(rootDir, 'dist/content/index.js')), true);
    for (const iconPath of Object.values(expectedIcons)) {
      assert.equal(existsSync(resolve(rootDir, 'dist', iconPath)), true);
    }
  }
});

test('storage contract reads default true and persists enabled state under single key', async () => {
  const store: Record<string, unknown> = {};
  const fakeArea = {
    async get(keys: string | string[]) {
      const keyList = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of keyList) {
        if (k in store) {
          out[k] = store[k];
        }
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      Object.assign(store, items);
    },
  };

  assert.equal(await readEnabled(fakeArea), DEFAULT_ENABLED);
  await writeEnabled(false, fakeArea);
  assert.equal(store[STORAGE_KEYS.ENABLED], false);
  assert.equal(await readEnabled(fakeArea), false);
  await writeEnabled(true, fakeArea);
  assert.equal(await readEnabled(fakeArea), true);
});

test('extractor extracts outermost main body from real x.com fixtures and enforces every skip guard', () => {
  const linkDoc = loadFixtureDoc('foreign-plain-and-links.html');
  const linkArticle = linkDoc.querySelector('article[data-testid="tweet"]');
  assert.ok(linkArticle);
  const linkCandidate = extractFeedCandidate(linkArticle);
  assert.ok(linkCandidate);
  assert.equal(linkCandidate.tweetId, '1000000000000000001');
  assert.match(linkCandidate.rawText, /Product updates are now included/);

  const quoteDoc = loadFixtureDoc('foreign-mention-and-quote.html');
  const quoteArticle = quoteDoc.querySelector('article[data-testid="tweet"]');
  assert.ok(quoteArticle);
  const quoteCandidate = extractFeedCandidate(quoteArticle);
  assert.ok(quoteCandidate);
  assert.equal(quoteCandidate.tweetId, '1000000000000000002');
  assert.doesNotMatch(quoteCandidate.rawText, /Quoted tweet content/);

  // Mutation-resistant guard check: removing outer tweetText leaves ONLY quoted tweetText + outer /status/
  quoteCandidate.textEl.remove();
  assert.equal(extractFeedCandidate(quoteArticle), null);

  const cardDoc = loadFixtureDoc('foreign-with-link-card.html');
  const cardArticle = cardDoc.querySelector('article[data-testid="tweet"]');
  assert.ok(cardArticle);
  const cardCandidate = extractFeedCandidate(cardArticle);
  assert.ok(cardCandidate);
  assert.equal(cardCandidate.tweetId, '1000000000000000003');
  assert.doesNotMatch(cardCandidate.rawText, /External Link Preview Card Title/);

  // Mutation-resistant guard check: foreign tweetText inside card.wrapper must be ignored
  cardCandidate.textEl.remove();
  const cardWrapper = cardArticle.querySelector('[data-testid="card.wrapper"]');
  assert.ok(cardWrapper);
  const cardInnerText = cardDoc.createElement('div');
  cardInnerText.setAttribute('data-testid', 'tweetText');
  cardInnerText.textContent = 'Foreign text inside external link card';
  cardWrapper.appendChild(cardInnerText);
  assert.equal(extractFeedCandidate(cardArticle), null);

  // Mutation-resistant guard check: real Chinese fixtures WITH valid /status/ links must still be skipped by isSkippableText
  const zhDoc = loadFixtureDoc('skip-chinese-and-emoji.html');
  const zhArticles = Array.from(zhDoc.querySelectorAll('article[data-testid="tweet"]'));
  assert.equal(zhArticles.length, 3);
  zhArticles.forEach((art, idx) => {
    const statusAnchor = zhDoc.createElement('a');
    statusAnchor.setAttribute('href', `/sample_zh/status/100000000000000010${idx}`);
    statusAnchor.appendChild(zhDoc.createElement('time'));
    art.insertBefore(statusAnchor, art.firstChild);
    assert.equal(extractFeedCandidate(art), null);
  });

  // Unmodified real X Article shell must be skipped as-is
  const shellDoc = loadFixtureDoc('skip-x-article-and-dm-shell.html');
  const articleEl = shellDoc.querySelector('article[data-testid="tweet"]');
  assert.ok(articleEl);
  assert.equal(extractFeedCandidate(articleEl), null);

  // White-box guard check on cloned shell: X_ARTICLE_SELECTOR still blocks even if status/tweetText exist
  const clonedShellArticle = articleEl.cloneNode(true) as Element;
  const statusAnchor = shellDoc.createElement('a');
  statusAnchor.setAttribute('href', '/sample_org/status/1000000000000000199');
  statusAnchor.appendChild(shellDoc.createElement('time'));
  clonedShellArticle.insertBefore(statusAnchor, clonedShellArticle.firstChild);
  const fakeArticleTweetText = shellDoc.createElement('div');
  fakeArticleTweetText.setAttribute('data-testid', 'tweetText');
  fakeArticleTweetText.textContent = 'Foreign text inside X Article container';
  clonedShellArticle.appendChild(fakeArticleTweetText);
  assert.equal(extractFeedCandidate(clonedShellArticle), null);

  // Language checks: Chinese-dominant (including JP/KR loanwords) vs Japanese/Korean/English
  assert.equal(isChineseDominant('市场不等人。Gemini 助你紧跟趋势。'), true);
  assert.equal(isChineseDominant('我的の日常今天很开心'), true);
  assert.equal(isChineseDominant('今天买到了ポケモン的限定周边，终于能送给孩子了。'), true);
  assert.equal(isChineseDominant('我很喜欢这首歌，推荐日文原版《アイドル》。'), true);
  assert.equal(isChineseDominant('这首 뉴진스 的新歌很好听，推荐给大家'), true);
  assert.equal(isChineseDominant('下周去看 아이유 的演唱会，太期待了！'), true);
  assert.equal(isChineseDominant('我刚买到了ポケモン的新卡', 'zh'), true);
  assert.equal(isChineseDominant('我喜欢뉴진스的新歌', 'zh'), true);
  assert.equal(isChineseDominant('明日は東京で会議です'), false);
  assert.equal(isChineseDominant('東京駅へ行く'), false);
  assert.equal(isChineseDominant('AIモデル発表'), false);
  assert.equal(isChineseDominant('𠮷野家へ'), false);
  assert.equal(isChineseDominant('韓國뉴스'), false);
  assert.equal(isChineseDominant('韓美日 北 ICBM 대응', 'ko'), false);
  assert.equal(isChineseDominant('東京の天気', 'ja'), false);
  assert.equal(isSkippableText('https://t.co/abc123 🤣🤣 12345'), true);
  assert.equal(isSkippableText('Hello world from X!'), false);
  assert.equal(isSkippableText('明日は東京で会議です'), false);

  // Short Japanese tweet with lang="ja" and single 'の' must enter translation via extractFeedCandidate
  const jaShortArticle = linkArticle.cloneNode(true) as Element;
  const jaShortTextEl = jaShortArticle.querySelector('[data-testid="tweetText"]');
  assert.ok(jaShortTextEl);
  jaShortTextEl.setAttribute('lang', 'ja');
  jaShortTextEl.textContent = '東京の天気';
  const jaShortCandidate = extractFeedCandidate(jaShortArticle);
  assert.ok(jaShortCandidate);
  assert.equal(jaShortCandidate.rawText, '東京の天気');
});

test('renderer mounts non-destructively, preserves links, sanitizes hrefs, guards misaligned indices, toggles cleanly, and restores', () => {
  const doc = loadFixtureDoc('foreign-mention-and-quote.html');
  const article = doc.querySelector('article[data-testid="tweet"]');
  assert.ok(article);
  const candidate = extractFeedCandidate(article);
  assert.ok(candidate);

  const sampleJson = JSON.parse(
    readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8'),
  );
  const parsed = parseNativeTranslationResponse(candidate.tweetId, sampleJson);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  mountTranslation(candidate.textEl, parsed.data);
  // Idempotent re-mount must not create duplicate toggle buttons
  mountTranslation(candidate.textEl, parsed.data);

  const roots = article.querySelectorAll('[data-xat-root]');
  assert.equal(roots.length, 1);
  assert.equal(candidate.textEl.style.display, 'none');

  const bodyEl = roots[0].querySelector('[data-xat-body="true"]') as HTMLElement | null;
  assert.ok(bodyEl);
  const bodyText = bodyEl.textContent ?? '';
  assert.ok(bodyText.includes('我们正在扩大与 @SamplePartner 的合作。'));
  assert.ok(bodyText.includes('增强版插件将工作流程直接引入产品中，帮助团队更快完成任务。'));
  assert.ok(bodyText.includes('了解更多：example.com/partnership'));
  assert.equal(bodyText.includes('pleLink01'), false);

  const anchors = Array.from(roots[0].querySelectorAll('a[href]'));
  const hrefs = anchors.map((a) => a.getAttribute('href'));
  assert.ok(hrefs.includes('/SamplePartner'));
  assert.ok(hrefs.includes('https://t.co/sampleLink01'));

  // Original DOM fallback link bar must preserve /sample_partner
  const preservedBar = roots[0].querySelector('[data-xat-preserved-links="true"]');
  assert.ok(preservedBar);
  const preservedHrefs = Array.from(preservedBar.querySelectorAll('a[href]')).map((a) =>
    a.getAttribute('href'),
  );
  assert.ok(preservedHrefs.includes('/sample_partner'));

  // Controls spacing polish
  const controls = roots[0].querySelector('[data-xat-controls="true"]') as HTMLElement | null;
  assert.ok(controls);
  assert.equal(controls.style.marginBottom, '6px');

  const toggleBtn = roots[0].querySelector('button[data-xat-toggle="true"]') as HTMLButtonElement | null;
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.textContent, '看原文');

  toggleBtn.click();
  assert.equal(toggleBtn.textContent, '看译文');
  assert.notEqual(candidate.textEl.style.display, 'none');
  assert.equal(bodyEl.style.display, 'none');

  toggleBtn.click();
  assert.equal(toggleBtn.textContent, '看原文');
  assert.equal(candidate.textEl.style.display, 'none');
  assert.equal(bodyEl.style.display, '');

  // Misaligned indices must not corrupt/truncate Chinese text
  const misaligned: TranslatedPost = {
    ...parsed.data,
    entities: {
      ...parsed.data.entities,
      urls: [{ ...parsed.data.entities.urls[0], indices: [57, 81] }],
    },
  };
  mountTranslation(candidate.textEl, misaligned);
  const misalignedBody = article.querySelector('[data-xat-body="true"]');
  assert.ok(misalignedBody);
  assert.ok((misalignedBody.textContent ?? '').includes('了解更多：https://t.co/sampleLink01'));
  assert.equal((misalignedBody.textContent ?? '').includes('example.com/partnershippleLink01'), false);

  // Client link security: unsafe schemes & protocol-relative links must be rejected/encoded
  assert.equal(sanitizeHref('javascript:alert(1)'), null);
  assert.equal(sanitizeHref('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeHref('//evil.com/phish'), null);
  assert.equal(sanitizeHref('/\\evil.com/phish'), null);
  assert.deepEqual(sanitizeHref('https://t.co/sampleLink01'), {
    href: 'https://t.co/sampleLink01',
    external: true,
  });
  assert.deepEqual(sanitizeHref('/sample_partner'), {
    href: '/sample_partner',
    external: false,
  });

  const unsafeAnchor1 = doc.createElement('a');
  unsafeAnchor1.setAttribute('href', 'javascript:void(0)');
  unsafeAnchor1.textContent = 'bad-js';
  const unsafeAnchor2 = doc.createElement('a');
  unsafeAnchor2.setAttribute('href', '//evil.com/x');
  unsafeAnchor2.textContent = 'bad-proto-rel';
  candidate.textEl.appendChild(unsafeAnchor1);
  candidate.textEl.appendChild(unsafeAnchor2);

  const unsafeTranslated: TranslatedPost = {
    tweetId: candidate.tweetId,
    text: '点击 javascript:alert(1) 联系 @/evil.com 结束',
    entities: {
      urls: [
        {
          indices: [3, 22],
          url: 'javascript:alert(1)',
          displayUrl: 'evil-js',
        },
      ],
      userMentions: [
        {
          indices: [26, 36],
          screenName: '/evil.com',
        },
      ],
      hashtags: [],
    },
  };
  mountTranslation(candidate.textEl, unsafeTranslated);
  const secAnchors = Array.from(article.querySelectorAll('[data-xat-root] a[href]'));
  const secHrefs = secAnchors.map((a) => a.getAttribute('href'));
  assert.equal(secHrefs.some((h) => h?.startsWith('javascript:')), false);
  assert.equal(secHrefs.some((h) => h?.startsWith('//')), false);
  assert.ok(secHrefs.includes('/%2Fevil.com'));

  // Lone UTF-16 surrogate in mention/hashtag must not throw URIError or leave blank body
  const loneSurrogateTranslated: TranslatedPost = {
    tweetId: candidate.tweetId,
    text: '测试 #\uD800bad 和 @\uD800user 正常显示',
    entities: {
      urls: [],
      userMentions: [{ indices: [11, 17], screenName: '\uD800user' }],
      hashtags: [{ indices: [3, 8], text: '\uD800bad' }],
    },
  };
  assert.doesNotThrow(() => mountTranslation(candidate.textEl, loneSurrogateTranslated));
  const surrogateBody = article.querySelector('[data-xat-body="true"]');
  assert.ok(surrogateBody);
  assert.ok((surrogateBody.textContent ?? '').includes('正常显示'));

  restoreAllTranslations(doc);
  assert.equal(doc.querySelectorAll('[data-xat-root]').length, 0);
  assert.equal(doc.querySelectorAll('[data-xat-toggle]').length, 0);
  assert.equal(candidate.textEl.hasAttribute('data-xat-hidden'), false);
  assert.notEqual(candidate.textEl.style.display, 'none');
});

test('x-native adapter validates request contract, HTTP errors, AbortError, timeout, and malformed JSON entities', async () => {
  assert.equal(readCsrfToken('foo=1; ct0=abc123; bar=2'), 'abc123');
  assert.equal(readCsrfToken('foo=1; bar=2'), null);

  const sampleText = readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8');

  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const okResp = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => 'ct0=test_csrf',
    fetchFn: async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(sampleText, { status: 200 });
    },
  });
  assert.equal(capturedUrl, 'https://api.x.com/2/grok/translation.json');
  assert.equal(capturedInit?.method, 'POST');
  assert.equal(capturedInit?.credentials, 'include');
  assert.equal((capturedInit?.headers as Record<string, string>)['x-csrf-token'], 'test_csrf');
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    content_type: 'POST',
    id: '1000000000000000002',
    dst_lang: 'zh',
  });
  assert.equal(okResp.ok, true);
  if (okResp.ok) {
    assert.equal(okResp.data.tweetId, '1000000000000000002');
    assert.ok(okResp.data.text.includes('SamplePartner'));
    assert.equal(okResp.data.entities.urls.length, 1);
    assert.deepEqual(okResp.data.entities.urls[0].indices, [65, 90]);
    assert.equal(okResp.data.entities.userMentions.length, 1);
    assert.equal(okResp.data.entities.userMentions[0].screenName, 'SamplePartner');
  }

  let rateLimitedBodyCancelled = false;
  const rateLimited = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => 'ct0=test_csrf',
    fetchFn: async () =>
      ({
        ok: false,
        status: 429,
        body: {
          cancel: async () => {
            rateLimitedBodyCancelled = true;
          },
        },
      }) as unknown as Response,
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimitedBodyCancelled, true);
  if (!rateLimited.ok) {
    assert.equal(rateLimited.error.code, 'X_NATIVE_RATE_LIMITED');
    assert.equal(rateLimited.error.httpStatus, 429);
  }

  let forbiddenBodyCancelled = false;
  const forbidden = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => 'ct0=test_csrf',
    fetchFn: async () =>
      ({
        ok: false,
        status: 403,
        body: {
          cancel: async () => {
            forbiddenBodyCancelled = true;
          },
        },
      }) as unknown as Response,
  });
  assert.equal(forbidden.ok, false);
  assert.equal(forbiddenBodyCancelled, true);
  if (!forbidden.ok) {
    assert.equal(forbidden.error.code, 'X_NATIVE_UNAVAILABLE');
    assert.equal(forbidden.error.httpStatus, 403);
  }

  const noCsrf = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => '',
  });
  assert.equal(noCsrf.ok, false);
  if (!noCsrf.ok) {
    assert.equal(noCsrf.error.code, 'X_NATIVE_UNAVAILABLE');
  }

  // External AbortError -> CANCELLED
  const abortController = new AbortController();
  let receivedSignal: AbortSignal | null | undefined;
  const abortedPromise = translateWithXNative('1000000000000000002', abortController.signal, {
    getCookie: () => 'ct0=test_csrf',
    fetchFn: async (_input, init) => {
      receivedSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      });
    },
  });
  abortController.abort();
  const abortedResp = await abortedPromise;
  assert.ok(receivedSignal);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(abortedResp.ok, false);
  if (!abortedResp.ok) {
    assert.equal(abortedResp.error.code, 'CANCELLED');
  }

  // Timeout on stalled fetch -> NETWORK_ERROR (not CANCELLED)
  const fetchTimeoutResp = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => 'ct0=test_csrf',
    timeoutMs: 25,
    fetchFn: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Timed out'), { name: 'AbortError' }));
        });
      }),
  });
  assert.equal(fetchTimeoutResp.ok, false);
  if (!fetchTimeoutResp.ok) {
    assert.equal(fetchTimeoutResp.error.code, 'NETWORK_ERROR');
    assert.match(fetchTimeoutResp.error.message, /timed out/i);
  }

  // Timeout on stalled response.text() -> NETWORK_ERROR
  const bodyTimeoutResp = await translateWithXNative('1000000000000000002', undefined, {
    getCookie: () => 'ct0=test_csrf',
    timeoutMs: 25,
    fetchFn: async () =>
      ({
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => {}),
      }) as unknown as Response,
  });
  assert.equal(bodyTimeoutResp.ok, false);
  if (!bodyTimeoutResp.ok) {
    assert.equal(bodyTimeoutResp.error.code, 'NETWORK_ERROR');
  }

  // Malformed entity structures & non-numeric indices must never throw TypeError or pass invalid indices
  const malformedPayload = {
    result: {
      text: '安全的中文译文',
      entities: {
        urls: { notAnArray: true },
        user_mentions: [null, { indices: [0, 'bad'], screen_name: 'foo' }, { indices: [-1, 3], screen_name: 'bar' }],
        hashtags: [{ indices: [1.5, 4], text: 'tag' }, { indices: [5, 2], text: 'rev' }],
      },
    },
  };
  const malformedParsed = parseNativeTranslationResponse('1000000000000000002', malformedPayload);
  assert.equal(malformedParsed.ok, true);
  if (malformedParsed.ok) {
    assert.equal(malformedParsed.data.text, '安全的中文译文');
    assert.deepEqual(malformedParsed.data.entities.urls, []);
    assert.deepEqual(malformedParsed.data.entities.userMentions, []);
    assert.deepEqual(malformedParsed.data.entities.hashtags, []);
  }
});

test('serial queue enforces concurrency=1, aborts active signal on cancelAll, skips stale shouldRun, and caps pending', async () => {
  const queue = new SerialTranslationQueue(1, 2);
  let active = 0;
  let maxActive = 0;

  const p1 = queue.enqueue(async (signal) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active -= 1;
    return signal.aborted ? errResult('CANCELLED', 'aborted') : okResult('one');
  });

  const p2 = queue.enqueue(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    return okResult('two');
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(maxActive, 1);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);

  // Test cancelAll aborts active signal AND skips queued task callback
  let p3Signal: AbortSignal | undefined;
  let p4Executed = false;
  const p3 = queue.enqueue(async (signal) => {
    p3Signal = signal;
    await new Promise((r) => setTimeout(r, 40));
    return okResult('stale');
  });
  const p4 = queue.enqueue(async () => {
    p4Executed = true;
    return okResult('queued');
  });
  queue.cancelAll();

  const [r3, r4] = await Promise.all([p3, p4]);
  assert.ok(p3Signal);
  assert.equal(p3Signal.aborted, true);
  assert.equal(p4Executed, false);
  assert.equal(r3.ok, false);
  assert.equal(r4.ok, false);
  if (!r3.ok) assert.equal(r3.error.code, 'CANCELLED');
  if (!r4.ok) assert.equal(r4.error.code, 'CANCELLED');

  // Test priority pruning: alive keep1 at index 0, detached skipped at index 1;
  // when keep2 arrives at maxPending=2, pruneStalePending MUST drop skipped and preserve keep1!
  let releaseBlocker: (() => void) | undefined;
  const blocker = queue.enqueue(async () => {
    await new Promise<void>((r) => {
      releaseBlocker = r;
    });
    return okResult('blocker');
  });

  const keep1 = queue.enqueue(async () => okResult('keep1'));

  let skippedExecuted = false;
  const skipped = queue.enqueue(
    async () => {
      skippedExecuted = true;
      return okResult('skipped');
    },
    { shouldRun: () => false },
  );

  const keep2 = queue.enqueue(async () => okResult('keep2'));

  releaseBlocker?.();
  const [bRes, k1Res, sRes, k2Res] = await Promise.all([blocker, keep1, skipped, keep2]);
  assert.equal(bRes.ok, true);
  assert.equal(skippedExecuted, false);
  assert.equal(sRes.ok, false);
  assert.equal(k1Res.ok, true);
  assert.equal(k2Res.ok, true);

  // Test FIFO eviction when all pending tasks are alive
  let releaseBlocker2: (() => void) | undefined;
  const blocker2 = queue.enqueue(async () => {
    await new Promise<void>((r) => {
      releaseBlocker2 = r;
    });
    return okResult('blocker2');
  });

  let evictedExecuted = false;
  const alive1 = queue.enqueue(async () => {
    evictedExecuted = true;
    return okResult('alive1');
  });
  const alive2 = queue.enqueue(async () => okResult('alive2'));
  const alive3 = queue.enqueue(async () => okResult('alive3'));

  releaseBlocker2?.();
  const [b2Res, a1Res, a2Res, a3Res] = await Promise.all([blocker2, alive1, alive2, alive3]);
  assert.equal(b2Res.ok, true);
  assert.equal(evictedExecuted, false);
  assert.equal(a1Res.ok, false);
  assert.equal(a2Res.ok, true);
  assert.equal(a3Res.ok, true);
});

test('content controller handles virtual-list remount while in-flight, skips detached queued tweets, warns on errors, bounds cache, and avoids bootstrap race', async () => {
  const sampleJson = JSON.parse(
    readFileSync(resolve(fixtureDir, 'native-translate-response.sample.json'), 'utf8'),
  );
  const parsedSample = parseNativeTranslationResponse('1000000000000000001', sampleJson);
  assert.equal(parsedSample.ok, true);
  if (!parsedSample.ok) return;

  const doc = loadFixtureDoc('foreign-plain-and-links.html');
  const article1 = doc.querySelector('article[data-testid="tweet"]');
  assert.ok(article1);

  const resolvers = new Map<string, (res: Result<TranslatedPost>) => void>();
  const calledIds: string[] = [];
  const warnings: Array<{ message: string; context: Record<string, unknown> }> = [];

  const controller = createContentController({
    doc,
    getPathname: () => '/home',
    readEnabledFn: async () => true,
    addStorageChangeListener: () => {},
    scheduleFrame: (cb) => cb(),
    createIntersectionObserver: () =>
      ({
        observe: () => {},
        unobserve: () => {},
        disconnect: () => {},
        takeRecords: () => [],
        root: null,
        rootMargin: '',
        thresholds: [],
      }) as unknown as IntersectionObserver,
    createMutationObserver: () =>
      ({
        observe: () => {},
        disconnect: () => {},
        takeRecords: () => [],
      }) as unknown as MutationObserver,
    translate: (tweetId) => {
      calledIds.push(tweetId);
      return new Promise<Result<TranslatedPost>>((resolve) => {
        resolvers.set(tweetId, resolve);
      });
    },
    warn: (message, context) => {
      warnings.push({ message, context });
    },
    maxMemoryCacheSize: 2,
  });

  controller.start();

  // G05: article1 starts in-flight -> removed -> article2 (same tweetId) visible -> resolves -> article2 gets mounted
  controller.handleArticleVisible(article1);
  assert.deepEqual(calledIds, ['1000000000000000001']);

  const article2 = article1.cloneNode(true) as Element;
  article1.remove();
  doc.body.appendChild(article2);
  controller.handleArticleVisible(article2);
  assert.equal(calledIds.length, 1);

  // G06: queue a second tweet behind active tweet1, then detach it before tweet1 completes -> must NOT call translate
  const detachedArticle = article2.cloneNode(true) as Element;
  const detachedStatus = detachedArticle.querySelector('a[href*="/status/"]');
  detachedStatus?.setAttribute('href', '/sample_org/status/1000000000000000099');
  doc.body.appendChild(detachedArticle);
  controller.handleArticleVisible(detachedArticle);
  detachedArticle.remove();

  // Resolve tweet 1
  resolvers.get('1000000000000000001')?.(okResult(parsedSample.data));
  await flushMicrotasks();

  assert.equal(calledIds.length, 1);
  assert.ok(article2.querySelector('[data-xat-root="1000000000000000001"]'));

  // G07/G12: non-cancelled failure emits strictly sanitized warning without raw error.message
  const failArticle = article2.cloneNode(true) as Element;
  failArticle.querySelector('[data-xat-root]')?.remove();
  const failTextEl = failArticle.querySelector('[data-testid="tweetText"]') as HTMLElement | null;
  if (failTextEl) {
    failTextEl.style.display = '';
    failTextEl.removeAttribute('data-xat-hidden');
  }
  failArticle.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000005');
  doc.body.appendChild(failArticle);
  controller.handleArticleVisible(failArticle);
  resolvers.get('1000000000000000005')?.(
    errResult('NETWORK_ERROR', 'TypeError: bad header ct0=SECRET_DO_NOT_LOG', 500),
  );
  await flushMicrotasks();

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].context.tweetId, '1000000000000000005');
  assert.equal(warnings[0].context.code, 'NETWORK_ERROR');
  assert.equal(warnings[0].context.httpStatus, 500);
  assert.equal('message' in warnings[0].context, false);
  assert.equal(JSON.stringify(warnings[0]).includes('SECRET_DO_NOT_LOG'), false);

  // G13: memoryCache respects maxMemoryCacheSize=2
  for (const id of ['1000000000000000010', '1000000000000000011']) {
    const art = failArticle.cloneNode(true) as Element;
    art.querySelector('a[href*="/status/"]')?.setAttribute('href', `/sample_org/status/${id}`);
    doc.body.appendChild(art);
    controller.handleArticleVisible(art);
    resolvers.get(id)?.(okResult({ ...parsedSample.data, tweetId: id }));
    await flushMicrotasks();
  }
  assert.equal(controller.getState().cacheSize, 2);

  controller.stop();

  // G03/G07: same-batch queue prune + immediate remount must re-enqueue and translate remounted tweet
  const raceDoc = loadFixtureDoc('foreign-plain-and-links.html');
  const baseRaceArt = raceDoc.querySelector('article[data-testid="tweet"]');
  assert.ok(baseRaceArt);
  const raceResolvers = new Map<string, (res: Result<TranslatedPost>) => void>();
  const raceCalledIds: string[] = [];
  const pruneRaceController = createContentController({
    doc: raceDoc,
    getPathname: () => '/home',
    readEnabledFn: async () => true,
    addStorageChangeListener: () => {},
    scheduleFrame: (cb) => cb(),
    createIntersectionObserver: () =>
      ({
        observe: () => {},
        unobserve: () => {},
        disconnect: () => {},
        takeRecords: () => [],
        root: null,
        rootMargin: '',
        thresholds: [],
      }) as unknown as IntersectionObserver,
    createMutationObserver: () =>
      ({
        observe: () => {},
        disconnect: () => {},
        takeRecords: () => [],
      }) as unknown as MutationObserver,
    translate: (tweetId) => {
      raceCalledIds.push(tweetId);
      return new Promise<Result<TranslatedPost>>((resolve) => {
        raceResolvers.set(tweetId, resolve);
      });
    },
    maxPendingQueue: 1,
  });

  pruneRaceController.start();
  // Active tweet 1
  pruneRaceController.handleArticleVisible(baseRaceArt);
  // Pending tweet A (fills maxPendingQueue=1), then detached
  const tweetAOld = baseRaceArt.cloneNode(true) as Element;
  tweetAOld.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000201');
  raceDoc.body.appendChild(tweetAOld);
  pruneRaceController.handleArticleVisible(tweetAOld);
  tweetAOld.remove();

  // Same synchronous batch: new tweet C prunes detached tweet A, followed immediately by remounted tweet A
  const tweetC = baseRaceArt.cloneNode(true) as Element;
  tweetC.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000202');
  raceDoc.body.appendChild(tweetC);
  const tweetANew = baseRaceArt.cloneNode(true) as Element;
  tweetANew.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000201');
  raceDoc.body.appendChild(tweetANew);

  // With maxPendingQueue=1: tweet C prunes detached tweet A (sync onCancel),
  // then tweetANew re-enqueues and synchronously capacity-evicts tweet C.
  pruneRaceController.handleArticleVisible(tweetC);
  pruneRaceController.handleArticleVisible(tweetANew);

  // Release tweet 1 -> tweet A runs (tweet C was capacity-evicted and never started)
  raceResolvers.get('1000000000000000001')?.(okResult(parsedSample.data));
  await flushMicrotasks();
  assert.equal(raceCalledIds.includes('1000000000000000202'), false);
  assert.ok(raceCalledIds.includes('1000000000000000201'), 'remounted tweet A must be re-enqueued after synchronous prune');

  // Verify same-batch re-enqueue after capacity eviction (while tweet A is active):
  // tweet D fills pending slot 1 -> tweet E capacity-evicts alive tweet D (sync onCancel) ->
  // tweet D remount arrives in the same synchronous turn and MUST re-enqueue (evicting tweet E).
  const tweetD = baseRaceArt.cloneNode(true) as Element;
  tweetD.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000203');
  raceDoc.body.appendChild(tweetD);
  const tweetE = baseRaceArt.cloneNode(true) as Element;
  tweetE.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000204');
  raceDoc.body.appendChild(tweetE);
  const tweetDRemount = baseRaceArt.cloneNode(true) as Element;
  tweetDRemount.querySelector('a[href*="/status/"]')?.setAttribute('href', '/sample_org/status/1000000000000000203');
  raceDoc.body.appendChild(tweetDRemount);

  pruneRaceController.handleArticleVisible(tweetD);
  pruneRaceController.handleArticleVisible(tweetE);
  pruneRaceController.handleArticleVisible(tweetDRemount);

  // Release tweet A -> tweet D runs and mounts on tweetDRemount
  raceResolvers.get('1000000000000000201')?.(okResult({ ...parsedSample.data, tweetId: '1000000000000000201' }));
  await flushMicrotasks();
  assert.ok(tweetANew.querySelector('[data-xat-root="1000000000000000201"]'));
  assert.equal(raceCalledIds.includes('1000000000000000204'), false);
  assert.ok(raceCalledIds.includes('1000000000000000203'), 'capacity-evicted tweet D must re-enqueue when seen again in same batch');
  raceResolvers.get('1000000000000000203')?.(okResult({ ...parsedSample.data, tweetId: '1000000000000000203' }));
  await flushMicrotasks();
  assert.ok(tweetDRemount.querySelector('[data-xat-root="1000000000000000203"]'));
  pruneRaceController.stop();

  // G14 + G13(round2): bootstrap() starts when initialEnabled=true with no change event, AND respects concurrent off event
  const normalBootController = createContentController({
    doc,
    translate: async () => errResult('CANCELLED', 'bootstrap test'),
    getPathname: () => '/home',
    readEnabledFn: async () => true,
    addStorageChangeListener: () => {},
    scheduleFrame: (cb) => cb(),
    createIntersectionObserver: () =>
      ({
        observe: () => {},
        unobserve: () => {},
        disconnect: () => {},
        takeRecords: () => [],
        root: null,
        rootMargin: '',
        thresholds: [],
      }) as unknown as IntersectionObserver,
    createMutationObserver: () =>
      ({
        observe: () => {},
        disconnect: () => {},
        takeRecords: () => [],
      }) as unknown as MutationObserver,
  });
  await normalBootController.bootstrap();
  assert.equal(normalBootController.getState().isEnabled, true);
  normalBootController.stop();

  let registeredListener: StorageChangeListener | null = null;
  let resolveInitialRead: ((val: boolean) => void) | undefined;
  const raceController = createContentController({
    doc,
    getPathname: () => '/home',
    readEnabledFn: () =>
      new Promise<boolean>((resolve) => {
        resolveInitialRead = resolve;
      }),
    addStorageChangeListener: (listener) => {
      registeredListener = listener;
    },
    scheduleFrame: (cb) => cb(),
    createIntersectionObserver: () =>
      ({
        observe: () => {},
        unobserve: () => {},
        disconnect: () => {},
        takeRecords: () => [],
        root: null,
        rootMargin: '',
        thresholds: [],
      }) as unknown as IntersectionObserver,
    createMutationObserver: () =>
      ({
        observe: () => {},
        disconnect: () => {},
        takeRecords: () => [],
      }) as unknown as MutationObserver,
  });

  const bootPromise = raceController.bootstrap();
  assert.ok(registeredListener, 'storage listener must be registered synchronously before readEnabled resolves');
  (registeredListener as StorageChangeListener)({ [STORAGE_KEYS.ENABLED]: { newValue: false } }, 'local');
  resolveInitialRead?.(true);
  await bootPromise;
  assert.equal(raceController.getState().isEnabled, false);
});
