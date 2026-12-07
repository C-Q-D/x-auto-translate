import type { TranslatedPost } from '../shared/errors.ts';
import { createTranslatedPostBuilder, extractSourceDomSegments } from './format-guard.ts';
import type { OriginalAnchor } from './format-guard.ts';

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
