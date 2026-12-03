import type { TranslatedPost } from '../shared/errors.ts';

interface IndexedEntity {
  kind: 'url' | 'mention' | 'hashtag';
  start: number;
  end: number;
  href: string;
  label: string;
  expectedToken: string;
}

const ASCII_CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

export function sanitizeHref(rawHref: string): { href: string; external: boolean } | null {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || ASCII_CONTROL_CHAR_REGEX.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return null;
    }
    return { href: trimmed, external: false };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { href: trimmed, external: true };
    }
  } catch {
    return null;
  }

  return null;
}

function safeEncodeURIComponent(value: string): string | null {
  try {
    return encodeURIComponent(value);
  } catch {
    return null;
  }
}

function collectIndexedEntities(translated: TranslatedPost): IndexedEntity[] {
  const items: IndexedEntity[] = [];

  for (const u of translated.entities.urls) {
    items.push({
      kind: 'url',
      start: u.indices[0],
      end: u.indices[1],
      href: u.url,
      label: u.displayUrl || u.expandedUrl || u.url,
      expectedToken: u.url,
    });
  }

  for (const m of translated.entities.userMentions) {
    const encoded = safeEncodeURIComponent(m.screenName);
    if (encoded === null) {
      continue;
    }
    items.push({
      kind: 'mention',
      start: m.indices[0],
      end: m.indices[1],
      href: `/${encoded}`,
      label: `@${m.screenName}`,
      expectedToken: `@${m.screenName}`,
    });
  }

  for (const h of translated.entities.hashtags) {
    const encoded = safeEncodeURIComponent(h.text);
    if (encoded === null) {
      continue;
    }
    items.push({
      kind: 'hashtag',
      start: h.indices[0],
      end: h.indices[1],
      href: `/hashtag/${encoded}`,
      label: `#${h.text}`,
      expectedToken: `#${h.text}`,
    });
  }

  return items.sort((a, b) => a.start - b.start);
}

function doesSliceMatchEntity(sliceText: string, entity: IndexedEntity): boolean {
  if (entity.kind === 'url') {
    return sliceText === entity.expectedToken;
  }
  if (entity.kind === 'mention') {
    return sliceText.replace(/^＠/, '@').toLowerCase() === entity.expectedToken.toLowerCase();
  }
  return sliceText.replace(/^＃/, '#').toLowerCase() === entity.expectedToken.toLowerCase();
}

function createLinkElement(doc: Document, rawHref: string, label: string): HTMLAnchorElement | Text {
  const safe = sanitizeHref(rawHref);
  if (!safe) {
    return doc.createTextNode(label);
  }

  const a = doc.createElement('a');
  a.setAttribute('href', safe.href);
  a.textContent = label;
  a.style.color = 'rgb(29, 155, 240)';
  a.style.textDecoration = 'none';
  if (safe.external) {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer nofollow');
  }
  return a;
}

function renderTranslatedBody(doc: Document, originalTextEl: HTMLElement, translated: TranslatedPost): HTMLElement {
  const body = doc.createElement('div');
  body.setAttribute('data-xat-body', 'true');
  body.style.whiteSpace = 'pre-wrap';
  body.style.wordBreak = 'break-word';
  body.style.lineHeight = '1.45';

  const chars = Array.from(translated.text);
  const entities = collectIndexedEntities(translated);
  const renderedHrefs = new Set<string>();

  let cursor = 0;
  for (const entity of entities) {
    if (entity.start < cursor || entity.end > chars.length || entity.start >= entity.end) {
      continue;
    }
    const sliceText = chars.slice(entity.start, entity.end).join('');
    if (!doesSliceMatchEntity(sliceText, entity)) {
      continue;
    }
    if (entity.start > cursor) {
      body.appendChild(doc.createTextNode(chars.slice(cursor, entity.start).join('')));
    }
    const safe = sanitizeHref(entity.href);
    body.appendChild(createLinkElement(doc, entity.href, entity.label));
    if (safe) {
      renderedHrefs.add(safe.href);
    }
    cursor = entity.end;
  }

  if (cursor < chars.length) {
    body.appendChild(doc.createTextNode(chars.slice(cursor).join('')));
  }

  // Lightweight link-preservation guard: ensure no safe original <a> link is ever lost.
  const originalAnchors = Array.from(originalTextEl.querySelectorAll('a[href]'));
  const missingAnchors = originalAnchors.filter((anchor) => {
    const rawHref = anchor.getAttribute('href');
    if (!rawHref) {
      return false;
    }
    const safe = sanitizeHref(rawHref);
    return safe !== null && !renderedHrefs.has(safe.href);
  });

  if (missingAnchors.length > 0) {
    const linkBar = doc.createElement('div');
    linkBar.setAttribute('data-xat-preserved-links', 'true');
    linkBar.style.marginTop = '4px';
    linkBar.style.display = 'flex';
    linkBar.style.flexWrap = 'wrap';
    linkBar.style.gap = '8px';

    for (const anchor of missingAnchors) {
      const rawHref = anchor.getAttribute('href') ?? '';
      const safe = sanitizeHref(rawHref);
      if (!safe || renderedHrefs.has(safe.href)) {
        continue;
      }
      const label = (anchor.textContent ?? '').trim() || safe.href;
      linkBar.appendChild(createLinkElement(doc, safe.href, label));
      renderedHrefs.add(safe.href);
    }
    if (linkBar.childNodes.length > 0) {
      body.appendChild(linkBar);
    }
  }

  return body;
}

export function mountTranslation(textEl: HTMLElement, translated: TranslatedPost): HTMLElement {
  const doc = textEl.ownerDocument;
  const parent = textEl.parentElement;
  if (!parent) {
    throw new Error('Cannot mount translation on detached element');
  }

  // Build the entire translated container before mutating original visibility
  const root = doc.createElement('div');
  root.setAttribute('data-xat-root', translated.tweetId);
  root.style.marginTop = '2px';

  const bodyEl = renderTranslatedBody(doc, textEl, translated);
  root.appendChild(bodyEl);

  const controls = doc.createElement('div');
  controls.setAttribute('data-xat-controls', 'true');
  controls.style.marginTop = '4px';
  controls.style.marginBottom = '6px';
  controls.style.display = 'flex';
  controls.style.alignItems = 'center';
  controls.style.gap = '8px';

  const toggleBtn = doc.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('data-xat-toggle', 'true');
  toggleBtn.textContent = '看原文';
  toggleBtn.style.background = 'transparent';
  toggleBtn.style.border = 'none';
  toggleBtn.style.padding = '0';
  toggleBtn.style.cursor = 'pointer';
  toggleBtn.style.fontSize = '12px';
  toggleBtn.style.color = 'rgb(29, 155, 240)';

  let showingTranslated = true;
  toggleBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    showingTranslated = !showingTranslated;
    if (showingTranslated) {
      textEl.style.display = 'none';
      bodyEl.style.display = '';
      toggleBtn.textContent = '看原文';
    } else {
      textEl.style.display = textEl.getAttribute('data-xat-prev-display') ?? '';
      bodyEl.style.display = 'none';
      toggleBtn.textContent = '看译文';
    }
  });

  controls.appendChild(toggleBtn);
  root.appendChild(controls);

  // Idempotent: remove any existing container immediately following this textEl
  const existing = textEl.nextElementSibling;
  if (existing && existing.hasAttribute('data-xat-root')) {
    existing.remove();
  }

  if (!textEl.hasAttribute('data-xat-hidden')) {
    textEl.setAttribute('data-xat-prev-display', textEl.style.display || '');
    textEl.setAttribute('data-xat-hidden', 'true');
  }
  textEl.style.display = 'none';

  parent.insertBefore(root, textEl.nextSibling);
  return root;
}

export function restoreAllTranslations(root: ParentNode = document): void {
  const injectedRoots = Array.from(root.querySelectorAll('[data-xat-root]'));
  for (const el of injectedRoots) {
    el.remove();
  }

  const hiddenOriginals = Array.from(root.querySelectorAll('[data-xat-hidden="true"]')) as HTMLElement[];
  for (const el of hiddenOriginals) {
    const prevDisplay = el.getAttribute('data-xat-prev-display') ?? '';
    el.style.display = prevDisplay;
    el.removeAttribute('data-xat-hidden');
    el.removeAttribute('data-xat-prev-display');
  }
}
