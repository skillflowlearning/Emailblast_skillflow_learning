/**
 * Email body link parsing, safe HTML + plain-text rendering, and Step 3 capacity summary helpers.
 * Pure TypeScript (safe for both browser preview and server MIME generation).
 */

import type { BlastMailbox } from '@/lib/types/blast';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';

export type BodySegment =
  | { type: 'text'; text: string }
  | { type: 'newline' }
  | { type: 'link'; href: string; label: string };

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

function pushPlainTextWithUrls(segments: BodySegment[], text: string) {
  if (!text) return;
  const lines = text.split(/\r?\n/);
  const urlRegex = /(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)/gi;

  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) segments.push({ type: 'newline' });
    if (!line) return;

    let lastIndex = 0;
    urlRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = urlRegex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        segments.push({ type: 'text', text: line.slice(lastIndex, match.index) });
      }
      const { url: rawUrl, trailing } = splitTrailingUrlPunctuation(match[0]);
      const normalized = normalizeUrl(rawUrl);
      if (normalized) {
        segments.push({ type: 'link', href: normalized, label: rawUrl });
      } else {
        segments.push({ type: 'text', text: match[0] });
      }
      if (trailing) {
        segments.push({ type: 'text', text: trailing });
      }
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < line.length) {
      segments.push({ type: 'text', text: line.slice(lastIndex) });
    }
  });
}

function stripTags(input: string): string {
  return input.replace(/<[^>]*>/g, '').trim();
}

/**
 * Parses a message body containing plain text, bare URLs (http://, https://, www.),
 * and/or <a href="...">label</a> tags into structured segments.
 */
export function tokenizeEmailBody(rawBody: string): BodySegment[] {
  const segments: BodySegment[] = [];
  const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = anchorRegex.exec(rawBody)) !== null) {
    if (match.index > lastIndex) {
      pushPlainTextWithUrls(segments, rawBody.slice(lastIndex, match.index));
    }
    const rawHref = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    const labelText = stripTags(match[4] || '') || rawHref;
    const normalized = normalizeUrl(rawHref);
    if (normalized) {
      segments.push({ type: 'link', href: normalized, label: labelText });
    } else if (labelText) {
      pushPlainTextWithUrls(segments, labelText);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < rawBody.length) {
    pushPlainTextWithUrls(segments, rawBody.slice(lastIndex));
  }

  return segments;
}

export function segmentsToPlainText(segments: BodySegment[]): string {
  return segments
    .map((seg) => {
      if (seg.type === 'newline') return '\n';
      if (seg.type === 'text') return seg.text;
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

export async function segmentsToHtmlFragment(
  segments: BodySegment[],
  rewriteHref?: (url: string) => Promise<string> | string,
): Promise<string> {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.type === 'newline') {
      parts.push('<br />');
    } else if (seg.type === 'text') {
      parts.push(escapeHtml(seg.text));
    } else {
      const targetHref = rewriteHref ? await rewriteHref(seg.href) : seg.href;
      parts.push(
        `<a href="${escapeHtml(targetHref)}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;text-decoration:underline;">${escapeHtml(seg.label)}</a>`,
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

export function computeStep3Summary(
  mailboxes: (BlastMailbox & { health?: { status?: string } })[],
  recipientCount: number,
  todayDate = todayDateInTimeZone(),
) {
  const readyMailboxes = mailboxes.filter(
    (m) => m.status === 'active' && (!m.health || m.health.status === 'healthy'),
  );
  const totalDailyCapacity = readyMailboxes.reduce(
    (sum, m) => sum + Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, Math.max(1, m.dailyCap || 0)),
    0,
  );
  const remainingTodayCapacity = readyMailboxes.reduce((sum, m) => {
    const cap = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, Math.max(1, m.dailyCap || 0));
    const used = mailboxSentTodayCount(m, todayDate);
    return sum + Math.max(0, cap - used);
  }, 0);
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
  };
}
