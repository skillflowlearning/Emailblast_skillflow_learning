/**
 * Blast Auto-Rules & Operational Constants
 * Centralized configuration file for all email blast sending limits and safety rules.
 * Real sending is powered exclusively by Google Workspace mailboxes (Gmail API / SMTP fallback).
 */

export const BLAST_CONFIG = {
  // Provider Mode: 'simulation' (default) or 'live'
  PROVIDER_MODE: (process.env.NEXT_PUBLIC_BLAST_PROVIDER_MODE ||
    process.env.BLAST_PROVIDER_MODE ||
    'simulation') as 'simulation' | 'live',

  // Google Workspace API Scopes (Domain-Wide Delegation)
  GMAIL_SCOPES: [
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
  ],

  // Server Worker & Idempotency Leases
  LEASE_TIMEOUT_MS: 60 * 1000, // 60-second lease to prevent double sends
  STALE_HEALTH_PROBE_MS: 10 * 60 * 1000, // 10 minutes without result -> treat health probe as stale
  MAX_SOFT_BOUNCE_RETRIES: 2, // Retry 4.x.x soft bounces at most twice
  MAX_TRANSIENT_SEND_RETRIES: 3, // Retries for transient 5xx/network send errors (never after ambiguous dispatch)
  RETRY_BACKOFF_BASE_MS: 2000, // Exponential backoff base (2s, 4s, 8s...)

  // Recipient Constraints
  MAX_RECIPIENTS: 10000,
  MAX_FILE_SIZE_BYTES: 5 * 1024 * 1024, // 5 MB

  // Mailbox Warm-Up & Capacity Rules
  INITIAL_WARMUP_DAILY_CAP: 20, // New sender mailboxes start at 20 emails/day
  DEFAULT_MAILBOX_DAILY_CAP: 20, // Default cap when provisioning/connecting a new mailbox
  HARD_MAX_MAILBOX_DAILY_CAP: 50, // Hard ceiling: UI and engine can NEVER exceed this per mailbox
  DEFAULT_RAMP_PERCENT: 25, // Gradual warm-up increase (+25% per healthy day)
  MIN_RAMP_PERCENT: 10, // Minimum configurable daily ramp percentage
  MAX_RAMP_PERCENT: 35, // Maximum configurable daily ramp percentage
  WARMUP_MIN_HEALTHY_PLACEMENT_RATIO: 0.75, // At least 75% of recent seed checks must land in Inbox or Promotions
  MAX_DAILY_COMPLAINTS: 0, // Any complaint / spam-opt-out blocks warm-up increase for that day

  // Domain Daily Budget Auto-Adjustment Rules
  DOMAIN_DAILY_BUDGET_DEFAULT: 90, // Initial domain daily budget
  DOMAIN_DAILY_BUDGET_MIN: 20, // Floor for automatic downward budget adjustment
  DOMAIN_DAILY_BUDGET_MAX: 150, // Ceiling for domain daily budget (auto & manual)
  DOMAIN_BUDGET_RAMP_PERCENT: 25, // Auto-increase domain budget by 25% after healthy days
  DOMAIN_BUDGET_REDUCE_PERCENT: 25, // Auto-reduce domain budget by 25% when a mailbox is flagged

  // Sending Window
  DEFAULT_SENDING_WINDOW: {
    start: '10:00',
    end: '18:00',
    timeZone: 'Asia/Kolkata',
  },

  // Batch Sending Engine
  BATCH_SIZE_MIN: 10,
  BATCH_SIZE_MAX: 15,
  SEND_GAP_SECONDS_MIN: 30, // 30-120 second gaps between emails in a batch
  SEND_GAP_SECONDS_MAX: 120,
  SIGNAL_EVALUATION_WAIT_SECONDS: 120, // ~2 minutes wait after batch before evaluating signals

  // Signal Delay & Backoff Safeguards
  SIGNAL_DELAY_THRESHOLD_SECONDS: 240, // Beyond this, signal is considered delayed
  BACKOFF_BATCH_SIZE: 5, // Reduced batch size during signal delay
  BACKOFF_GAP_MULTIPLIER: 2.0, // Increase gap between sends during backoff
  STALE_SIGNAL_RATIO_ALERT_THRESHOLD: 0.5, // If >50% mailboxes have delayed signal, pause campaign

  // Seed List Monitoring
  SEED_INTERVAL: 11, // Send a periodic seed probe every ~11th email / between batches
  LIVE_SEEDS: (process.env.BLAST_SEED_EMAILS || '').split(',').map((email) => email.trim()).filter(Boolean),
  DEFAULT_SEEDS: [
    'seed.inbox1@inboxprobe.org',
    'seed.inbox2@deliverability-test.io',
    'seed.inbox3@seedchecker.dev',
    'seed.inbox4@mailpulse-seeds.com',
    'seed.inbox5@inboxmonitor.net',
    'seed.inbox6@spamwatch-node.co',
    'seed.inbox7@seedlab-audit.org',
  ],

  // Auto Safety Rules Thresholds (Phase 3)
  // 1. Seed spam placement: 2 of last 3 in spam -> pause mailbox (never the whole account), domain 'watch'
  SEED_SPAM_CHECK_WINDOW: 3,
  SEED_SPAM_FAIL_COUNT: 2,

  // 2. Domain-level degradation: 2 or more mailboxes flagged -> pause whole domain
  DOMAIN_FLAGGED_MAILBOXES_LIMIT: 2,

  // 3. Bounce & complaint thresholds: > 3% once at least 50 emails sent from that mailbox; >= 2 complaints
  BOUNCE_RATE_THRESHOLD_PERCENT: 3.0,
  BOUNCE_RATE_MIN_SENT_EMAILS: 50,
  COMPLAINT_COUNT_PAUSE_THRESHOLD: 2,

  // 4. Rate-limit, auth, and repeated sending error auto-pause
  PAUSE_ON_RATE_LIMIT_OR_AUTH_ERROR: true, // Immediate mailbox pause on Gmail 401/403/429/invalid_grant
  REPEATED_SEND_ERRORS_THRESHOLD: 3, // Auto-pause mailbox after 3 consecutive sending errors

  // 5. Cooldown and gradual recovery (Phase 5)
  COOLDOWN_HOURS_DEFAULT: 24, // Default 24h cooldown for a paused mailbox
  COOLDOWN_EXTEND_HOURS: 24, // Extend cooldown by 24h if automatic recovery probe fails
  DOMAIN_COOLDOWN_HOURS: 72, // Cooldown when an entire domain is paused
  RESUME_DAILY_CAP_INITIAL: 8, // Resume at reduced cap (8/day) after cooldown + passing recovery probe, then ramp up again

  // Default Demo Mailbox Fleet (3 domains x 3 mailboxes + 1 spare mailbox)
  DEFAULT_DOMAINS: [
    {
      id: 'dom-1',
      name: 'mail.acme-sales.com',
      status: 'active' as const,
    },
    {
      id: 'dom-2',
      name: 'outreach.acme-connect.net',
      status: 'active' as const,
    },
    {
      id: 'dom-3',
      name: 'dispatch.acme-growth.io',
      status: 'active' as const,
    },
  ],

  DEFAULT_MAILBOXES: [
    // Domain 1: 3 mailboxes
    {
      id: 'mbx-1',
      email: 'alex@mail.acme-sales.com',
      displayName: 'Alex (Sales 1)',
      domainId: 'dom-1',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-2',
      email: 'jordan@mail.acme-sales.com',
      displayName: 'Jordan (Sales 2)',
      domainId: 'dom-1',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-3',
      email: 'taylor@mail.acme-sales.com',
      displayName: 'Taylor (Sales 3)',
      domainId: 'dom-1',
      dailyCap: 30,
      status: 'active' as const,
    },

    // Domain 2: 3 mailboxes
    {
      id: 'mbx-4',
      email: 'chris@outreach.acme-connect.net',
      displayName: 'Chris (Outreach 1)',
      domainId: 'dom-2',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-5',
      email: 'sam@outreach.acme-connect.net',
      displayName: 'Sam (Outreach 2)',
      domainId: 'dom-2',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-6',
      email: 'morgan@outreach.acme-connect.net',
      displayName: 'Morgan (Outreach 3)',
      domainId: 'dom-2',
      dailyCap: 30,
      status: 'active' as const,
    },

    // Domain 3: 3 mailboxes
    {
      id: 'mbx-7',
      email: 'pat@dispatch.acme-growth.io',
      displayName: 'Pat (Growth 1)',
      domainId: 'dom-3',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-8',
      email: 'riley@dispatch.acme-growth.io',
      displayName: 'Riley (Growth 2)',
      domainId: 'dom-3',
      dailyCap: 30,
      status: 'active' as const,
    },
    {
      id: 'mbx-9',
      email: 'avery@dispatch.acme-growth.io',
      displayName: 'Avery (Growth 3)',
      domainId: 'dom-3',
      dailyCap: 30,
      status: 'active' as const,
    },

    // 1 Spare Mailbox for fallback
    {
      id: 'mbx-spare',
      email: 'backup@dispatch.acme-growth.io',
      displayName: 'Spare Mailbox (Backup)',
      domainId: 'dom-3',
      dailyCap: 30,
      status: 'spare' as const,
    },
  ],
};

/**
 * Checks if live credentials exist on the server
 */
export function hasLiveGoogleCredentials(): boolean {
  const saEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const saKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
  return Boolean(saEmail && saKey && saEmail.includes('@') && saKey.includes('PRIVATE KEY'));
}

export function hasLiveSmtpCredentials(): boolean {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  return Boolean(host && user && pass);
}

export function canRunLiveSending(): boolean {
  return hasLiveGoogleCredentials() || hasLiveSmtpCredentials();
}
