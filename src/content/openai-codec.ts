import type { TranslatedPost } from '../shared/errors.ts';
import { createTranslatedPostBuilder, extractSourceDomSegments } from './format-guard.ts';
import type { OriginalAnchor, SourceDomSegment } from './format-guard.ts';

export interface OpenAIPlaceholder {
  id: number;
  token: string;
  anchor: OriginalAnchor;
}

export interface EncodedOpenAIPost {
  tweetId: string;
  encodedText: string;
  placeholders: ReadonlyArray<OpenAIPlaceholder>;
  markerPrefix: string;
}

export function encodePostForOpenAI(tweetId: string, originalTextEl: HTMLElement): EncodedOpenAIPost {
  const segments = extractSourceDomSegments(originalTextEl);
  const rawPlainLower = segments.map((segment) => segment.type === 'text' ? segment.text : '').join('').toLowerCase();
  const basePrefix = 'XATLINK';
  let markerPrefix = basePrefix;
  for (let suffix = 1; rawPlainLower.includes(`[[${markerPrefix.toLowerCase()}_`); suffix += 1) {
    markerPrefix = `${basePrefix}${suffix}`;
  }

  const placeholders: OpenAIPlaceholder[] = [];
  const encodedText = segments.map((segment) => {
    if (segment.type !== 'anchor') return segment.text;
    const id = placeholders.length;
    const token = `[[${markerPrefix}_${id}]]`;
    placeholders.push({ id, token, anchor: segment.anchor });
    return token;
  }).join('');
  return { tweetId, encodedText, placeholders, markerPrefix };
}

export function decodeOpenAITranslation(encoded: EncodedOpenAIPost, rawContent: string): TranslatedPost | null {
  const normalized = rawContent.replace(/\r\n?/g, '\n');
  if (normalized.trim().length === 0) return null;
  if (encoded.placeholders.length === 0) {
    return { tweetId: encoded.tweetId, text: normalized, entities: { urls: [], userMentions: [], hashtags: [] } };
  }

  const builder = createTranslatedPostBuilder(encoded.tweetId);
  const pattern = new RegExp(`\\[\\[${encoded.markerPrefix}_(\\d+)\\]\\]`, 'g');
  const seenIds = new Set<number>();
  let cursor = 0;
  for (const match of normalized.matchAll(pattern)) {
    const [token, rawId] = match;
    builder.appendText(normalized.slice(cursor, match.index));
    cursor = match.index + token.length;
    const id = Number(rawId);
    const placeholder = encoded.placeholders[id];
    if (!placeholder) {
      builder.appendText(token);
    } else if (!seenIds.has(id)) {
      seenIds.add(id);
      builder.appendAnchor(placeholder.anchor);
    }
  }
  builder.appendText(normalized.slice(cursor));
  const result = builder.build();
  return result.text.trim().length === 0 ? null : result;
}

export const ARTICLE_MAX_CHUNK_CHARS = 2_500;
export const ARTICLE_MAX_CHUNK_BLOCKS = 8;
export const ARTICLE_MAX_SINGLE_BLOCK_CHARS = 4_500;

interface ArticlePlaceholder extends OpenAIPlaceholder {
  ownerItemIndex: number;
}

export interface EncodedArticleChunk {
  tweetId: string;
  encodedText: string;
  placeholders: ReadonlyArray<ArticlePlaceholder>;
  linkPrefix: string;
  blockPrefix: string;
  itemCount: number;
}

export function countArticleSegmentChars(segments: ReadonlyArray<SourceDomSegment>): number {
  return segments.reduce((length, segment) =>
    length + Array.from(segment.type === 'anchor' ? segment.anchor.label || segment.anchor.href : segment.text).length, 0);
}

function appendSplitSegment(target: SourceDomSegment[], segment: SourceDomSegment): void {
  const previous = target.at(-1);
  if (segment.type !== 'anchor' && previous?.type === segment.type) previous.text += segment.text;
  else target.push({ ...segment });
}

function appendSeparator(target: SourceDomSegment[], separator: string): void {
  if (separator) appendSplitSegment(target, { type: separator.includes('\n') ? 'newline' : 'text', text: separator });
}

export function splitLongBlockSegments(
  segments: ReadonlyArray<SourceDomSegment>,
  maxPartChars = ARTICLE_MAX_CHUNK_CHARS,
  splitThreshold = ARTICLE_MAX_SINGLE_BLOCK_CHARS,
): { parts: SourceDomSegment[][]; separators: string[] } {
  if (countArticleSegmentChars(segments) <= splitThreshold) return { parts: [Array.from(segments)], separators: [] };
  if (!Number.isSafeInteger(maxPartChars) || maxPartChars < 1) throw new RangeError('Invalid article part length');

  // Text uses code points so even a split through an unbroken word keeps surrogate pairs intact.
  const units: SourceDomSegment[] = [];
  for (const segment of segments) {
    if (segment.type === 'anchor') units.push(segment);
    else for (const text of segment.text) units.push({ type: segment.type, text });
  }

  const parts: SourceDomSegment[][] = [];
  const separators: string[] = [];
  const leading: SourceDomSegment[] = [];
  let start = 0;
  while (start < units.length) {
    let end = start;
    let length = 0;
    let newline = -1;
    let sentence = -1;
    let whitespace = -1;
    let hasText = false;
    while (end < units.length) {
      const unit = units[end];
      const previous = units[end - 1];
      if (hasText && unit.type !== 'anchor' && /^\s$/u.test(unit.text) &&
          (previous.type === 'anchor' || !/^\s$/u.test(previous.text))) {
        whitespace = end;
        if (previous.type === 'text' && /[.!?。！？]$/u.test(previous.text)) sentence = end;
      }
      if (hasText && unit.type === 'newline' && previous.type !== 'newline') newline = end;
      const width = unit.type === 'anchor' ? countArticleSegmentChars([unit]) : 1;
      if (end > start && length + width > maxPartChars) break;
      if (unit.type === 'text' && unit.text.trim()) hasText = true;
      length += width;
      end += 1;
    }

    const cut = end === units.length ? end : newline >= 0 ? newline : sentence >= 0 ? sentence : whitespace;
    const partEnd = cut > start ? cut : end;
    const part: SourceDomSegment[] = [];
    for (let i = start; i < partEnd; i += 1) appendSplitSegment(part, units[i]);

    let next = partEnd;
    let separator = '';
    if (partEnd < units.length) {
      for (; next < units.length; next += 1) {
        const unit = units[next];
        if (unit.type === 'anchor' || !/^\s$/u.test(unit.text)) break;
        separator += unit.text;
      }
    }

    if (part.some((segment) => segment.type === 'text' && segment.text.trim())) {
      if (leading.length > 0) {
        for (const segment of part) appendSplitSegment(leading, segment);
        parts.push(leading.splice(0));
      } else {
        parts.push(part);
      }
      if (next < units.length) separators.push(separator);
      else appendSeparator(parts[parts.length - 1], separator);
    } else {
      const previousPart = parts.at(-1);
      if (previousPart) {
        appendSeparator(previousPart, separators.pop() ?? '');
        for (const segment of part) appendSplitSegment(previousPart, segment);
        if (next < units.length) separators.push(separator);
        else appendSeparator(previousPart, separator);
      } else {
        for (const segment of part) appendSplitSegment(leading, segment);
        appendSeparator(leading, separator);
      }
    }

    start = next;
  }
  return { parts: parts.length > 0 ? parts : [leading], separators };
}

function findArticlePrefix(rawPlainLower: string, base: string, suffixStart: string): string {
  let prefix = base;
  for (let i = 1; rawPlainLower.includes(`[[${prefix.toLowerCase()}${suffixStart}`); i += 1) {
    prefix = `${base}${i}`;
  }
  return prefix;
}

export function encodeArticleChunkForOpenAI(
  articleCacheId: string,
  blockSegments: ReadonlyArray<ReadonlyArray<SourceDomSegment>>,
): EncodedArticleChunk {
  const rawPlainLower = blockSegments.flatMap((segments) => segments.map((segment) =>
    segment.type === 'text' ? segment.text : '',
  )).join('').toLowerCase();
  const linkPrefix = findArticlePrefix(rawPlainLower, 'XATLINK', '_');
  const blockPrefix = findArticlePrefix(rawPlainLower, 'XATBLOCK', '');
  const itemCount = blockSegments.length;
  const placeholders: ArticlePlaceholder[] = [];
  const encodedText = blockSegments.map((segments, ownerItemIndex) => {
    const body = segments.map((segment) => {
      if (segment.type !== 'anchor') return segment.text;
      const id = placeholders.length;
      const token = `[[${linkPrefix}_${id}]]`;
      placeholders.push({ id, token, anchor: segment.anchor, ownerItemIndex });
      return token;
    }).join('');
    return itemCount > 1 ? `[[${blockPrefix}_${ownerItemIndex}]]\n${body}` : body;
  }).join('\n\n');
  return { tweetId: articleCacheId, encodedText, placeholders, linkPrefix, blockPrefix, itemCount };
}

function trimNewlines(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 10) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 10) end -= 1;
  return value.slice(start, end);
}

export function decodeArticleChunkForOpenAI(encoded: EncodedArticleChunk, rawContent: string): TranslatedPost[] | null {
  const normalized = rawContent.replace(/\r\n?/g, '\n');
  if (!normalized.trim() || encoded.itemCount < 1) return null;

  let items = [normalized];
  if (encoded.itemCount > 1) {
    const marker = new RegExp(`\\[\\[${encoded.blockPrefix}_(\\d+)\\]\\]`, 'g');
    const matches = Array.from(normalized.matchAll(marker));
    if (matches.length !== encoded.itemCount || normalized.slice(0, matches[0].index).trim()) return null;
    if (matches.some((match, index) => match[1] !== String(index))) return null;
    items = matches.map((match, i) =>
      trimNewlines(normalized.slice(match.index + match[0].length, matches[i + 1]?.index)));
  }

  const linkPattern = new RegExp(`\\[\\[${encoded.linkPrefix}_(\\d+)\\]\\]`, 'g');
  const leakedMarker = new RegExp(`\\[\\[(?:${encoded.linkPrefix}_|${encoded.blockPrefix})`, 'i');
  const translated: TranslatedPost[] = [];
  for (const [itemIndex, body] of items.entries()) {
    if (!body.trim()) return null;
    const builder = createTranslatedPostBuilder(encoded.tweetId);
    const seenIds = new Set<number>();
    let cursor = 0;
    for (const match of body.matchAll(linkPattern)) {
      const [token, rawId] = match;
      const id = Number(rawId);
      const placeholder = encoded.placeholders[id];
      const text = body.slice(cursor, match.index);
      if (rawId !== String(id) || placeholder?.ownerItemIndex !== itemIndex || leakedMarker.test(text)) return null;
      builder.appendText(text);
      if (!seenIds.has(id)) {
        builder.appendAnchor(placeholder.anchor);
        seenIds.add(id);
      }
      cursor = match.index + token.length;
    }
    const tail = body.slice(cursor);
    if (leakedMarker.test(tail)) return null;
    builder.appendText(tail);
    const result = builder.build();
    if (!result.text.trim()) return null;
    translated.push(result);
  }
  return translated;
}

export function mergeTranslatedParts(
  articleCacheId: string,
  parts: ReadonlyArray<TranslatedPost>,
  separators: ReadonlyArray<string>,
): TranslatedPost {
  const combined: TranslatedPost = {
    tweetId: articleCacheId, text: '', entities: { urls: [], userMentions: [], hashtags: [] },
  };
  let offset = 0;
  function shifted<T extends { indices: [number, number] }>(entity: T): T {
    return { ...entity, indices: [entity.indices[0] + offset, entity.indices[1] + offset] };
  }

  for (const [i, part] of parts.entries()) {
    for (const url of part.entities.urls) combined.entities.urls.push(shifted(url));
    for (const mention of part.entities.userMentions) combined.entities.userMentions.push(shifted(mention));
    for (const hashtag of part.entities.hashtags) combined.entities.hashtags.push(shifted(hashtag));
    const piece = part.text + (i < parts.length - 1 ? separators[i] ?? '' : '');
    combined.text += piece;
    offset += Array.from(piece).length;
  }
  return combined;
}
