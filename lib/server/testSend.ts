import type { MailProvider } from '@/lib/types/blast';
import type { WorkspaceStore } from './model';
import { connectedTokenResolver, configuredAppUrl } from './google';
import { seal } from './secrets';
import { GmailMailProvider } from '../services/gmailProvider';
import { personalizeText, renderEmailContent } from '../services/emailFormatting';
import { tokenizeRecipientInput, validateEmailToken } from '../services/recipientCleaner';

export interface TestSendAddressResult {
  email: string;
  status: 'sent' | 'failed';
  messageId?: string;
  error?: string;
}

export interface TestSendResponse {
  success: boolean;
  mode: 'live';
  fromEmail: string;
  results: TestSendAddressResult[];
}

export function parseTestAddresses(input: unknown): string[] {
  const rawTokens: string[] = Array.isArray(input)
    ? input.flatMap((item) => (typeof item === 'string' ? tokenizeRecipientInput(item) : []))
    : typeof input === 'string'
      ? tokenizeRecipientInput(input)
      : [];

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of rawTokens) {
    const check = validateEmailToken(token, { allowUnsendableLocalParts: true });
    if (!check.valid) {
      throw new Error(`Invalid test email "${token}": ${check.reason}.`);
    }
    if (!seen.has(check.email)) {
      seen.add(check.email);
      unique.push(check.email);
    }
  }

  if (unique.length === 0) {
    throw new Error('Enter at least 1 valid email address for the test.');
  }
  if (unique.length > 4) {
    throw new Error('You can send a test to at most 4 email addresses at once.');
  }
  return unique;
}

export async function sendTestEmails(
  owner: string,
  body: Record<string, unknown>,
  deps?: { store?: WorkspaceStore; provider?: MailProvider },
): Promise<TestSendResponse> {
  if (process.env.BLAST_PROVIDER_MODE !== 'live') {
    throw new Error('Live sending is not enabled on the server. Set BLAST_PROVIDER_MODE=live.');
  }

  const store = deps?.store;
  if (!store) throw new Error('Workspace store is required.');

  const recipients = parseTestAddresses(body.toEmails ?? body.toEmail);
  const rawSubject = typeof body.subject === 'string' ? body.subject.trim() : '';
  const rawContent = typeof (body.content ?? body.body) === 'string' ? String(body.content ?? body.body).trim() : '';
  if (!rawSubject) throw new Error('Enter a subject line before sending a test.');
  if (!rawContent) throw new Error('Enter an email message before sending a test.');

  const workspace = await store.read(owner);
  const activeMailboxes = workspace.mailboxes.filter((m) => {
    const domain = workspace.domains.find((d) => d.id === m.domainId);
    const hasConnection = workspace.connections.some((c) => c.id === m.connectionId && !c.revoked);
    return m.status === 'active' && m.health?.status === 'healthy' && domain?.status !== 'paused' && hasConnection;
  });

  if (activeMailboxes.length === 0) {
    throw new Error('No active mailbox is ready yet. Connect and activate a mailbox on the Domains page first.');
  }

  const requestedFrom = typeof body.fromEmail === 'string' ? body.fromEmail.trim().toLowerCase() : '';
  const mailbox = (requestedFrom
    ? activeMailboxes.find((m) => m.email.toLowerCase() === requestedFrom)
    : activeMailboxes[0]) || activeMailboxes[0];

  const senderName = (typeof body.senderName === 'string' && body.senderName.trim()) || mailbox.displayName;
  const businessAddress = typeof body.businessAddress === 'string' ? body.businessAddress.trim() : '';
  const optOutLine = (typeof body.optOutLine === 'string' && body.optOutLine.trim()) || "To unsubscribe, reply 'STOP' or click here: [Unsubscribe]";

  const subjectWithTag = /^\[TEST\]/i.test(rawSubject) ? rawSubject : `[TEST] ${rawSubject}`;
  const provider = deps?.provider || new GmailMailProvider(connectedTokenResolver(owner, store));
  const appUrl = configuredAppUrl();
  const domain = mailbox.email.split('@')[1] || 'domain.com';

  const results: TestSendAddressResult[] = [];
  for (const toEmail of recipients) {
    const fallbackName = toEmail.split('@')[0].split(/[._+-]/)[0] || 'there';
    const displayRecipientName = fallbackName.charAt(0).toUpperCase() + fallbackName.slice(1);

    const personalizedSubject = personalizeText(subjectWithTag, displayRecipientName);
    const personalizedBody = personalizeText(rawContent, displayRecipientName);

    let landingHref: string | undefined;
    let endpointHref: string | undefined;
    if (appUrl) {
      const token = await seal({ owner, email: toEmail, expires: Date.now() + 30 * 86400000 });
      const landing = new URL('/unsubscribe', appUrl);
      landing.searchParams.set('token', token);
      const endpoint = new URL('/api/unsubscribe', appUrl);
      endpoint.searchParams.set('token', token);
      landingHref = landing.href;
      endpointHref = endpoint.href;
    }

    const rendered = await renderEmailContent({
      body: personalizedBody,
      senderName,
      businessAddress,
      optOutText: optOutLine,
      unsubscribeUrl: landingHref,
    });

    try {
      const sent = await provider.sendEmail({
        fromEmail: mailbox.email,
        fromName: senderName,
        replyTo: mailbox.email,
        toEmail,
        subject: personalizedSubject,
        body: rendered.text,
        html: rendered.html,
        campaignId: 'test-send',
        recipientId: `test-${toEmail}`,
        ...(endpointHref
          ? {
              unsubscribeUrl: endpointHref,
              listUnsubscribeHeader: `<mailto:unsubscribe@${domain}?subject=unsubscribe>, <${endpointHref}>`,
              listUnsubscribePostHeader: 'List-Unsubscribe=One-Click',
            }
          : {}),
      });
      if (!sent.success) {
        results.push({ email: toEmail, status: 'failed', error: 'Delivery was not confirmed by Gmail.' });
      } else {
        results.push({ email: toEmail, status: 'sent', messageId: sent.messageId });
      }
    } catch (err) {
      results.push({
        email: toEmail,
        status: 'failed',
        error: err instanceof Error ? err.message : 'Failed to send test email.',
      });
    }
  }

  return {
    success: results.some((r) => r.status === 'sent'),
    mode: 'live',
    fromEmail: mailbox.email,
    results,
  };
}
