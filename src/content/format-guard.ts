import type { TranslatedPost } from '../shared/errors.ts';

const PARAGRAPH_BREAK = /(\n(?:[^\S\n]*\n)+)/g;

export interface SanitizedHref {
  href: string;
  external: boolean;
}

export type AnchorKind = 'url' | 'mention' | 'hashtag';

export interface OriginalAnchor extends SanitizedHref {
  kind: AnchorKind;
  label: string;
  normalizedKey: string;
  matchTokens: string[];
}

export interface TranslatedPostBuilder {
  appendText(piece: string): [number, number];
  appendAnchor(anchor: OriginalAnchor): void;
  build(): TranslatedPost;
}

export interface OriginalEmoji {
  alt: string;
  normalizedAlt: string;
  src: string;
  paragraphIndex: number;
  position: 'leading' | 'trailing';
}

export interface OriginalLayout {
  paragraphCount: number;
  blankLineCount: number;
  lineCount: number;
  listItemCount: number;
  paragraphRatios: number[];
}

type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'link'; text: string; link: SanitizedHref }
  | { type: 'emoji'; text: string; emoji: OriginalEmoji };

interface IndexedEntity {
  kind: AnchorKind;
  start: number;
  end: number;
  href: string;
  label: string;
  expectedToken: string;
}

const ASCII_CONTROL_CHAR = /[\u0000-\u001F\u007F]/;
const LIST_MARKER = String.raw`(?:[-•*–—·▪▸►][^\S\n]+|\d{1,2}[.)、][^\S\n]+|[①-⑳][^\S\n]*)`;
const LIST_ITEM = new RegExp(`^${LIST_MARKER}\\S`, 'u');
const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;
const URL_CONTINUATION = /[a-z0-9_/%@#?&=+~\-]/i;

export function sanitizeHref(rawHref: string): SanitizedHref | null {
  const href = rawHref.trim();
  if (!href || ASCII_CONTROL_CHAR.test(rawHref)) {
    return null;
  }
  if (href.startsWith('/')) {
    return href.startsWith('//') || href.startsWith('/\\') ? null : { href, external: false };
  }
  try {
    const { protocol } = new URL(href);
    return protocol === 'http:' || protocol === 'https:' ? { href, external: true } : null;
  } catch {
    return null;
  }
}

export function sanitizeImageSrc(rawSrc: string): string | null {
  const safe = sanitizeHref(rawSrc);
  return safe?.external ? safe.href : null;
}

export function safeEncodeURIComponent(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    return null;
  }
}

export function anchorToken(anchor: OriginalAnchor): string | null {
  const prefix = anchor.kind === 'mention' ? /^[@＠]/ : /^[#＃]/;
  if (anchor.kind === 'url' || !prefix.test(anchor.label)) return null;
  const stripped = anchor.label.slice(1);
  if (!stripped || stripped.toLowerCase() !== anchor.normalizedKey.slice(anchor.kind.length + 1)) return null;
  return safeEncodeURIComponent(stripped) === null ? null : stripped;
}

export function createTranslatedPostBuilder(tweetId: string): TranslatedPostBuilder {
  const entities: TranslatedPost['entities'] = { urls: [], userMentions: [], hashtags: [] };
  const outputParts: string[] = [];
  let codePointCursor = 0;

  function appendText(piece: string): [number, number] {
    const start = codePointCursor;
    outputParts.push(piece);
    codePointCursor += Array.from(piece).length;
    return [start, codePointCursor];
  }

  return {
    appendText,
    appendAnchor(anchor) {
      const token = anchorToken(anchor);
      if (anchor.kind === 'mention' && token !== null) {
        entities.userMentions.push({ indices: appendText(anchor.label), screenName: token });
      } else if (anchor.kind === 'hashtag' && token !== null) {
        entities.hashtags.push({ indices: appendText(anchor.label), text: token });
      } else {
        entities.urls.push({ indices: appendText(anchor.href), url: anchor.href, displayUrl: anchor.label });
      }
    },
    build() {
      return { tweetId, text: outputParts.join(''), entities };
    },
  };
}

export function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeHrefKey(href: string, external: boolean): { kind: AnchorKind; key: string } {
  if (external) {
    const key = href.replace(/^([a-z]+:\/*)([^/?#\\]+)/i, (_match, scheme: string, authority: string) => {
      const hostStart = authority.lastIndexOf('@') + 1;
      return scheme.toLowerCase() + authority.slice(0, hostStart) + authority.slice(hostStart).toLowerCase();
    });
    return { kind: 'url', key };
  }

  const [path, query] = href.split('#', 1)[0].split(/\?(.*)/s);
  const tag = /^\/hashtag\/([^/]+)\/?$/i.exec(path)?.[1];
  const search = path.toLowerCase() === '/search' ? new URLSearchParams(query).get('q') : null;
  const hashtag = tag ? decodePathPart(tag) : search?.startsWith('#') ? search.slice(1) : null;
  if (hashtag) {
    return { kind: 'hashtag', key: `hashtag:${hashtag.toLowerCase()}` };
  }

  const handle = /^\/([^/]+)\/?$/.exec(path)?.[1];
  if (handle && !/^(?:hashtag|search|i)$/i.test(handle)) {
    return { kind: 'mention', key: `mention:${decodePathPart(handle).toLowerCase()}` };
  }
  return { kind: 'url', key: href };
}

function visibleAnchorText(anchor: Element): string {
  function read(node: Node): string {
    if (node.nodeType === 3) return node.nodeValue ?? '';
    if (node.nodeType === 1 && (node as Element).getAttribute('aria-hidden') === 'true') return '';
    return Array.from(node.childNodes, read).join('');
  }
  return read(anchor).trim();
}

function readSourceText(originalTextEl: HTMLElement, includeHref: boolean): string {
  const parts: string[] = [];

  function visit(node: Node, insideAnchor = false): void {
    if (node.nodeType === 3) {
      parts.push((node.nodeValue ?? '').replace(/\r\n/g, '\n'));
      return;
    }
    if (node.nodeType !== 1) return;

    const element = node as Element;
    const isAnchor = element.localName === 'a';
    if ((insideAnchor || isAnchor) && element.getAttribute('aria-hidden') === 'true') return;
    if (element.localName === 'br') {
      parts.push('\n');
      return;
    }
    if (element.localName === 'img') {
      const alt = element.getAttribute('alt') ?? '';
      if (alt.trim() && sanitizeImageSrc(element.getAttribute('src') ?? '')) parts.push(alt);
      return;
    }

    for (const child of element.childNodes) visit(child, insideAnchor || isAnchor);
    if (isAnchor && includeHref) {
      const safe = sanitizeHref(element.getAttribute('href') ?? '');
      if (safe) parts.push(`[href:${safe.href}]`);
    }
  }

  visit(originalTextEl);
  return parts.join('').trim();
}

export function extractCanonicalSourceText(originalTextEl: HTMLElement): string {
  return readSourceText(originalTextEl, true);
}

export function extractPlainComparableText(originalTextEl: HTMLElement): string {
  return readSourceText(originalTextEl, false).replace(/\s+/gu, ' ').replace(/(?:…|\.\.\.)+$/u, '').trim();
}

export function extractOriginalAnchor(anchor: Element): OriginalAnchor | null {
  const safe = sanitizeHref(anchor.getAttribute('href') ?? '');
  if (!safe) return null;

  const { kind, key } = normalizeHrefKey(safe.href, safe.external);
  const fullLabel = (anchor.textContent ?? '').trim();
  const visibleLabel = visibleAnchorText(anchor);
  const label = visibleLabel || fullLabel || safe.href;
  const matchTokens = kind === 'url'
    ? [...new Set([safe.href, visibleLabel, fullLabel].filter(Boolean))]
    : [`${kind === 'mention' ? '@' : '#'}${key.slice(key.indexOf(':') + 1)}`];
  return { ...safe, kind, label, normalizedKey: key, matchTokens };
}

export function extractOriginalAnchors(originalTextEl: HTMLElement): OriginalAnchor[] {
  const anchors: OriginalAnchor[] = [];
  for (const element of originalTextEl.querySelectorAll('a[href]')) {
    const anchor = extractOriginalAnchor(element);
    if (anchor) anchors.push(anchor);
  }
  return anchors;
}

export type SourceDomSegment =
  | { type: 'text'; text: string }
  | { type: 'newline'; text: string }
  | { type: 'anchor'; anchor: OriginalAnchor };

export function extractSourceDomSegments(originalTextEl: HTMLElement): SourceDomSegment[] {
  const segments: SourceDomSegment[] = [];

  function appendText(type: 'text' | 'newline', text: string): void {
    if (!text) return;
    const last = segments.at(-1);
    if (last?.type === type) last.text += text;
    else segments.push({ type, text });
  }

  function appendLines(text: string): void {
    for (const part of text.replace(/\r\n?/g, '\n').split(/(\n+)/)) {
      appendText(part.startsWith('\n') ? 'newline' : 'text', part);
    }
  }

  function visit(node: Node): void {
    if (node.nodeType === 3) {
      appendLines(node.nodeValue ?? '');
      return;
    }
    if (node.nodeType !== 1) return;

    const element = node as Element;
    if (element.localName === 'br') {
      appendText('newline', '\n');
      return;
    }
    if (element.localName === 'img') {
      const alt = element.getAttribute('alt') ?? '';
      if (alt.trim() && sanitizeImageSrc(element.getAttribute('src') ?? '')) appendText('text', alt);
      return;
    }
    if (element.localName === 'a' && element.hasAttribute('href')) {
      if (element.getAttribute('aria-hidden') === 'true') return;
      const anchor = extractOriginalAnchor(element);
      const visibleLabel = visibleAnchorText(element);
      if (anchor) segments.push({ type: 'anchor', anchor: { ...anchor, label: visibleLabel || anchor.href } });
      else appendLines(visibleLabel);
      return;
    }
    for (const child of element.childNodes) visit(child);
  }

  visit(originalTextEl);
  return segments;
}

function normalizeEmoji(alt: string): string {
  return alt.replace(/\uFE0F/g, '');
}

function readOriginalStructure(originalTextEl: HTMLElement): {
  text: string;
  emojis: Array<{ offset: number; emoji: OriginalEmoji }>;
  layout: OriginalLayout;
} {
  let text = '';
  const emojis: Array<{ offset: number; emoji: OriginalEmoji }> = [];

  function visit(node: Node): void {
    if (node.nodeType === 3) {
      text += (node.nodeValue ?? '').replace(/\r\n/g, '\n');
      return;
    }
    if (node.nodeType === 1) {
      const element = node as Element;
      if (element.localName === 'br') {
        text += '\n';
        return;
      }
      if (element.localName === 'img') {
        const alt = element.getAttribute('alt') ?? '';
        const src = sanitizeImageSrc(element.getAttribute('src') ?? '');
        if (alt.trim() && src) {
          const position = text.slice(text.lastIndexOf('\n') + 1).trim() ? 'trailing' : 'leading';
          emojis.push({ offset: text.length, emoji: { alt, normalizedAlt: normalizeEmoji(alt), src, paragraphIndex: 0, position } });
          text += alt;
        }
        return;
      }
    }
    for (const child of node.childNodes) visit(child);
  }

  visit(originalTextEl);
  const lengths: number[] = [];
  let offset = 0;
  let emojiIndex = 0;
  for (const [index, part] of text.split(PARAGRAPH_BREAK).entries()) {
    if (index % 2 === 0 && part.trim()) {
      while (emojiIndex < emojis.length && emojis[emojiIndex].offset < offset + part.length) {
        emojis[emojiIndex].emoji.paragraphIndex = lengths.length;
        emojiIndex += 1;
      }
      lengths.push(Array.from(part.trim()).length);
    }
    offset += part.length;
  }
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const layout = {
    paragraphCount: lengths.length,
    blankLineCount: Math.max(0, lengths.length - 1),
    lineCount: lines.length,
    listItemCount: lines.filter((line) => LIST_ITEM.test(line)).length,
    paragraphRatios: lengths.map((length) => length / total),
  };
  return { text, emojis, layout };
}

export function extractOriginalSnapshot(originalTextEl: HTMLElement): {
  anchors: OriginalAnchor[];
  emojis: OriginalEmoji[];
  layout: OriginalLayout;
} {
  const { emojis, layout } = readOriginalStructure(originalTextEl);
  return { anchors: extractOriginalAnchors(originalTextEl), emojis: emojis.map(({ emoji }) => emoji), layout };
}

function collectIndexedEntities(translated: TranslatedPost): IndexedEntity[] {
  const items: IndexedEntity[] = [];
  for (const url of translated.entities.urls) {
    items.push({
      kind: 'url', start: url.indices[0], end: url.indices[1], href: url.url,
      label: url.displayUrl?.trim() || url.expandedUrl?.trim() || url.url, expectedToken: url.url,
    });
  }
  for (const mention of translated.entities.userMentions) {
    const encoded = safeEncodeURIComponent(mention.screenName);
    if (encoded === null) continue;
    const label = `@${mention.screenName}`;
    items.push({ kind: 'mention', start: mention.indices[0], end: mention.indices[1], href: `/${encoded}`, label, expectedToken: label });
  }
  for (const hashtag of translated.entities.hashtags) {
    const encoded = safeEncodeURIComponent(hashtag.text);
    if (encoded === null) continue;
    const label = `#${hashtag.text}`;
    items.push({ kind: 'hashtag', start: hashtag.indices[0], end: hashtag.indices[1], href: `/hashtag/${encoded}`, label, expectedToken: label });
  }
  return items.sort((a, b) => a.start - b.start);
}

function doesSliceMatchEntity(sliceText: string, entity: IndexedEntity): boolean {
  if (entity.kind === 'url') return sliceText === entity.expectedToken;
  return sliceText.replace(/^＠/, '@').replace(/^＃/, '#').toLowerCase() === entity.expectedToken.toLowerCase();
}

function indexedTokens(translated: TranslatedPost, anchors: OriginalAnchor[], covered: Set<string>): InlineToken[] {
  const chars = Array.from(translated.text);
  const tokens: InlineToken[] = [];
  let cursor = 0;
  for (const entity of collectIndexedEntities(translated)) {
    const { start, end } = entity;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end > chars.length || start >= end) continue;
    if (!doesSliceMatchEntity(chars.slice(start, end).join(''), entity)) continue;
    const safe = sanitizeHref(entity.href);
    if (!safe) continue;

    const { key } = normalizeHrefKey(safe.href, safe.external);
    const original = anchors.find((anchor) => anchor.href === safe.href)
      ?? anchors.find((anchor) => anchor.normalizedKey === key);
    const link = original ?? safe;
    if (start > cursor) tokens.push({ type: 'text', text: chars.slice(cursor, start).join('') });
    tokens.push({ type: 'link', text: entity.label, link });
    covered.add(link.href);
    cursor = end;
  }
  if (cursor < chars.length) tokens.push({ type: 'text', text: chars.slice(cursor).join('') });
  return tokens;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function plainLinkMatch(text: string, anchor: OriginalAnchor): RegExpMatchArray | undefined {
  const alternatives = [...anchor.matchTokens].sort((a, b) => b.length - a.length).map((token) => {
    if (anchor.kind === 'url') {
      const literal = escapeRegex(token);
      return /^[\w-]+(?:\.[\w-]+)+/.test(token) ? `(?:https?://)?${literal}` : literal;
    }
    return `${anchor.kind === 'mention' ? '[@＠]' : '[#＃]'}${escapeRegex(token.slice(1))}`;
  });
  const pattern = new RegExp(alternatives.join('|'), anchor.kind === 'url' ? 'gu' : 'giu');
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (anchor.kind === 'url') {
      if (URL_CONTINUATION.test(text[start - 1] ?? '') || /[.:]/.test(text[start - 1] ?? '') && /[a-z0-9/]/i.test(text[start - 2] ?? '')) continue;
      if (URL_CONTINUATION.test(text[end] ?? '') || /[.:]/.test(text[end] ?? '') && URL_CONTINUATION.test(text[end + 1] ?? '')) continue;
    } else {
      const before = Array.from(text.slice(0, start)).at(-1) ?? '';
      const after = String.fromCodePoint(text.codePointAt(end) ?? 32);
      if (WORD_CHAR.test(before) || /[@＠#＃]/.test(before) || WORD_CHAR.test(after)) continue;
      if (anchor.kind === 'mention' && /[.+%\-]/.test(before) && WORD_CHAR.test(text[start - 2] ?? '')) continue;
    }
    return match;
  }
  return undefined;
}

function restorePlainLinks(tokens: InlineToken[], anchors: OriginalAnchor[], covered: Set<string>): void {
  for (const anchor of anchors) {
    if (covered.has(anchor.href)) continue;
    for (const [index, token] of tokens.entries()) {
      if (token.type !== 'text') continue;
      const match = plainLinkMatch(token.text, anchor);
      if (!match) continue;
      const start = match.index ?? 0;
      const matched = match[0];
      const replacement: InlineToken[] = [];
      if (start > 0) replacement.push({ type: 'text', text: token.text.slice(0, start) });
      replacement.push({ type: 'link', link: anchor, text: matched === anchor.href ? anchor.label : matched });
      const after = token.text.slice(start + matched.length);
      if (after) replacement.push({ type: 'text', text: after });
      tokens.splice(index, 1, ...replacement);
      covered.add(anchor.href);
      break;
    }
  }
}

function restoreInlineEmojis(
  tokens: InlineToken[],
  original: ReturnType<typeof readOriginalStructure>,
): { tokens: InlineToken[]; remaining: OriginalEmoji[] } {
  if (original.emojis.length === 0) return { tokens, remaining: [] };

  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const emojiKeys = new Set(original.emojis.map(({ emoji }) => emoji.normalizedAlt).filter(Boolean));
  const compoundAlts = [...emojiKeys].filter((alt) => segmenter.segment(alt).containing(0)?.segment !== alt);

  function* findGlyphs(text: string): Generator<{ key: string; index: number; length: number }> {
    const graphemes = segmenter.segment(text);
    let cursor = 0;
    for (const { segment, index } of graphemes) {
      if (index < cursor) continue;
      let key = normalizeEmoji(segment);
      let end = index + segment.length;
      while (compoundAlts.some((alt) => alt.length > key.length && alt.startsWith(key))) {
        const next = graphemes.containing(end);
        if (!next) break;
        const extended = key + normalizeEmoji(next.segment);
        if (!compoundAlts.some((alt) => alt.startsWith(extended))) break;
        end += next.segment.length;
        key = extended;
      }
      if (emojiKeys.has(key)) {
        cursor = end;
        yield { key, index, length: end - index };
      }
    }
  }

  const sources = new Map<string, Array<OriginalEmoji | null>>();
  function addSource(key: string, emoji: OriginalEmoji | null): void {
    const sequence = sources.get(key) ?? [];
    sequence.push(emoji);
    sources.set(key, sequence);
  }
  function addNativeEmojis(text: string): void {
    for (const { key } of findGlyphs(text)) addSource(key, null);
  }

  let offset = 0;
  for (const { offset: emojiOffset, emoji } of original.emojis) {
    addNativeEmojis(original.text.slice(offset, emojiOffset));
    addSource(emoji.normalizedAlt, emoji);
    offset = emojiOffset + emoji.alt.length;
  }
  addNativeEmojis(original.text.slice(offset));

  const occurrences = new Map<string, Array<{ token: InlineToken; index: number; length: number }>>();
  for (const token of tokens) {
    if (token.type !== 'text') continue;
    for (const { key, index, length } of findGlyphs(token.text)) {
      const matches = occurrences.get(key) ?? [];
      matches.push({ token, index, length });
      occurrences.set(key, matches);
    }
  }

  const replacements = new Map<InlineToken, Array<{ index: number; length: number; emoji: OriginalEmoji }>>();
  const consumed = new Set<OriginalEmoji>();
  for (const [key, source] of sources) {
    const matches = occurrences.get(key) ?? [];
    // If identical native glyphs and images lost occurrences in translation, reserve the native glyphs.
    const nativeCount = source.filter((emoji) => emoji === null).length;
    let imageBudget = Math.max(0, matches.length - nativeCount);
    let cursor = 0;
    for (const emoji of source) {
      if (emoji && imageBudget === 0) continue;
      const match = matches[cursor++];
      if (!emoji || !match) continue;
      imageBudget -= 1;
      const edits = replacements.get(match.token) ?? [];
      edits.push({ index: match.index, length: match.length, emoji });
      replacements.set(match.token, edits);
      consumed.add(emoji);
    }
  }

  const restored = tokens.flatMap((token): InlineToken[] => {
    const edits = replacements.get(token);
    if (!edits) return [token];
    const parts: InlineToken[] = [];
    let cursor = 0;
    for (const { index, length, emoji } of edits.sort((a, b) => a.index - b.index)) {
      if (index > cursor) parts.push({ type: 'text', text: token.text.slice(cursor, index) });
      parts.push({ type: 'emoji', text: emoji.alt, emoji });
      cursor = index + length;
    }
    if (cursor < token.text.length) parts.push({ type: 'text', text: token.text.slice(cursor) });
    return parts;
  });
  return { tokens: restored, remaining: original.emojis.map(({ emoji }) => emoji).filter((emoji) => !consumed.has(emoji)) };
}

function paragraphCount(text: string): number {
  return text.split(PARAGRAPH_BREAK).filter((part) => part.trim()).length;
}

function restoreLayout(tokens: InlineToken[], layout: OriginalLayout): void {
  const readText = () => tokens.map((token) => token.text).join('');
  const insertBreaks = (positions: Set<number>, breaks: string): void => {
    let offset = 0;
    for (const token of tokens) {
      const end = offset + token.text.length;
      if (token.type === 'text') {
        const edits = [...positions].filter((position) => offset <= position && position <= end).sort((a, b) => a - b);
        if (edits.length > 0) {
          let cursor = 0;
          const parts: string[] = [];
          for (const position of edits) {
            parts.push(token.text.slice(cursor, position - offset), breaks);
            positions.delete(position);
            cursor = position - offset;
          }
          parts.push(token.text.slice(cursor));
          token.text = parts.join('');
        }
      }
      offset = end;
    }
  };

  for (const token of tokens) {
    if (token.type === 'text') token.text = token.text.replace(/\r\n/g, '\n');
  }

  let text = readText();
  const lines = text.split('\n');
  const listCount = lines.filter((line) => LIST_ITEM.test(line.trim())).length;
  if (layout.listItemCount >= 2 && lines.filter((line) => line.trim()).length < layout.lineCount) {
    const positions = new Set<number>();
    const inlineMarker = new RegExp(`(?:(?<=[^\\S\\n]|[。！？；：:])|(?=[•▪▸►①-⑳]))(?=${LIST_MARKER}\\S)`, 'gu');
    const markers = Array.from(text.matchAll(inlineMarker), (match) => match.index);
    let offset = 0;
    for (const token of tokens) {
      if (token.type === 'text') {
        for (const position of markers) {
          if (position < offset || position >= offset + token.text.length) continue;
          const lineStart = text.lastIndexOf('\n', position - 1) + 1;
          if (text.slice(lineStart, position).trim()) positions.add(position);
        }
      }
      offset += token.text.length;
    }
    insertBreaks(new Set([...positions].slice(0, Math.max(0, layout.listItemCount - listCount))), '\n');
    text = readText();
  }

  let missing = layout.paragraphCount - paragraphCount(text);
  if (missing <= 0) return;

  const singleBreaks = new Set<number>();
  let lineEnd = 0;
  const currentLines = text.split('\n');
  for (const [index, line] of currentLines.entries()) {
    lineEnd += line.length;
    const next = currentLines[index + 1]?.trim();
    if (line.trim() && next && !(LIST_ITEM.test(line.trim()) && LIST_ITEM.test(next))) singleBreaks.add(lineEnd);
    lineEnd += 1;
  }
  insertBreaks(new Set([...singleBreaks].slice(0, missing)), '\n');
  text = readText();
  missing = layout.paragraphCount - paragraphCount(text);
  if (missing <= 0) return;

  const sentenceEnds: number[] = [];
  const clauseEnds: number[] = [];
  let offset = 0;
  for (const token of tokens) {
    if (token.type === 'text') {
      for (const match of token.text.matchAll(/([。！？!?]+|[；;]+)[”’」』】）》〉)\]"']*/gu)) {
        const position = offset + match.index + match[0].length;
        const tail = text.slice(position).replace(/^[^\S\n]+/, '');
        if (!tail || /^[\n”’」』】）》〉)\]"']/.test(tail)) continue;
        (/[；;]/.test(match[1]) ? clauseEnds : sentenceEnds).push(position);
      }
    }
    offset += token.text.length;
  }

  const positions = new Set<number>();
  const existing = Array.from(text.matchAll(PARAGRAPH_BREAK))
    .filter((match) => text.slice(0, match.index).trim() && text.slice(match.index + match[0].length).trim())
    .map((match) => match.index);
  const codePointOffsets = new Map<number, number>();
  let previous = 0;
  let codePoints = 0;
  for (const position of [...existing, ...sentenceEnds, ...clauseEnds, text.length].sort((a, b) => a - b)) {
    codePoints += Array.from(text.slice(previous, position)).length;
    codePointOffsets.set(position, codePoints);
    previous = position;
  }
  let ratio = 0;
  for (const part of layout.paragraphRatios.slice(0, -1)) {
    ratio += part;
    const remainingSentenceEnds = sentenceEnds.filter((position) => !positions.has(position));
    const candidates = [...existing, ...(remainingSentenceEnds.length > 0
      ? remainingSentenceEnds
      : clauseEnds.filter((position) => !positions.has(position)))];
    let closest: number | undefined;
    let distance = Infinity;
    for (const position of candidates) {
      const delta = Math.abs((codePointOffsets.get(position) ?? 0) - codePoints * ratio);
      if (delta < distance) {
        closest = position;
        distance = delta;
      }
    }
    if (closest === undefined) break;
    const existingIndex = existing.indexOf(closest);
    if (existingIndex >= 0) existing.splice(existingIndex, 1);
    else positions.add(closest);
    if (positions.size === missing) break;
  }
  insertBreaks(positions, '\n\n');
}

function createLink(doc: Document, link: SanitizedHref, label: string): HTMLAnchorElement {
  const anchor = doc.createElement('a');
  anchor.setAttribute('href', link.href);
  anchor.textContent = label;
  anchor.style.color = 'rgb(29, 155, 240)';
  anchor.style.textDecoration = 'none';
  if (link.external) {
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer nofollow');
  }
  anchor.addEventListener('click', (event) => event.stopPropagation());
  return anchor;
}

function createEmoji(doc: Document, emoji: OriginalEmoji): HTMLImageElement {
  const image = doc.createElement('img');
  image.setAttribute('src', emoji.src);
  image.setAttribute('alt', emoji.alt);
  image.setAttribute('draggable', 'false');
  image.setAttribute('data-xat-emoji', 'true');
  image.style.height = '1.2em';
  image.style.width = '1.2em';
  image.style.verticalAlign = '-0.2em';
  image.style.display = 'inline-block';
  image.style.margin = '0 0.05em';
  return image;
}

function groupLines(tokens: InlineToken[]): InlineToken[][][] {
  let line: InlineToken[] = [];
  let paragraph = [line];
  const paragraphs = [paragraph];
  let newlines = 0;
  let pendingWhitespace = '';
  function append(token: InlineToken): void {
    if (newlines > 0) {
      line = [];
      if (newlines >= 2) {
        paragraph = [];
        paragraphs.push(paragraph);
      }
      paragraph.push(line);
      newlines = 0;
      if (pendingWhitespace) line.push({ type: 'text', text: pendingWhitespace });
      pendingWhitespace = '';
    }
    line.push(token);
  }
  for (const token of tokens) {
    if (token.type !== 'text') {
      append(token);
      continue;
    }
    for (const part of token.text.split(/(\n+)/)) {
      if (part.startsWith('\n')) {
        newlines += part.length;
        pendingWhitespace = '';
      } else if (newlines > 0 && !part.trim()) pendingWhitespace += part;
      else if (part) append({ type: 'text', text: part });
    }
  }
  return paragraphs.map((lines) => lines.filter((items) => items.some((token) => token.text.trim())))
    .filter((lines) => lines.length > 0);
}

export function buildProtectedTranslationBody(doc: Document, originalTextEl: HTMLElement, translated: TranslatedPost): HTMLElement {
  const anchors = extractOriginalAnchors(originalTextEl);
  const original = readOriginalStructure(originalTextEl);
  const covered = new Set<string>();
  const indexed = indexedTokens(translated, anchors, covered);
  restorePlainLinks(indexed, anchors, covered);
  const { tokens, remaining } = restoreInlineEmojis(indexed, original);
  restoreLayout(tokens, original.layout);

  const body = doc.createElement('div');
  body.setAttribute('data-xat-body', 'true');
  body.style.wordBreak = 'break-word';
  body.style.lineHeight = '1.45';
  const groups = groupLines(tokens);
  if (groups.length === 0) groups.push([[{ type: 'text', text: translated.text }]]);

  const paragraphs = groups.map((lines, index) => {
    const paragraph = doc.createElement('div');
    paragraph.setAttribute('data-xat-paragraph', 'true');
    if (index > 0) paragraph.style.marginTop = '0.75em';
    const lineElements = lines.map((items) => {
      const line = doc.createElement('div');
      line.setAttribute('data-xat-line', 'true');
      line.style.whiteSpace = 'pre-wrap';
      if (LIST_ITEM.test(items.map((token) => token.text).join('').trim())) line.setAttribute('data-xat-list-item', 'true');
      for (const token of items) {
        if (token.type === 'link') line.appendChild(createLink(doc, token.link, token.text));
        else if (token.type === 'emoji') line.appendChild(createEmoji(doc, token.emoji));
        else line.appendChild(doc.createTextNode(token.text));
      }
      paragraph.appendChild(line);
      return line;
    });
    body.appendChild(paragraph);
    return lineElements;
  });

  const leadingImages = new Map<HTMLElement, HTMLImageElement>();
  for (const emoji of remaining) {
    const lines = paragraphs[Math.min(emoji.paragraphIndex, paragraphs.length - 1)];
    const image = createEmoji(doc, emoji);
    if (emoji.position === 'leading') {
      const line = lines[0];
      const previous = leadingImages.get(line);
      line.insertBefore(image, previous ? previous.nextSibling : line.firstChild);
      leadingImages.set(line, image);
    } else {
      lines[lines.length - 1].appendChild(image);
    }
  }

  const linkBar = doc.createElement('div');
  for (const anchor of anchors) {
    if (covered.has(anchor.href)) continue;
    linkBar.appendChild(createLink(doc, anchor, anchor.label));
    covered.add(anchor.href);
  }
  if (linkBar.hasChildNodes()) {
    linkBar.setAttribute('data-xat-preserved-links', 'true');
    linkBar.style.marginTop = '6px';
    linkBar.style.display = 'flex';
    linkBar.style.flexWrap = 'wrap';
    linkBar.style.gap = '8px';
    body.appendChild(linkBar);
  }
  return body;
}
