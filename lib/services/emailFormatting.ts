/**
 * Email body link parsing, safe HTML + plain-text rendering, and Step 3 capacity summary helpers.
 * Pure TypeScript (safe for both browser preview and server MIME generation).
 */

import type { BlastMailbox } from '@/lib/types/blast';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';

export type EmailImageSize = 'small' | 'medium' | 'large';

export const IMAGE_SIZE_WIDTHS: Record<EmailImageSize, number> = {
  small: 120,
  medium: 240,
  large: 480,
};

export interface InlineTextStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export type BodySegment =
  | { type: 'text'; text: string; bold?: boolean; italic?: boolean; underline?: boolean }
  | { type: 'newline' }
  | { type: 'link'; href: string; label: string; bold?: boolean; italic?: boolean; underline?: boolean }
  | { type: 'image'; src: string; alt: string; width: number; href?: string };

export type InlineMarker = '**' | '*' | '__';

function isWrappedInMarker(text: string, marker: InlineMarker): boolean {
  if (text.length <= marker.length * 2) return false;
  if (marker === '*') {
    const leadStars = text.match(/^\*+/)?.[0].length || 0;
    const trailStars = text.match(/\*+$/)?.[0].length || 0;
    return leadStars % 2 === 1 && trailStars % 2 === 1;
  }
  return text.startsWith(marker) && text.endsWith(marker);
}

export function wrapTextSelectionWithMarker(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  marker: InlineMarker,
): { nextText: string; nextSelectionStart: number; nextSelectionEnd: number } {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));

  if (start === end) {
    const nextText = text.slice(0, start) + marker + marker + text.slice(end);
    const cursor = start + marker.length;
    return { nextText, nextSelectionStart: cursor, nextSelectionEnd: cursor };
  }

  const selected = text.slice(start, end);
  const leadingWs = selected.match(/^\s*/)?.[0] ?? '';
  const trailingWs = selected.match(/\s*$/)?.[0] ?? '';
  const core = selected.slice(leadingWs.length, selected.length - trailingWs.length);

  if (!core) {
    const nextText = text.slice(0, end) + marker + marker + text.slice(end);
    const cursor = end + marker.length;
    return { nextText, nextSelectionStart: cursor, nextSelectionEnd: cursor };
  }

  // Toggle off if selection itself is wrapped in this marker
  if (!core.includes('\n') && isWrappedInMarker(core, marker)) {
    const unwrapped = core.slice(marker.length, core.length - marker.length);
    const nextText = text.slice(0, start) + leadingWs + unwrapped + trailingWs + text.slice(end);
    const nextStart = start + leadingWs.length;
    return {
      nextText,
      nextSelectionStart: nextStart,
      nextSelectionEnd: nextStart + unwrapped.length,
    };
  }

  // Toggle off if characters immediately surrounding the selection are this marker
  const before = text.slice(0, start);
  const after = text.slice(end);
  const surroundsMatch =
    marker === '*'
      ? (before.match(/\*+$/)?.[0].length || 0) % 2 === 1 && (after.match(/^\*+/)?.[0].length || 0) % 2 === 1
      : before.endsWith(marker) && after.startsWith(marker);
  if (!core.includes('\n') && surroundsMatch && !leadingWs && !trailingWs) {
    const nextText = before.slice(0, before.length - marker.length) + core + after.slice(marker.length);
    const nextStart = start - marker.length;
    return {
      nextText,
      nextSelectionStart: nextStart,
      nextSelectionEnd: nextStart + core.length,
    };
  }

  const wrappedCore = core.includes('\n')
    ? core
        .split('\n')
        .map((line) =>
          line.replace(/^(\s*)(.*?)(\s*)$/, (_, l, body, r) => (body ? `${l}${marker}${body}${marker}${r}` : line)),
        )
        .join('\n')
    : `${marker}${core}${marker}`;

  const nextText = text.slice(0, start) + leadingWs + wrappedCore + trailingWs + text.slice(end);
  const nextStart = start + leadingWs.length;
  return {
    nextText,
    nextSelectionStart: nextStart,
    nextSelectionEnd: nextStart + wrappedCore.length,
  };
}

export function personalizeText(text: string, name?: string): string {
  const replacement = name?.trim() || 'there';
  return text.replace(/\{\{name\}\}/gi, replacement);
}

export function normalizeUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const candidate = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function normalizeHttpsImageUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function unescapeHtml(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readHtmlAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /\s([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(tag)) !== null) {
    const key = match[1].toLowerCase();
    const val = unescapeHtml((match[2] ?? match[3] ?? match[4] ?? '').trim());
    if (!(key in attrs)) attrs[key] = val;
  }
  return attrs;
}

function parseImageTag(tag: string): { src: string; alt: string; width: number } | null {
  const attrs = readHtmlAttrs(tag);
  const rawSrc = attrs.src || '';
  const src = normalizeHttpsImageUrl(rawSrc);
  if (!src) return null;
  const alt = attrs.alt ?? '';
  const rawWidth = Number.parseInt(attrs.width || '', 10);
  const width =
    Number.isFinite(rawWidth) && rawWidth >= 24 && rawWidth <= 1200
      ? rawWidth
      : IMAGE_SIZE_WIDTHS.medium;
  return { src, alt, width };
}

export function buildEmailImageMarkup(params: {
  src: string;
  alt?: string;
  size?: EmailImageSize;
  width?: number;
  href?: string;
}): string {
  const safeSrc = normalizeHttpsImageUrl(params.src);
  if (!safeSrc) throw new Error('Enter a valid https:// image URL.');
  const safeAlt = (params.alt || '').replace(/[<>]/g, '').trim();
  const safeWidth =
    typeof params.width === 'number' && Number.isFinite(params.width) && params.width >= 24 && params.width <= 1200
      ? Math.round(params.width)
      : IMAGE_SIZE_WIDTHS[params.size || 'medium'];
  const imgTag = `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(safeAlt)}" width="${safeWidth}" style="max-width:100%;height:auto;">`;
  if (params.href?.trim()) {
    const safeHref = normalizeUrl(params.href);
    if (!safeHref) throw new Error('Enter a valid link URL starting with https://, http://, or www.');
    return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${imgTag}</a>`;
  }
  return imgTag;
}

function splitTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"\]]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
    } else if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { url, trailing };
}

type LineAtom =
  | { kind: 'text'; text: string }
  | { kind: 'link'; href: string; label: string; inlineStyle?: InlineTextStyle }
  | { kind: 'image'; src: string; alt: string; width: number; href?: string };

function styleProps(style: InlineTextStyle): InlineTextStyle {
  const out: InlineTextStyle = {};
  if (style.bold) out.bold = true;
  if (style.italic) out.italic = true;
  if (style.underline) out.underline = true;
  return out;
}

function sameStyle(a: InlineTextStyle, b: InlineTextStyle): boolean {
  return Boolean(a.bold) === Boolean(b.bold) && Boolean(a.italic) === Boolean(b.italic) && Boolean(a.underline) === Boolean(b.underline);
}

function pushTextSegment(segments: BodySegment[], text: string, style: InlineTextStyle) {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.type === 'text' && sameStyle(last, style)) {
    last.text += text;
    return;
  }
  segments.push({ type: 'text', text, ...styleProps(style) });
}

function countChars(str: string, offset: number, ch: string): number {
  let count = 0;
  while (offset + count < str.length && str[offset + count] === ch) count++;
  return count;
}

function stripClosingUrlMarkers(rawUrl: string, openDelims: InlineMarker[]): { cleaned: string; stripped: string } {
  let cleaned = rawUrl;
  let stripped = '';
  const openSet = new Set(openDelims);
  let changed = true;
  while (changed && cleaned.length > 0) {
    changed = false;
    if (openSet.has('**') && cleaned.endsWith('**')) {
      stripped = '**' + stripped;
      cleaned = cleaned.slice(0, -2);
      changed = true;
    } else if (openSet.has('__') && cleaned.endsWith('__')) {
      stripped = '__' + stripped;
      cleaned = cleaned.slice(0, -2);
      changed = true;
    } else if (openSet.has('*') && cleaned.endsWith('*') && !cleaned.endsWith('**')) {
      stripped = '*' + stripped;
      cleaned = cleaned.slice(0, -1);
      changed = true;
    }
  }
  return { cleaned, stripped };
}

interface Cursor {
  atomIdx: number;
  offset: number;
}

function parseLineAtoms(
  atoms: LineAtom[],
  start: Cursor,
  activeDelim: InlineMarker | null,
  openDelims: InlineMarker[],
  style: InlineTextStyle,
): { segments: BodySegment[]; next: Cursor; closed: boolean } {
  const segments: BodySegment[] = [];
  let pos: Cursor = { ...start };
  let hasContent = false;
  let lastCharWasSpace = true;

  const isClosingHere = (s: string, offset: number): number => {
    if (!activeDelim || !hasContent) return 0;
    if (activeDelim === '**') return s.startsWith('**', offset) ? 2 : 0;
    if (activeDelim === '__') return s.startsWith('__', offset) ? 2 : 0;
    if (activeDelim === '*') {
      if (lastCharWasSpace) return 0;
      const stars = countChars(s, offset, '*');
      if (stars === 1 || stars >= 3) return 1;
    }
    return 0;
  };

  while (pos.atomIdx < atoms.length) {
    const atom = atoms[pos.atomIdx];
    if (atom.kind === 'link') {
      const merged: InlineTextStyle = {
        bold: Boolean(style.bold || atom.inlineStyle?.bold),
        italic: Boolean(style.italic || atom.inlineStyle?.italic),
        underline: Boolean(style.underline || atom.inlineStyle?.underline),
      };
      segments.push({ type: 'link', href: atom.href, label: atom.label, ...styleProps(merged) });
      hasContent = true;
      lastCharWasSpace = false;
      pos = { atomIdx: pos.atomIdx + 1, offset: 0 };
      continue;
    }
    if (atom.kind === 'image') {
      segments.push({
        type: 'image',
        src: atom.src,
        alt: atom.alt,
        width: atom.width,
        ...(atom.href ? { href: atom.href } : {}),
      });
      hasContent = true;
      lastCharWasSpace = false;
      pos = { atomIdx: pos.atomIdx + 1, offset: 0 };
      continue;
    }

    const s = atom.text;
    if (pos.offset >= s.length) {
      pos = { atomIdx: pos.atomIdx + 1, offset: 0 };
      continue;
    }

    const closeLen = isClosingHere(s, pos.offset);
    if (closeLen > 0) {
      return {
        segments,
        next: { atomIdx: pos.atomIdx, offset: pos.offset + closeLen },
        closed: true,
      };
    }

    // Bare URL detection (only at URL boundary or start of scheme)
    if (
      (s.startsWith('http://', pos.offset) ||
        s.startsWith('https://', pos.offset) ||
        s.startsWith('HTTP://', pos.offset) ||
        s.startsWith('HTTPS://', pos.offset) ||
        /^www\./i.test(s.slice(pos.offset))) &&
      (pos.offset === 0 || !/[a-zA-Z0-9]/.test(s[pos.offset - 1]))
    ) {
      const urlMatch = /^(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)/i.exec(s.slice(pos.offset));
      if (urlMatch) {
        let candidate = urlMatch[0];
        const firstStrip = stripClosingUrlMarkers(candidate, openDelims);
        candidate = firstStrip.cleaned;
        const { url: rawUrl, trailing } = splitTrailingUrlPunctuation(candidate);
        const secondStrip = stripClosingUrlMarkers(rawUrl, openDelims);
        const finalRawUrl = secondStrip.cleaned;
        const consumedLen = finalRawUrl.length;
        const normalized = normalizeUrl(finalRawUrl);
        if (normalized && consumedLen > 0) {
          segments.push({ type: 'link', href: normalized, label: finalRawUrl, ...styleProps(style) });
          hasContent = true;
          lastCharWasSpace = false;
          pos = { atomIdx: pos.atomIdx, offset: pos.offset + consumedLen };
          void trailing;
          continue;
        }
      }
    }

    // Opening markers (** before *, and __)
    if (s.startsWith('**', pos.offset)) {
      const inner = parseLineAtoms(
        atoms,
        { atomIdx: pos.atomIdx, offset: pos.offset + 2 },
        '**',
        [...openDelims, '**'],
        { ...style, bold: true },
      );
      if (inner.closed) {
        for (const seg of inner.segments) {
          if (seg.type === 'text') pushTextSegment(segments, seg.text, seg);
          else segments.push(seg);
        }
        hasContent = true;
        lastCharWasSpace = false;
        pos = inner.next;
        continue;
      }
      pushTextSegment(segments, '**', style);
      hasContent = true;
      lastCharWasSpace = false;
      pos = { atomIdx: pos.atomIdx, offset: pos.offset + 2 };
      continue;
    }

    if (s.startsWith('__', pos.offset)) {
      const inner = parseLineAtoms(
        atoms,
        { atomIdx: pos.atomIdx, offset: pos.offset + 2 },
        '__',
        [...openDelims, '__'],
        { ...style, underline: true },
      );
      if (inner.closed) {
        for (const seg of inner.segments) {
          if (seg.type === 'text') pushTextSegment(segments, seg.text, seg);
          else segments.push(seg);
        }
        hasContent = true;
        lastCharWasSpace = false;
        pos = inner.next;
        continue;
      }
      pushTextSegment(segments, '__', style);
      hasContent = true;
      lastCharWasSpace = false;
      pos = { atomIdx: pos.atomIdx, offset: pos.offset + 2 };
      continue;
    }

    if (s[pos.offset] === '*') {
      const nextChar = s[pos.offset + 1];
      const nextIsAtom = pos.offset + 1 >= s.length && pos.atomIdx + 1 < atoms.length && atoms[pos.atomIdx + 1].kind !== 'text';
      const canOpenItalic = (nextChar !== undefined && nextChar !== '*' && !/\s/.test(nextChar)) || nextIsAtom;
      if (canOpenItalic) {
        const inner = parseLineAtoms(
          atoms,
          { atomIdx: pos.atomIdx, offset: pos.offset + 1 },
          '*',
          [...openDelims, '*'],
          { ...style, italic: true },
        );
        if (inner.closed) {
          for (const seg of inner.segments) {
            if (seg.type === 'text') pushTextSegment(segments, seg.text, seg);
            else segments.push(seg);
          }
          hasContent = true;
          lastCharWasSpace = false;
          pos = inner.next;
          continue;
        }
      }
      pushTextSegment(segments, '*', style);
      hasContent = true;
      lastCharWasSpace = false;
      pos = { atomIdx: pos.atomIdx, offset: pos.offset + 1 };
      continue;
    }

    // Consume plain text up to the next special character (*, _, h/H, w/W)
    let end = pos.offset + 1;
    while (end < s.length) {
      const ch = s[end];
      if (ch === '*' || ch === '_') break;
      if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(s.slice(end))) break;
      if ((ch === 'w' || ch === 'W') && /^www\./i.test(s.slice(end))) break;
      end++;
    }
    const chunk = s.slice(pos.offset, end);
    pushTextSegment(segments, chunk, style);
    if (/\S/.test(chunk)) hasContent = true;
    lastCharWasSpace = /\s$/.test(chunk);
    pos = { atomIdx: pos.atomIdx, offset: end };
  }

  return { segments, next: pos, closed: false };
}

function appendRawTextAtoms(lines: LineAtom[][], text: string) {
  if (!text) return;
  const parts = text.split(/\r?\n/);
  parts.forEach((part, idx) => {
    if (idx > 0) lines.push([]);
    if (!part) return;
    const currentLine = lines[lines.length - 1];
    const last = currentLine[currentLine.length - 1];
    if (last && last.kind === 'text') last.text += part;
    else currentLine.push({ kind: 'text', text: part });
  });
}

function appendRawWithImages(lines: LineAtom[][], text: string) {
  if (!text) return;
  const imgRegex = /<img\b[^>]*>/gi;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = imgRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendRawTextAtoms(lines, text.slice(lastIndex, match.index));
    }
    const parsed = parseImageTag(match[0]);
    if (parsed) {
      lines[lines.length - 1].push({ kind: 'image', ...parsed });
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    appendRawTextAtoms(lines, text.slice(lastIndex));
  }
}

function stripTags(input: string): string {
  return input.replace(/<[^>]*>/g, '').trim();
}

/**
 * Parses a message body containing plain text, **bold**, *italic*, __underline__,
 * bare URLs (http://, https://, www.), <img ...> tags (https only),
 * and/or <a href="...">...</a> tags into structured segments.
 */
export function tokenizeEmailBody(rawBody: string): BodySegment[] {
  const lines: LineAtom[][] = [[]];
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(rawBody)) !== null) {
    if (match.index > lastIndex) {
      appendRawWithImages(lines, rawBody.slice(lastIndex, match.index));
    }
    const rawHref = unescapeHtml((match[1] ?? match[2] ?? match[3] ?? '').trim());
    const innerHtml = match[4] || '';
    const imgMatch = /<img\b[^>]*>/i.exec(innerHtml);
    const remainingText = stripTags(innerHtml);
    const normalized = normalizeUrl(rawHref);

    if (imgMatch && !remainingText) {
      const parsedImg = parseImageTag(imgMatch[0]);
      if (parsedImg) {
        lines[lines.length - 1].push({
          kind: 'image',
          ...parsedImg,
          ...(normalized ? { href: normalized } : {}),
        });
      }
    } else {
      const labelText = remainingText || rawHref;
      if (normalized) {
        const innerParsed = parseLineAtoms([{ kind: 'text', text: labelText }], { atomIdx: 0, offset: 0 }, null, [], {});
        const textSegs = innerParsed.segments.filter((s): s is Extract<BodySegment, { type: 'text' }> => s.type === 'text');
        if (textSegs.length === innerParsed.segments.length && textSegs.length > 0 && textSegs.every((s) => sameStyle(s, textSegs[0]))) {
          lines[lines.length - 1].push({
            kind: 'link',
            href: normalized,
            label: textSegs.map((s) => s.text).join(''),
            inlineStyle: styleProps(textSegs[0]),
          });
        } else {
          lines[lines.length - 1].push({ kind: 'link', href: normalized, label: labelText });
        }
      } else if (labelText) {
        appendRawTextAtoms(lines, labelText);
      }
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < rawBody.length) {
    appendRawWithImages(lines, rawBody.slice(lastIndex));
  }

  const segments: BodySegment[] = [];
  lines.forEach((lineAtoms, idx) => {
    if (idx > 0) segments.push({ type: 'newline' });
    if (!lineAtoms.length) return;
    const parsed = parseLineAtoms(lineAtoms, { atomIdx: 0, offset: 0 }, null, [], {});
    for (const seg of parsed.segments) {
      if (seg.type === 'text') pushTextSegment(segments, seg.text, seg);
      else segments.push(seg);
    }
  });

  return segments;
}

export function segmentsToPlainText(segments: BodySegment[]): string {
  return segments
    .map((seg) => {
      if (seg.type === 'newline') return '\n';
      if (seg.type === 'text') return seg.text;
      if (seg.type === 'image') {
        const alt = seg.alt.trim();
        if (seg.href) return alt ? `${alt} (${seg.href})` : seg.href;
        return alt;
      }
      const normalizedLabel = normalizeUrl(seg.label);
      if (normalizedLabel && normalizedLabel === seg.href) return seg.label;
      return `${seg.label} (${seg.href})`;
    })
    .join('');
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapInlineStylesHtml(innerHtml: string, style: InlineTextStyle): string {
  let out = innerHtml;
  if (style.underline) out = `<u>${out}</u>`;
  if (style.italic) out = `<em>${out}</em>`;
  if (style.bold) out = `<strong>${out}</strong>`;
  return out;
}

export async function segmentsToHtmlFragment(
  segments: BodySegment[],
  rewriteHref?: (url: string) => Promise<string> | string,
): Promise<string> {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.type === 'newline') {
      parts.push('<br />');
    } else if (seg.type === 'text') {
      parts.push(wrapInlineStylesHtml(escapeHtml(seg.text), seg));
    } else if (seg.type === 'image') {
      const imgTag = `<img src="${escapeHtml(seg.src)}" alt="${escapeHtml(seg.alt)}" width="${seg.width}" style="max-width:100%;height:auto;">`;
      if (seg.href) {
        const targetHref = rewriteHref ? await rewriteHref(seg.href) : seg.href;
        parts.push(
          `<a href="${escapeHtml(targetHref)}" target="_blank" rel="noopener noreferrer">${imgTag}</a>`,
        );
      } else {
        parts.push(imgTag);
      }
    } else {
      const targetHref = rewriteHref ? await rewriteHref(seg.href) : seg.href;
      const labelHtml = wrapInlineStylesHtml(escapeHtml(seg.label), seg);
      parts.push(
        `<a href="${escapeHtml(targetHref)}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;text-decoration:underline;">${labelHtml}</a>`,
      );
    }
  }
  return parts.join('');
}

export interface RenderEmailOptions {
  body: string;
  senderName?: string;
  businessAddress?: string;
  optOutText?: string;
  unsubscribeUrl?: string;
  openTrackingPixelUrl?: string;
  rewriteHref?: (url: string) => Promise<string> | string;
}

/**
 * Renders both a clean plain-text email body and an HTML email body.
 * - Converts http://, https://, www., and <a href> links into clickable links opening in a new tab.
 * - Rewrites body links via `rewriteHref` (for click tracking) while keeping visible text unchanged.
 * - Keeps unsubscribe links direct (never click-tracked) and preserves compliance footer.
 */
export async function renderEmailContent(
  options: RenderEmailOptions,
): Promise<{ text: string; html: string }> {
  const unsubUrl = options.unsubscribeUrl?.trim() || '';
  const inlineUnsubMode = options.optOutText === undefined && options.senderName === undefined && options.businessAddress === undefined;
  const UNSUB_MARKER = '[[MAILFLOW_UNSUB_TOKEN]]';

  let rawBodyForTokens = options.body;
  let appendedInlineUnsub = false;
  if (inlineUnsubMode && unsubUrl) {
    if (/\[Unsubscribe(?: Link)?\]/i.test(rawBodyForTokens)) {
      rawBodyForTokens = rawBodyForTokens.replace(/\[Unsubscribe(?: Link)?\]/gi, UNSUB_MARKER);
    } else if (!rawBodyForTokens.includes(unsubUrl)) {
      appendedInlineUnsub = true;
    }
  }

  const bodySegments = tokenizeEmailBody(rawBodyForTokens);
  let bodyPlain = segmentsToPlainText(bodySegments);
  let bodyHtml = await segmentsToHtmlFragment(bodySegments, options.rewriteHref);

  if (inlineUnsubMode && unsubUrl) {
    bodyPlain = bodyPlain.split(UNSUB_MARKER).join(unsubUrl);
    bodyHtml = bodyHtml
      .split(escapeHtml(UNSUB_MARKER))
      .join(
        `<a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#4b5563;text-decoration:underline;">Unsubscribe</a>`,
      );
    if (appendedInlineUnsub) {
      bodyPlain = `${bodyPlain}\nUnsubscribe: ${unsubUrl}`;
      bodyHtml = `${bodyHtml}<br />Unsubscribe: <a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#4b5563;text-decoration:underline;">Unsubscribe</a>`;
    }
  }

  const footerLines: string[] = [];
  if (options.senderName?.trim()) footerLines.push(options.senderName.trim());
  if (options.businessAddress?.trim()) footerLines.push(options.businessAddress.trim());

  const optOutRaw = options.optOutText?.trim() || '';

  let optOutPlain = optOutRaw;
  let optOutHtml = '';
  if (!inlineUnsubMode && (optOutRaw || unsubUrl)) {
    if (unsubUrl) {
      if (/\[Unsubscribe(?: Link)?\]/i.test(optOutRaw)) {
        optOutPlain = optOutRaw.replace(/\[Unsubscribe(?: Link)?\]/gi, unsubUrl);
        const parts = optOutRaw.split(/(\[Unsubscribe(?: Link)?\])/i);
        optOutHtml = parts
          .map((part) =>
            /^\[Unsubscribe(?: Link)?\]$/i.test(part)
              ? `<a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#4b5563;text-decoration:underline;">Unsubscribe</a>`
              : escapeHtml(part),
          )
          .join('');
      } else {
        optOutPlain = optOutRaw ? `${optOutRaw}\nUnsubscribe: ${unsubUrl}` : `Unsubscribe: ${unsubUrl}`;
        optOutHtml = `${optOutRaw ? `${escapeHtml(optOutRaw)}<br />` : ''}Unsubscribe: <a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#4b5563;text-decoration:underline;">Unsubscribe</a>`;
      }
    } else {
      optOutHtml = escapeHtml(optOutRaw);
    }
  }

  const textParts = [bodyPlain];
  const allFooterPlain = [...footerLines, ...(optOutPlain ? [optOutPlain] : [])].filter(Boolean);
  if (allFooterPlain.length) {
    textParts.push(allFooterPlain.join('\n'));
  }
  const text = textParts.join('\n\n');

  const footerHtmlLines: string[] = [
    ...footerLines.map((line) => escapeHtml(line)),
    ...(optOutHtml ? [optOutHtml] : []),
  ];

  const footerBlock = footerHtmlLines.length
    ? `<div style="margin-top:24px;padding-top:16px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.6;color:#6b7280;">${footerHtmlLines.join('<br />')}</div>`
    : '';

  const pixelTag = options.openTrackingPixelUrl
    ? `<img src="${escapeHtml(options.openTrackingPixelUrl)}" width="1" height="1" alt="" style="display:none;width:1px;height:1px;border:0;" />`
    : '';

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111827;"><div>${bodyHtml}</div>${footerBlock}${pixelTag}</body></html>`;

  return { text, html };
}

export function todayDateInTimeZone(timeZone = BLAST_CONFIG.DEFAULT_SENDING_WINDOW.timeZone, now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function mailboxSentTodayCount(mailbox: Pick<BlastMailbox, 'sentToday' | 'dailyResetDate'>, todayDate: string): number {
  if (mailbox.dailyResetDate && mailbox.dailyResetDate !== todayDate) return 0;
  return Math.max(0, mailbox.sentToday || 0);
}

export interface Step3DomainLike {
  id: string;
  name?: string;
  registeredDomain?: string;
  dailyBudget?: number;
}

export function computeStep3Summary(
  mailboxes: (BlastMailbox & { health?: { status?: string } })[],
  recipientCount: number,
  todayDate = todayDateInTimeZone(),
  domains: Step3DomainLike[] = [],
) {
  const readyMailboxes = mailboxes.filter(
    (m) => m.status === 'active' && (!m.health || m.health.status === 'healthy'),
  );
  const mailboxCap = (m: BlastMailbox) =>
    Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, Math.max(1, m.dailyCap || 0));

  const rawMailboxCapacity = readyMailboxes.reduce((sum, m) => sum + mailboxCap(m), 0);
  const rawRemainingCapacity = readyMailboxes.reduce((sum, m) => {
    const cap = mailboxCap(m);
    const used = mailboxSentTodayCount(m, todayDate);
    return sum + Math.max(0, cap - used);
  }, 0);

  let totalDailyCapacity = rawMailboxCapacity;
  let remainingTodayCapacity = rawRemainingCapacity;
  let limitingFactor: 'mailbox_cap' | 'domain_budget' | 'none' = readyMailboxes.length ? 'mailbox_cap' : 'none';
  let limitingMessage = '';

  if (readyMailboxes.length > 0 && domains.length > 0) {
    const domainById = new Map(domains.map((d) => [d.id, d]));
    const domainGroupKey = (domainId: string) => {
      const dom = domainById.get(domainId);
      return dom?.registeredDomain || dom?.name || domainId;
    };

    const groups = new Map<string, typeof readyMailboxes>();
    for (const m of readyMailboxes) {
      const key = domainGroupKey(m.domainId);
      const list = groups.get(key) || [];
      list.push(m);
      groups.set(key, list);
    }

    let effectiveTotalCap = 0;
    let effectiveTotalRemaining = 0;
    let totalDomainBudget = 0;
    let hasDomainBudgets = false;
    const domainLimitedDetails: string[] = [];

    for (const [groupKey, groupMailboxes] of groups.entries()) {
      const groupMailboxCap = groupMailboxes.reduce((sum, m) => sum + mailboxCap(m), 0);
      const groupMailboxRemaining = groupMailboxes.reduce(
        (sum, m) => sum + Math.max(0, mailboxCap(m) - mailboxSentTodayCount(m, todayDate)),
        0,
      );

      const relatedDomains = domains.filter((d) => (d.registeredDomain || d.name || d.id) === groupKey);
      const budgets = relatedDomains
        .map((d) => d.dailyBudget)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);

      if (budgets.length > 0) {
        hasDomainBudgets = true;
        const domainBudgetLimit = Math.min(BLAST_CONFIG.DOMAIN_DAILY_BUDGET_MAX, ...budgets);
        const domainUsedToday = mailboxes
          .filter((m) => domainGroupKey(m.domainId) === groupKey)
          .reduce((sum, m) => sum + mailboxSentTodayCount(m, todayDate), 0);
        const domainRemaining = Math.max(0, domainBudgetLimit - domainUsedToday);

        totalDomainBudget += domainBudgetLimit;
        effectiveTotalCap += Math.min(groupMailboxCap, domainBudgetLimit);
        effectiveTotalRemaining += Math.min(groupMailboxRemaining, domainRemaining);

        if (domainBudgetLimit < groupMailboxCap || domainRemaining < groupMailboxRemaining) {
          domainLimitedDetails.push(`${groupKey}: domain budget ${domainBudgetLimit}/day vs ${groupMailboxCap}/day mailbox caps`);
        }
      } else {
        effectiveTotalCap += groupMailboxCap;
        effectiveTotalRemaining += groupMailboxRemaining;
      }
    }

    totalDailyCapacity = effectiveTotalCap;
    remainingTodayCapacity = effectiveTotalRemaining;

    if (domainLimitedDetails.length > 0) {
      limitingFactor = 'domain_budget';
      limitingMessage = `Limiting today: domain budget (${domainLimitedDetails.join('; ')}). Raise it on the Domains page if you want to send more.`;
    } else if (hasDomainBudgets) {
      limitingFactor = 'mailbox_cap';
      limitingMessage = `Limiting today: mailbox caps (${rawMailboxCapacity}/day across active mailboxes; domain budget allows up to ${totalDomainBudget}/day).`;
    } else {
      limitingMessage = `Limiting today: mailbox caps (${rawMailboxCapacity}/day).`;
    }
  } else if (readyMailboxes.length > 0) {
    limitingMessage = `Limiting today: mailbox caps (${rawMailboxCapacity}/day).`;
  }

  const estimatedDays =
    totalDailyCapacity > 0 && recipientCount > 0
      ? Math.ceil(recipientCount / totalDailyCapacity)
      : 0;

  return {
    readyMailboxes,
    readyCount: readyMailboxes.length,
    totalDailyCapacity,
    remainingTodayCapacity,
    estimatedDays,
    limitingFactor,
    limitingMessage,
  };
}
