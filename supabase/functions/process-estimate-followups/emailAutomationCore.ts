export interface AutomationTemplateStep {
  id: string;
  step_number: number;
  name: string;
  delay_value: number;
  delay_unit: 'hours' | 'days';
  condition?: 'no_reply' | 'not_opened' | 'always';
  subject: string;
  body: string;
}

export interface AutomationTemplateRecord {
  id: string;
  user_id?: string | null;
  name: string;
  description?: string;
  is_default: boolean;
  is_active: boolean;
  timezone?: string;
  steps: AutomationTemplateStep[];
}

export type InvoiceReminderTiming = 'before_due' | 'on_due' | 'after_due';

export interface InvoiceReminderRuleConfig {
  id?: string;
  name?: string;
  timing: InvoiceReminderTiming;
  offset_value: number;
  offset_unit: 'hours' | 'days';
  is_active: boolean;
  subject_template: string;
  body_template: string;
}

export type ProviderOutcomeKind =
  | 'accepted'
  | 'ambiguous'
  | 'transient_failure'
  | 'permanent_failure';

export type EmailProviderName = 'sendgrid';

export interface ProviderOutcome {
  kind: ProviderOutcomeKind;
  provider: EmailProviderName;
  messageId?: string;
  retryable: boolean;
  allowFallback: boolean;
  reason: string;
}

export type AutomationUiStatus =
  | 'Scheduled'
  | 'Processing'
  | 'Sent'
  | 'Delivered'
  | 'Deferred'
  | 'Failed'
  | 'Replied'
  | 'Paused'
  | 'Completed'
  | 'Cancelled';

export const SYSTEM_DEFAULT_TEMPLATE_UUID = '00000000-0000-4000-8000-000000000001';

export const DEFAULT_FOLLOWUP_STEPS: AutomationTemplateStep[] = [
  {
    id: 'step-1-initial',
    step_number: 1,
    name: 'Step 1: Polite Initial Check-in',
    delay_value: 24,
    delay_unit: 'hours',
    condition: 'no_reply',
    subject: 'Checking in on your Estimate - {{project_name}}',
    body: 'Hi {{client_name}},\n\nI wanted to follow up and see if you had a chance to review the estimate ({{estimate_number}}) for {{project_name}} totaling {{total_amount}} that we sent over.\n\nPlease let me know if you have any questions or if you would like to adjust any scope details.\n\nBest regards,\n{{contractor_company}}',
  },
  {
    id: 'step-2-schedule',
    step_number: 2,
    name: 'Step 2: Schedule & Timeline Planning',
    delay_value: 3,
    delay_unit: 'days',
    condition: 'no_reply',
    subject: 'Quick question regarding {{project_name}}',
    body: "Hi {{client_name}},\n\nJust wanted to check in regarding the estimate for {{project_name}}. We're currently planning our upcoming project schedule and would love to reserve a spot for your project.\n\nDo you have 5 minutes this week for a brief call to go over any questions or timeline requirements?\n\nBest regards,\n{{contractor_company}}",
  },
  {
    id: 'step-3-assistance',
    step_number: 3,
    name: 'Step 3: Flexible Budget & Scope Review',
    delay_value: 5,
    delay_unit: 'days',
    condition: 'no_reply',
    subject: 'Any updates on {{project_name}}?',
    body: "Hi {{client_name}},\n\nFollowing up to see if you are still looking to move forward with {{project_name}}. If there are any budget or material adjustments needed to better align with your goals, we're more than happy to provide revised options.\n\nLooking forward to hearing from you,\n{{contractor_company}}",
  },
  {
    id: 'step-4-final',
    step_number: 4,
    name: 'Step 4: Final Follow-Up & File Closing',
    delay_value: 7,
    delay_unit: 'days',
    condition: 'no_reply',
    subject: 'Final follow-up: Estimate for {{project_name}}',
    body: "Hi {{client_name}},\n\nI wanted to reach out one last time regarding the estimate for {{project_name}}. If project priorities have changed or if you've decided to hold off, no worries at all—please just let us know so we can update our records.\n\nWhenever you're ready in the future, we'd be delighted to assist.\n\nWarm regards,\n{{contractor_company}}",
  },
];

export const DEFAULT_INVOICE_REMINDER_TEMPLATES: Record<InvoiceReminderTiming, { subject: string; body: string }> = {
  before_due: {
    subject: 'Upcoming Payment Reminder: Invoice {{invoice_number}} ({{total_amount}})',
    body: 'Hi {{client_name}},\n\nThis is a friendly reminder that invoice {{invoice_number}} for {{total_amount}} is due on {{due_date}}.\n\nYou can view your invoice anytime here: {{invoice_url}}\n\nThank you for your business,\n{{contractor_company}}',
  },
  on_due: {
    subject: 'Payment Due Today: Invoice {{invoice_number}} ({{total_amount}})',
    body: 'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{total_amount}} is due today ({{due_date}}). Please let us know if you have any questions or have already submitted payment.\n\nView invoice: {{invoice_url}}\n\nBest regards,\n{{contractor_company}}',
  },
  after_due: {
    subject: 'Overdue Notice: Invoice {{invoice_number}} ({{days_overdue}} days past due)',
    body: 'Hi {{client_name}},\n\nOur records show invoice {{invoice_number}} for {{total_amount}} (due {{due_date}}) is now {{days_overdue}} day(s) past due.\n\nPlease review and submit payment at your earliest convenience: {{invoice_url}}\n\nBest regards,\n{{contractor_company}}',
  },
};

const TERMINAL_ESTIMATE_STATUSES = new Set([
  'approved',
  'accepted',
  'declined',
  'rejected',
  'cancelled',
  'canceled',
  'void',
  'voided',
  'closed',
  'completed',
]);

const TERMINAL_INVOICE_STATUSES = new Set([
  'paid',
  'settled',
  'cancelled',
  'canceled',
  'void',
  'voided',
  'refunded',
]);

export function isTerminalEstimateStatus(status?: string | null): boolean {
  if (!status) return false;
  return TERMINAL_ESTIMATE_STATUSES.has(String(status).trim().toLowerCase());
}

export function isTerminalInvoiceStatus(status?: string | null): boolean {
  if (!status) return false;
  return TERMINAL_INVOICE_STATUSES.has(String(status).trim().toLowerCase());
}

export function isValidIanaTimezone(timezone?: string | null): boolean {
  if (!timezone || typeof timezone !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(timezone?: string | null): string {
  return isValidIanaTimezone(timezone) ? String(timezone) : 'UTC';
}

export interface TemplateVariableContext {
  client_name?: string | null;
  project_name?: string | null;
  total_amount?: string | number | null;
  currency_symbol?: string | null;
  estimate_number?: string | null;
  contractor_company?: string | null;
  invoice_number?: string | null;
  due_date?: string | null;
  days_overdue?: string | number | null;
  invoice_url?: string | null;
}

export function formatAmountForTemplate(amount: string | number | null | undefined, currencySymbol = '$'): string {
  if (typeof amount === 'string' && amount.trim()) {
    return amount.trim();
  }
  if (typeof amount === 'number' && Number.isFinite(amount)) {
    return `${currencySymbol}${amount.toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `${currencySymbol}0.00`;
}

export function interpolateEmailTemplate(content: string, data: TemplateVariableContext): string {
  if (!content) return '';
  const sym = data.currency_symbol || '$';
  const formattedTotal = formatAmountForTemplate(data.total_amount, sym);

  return content
    .replace(/\{\{\s*client_name\s*\}\}/gi, data.client_name?.trim() || 'Client')
    .replace(/\{\{\s*project_name\s*\}\}/gi, data.project_name?.trim() || 'Project')
    .replace(/\{\{\s*total_amount\s*\}\}/gi, formattedTotal)
    .replace(/\{\{\s*estimate_number\s*\}\}/gi, data.estimate_number?.trim() || 'EST-1001')
    .replace(/\{\{\s*contractor_company\s*\}\}/gi, data.contractor_company?.trim() || 'Constil Contractor')
    .replace(/\{\{\s*invoice_number\s*\}\}/gi, data.invoice_number?.trim() || 'INV-1001')
    .replace(/\{\{\s*due_date\s*\}\}/gi, data.due_date?.trim() || 'Upon Receipt')
    .replace(/\{\{\s*days_overdue\s*\}\}/gi, String(data.days_overdue ?? 0))
    .replace(/\{\{\s*invoice_url\s*\}\}/gi, data.invoice_url?.trim() || 'Attached');
}

/**
 * Computes the exact UTC ISO timestamp for a delayed stage, respecting the
 * user's IANA timezone calendar rules (important for `days` offsets across DST
 * transitions) while keeping `hours` offsets exact.
 */
export function computeNextActionAt(params: {
  baseTimestamp: string | Date;
  delayValue: number;
  delayUnit: 'hours' | 'days';
  timezone?: string | null;
}): string {
  const baseDate = params.baseTimestamp instanceof Date ? new Date(params.baseTimestamp.getTime()) : new Date(params.baseTimestamp);
  const validBase = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;
  const safeDelay = Math.max(1, Math.min(365, Math.floor(Number(params.delayValue) || 1)));

  if (params.delayUnit === 'hours') {
    return new Date(validBase.getTime() + safeDelay * 60 * 60 * 1000).toISOString();
  }

  const tz = normalizeTimezone(params.timezone);
  if (tz === 'UTC') {
    return new Date(validBase.getTime() + safeDelay * 24 * 60 * 60 * 1000).toISOString();
  }

  // Preserve wall-clock local time in the target IANA timezone across DST switches
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(validBase);

  const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  const localWallUtcMs = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day') + safeDelay,
    getPart('hour') === 24 ? 0 : getPart('hour'),
    getPart('minute'),
    getPart('second'),
  );

  // Measure the timezone offset at the target local date and adjust back to UTC
  const candidateDate = new Date(localWallUtcMs);
  const targetParts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(candidateDate);

  const getTarget = (type: string) => Number(targetParts.find((p) => p.type === type)?.value || 0);
  const targetWallUtcMs = Date.UTC(
    getTarget('year'),
    getTarget('month') - 1,
    getTarget('day'),
    getTarget('hour') === 24 ? 0 : getTarget('hour'),
    getTarget('minute'),
    getTarget('second'),
  );

  const offsetMs = targetWallUtcMs - localWallUtcMs;
  return new Date(localWallUtcMs - offsetMs).toISOString();
}

/**
 * Computes the next reminder timestamp for Step >= 2: preserves cumulative
 * baseSentAt + delay offsets (1/3/5/7-day schedule for new estimates) while
 * enforcing at least `minDaysAfterActualSend` (default 2 days) after the
 * actual previous reminder send so overdue backlog rows never clamp to 15m.
 */
export function computeFollowupNextActionAt(params: {
  baseSentAt: string | Date;
  actualReminderSentAt: string | Date;
  nextStep: AutomationTemplateStep | null;
  timezone?: string | null;
  minDaysAfterActualSend?: number;
}): string | null {
  if (!params.nextStep) return null;
  const scheduledFromBase = computeNextActionAt({
    baseTimestamp: params.baseSentAt,
    delayValue: params.nextStep.delay_value,
    delayUnit: params.nextStep.delay_unit,
    timezone: params.timezone,
  });
  const minDays = Math.max(1, Math.floor(Number(params.minDaysAfterActualSend ?? 2) || 2));
  const minGapAt = computeNextActionAt({
    baseTimestamp: params.actualReminderSentAt,
    delayValue: minDays,
    delayUnit: 'days',
    timezone: params.timezone,
  });
  const scheduledMs = new Date(scheduledFromBase).getTime();
  const minGapMs = new Date(minGapAt).getTime();
  return new Date(Math.max(scheduledMs, minGapMs)).toISOString();
}

/**
 * Computes when an invoice reminder should fire (`before_due`, `on_due`, `after_due`)
 * in the user's configured IANA timezone at 09:00 local time (or UTC default).
 */
export function computeInvoiceReminderScheduledAt(params: {
  dueDateIso: string;
  timing: InvoiceReminderTiming;
  offsetValue: number;
  offsetUnit?: 'hours' | 'days';
  timezone?: string | null;
}): string | null {
  const raw = String(params.dueDateIso || '').trim();
  if (!raw) return null;

  const dateOnlyMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  let anchorDate: Date;
  if (dateOnlyMatch) {
    const [, y, m, d] = dateOnlyMatch;
    anchorDate = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), 9, 0, 0));
  } else {
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    anchorDate = parsed;
  }

  const safeOffset = Math.max(0, Math.min(365, Math.floor(Number(params.offsetValue) || 0)));
  const unit = params.offsetUnit || 'days';

  if (params.timing === 'on_due' || safeOffset === 0) {
    return anchorDate.toISOString();
  }

  const signedOffset = params.timing === 'before_due' ? -safeOffset : safeOffset;
  if (unit === 'hours') {
    return new Date(anchorDate.getTime() + signedOffset * 60 * 60 * 1000).toISOString();
  }

  return new Date(anchorDate.getTime() + signedOffset * 24 * 60 * 60 * 1000).toISOString();
}

export function buildDispatchIdempotencyKey(params: {
  entityType:
    | 'estimate_followup'
    | 'invoice_reminder'
    | 'manual_followup'
    | 'initial_estimate'
    | 'initial_invoice'
    | 'direct_email';
  entityId: string;
  stepOrRuleKey: string | number;
}): string {
  return `${params.entityType}:${String(params.entityId).trim()}:${String(params.stepOrRuleKey).trim()}`;
}

/**
 * Computes exponential backoff timestamp (15m, 30m, 60m, max 4h) for safe retries.
 */
export function computeRetryBackoffAt(retryCount: number, now = new Date()): string {
  const safeRetry = Math.max(0, retryCount);
  const delayMinutes = Math.min(240, 15 * Math.pow(2, safeRetry));
  return new Date(now.getTime() + delayMinutes * 60 * 1000).toISOString();
}

/**
 * Classifies SendGrid API results while strictly preventing automatic retries
 * on ambiguous outcomes that may have already accepted or sent the email.
 */
export function classifyProviderOutcome(params: {
  provider?: EmailProviderName;
  httpStatus?: number | null;
  timedOut?: boolean;
  networkAbortAfterWrite?: boolean;
  responseBody?: Record<string, unknown> | string | null;
  responseHeaders?: Record<string, string | undefined>;
}): ProviderOutcome {
  const provider: EmailProviderName = 'sendgrid';

  if (params.timedOut || params.networkAbortAfterWrite) {
    return {
      kind: 'ambiguous',
      provider,
      retryable: false,
      allowFallback: false,
      reason: 'AMBIGUOUS_PROVIDER_TIMEOUT_OR_ABORT: SendGrid request outcome unknown; automatic retry blocked to prevent duplicate customer emails.',
    };
  }

  const status = params.httpStatus ?? 0;
  const bodyObj = typeof params.responseBody === 'object' && params.responseBody !== null ? params.responseBody : null;
  const bodyText =
    typeof params.responseBody === 'string'
      ? params.responseBody
      : JSON.stringify(params.responseBody || '');

  if (status >= 200 && status < 300) {
    const sgMsgId =
      params.responseHeaders?.['x-message-id'] ||
      params.responseHeaders?.['X-Message-Id'] ||
      (typeof bodyObj?.id === 'string' ? bodyObj.id : undefined);

    return {
      kind: 'accepted',
      provider,
      messageId: sgMsgId,
      retryable: false,
      allowFallback: false,
      reason: 'Accepted by SendGrid API (202)',
    };
  }

  // Gateway timeouts / 502 / 504 / 408 after HTTP POST leave delivery state ambiguous
  if (status === 502 || status === 504 || status === 408) {
    return {
      kind: 'ambiguous',
      provider,
      retryable: false,
      allowFallback: false,
      reason: `AMBIGUOUS_GATEWAY_HTTP_${status}: Cannot guarantee email was not dispatched.`,
    };
  }

  if (status === 429 || status === 500 || status === 503 || status === 0) {
    return {
      kind: 'transient_failure',
      provider,
      retryable: true,
      allowFallback: false,
      reason: `TRANSIENT_HTTP_${status}: Safe pre-acceptance transient failure.`,
    };
  }

  return {
    kind: 'permanent_failure',
    provider,
    retryable: false,
    allowFallback: false,
    reason: `PERMANENT_HTTP_${status}: ${bodyText.slice(0, 220)}`,
  };
}

/**
 * Constant-time string comparison.
 */
export function constantTimeEqualString(a: string, b: string): boolean {
  const normA = String(a || '');
  const normB = String(b || '');
  if (!normA || normA.length !== normB.length) return false;
  let diff = 0;
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Constant-time hex string comparison (case-insensitive).
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  return constantTimeEqualString(String(a || '').trim().toLowerCase(), String(b || '').trim().toLowerCase());
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const clean = b64.replace(/\s+/g, '');
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function parseSpkiPublicKey(pemOrBase64: string): Uint8Array | null {
  const cleaned = String(pemOrBase64 || '')
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  if (!cleaned) return null;
  return decodeBase64ToBytes(cleaned);
}

/**
 * Converts an ASN.1 DER-encoded ECDSA P-256 signature into a 64-byte IEEE P1363 (r || s) buffer
 * expected by WebCrypto SubtleCrypto.verify.
 */
export function derToP1363EcdsaSignature(der: Uint8Array, coordinateSize = 32): Uint8Array | null {
  if (!der || der.length < 8 || der[0] !== 0x30) return null;
  let offset = 1;
  let seqLen = der[offset++];
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || offset + lenBytes > der.length) return null;
    seqLen = 0;
    for (let i = 0; i < lenBytes; i++) {
      seqLen = (seqLen << 8) | der[offset++];
    }
  }
  if (offset + seqLen > der.length) return null;

  const readInt = (): Uint8Array | null => {
    if (offset >= der.length || der[offset] !== 0x02) return null;
    offset++;
    if (offset >= der.length) return null;
    const len = der[offset++];
    if (len === 0 || offset + len > der.length) return null;
    const slice = der.subarray(offset, offset + len);
    offset += len;
    return slice;
  };

  const rRaw = readInt();
  const sRaw = readInt();
  if (!rRaw || !sRaw) return null;

  const out = new Uint8Array(coordinateSize * 2);
  const copyCoord = (src: Uint8Array, destOffset: number): boolean => {
    let start = 0;
    while (start < src.length - 1 && src[start] === 0) start++;
    const trimmed = src.subarray(start);
    if (trimmed.length > coordinateSize) return false;
    out.set(trimmed, destOffset + (coordinateSize - trimmed.length));
    return true;
  };

  if (!copyCoord(rRaw, 0) || !copyCoord(sRaw, coordinateSize)) return null;
  return out;
}

/**
 * Verifies SendGrid's official Signed Event Webhook ECDSA P-256 (SHA-256) signature over
 * `timestamp + rawBody`. Fail-closed on any missing key, malformed DER, invalid timestamp, or mismatch.
 */
export async function verifySendGridEventSignature(params: {
  publicKeyPem: string | null | undefined;
  signatureBase64: string | null | undefined;
  timestamp: string | null | undefined;
  rawBody: string;
  maxAgeSeconds?: number;
  nowSeconds?: number;
}): Promise<boolean> {
  if (!params.publicKeyPem || !params.signatureBase64 || !params.timestamp) return false;

  const tsNum = Number(params.timestamp);
  if (!Number.isFinite(tsNum) || tsNum <= 0) return false;

  const maxAge = params.maxAgeSeconds ?? 600;
  if (maxAge > 0) {
    const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - tsNum) > maxAge) return false;
  }

  const spkiBytes = parseSpkiPublicKey(params.publicKeyPem);
  const sigDer = decodeBase64ToBytes(params.signatureBase64);
  if (!spkiBytes || !sigDer) return false;

  const p1363Sig = sigDer.length === 64 ? sigDer : derToP1363EcdsaSignature(sigDer, 32);
  if (!p1363Sig) return false;

  try {
    const key = await crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const payload = new TextEncoder().encode(`${params.timestamp}${params.rawBody}`);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      p1363Sig,
      payload,
    );
  } catch {
    return false;
  }
}

export function verifyBasicAuthHeader(
  authHeader: string | null | undefined,
  expectedUser: string | undefined | null,
  expectedPass: string | undefined | null,
): boolean {
  if (!authHeader || !expectedUser || !expectedPass) return false;
  if (!authHeader.startsWith('Basic ')) return false;
  const decodedBytes = decodeBase64ToBytes(authHeader.slice(6).trim());
  if (!decodedBytes) return false;
  const decoded = new TextDecoder().decode(decodedBytes);
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  return constantTimeEqualString(user, expectedUser) && constantTimeEqualString(pass, expectedPass);
}

export function generateReplyTokenHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function signReplyToken(token: string, hmacSecret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(hmacSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(token));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 24);
}

export async function verifySignedReplyToken(
  token: string,
  signature: string,
  hmacSecret: string | undefined | null,
): Promise<boolean> {
  if (!hmacSecret || !/^[a-f0-9]{16,48}$/i.test(token) || !/^[a-f0-9]{16,64}$/i.test(signature)) {
    return false;
  }
  const expected = await signReplyToken(token.toLowerCase(), hmacSecret);
  return constantTimeEqualHex(expected, signature);
}

export const DEFAULT_FOLLOWUP_IMAP_INBOX = 'marketing@constil.com';

export async function buildSignedReplyToAddress(params: {
  replyToken?: string | null;
  inboundDomain?: string | null;
  hmacSecret?: string | null;
}): Promise<string | null> {
  const token = String(params.replyToken || '').trim().toLowerCase();
  const domain = String(params.inboundDomain || '').trim().toLowerCase();
  const secret = String(params.hmacSecret || '').trim();
  if (!token || !domain || !secret) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)) return null;
  const sig = await signReplyToken(token, secret);
  return `reply+${token}.${sig}@${domain}`;
}

/**
 * Resolves the Reply-To address for AI Estimate and follow-up emails:
 * prefers signed SendGrid Inbound Parse when configured, otherwise falls back
 * to the configured IMAP follow-up inbox (marketing@constil.com).
 */
export async function resolveEstimateReplyToAddress(params: {
  replyToken?: string | null;
  inboundDomain?: string | null;
  hmacSecret?: string | null;
  imapUser?: string | null;
  defaultInbox?: string | null;
}): Promise<string> {
  const signed = await buildSignedReplyToAddress({
    replyToken: params.replyToken,
    inboundDomain: params.inboundDomain,
    hmacSecret: params.hmacSecret,
  });
  if (signed) return signed;
  const configuredInbox = normalizeEmailAddress(params.imapUser);
  if (configuredInbox) return configuredInbox;
  const explicitDefault = normalizeEmailAddress(params.defaultInbox);
  if (explicitDefault) return explicitDefault;
  return DEFAULT_FOLLOWUP_IMAP_INBOX;
}

export function normalizeEmailAddress(raw: string | null | undefined): string {
  const str = String(raw || '').trim();
  if (!str) return '';
  const angle = str.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) return angle[1].trim().toLowerCase();
  const plain = str.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return plain ? plain[0].trim().toLowerCase() : '';
}

export function extractReplyCorrelationFromInputs(inputs: string[]): Array<{ token: string; signature: string; address: string }> {
  const results: Array<{ token: string; signature: string; address: string }> = [];
  const seen = new Set<string>();
  const pattern = /reply\+([a-f0-9]{16,48})\.([a-f0-9]{16,64})@([a-z0-9.-]+\.[a-z]{2,})/gi;

  for (const input of inputs) {
    if (!input) continue;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(input)) !== null) {
      const token = match[1].toLowerCase();
      const signature = match[2].toLowerCase();
      const address = match[0].toLowerCase();
      const dedupeKey = `${token}:${signature}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        results.push({ token, signature, address });
      }
    }
  }
  return results;
}

/**
 * Maps DB status + latest dispatch log status to the canonical UI status badge.
 */
export function mapAutomationUiStatus(params: {
  dbStatus?: string | null;
  latestDispatchStatus?: string | null;
  lockedAt?: string | null;
}): AutomationUiStatus {
  const db = String(params.dbStatus || '').trim().toLowerCase();
  const dispatch = String(params.latestDispatchStatus || '').trim().toLowerCase();

  if (db === 'cancelled' || db === 'canceled') return 'Cancelled';
  if (db === 'replied') return 'Replied';
  if (db === 'paused') return 'Paused';
  if (db === 'completed') return 'Completed';
  if (db === 'failed' || dispatch === 'bounced' || dispatch === 'dropped' || dispatch === 'failed') return 'Failed';
  if (db === 'processing' || Boolean(params.lockedAt)) return 'Processing';
  if (db === 'delivered' || dispatch === 'delivered') return 'Delivered';
  if (dispatch === 'deferred') return 'Deferred';
  if (db === 'pending' || db === 'scheduled') {
    if (dispatch === 'accepted') return 'Sent';
    return 'Scheduled';
  }
  if (db === 'sent' || db === 'day_2_sent' || db === 'day_7_sent') {
    return 'Sent';
  }
  return 'Scheduled';
}

export function stripDangerousHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Computes a deterministic, user-scoped idempotency key that survives retries
 * across network timeouts without relying on wall-clock timestamps.
 */
export async function buildStableOperationKey(params: {
  explicitKey?: string | null;
  userId: string;
  entityType: 'initial_estimate' | 'manual_followup' | 'initial_invoice' | 'direct_email';
  entityId: string;
  recipients: string[];
  subject: string;
  contentSample?: string;
}): Promise<string> {
  const explicit = String(params.explicitKey || '').trim();
  if (explicit) {
    const clean = explicit.replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 120);
    return `op:${params.userId}:${params.entityType}:${clean}`;
  }
  const normalizedRecips = [...params.recipients]
    .map((r) => String(r || '').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
  const rawInput = `${params.userId}|${params.entityType}|${params.entityId}|${normalizedRecips}|${String(params.subject || '').trim()}|${String(params.contentSample || '').slice(0, 512)}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawInput));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
  return `op:${params.userId}:${params.entityType}:${params.entityId}:${hex}`;
}

export function extractEstimateReferenceTokens(inputs: string[]): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const pattern = /(?:CONSTIL-REF-|EST-REF-)([a-f0-9]{16,48})/gi;
  for (const input of inputs) {
    if (!input) continue;
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(input)) !== null) {
      const token = match[1].toLowerCase();
      if (!seen.has(token)) {
        seen.add(token);
        results.push(token);
      }
    }
  }
  return results;
}

function normalizeMessageIdToken(raw: string | null | undefined): string[] {
  const cleaned = String(raw || '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
  if (!cleaned) return [];
  const tokens = [cleaned];
  const atIdx = cleaned.indexOf('@');
  if (atIdx > 0) {
    const local = cleaned.slice(0, atIdx);
    tokens.push(local);
    const dotFilter = local.indexOf('.filter');
    if (dotFilter > 0) tokens.push(local.slice(0, dotFilter));
  } else {
    const dotFilter = cleaned.indexOf('.filter');
    if (dotFilter > 0) tokens.push(cleaned.slice(0, dotFilter));
  }
  return Array.from(new Set(tokens.filter(Boolean)));
}

export function extractMessageIdCandidates(headersRaw: string): string[] {
  const unfolded = String(headersRaw || '').replace(/\r?\n[ \t]+/g, ' ');
  const inReplyLines: string[] = [];
  const refLines: string[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    if (/^In-Reply-To\s*:/i.test(line)) {
      inReplyLines.push(line.replace(/^In-Reply-To\s*:/i, ''));
    } else if (/^References\s*:/i.test(line)) {
      refLines.push(line.replace(/^References\s*:/i, ''));
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const addIdsFrom = (text: string, reverseOrder = false) => {
    const bracketMatches = Array.from(text.matchAll(/<([^<>\s]+@[^<>\s]+|[^<>\s]+)>/g)).map((m) => m[1]);
    const list = reverseOrder ? bracketMatches.reverse() : bracketMatches;
    for (const item of list) {
      for (const tok of normalizeMessageIdToken(item)) {
        if (!seen.has(tok)) {
          seen.add(tok);
          out.push(tok);
        }
      }
    }
  };

  for (const l of inReplyLines) addIdsFrom(l, false);
  for (const l of refLines) addIdsFrom(l, true);
  return out;
}

function stripReplySubjectPrefixes(subject: string | null | undefined): string {
  return String(subject || '')
    .replace(/^(?:\s*(?:re|fwd?|aw|sv|vs)\s*:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isFollowupActiveStatus(status: string | null | undefined): boolean {
  const s = String(status || '').trim().toLowerCase();
  return ['pending', 'scheduled', 'sent', 'day_2_sent', 'day_7_sent', 'processing'].includes(s);
}

function isFollowupTerminalOrRepliedStatus(status: string | null | undefined): boolean {
  const s = String(status || '').trim().toLowerCase();
  return ['replied', 'cancelled', 'canceled', 'completed'].includes(s);
}

function extractDistinctEstimateCodes(text: string): string[] {
  const matches = String(text || '').match(/\b(?:AI|EST)-[A-Z0-9]{2,}\b/gi) || [];
  return Array.from(new Set(matches.map((m) => m.toUpperCase())));
}

export function matchInboundReplyToFollowup(params: {
  senderEmail: string;
  subject: string;
  bodyText: string;
  headersRaw: string;
  recipientAddresses?: string[];
  followups: Array<Record<string, any>>;
  dispatchLogs?: Array<Record<string, any>>;
  estimatesById?: Record<string, any>;
}): {
  matchedFollowup: Record<string, any> | null;
  matchMethod: string | null;
  reason: string;
  ambiguousFollowupIds?: string[];
} {
  const senderEmail = normalizeEmailAddress(params.senderEmail);
  const followups = Array.isArray(params.followups) ? params.followups : [];
  const dispatchLogs = Array.isArray(params.dispatchLogs) ? params.dispatchLogs : [];
  const estimatesById = params.estimatesById || {};

  const nonQuarantined = followups.filter((ef) => !ef?.backlog_review_required);
  const followupById = new Map<string, Record<string, any>>();
  for (const ef of nonQuarantined) {
    if (ef?.id) followupById.set(String(ef.id), ef);
  }

  // 1. Thread Header Correlation (In-Reply-To / References -> dispatch log or followup message_id)
  const msgIdCandidates = extractMessageIdCandidates(params.headersRaw);
  if (msgIdCandidates.length > 0) {
    const candidateSet = new Set(msgIdCandidates);
    const matchedIds = new Set<string>();

    for (const log of dispatchLogs) {
      if (!log?.provider_message_id) continue;
      const logTokens = normalizeMessageIdToken(String(log.provider_message_id));
      if (!logTokens.some((t) => candidateSet.has(t))) continue;
      if (log.followup_id && followupById.has(String(log.followup_id))) {
        matchedIds.add(String(log.followup_id));
        continue;
      }
      if (log.entity_id) {
        for (const ef of nonQuarantined) {
          if (
            (ef.estimate_id === log.entity_id || ef.ai_estimate_id === log.entity_id) &&
            ef.id
          ) {
            matchedIds.add(String(ef.id));
          }
        }
      }
    }

    for (const ef of nonQuarantined) {
      if (!ef?.id) continue;
      const msgTokens = normalizeMessageIdToken(String(ef.message_id || ''));
      if (msgTokens.some((t) => candidateSet.has(t))) {
        matchedIds.add(String(ef.id));
        continue;
      }
      if (Array.isArray(ef.history)) {
        for (const evt of ef.history) {
          const histTokens = normalizeMessageIdToken(String(evt?.message_id || ''));
          if (histTokens.some((t) => candidateSet.has(t))) {
            matchedIds.add(String(ef.id));
            break;
          }
        }
      }
    }

    if (matchedIds.size === 1) {
      const target = followupById.get(Array.from(matchedIds)[0])!;
      if (isFollowupTerminalOrRepliedStatus(target.status)) {
        return {
          matchedFollowup: null,
          matchMethod: 'header_message_id',
          reason: 'matched_already_terminal',
        };
      }
      return {
        matchedFollowup: target,
        matchMethod: 'header_message_id',
        reason: 'matched',
      };
    }
    if (matchedIds.size > 1) {
      const activeIds = Array.from(matchedIds).filter((id) =>
        isFollowupActiveStatus(followupById.get(id)?.status),
      );
      if (activeIds.length === 1) {
        return {
          matchedFollowup: followupById.get(activeIds[0])!,
          matchMethod: 'header_message_id',
          reason: 'matched',
        };
      }
      return {
        matchedFollowup: null,
        matchMethod: 'header_message_id',
        reason: 'ambiguous_multiple_estimates',
        ambiguousFollowupIds: Array.from(matchedIds),
      };
    }
  }

  // 2. Per-Estimate Reference Token Correlation (reply+<token>.<sig>@... or CONSTIL-REF-<token>)
  const replyTokens = new Set<string>([
    ...extractReplyCorrelationFromInputs([
      ...(params.recipientAddresses || []),
      params.headersRaw,
      params.subject,
      params.bodyText,
    ]).map((r) => r.token),
    ...extractEstimateReferenceTokens([params.subject, params.bodyText, params.headersRaw]),
  ]);

  if (replyTokens.size > 0) {
    const tokenMatches = nonQuarantined.filter(
      (ef) => ef?.reply_token && replyTokens.has(String(ef.reply_token).toLowerCase()),
    );
    if (tokenMatches.length === 1) {
      const target = tokenMatches[0];
      if (isFollowupTerminalOrRepliedStatus(target.status)) {
        return {
          matchedFollowup: null,
          matchMethod: 'reply_token',
          reason: 'matched_already_terminal',
        };
      }
      return {
        matchedFollowup: target,
        matchMethod: 'reply_token',
        reason: 'matched',
      };
    }
    if (tokenMatches.length > 1) {
      return {
        matchedFollowup: null,
        matchMethod: 'reply_token',
        reason: 'ambiguous_multiple_estimates',
        ambiguousFollowupIds: tokenMatches.map((m) => String(m.id)),
      };
    }
  }

  if (!senderEmail) {
    return { matchedFollowup: null, matchMethod: null, reason: 'no_matching_followup' };
  }

  // 3. Sender-Scoped Candidate Search
  const senderFollowups = nonQuarantined.filter(
    (ef) => normalizeEmailAddress(ef.recipient_email || ef.client_email) === senderEmail,
  );
  const activeSenderFollowups = senderFollowups.filter((ef) => isFollowupActiveStatus(ef.status));

  if (activeSenderFollowups.length === 0) {
    return { matchedFollowup: null, matchMethod: null, reason: 'no_matching_followup' };
  }

  const combinedText = `${params.subject || ''}\n${params.bodyText || ''}`;
  const combinedUpper = combinedText.toUpperCase();

  // 3a. Match explicit estimate number / code inside subject or body
  const codeMatches = activeSenderFollowups.filter((ef) => {
    const est = ef.estimate_id ? estimatesById[ef.estimate_id] : null;
    const candidateCodes = new Set<string>();
    if (est?.estimate_number) candidateCodes.add(String(est.estimate_number).trim().toUpperCase());
    for (const code of extractDistinctEstimateCodes(String(ef.subject || ''))) {
      candidateCodes.add(code);
    }
    if (candidateCodes.size === 0) return false;
    return Array.from(candidateCodes).some((code) => {
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^A-Z0-9])${escaped}([^A-Z0-9]|$)`, 'i').test(combinedUpper);
    });
  });

  if (codeMatches.length === 1) {
    return {
      matchedFollowup: codeMatches[0],
      matchMethod: 'subject_estimate_number',
      reason: 'matched',
    };
  }
  if (codeMatches.length > 1) {
    return {
      matchedFollowup: null,
      matchMethod: 'subject_estimate_number',
      reason: 'ambiguous_multiple_estimates',
      ambiguousFollowupIds: codeMatches.map((m) => String(m.id)),
    };
  }

  // 3b. Exact stripped subject match among active sender followups
  const normIncomingSubj = stripReplySubjectPrefixes(params.subject);
  if (normIncomingSubj.length >= 6) {
    const subjMatches = activeSenderFollowups.filter((ef) => {
      const efSubj = stripReplySubjectPrefixes(ef.subject);
      return efSubj.length >= 6 && efSubj === normIncomingSubj;
    });
    if (subjMatches.length === 1) {
      return {
        matchedFollowup: subjMatches[0],
        matchMethod: 'subject_exact',
        reason: 'matched',
      };
    }
    if (subjMatches.length > 1) {
      return {
        matchedFollowup: null,
        matchMethod: 'subject_exact',
        reason: 'ambiguous_multiple_estimates',
        ambiguousFollowupIds: subjMatches.map((m) => String(m.id)),
      };
    }
  }

  // 3c. Fail closed if customer has multiple active estimates and no header/token/subject tie-breaker
  if (activeSenderFollowups.length > 1) {
    return {
      matchedFollowup: null,
      matchMethod: null,
      reason: 'ambiguous_multiple_estimates',
      ambiguousFollowupIds: activeSenderFollowups.map((m) => String(m.id)),
    };
  }

  // Check if subject/body explicitly mentions a different terminal estimate code owned by this sender
  const terminalCodesMentioned = senderFollowups
    .filter((ef) => isFollowupTerminalOrRepliedStatus(ef.status))
    .some((ef) => {
      const est = ef.estimate_id ? estimatesById[ef.estimate_id] : null;
      const codes = [
        ...(est?.estimate_number ? [String(est.estimate_number).trim().toUpperCase()] : []),
        ...extractDistinctEstimateCodes(String(ef.subject || '')),
      ];
      return codes.some((code) => combinedUpper.includes(code));
    });

  if (terminalCodesMentioned) {
    return {
      matchedFollowup: null,
      matchMethod: null,
      reason: 'matched_already_terminal',
    };
  }

  return {
    matchedFollowup: activeSenderFollowups[0],
    matchMethod: 'single_active_sender',
    reason: 'matched',
  };
}
