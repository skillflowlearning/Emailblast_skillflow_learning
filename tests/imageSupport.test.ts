import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmailImageMarkup,
  IMAGE_SIZE_WIDTHS,
  normalizeHttpsImageUrl,
  renderEmailContent,
  tokenizeEmailBody,
} from '../lib/services/emailFormatting';
import { buildMimeMessage } from '../lib/services/gmailProvider';
import {
  MAX_EMAIL_IMAGE_BYTES,
  validateImageClientFile,
  validateImageUploadPayload,
} from '../lib/services/imageValidation';
import { uploadEmailImage } from '../lib/server/imageUpload';

const PNG_HEADER = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG_HEADER = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF_HEADER = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const WEBP_HEADER = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

test('Task 3: standalone image renders in HTML with width/responsive style and clean alt text in plain text', async () => {
  const logoUrl = 'https://firebasestorage.googleapis.com/v0/b/emailblast-sl.firebasestorage.app/o/logo.png?alt=media&token=abc';
  const escapedLogoUrl = logoUrl.replace(/&/g, '&amp;');
  const snippet = buildEmailImageMarkup({
    src: logoUrl,
    alt: 'SkillFlow Learning Logo',
    size: 'small',
  });
  assert.equal(
    snippet,
    `<img src="${escapedLogoUrl}" alt="SkillFlow Learning Logo" width="${IMAGE_SIZE_WIDTHS.small}" style="max-width:100%;height:auto;">`,
  );

  // Tokenizing the snippet unescapes the src URL cleanly for Live Preview
  const parsedSegments = tokenizeEmailBody(snippet);
  assert.deepEqual(parsedSegments, [
    { type: 'image', src: logoUrl, alt: 'SkillFlow Learning Logo', width: 120 },
  ]);

  const rendered = await renderEmailContent({
    body: `${snippet}\n\nHi {{name}}, welcome to SkillFlow!`,
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'To unsubscribe: [Unsubscribe]',
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=u1',
  });

  assert.ok(rendered.html.includes(`<img src="${escapedLogoUrl}" alt="SkillFlow Learning Logo" width="120" style="max-width:100%;height:auto;">`));
  assert.match(rendered.text, /^SkillFlow Learning Logo\n\nHi \{\{name\}\}, welcome to SkillFlow!/);
  assert.doesNotMatch(rendered.text, /<img/i);
  assert.doesNotMatch(rendered.text, /firebasestorage\.googleapis\.com/);
});

test('Task 3: linked logo image supports click tracking without breaking unsubscribe or List-Unsubscribe headers', async () => {
  const logoUrl = 'https://cdn.skillflowlearning.com/logo.webp';
  const targetUrl = 'https://skillflowlearning.com/courses';
  const snippet = buildEmailImageMarkup({
    src: logoUrl,
    alt: 'SkillFlow Academy',
    size: 'large',
    href: targetUrl,
  });

  const tracked: string[] = [];
  const rendered = await renderEmailContent({
    body: `${snippet}\n\nRead more at https://skillflowlearning.com/blog`,
    senderName: 'SkillFlow',
    businessAddress: '12 MG Road',
    optOutText: 'Unsubscribe anytime: [Unsubscribe]',
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=u2',
    openTrackingPixelUrl: 'https://app.skillflowlearning.in/api/track/open?token=o2',
    rewriteHref: (url) => {
      tracked.push(url);
      return `https://app.skillflowlearning.in/api/track/click?token=${encodeURIComponent(url)}`;
    },
  });

  assert.deepEqual(tracked, [targetUrl, 'https://skillflowlearning.com/blog']);
  assert.ok(
    rendered.html.includes(
      `<a href="https://app.skillflowlearning.in/api/track/click?token=${encodeURIComponent(targetUrl)}" target="_blank" rel="noopener noreferrer"><img src="${logoUrl}" alt="SkillFlow Academy" width="480" style="max-width:100%;height:auto;"></a>`,
    ),
  );
  // Unsubscribe remains direct (not click-tracked)
  assert.ok(
    rendered.html.includes(
      'href="https://app.skillflowlearning.in/unsubscribe?token=u2" target="_blank" rel="noopener noreferrer"',
    ),
  );
  // Plain text uses alt text + destination URL cleanly
  assert.ok(rendered.text.includes(`SkillFlow Academy (${targetUrl})`));
  assert.doesNotMatch(rendered.text, /api\/track\/click/);

  const mime = buildMimeMessage({
    fromEmail: 'admin@skillflowlearning.in',
    fromName: 'SkillFlow',
    toEmail: 'student@example.com',
    subject: 'Welcome',
    body: rendered.text,
    html: rendered.html,
    unsubscribeUrl: 'https://app.skillflowlearning.in/unsubscribe?token=u2',
  });
  assert.match(mime, /List-Unsubscribe:/);
  assert.match(mime, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.ok(mime.includes('<img src="https://cdn.skillflowlearning.com/logo.webp"'));
});

test('Task 3: rejects non-https and base64 data images', async () => {
  assert.equal(normalizeHttpsImageUrl('http://example.com/logo.png'), null);
  assert.equal(normalizeHttpsImageUrl('data:image/png;base64,iVBORw0KGgo='), null);
  assert.equal(normalizeHttpsImageUrl('javascript:alert(1)'), null);
  assert.throws(() => buildEmailImageMarkup({ src: 'data:image/png;base64,abc', alt: 'bad' }));

  // If a user manually pastes a base64 <img> tag into the body, it must not be embedded
  const segments = tokenizeEmailBody('Hello <img src="data:image/png;base64,AAAA" alt="huge"> world');
  assert.equal(segments.some((s) => s.type === 'image'), false);
  const rendered = await renderEmailContent({ body: 'Hello <img src="data:image/png;base64,AAAA" alt="huge"> world' });
  assert.doesNotMatch(rendered.html, /data:image/);
});

test('Task 3: upload validation enforces file types (png, jpg, gif, webp), magic bytes, and 1 MB size limit', async () => {
  assert.equal(validateImageClientFile({ name: 'logo.png', type: 'image/png', size: 1024 }).ok, true);
  assert.equal(validateImageClientFile({ name: 'photo.jpg', type: 'image/jpeg', size: 1024 }).ok, true);
  assert.equal(validateImageClientFile({ name: 'anim.gif', type: 'image/gif', size: 1024 }).ok, true);
  assert.equal(validateImageClientFile({ name: 'hero.webp', type: 'image/webp', size: 1024 }).ok, true);

  // Too large (> 1 MB)
  const tooBig = validateImageClientFile({ name: 'huge.png', type: 'image/png', size: MAX_EMAIL_IMAGE_BYTES + 1 });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.match(tooBig.error, /1 MB/);

  // Unsupported type
  const svg = validateImageClientFile({ name: 'vector.svg', type: 'image/svg+xml', size: 512 });
  assert.equal(svg.ok, false);

  // Magic byte spoofing check
  const fakePng = validateImageUploadPayload({
    name: 'fake.png',
    type: 'image/png',
    size: 12,
    bytes: new TextEncoder().encode('not-a-png-at'),
  });
  assert.equal(fakePng.ok, false);

  // Valid magic bytes for all 4 supported formats
  assert.equal(validateImageUploadPayload({ name: 'a.png', type: 'image/png', size: PNG_HEADER.length, bytes: PNG_HEADER }).ok, true);
  assert.equal(validateImageUploadPayload({ name: 'a.jpg', type: 'image/jpeg', size: JPG_HEADER.length, bytes: JPG_HEADER }).ok, true);
  assert.equal(validateImageUploadPayload({ name: 'a.gif', type: 'image/gif', size: GIF_HEADER.length, bytes: GIF_HEADER }).ok, true);
  assert.equal(validateImageUploadPayload({ name: 'a.webp', type: 'image/webp', size: WEBP_HEADER.length, bytes: WEBP_HEADER }).ok, true);

  // Mocked Firebase Storage upload produces public https URL
  let savedObjectPath = '';
  const uploaded = await uploadEmailImage(
    'owner-1',
    { name: 'brand-logo.png', type: 'image/png', size: PNG_HEADER.length, bytes: PNG_HEADER },
    {
      bucketName: 'emailblast-sl.firebasestorage.app',
      saveObject: async ({ objectPath }) => {
        savedObjectPath = objectPath;
      },
    },
  );
  assert.ok(savedObjectPath.startsWith('email-assets/'));
  assert.ok(uploaded.url.startsWith('https://firebasestorage.googleapis.com/v0/b/emailblast-sl.firebasestorage.app/o/'));
  assert.ok(uploaded.url.includes('alt=media&token='));

  // Exceeding 1 MB fails uploadEmailImage before touching storage
  const oversizedBytes = new Uint8Array(MAX_EMAIL_IMAGE_BYTES + 1);
  oversizedBytes.set(PNG_HEADER, 0);
  await assert.rejects(
    uploadEmailImage('owner-1', {
      name: 'too-big.png',
      type: 'image/png',
      size: oversizedBytes.byteLength,
      bytes: oversizedBytes,
    }, { bucketName: 'emailblast-sl.firebasestorage.app', saveObject: async () => {} }),
    /1 MB/,
  );
});
