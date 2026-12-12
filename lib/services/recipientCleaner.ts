/**
 * Recipient list parsing, validation, and in-place cleaning helpers.
 * Pure TypeScript so it runs identically in the browser and in unit tests.
 */

export const EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

const OBVIOUS_BAD_VALUES = new Set([
  'na',
  'n/a',
  'ei',
  'none',
  'null',
  'undefined',
  'nil',
  'nan',
  'tbd',
  'empty',
  'unknown',
  '-',
  '--',
]);

const ROLE_ONLY_WORDS = new Set([
  'admin',
  'administrator',
  'support',
  'info',
  'sales',
  'contact',
  'billing',
  'help',
  'team',
  'office',
  'marketing',
  'hr',
  'ceo',
  'founder',
  'cofounder',
  'co-founder',
  'manager',
  'director',
  'owner',
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
]);

const UNSENDABLE_LOCAL_PARTS = new Set([
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'postmaster',
  'bounce',
  'bounces',
  'na',
  'n/a',
  'ei',
  'null',
  'none',
  'undefined',
]);

const PLACEHOLDER_DOMAINS = new Set(['na.com', 'na.na', 'none.com', 'null.com']);

export interface InvalidRecipientEntry {
  raw: string;
  reason: string;
}

export interface ValidRecipientEntry {
  email: string;
  name?: string;
}

export interface ValidateEmailOptions {
  allowUnsendableLocalParts?: boolean;
}

export function validateEmailToken(
  raw: string,
  options?: ValidateEmailOptions,
): { valid: true; email: string } | { valid: false; raw: string; reason: string } {
  const trimmed = raw.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  if (!trimmed) {
    return { valid: false, raw, reason: 'Empty entry' };
  }

  const lower = trimmed.toLowerCase();

  if (OBVIOUS_BAD_VALUES.has(lower)) {
    return { valid: false, raw: trimmed, reason: 'Placeholder text (not an email)' };
  }

  if (ROLE_ONLY_WORDS.has(lower)) {
    return { valid: false, raw: trimmed, reason: 'Role word without an email address' };
  }

  if (!trimmed.includes('@')) {
    return { valid: false, raw: trimmed, reason: 'Missing @ (not an email address)' };
  }

  if (/[\s\u0000-\u001F\u007F]/.test(lower)) {
    return { valid: false, raw: trimmed, reason: 'Contains whitespace or control characters' };
  }

  if (lower.length > 254) {
    return { valid: false, raw: trimmed, reason: 'Address exceeds 254 characters' };
  }

  if (lower.includes('..') || !EMAIL_REGEX.test(lower)) {
    return { valid: false, raw: trimmed, reason: 'Invalid email format' };
  }

  const atParts = lower.split('@');
  if (atParts.length !== 2) {
    return { valid: false, raw: trimmed, reason: 'Invalid email format' };
  }
  const [local, domain] = atParts;
  if (!local || !domain || local.startsWith('.') || local.endsWith('.')) {
    return { valid: false, raw: trimmed, reason: 'Invalid email format' };
  }

  if (local.length > 64) {
    return { valid: false, raw: trimmed, reason: 'Local part exceeds 64 characters' };
  }

  const domainParts = domain.split('.');
  const tld = domainParts[domainParts.length - 1] || '';
  if (domainParts.length < 2 || tld.length < 2 || /^\d+$/.test(tld)) {
    return { valid: false, raw: trimmed, reason: 'Invalid email domain' };
  }

  if (!options?.allowUnsendableLocalParts && UNSENDABLE_LOCAL_PARTS.has(local)) {
    return { valid: false, raw: trimmed, reason: `Unsendable address (${local}@)` };
  }

  if (PLACEHOLDER_DOMAINS.has(domain)) {
    return { valid: false, raw: trimmed, reason: 'Placeholder email domain' };
  }

  return { valid: true, email: lower };
}

export function formatInvalidRecipientsError(
  invalidEntries: InvalidRecipientEntry[],
  maxShown = 5,
): string {
  const shown = invalidEntries
    .slice(0, maxShown)
    .map((entry) => `${entry.raw || '(empty)'} (${entry.reason})`)
    .join('; ');
  const extra =
    invalidEntries.length > maxShown ? ` (+${invalidEntries.length - maxShown} more)` : '';
  return `Invalid address: ${shown}${extra}`;
}

export function validateCampaignRecipients(
  inputs: unknown[],
): { valid: ValidRecipientEntry[]; invalidEntries: InvalidRecipientEntry[] } {
  const seen = new Set<string>();
  const valid: ValidRecipientEntry[] = [];
  const invalidEntries: InvalidRecipientEntry[] = [];

  for (const value of inputs) {
    const rawEmail =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object' && typeof (value as { email?: unknown }).email === 'string'
          ? (value as { email: string }).email
          : '';
    const check = validateEmailToken(rawEmail);
    if (!check.valid) {
      invalidEntries.push({ raw: check.raw.trim() || '(empty)', reason: check.reason });
      continue;
    }
    if (seen.has(check.email)) continue;
    seen.add(check.email);
    const rawName =
      value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string'
        ? (value as { name: string }).name.slice(0, 100).replace(/[\r\n]/g, '')
        : undefined;
    valid.push({ email: check.email, name: rawName || undefined });
  }

  return { valid, invalidEntries };
}

/**
 * Splits pasted text into individual candidate entries.
 * Preserves multi-word non-email lines (like "John Doe" or "Sales Manager") as a single
 * invalid entry instead of splitting them into separate words, while still splitting
 * space-separated emails on the same line (like "a@b.com c@d.com").
 */
export function tokenizeRecipientInput(text: string): string[] {
  const tokens: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    for (const part of line.split(/[,;]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      if (trimmed.includes('@')) {
        // Extract single "Name <email@domain>" format if present as one item
        const bracketOnly = trimmed.match(/^[^<]*<([^<>\s]+@[^<>\s]+)>$/);
        if (bracketOnly) {
          tokens.push(bracketOnly[1].trim());
          continue;
        }
        const words = trimmed.split(/\s+/).filter(Boolean);
        if (words.length > 1 && words.filter((w) => w.includes('@')).length >= 1) {
          // If line has space-separated emails (or email + stray tokens), check each word
          // unless it's clearly a single invalid string with spaces around something
          for (const w of words) {
            const stripped = w.replace(/^<|>$/g, '').trim();
            if (stripped) tokens.push(stripped);
          }
          continue;
        }
      }

      tokens.push(trimmed);
    }
  }
  return tokens;
}

export function analyzeRecipients(
  fileRawRows: string[],
  rawEmailsText: string,
  csvParsedRows: Record<string, string>[] = [],
  selectedColumn: string | null = null,
) {
  const textareaTokens = tokenizeRecipientInput(rawEmailsText);
  const combinedRaw = [...fileRawRows.map((r) => r.trim()).filter(Boolean), ...textareaTokens];

  const seen = new Set<string>();
  const validRecipients: ValidRecipientEntry[] = [];
  const invalidEntries: InvalidRecipientEntry[] = [];
  const duplicateEmails: string[] = [];
  let duplicateCount = 0;

  for (const raw of combinedRaw) {
    const check = validateEmailToken(raw);
    if (!check.valid) {
      invalidEntries.push({ raw: check.raw, reason: check.reason });
      continue;
    }

    if (seen.has(check.email)) {
      duplicateCount++;
      duplicateEmails.push(check.email);
    } else {
      seen.add(check.email);
      let recipientName = '';
      if (csvParsedRows.length > 0 && selectedColumn) {
        const matchRow = csvParsedRows.find(
          (r) => r[selectedColumn]?.toLowerCase().trim() === check.email,
        );
        if (matchRow) {
          const nameField = Object.keys(matchRow).find((k) =>
            /^(name|first_name|firstname|full_name|fullname|contact)$/i.test(k),
          );
          if (nameField && matchRow[nameField]) {
            recipientName = matchRow[nameField].trim();
          }
        }
      }

      validRecipients.push({
        email: check.email,
        name: recipientName || undefined,
      });
    }
  }

  return {
    totalRawRows: combinedRaw.length,
    validRecipients,
    duplicateCount,
    duplicateEmails,
    invalidEntries,
    invalidRecipients: invalidEntries.map((entry) => entry.raw),
  };
}

export function cleanRecipientTokens(
  tokens: string[],
  mode: 'duplicates' | 'invalid' | 'both',
  seenExternal?: Set<string>,
): { cleaned: string[]; removedDuplicates: number; removedInvalid: number } {
  const seen = seenExternal ? new Set(seenExternal) : new Set<string>();
  const cleaned: string[] = [];
  let removedDuplicates = 0;
  let removedInvalid = 0;

  for (const raw of tokens) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const check = validateEmailToken(trimmed);
    if (!check.valid) {
      if (mode === 'invalid' || mode === 'both') {
        removedInvalid++;
        continue;
      }
      // In 'duplicates' mode, leave invalid entries untouched so removed count matches Duplicates metric
      cleaned.push(trimmed);
      continue;
    }

    if ((mode === 'duplicates' || mode === 'both') && seen.has(check.email)) {
      removedDuplicates++;
      continue;
    }

    seen.add(check.email);
    cleaned.push(check.email);
  }

  return { cleaned, removedDuplicates, removedInvalid };
}
