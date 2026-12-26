'use client';
import { useState, useRef, useMemo, useEffect } from 'react';
import Link from 'next/link';
import Papa from 'papaparse';
import {
  Send,
  ChevronRight,
  ChevronLeft,
  ListFilter,
  FileText,
  Clock,
  ShieldCheck,
  Upload,
  X,
  Download,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  AlertCircle,
  Mail,
  CheckCircle2,
  Link2,
  Image as ImageIcon,
  Bold,
  Italic,
  Underline,
  RefreshCw,
  Trash2,
  Calendar,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import Stepper from '@/components/layout/Stepper';
import { BLAST_CONFIG } from '@/lib/config/blastConfig';
import {
  Campaign,
  Recipient,
  BlastDomain,
  BlastMailbox,
} from '@/lib/types/blast';
import type { MailboxRecord, DomainRecord } from '@/lib/server/model';
import type { EngineState } from '@/lib/services/blastEngine';
import { api, uploadForm } from '@/lib/client/api';
import {
  analyzeRecipients,
  cleanRecipientTokens,
  tokenizeRecipientInput,
  EMAIL_REGEX,
} from '@/lib/services/recipientCleaner';
import {
  buildEmailImageMarkup,
  computeStep3Summary,
  IMAGE_SIZE_WIDTHS,
  mailboxSentTodayCount,
  normalizeHttpsImageUrl,
  normalizeUrl,
  personalizeText,
  todayDateInTimeZone,
  tokenizeEmailBody,
  wrapTextSelectionWithMarker,
  type EmailImageSize,
  type InlineMarker,
  type InlineTextStyle,
} from '@/lib/services/emailFormatting';
import { validateImageClientFile } from '@/lib/services/imageValidation';
import { getWorkspaceResumeSummary, type ResumeConnectionLike } from '@/lib/services/resumeStatus';
import LiveCampaignView from '@/components/blast/LiveCampaignView';

const steps = [
  { label: 'Recipients' },
  { label: 'Message' },
  { label: 'Mailboxes' },
  { label: 'Schedule' },
  { label: 'Confirm' },
];

type WorkspaceResponse = {
  domains: DomainRecord[];
  mailboxes: MailboxRecord[];
  connections: (ResumeConnectionLike & { revoked?: boolean })[];
  killSwitch?: boolean;
  setup: {
    storage: string;
    googleConfigured: boolean;
    liveEnabled: boolean;
    queueConfigured: boolean;
    localWorker: boolean;
  };
};

function getMailboxDisplayStatus(
  mailbox: MailboxRecord,
  domains: DomainRecord[],
): { label: 'Active' | 'Paused' | 'Spare' | 'Not activated'; variant: 'success' | 'destructive' | 'secondary' | 'outline'; reason?: string } {
  const domain = domains.find((d) => d.id === mailbox.domainId);
  if (domain?.status === 'paused') {
    return {
      label: 'Paused',
      variant: 'destructive',
      reason: 'Its domain is temporarily paused for safety.',
    };
  }
  if (mailbox.status === 'active' && (!mailbox.health || mailbox.health.status === 'healthy')) {
    return { label: 'Active', variant: 'success' };
  }
  if (mailbox.status === 'spare') {
    return {
      label: 'Spare',
      variant: 'secondary',
      reason: 'Backup mailbox — takes over automatically if another mailbox pauses.',
    };
  }
  if (mailbox.status === 'cooldown' || (mailbox.status === 'paused' && mailbox.pauseReason)) {
    return {
      label: 'Paused',
      variant: 'destructive',
      reason: mailbox.pauseReason || 'Temporarily resting after a health check issue.',
    };
  }
  if (mailbox.health?.status !== 'healthy') {
    return {
      label: 'Not activated',
      variant: 'outline',
      reason: 'Needs an inbox health check and activation on the Domains page.',
    };
  }
  return { label: 'Paused', variant: 'outline', reason: 'Paused on the Domains page.' };
}

function defaultScheduleInputValue(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function BlastPage() {
  const [step, setStep] = useState(0);

  // ── Step 1: Recipients State ──────────────────────────────────────────
  const [rawEmailsText, setRawEmailsText] = useState('');
  const [fileRawRows, setFileRawRows] = useState<string[]>([]);
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [selectedColumn, setSelectedColumn] = useState<string | null>(null);
  const [csvParsedRows, setCsvParsedRows] = useState<Record<string, string>[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [showInvalidList, setShowInvalidList] = useState(false);
  const [showDuplicateList, setShowDuplicateList] = useState(false);
  const [cleanupBanner, setCleanupBanner] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ── Step 2: Message State ─────────────────────────────────────────────
  const [campaignName, setCampaignName] = useState('My Email Campaign');
  const [subject, setSubject] = useState('Quick note for {{name}}');
  const [body, setBody] = useState(
    `Hi {{name}},\n\nI wanted to share a quick update with you.\n\nLet me know if you have any questions!\n\nBest regards,`,
  );
  const [senderName, setSenderName] = useState('');
  const [businessAddress, setBusinessAddress] = useState('');
  const [optOutLine, setOptOutLine] = useState("To unsubscribe, reply 'STOP' or click here: [Unsubscribe]");

  // Add link inline tool
  const [showLinkBuilder, setShowLinkBuilder] = useState(false);
  const [linkText, setLinkText] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  // Add logo / image inline tool
  const [showImageBuilder, setShowImageBuilder] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [imageAlt, setImageAlt] = useState('');
  const [imageSize, setImageSize] = useState<EmailImageSize>('medium');
  const [imageLinkUrl, setImageLinkUrl] = useState('');
  const [imageError, setImageError] = useState<string | null>(null);
  const [imageUploading, setImageUploading] = useState(false);
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);

  // Step 2: Test Send to my own emails (up to 4)
  const [testEmailsInput, setTestEmailsInput] = useState('');
  const [isTesting, setIsTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<{
    fromEmail: string;
    results: { email: string; status: 'sent' | 'failed'; messageId?: string; error?: string }[];
  } | null>(null);

  // ── Step 3: Real Connected Mailboxes & Settings ───────────────────────
  const [domains, setDomains] = useState<DomainRecord[]>([]);
  const [mailboxes, setMailboxes] = useState<MailboxRecord[]>([]);
  const [connections, setConnections] = useState<ResumeConnectionLike[]>([]);
  const [killSwitchActive, setKillSwitchActive] = useState(false);
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [liveEnabled, setLiveEnabled] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [enableRamp] = useState(true);
  const [rampPercent, setRampPercent] = useState<number>(BLAST_CONFIG.DEFAULT_RAMP_PERCENT);
  const [windowStart, setWindowStart] = useState<string>(BLAST_CONFIG.DEFAULT_SENDING_WINDOW.start);
  const [windowEnd, setWindowEnd] = useState<string>(BLAST_CONFIG.DEFAULT_SENDING_WINDOW.end);
  const [editedCaps, setEditedCaps] = useState<Record<string, number>>({});

  // ── Step 4: Schedule State ────────────────────────────────────────────
  const [scheduleMode, setScheduleMode] = useState<'now' | 'later'>('now');
  const [scheduledDateTime, setScheduledDateTime] = useState<string>(defaultScheduleInputValue);

  // ── Step 5: Confirm & Active Campaign State ───────────────────────────
  const [startError, setStartError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [consent, setConsent] = useState(false);
  const [ackSingleDomainRisk, setAckSingleDomainRisk] = useState(false);
  const [activeCampaignData, setActiveCampaignData] = useState<{
    savedCampaignId?: string;
    initialEngineState?: EngineState;
    campaign: Campaign;
    recipients: Recipient[];
    domains: BlastDomain[];
    mailboxes: BlastMailbox[];
  } | null>(null);
  const [loadingSaved, setLoadingSaved] = useState(false);

  const loadWorkspace = () => {
    setWorkspaceLoading(true);
    setWorkspaceError(null);
    api<WorkspaceResponse>('/api/workspace')
      .then((result) => {
        setDomains(result.domains || []);
        setMailboxes(result.mailboxes || []);
        setConnections(result.connections || []);
        setKillSwitchActive(Boolean(result.killSwitch));
        setLiveEnabled(Boolean(result.setup?.liveEnabled));
        const activeFirst = (result.mailboxes || []).find(
          (m) => m.status === 'active' && (!m.health || m.health.status === 'healthy'),
        );
        if (activeFirst && !senderName) {
          setSenderName(activeFirst.displayName || activeFirst.email.split('@')[0]);
        }
      })
      .catch((error) => setWorkspaceError(error.message))
      .finally(() => setWorkspaceLoading(false));
  };

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('campaign');
    if (id) {
      setLoadingSaved(true);
      api<{ state: EngineState }>(`/api/campaigns/${encodeURIComponent(id)}`)
        .then(({ state }) =>
          setActiveCampaignData({
            campaign: state.campaign,
            recipients: state.recipients,
            mailboxes: state.mailboxes,
            domains: state.domains,
            savedCampaignId: id,
            initialEngineState: state,
          }),
        )
        .catch((error) => setStartError(error.message))
        .finally(() => setLoadingSaved(false));
    }
    loadWorkspace();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Step 1 Helpers ────────────────────────────────────────────────────
  const handleDownloadSampleCSV = () => {
    const csvContent =
      'name,email\nJohn Doe,john.doe@example.com\nSarah Connor,sarah.connor@example.org\n';
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'sample_recipients.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const processUploadedFile = (file: File) => {
    setFileError(null);
    setCleanupBanner(null);

    if (file.size > BLAST_CONFIG.MAX_FILE_SIZE_BYTES) {
      setFileError('File size exceeds the 5 MB limit. Please upload a smaller file.');
      return;
    }

    const isCSV = file.name.toLowerCase().endsWith('.csv');
    const isTXT = file.name.toLowerCase().endsWith('.txt');

    if (!isCSV && !isTXT) {
      setFileError('Unsupported file type. Please upload a .csv or .txt file.');
      return;
    }

    setUploadedFile(file);

    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      if (!text || !text.trim()) {
        setFileError('The uploaded file is empty.');
        return;
      }

      if (isTXT) {
        const rawLines = tokenizeRecipientInput(text);
        setFileRawRows(rawLines);
        setCsvHeaders([]);
        setSelectedColumn(null);
        setCsvParsedRows([]);
        return;
      }

      Papa.parse<Record<string, string>>(text, {
        header: true,
        skipEmptyLines: 'greedy',
        complete: (results) => {
          const fields = results.meta.fields || [];
          const rows = results.data;

          if (rows.length === 0) {
            setFileError('No data rows found in this CSV.');
            return;
          }

          setCsvParsedRows(rows);
          setCsvHeaders(fields);

          const detectedByHeader = fields.find((h) =>
            /^(email|e-mail|mail|email_address|emailaddress|recipient|contact_email)$/i.test(h.trim()),
          );

          const detectedByContent = fields.find((h) =>
            rows.slice(0, 20).some((r) => r[h] && EMAIL_REGEX.test(r[h].trim())),
          );

          const autoDetected = detectedByHeader || detectedByContent || fields[0] || null;
          setSelectedColumn(autoDetected);

          if (autoDetected) {
            const extracted = rows
              .map((r) => r[autoDetected])
              .filter(Boolean)
              .map((v) => String(v).trim());
            setFileRawRows(extracted);
          } else {
            setFileRawRows([]);
          }
        },
        error: (err: Error) => {
          setFileError(`Failed to parse CSV: ${err.message}`);
        },
      });
    };
    reader.readAsText(file);
  };

  const handleColumnSelect = (col: string) => {
    setSelectedColumn(col);
    setCleanupBanner(null);
    if (csvParsedRows.length > 0 && col) {
      const extracted = csvParsedRows
        .map((r) => r[col])
        .filter(Boolean)
        .map((v) => String(v).trim());
      setFileRawRows(extracted);
    }
  };

  const handleRemoveFile = () => {
    setUploadedFile(null);
    setFileRawRows([]);
    setFileError(null);
    setCsvHeaders([]);
    setSelectedColumn(null);
    setCsvParsedRows([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const {
    totalRawRows,
    validRecipients,
    duplicateCount,
    duplicateEmails,
    invalidEntries,
    invalidRecipients,
  } = useMemo(
    () => analyzeRecipients(fileRawRows, rawEmailsText, csvParsedRows, selectedColumn),
    [fileRawRows, rawEmailsText, csvParsedRows, selectedColumn],
  );

  const isOverMaxLimit = totalRawRows > BLAST_CONFIG.MAX_RECIPIENTS;

  const handleCleanList = (mode: 'duplicates' | 'invalid' | 'both') => {
    let totalRemovedDupes = 0;
    let totalRemovedInvalid = 0;

    const seenForText = new Set<string>();
    if (fileRawRows.length > 0) {
      const fileCleaned = cleanRecipientTokens(fileRawRows, mode);
      totalRemovedDupes += fileCleaned.removedDuplicates;
      totalRemovedInvalid += fileCleaned.removedInvalid;
      setFileRawRows(fileCleaned.cleaned);
      for (const item of fileCleaned.cleaned) {
        if (item.includes('@')) seenForText.add(item.toLowerCase());
      }
    }

    const textTokens = tokenizeRecipientInput(rawEmailsText);
    if (textTokens.length > 0) {
      const textCleaned = cleanRecipientTokens(textTokens, mode, seenForText);
      totalRemovedDupes += textCleaned.removedDuplicates;
      totalRemovedInvalid += textCleaned.removedInvalid;
      setRawEmailsText(textCleaned.cleaned.join('\n'));
    }

    const parts: string[] = [];
    if (totalRemovedDupes > 0) {
      parts.push(`${totalRemovedDupes} ${totalRemovedDupes === 1 ? 'duplicate' : 'duplicates'}`);
    }
    if (totalRemovedInvalid > 0) {
      parts.push(`${totalRemovedInvalid} invalid`);
    }

    if (parts.length > 0) {
      setCleanupBanner(`Removed ${parts.join(' and ')}`);
    } else {
      setCleanupBanner('Nothing to remove — your list is already clean.');
    }
  };

  const handleDownloadCleanedList = () => {
    if (!validRecipients.length) return;
    const hasNames = validRecipients.some((r) => Boolean(r.name));
    const escapeCsv = (v: string) => `"${v.replace(/"/g, '""')}"`;
    const rows = hasNames
      ? ['name,email', ...validRecipients.map((r) => `${escapeCsv(r.name || '')},${escapeCsv(r.email)}`)]
      : ['email', ...validRecipients.map((r) => escapeCsv(r.email))];
    const blob = new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'cleaned_recipients.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // ── Step 2 Helpers: Add Link & Test Send ──────────────────────────────
  const handleInsertLink = () => {
    setLinkError(null);
    const normalized = normalizeUrl(linkUrl);
    if (!normalized) {
      setLinkError('Enter a valid website link starting with https://, http://, or www.');
      return;
    }
    const label = (linkText.trim() || linkUrl.trim()).replace(/[<>]/g, '');
    const anchorHtml = `<a href="${normalized}" target="_blank" rel="noopener noreferrer">${label}</a>`;

    const textarea = bodyTextareaRef.current;
    if (textarea && typeof textarea.selectionStart === 'number') {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd ?? start;
      const nextBody = body.slice(0, start) + anchorHtml + body.slice(end);
      setBody(nextBody);
    } else {
      setBody((prev) => (prev ? `${prev}\n${anchorHtml}` : anchorHtml));
    }

    setLinkText('');
    setLinkUrl('');
    setShowLinkBuilder(false);
  };

  const insertIntoBodyAtCursor = (snippet: string) => {
    const textarea = bodyTextareaRef.current;
    if (textarea && typeof textarea.selectionStart === 'number') {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd ?? start;
      setBody(body.slice(0, start) + snippet + body.slice(end));
    } else {
      setBody((prev) => (prev ? `${prev}\n${snippet}` : snippet));
    }
  };

  const applyBodyFormat = (marker: InlineMarker) => {
    const textarea = bodyTextareaRef.current;
    const start = textarea && typeof textarea.selectionStart === 'number' ? textarea.selectionStart : body.length;
    const end = textarea && typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
    const { nextText, nextSelectionStart, nextSelectionEnd } = wrapTextSelectionWithMarker(
      body,
      start,
      end,
      marker,
    );
    setBody(nextText);
    if (textarea) {
      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(nextSelectionStart, nextSelectionEnd);
      });
    }
  };

  const handleImageFileUpload = async (file: File) => {
    setImageError(null);
    const check = validateImageClientFile({ name: file.name, type: file.type, size: file.size });
    if (!check.ok) {
      setImageError(check.error);
      return;
    }
    setImageUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const result = await uploadForm<{ url: string }>('/api/upload-image', formData);
      setImageUrl(result.url);
      if (!imageAlt.trim()) {
        const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
        if (baseName) setImageAlt(baseName);
      }
    } catch (err) {
      setImageError(err instanceof Error ? err.message : 'Image upload failed.');
    } finally {
      setImageUploading(false);
      if (imageFileInputRef.current) imageFileInputRef.current.value = '';
    }
  };

  const handleInsertImage = () => {
    setImageError(null);
    const normalizedImg = normalizeHttpsImageUrl(imageUrl);
    if (!normalizedImg) {
      setImageError('Enter a valid https:// image URL or upload a PNG, JPG, GIF, or WEBP image (max 1 MB).');
      return;
    }
    if (imageLinkUrl.trim() && !normalizeUrl(imageLinkUrl)) {
      setImageError('Optional link URL must start with https://, http://, or www.');
      return;
    }
    try {
      const markup = buildEmailImageMarkup({
        src: normalizedImg,
        alt: imageAlt,
        size: imageSize,
        href: imageLinkUrl.trim() || undefined,
      });
      insertIntoBodyAtCursor(markup);
      setImageUrl('');
      setImageAlt('');
      setImageSize('medium');
      setImageLinkUrl('');
      setShowImageBuilder(false);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : 'Could not insert image.');
    }
  };

  const handleTestSend = async () => {
    setTestError(null);
    setTestResults(null);
    const addresses = tokenizeRecipientInput(testEmailsInput);
    if (!addresses.length) {
      setTestError('Enter at least 1 email address to send a test.');
      return;
    }
    if (addresses.length > 4) {
      setTestError('You can send a test to at most 4 email addresses at once.');
      return;
    }

    setIsTesting(true);
    try {
      const data = await api<{
        success: boolean;
        fromEmail: string;
        results: { email: string; status: 'sent' | 'failed'; messageId?: string; error?: string }[];
      }>('/api/blast/test-send', {
        toEmails: addresses,
        fromEmail: effectiveMailboxes.find((m) => m.status === 'active')?.email,
        subject,
        content: body,
        senderName,
        businessAddress,
        optOutLine,
      });
      setTestResults({ fromEmail: data.fromEmail, results: data.results });
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Test send failed.');
    } finally {
      setIsTesting(false);
    }
  };

  // ── Step 3 Helpers: Effective Mailboxes & Summary ─────────────────────
  const effectiveMailboxes = useMemo(
    () =>
      mailboxes.map((m) => ({
        ...m,
        dailyCap: editedCaps[m.id] ?? m.dailyCap,
      })),
    [mailboxes, editedCaps],
  );

  const todayDate = todayDateInTimeZone(BLAST_CONFIG.DEFAULT_SENDING_WINDOW.timeZone);
  const {
    readyMailboxes,
    readyCount,
    totalDailyCapacity,
    remainingTodayCapacity,
    estimatedDays,
    limitingFactor,
    limitingMessage,
  } = useMemo(
    () => computeStep3Summary(effectiveMailboxes, validRecipients.length, todayDate, domains),
    [effectiveMailboxes, validRecipients.length, todayDate, domains],
  );

  const step3ResumeSummary = useMemo(
    () =>
      getWorkspaceResumeSummary(
        {
          domains,
          mailboxes: effectiveMailboxes,
          connections,
          killSwitch: killSwitchActive,
        },
        {
          status: 'running',
          sendingWindow: {
            start: windowStart,
            end: windowEnd,
            timeZone: BLAST_CONFIG.DEFAULT_SENDING_WINDOW.timeZone,
          },
        },
      ),
    [domains, effectiveMailboxes, connections, killSwitchActive, windowStart, windowEnd],
  );

  const handleDailyCapChange = async (mailboxId: string, rawValue: number) => {
    const clamped = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, Math.max(1, rawValue || 1));
    setEditedCaps((prev) => ({ ...prev, [mailboxId]: clamped }));
    try {
      await api('/api/workspace', { action: 'mailbox-cap', id: mailboxId, dailyCap: clamped });
    } catch {
      // Will also be validated & applied when creating the campaign
    }
  };

  const readyDomainsCount = useMemo(
    () =>
      new Set(
        readyMailboxes.map(
          (m) => domains.find((d) => d.id === m.domainId)?.registeredDomain || m.domainId,
        ),
      ).size,
    [readyMailboxes, domains],
  );

  const hasHealthySpare = useMemo(
    () =>
      effectiveMailboxes.some(
        (m) =>
          m.status === 'spare' &&
          m.health?.status === 'healthy' &&
          domains.some((d) => d.id === m.domainId && d.status !== 'paused'),
      ),
    [effectiveMailboxes, domains],
  );

  const needsSingleDomainConsent = readyCount > 0 && (readyDomainsCount < 2 || !hasHealthySpare);

  // ── Step 5: Estimated Finish Date & Start Campaign ────────────────────
  const startTimestamp = useMemo(() => {
    if (scheduleMode === 'now') return Date.now();
    const parsed = Date.parse(scheduledDateTime);
    return Number.isFinite(parsed) && parsed > Date.now() ? parsed : Date.now();
  }, [scheduleMode, scheduledDateTime]);

  const estimatedFinishDateLabel = useMemo(() => {
    if (!estimatedDays || !readyCount) return 'Depends on mailbox capacity';
    const finishMs = startTimestamp + Math.max(0, estimatedDays - 1) * 86400000;
    const dateStr = new Date(finishMs).toLocaleDateString([], {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    return `${dateStr} (about ${estimatedDays} ${estimatedDays === 1 ? 'day' : 'days'})`;
  }, [estimatedDays, readyCount, startTimestamp]);

  const isScheduleValid = useMemo(() => {
    if (scheduleMode === 'now') return true;
    const parsed = Date.parse(scheduledDateTime);
    return Number.isFinite(parsed) && parsed > Date.now();
  }, [scheduleMode, scheduledDateTime]);

  const handleStartCampaign = async () => {
    if (isStarting) return;
    setStartError(null);

    if (!consent) {
      setStartError('Please tick the permission checkbox before starting.');
      return;
    }
    if (needsSingleDomainConsent && !ackSingleDomainRisk) {
      setStartError('Please tick "I understand" to confirm single-domain sending.');
      return;
    }
    if (validRecipients.length === 0) {
      setStartError('Add at least 1 valid recipient first.');
      return;
    }
    if (readyCount === 0) {
      setStartError('Activate at least one healthy mailbox on the Domains page first.');
      return;
    }
    if (!senderName.trim() || !businessAddress.trim() || !optOutLine.trim()) {
      setStartError('Fill in Sender Name, Physical Address, and Unsubscribe Line on Step 2.');
      return;
    }
    if (!isScheduleValid) {
      setStartError('Choose a future date and time in Step 4, or switch to "Start now".');
      return;
    }
    if (!liveEnabled) {
      setStartError('Live sending is not enabled on the server yet (set BLAST_PROVIDER_MODE=live).');
      return;
    }

    setIsStarting(true);
    try {
      const payload = {
        name: campaignName.trim() || 'Email Campaign',
        subject: subject.trim(),
        body: body.trim(),
        senderName: senderName.trim(),
        businessAddress: businessAddress.trim(),
        optOutText: optOutLine.trim(),
        sendingWindow: {
          start: windowStart,
          end: windowEnd,
          timeZone: 'Asia/Kolkata',
        },
        enableRamp,
        rampPercent,
        providerMode: 'live' as const,
        recipients: validRecipients,
        mailboxIds: readyMailboxes.map((m) => m.id),
        mailboxCaps: editedCaps,
        acknowledgeSingleDomainRisk: needsSingleDomainConsent ? ackSingleDomainRisk : true,
        ...(scheduleMode === 'later' ? { scheduledAt: Date.parse(scheduledDateTime) } : {}),
      };

      const { id } = await api<{ id: string }>('/api/campaigns', payload);
      const { state } = await api<{ state: EngineState }>(`/api/campaigns/${id}`);
      window.history.replaceState(null, '', `/app/blast?campaign=${encodeURIComponent(id)}`);
      setActiveCampaignData({
        campaign: state.campaign,
        recipients: state.recipients,
        domains: state.domains,
        mailboxes: state.mailboxes,
        savedCampaignId: id,
        initialEngineState: state,
      });
    } catch (error) {
      setStartError((error as Error).message);
    } finally {
      setIsStarting(false);
    }
  };

  if (loadingSaved) return <p className="p-8 text-sm text-gray-500">Loading your campaign...</p>;

  if (activeCampaignData) {
    return (
      <LiveCampaignView
        savedCampaignId={activeCampaignData.savedCampaignId}
        initialEngineState={activeCampaignData.initialEngineState}
        initialCampaign={activeCampaignData.campaign}
        initialRecipients={activeCampaignData.recipients}
        initialDomains={activeCampaignData.domains}
        initialMailboxes={activeCampaignData.mailboxes}
        onReset={() => {
          window.history.replaceState(null, '', '/app/blast');
          setActiveCampaignData(null);
          setStep(0);
          setConsent(false);
          setRawEmailsText('');
          handleRemoveFile();
          loadWorkspace();
        }}
      />
    );
  }

  // ── Live Preview Data ─────────────────────────────────────────────────
  const previewName = 'Sarah';
  const previewSubject = personalizeText(subject, previewName);
  const previewSegments = tokenizeEmailBody(personalizeText(body, previewName));

  return (
    <div className="max-w-4xl mx-auto space-y-8 pb-12">
      <div>
        <h1 className="text-3xl sm:text-4xl font-bold text-gray-900 dark:text-white tracking-tight mb-2">
          Email Blast
        </h1>
        <p className="text-gray-500 dark:text-gray-400 font-light">
          Send emails from your connected Google mailboxes in safe daily batches.
        </p>
      </div>

      <Stepper steps={steps} currentStep={step} />

      {/* ── STEP 1: RECIPIENTS ────────────────────────────────────────── */}
      {step === 0 && (
        <Card className="rounded-3xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ListFilter className="w-5 h-5 text-gray-400" />
              Step 1: Who are you emailing?
            </CardTitle>
            <CardDescription>
              Upload a CSV/TXT file or paste email addresses below (up to 10,000 contacts).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {isOverMaxLimit && (
              <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-sm text-red-900 dark:text-red-200">
                    Too many contacts
                  </p>
                  <p className="text-xs text-red-700 dark:text-red-300 mt-0.5">
                    Your list has {totalRawRows.toLocaleString()} rows. Please keep it under 10,000 per campaign.
                  </p>
                </div>
              </div>
            )}

            {fileError && (
              <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <p className="text-sm text-red-700 dark:text-red-300">{fileError}</p>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* CSV Upload */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label>Upload Contact File (.csv or .txt)</Label>
                  <button
                    type="button"
                    onClick={handleDownloadSampleCSV}
                    className="text-xs text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 font-medium"
                  >
                    <Download className="w-3 h-3" /> Sample CSV
                  </button>
                </div>

                {!uploadedFile ? (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragging(true);
                    }}
                    onDragLeave={(e) => {
                      e.preventDefault();
                      setIsDragging(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsDragging(false);
                      const f = e.dataTransfer.files?.[0];
                      if (f) processUploadedFile(f);
                    }}
                    onClick={() => fileInputRef.current?.click()}
                    className={`border-2 border-dashed rounded-3xl p-8 flex flex-col items-center justify-center text-center cursor-pointer transition-all min-h-[220px] ${
                      isDragging
                        ? 'border-gray-900 dark:border-white bg-gray-100 dark:bg-gray-800'
                        : 'border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/30 hover:border-gray-400 dark:hover:border-gray-600'
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".csv,.txt"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) processUploadedFile(f);
                      }}
                    />
                    <Upload className="w-8 h-8 text-gray-400 mb-2" />
                    <p className="text-sm font-medium text-gray-800 dark:text-gray-200">
                      Drag &amp; drop your CSV or TXT file here
                    </p>
                    <p className="text-xs text-gray-500 mt-1 mb-4">Max 5 MB</p>
                    <Button type="button" variant="outline" size="sm" className="rounded-xl pointer-events-none">
                      Choose file
                    </Button>
                  </div>
                ) : (
                  <div className="p-5 rounded-3xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-2xl bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                          <FileSpreadsheet className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                            {uploadedFile.name}
                          </p>
                          <p className="text-xs text-gray-500">
                            {(uploadedFile.size / 1024).toFixed(1)} KB &bull; {fileRawRows.length} rows
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={handleRemoveFile}
                        className="h-8 w-8 text-gray-400 hover:text-red-500 rounded-full"
                      >
                        <X className="w-4 h-4" />
                      </Button>
                    </div>

                    {csvHeaders.length > 0 && (
                      <div className="space-y-1.5 pt-2 border-t border-gray-200 dark:border-gray-700">
                        <Label htmlFor="columnSelect" className="text-xs text-gray-600 dark:text-gray-400">
                          Email column:
                        </Label>
                        <select
                          id="columnSelect"
                          value={selectedColumn || ''}
                          onChange={(e) => handleColumnSelect(e.target.value)}
                          className="w-full text-xs h-9 rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900 px-3 py-1 font-medium text-gray-900 dark:text-white focus:outline-none"
                        >
                          {csvHeaders.map((h) => (
                            <option key={h} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Paste Textarea */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label htmlFor="recipientsText">Or Paste / Type Emails</Label>
                  <span className="text-xs text-gray-400">One per line or comma-separated</span>
                </div>
                <Textarea
                  id="recipientsText"
                  rows={8}
                  placeholder={'john@example.com\nsarah@company.org\nalex@domain.io'}
                  value={rawEmailsText}
                  onChange={(e) => {
                    setRawEmailsText(e.target.value);
                    setCleanupBanner(null);
                  }}
                  className="font-sans min-h-[220px]"
                />
              </div>
            </div>

            {/* Existing 4 Counts */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-100 dark:border-gray-800 text-center">
                <p className="text-xs text-gray-400 uppercase tracking-wider font-semibold">Total Rows</p>
                <p className="text-2xl font-bold text-gray-900 dark:text-white mt-1">
                  {totalRawRows.toLocaleString()}
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-green-50/50 dark:bg-green-950/20 border border-green-100 dark:border-green-900/30 text-center">
                <p className="text-xs text-green-700 dark:text-green-400 uppercase tracking-wider font-semibold">Valid</p>
                <p className="text-2xl font-bold text-green-600 dark:text-green-400 mt-1">
                  {validRecipients.length.toLocaleString()}
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-amber-50/50 dark:bg-amber-950/20 border border-amber-100 dark:border-amber-900/30 text-center">
                <p className="text-xs text-amber-700 dark:text-amber-400 uppercase tracking-wider font-semibold">Duplicates</p>
                <p className="text-2xl font-bold text-amber-600 dark:text-amber-400 mt-1">
                  {duplicateCount.toLocaleString()}
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-red-50/50 dark:bg-red-950/20 border border-red-100 dark:border-red-900/30 text-center">
                <p className="text-xs text-red-700 dark:text-red-400 uppercase tracking-wider font-semibold">Invalid</p>
                <p className="text-2xl font-bold text-red-600 dark:text-red-400 mt-1">
                  {invalidRecipients.length.toLocaleString()}
                </p>
              </div>
            </div>

            {/* Clean List Buttons & Download Cleaned List */}
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/40 border border-gray-200 dark:border-gray-800">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => handleCleanList('duplicates')}
                  disabled={duplicateCount === 0}
                  className="rounded-xl text-xs"
                >
                  <Trash2 className="w-3.5 h-3.5 mr-1.5" /> Remove duplicates
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => handleCleanList('invalid')}
                  disabled={invalidRecipients.length === 0}
                  className="rounded-xl text-xs"
                >
                  <Trash2 className="w-3.5 h-3.5 mr-1.5" /> Remove invalid emails
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => handleCleanList('both')}
                  disabled={duplicateCount === 0 && invalidRecipients.length === 0}
                  className="rounded-xl text-xs font-medium"
                >
                  Remove both
                </Button>
              </div>

              <button
                type="button"
                onClick={handleDownloadCleanedList}
                disabled={validRecipients.length === 0}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-40 disabled:no-underline flex items-center gap-1 font-medium"
              >
                <Download className="w-3.5 h-3.5" /> Download cleaned list
              </button>
            </div>

            {cleanupBanner && (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-900/50 text-xs sm:text-sm text-green-800 dark:text-green-300 flex items-center gap-2 font-medium"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400" />
                <span>{cleanupBanner}</span>
              </div>
            )}

            {/* Visible Duplicate Entries */}
            {duplicateCount > 0 && (
              <div className="border border-amber-200 dark:border-amber-900/40 rounded-2xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowDuplicateList(!showDuplicateList)}
                  className="w-full px-4 py-2.5 bg-amber-50/70 dark:bg-amber-950/30 text-left text-xs font-semibold text-amber-800 dark:text-amber-300 flex items-center justify-between"
                >
                  <span>{duplicateCount} duplicate {duplicateCount === 1 ? 'email' : 'emails'} found (click to inspect)</span>
                  {showDuplicateList ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>
                {showDuplicateList && (
                  <div className="p-3 bg-amber-50/20 dark:bg-amber-950/10 max-h-36 overflow-y-auto font-mono text-xs text-amber-700 dark:text-amber-300 space-y-1">
                    {duplicateEmails.slice(0, 50).map((dup, idx) => (
                      <div key={idx} className="truncate">&bull; {dup}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Visible Invalid Entries */}
            {invalidEntries.length > 0 && (
              <div className="border border-red-200 dark:border-red-900/40 rounded-2xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowInvalidList(!showInvalidList)}
                  className="w-full px-4 py-2.5 bg-red-50/60 dark:bg-red-950/30 text-left text-xs font-semibold text-red-700 dark:text-red-300 flex items-center justify-between"
                >
                  <span>{invalidEntries.length} invalid {invalidEntries.length === 1 ? 'entry' : 'entries'} excluded (click to {showInvalidList ? 'collapse' : 'inspect all'})</span>
                  {showInvalidList ? <ChevronUp className="w-4 h-4 text-red-500" /> : <ChevronDown className="w-4 h-4 text-red-500" />}
                </button>
                {!showInvalidList && (
                  <div className="px-3 py-2 bg-red-50/20 dark:bg-red-950/10 border-t border-red-200/60 dark:border-red-900/30 text-xs text-red-700 dark:text-red-300 space-y-1">
                    {invalidEntries.slice(0, 5).map((inv, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-3">
                        <span className="font-mono truncate">&bull; {inv.raw || '(empty)'}</span>
                        <span className="text-[11px] text-red-500 shrink-0">{inv.reason}</span>
                      </div>
                    ))}
                    {invalidEntries.length > 5 && (
                      <div className="text-[11px] text-red-500">
                        +{invalidEntries.length - 5} more invalid entries
                      </div>
                    )}
                  </div>
                )}
                {showInvalidList && (
                  <div className="p-3 bg-red-50/20 dark:bg-red-950/10 max-h-40 overflow-y-auto text-xs text-red-700 dark:text-red-300 space-y-1">
                    {invalidEntries.slice(0, 50).map((inv, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-3">
                        <span className="font-mono truncate">&bull; {inv.raw || '(empty)'}</span>
                        <span className="text-[11px] text-red-500 shrink-0">{inv.reason}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="mobile-action-bar flex justify-end pt-2">
              <Button
                onClick={() => setStep(1)}
                disabled={validRecipients.length === 0 || isOverMaxLimit}
                className="min-w-[140px]"
              >
                Continue ({validRecipients.length}) <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── STEP 2: MESSAGE ───────────────────────────────────────────── */}
      {step === 1 && (
        <Card className="rounded-3xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileText className="w-5 h-5 text-gray-400" />
              Step 2: Write your email
            </CardTitle>
            <CardDescription>
              Paste any website link (like https://... or www....) and it will automatically become clickable. You can also preview and test your email right here.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="campaignName">Campaign Name (just for your records)</Label>
                <Input
                  id="campaignName"
                  value={campaignName}
                  onChange={(e) => setCampaignName(e.target.value)}
                  placeholder="e.g. October Newsletter"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="subject">Subject Line</Label>
                <Input
                  id="subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="e.g. Quick note for {{name}}"
                />
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="body">Email Message</Label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label="Bold"
                      title="Bold (Ctrl/Cmd+B)"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyBodyFormat('**')}
                      className="h-8 w-8 p-0 text-xs rounded-xl"
                    >
                      <Bold className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label="Italic"
                      title="Italic (Ctrl/Cmd+I)"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyBodyFormat('*')}
                      className="h-8 w-8 p-0 text-xs rounded-xl"
                    >
                      <Italic className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label="Underline"
                      title="Underline (Ctrl/Cmd+U)"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyBodyFormat('__')}
                      className="h-8 w-8 p-0 text-xs rounded-xl"
                    >
                      <Underline className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setShowLinkBuilder(!showLinkBuilder);
                        setShowImageBuilder(false);
                        setLinkError(null);
                      }}
                      className="h-8 text-xs rounded-xl gap-1.5"
                    >
                      <Link2 className="w-3.5 h-3.5" /> Add link
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setShowImageBuilder(!showImageBuilder);
                        setShowLinkBuilder(false);
                        setImageError(null);
                      }}
                      className="h-8 text-xs rounded-xl gap-1.5"
                    >
                      <ImageIcon className="w-3.5 h-3.5" /> Add logo / image
                    </Button>
                  </div>
                </div>

                {showLinkBuilder && (
                  <div className="p-4 rounded-2xl bg-blue-50/60 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900/50 space-y-3">
                    <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">
                      Insert a clickable link
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <Label htmlFor="linkTextInput" className="text-xs">Link text</Label>
                        <Input
                          id="linkTextInput"
                          placeholder="e.g. Visit our website"
                          value={linkText}
                          onChange={(e) => setLinkText(e.target.value)}
                          className="h-9 text-xs bg-white dark:bg-gray-900"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="linkUrlInput" className="text-xs">Website URL</Label>
                        <Input
                          id="linkUrlInput"
                          placeholder="e.g. https://example.com"
                          value={linkUrl}
                          onChange={(e) => setLinkUrl(e.target.value)}
                          className="h-9 text-xs bg-white dark:bg-gray-900"
                        />
                      </div>
                    </div>
                    {linkError && <p className="text-xs text-red-600">{linkError}</p>}
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" onClick={handleInsertLink} className="h-8 text-xs rounded-xl">
                        Insert link
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setShowLinkBuilder(false)}
                        className="h-8 text-xs rounded-xl"
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                {showImageBuilder && (
                  <div className="p-4 rounded-2xl bg-blue-50/60 dark:bg-blue-950/20 border border-blue-200 dark:border-blue-900/50 space-y-3">
                    <p className="text-xs font-semibold text-gray-800 dark:text-gray-200">
                      Insert logo or image (public https URL or upload up to 1 MB)
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <Label htmlFor="imageUrlInput" className="text-xs">Image URL (https)</Label>
                        <Input
                          id="imageUrlInput"
                          placeholder="https://example.com/logo.png"
                          value={imageUrl}
                          onChange={(e) => setImageUrl(e.target.value)}
                          className="h-9 text-xs bg-white dark:bg-gray-900"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="imageFileInput" className="text-xs">Or upload file (PNG, JPG, GIF, WEBP, max 1 MB)</Label>
                        <div className="flex items-center gap-2">
                          <input
                            ref={imageFileInputRef}
                            id="imageFileInput"
                            type="file"
                            accept=".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp"
                            disabled={imageUploading}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) void handleImageFileUpload(f);
                            }}
                            className="text-xs file:mr-2 file:rounded-lg file:border file:border-gray-200 file:bg-white file:px-2.5 file:py-1 file:text-xs file:font-medium"
                          />
                        </div>
                        {imageUploading && <p className="text-[11px] text-blue-700">Uploading image...</p>}
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="imageAltInput" className="text-xs">Alt text (used if images are blocked &amp; in plain text)</Label>
                        <Input
                          id="imageAltInput"
                          placeholder="e.g. SkillFlow Learning Logo"
                          value={imageAlt}
                          onChange={(e) => setImageAlt(e.target.value)}
                          className="h-9 text-xs bg-white dark:bg-gray-900"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="imageSizeSelect" className="text-xs">Size</Label>
                        <select
                          id="imageSizeSelect"
                          value={imageSize}
                          onChange={(e) => setImageSize(e.target.value as EmailImageSize)}
                          className="w-full text-xs h-9 rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900 px-3 py-1 font-medium text-gray-900 dark:text-white focus:outline-none"
                        >
                          <option value="small">Small ({IMAGE_SIZE_WIDTHS.small}px)</option>
                          <option value="medium">Medium ({IMAGE_SIZE_WIDTHS.medium}px)</option>
                          <option value="large">Large ({IMAGE_SIZE_WIDTHS.large}px)</option>
                        </select>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="imageLinkUrlInput" className="text-xs">Optional link URL (make logo clickable &amp; tracked)</Label>
                      <Input
                        id="imageLinkUrlInput"
                        placeholder="e.g. https://skillflowlearning.com"
                        value={imageLinkUrl}
                        onChange={(e) => setImageLinkUrl(e.target.value)}
                        className="h-9 text-xs bg-white dark:bg-gray-900"
                      />
                    </div>
                    {imageError && <p className="text-xs text-red-600">{imageError}</p>}
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" disabled={imageUploading} onClick={handleInsertImage} className="h-8 text-xs rounded-xl">
                        Insert image
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={imageUploading}
                        onClick={() => setShowImageBuilder(false)}
                        className="h-8 text-xs rounded-xl"
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}

                <Textarea
                  ref={bodyTextareaRef}
                  id="body"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
                      const key = e.key.toLowerCase();
                      if (key === 'b') {
                        e.preventDefault();
                        applyBodyFormat('**');
                      } else if (key === 'i') {
                        e.preventDefault();
                        applyBodyFormat('*');
                      } else if (key === 'u') {
                        e.preventDefault();
                        applyBodyFormat('__');
                      }
                    }
                  }}
                  rows={8}
                  className="font-sans"
                />
                <p className="text-xs text-gray-500">
                  Tip: Use <code>{'{{name}}'}</code> to insert the person&apos;s name (or &ldquo;there&rdquo; if no name is listed). Any link you paste (<code>https://</code>, <code>http://</code>, or <code>www.</code>) becomes clickable automatically.
                </p>
              </div>

              {/* Required Sender Footer */}
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-100 dark:border-gray-800 space-y-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
                  Email Footer (required by anti-spam rules)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="senderName" className="text-xs">Your Name or Company</Label>
                    <Input
                      id="senderName"
                      value={senderName}
                      onChange={(e) => setSenderName(e.target.value)}
                      placeholder="e.g. SkillFlow Learning"
                      className="text-xs h-9"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="businessAddress" className="text-xs">Business Postal Address</Label>
                    <Input
                      id="businessAddress"
                      value={businessAddress}
                      onChange={(e) => setBusinessAddress(e.target.value)}
                      placeholder="e.g. 12 MG Road, Bengaluru 560001"
                      className="text-xs h-9"
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="optOutLine" className="text-xs">Unsubscribe Line</Label>
                  <Input
                    id="optOutLine"
                    value={optOutLine}
                    onChange={(e) => setOptOutLine(e.target.value)}
                    className="text-xs h-9"
                  />
                </div>
              </div>

              {/* Simple Live Preview */}
              <div className="p-5 rounded-2xl border-2 border-dashed border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900/60 space-y-3">
                <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-800 pb-2">
                  <span className="text-xs font-semibold uppercase text-gray-400">
                    Live Preview (sample person: {previewName})
                  </span>
                  <Badge variant="outline" className="text-[10px]">Clickable HTML + Plain Text</Badge>
                </div>

                <div className="space-y-2 text-sm">
                  <p className="font-semibold text-gray-900 dark:text-white">
                    Subject: {previewSubject}
                  </p>
                  <div className="text-gray-700 dark:text-gray-300 pt-2 text-xs sm:text-sm leading-relaxed break-words">
                    {previewSegments.map((seg, idx) => {
                      const renderStyled = (style: InlineTextStyle, content: string) => {
                        let node: React.ReactNode = content;
                        if (style.underline) node = <u>{node}</u>;
                        if (style.italic) node = <em>{node}</em>;
                        if (style.bold) node = <strong>{node}</strong>;
                        return node;
                      };
                      if (seg.type === 'newline') return <br key={idx} />;
                      if (seg.type === 'text') return <span key={idx}>{renderStyled(seg, seg.text)}</span>;
                      if (seg.type === 'image') {
                        const imgEl = (
                          <img
                            src={seg.src}
                            alt={seg.alt}
                            width={seg.width}
                            style={{ maxWidth: '100%', height: 'auto' }}
                            className="inline-block my-1 rounded"
                          />
                        );
                        return seg.href ? (
                          <a key={idx} href={seg.href} target="_blank" rel="noopener noreferrer" className="inline-block">
                            {imgEl}
                          </a>
                        ) : (
                          <span key={idx} className="inline-block">
                            {imgEl}
                          </span>
                        );
                      }
                      return (
                        <a
                          key={idx}
                          href={seg.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-blue-600 dark:text-blue-400 underline hover:opacity-80"
                        >
                          {renderStyled(seg, seg.label)}
                        </a>
                      );
                    })}
                  </div>
                  <div className="pt-4 border-t border-gray-100 dark:border-gray-800 text-xs text-gray-500 space-y-0.5">
                    <p>{senderName || 'Your Name'}</p>
                    <p>{businessAddress || 'Your Business Address'}</p>
                    <p className="pt-1">
                      {optOutLine.replace(/\[Unsubscribe(?: Link)?\]/gi, '')}{' '}
                      <span className="underline text-gray-600 dark:text-gray-400">Unsubscribe</span>
                    </p>
                  </div>
                </div>
              </div>

              {/* Send a test to my own emails */}
              <div className="p-5 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 space-y-3">
                <div>
                  <p className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                    <Mail className="w-4 h-4 text-gray-500" />
                    Send a test to my own emails
                  </p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Enter up to 4 of your own email addresses to see how this email looks in your inbox. Test emails say <strong>[TEST]</strong> in the subject and don&apos;t count toward your campaign.
                  </p>
                </div>

                {readyCount === 0 ? (
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300 flex flex-wrap items-center justify-between gap-2">
                    <span>Connect and activate at least one mailbox on the Domains page first to send a test.</span>
                    <Button asChild size="sm" variant="outline" className="h-7 text-xs rounded-lg">
                      <Link href="/domains">Go to Domains</Link>
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-gray-500">
                    Sending test from: <strong className="text-gray-800 dark:text-gray-200">{readyMailboxes[0].email}</strong>
                  </p>
                )}

                <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-start">
                  <Textarea
                    rows={2}
                    placeholder="you@gmail.com, colleague@company.com (up to 4 addresses)"
                    value={testEmailsInput}
                    onChange={(e) => setTestEmailsInput(e.target.value)}
                    className="text-xs bg-white dark:bg-gray-900 min-h-[60px]"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleTestSend}
                    disabled={isTesting || !testEmailsInput.trim() || readyCount === 0}
                    className="shrink-0 h-10 text-xs rounded-xl"
                  >
                    <Mail className="w-3.5 h-3.5 mr-1.5" />
                    {isTesting ? 'Sending test...' : 'Send test'}
                  </Button>
                </div>

                {testError && (
                  <div role="alert" className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{testError}</span>
                  </div>
                )}

                {testResults && (
                  <div className="space-y-2 pt-1">
                    <p className="text-xs text-gray-500">
                      Test sent from <span className="font-medium">{testResults.fromEmail}</span>:
                    </p>
                    {testResults.results.map((item) => (
                      <div
                        key={item.email}
                        className={`p-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                          item.status === 'sent'
                            ? 'bg-green-50/80 dark:bg-green-950/30 border-green-200 dark:border-green-900 text-green-800 dark:text-green-300'
                            : 'bg-red-50/80 dark:bg-red-950/30 border-red-200 dark:border-red-900 text-red-800 dark:text-red-300'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {item.status === 'sent' ? (
                            <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600" />
                          ) : (
                            <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
                          )}
                          <span className="font-medium truncate">{item.email}</span>
                        </div>
                        <span className="shrink-0 font-semibold capitalize">
                          {item.status === 'sent' ? 'Sent' : `Failed${item.error ? `: ${item.error}` : ''}`}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="mobile-action-bar flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(0)}>
                <ChevronLeft className="w-4 h-4 mr-1" /> Back
              </Button>
              <Button
                onClick={() => setStep(2)}
                disabled={!subject.trim() || !body.trim() || !senderName.trim() || !businessAddress.trim()}
              >
                Continue <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── STEP 3: MAILBOXES ─────────────────────────────────────────── */}
      {step === 2 && (
        <Card className="rounded-3xl">
          <CardHeader>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <CardTitle className="flex items-center gap-2">
                  <Mail className="w-5 h-5 text-gray-400" />
                  Step 3: Your Mailboxes
                </CardTitle>
                <CardDescription>
                  These are your real connected mailboxes. Sending is spread evenly across active mailboxes to stay safe.
                </CardDescription>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={loadWorkspace}
                disabled={workspaceLoading}
                className="text-xs rounded-xl"
              >
                <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${workspaceLoading ? 'animate-spin' : ''}`} />
                Refresh
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-6">
            {workspaceError && (
              <div role="alert" className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/30 border border-red-200 text-xs sm:text-sm text-red-700">
                {workspaceError}
              </div>
            )}

            {/* Summary Box */}
            <div className="p-5 rounded-2xl bg-blue-50/70 dark:bg-blue-950/20 border border-blue-200/70 dark:border-blue-900/40 space-y-2 text-sm text-blue-950 dark:text-blue-100">
              <p className="font-semibold">
                Mailboxes ready to send: {readyCount}
              </p>
              <p>
                You can send about <strong>{totalDailyCapacity}</strong> emails per day today
                {readyCount > 0 && remainingTodayCapacity < totalDailyCapacity
                  ? ` (${remainingTodayCapacity} remaining for today)`
                  : ''}
              </p>
              <p>
                Your list has <strong>{validRecipients.length}</strong> {validRecipients.length === 1 ? 'person' : 'people'}, so this will take about{' '}
                <strong>{estimatedDays}</strong> {estimatedDays === 1 ? 'day' : 'days'}
              </p>
              {limitingMessage && (
                <p className={`text-xs pt-0.5 ${limitingFactor === 'domain_budget' ? 'text-amber-800 dark:text-amber-300 font-medium' : 'text-blue-900 dark:text-blue-200'}`}>
                  {limitingMessage}
                </p>
              )}
              <p className="text-xs text-blue-800 dark:text-blue-300 pt-1">
                Your daily limit increases automatically while your mailboxes stay healthy.
              </p>
            </div>

            {/* No Active Mailbox Blocker */}
            {!workspaceLoading && readyCount === 0 && (
              <div className="p-5 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <p className="font-semibold text-sm text-amber-900 dark:text-amber-200">
                    No active mailbox is ready to send yet
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                    {mailboxes.length === 0
                      ? 'Connect your Google mailboxes on the Domains page, run a quick inbox health check, and activate at least one mailbox before continuing.'
                      : 'At least one mailbox must pass its inbox health check and be set to Active on the Domains page before you can send.'}
                  </p>
                </div>
                <Button asChild className="shrink-0 rounded-xl">
                  <Link href="/domains">Go to Domains page</Link>
                </Button>
              </div>
            )}

            {/* Simple List of Connected Mailboxes */}
            {workspaceLoading ? (
              <p className="text-sm text-gray-500 py-4">Loading your connected mailboxes...</p>
            ) : (
              <div className="space-y-2.5">
                {step3ResumeSummary.allPausedOrWaiting && step3ResumeSummary.summaryText && (
                  <div
                    role="status"
                    className="p-3.5 rounded-2xl bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-xs sm:text-sm text-amber-900 dark:text-amber-200 space-y-1"
                  >
                    <p className="font-semibold">{step3ResumeSummary.summaryText}</p>
                    {step3ResumeSummary.actionsRequired.length > 0 && (
                      <ul className="list-disc pl-5 text-xs text-amber-800 dark:text-amber-300 space-y-0.5">
                        {step3ResumeSummary.actionsRequired.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {effectiveMailboxes.map((mbx) => {
                  const statusInfo = getMailboxDisplayStatus(mbx, domains);
                  const mbxResume = step3ResumeSummary.byMailboxId[mbx.id];
                  const usedToday = mailboxSentTodayCount(mbx, todayDate);
                  const cap = Math.min(BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP, mbx.dailyCap);

                  return (
                    <div
                      key={mbx.id}
                      className="p-4 rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-800/40 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span className="font-medium text-sm text-gray-900 dark:text-white">
                            {mbx.email}
                          </span>
                          <Badge variant={statusInfo.variant} className="text-xs">
                            {statusInfo.label}
                          </Badge>
                        </div>
                        {statusInfo.reason && (
                          <p className="text-xs text-gray-500 dark:text-gray-400">{statusInfo.reason}</p>
                        )}
                        {mbxResume && !mbxResume.isSendingNow && (
                          <p className="text-xs text-gray-700 dark:text-gray-200 font-medium">
                            {mbxResume.statusText}
                            {mbxResume.nextTimeIst && mbxResume.relativeText
                              ? ` · ${mbxResume.nextTimeIst} (${mbxResume.relativeText})`
                              : ''}
                          </p>
                        )}
                      </div>

                      <div className="text-xs sm:text-sm font-medium text-gray-700 dark:text-gray-300 shrink-0">
                        {usedToday} of {cap} sent today
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Simple Sending Window Display */}
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/50 border border-gray-100 dark:border-gray-800 flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
                <Clock className="w-4 h-4 text-gray-400" />
                <span>
                  Send between <strong>{windowStart}</strong> and <strong>{windowEnd}</strong> IST
                </span>
              </div>
              <span className="text-xs text-gray-500">Emails pause automatically outside these hours</span>
            </div>

            {/* Closed-by-default Advanced Toggle */}
            <div className="border border-gray-200 dark:border-gray-800 rounded-2xl overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="w-full px-4 py-3 bg-gray-50/70 dark:bg-gray-800/40 text-left text-xs font-semibold text-gray-700 dark:text-gray-300 flex items-center justify-between"
              >
                <span>Advanced settings (daily limits, warm-up speed, sending hours)</span>
                {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>

              {showAdvanced && (
                <div className="p-4 space-y-5 border-t border-gray-200 dark:border-gray-800">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="windowStartInput" className="text-xs">Start time (IST)</Label>
                      <Input
                        id="windowStartInput"
                        type="time"
                        value={windowStart}
                        onChange={(e) => setWindowStart(e.target.value)}
                        className="h-9 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="windowEndInput" className="text-xs">End time (IST)</Label>
                      <Input
                        id="windowEndInput"
                        type="time"
                        value={windowEnd}
                        onChange={(e) => setWindowEnd(e.target.value)}
                        className="h-9 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="rampPercentInput" className="text-xs">Daily automatic increase (%)</Label>
                      <Input
                        id="rampPercentInput"
                        type="number"
                        min={BLAST_CONFIG.MIN_RAMP_PERCENT}
                        max={BLAST_CONFIG.MAX_RAMP_PERCENT}
                        value={rampPercent}
                        onChange={(e) =>
                          setRampPercent(
                            Math.min(
                              BLAST_CONFIG.MAX_RAMP_PERCENT,
                              Math.max(BLAST_CONFIG.MIN_RAMP_PERCENT, parseInt(e.target.value, 10) || BLAST_CONFIG.DEFAULT_RAMP_PERCENT),
                            ),
                          )
                        }
                        className="h-9 text-xs"
                      />
                    </div>
                  </div>

                  {effectiveMailboxes.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs font-semibold text-gray-600 dark:text-gray-400">
                        Daily sending limit per mailbox (max {BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP}/day)
                      </p>
                      <p className="text-xs text-amber-700 dark:text-amber-300">
                        Jumping straight to 150 on a new mailbox can send mail to Spam. Raise it step by step.
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {effectiveMailboxes.map((mbx) => (
                          <div
                            key={mbx.id}
                            className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-gray-50 dark:bg-gray-800/50 border border-gray-200 dark:border-gray-700"
                          >
                            <span className="text-xs truncate text-gray-700 dark:text-gray-300">{mbx.email}</span>
                            <Input
                              type="number"
                              min={1}
                              max={BLAST_CONFIG.HARD_MAX_MAILBOX_DAILY_CAP}
                              value={mbx.dailyCap}
                              onChange={(e) => handleDailyCapChange(mbx.id, parseInt(e.target.value, 10) || 1)}
                              className="w-16 h-7 text-xs text-center"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="mobile-action-bar flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(1)}>
                <ChevronLeft className="w-4 h-4 mr-1" /> Back
              </Button>
              <Button
                onClick={() => setStep(3)}
                disabled={readyCount === 0}
              >
                Continue <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── STEP 4: SCHEDULE ──────────────────────────────────────────── */}
      {step === 3 && (
        <Card className="rounded-3xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Calendar className="w-5 h-5 text-gray-400" />
              Step 4: When should we start?
            </CardTitle>
            <CardDescription>
              Emails are sent slowly in small batches between {windowStart} and {windowEnd} IST so they look natural and reach the inbox.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <button
                type="button"
                onClick={() => setScheduleMode('now')}
                className={`p-5 rounded-2xl border text-left transition-all space-y-1.5 ${
                  scheduleMode === 'now'
                    ? 'border-gray-900 dark:border-white bg-gray-50 dark:bg-gray-800'
                    : 'border-gray-200 dark:border-gray-800 hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-sm text-gray-900 dark:text-white">Start now</span>
                  <CheckCircle2 className={`w-4 h-4 ${scheduleMode === 'now' ? 'text-green-600' : 'text-gray-300'}`} />
                </div>
                <p className="text-xs text-gray-500 leading-relaxed">
                  Starts right away. If it&apos;s outside {windowStart}–{windowEnd} IST, sending waits until the window opens.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setScheduleMode('later')}
                className={`p-5 rounded-2xl border text-left transition-all space-y-1.5 ${
                  scheduleMode === 'later'
                    ? 'border-gray-900 dark:border-white bg-gray-50 dark:bg-gray-800'
                    : 'border-gray-200 dark:border-gray-800 hover:border-gray-300'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-sm text-gray-900 dark:text-white">Start at a date &amp; time</span>
                  <CheckCircle2 className={`w-4 h-4 ${scheduleMode === 'later' ? 'text-green-600' : 'text-gray-300'}`} />
                </div>
                <p className="text-xs text-gray-500 leading-relaxed">
                  Pick a date and time to begin. Sending still respects your {windowStart}–{windowEnd} IST hours.
                </p>
              </button>
            </div>

            {scheduleMode === 'later' && (
              <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 space-y-2">
                <Label htmlFor="scheduleDateTimeInput" className="text-xs font-semibold">
                  Start date and time
                </Label>
                <Input
                  id="scheduleDateTimeInput"
                  type="datetime-local"
                  value={scheduledDateTime}
                  onChange={(e) => setScheduledDateTime(e.target.value)}
                  className="max-w-xs h-10 text-sm bg-white dark:bg-gray-900"
                />
                {!isScheduleValid && (
                  <p className="text-xs text-red-600">Please pick a date and time in the future.</p>
                )}
              </div>
            )}

            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/50 border border-gray-100 dark:border-gray-800 text-xs sm:text-sm text-gray-600 dark:text-gray-300">
              Estimated delivery time: <strong>{estimatedFinishDateLabel}</strong> at ~{totalDailyCapacity} emails/day.
            </div>

            <div className="mobile-action-bar flex justify-between pt-2">
              <Button variant="outline" onClick={() => setStep(2)}>
                <ChevronLeft className="w-4 h-4 mr-1" /> Back
              </Button>
              <Button onClick={() => setStep(4)} disabled={!isScheduleValid}>
                Continue <ChevronRight className="w-4 h-4 ml-1" />
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── STEP 5: CONFIRM ───────────────────────────────────────────── */}
      {step === 4 && (
        <Card className="rounded-3xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-gray-400" />
              Step 5: Review &amp; Start
            </CardTitle>
            <CardDescription>
              Check the details below and click Start sending when you&apos;re ready.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* One Plain Summary */}
            <div className="p-5 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 space-y-3 text-sm">
              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">People</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  {validRecipients.length.toLocaleString()} {validRecipients.length === 1 ? 'person' : 'people'}
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">Not sent yet</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  {validRecipients.length.toLocaleString()} waiting to send
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">Mailboxes</span>
                <span className="font-semibold text-gray-900 dark:text-white text-right">
                  {readyMailboxes.map((m) => m.email).join(', ')}
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">Emails per day</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  About {totalDailyCapacity} per day (grows automatically while healthy)
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">Starts</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  {scheduleMode === 'now'
                    ? `Right away (${windowStart}–${windowEnd} IST)`
                    : `${new Date(scheduledDateTime).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (${windowStart}–${windowEnd} IST)`}
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                <span className="text-gray-500">Estimated finish date</span>
                <span className="font-semibold text-gray-900 dark:text-white">
                  {estimatedFinishDateLabel}
                </span>
              </div>

              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-gray-500">Subject line</span>
                <span className="font-semibold text-gray-900 dark:text-white truncate max-w-md">
                  {subject}
                </span>
              </div>
            </div>

            <p className="text-xs text-gray-500 leading-relaxed">
              Built-in protection: If any mailbox runs into delivery trouble, it pauses automatically, moves remaining emails to a healthy mailbox, and honors all unsubscribe requests.
            </p>

            {startError && (
              <div className="p-4 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs sm:text-sm text-red-800 dark:text-red-300 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <div>
                  <p className="font-semibold">Could not start campaign</p>
                  <p className="mt-0.5">{startError}</p>
                </div>
              </div>
            )}

            {/* Single-domain / no-spare warning with I understand confirmation */}
            {needsSingleDomainConsent && (
              <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 space-y-3">
                <div className="flex items-start gap-2.5 text-xs sm:text-sm text-amber-900 dark:text-amber-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <div className="space-y-1 leading-relaxed">
                    <p>
                      {readyDomainsCount < 2
                        ? 'You are sending from one domain. If this domain or mailbox gets flagged, sending will pause automatically and will not move to another domain.'
                        : 'You do not have a spare backup mailbox connected. If a mailbox gets flagged, remaining emails will pause or wait until a healthy mailbox recovers.'}
                    </p>
                    {readyDomainsCount < 2 && !hasHealthySpare && (
                      <p className="text-xs text-amber-800 dark:text-amber-300">
                        You also have no spare backup mailbox connected — once the mailbox recovers after cooldown, sending will resume automatically.
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3 pl-6">
                  <Checkbox
                    id="ackSingleDomainCheck"
                    checked={ackSingleDomainRisk}
                    onCheckedChange={(checked) => setAckSingleDomainRisk(Boolean(checked))}
                  />
                  <Label
                    htmlFor="ackSingleDomainCheck"
                    className="text-xs sm:text-sm font-medium text-amber-950 dark:text-amber-100 cursor-pointer"
                  >
                    I understand
                  </Label>
                </div>
              </div>
            )}

            {/* Compliance Consent */}
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 flex items-start gap-3">
              <Checkbox
                id="consentCheck"
                checked={consent}
                onCheckedChange={(checked) => setConsent(Boolean(checked))}
                className="mt-0.5"
              />
              <Label htmlFor="consentCheck" className="text-xs sm:text-sm font-normal text-gray-700 dark:text-gray-300 cursor-pointer leading-relaxed">
                These people expect emails from my business, and I will honor all unsubscribe requests automatically.
              </Label>
            </div>

            <div className="mobile-action-bar flex justify-between items-center pt-2">
              <Button variant="outline" onClick={() => setStep(3)}>
                <ChevronLeft className="w-4 h-4 mr-1" /> Back
              </Button>
              <Button
                size="lg"
                onClick={handleStartCampaign}
                disabled={!consent || (needsSingleDomainConsent && !ackSingleDomainRisk) || isStarting || readyCount === 0}
                className="min-w-[180px] rounded-xl text-base"
              >
                <Send className="w-4 h-4 mr-2" />
                {isStarting ? 'Starting...' : 'Start sending'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
