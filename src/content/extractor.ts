export interface FeedCandidate {
  tweetId: string;
  textEl: HTMLElement;
  rawText: string;
  lang: string | null;
  isTruncated: boolean;
}

export const PLAIN_SOURCE_TOKEN = /https?:\/\/\S+|(?<![\p{L}\p{M}\p{N}_@＠#＃+\-])[@＠#＃][\p{L}\p{M}\p{N}_]+/giu;
const HAN_REGEX = /\p{Script=Han}/gu;
const KANA_REGEX = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HIRAGANA_REGEX = /\p{Script=Hiragana}/gu;
const HANGUL_REGEX = /\p{Script=Hangul}/gu;
const STATUS_ID_REGEX = /\/status\/(\d+)/;

const X_ARTICLE_SELECTOR =
  '[data-testid="twitterArticleReadView"], [data-testid="twitterArticleRichTextView"], [data-testid="longformRichTextComponent"], [data-testid="twitter-article-title"], [data-testid="article-cover-image"]';
const EDITABLE_SELECTOR = '[contenteditable="true"]';
const SHOW_MORE_SELECTOR = '[data-testid="tweet-text-show-more-link"]';

export function isXArticleContainer(article: Element): boolean {
  if (article.closest(X_ARTICLE_SELECTOR) !== null) {
    return true;
  }
  const markers = Array.from(article.querySelectorAll(X_ARTICLE_SELECTOR));
  return markers.some((marker) => !isInsideQuoteOrCard(article, marker));
}

export function isInsideNonTargetRegion(article: Element): boolean {
  return article.closest(
    `[data-testid="DMDrawer"], [data-testid="xchatEmbedRoute"], nav[role="navigation"], ${EDITABLE_SELECTOR}`,
  ) !== null;
}

export function cleanLanguageText(text: string): string {
  return text.replace(PLAIN_SOURCE_TOKEN, ' ').replace(/www\.\S+/gi, ' ').replace(/\P{Letter}/gu, '');
}

export function countLanguageScripts(letters: string) {
  return {
    totalChars: Array.from(letters).length,
    hanCount: letters.match(HAN_REGEX)?.length ?? 0,
    kanaCount: letters.match(KANA_REGEX)?.length ?? 0,
    hiraganaCount: letters.match(HIRAGANA_REGEX)?.length ?? 0,
    hangulCount: letters.match(HANGUL_REGEX)?.length ?? 0,
  };
}

function isChineseScriptMix(counts: ReturnType<typeof countLanguageScripts>, lang?: string | null): boolean {
  const { totalChars, hanCount, kanaCount, hiraganaCount, hangulCount } = counts;
  if (totalChars === 0) return false;
  const normalizedLang = (lang ?? '').trim().toLowerCase();
  const isExplicitZh = normalizedLang === 'zh' || normalizedLang.startsWith('zh-');

  if (
    kanaCount > 0 &&
    (normalizedLang === 'ja' ||
      normalizedLang.startsWith('ja-') ||
      (!isExplicitZh && kanaCount / totalChars >= 0.25) ||
      (isExplicitZh && (kanaCount >= hanCount || (hiraganaCount >= 2 && hiraganaCount / totalChars >= 0.25))))
  ) {
    return false;
  }

  if (
    hangulCount > 0 &&
    (normalizedLang === 'ko' ||
      normalizedLang.startsWith('ko-') ||
      (!isExplicitZh && hangulCount / totalChars >= 0.3) ||
      (isExplicitZh && hangulCount >= hanCount))
  ) {
    return false;
  }

  return hanCount / totalChars >= 0.35;
}

export function isChineseDominant(text: string, lang?: string | null): boolean {
  return isChineseScriptMix(countLanguageScripts(cleanLanguageText(text)), lang);
}

export function isSkippableText(text: string, lang?: string | null): boolean {
  const counts = countLanguageScripts(cleanLanguageText(text));
  return counts.totalChars === 0 || isChineseScriptMix(counts, lang);
}

function hasAncestorWithin(article: Element, element: Element, selector: string): boolean {
  const match = element.closest(selector);
  return match !== null && match !== article && article.contains(match);
}

export function isInsideQuoteOrCard(article: Element, element: Element): boolean {
  return (
    hasAncestorWithin(article, element, '[role="link"][tabindex="0"]') ||
    hasAncestorWithin(article, element, '[data-testid="card.wrapper"]')
  );
}

export function isTruncatedFoldedArticle(article: Element): boolean {
  for (const marker of article.querySelectorAll(SHOW_MORE_SELECTOR)) {
    if (!isInsideQuoteOrCard(article, marker)) return true;
  }
  return false;
}

export function findInPlaceExpandButton(article: Element): HTMLButtonElement | null {
  const navigationSelector = 'a[href], [role="link"]';
  for (const element of article.querySelectorAll(SHOW_MORE_SELECTOR)) {
    if (isInsideQuoteOrCard(article, element) || element.localName !== 'button') continue;
    const button = element as HTMLButtonElement;
    const role = button.getAttribute('role');
    if (
      (button.getAttribute('type') ?? '').trim().toLowerCase() !== 'button' ||
      button.hasAttribute('href') || button.hasAttribute('data-href') || button.hasAttribute('formaction') ||
      (role !== null && role.trim().toLowerCase() !== 'button') ||
      hasAncestorWithin(article, button, navigationSelector) ||
      button.querySelector(navigationSelector) !== null ||
      button.disabled || (button.getAttribute('aria-disabled') ?? '').trim().toLowerCase() === 'true' ||
      button.hidden || (button.getAttribute('aria-hidden') ?? '').trim().toLowerCase() === 'true'
    ) continue;
    return button;
  }
  return null;
}

export function extractAnalyzableText(textEl: Element): string {
  const parts: string[] = [];
  let pendingSeparator = false;
  let lastText = '';

  function visit(node: Node): void {
    if (node.nodeType === node.TEXT_NODE) {
      const text = node.nodeValue ?? '';
      if (!text) return;
      if (pendingSeparator && !/\s$/u.test(lastText) && !/^\s/u.test(text)) parts.push(' ');
      pendingSeparator = false;
      parts.push(text);
      lastText = text;
      return;
    }
    if (node.nodeType === node.ELEMENT_NODE) {
      const element = node as Element;
      const href = element.localName === 'a' ? element.getAttribute('href') : null;
      if (element.localName === 'br' || element.localName === 'img' || /^https?:\/\//i.test(href?.trim() ?? '')) {
        if (lastText.length > 0) pendingSeparator = true;
        return;
      }
      if (href !== null) {
        if (lastText.length > 0) pendingSeparator = true;
        const partCount = parts.length;
        for (const child of node.childNodes) visit(child);
        if (parts.length > partCount) pendingSeparator = true;
        return;
      }
    }
    for (const child of node.childNodes) {
      visit(child);
    }
  }

  visit(textEl);
  return parts.join('');
}

export function extractTweetId(article: Element): string | null {
  const times = Array.from(article.querySelectorAll('time'));
  for (const timeEl of times) {
    if (isInsideQuoteOrCard(article, timeEl)) {
      continue;
    }
    const anchor = timeEl.closest('a[href*="/status/"]');
    const href = anchor?.getAttribute('href') ?? '';
    const match = STATUS_ID_REGEX.exec(href);
    if (match && match[1]) {
      return match[1];
    }
  }

  const anchors = Array.from(article.querySelectorAll('a[href*="/status/"]'));
  for (const anchor of anchors) {
    if (isInsideQuoteOrCard(article, anchor)) {
      continue;
    }
    const href = anchor.getAttribute('href') ?? '';
    const match = STATUS_ID_REGEX.exec(href);
    if (match && match[1]) {
      return match[1];
    }
  }

  return null;
}

export function findOuterTweetText(article: Element): HTMLElement | null {
  for (const el of article.querySelectorAll<HTMLElement>('[data-testid="tweetText"]')) {
    if (!isInsideQuoteOrCard(article, el) && !hasAncestorWithin(article, el, EDITABLE_SELECTOR)) return el;
  }
  return null;
}

export function extractFeedCandidate(article: Element): FeedCandidate | null {
  if (isInsideNonTargetRegion(article) || isXArticleContainer(article)) {
    return null;
  }

  const outerTextEl = findOuterTweetText(article);
  if (!outerTextEl) {
    return null;
  }

  const rawText = (outerTextEl.textContent ?? '').trim();
  const analyzableText = extractAnalyzableText(outerTextEl).trim();
  const lang = outerTextEl.getAttribute('lang');
  if (isSkippableText(analyzableText, lang)) {
    return null;
  }

  const tweetId = extractTweetId(article);
  if (!tweetId) {
    return null;
  }

  return {
    tweetId,
    textEl: outerTextEl,
    rawText,
    lang,
    isTruncated: isTruncatedFoldedArticle(article),
  };
}
