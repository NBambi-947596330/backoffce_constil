import { PDFArray, PDFDocument, PDFName, PDFString, StandardFonts, rgb } from "https://esm.sh/pdf-lib@1.17.1";
import { classifyProviderOutcome, stripDangerousHtml } from "./emailAutomationCore.ts";

const MM_TO_PT = 72 / 25.4;

export interface PdfSignaturePlacement {
  pageIndex: number;
  pageWidthMm: number;
  pageHeightMm: number;
  clientBoxXMm: number;
  clientBoxWidthMm: number;
  clientBoxBottomYMm: number;
  clientBoxMaxHeightMm: number;
  labelXMm: number;
  labelYMm: number;
  dateXMm: number;
  dateYMm: number;
  signerNamePrinted?: string;
}

export function generateSigningTokenHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export async function computeEstimateVersionHash(snapshot: unknown): Promise<string> {
  return await sha256Hex(stableStringify(snapshot || {}));
}

export class SigningSendValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function isAllowedPublicHttpsOrigin(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return parsed.origin === trimmed;
  } catch {
    return false;
  }
}

/**
 * Resolves the configured public HTTPS application origin strictly from APP_BASE_URL / ALLOWED_APP_ORIGINS.
 * Fails closed (throws SigningSendValidationError 500) if APP_BASE_URL is missing or invalid.
 * Ignores arbitrary request Origin headers, localhost URLs, and non-HTTPS origins.
 */
export function resolveAppOrigin(
  explicitOrigin?: unknown,
  _req?: Request,
  envBaseUrl?: string,
  envAllowedOrigins?: string,
): string {
  if (!isAllowedPublicHttpsOrigin(envBaseUrl)) {
    throw new SigningSendValidationError(
      "APP_BASE_URL must be configured as a valid public HTTPS origin.",
      500,
    );
  }
  const primaryOrigin = envBaseUrl.trim().replace(/\/+$/, "");
  const allowlist = new Set<string>([primaryOrigin]);
  if (typeof envAllowedOrigins === "string" && envAllowedOrigins.trim()) {
    for (const part of envAllowedOrigins.split(",")) {
      if (isAllowedPublicHttpsOrigin(part)) {
        allowlist.add(part.trim().replace(/\/+$/, ""));
      }
    }
  }
  if (isAllowedPublicHttpsOrigin(explicitOrigin)) {
    const normalized = explicitOrigin.trim().replace(/\/+$/, "");
    if (allowlist.has(normalized)) {
      return normalized;
    }
  }
  return primaryOrigin;
}

export function buildSigningUrl(appOrigin: string, rawToken: string): string {
  const cleanOrigin = resolveAppOrigin(appOrigin, undefined, appOrigin);
  return `${cleanOrigin}/?sign_token=${encodeURIComponent(rawToken)}`;
}

export function buildImmutableSentPdfPath(
  ownerUserId: string,
  signingRequestId: string,
  sentPdfSha256: string,
): string {
  return `sent/${ownerUserId}/${signingRequestId}/original_${sentPdfSha256.slice(0, 12)}.pdf`;
}

export function buildImmutableSignedPdfPath(
  ownerUserId: string,
  signingRequestId: string,
  executionToken: string,
): string {
  return `signed/${ownerUserId}/${signingRequestId}/signed_${executionToken}.pdf`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(rawBase64: string): Uint8Array {
  const clean = String(rawBase64 || "").replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function fitPdfBoxDimensions(params: {
  imageWidth: number;
  imageHeight: number;
  maxWidthPt: number;
  maxHeightPt: number;
  boxXPt: number;
  boxBottomPt: number;
}): { x: number; y: number; width: number; height: number } {
  const safeW = Math.max(1, params.imageWidth);
  const safeH = Math.max(1, params.imageHeight);
  const ratio = Math.min(params.maxWidthPt / safeW, params.maxHeightPt / safeH);
  const width = safeW * ratio;
  const height = safeH * ratio;
  const x = params.boxXPt + (params.maxWidthPt - width) / 2;
  const y = params.boxBottomPt;
  return { x, y, width, height };
}

/**
 * Adds a clickable URI annotation + visible CTA line onto the last page of an existing PDF
 * when a caller submits a PDF that did not already embed the signing link.
 */
export async function appendSigningLinkToPdf(pdfBytes: Uint8Array, signingUrl: string): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    return await pdfDoc.save();
  }
  const lastPage = pages[pages.length - 1];
  const { width } = lastPage.getSize();
  const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const boxWidth = Math.min(260, width - 80);
  const boxHeight = 24;
  const boxX = Math.max(40, width - 40 - boxWidth);
  const boxY = 48;

  lastPage.drawRectangle({
    x: boxX,
    y: boxY,
    width: boxWidth,
    height: boxHeight,
    color: rgb(0.94, 0.96, 1),
    borderColor: rgb(0.27, 0.54, 1),
    borderWidth: 1,
  });

  const label = "Review and Sign Estimate Online";
  lastPage.drawText(label, {
    x: boxX + 12,
    y: boxY + 8,
    size: 10,
    font,
    color: rgb(0.11, 0.34, 0.78),
  });

  lastPage.drawText(`Signing Link: ${signingUrl}`, {
    x: 40,
    y: boxY - 12,
    size: 7.5,
    font: regularFont,
    color: rgb(0.39, 0.45, 0.55),
    maxWidth: width - 80,
  });

  const linkAnnotation = pdfDoc.context.obj({
    Type: "Annot",
    Subtype: "Link",
    Rect: [boxX, boxY, boxX + boxWidth, boxY + boxHeight],
    Border: [0, 0, 0],
    A: {
      Type: "Action",
      S: "URI",
      URI: PDFString.of(signingUrl),
    },
  });
  const linkRef = pdfDoc.context.register(linkAnnotation);
  const existingAnnots = lastPage.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (existingAnnots) {
    existingAnnots.push(linkRef);
  } else {
    lastPage.node.set(PDFName.of("Annots"), pdfDoc.context.obj([linkRef]));
  }

  return await pdfDoc.save({ useObjectStreams: false });
}

/**
 * Stamps the customer's signature image, printed name, and signing date/timestamp
 * onto the exact original sent PDF bytes without altering pricing, scope, or contractor signature.
 */
export async function stampClientSignatureOnPdf(params: {
  originalPdfBytes: Uint8Array;
  signatureImageBytes: Uint8Array;
  signatureMimeType?: string;
  signerName: string;
  signedAtIso: string;
  signatureDateText: string;
  signaturePlacement?: PdfSignaturePlacement | null;
  requestId: string;
}): Promise<{ signedPdfBytes: Uint8Array; signedPdfSha256: string }> {
  const pdfDoc = await PDFDocument.load(params.originalPdfBytes);
  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    throw new Error("Original estimate PDF contains no pages.");
  }

  const mime = String(params.signatureMimeType || "image/png").toLowerCase();
  const isJpeg = mime.includes("jpeg") || mime.includes("jpg");
  const embeddedImg = isJpeg
    ? await pdfDoc.embedJpg(params.signatureImageBytes)
    : await pdfDoc.embedPng(params.signatureImageBytes);

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const placement = params.signaturePlacement;
  const targetPageIndex =
    placement && typeof placement.pageIndex === "number" && placement.pageIndex >= 0 && placement.pageIndex < pages.length
      ? placement.pageIndex
      : pages.length - 1;
  const page = pages[targetPageIndex];
  const { width: pageWidthPt, height: pageHeightPt } = page.getSize();

  const auditLine = `E-Signed by ${params.signerName} • ${params.signedAtIso} • Ref ${params.requestId.slice(0, 8)}`;

  if (
    placement &&
    typeof placement.clientBoxXMm === "number" &&
    typeof placement.clientBoxBottomYMm === "number" &&
    typeof placement.clientBoxWidthMm === "number" &&
    typeof placement.clientBoxMaxHeightMm === "number"
  ) {
    const boxXPt = placement.clientBoxXMm * MM_TO_PT;
    const maxWidthPt = placement.clientBoxWidthMm * MM_TO_PT;
    const maxHeightPt = placement.clientBoxMaxHeightMm * MM_TO_PT;
    const boxBottomPt = pageHeightPt - placement.clientBoxBottomYMm * MM_TO_PT;

    // Clear previous placeholder dashes/whitespace cleanly in the client signature box area
    page.drawRectangle({
      x: boxXPt - 2,
      y: boxBottomPt - 1,
      width: maxWidthPt + 4,
      height: maxHeightPt + 2,
      color: rgb(1, 1, 1),
    });

    const box = fitPdfBoxDimensions({
      imageWidth: embeddedImg.width,
      imageHeight: embeddedImg.height,
      maxWidthPt,
      maxHeightPt,
      boxXPt,
      boxBottomPt,
    });

    page.drawImage(embeddedImg, {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
    });

    // Replace blank Date of Signature line with actual signing date
    if (typeof placement.dateXMm === "number" && typeof placement.dateYMm === "number") {
      const dateXPt = placement.dateXMm * MM_TO_PT;
      const dateYPt = pageHeightPt - placement.dateYMm * MM_TO_PT;
      page.drawRectangle({
        x: dateXPt - 2,
        y: dateYPt - 4,
        width: 215,
        height: 14,
        color: rgb(1, 1, 1),
      });
      page.drawText(`Date of Signature: ${params.signatureDateText}`, {
        x: dateXPt,
        y: dateYPt,
        size: 10.5,
        font: regularFont,
        color: rgb(0.28, 0.33, 0.41),
      });
      page.drawText(auditLine, {
        x: dateXPt,
        y: dateYPt - 11,
        size: 7.5,
        font: regularFont,
        color: rgb(0.09, 0.5, 0.24),
        maxWidth: 225,
      });
    }
  } else {
    // Fallback for PDFs without explicit coordinate metadata: stamp verified signature certificate panel on last page
    const panelWidth = Math.min(250, pageWidthPt - 80);
    const panelHeight = 96;
    const panelX = pageWidthPt - 40 - panelWidth;
    const panelY = 48;

    page.drawRectangle({
      x: panelX,
      y: panelY,
      width: panelWidth,
      height: panelHeight,
      color: rgb(0.98, 0.99, 1),
      borderColor: rgb(0.13, 0.54, 0.31),
      borderWidth: 1,
    });

    page.drawText("CLIENT ELECTRONIC ACCEPTANCE", {
      x: panelX + 10,
      y: panelY + panelHeight - 14,
      size: 8.5,
      font: boldFont,
      color: rgb(0.09, 0.45, 0.22),
    });

    const box = fitPdfBoxDimensions({
      imageWidth: embeddedImg.width,
      imageHeight: embeddedImg.height,
      maxWidthPt: panelWidth - 20,
      maxHeightPt: 40,
      boxXPt: panelX + 10,
      boxBottomPt: panelY + 34,
    });
    page.drawImage(embeddedImg, box);

    page.drawText(`Signed by: ${params.signerName} (${params.signatureDateText})`, {
      x: panelX + 10,
      y: panelY + 20,
      size: 8.5,
      font: boldFont,
      color: rgb(0.12, 0.16, 0.23),
      maxWidth: panelWidth - 20,
    });
    page.drawText(auditLine, {
      x: panelX + 10,
      y: panelY + 9,
      size: 7,
      font: regularFont,
      color: rgb(0.35, 0.41, 0.49),
      maxWidth: panelWidth - 20,
    });
  }

  const signedPdfBytes = await pdfDoc.save();
  const signedPdfSha256 = await sha256Hex(signedPdfBytes);
  return { signedPdfBytes, signedPdfSha256 };
}

export function buildCustomerEstimateEmailHtml(params: {
  bodyText?: string | null;
  signingUrl?: string | null;
  documentUrl?: string | null;
  estimateNumber?: string | null;
  recipientName?: string | null;
  referenceToken?: string | null;
  companyName?: string | null;
}): string {
  const cleanCompany = typeof params.companyName === "string" ? params.companyName.trim() : "";
  const normalizedBodyText = params.bodyText
    ? cleanCompany
      ? String(params.bodyText).replace(/\bCONSTIL Team\b/g, cleanCompany)
      : String(params.bodyText)
    : null;
  const signoffLine = cleanCompany ? `\n\nBest regards,\n${cleanCompany}` : "";
  const safeBody = normalizedBodyText
    ? stripDangerousHtml(normalizedBodyText)
    : params.signingUrl
      ? `Hello${params.recipientName ? ` ${stripDangerousHtml(params.recipientName)}` : ""},\n\nYour estimate${params.estimateNumber ? ` (${stripDangerousHtml(params.estimateNumber)})` : ""} is ready for your review. Click the button below to view your proposal PDF and electronically sign online.${stripDangerousHtml(signoffLine)}`
      : `Hello${params.recipientName ? ` ${stripDangerousHtml(params.recipientName)}` : ""},\n\nYour estimate${params.estimateNumber ? ` (${stripDangerousHtml(params.estimateNumber)})` : ""} is ready for your review.${stripDangerousHtml(signoffLine)}`;

  const signingBlock = params.signingUrl
    ? `
      <div style="text-align: center; margin: 28px 0 18px;">
        <a href="${stripDangerousHtml(params.signingUrl)}" style="background-color: #16a34a; color: #ffffff; padding: 13px 26px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 15px; display: inline-block;">Review &amp; Sign Estimate</a>
      </div>
      <p style="font-size: 12px; color: #64748b; text-align: center; word-break: break-all;">
        If the button does not work, copy and paste this link into your browser:<br />
        <a href="${stripDangerousHtml(params.signingUrl)}" style="color: #2563eb;">${stripDangerousHtml(params.signingUrl)}</a>
      </p>`
    : "";

  const viewPdfBlock = params.documentUrl
    ? `
      <div style="text-align: center; margin: 14px 0;">
        <a href="${stripDangerousHtml(params.documentUrl)}" style="background-color: #448AFF; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 13px; display: inline-block;">View Estimate PDF</a>
      </div>`
    : "";

  const footerNote = params.signingUrl
    ? "Sent securely via CONSTIL Portal. Open the Review &amp; Sign Estimate link above to view your proposal PDF and sign online."
    : "Sent securely via CONSTIL Portal.";

  const refBlock = params.referenceToken
    ? `<p style="font-size: 10px; color: #94a3b8; text-align: center; margin-top: 6px;">Ref: CONSTIL-REF-${stripDangerousHtml(params.referenceToken)}</p>`
    : "";

  return `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; background-color: #ffffff;">
      <div style="white-space: pre-wrap; font-size: 14px; color: #1e293b;">${safeBody}</div>
      ${signingBlock}
      ${viewPdfBlock}
      <hr style="border: 0; border-top: 1px solid #edf2f7; margin: 20px 0;" />
      <p style="font-size: 11px; color: #718096; text-align: center;">${footerNote}</p>
      ${refBlock}
    </div>`;
}

export function buildOwnerSignedNotificationHtml(params: {
  estimateTitle: string;
  projectId?: string | null;
  recipientEmail: string;
  signerName: string;
  signedAtIso: string;
  portalUrl: string;
  totalAmount?: number | null;
  currencySymbol?: string | null;
}): string {
  const safeTitle = stripDangerousHtml(params.estimateTitle || "Estimate");
  const safeProject = params.projectId ? stripDangerousHtml(params.projectId) : "";
  const safeSigner = stripDangerousHtml(params.signerName || "Client");
  const safeRecipient = stripDangerousHtml(params.recipientEmail || "");
  const safePortalUrl = stripDangerousHtml(params.portalUrl);
  const curr = stripDangerousHtml(params.currencySymbol || "$");
  const totalRow =
    typeof params.totalAmount === "number" && Number.isFinite(params.totalAmount)
      ? `<tr><td style="padding: 6px 0; color: #64748b;">Total Value</td><td style="padding: 6px 0; font-weight: 600; color: #0f172a;">${curr}${params.totalAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td></tr>`
      : "";

  return `
    <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
      <div style="background-color: #0f172a; color: #ffffff; padding: 20px 24px;">
        <h2 style="margin: 0; font-size: 18px;">Estimate Signed by Customer</h2>
        <p style="margin: 4px 0 0; font-size: 13px; color: #cbd5e1;">${safeTitle}${safeProject ? ` (${safeProject})` : ""}</p>
      </div>
      <div style="padding: 24px; line-height: 1.6;">
        <p style="margin-top: 0;">Your customer <strong>${safeSigner}</strong> has reviewed, accepted, and electronically signed this estimate. The finalized signed PDF is attached to this email and also saved in Signed Estimates in your CONSTIL portal.</p>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px; margin: 16px 0;">
          <tr><td style="padding: 6px 0; color: #64748b;">Signed By</td><td style="padding: 6px 0; font-weight: 600; color: #0f172a;">${safeSigner}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Customer Email</td><td style="padding: 6px 0; color: #0f172a;">${safeRecipient}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Signed At (UTC)</td><td style="padding: 6px 0; color: #0f172a;">${stripDangerousHtml(params.signedAtIso)}</td></tr>
          ${totalRow}
        </table>
        <div style="text-align: center; margin: 26px 0 12px;">
          <a href="${safePortalUrl}" style="background-color: #448AFF; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">View Signed Estimate in CONSTIL</a>
        </div>
        <p style="font-size: 12px; color: #64748b; text-align: center; word-break: break-all;">
          Portal Link: <a href="${safePortalUrl}" style="color: #2563eb;">${safePortalUrl}</a>
        </p>
      </div>
    </div>`;
}

/**
 * Looks up the owner's registered CONSTIL account email strictly server-side from Supabase Auth.
 * Never accepts an override email address from client/browser requests.
 */
export async function lookupRegisteredOwnerEmail(supabaseAdmin: any, ownerUserId: string): Promise<string | null> {
  if (!ownerUserId) return null;
  try {
    if (supabaseAdmin?.auth?.admin?.getUserById) {
      const { data, error } = await supabaseAdmin.auth.admin.getUserById(ownerUserId);
      const email = data?.user?.email;
      if (!error && typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        return email.trim();
      }
    }
  } catch {
    // Fall through cleanly
  }
  return null;
}

export async function dispatchOwnerNotificationRecord(params: {
  supabase: any;
  notification: {
    id: string;
    signing_request_id: string;
    owner_user_id: string;
    execution_token: string;
    attempt_count: number;
    max_attempts: number;
    signed_pdf_bucket: string;
    signed_pdf_path: string;
    portal_path: string;
  };
  signingRequest?: {
    estimate_title?: string | null;
    project_id?: string | null;
    recipient_email?: string | null;
    signer_name?: string | null;
    signed_at?: string | null;
    total_amount?: number | null;
    currency_symbol?: string | null;
    signed_pdf_sha256?: string | null;
  } | null;
  sendGridApiKey: string;
  appOrigin: string;
}): Promise<{ outcome: "sent" | "retry" | "ambiguous" | "failed"; messageId?: string; reason?: string }> {
  const { supabase, notification, sendGridApiKey, appOrigin } = params;

  const finalize = async (
    outcome: "sent" | "retry" | "ambiguous" | "failed",
    messageId: string | null,
    error: string | null,
  ) => {
    const backoffMinutes = Math.min(60, 2 ** Math.min(5, Number(notification.attempt_count || 0) + 1));
    const nextRetryAt = outcome === "retry" ? new Date(Date.now() + backoffMinutes * 60_000).toISOString() : null;
    await supabase.rpc("finalize_owner_signature_notification_atomic", {
      p_notification_id: notification.id,
      p_execution_token: notification.execution_token,
      p_outcome: outcome,
      p_provider_message_id: messageId,
      p_error: error,
      p_next_retry_at: nextRetryAt,
    });
  };

  if (!sendGridApiKey) {
    const reason = "SENDGRID_API_KEY is not configured on server.";
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }

  let reqRow = params.signingRequest || null;
  if (!reqRow) {
    const { data } = await supabase
      .from("estimate_signing_requests")
      .select("estimate_title, project_id, recipient_email, signer_name, signed_at, total_amount, currency_symbol, signed_pdf_sha256")
      .eq("id", notification.signing_request_id)
      .maybeSingle();
    reqRow = data || null;
  }

  const ownerEmail = await lookupRegisteredOwnerEmail(supabase, notification.owner_user_id);
  if (!ownerEmail) {
    const reason = "Could not resolve registered account email for estimate owner.";
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }

  if (!notification.signed_pdf_path) {
    const reason = "Signed PDF path is missing for this notification record.";
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }

  if (!isAllowedPublicHttpsOrigin(appOrigin)) {
    const reason = "APP_BASE_URL must be configured as a valid public HTTPS origin.";
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }

  const signedBucket = notification.signed_pdf_bucket || "estimate-documents";
  const { data: signedBlob, error: dlErr } = await supabase.storage
    .from(signedBucket)
    .download(notification.signed_pdf_path);
  if (dlErr || !signedBlob) {
    const reason = `Could not load finalized signed PDF for email attachment: ${dlErr?.message || "missing file"}`;
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }
  const signedBytes = new Uint8Array(await signedBlob.arrayBuffer());
  if (
    signedBytes.length < 16 ||
    signedBytes[0] !== 0x25 ||
    signedBytes[1] !== 0x50 ||
    signedBytes[2] !== 0x44 ||
    signedBytes[3] !== 0x46
  ) {
    const reason = "Finalized signed PDF attachment payload is invalid.";
    await finalize("retry", null, reason);
    return { outcome: "retry", reason };
  }
  const expectedSignedSha = String(reqRow?.signed_pdf_sha256 || "").trim().toLowerCase();
  if (expectedSignedSha) {
    const actualSignedSha = await sha256Hex(signedBytes);
    if (actualSignedSha !== expectedSignedSha) {
      const reason = "Finalized signed PDF checksum verification failed before owner email.";
      await finalize("retry", null, reason);
      return { outcome: "retry", reason };
    }
  }
  const signedPdfBase64 = bytesToBase64(signedBytes);

  const rawTitle = String(reqRow?.estimate_title || "").trim();
  const rawProject = String(reqRow?.project_id || "").trim();
  const estimateLabel =
    rawTitle && rawProject && !rawTitle.toLowerCase().includes(rawProject.toLowerCase())
      ? `${rawProject} — ${rawTitle}`
      : rawTitle || rawProject || "Estimate";
  const safeFileStem =
    String(rawProject || rawTitle || "Estimate")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 60) || "Estimate";

  const estimateTitle = reqRow?.estimate_title || reqRow?.project_id || "Estimate";
  const resolvedBase = resolveAppOrigin(appOrigin, undefined, appOrigin);
  const portalUrl = `${resolvedBase}${notification.portal_path.startsWith("/") ? notification.portal_path : `/${notification.portal_path}`}`;

  const sgPayload = {
    personalizations: [
      {
        to: [{ email: ownerEmail }],
        custom_args: {
          owner_notification_id: notification.id,
          signing_request_id: notification.signing_request_id,
          user_id: notification.owner_user_id,
          entity_type: "estimate_owner_signed_notification",
        },
      },
    ],
    from: { email: "support@constil.com", name: "CONSTIL Portal" },
    subject: `Signed Estimate – ${estimateLabel}`,
    content: [
      {
        type: "text/html",
        value: buildOwnerSignedNotificationHtml({
          estimateTitle,
          projectId: reqRow?.project_id,
          recipientEmail: reqRow?.recipient_email || "",
          signerName: reqRow?.signer_name || "Customer",
          signedAtIso: reqRow?.signed_at || new Date().toISOString(),
          portalUrl,
          totalAmount: reqRow?.total_amount ?? null,
          currencySymbol: reqRow?.currency_symbol || "$",
        }),
      },
    ],
    attachments: [
      {
        content: signedPdfBase64,
        filename: `Signed_${safeFileStem}.pdf`,
        type: "application/pdf",
        disposition: "attachment",
      },
    ],
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sendGridApiKey}`,
      },
      body: JSON.stringify(sgPayload),
    });
    const text = await res.text();
    const outcome = classifyProviderOutcome({
      provider: "sendgrid",
      httpStatus: res.status,
      responseBody: text,
      responseHeaders: {
        "x-message-id": res.headers.get("x-message-id") || undefined,
      },
    });

    if (outcome.kind === "accepted") {
      await finalize("sent", outcome.messageId || null, null);
      return { outcome: "sent", messageId: outcome.messageId };
    }
    if (outcome.kind === "ambiguous") {
      await finalize("ambiguous", null, outcome.reason);
      return { outcome: "ambiguous", reason: outcome.reason };
    }
    const nextKind = outcome.retryable ? "retry" : "failed";
    await finalize(nextKind, null, outcome.reason);
    return { outcome: nextKind, reason: outcome.reason };
  } catch (err) {
    const outcome = classifyProviderOutcome({
      provider: "sendgrid",
      timedOut: (err as Error)?.name === "AbortError",
      networkAbortAfterWrite: true,
    });
    await finalize("ambiguous", null, outcome.reason);
    return { outcome: "ambiguous", reason: outcome.reason };
  } finally {
    clearTimeout(timeout);
  }
}

export async function processDueOwnerSignatureNotifications(params: {
  supabase: any;
  sendGridApiKey: string;
  appOrigin: string;
  workerId?: string;
  notificationId?: string | null;
  limit?: number;
}) {
  const { data: claimedRows, error: claimErr } = await params.supabase.rpc(
    "claim_owner_signature_notification_atomic",
    {
      p_notification_id: params.notificationId || null,
      p_worker_id: params.workerId || `esign-worker-${crypto.randomUUID().slice(0, 8)}`,
      p_limit: params.limit ?? 10,
    },
  );
  if (claimErr) {
    throw new Error(`Failed claiming owner notifications: ${claimErr.message}`);
  }

  const rows = Array.isArray(claimedRows) ? claimedRows : claimedRows ? [claimedRows] : [];
  const results = [];
  for (const row of rows) {
    if (!row?.id || !row?.execution_token) continue;
    const res = await dispatchOwnerNotificationRecord({
      supabase: params.supabase,
      notification: row,
      sendGridApiKey: params.sendGridApiKey,
      appOrigin: params.appOrigin,
    });
    results.push({ id: row.id, signing_request_id: row.signing_request_id, ...res });
  }
  return results;
}

export async function createServerSigningSession(params: {
  supabase: any;
  ownerUserId: string;
  estimateId?: string | null;
  aiEstimateId?: string | null;
  estimatePageId?: string | null;
  recipientEmail: string;
  recipientName?: string | null;
  estimateTitle?: string | null;
  projectId?: string | null;
  totalAmount?: number | null;
  currencySymbol?: string | null;
  reviewSnapshot?: Record<string, unknown> | null;
  signaturePlacement?: PdfSignaturePlacement | null;
  sendChannel: string;
  appOrigin: string;
  revokePriorPending?: boolean;
}) {
  const rawToken = generateSigningTokenHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const versionHash = await computeEstimateVersionHash({
    estimateId: params.estimateId || null,
    aiEstimateId: params.aiEstimateId || null,
    estimatePageId: params.estimatePageId || null,
    totalAmount: params.totalAmount ?? null,
    reviewSnapshot: params.reviewSnapshot || {},
  });

  if (params.revokePriorPending && (params.estimatePageId || params.estimateId)) {
    let revokeQ = params.supabase
      .from("estimate_signing_requests")
      .update({ status: "revoked", revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("owner_user_id", params.ownerUserId)
      .eq("recipient_email", params.recipientEmail.trim().toLowerCase())
      .eq("status", "pending");

    if (params.estimatePageId) {
      revokeQ = revokeQ.eq("estimate_page_id", params.estimatePageId);
    } else if (params.estimateId) {
      revokeQ = revokeQ.eq("estimate_id", params.estimateId);
    }
    await revokeQ;
  }

  const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  const { data: inserted, error: insertErr } = await params.supabase
    .from("estimate_signing_requests")
    .insert({
      owner_user_id: params.ownerUserId,
      estimate_id: params.estimateId || null,
      ai_estimate_id: params.aiEstimateId || null,
      estimate_page_id: params.estimatePageId || null,
      token_hash: tokenHash,
      status: "pending",
      recipient_email: params.recipientEmail.trim().toLowerCase(),
      recipient_name: params.recipientName ? String(params.recipientName).trim().slice(0, 120) : null,
      estimate_title: params.estimateTitle ? String(params.estimateTitle).trim().slice(0, 200) : null,
      project_id: params.projectId ? String(params.projectId).trim().slice(0, 100) : null,
      total_amount: typeof params.totalAmount === "number" && Number.isFinite(params.totalAmount) ? params.totalAmount : null,
      currency_symbol: params.currencySymbol ? String(params.currencySymbol).slice(0, 8) : "$",
      estimate_version_hash: versionHash,
      sent_pdf_bucket: "estimate-documents",
      signature_placement: params.signaturePlacement || null,
      review_snapshot: params.reviewSnapshot || {},
      send_channel: params.sendChannel,
      expires_at: expiresAt,
    })
    .select("id, expires_at, estimate_version_hash")
    .single();

  if (insertErr || !inserted?.id) {
    throw new Error(`Failed creating signing request: ${insertErr?.message || "unknown error"}`);
  }

  const signingUrl = buildSigningUrl(params.appOrigin, rawToken);
  return {
    signingRequestId: inserted.id as string,
    rawToken,
    signingUrl,
    expiresAt: inserted.expires_at as string,
    estimateVersionHash: inserted.estimate_version_hash as string,
  };
}

/**
 * Verifies an already-finalized signing session OR creates + persists an immutable sent PDF snapshot.
 * Fails closed on any ownership, recipient, linkage, URL, token-hash, or PDF-hash mismatch or upload error.
 */
export async function prepareVerifiedSigningSend(params: {
  supabase: any;
  ownerUserId: string;
  sendChannel: string;
  recipientEmail: string;
  recipientName?: string | null;
  estimateId?: string | null;
  aiEstimateId?: string | null;
  estimatePageId?: string | null;
  estimateTitle?: string | null;
  projectId?: string | null;
  totalAmount?: number | null;
  currencySymbol?: string | null;
  documentUrl?: string | null;
  reviewSnapshot?: Record<string, unknown> | null;
  signaturePlacement?: PdfSignaturePlacement | null;
  suppliedSigningRequestId?: string | null;
  suppliedSigningUrl?: string | null;
  suppliedPdfBase64?: string | null;
  suppliedPdfSha256?: string | null;
  appOrigin: string;
}): Promise<{
  signingRequestId: string;
  signingUrl: string;
  pdfBase64: string;
  sentPdfSha256: string;
  reusedSession: boolean;
}> {
  const cleanEmail = String(params.recipientEmail || "").trim().toLowerCase();
  if (!cleanEmail) {
    throw new SigningSendValidationError("Recipient email is required for e-signing send.", 400);
  }

  const normalizeOptionalB64 = (raw?: string | null): string | null => {
    if (typeof raw !== "string") return null;
    const stripped = raw.replace(/^data:[^;]+;base64,/, "").trim();
    return stripped.length > 0 ? stripped : null;
  };

  const hasValidPdfHeader = (bytes: Uint8Array): boolean =>
    bytes.length >= 16 &&
    bytes.length <= 25 * 1024 * 1024 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46;

  // Branch A: Caller supplied signing_request_id — verify EVERY bound invariant strictly
  if (params.suppliedSigningRequestId) {
    const reqId = String(params.suppliedSigningRequestId).trim();
    const { data: row, error: fetchErr } = await params.supabase
      .from("estimate_signing_requests")
      .select(
        "id, owner_user_id, status, expires_at, recipient_email, estimate_id, ai_estimate_id, estimate_page_id, token_hash, sent_pdf_bucket, sent_pdf_path, sent_pdf_sha256",
      )
      .eq("id", reqId)
      .eq("owner_user_id", params.ownerUserId)
      .maybeSingle();

    if (fetchErr || !row) {
      throw new SigningSendValidationError("Signing session not found or not owned by authenticated user.", 404);
    }
    if (row.status !== "pending") {
      throw new SigningSendValidationError(`Cannot send signing link in status '${row.status}'.`, 409);
    }
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
      throw new SigningSendValidationError("Signing session has expired before email dispatch.", 409);
    }
    if (String(row.recipient_email || "").trim().toLowerCase() !== cleanEmail) {
      throw new SigningSendValidationError("Signing session recipient does not match email recipient.", 400);
    }
    if (params.estimateId && row.estimate_id && row.estimate_id !== params.estimateId) {
      throw new SigningSendValidationError("Signing session estimate_id mismatch.", 400);
    }
    if (params.aiEstimateId && row.ai_estimate_id && row.ai_estimate_id !== params.aiEstimateId) {
      throw new SigningSendValidationError("Signing session ai_estimate_id mismatch.", 400);
    }
    if (params.estimatePageId && row.estimate_page_id !== params.estimatePageId) {
      throw new SigningSendValidationError("Signing session estimate_page_id mismatch.", 400);
    }
    if (!row.sent_pdf_path || !row.sent_pdf_sha256) {
      throw new SigningSendValidationError("Sent PDF snapshot is not persisted for this signing session.", 409);
    }

    const suppliedUrl = String(params.suppliedSigningUrl || "").trim();
    if (!suppliedUrl) {
      throw new SigningSendValidationError("signing_url is required when supplying signing_request_id.", 400);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(suppliedUrl);
    } catch {
      throw new SigningSendValidationError("Invalid signing_url format.", 400);
    }
    const isRootSigningPath = parsedUrl.pathname === "/" && parsedUrl.searchParams.has("sign_token");
    const isLegacySigningPath = parsedUrl.pathname === "/sign-estimate" && parsedUrl.searchParams.has("token");
    if (parsedUrl.origin !== params.appOrigin || (!isRootSigningPath && !isLegacySigningPath)) {
      throw new SigningSendValidationError("signing_url origin does not match allowlisted CONSTIL host.", 400);
    }
    const urlToken =
      (isRootSigningPath ? parsedUrl.searchParams.get("sign_token") : parsedUrl.searchParams.get("token")) || "";
    if (!urlToken || (await sha256Hex(urlToken)) !== row.token_hash) {
      throw new SigningSendValidationError("signing_url token does not match signing session token hash.", 400);
    }

    const b64Input = normalizeOptionalB64(params.suppliedPdfBase64);
    let verifiedPdfBase64: string;
    if (b64Input) {
      const bytes = base64ToBytes(b64Input);
      if (!hasValidPdfHeader(bytes)) {
        throw new SigningSendValidationError("Attached PDF payload is invalid.", 400);
      }
      const actualSha = await sha256Hex(bytes);
      if (actualSha !== row.sent_pdf_sha256 || (params.suppliedPdfSha256 && params.suppliedPdfSha256 !== actualSha)) {
        throw new SigningSendValidationError("Attached PDF hash does not match saved sent PDF snapshot.", 409);
      }
      verifiedPdfBase64 = b64Input;
    } else {
      const { data: dlBlob, error: dlErr } = await params.supabase.storage
        .from(row.sent_pdf_bucket || "estimate-documents")
        .download(row.sent_pdf_path);
      if (dlErr || !dlBlob) {
        throw new SigningSendValidationError("Saved sent PDF snapshot could not be read from private storage.", 500);
      }
      const bytes = new Uint8Array(await dlBlob.arrayBuffer());
      const actualSha = await sha256Hex(bytes);
      if (actualSha !== row.sent_pdf_sha256) {
        throw new SigningSendValidationError("Saved sent PDF checksum verification failed.", 500);
      }
      verifiedPdfBase64 = bytesToBase64(bytes);
    }

    const { error: chUpdErr } = await params.supabase
      .from("estimate_signing_requests")
      .update({ send_channel: params.sendChannel, updated_at: new Date().toISOString() })
      .eq("id", reqId)
      .eq("owner_user_id", params.ownerUserId);
    if (chUpdErr) {
      throw new SigningSendValidationError(`Failed updating signing request channel: ${chUpdErr.message}`, 500);
    }

    return {
      signingRequestId: reqId,
      signingUrl: suppliedUrl,
      pdfBase64: verifiedPdfBase64,
      sentPdfSha256: row.sent_pdf_sha256,
      reusedSession: true,
    };
  }

  // Branch B: Direct call without signing_request_id — require PDF bytes, create session, stamp & store snapshot atomically
  let rawBytes: Uint8Array | null = null;
  const directB64 = normalizeOptionalB64(params.suppliedPdfBase64);
  if (directB64) {
    rawBytes = base64ToBytes(directB64);
  } else if (params.documentUrl && /^https:\/\//i.test(String(params.documentUrl).trim())) {
    const fetchRes = await fetch(String(params.documentUrl).trim());
    if (!fetchRes.ok) {
      throw new SigningSendValidationError(`Could not download estimate PDF for signing snapshot (HTTP ${fetchRes.status}).`, 502);
    }
    rawBytes = new Uint8Array(await fetchRes.arrayBuffer());
  }

  if (!rawBytes || !hasValidPdfHeader(rawBytes)) {
    throw new SigningSendValidationError("A valid estimate PDF is required before creating and sending a signing link.", 400);
  }

  const created = await createServerSigningSession({
    supabase: params.supabase,
    ownerUserId: params.ownerUserId,
    estimateId: params.estimateId || null,
    aiEstimateId: params.aiEstimateId || null,
    estimatePageId: params.estimatePageId || null,
    recipientEmail: cleanEmail,
    recipientName: params.recipientName || null,
    estimateTitle: params.estimateTitle || null,
    projectId: params.projectId || null,
    totalAmount: params.totalAmount ?? null,
    currencySymbol: params.currencySymbol || "$",
    reviewSnapshot: params.reviewSnapshot || {},
    signaturePlacement: params.signaturePlacement || null,
    sendChannel: params.sendChannel,
    appOrigin: params.appOrigin,
    revokePriorPending: false,
  });

  try {
    // Store the original generated/uploaded PDF unmodified in private storage (no signing link injected inside PDF)
    const sentBytes = rawBytes;
    const sentPdfSha = await sha256Hex(sentBytes);
    const sentPdfPath = buildImmutableSentPdfPath(params.ownerUserId, created.signingRequestId, sentPdfSha);

    const { error: upErr } = await params.supabase.storage
      .from("estimate-documents")
      .upload(sentPdfPath, sentBytes, { contentType: "application/pdf", upsert: false });
    if (upErr) {
      throw new SigningSendValidationError(`Failed saving immutable sent PDF snapshot: ${upErr.message}`, 500);
    }

    const { error: updErr } = await params.supabase
      .from("estimate_signing_requests")
      .update({
        sent_pdf_bucket: "estimate-documents",
        sent_pdf_path: sentPdfPath,
        sent_pdf_sha256: sentPdfSha,
        updated_at: new Date().toISOString(),
      })
      .eq("id", created.signingRequestId)
      .eq("owner_user_id", params.ownerUserId)
      .is("sent_pdf_path", null);
    if (updErr) {
      throw new SigningSendValidationError(`Failed committing sent PDF metadata: ${updErr.message}`, 500);
    }

    return {
      signingRequestId: created.signingRequestId,
      signingUrl: created.signingUrl,
      pdfBase64: bytesToBase64(sentBytes),
      sentPdfSha256: sentPdfSha,
      reusedSession: false,
    };
  } catch (err) {
    await params.supabase
      .from("estimate_signing_requests")
      .update({ status: "revoked", revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", created.signingRequestId)
      .eq("owner_user_id", params.ownerUserId);
    throw err;
  }
}
