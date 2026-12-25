import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmailImageMarkup,
  personalizeText,
  renderEmailContent,
  tokenizeEmailBody,
  wrapTextSelectionWithMarker,
} from '../lib/services/emailFormatting';
import { buildMimeMessage } from '../lib/services/gmailProvider';
import { sendTestEmails } from '../lib/server/testSend';
import { emptyWorkspace, type Workspace, type WorkspaceStore } from '../lib/server/model';
import type { SendEmailParams } from '../lib/types/blast';

process.env.BLAST_APP_SECRET = process.env.BLAST_APP_SECRET || 'test-only-secret-with-at-least-32-characters';

class MemoryStore implements WorkspaceStore {
  private data = new Map<string, Workspace>();
  async read(owner: string) {
    return structuredClone(this.data.get(owner) || emptyWorkspace(owner));
  }
  async transact<T>(owner: string, change: (ws: Workspace) => T) {
    const ws = await this.read(owner);
    const out = change(ws);
    ws.version++;
    this.data.set(owner, structuredClone(ws));
    return out;
  }
  async dueOwners() {
    return [];
  }
}

test('Part C: wrapTextSelectionWithMarker wraps, toggles off, preserves outer whitespace, and handles multiline/collapsed cursor', () => {
  assert.deepEqual(wrapTextSelectionWithMarker('Hello world', 6, 11, '**'), {
    nextText: 'Hello **world**',
    nextSelectionStart: 6,
    nextSelectionEnd: 15,
  });
  // Toggle off when wrapped selection is clicked again
  assert.deepEqual(wrapTextSelectionWithMarker('Hello **world**', 6, 15, '**'), {
    nextText: 'Hello world',
    nextSelectionStart: 6,
    nextSelectionEnd: 11,
  });
  // Italic and Underline
  assert.equal(wrapTextSelectionWithMarker('Hello world', 6, 11, '*').nextText, 'Hello *world*');
  assert.equal(wrapTextSelectionWithMarker('Hello world', 6, 11, '__').nextText, 'Hello __world__');
  // Combine bold + italic
  assert.equal(wrapTextSelectionWithMarker('Hello **world**', 6, 15, '*').nextText, 'Hello ***world***');
  // Outer spaces stay outside markers
  assert.equal(wrapTextSelectionWithMarker('Hello world ', 5, 12, '**').nextText, 'Hello **world** ');
  // Multiline wraps each non-empty line
  assert.equal(wrapTextSelectionWithMarker('Line 1\nLine 2', 0, 13, '**').nextText, '**Line 1**\n**Line 2**');
  // Collapsed cursor inserts empty marker pair with cursor inside
  assert.deepEqual(wrapTextSelectionWithMarker('Hello ', 6, 6, '__'), {
    nextText: 'Hello ____',
    nextSelectionStart: 8,
    nextSelectionEnd: 8,
  });
});

test('Part C: bold, italic, underline render to <strong>, <em>, <u> in HTML, plain words in text, and match live preview tokens', async () => {
  const rawBody = 'Hi **{{name}}**, this is *very* __important__ and ***urgent***!';
  const personalized = personalizeText(rawBody, 'Sarah');

  const previewSegments = tokenizeEmailBody(personalized);
  assert.deepEqual(previewSegments, [
    { type: 'text', text: 'Hi ' },
    { type: 'text', text: 'Sarah', bold: true },
    { type: 'text', text: ', this is ' },
    { type: 'text', text: 'very', italic: true },
    { type: 'text', text: ' ' },
    { type: 'text', text: 'important', underline: true },
    { type: 'text', text: ' and ' },
    { type: 'text', text: 'urgent', bold: true, italic: true },
    { type: 'text', text: '!' },
  ]);

  const rendered = await renderEmailContent({
    body: personalized,
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'Unsubscribe: [Unsubscribe]',
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=u1',
  });

  assert.ok(
    rendered.html.includes(
      'Hi <strong>Sarah</strong>, this is <em>very</em> <u>important</u> and <strong><em>urgent</em></strong>!',
    ),
  );
  assert.match(rendered.text, /^Hi Sarah, this is very important and urgent!\n\nSkillFlow\n12 MG Road\nUnsubscribe: https:\/\/app\.skillflowlearning\.in\/unsubscribe\?token=u1$/);
});

test('Part C: escapes raw HTML from user while preserving Add link, pasted URLs, images, click tracking, and unsubscribe headers', async () => {
  const logo = buildEmailImageMarkup({
    src: 'https://cdn.skillflowlearning.com/logo.png',
    alt: 'SkillFlow Logo',
    size: 'small',
    href: 'https://skillflowlearning.com',
  });
  const body =
    `${logo}\n` +
    `Hello **{{name}}** <script>alert(1)</script> & <b>raw</b>\n` +
    `Visit https://skillflowlearning.com/path_with_underscores?a=1__2\n` +
    `**https://skillflowlearning.com/bold-url**\n` +
    `**<a href="https://skillflowlearning.com/cta" target="_blank" rel="noopener noreferrer">Enroll now</a>**`;

  const trackedUrls: string[] = [];
  const rendered = await renderEmailContent({
    body: personalizeText(body, 'Asha'),
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'Stop emails: [Unsubscribe]',
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=u2',
    openTrackingPixelUrl: 'https://app.skillflowlearning.in/api/track/open?token=o2',
    rewriteHref: (url) => {
      trackedUrls.push(url);
      return `https://app.skillflowlearning.in/api/track/click?u=${encodeURIComponent(url)}`;
    },
  });

  // Raw HTML escaped, never executed or passed through
  assert.doesNotMatch(rendered.html, /<script>/i);
  assert.doesNotMatch(rendered.html, /<b>raw<\/b>/i);
  assert.ok(rendered.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;raw&lt;/b&gt;'));

  // Bold personalization + bold bare URL + bold Add link + image click tracking
  assert.ok(rendered.html.includes('<strong>Asha</strong>'));
  assert.ok(rendered.html.includes('<strong>https://skillflowlearning.com/bold-url</strong>'));
  assert.ok(rendered.html.includes('<strong>Enroll now</strong>'));
  assert.deepEqual(trackedUrls, [
    'https://skillflowlearning.com/',
    'https://skillflowlearning.com/path_with_underscores?a=1__2',
    'https://skillflowlearning.com/bold-url',
    'https://skillflowlearning.com/cta',
  ]);

  // Plain text has clean words and direct URLs without markdown markers or tracking redirects
  assert.ok(rendered.text.includes('Hello Asha <script>alert(1)</script> & <b>raw</b>'));
  assert.ok(rendered.text.includes('Enroll now (https://skillflowlearning.com/cta)'));
  assert.doesNotMatch(rendered.text, /\*\*Enroll now\*\*/);

  // Unsubscribe remains direct and List-Unsubscribe headers stay intact
  assert.ok(rendered.html.includes('href="https://app.skillflowlearning.in/unsubscribe?token=u2"'));
  const mime = buildMimeMessage({
    fromEmail: 'admin@skillflowlearning.in',
    fromName: 'SkillFlow',
    toEmail: 'test@example.com',
    subject: 'Test',
    body: rendered.text,
    html: rendered.html,
    unsubscribeUrl: 'https://app.skillflowlearning.in/api/unsubscribe?token=u2',
  });
  assert.match(mime, /List-Unsubscribe:/);
  assert.match(mime, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
});

test('Part C: single stray * or _ and plain saved bodies never break rendering', async () => {
  const strayBody =
    'Plain line with user_name_1 and _stray_underscore_ and a _ b.\n' +
    'Price: 2 * 3 * 4 and Offer* valid until Friday.\n' +
    '* Bullet one\n' +
    '* Bullet two\n' +
    'Unclosed **bold and __underline stay literal.';

  const rendered = await renderEmailContent({ body: strayBody });
  assert.doesNotMatch(rendered.html, /<(strong|em|u)>/);
  assert.equal(rendered.text, strayBody);

  // Plain body without any markers behaves identically to before
  const plain = await renderEmailContent({
    body: 'Hi {{name}},\n\nJust checking in.',
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'Reply STOP',
  });
  assert.doesNotMatch(plain.html, /<(strong|em|u)>/);
  assert.ok(plain.html.includes('Hi {{name}},<br /><br />Just checking in.'));
});

test('Part C: Send a test to my own emails renders formatted HTML, plain text, and List-Unsubscribe headers', async () => {
  const prevMode = process.env.BLAST_PROVIDER_MODE;
  const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  process.env.BLAST_PROVIDER_MODE = 'live';
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.skillflowlearning.in';

  try {
    const store = new MemoryStore();
    const now = Date.now();
    await store.transact('owner-test', (ws) => {
      ws.domains.push({
        id: 'skillflowlearning.in',
        name: 'skillflowlearning.in',
        registeredDomain: 'skillflowlearning.in',
        verificationToken: 'tok',
        verifiedAt: now,
        dns: { checkedAt: now, ownership: true, mx: true, spf: true, dkim: true, dmarc: true, issues: [] },
        dkimSelector: 'google',
        dailyBudget: 150,
        status: 'active',
        flaggedMailboxCount: 0,
      });
      ws.connections.push({
        id: 'sender:admin@skillflowlearning.in',
        email: 'admin@skillflowlearning.in',
        role: 'sender',
        refreshToken: 'enc',
        scopes: [],
        connectedAt: now,
      });
      ws.mailboxes.push({
        id: 'admin@skillflowlearning.in',
        email: 'admin@skillflowlearning.in',
        connectionId: 'sender:admin@skillflowlearning.in',
        displayName: 'Admin',
        domainId: 'skillflowlearning.in',
        dailyCap: 50,
        sentToday: 0,
        totalSent: 0,
        bouncesCount: 0,
        bounceRate: 0,
        recentSeedPlacements: [],
        assignedRecipientCount: 0,
        status: 'active',
        health: { status: 'healthy', checkedAt: now, placement: 'inbox' },
      });
    });

    const sent: SendEmailParams[] = [];
    const res = await sendTestEmails(
      'owner-test',
      {
        toEmails: 'kshitiz@skillflowlearning.in',
        subject: 'Formatting check for {{name}}',
        body: 'Hi **{{name}}**, please read *this* __carefully__.',
        senderName: 'SkillFlow',
        businessAddress: '12 MG Road',
        optOutLine: 'Unsubscribe: [Unsubscribe]',
      },
      {
        store,
        provider: {
          async sendEmail(params) {
            sent.push(params);
            return { success: true, messageId: 'test-msg-1' };
          },
        },
      },
    );

    assert.equal(res.success, true);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].html?.includes('Hi <strong>Kshitiz</strong>, please read <em>this</em> <u>carefully</u>.'));
    assert.ok(sent[0].body.includes('Hi Kshitiz, please read this carefully.'));
    assert.ok(sent[0].listUnsubscribeHeader?.includes('/api/unsubscribe?token='));
  } finally {
    if (prevMode === undefined) delete process.env.BLAST_PROVIDER_MODE;
    else process.env.BLAST_PROVIDER_MODE = prevMode;
    if (prevAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
  }
});
