import {
  extractEstimateReferenceTokens,
  extractMessageIdCandidates,
  matchInboundReplyToFollowup,
  normalizeEmailAddress,
} from "./emailAutomationCore.ts";

export interface ImapConfig {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface ImapCheckResult {
  configured: boolean;
  host: string | null;
  port: number;
  inbox_address: string | null;
  connected: boolean;
  authenticated: boolean;
  mailbox: string;
  exists_count: number | null;
  uidvalidity: string | null;
  latency_ms: number;
  error?: string;
}

export interface ImapFetchedMessage {
  uid: number;
  fromRaw: string;
  fromEmail: string;
  toRaw: string;
  ccRaw: string;
  deliveredToRaw: string;
  subject: string;
  dateRaw: string;
  messageId: string;
  inReplyTo: string;
  references: string;
  autoSubmitted: string;
  headersRaw: string;
  bodyText: string;
}

export interface ImapSyncMatchDetail {
  uid: number;
  from_email: string;
  subject: string;
  outcome:
    | "replied_stopped"
    | "duplicate"
    | "ignored_self_or_bounce"
    | "already_terminal"
    | "ambiguous_multiple_estimates"
    | "unmatched"
    | "failed";
  followup_id?: string | null;
  match_method?: string | null;
  reason?: string | null;
}

export interface ImapSyncResult {
  configured: boolean;
  host: string | null;
  connected: boolean;
  authenticated: boolean;
  examined_messages: number;
  processed_replies: number;
  duplicates_ignored: number;
  ambiguous_skipped: number;
  unmatched_skipped: number;
  errors: string[];
  details: ImapSyncMatchDetail[];
}

export function inferImapHostFromEmail(email: string | null | undefined): string {
  const norm = normalizeEmailAddress(email);
  const domain = norm.split("@")[1]?.toLowerCase() || "";
  if (domain === "constil.com" || domain.endsWith(".constil.com")) {
    return "imap.porkbun.com";
  }
  if (domain === "gmail.com" || domain === "googlemail.com") {
    return "imap.gmail.com";
  }
  if (domain === "outlook.com" || domain === "hotmail.com" || domain === "live.com") {
    return "outlook.office365.com";
  }
  if (domain === "yahoo.com") {
    return "imap.mail.yahoo.com";
  }
  if (domain === "zoho.com") {
    return "imap.zoho.com";
  }
  return domain ? `imap.${domain}` : "imap.porkbun.com";
}

export function resolveImapConfigFromEnv(
  envGetter: (name: string) => string | undefined,
): ImapConfig | null {
  const user = String(envGetter("FOLLOWUP_IMAP_USER") || "").trim();
  const password = String(envGetter("FOLLOWUP_IMAP_PASSWORD") || "");
  if (!user || !password) return null;
  const host =
    String(envGetter("FOLLOWUP_IMAP_HOST") || "").trim() ||
    inferImapHostFromEmail(user);
  const portRaw = Number(envGetter("FOLLOWUP_IMAP_PORT") || "993");
  const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 993;
  return { host, port, user, password };
}

function scrubCredentials(message: string, config?: Pick<ImapConfig, "user" | "password"> | null): string {
  let out = String(message || "Unknown IMAP error");
  if (config?.password) {
    out = out.split(config.password).join("[REDACTED]");
  }
  if (config?.user) {
    out = out.split(config.user).join("[IMAP_USER]");
  }
  return out;
}

function formatImapQuotedOrLiteral(value: string): { text: string; literalBytes?: Uint8Array } {
  const bytes = new TextEncoder().encode(value);
  const hasControlOrNonAscii = /[\r\n\x00-\x1f\x7f-\uffff]/.test(value);
  if (!hasControlOrNonAscii) {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return { text: `"${escaped}"` };
  }
  return { text: `{${bytes.length}}`, literalBytes: bytes };
}

function isAutomatedBounceOrLoop(msg: {
  fromEmail: string;
  headersRaw: string;
  imapUser: string;
}): boolean {
  const lowerFrom = msg.fromEmail.toLowerCase();
  const lowerSelf = normalizeEmailAddress(msg.imapUser);
  if (!lowerFrom) return true;
  if (lowerSelf && lowerFrom === lowerSelf) return true;
  if (
    lowerFrom.startsWith("mailer-daemon@") ||
    lowerFrom.startsWith("postmaster@") ||
    lowerFrom.endsWith("@constil.com")
  ) {
    return true;
  }
  if (/^Auto-Submitted:\s*(auto-replied|auto-generated)/im.test(msg.headersRaw)) {
    return true;
  }
  return false;
}

function decodeRfc2047Word(input: string): string {
  return String(input || "").replace(
    /=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi,
    (_full, _charset: string, encoding: string, payload: string) => {
      try {
        if (encoding.toUpperCase() === "B") {
          const bin = atob(payload.replace(/\s+/g, ""));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        }
        const bytes: number[] = [];
        const qp = payload.replace(/_/g, " ");
        for (let i = 0; i < qp.length; i++) {
          if (qp[i] === "=" && i + 2 < qp.length && /^[0-9a-f]{2}$/i.test(qp.slice(i + 1, i + 3))) {
            bytes.push(parseInt(qp.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            bytes.push(qp.charCodeAt(i));
          }
        }
        return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
      } catch {
        return _full;
      }
    },
  );
}

function parseHeadersBlock(rawHeaders: string): Record<string, string> {
  const unfolded = String(rawHeaders || "").replace(/\r?\n[ \t]+/g, " ");
  const out: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeRfc2047Word(line.slice(idx + 1).trim());
    if (!out[key]) {
      out[key] = val;
    } else if (key === "references" || key === "in-reply-to" || key === "to" || key === "cc") {
      out[key] = `${out[key]} ${val}`;
    }
  }
  return out;
}

function decodeQuotedPrintable(input: string): string {
  const softJoined = String(input || "").replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < softJoined.length; i++) {
    if (
      softJoined[i] === "=" &&
      i + 2 < softJoined.length &&
      /^[0-9A-Fa-f]{2}$/.test(softJoined.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(softJoined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(softJoined.charCodeAt(i) & 0xff);
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

function stripHtmlTags(html: string): string {
  return String(html || "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractReadableTextFromMimeBody(rawBody: string): string {
  const text = String(rawBody || "");
  if (!text.trim()) return "";

  const boundaryMatch = text.match(/^--([^\r\n]+)\r?\nContent-Type:/im);
  if (boundaryMatch) {
    const boundary = `--${boundaryMatch[1]}`;
    const parts = text.split(boundary);
    let plainPart = "";
    let htmlPart = "";
    for (const part of parts) {
      const sepMatch = part.match(/\r?\n\r?\n/);
      if (!sepMatch || sepMatch.index === undefined) continue;
      const partHeaders = part.slice(0, sepMatch.index);
      const partContent = part.slice(sepMatch.index + sepMatch[0].length).replace(/--\s*$/, "");
      const cte = (partHeaders.match(/Content-Transfer-Encoding:\s*([^\r\n]+)/i)?.[1] || "").trim().toLowerCase();
      let decoded = partContent;
      if (cte === "base64") {
        try {
          const cleanB64 = partContent.replace(/\s+/g, "");
          const bin = atob(cleanB64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        } catch {
          decoded = partContent;
        }
      } else if (cte === "quoted-printable") {
        decoded = decodeQuotedPrintable(partContent);
      }

      if (/Content-Type:\s*text\/plain/i.test(partHeaders) && !plainPart) {
        plainPart = decoded.trim();
      } else if (/Content-Type:\s*text\/html/i.test(partHeaders) && !htmlPart) {
        htmlPart = stripHtmlTags(decoded);
      }
    }
    if (plainPart) return plainPart;
    if (htmlPart) return htmlPart;
  }

  if (/<html|<div|<p|<br/i.test(text) && !/^[A-Za-z0-9+/=\r\n]{80,}$/.test(text.trim())) {
    return stripHtmlTags(decodeQuotedPrintable(text));
  }
  return decodeQuotedPrintable(text).trim();
}

const MONTHS_IMAP = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatImapSinceDate(daysBack: number, now = new Date()): string {
  const safeDays = Math.max(0, Math.min(30, Math.floor(daysBack)));
  const d = new Date(now.getTime() - safeDays * 86_400_000);
  return `${d.getUTCDate()}-${MONTHS_IMAP[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

interface ParsedImapResponse {
  tag: string;
  status: "OK" | "NO" | "BAD" | "UNTAGGED";
  lines: string[];
  literals: Uint8Array[];
  statusLine: string;
}

class DenoImapTlsClient {
  private conn: any = null;
  private buffer = new Uint8Array(0);
  private tagCounter = 0;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
  private readonly commandTimeoutMs: number;

  constructor(private readonly config: ImapConfig, commandTimeoutMs = 12_000) {
    this.commandTimeoutMs = commandTimeoutMs;
  }

  private withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let handle: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        handle = setTimeout(() => reject(new Error(`IMAP timeout (${label})`)), this.commandTimeoutMs);
      }),
    ]).finally(() => {
      if (handle !== undefined) clearTimeout(handle);
    });
  }

  private appendBytes(chunk: Uint8Array) {
    const next = new Uint8Array(this.buffer.length + chunk.length);
    next.set(this.buffer, 0);
    next.set(chunk, this.buffer.length);
    this.buffer = next;
  }

  private async fillBuffer(): Promise<boolean> {
    if (!this.conn) return false;
    const chunk = new Uint8Array(16384);
    const n: number | null = await this.withTimeout(this.conn.read(chunk), "read");
    if (n === null || n === 0) return false;
    this.appendBytes(chunk.subarray(0, n));
    return true;
  }

  private findCrlfIndex(): number {
    for (let i = 0; i < this.buffer.length - 1; i++) {
      if (this.buffer[i] === 13 && this.buffer[i + 1] === 10) return i;
    }
    return -1;
  }

  private async readLine(): Promise<string> {
    while (true) {
      const idx = this.findCrlfIndex();
      if (idx >= 0) {
        const line = this.decoder.decode(this.buffer.subarray(0, idx));
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      const ok = await this.fillBuffer();
      if (!ok) {
        throw new Error("IMAP connection closed unexpectedly while reading line");
      }
    }
  }

  private async readExactBytes(count: number): Promise<Uint8Array> {
    while (this.buffer.length < count) {
      const ok = await this.fillBuffer();
      if (!ok) {
        throw new Error(`IMAP connection closed mid-literal (expected ${count} bytes)`);
      }
    }
    const out = this.buffer.slice(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  private async writeAll(bytes: Uint8Array): Promise<void> {
    if (!this.conn) throw new Error("IMAP socket not connected");
    let offset = 0;
    while (offset < bytes.length) {
      const written: number = await this.withTimeout(
        this.conn.write(bytes.subarray(offset)),
        "write",
      );
      if (written <= 0) throw new Error("Failed writing to IMAP socket");
      offset += written;
    }
  }

  async connect(): Promise<string> {
    this.conn = await this.withTimeout(
      Deno.connectTls({ hostname: this.config.host, port: this.config.port }),
      `connectTls ${this.config.host}:${this.config.port}`,
    );
    const greeting = await this.readLine();
    if (!greeting.startsWith("* OK") && !greeting.startsWith("* PREAUTH")) {
      throw new Error(`Unexpected IMAP server greeting: ${greeting.slice(0, 120)}`);
    }
    return greeting;
  }

  private async readUntilTag(tag: string): Promise<ParsedImapResponse> {
    const lines: string[] = [];
    const literals: Uint8Array[] = [];
    while (true) {
      let line = await this.readLine();
      while (true) {
        lines.push(line);
        const litMatch = line.match(/\{(\d+)\}$/);
        if (!litMatch) break;
        const byteCount = Number(litMatch[1]);
        const litData = await this.readExactBytes(byteCount);
        literals.push(litData);
        line = await this.readLine();
      }

      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1).trim();
        const statusWord = rest.split(/\s+/)[0]?.toUpperCase();
        const status: "OK" | "NO" | "BAD" =
          statusWord === "OK" ? "OK" : statusWord === "BAD" ? "BAD" : "NO";
        return { tag, status, lines, literals, statusLine: rest };
      }
    }
  }

  async command(cmdLine: string): Promise<ParsedImapResponse> {
    const tag = `C${++this.tagCounter}`;
    await this.writeAll(this.encoder.encode(`${tag} ${cmdLine}\r\n`));
    return await this.readUntilTag(tag);
  }

  async login(): Promise<void> {
    const userArg = formatImapQuotedOrLiteral(this.config.user);
    const passArg = formatImapQuotedOrLiteral(this.config.password);
    if (!userArg.literalBytes && !passArg.literalBytes) {
      const res = await this.command(`LOGIN ${userArg.text} ${passArg.text}`);
      if (res.status !== "OK") {
        throw new Error(`IMAP LOGIN rejected: ${res.statusLine.slice(0, 120)}`);
      }
      return;
    }

    const tag = `C${++this.tagCounter}`;
    const sendArg = async (arg: { text: string; literalBytes?: Uint8Array }, suffix: string) => {
      if (!arg.literalBytes) {
        await this.writeAll(this.encoder.encode(`${arg.text}${suffix}`));
        return;
      }
      await this.writeAll(this.encoder.encode(`${arg.text}\r\n`));
      const cont = await this.readLine();
      if (!cont.startsWith("+")) {
        throw new Error(`IMAP server did not grant literal continuation: ${cont.slice(0, 80)}`);
      }
      await this.writeAll(arg.literalBytes);
      await this.writeAll(this.encoder.encode(suffix));
    };

    await this.writeAll(this.encoder.encode(`${tag} LOGIN `));
    await sendArg(userArg, " ");
    await sendArg(passArg, "\r\n");
    const res = await this.readUntilTag(tag);
    if (res.status !== "OK") {
      throw new Error(`IMAP LOGIN rejected: ${res.statusLine.slice(0, 120)}`);
    }
  }

  async examineInbox(): Promise<{ exists: number | null; uidvalidity: string | null }> {
    const res = await this.command("EXAMINE INBOX");
    if (res.status !== "OK") {
      throw new Error(`IMAP EXAMINE INBOX failed: ${res.statusLine.slice(0, 120)}`);
    }
    let exists: number | null = null;
    let uidvalidity: string | null = null;
    for (const line of res.lines) {
      const existsMatch = line.match(/^\*\s+(\d+)\s+EXISTS\b/i);
      if (existsMatch) exists = Number(existsMatch[1]);
      const uidvMatch = line.match(/UIDVALIDITY\s+(\d+)/i);
      if (uidvMatch) uidvalidity = uidvMatch[1];
    }
    return { exists, uidvalidity };
  }

  async searchUidsSince(sinceDateStr: string): Promise<number[]> {
    const res = await this.command(`UID SEARCH SINCE ${sinceDateStr}`);
    if (res.status !== "OK") {
      throw new Error(`IMAP UID SEARCH failed: ${res.statusLine.slice(0, 120)}`);
    }
    const uids: number[] = [];
    for (const line of res.lines) {
      const m = line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i);
      if (m?.[1]) {
        for (const tok of m[1].trim().split(/\s+/)) {
          const n = Number(tok);
          if (Number.isInteger(n) && n > 0) uids.push(n);
        }
      }
    }
    return uids;
  }

  async fetchMessages(uids: number[]): Promise<ImapFetchedMessage[]> {
    if (uids.length === 0) return [];
    const uidSet = uids.join(",");
    const res = await this.command(
      `UID FETCH ${uidSet} (UID BODY.PEEK[HEADER.FIELDS (FROM TO DELIVERED-TO CC SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES AUTO-SUBMITTED)] BODY.PEEK[TEXT]<0.16384>)`,
    );
    if (res.status !== "OK") {
      throw new Error(`IMAP UID FETCH failed: ${res.statusLine.slice(0, 120)}`);
    }

    const messages: ImapFetchedMessage[] = [];
    let litIdx = 0;
    let currentUid: number | null = null;
    let currentHeaderRaw = "";
    let currentBodyRaw = "";

    const flushCurrent = () => {
      if (currentUid === null) return;
      const hdrMap = parseHeadersBlock(currentHeaderRaw);
      const fromRaw = hdrMap["from"] || "";
      messages.push({
        uid: currentUid,
        fromRaw,
        fromEmail: normalizeEmailAddress(fromRaw),
        toRaw: hdrMap["to"] || "",
        ccRaw: hdrMap["cc"] || "",
        deliveredToRaw: hdrMap["delivered-to"] || "",
        subject: hdrMap["subject"] || "",
        dateRaw: hdrMap["date"] || "",
        messageId: hdrMap["message-id"] || "",
        inReplyTo: hdrMap["in-reply-to"] || "",
        references: hdrMap["references"] || "",
        autoSubmitted: hdrMap["auto-submitted"] || "",
        headersRaw: currentHeaderRaw,
        bodyText: extractReadableTextFromMimeBody(currentBodyRaw),
      });
      currentUid = null;
      currentHeaderRaw = "";
      currentBodyRaw = "";
    };

    for (const line of res.lines) {
      if (/^\*\s+\d+\s+FETCH\b/i.test(line)) {
        flushCurrent();
        const uidMatch = line.match(/\bUID\s+(\d+)\b/i);
        currentUid = uidMatch ? Number(uidMatch[1]) : 0;
      } else if (currentUid === 0) {
        const uidMatch = line.match(/\bUID\s+(\d+)\b/i);
        if (uidMatch) currentUid = Number(uidMatch[1]);
      }

      const litMatch = line.match(/\{(\d+)\}$/);
      if (litMatch && litIdx < res.literals.length) {
        const decodedLit = this.decoder.decode(res.literals[litIdx++]);
        if (/BODY\[HEADER\.FIELDS/i.test(line)) {
          currentHeaderRaw = decodedLit;
        } else if (/BODY\[TEXT\]/i.test(line)) {
          currentBodyRaw = decodedLit;
        } else if (!currentHeaderRaw) {
          currentHeaderRaw = decodedLit;
        } else {
          currentBodyRaw = decodedLit;
        }
      }
    }
    flushCurrent();
    return messages.filter((m) => m.uid > 0);
  }

  async logout(): Promise<void> {
    if (!this.conn) return;
    try {
      await this.command("LOGOUT");
    } catch {
      // ignore logout error on teardown
    }
  }

  close() {
    try {
      this.conn?.close();
    } catch {
      // ignore close error
    }
    this.conn = null;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function checkImapConnection(config: ImapConfig | null): Promise<ImapCheckResult> {
  const start = Date.now();
  if (!config) {
    return {
      configured: false,
      host: null,
      port: 993,
      inbox_address: null,
      connected: false,
      authenticated: false,
      mailbox: "INBOX",
      exists_count: null,
      uidvalidity: null,
      latency_ms: Date.now() - start,
      error: "FOLLOWUP_IMAP_USER and FOLLOWUP_IMAP_PASSWORD secrets are required",
    };
  }

  const client = new DenoImapTlsClient(config);
  let connected = false;
  let authenticated = false;
  try {
    await client.connect();
    connected = true;
    await client.login();
    authenticated = true;
    const box = await client.examineInbox();
    await client.logout();
    return {
      configured: true,
      host: config.host,
      port: config.port,
      inbox_address: normalizeEmailAddress(config.user) || null,
      connected: true,
      authenticated: true,
      mailbox: "INBOX",
      exists_count: box.exists,
      uidvalidity: box.uidvalidity,
      latency_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      configured: true,
      host: config.host,
      port: config.port,
      inbox_address: normalizeEmailAddress(config.user) || null,
      connected,
      authenticated,
      mailbox: "INBOX",
      exists_count: null,
      uidvalidity: null,
      latency_ms: Date.now() - start,
      error: scrubCredentials((err as Error)?.message || String(err), config),
    };
  } finally {
    client.close();
  }
}

function decodeBase64ToBytes(rawB64: string): Uint8Array {
  const clean = String(rawB64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function extractMimePartsRecursive(
  rawSection: string,
  outAttachments: Array<{ filename: string; contentType: string; byteLength: number; sha256: string }>,
  textCollector: string[],
): Promise<void> {
  const sep = rawSection.match(/\r?\n\r?\n/);
  if (!sep || sep.index === undefined) return;
  const headersRaw = rawSection.slice(0, sep.index);
  const bodyRaw = rawSection.slice(sep.index + sep[0].length);
  const unfolded = headersRaw.replace(/\r?\n[ \t]+/g, " ");

  const ctMatch = unfolded.match(/^Content-Type:\s*([^\r\n]+)/im);
  const contentTypeFull = (ctMatch?.[1] || "text/plain").trim();
  const contentType = contentTypeFull.split(";")[0].trim().toLowerCase();
  const boundaryMatch = contentTypeFull.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i);

  if (contentType.startsWith("multipart/") && boundaryMatch) {
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const delim = `--${boundary}`;
    const chunks = bodyRaw.split(delim);
    for (let i = 1; i < chunks.length; i++) {
      const part = chunks[i];
      if (!part || part.startsWith("--")) continue;
      await extractMimePartsRecursive(part.replace(/^\r?\n/, ""), outAttachments, textCollector);
    }
    return;
  }

  const cte = (unfolded.match(/^Content-Transfer-Encoding:\s*([^\r\n]+)/im)?.[1] || "").trim().toLowerCase();
  const dispMatch = unfolded.match(/^Content-Disposition:\s*([^\r\n]+)/im)?.[1] || "";
  const filenameMatch =
    dispMatch.match(/filename=(?:"([^"]+)"|([^\s;]+))/i) ||
    contentTypeFull.match(/name=(?:"([^"]+)"|([^\s;]+))/i);
  const filename = (filenameMatch?.[1] || filenameMatch?.[2] || "").trim();

  if (contentType === "application/pdf" || filename.toLowerCase().endsWith(".pdf")) {
    let bytes: Uint8Array;
    if (cte === "base64") {
      bytes = decodeBase64ToBytes(bodyRaw);
    } else {
      bytes = new TextEncoder().encode(bodyRaw);
    }
    const sha256 = await sha256HexBytes(bytes);
    outAttachments.push({
      filename: filename || "attachment.pdf",
      contentType: contentType || "application/pdf",
      byteLength: bytes.length,
      sha256,
    });
    return;
  }

  if (contentType === "text/plain" || contentType === "text/html") {
    let decoded = bodyRaw;
    if (cte === "base64") {
      decoded = new TextDecoder("utf-8", { fatal: false }).decode(decodeBase64ToBytes(bodyRaw));
    } else if (cte === "quoted-printable") {
      decoded = decodeQuotedPrintable(bodyRaw);
    }
    textCollector.push(contentType === "text/html" ? stripHtmlTags(decoded) : decoded.trim());
  }
}

export async function verifySignedEmailDeliveryInImap(params: {
  config: ImapConfig | null;
  subjectContains: string;
  lookbackDays?: number;
  maxScan?: number;
}): Promise<{
  connected: boolean;
  authenticated: boolean;
  inbox_address: string | null;
  matches: Array<{
    uid: number;
    to: string;
    deliveredTo: string;
    from: string;
    subject: string;
    date: string;
    messageId: string;
    bodyText: string;
    attachments: Array<{ filename: string; contentType: string; byteLength: number; sha256: string }>;
  }>;
  error?: string;
}> {
  const config = params.config;
  if (!config) {
    return {
      connected: false,
      authenticated: false,
      inbox_address: null,
      matches: [],
      error: "FOLLOWUP_IMAP_USER and FOLLOWUP_IMAP_PASSWORD secrets are required",
    };
  }
  const needle = String(params.subjectContains || "").trim().toLowerCase();
  const client = new DenoImapTlsClient(config);
  let connected = false;
  let authenticated = false;
  try {
    await client.connect();
    connected = true;
    await client.login();
    authenticated = true;
    await client.examineInbox();

    const uids = await client.searchUidsSince(formatImapSinceDate(params.lookbackDays ?? 1));
    const slice = uids.slice(-Math.max(1, Math.min(40, Number(params.maxScan || 25))));
    if (slice.length === 0) {
      await client.logout();
      return {
        connected: true,
        authenticated: true,
        inbox_address: normalizeEmailAddress(config.user) || null,
        matches: [],
      };
    }

    const headerMsgs = await client.fetchMessages(slice);
    const matchingUids = headerMsgs
      .filter((m) => !needle || String(m.subject || "").toLowerCase().includes(needle))
      .slice(-5)
      .map((m) => m.uid);

    const matches = [];
    for (const uid of matchingUids) {
      const res = await client.command(`UID FETCH ${uid} (UID BODY.PEEK[])`);
      if (res.status !== "OK" || res.literals.length === 0) continue;
      const rawMsg = new TextDecoder("utf-8", { fatal: false }).decode(res.literals[0]);
      const hdrEnd = rawMsg.match(/\r?\n\r?\n/);
      const hdrMap = parseHeadersBlock(hdrEnd && hdrEnd.index !== undefined ? rawMsg.slice(0, hdrEnd.index) : "");
      const attachments: Array<{ filename: string; contentType: string; byteLength: number; sha256: string }> = [];
      const texts: string[] = [];
      await extractMimePartsRecursive(rawMsg, attachments, texts);
      matches.push({
        uid,
        to: hdrMap["to"] || "",
        deliveredTo: hdrMap["delivered-to"] || "",
        from: hdrMap["from"] || "",
        subject: hdrMap["subject"] || "",
        date: hdrMap["date"] || "",
        messageId: hdrMap["message-id"] || "",
        bodyText: texts.join("\n").slice(0, 2000),
        attachments,
      });
    }

    await client.logout();
    return {
      connected: true,
      authenticated: true,
      inbox_address: normalizeEmailAddress(config.user) || null,
      matches,
    };
  } catch (err) {
    return {
      connected,
      authenticated,
      inbox_address: normalizeEmailAddress(config.user) || null,
      matches: [],
      error: scrubCredentials((err as Error)?.message || String(err), config),
    };
  } finally {
    client.close();
  }
}

export async function inspectImapSenders(params: {
  config: ImapConfig | null;
  lookbackDays?: number;
  maxMessages?: number;
}): Promise<{
  configured: boolean;
  host: string | null;
  connected: boolean;
  authenticated: boolean;
  exists_count: number | null;
  examined_messages: number;
  sender_hashes: string[];
  oldest_date: string | null;
  newest_date: string | null;
  error?: string;
}> {
  const config = params.config;
  if (!config) {
    return {
      configured: false,
      host: null,
      connected: false,
      authenticated: false,
      exists_count: null,
      examined_messages: 0,
      sender_hashes: [],
      oldest_date: null,
      newest_date: null,
      error: "IMAP credentials not configured",
    };
  }
  const client = new DenoImapTlsClient(config);
  let connected = false;
  let authenticated = false;
  try {
    await client.connect();
    connected = true;
    await client.login();
    authenticated = true;
    const box = await client.examineInbox();
    const maxMsgs = Math.max(1, Math.min(250, Number(params.maxMessages || 200)));
    const allRes = await client.command("UID SEARCH ALL");
    const uids: number[] = [];
    for (const line of allRes.lines) {
      const m = line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i);
      if (m?.[1]) {
        for (const tok of m[1].trim().split(/\s+/)) {
          const n = Number(tok);
          if (Number.isInteger(n) && n > 0) uids.push(n);
        }
      }
    }
    const slice = uids.slice(-maxMsgs);
    const msgs = await client.fetchMessages(slice);
    await client.logout();

    const hashes = new Set<string>();
    let oldest: string | null = null;
    let newest: string | null = null;
    for (const m of msgs) {
      if (m.fromEmail) {
        const h = await sha256Hex(m.fromEmail);
        hashes.add(h.slice(0, 16));
      }
      if (m.dateRaw) {
        if (!oldest) oldest = m.dateRaw;
        newest = m.dateRaw;
      }
    }
    return {
      configured: true,
      host: config.host,
      connected: true,
      authenticated: true,
      exists_count: box.exists,
      examined_messages: msgs.length,
      sender_hashes: Array.from(hashes),
      oldest_date: oldest,
      newest_date: newest,
    };
  } catch (err) {
    return {
      configured: true,
      host: config.host,
      connected,
      authenticated,
      exists_count: null,
      examined_messages: 0,
      sender_hashes: [],
      oldest_date: null,
      newest_date: null,
      error: scrubCredentials((err as Error)?.message || String(err), config),
    };
  } finally {
    client.close();
  }
}

export async function syncImapReplies(params: {
  supabase: any;
  config: ImapConfig | null;
  lookbackDays?: number;
  maxMessages?: number;
}): Promise<ImapSyncResult> {
  const config = params.config;
  const result: ImapSyncResult = {
    configured: Boolean(config),
    host: config?.host || null,
    connected: false,
    authenticated: false,
    examined_messages: 0,
    processed_replies: 0,
    duplicates_ignored: 0,
    ambiguous_skipped: 0,
    unmatched_skipped: 0,
    errors: [],
    details: [],
  };

  if (!config) {
    result.errors.push("IMAP credentials not configured");
    return result;
  }

  const lookbackDays = Math.max(1, Math.min(30, Number(params.lookbackDays || 7)));
  const maxMessages = Math.max(1, Math.min(100, Number(params.maxMessages || 40)));

  const client = new DenoImapTlsClient(config);
  let uidvalidity: string | null = null;
  let fetchedMessages: ImapFetchedMessage[] = [];

  try {
    await client.connect();
    result.connected = true;
    await client.login();
    result.authenticated = true;
    const box = await client.examineInbox();
    uidvalidity = box.uidvalidity;

    const uids = await client.searchUidsSince(formatImapSinceDate(lookbackDays));
    const recentUids = uids.slice(-maxMessages);
    fetchedMessages = await client.fetchMessages(recentUids);
    await client.logout();
  } catch (err) {
    result.errors.push(scrubCredentials((err as Error)?.message || String(err), config));
    return result;
  } finally {
    client.close();
  }

  result.examined_messages = fetchedMessages.length;
  if (fetchedMessages.length === 0) {
    return result;
  }

  // Load candidate follow-ups (exclude backlog_review_required = true so historical backlog is untouched)
  const { data: followups, error: efErr } = await params.supabase
    .from("estimate_followups")
    .select("*")
    .eq("backlog_review_required", false)
    .order("updated_at", { ascending: false })
    .limit(500);

  if (efErr) {
    result.errors.push(`Failed loading candidate estimate_followups: ${efErr.message}`);
    return result;
  }

  const candidateFollowups = Array.isArray(followups) ? followups : [];
  const followupIds = candidateFollowups.map((f: any) => f.id).filter(Boolean);
  const estimateIds = Array.from(
    new Set(candidateFollowups.map((f: any) => f.estimate_id).filter(Boolean)),
  );

  // Load message IDs from dispatch ledger for exact In-Reply-To / References correlation
  const messageIdCandidates = new Set<string>();
  const refTokens = new Set<string>();
  for (const msg of fetchedMessages) {
    for (const mid of extractMessageIdCandidates(msg.headersRaw)) {
      messageIdCandidates.add(mid);
    }
    for (const tok of extractEstimateReferenceTokens([msg.subject, msg.bodyText, msg.headersRaw])) {
      refTokens.add(tok);
    }
  }

  let dispatchLogs: any[] = [];
  if (followupIds.length > 0 || messageIdCandidates.size > 0) {
    const { data: logsData, error: logErr } = await params.supabase
      .from("email_dispatch_logs")
      .select("id, user_id, entity_type, entity_id, followup_id, provider_message_id, reply_token, recipient_email, subject, status")
      .in("entity_type", ["initial_estimate", "estimate_followup", "manual_followup"])
      .order("created_at", { ascending: false })
      .limit(500);
    if (logErr) {
      if (!/permission denied/i.test(String(logErr.message || ""))) {
        result.errors.push(`Failed loading email_dispatch_logs: ${logErr.message}`);
      }
    } else if (Array.isArray(logsData)) {
      dispatchLogs = logsData;
    }
  }

  const estimatesById: Record<string, any> = {};
  if (estimateIds.length > 0) {
    const { data: estRows } = await params.supabase
      .from("estimates")
      .select("id, estimate_number, name")
      .in("id", estimateIds.slice(0, 200));
    if (Array.isArray(estRows)) {
      for (const row of estRows) {
        if (row?.id) estimatesById[row.id] = row;
      }
    }
  }

  for (const msg of fetchedMessages) {
    if (
      isAutomatedBounceOrLoop({
        fromEmail: msg.fromEmail,
        headersRaw: msg.headersRaw,
        imapUser: config.user,
      })
    ) {
      result.details.push({
        uid: msg.uid,
        from_email: msg.fromEmail,
        subject: msg.subject,
        outcome: "ignored_self_or_bounce",
        reason: "self_or_automated_sender",
      });
      continue;
    }

    const matchResult = matchInboundReplyToFollowup({
      senderEmail: msg.fromEmail,
      subject: msg.subject,
      bodyText: msg.bodyText,
      headersRaw: msg.headersRaw,
      recipientAddresses: [msg.toRaw, msg.deliveredToRaw, msg.ccRaw],
      followups: candidateFollowups,
      dispatchLogs,
      estimatesById,
    });

    if (!matchResult.matchedFollowup) {
      if (matchResult.reason === "ambiguous_multiple_estimates") {
        result.ambiguous_skipped += 1;
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "ambiguous_multiple_estimates",
          reason: matchResult.reason,
        });
      } else if (matchResult.reason === "matched_already_terminal") {
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "already_terminal",
          match_method: matchResult.matchMethod,
          reason: matchResult.reason,
        });
      } else {
        result.unmatched_skipped += 1;
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "unmatched",
          reason: matchResult.reason,
        });
      }
      continue;
    }

    const matchedEf = matchResult.matchedFollowup;
    const msgIdHash = await sha256Hex(
      `${msg.messageId || ""}|${msg.fromEmail}|${msg.dateRaw}|${msg.subject}`,
    );
    const eventKey = `imap_${uidvalidity || "v1"}_${msg.uid}_${msgIdHash.slice(0, 16)}`;
    const recipientAddr = normalizeEmailAddress(msg.deliveredToRaw || msg.toRaw || config.user) || config.user;
    const bodySnippet = String(msg.bodyText || "(empty reply body)").slice(0, 4000);

    try {
      const { data: claimOutcome, error: claimErr } = await params.supabase.rpc(
        "claim_sendgrid_inbound_event",
        {
          p_event_key: eventKey,
          p_user_id: matchedEf.user_id,
          p_followup_id: matchedEf.id,
          p_sender_email: msg.fromEmail,
          p_recipient_address: recipientAddr,
          p_subject: msg.subject || "(No subject)",
          p_stale_seconds: 120,
        },
      );

      if (claimErr) {
        throw new Error(`claim_sendgrid_inbound_event failed: ${claimErr.message}`);
      }
      if (claimOutcome === "duplicate") {
        result.duplicates_ignored += 1;
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "duplicate",
          followup_id: matchedEf.id,
          match_method: matchResult.matchMethod,
        });
        continue;
      }
      if (claimOutcome === "in_flight") {
        result.duplicates_ignored += 1;
        continue;
      }

      const { data: applyRes, error: applyErr } = await params.supabase.rpc(
        "record_sendgrid_inbound_reply_atomic",
        {
          p_event_key: eventKey,
          p_followup_id: matchedEf.id,
          p_sender_email: msg.fromEmail,
          p_recipient_address: recipientAddr,
          p_subject: msg.subject || "(No subject)",
          p_body: bodySnippet,
          p_provider_msg_id: msg.messageId || null,
          p_now: new Date().toISOString(),
        },
      );

      if (
        applyErr ||
        (!applyRes?.success && !applyRes?.matched && applyRes?.status !== "replied")
      ) {
        const errMsg = applyErr?.message || "record_sendgrid_inbound_reply_atomic returned failure";
        await params.supabase.rpc("mark_sendgrid_inbound_event_failed", {
          p_event_key: eventKey,
          p_error: errMsg,
        });
        throw new Error(errMsg);
      }

      if (applyRes.duplicate) {
        result.duplicates_ignored += 1;
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "duplicate",
          followup_id: matchedEf.id,
          match_method: matchResult.matchMethod,
        });
      } else {
        // Reflect stopped status locally in memory so subsequent inbox messages in the same sync pass see updated state
        matchedEf.status = "replied";
        result.processed_replies += 1;
        result.details.push({
          uid: msg.uid,
          from_email: msg.fromEmail,
          subject: msg.subject,
          outcome: "replied_stopped",
          followup_id: matchedEf.id,
          match_method: matchResult.matchMethod,
        });
      }
    } catch (rpcErr) {
      const errText = (rpcErr as Error)?.message || String(rpcErr);
      result.errors.push(`UID ${msg.uid}: ${errText}`);
      result.details.push({
        uid: msg.uid,
        from_email: msg.fromEmail,
        subject: msg.subject,
        outcome: "failed",
        followup_id: matchedEf.id,
        reason: errText,
      });
    }
  }

  return result;
}
