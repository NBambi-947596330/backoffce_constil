import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { constantTimeEqualHex } from "./emailAutomationCore.ts";
import {
  base64ToBytes,
  buildImmutableSentPdfPath,
  buildImmutableSignedPdfPath,
  createServerSigningSession,
  dispatchOwnerNotificationRecord,
  processDueOwnerSignatureNotifications,
  resolveAppOrigin,
  sha256Hex,
  stampClientSignatureOnPdf,
} from "./estimateSigningCore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const pdfResponse = (bytes: Uint8Array, filename: string, attachment = false) =>
  new Response(bytes, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/pdf",
      "Content-Disposition": `${attachment ? "attachment" : "inline"}; filename="${filename.replace(/[^a-zA-Z0-9_.-]/g, "_")}"`,
      "Cache-Control": "no-store",
    },
  });

function sanitizeScopeSegment(raw: unknown): string {
  return String(raw || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
}

function detectImageSignatureFormat(bytes: Uint8Array, declaredMime?: string): { mime: string; ext: string } | null {
  if (bytes.length < 8 || bytes.length > 5 * 1024 * 1024) return null;
  // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  // JPEG magic bytes: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (declaredMime === "image/png") return { mime: "image/png", ext: "png" };
  if (declaredMime === "image/jpeg" || declaredMime === "image/jpg") return { mime: "image/jpeg", ext: "jpg" };
  return null;
}

function isValidPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || bytes.length > 25 * 1024 * 1024) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
}

async function authenticateOwner(req: Request, serviceClient: any) {
  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  const {
    data: { user },
    error,
  } = await serviceClient.auth.getUser(token);
  if (error || !user) return null;
  return user;
}

async function verifyOwnerSigningTarget(
  serviceClient: any,
  ownerUserId: string,
  target: { estimateId?: string | null; aiEstimateId?: string | null; estimatePageId?: string | null },
): Promise<{ status: number; error: string } | null> {
  if (target.estimatePageId) {
    const { data: pageRow, error: pageErr } = await serviceClient
      .from("ai_estimate_results")
      .select("id, ai_estimate_id, ai_estimates!inner(user_id)")
      .eq("id", target.estimatePageId)
      .eq("ai_estimates.user_id", ownerUserId)
      .maybeSingle();
    if (pageErr || !pageRow) {
      return { status: 404, error: "Estimate page not found or forbidden" };
    }
    return null;
  }
  if (target.aiEstimateId) {
    const { data: estRow, error: estErr } = await serviceClient
      .from("ai_estimates")
      .select("id")
      .eq("id", target.aiEstimateId)
      .eq("user_id", ownerUserId)
      .maybeSingle();
    if (estErr || !estRow) {
      return { status: 404, error: "AI estimate not found or forbidden" };
    }
    return null;
  }
  if (target.estimateId) {
    const { data: manRow, error: manErr } = await serviceClient
      .from("estimates")
      .select("id")
      .eq("id", target.estimateId)
      .eq("user_id", ownerUserId)
      .maybeSingle();
    if (manErr || !manRow) {
      return { status: 404, error: "Estimate not found or forbidden" };
    }
    return null;
  }
  return { status: 400, error: "estimate_id, ai_estimate_id, or estimate_page_id is required" };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const sendGridApiKey = Deno.env.get("SENDGRID_API_KEY") || "";
    const cronSecret = Deno.env.get("EMAIL_CRON_SECRET") || Deno.env.get("CRON_SECRET") || "";
    const envOrigin = Deno.env.get("APP_BASE_URL") || undefined;
    const envAllowedOrigins = Deno.env.get("ALLOWED_APP_ORIGINS") || undefined;

    if (!supabaseUrl || !serviceRoleKey) {
      return json({ error: "Server configuration missing" }, 500);
    }

    const serviceClient = createClient(supabaseUrl, serviceRoleKey);
    const url = new URL(req.url);

    let body: Record<string, any> = {};
    if (req.method === "POST") {
      try {
        body = await req.json();
      } catch {
        return json({ error: "Invalid JSON payload" }, 400);
      }
    }

    const action = String(url.searchParams.get("action") || body.action || "").trim();

    // =========================================================================
    // PUBLIC TOKEN-SCOPED ACTIONS (NO ACCOUNT REQUIRED)
    // =========================================================================

    if (action === "review") {
      const token = String(url.searchParams.get("token") || body.token || "").trim();
      if (!token || token.length < 32) {
        return json({ status: "invalid", error: "Invalid or missing signing token." }, 404);
      }
      const tokenHash = await sha256Hex(token);
      const { data: row, error } = await serviceClient
        .from("estimate_signing_requests")
        .select(
          "id, status, estimate_title, project_id, recipient_email, recipient_name, total_amount, currency_symbol, estimate_version_hash, sent_pdf_path, signed_pdf_path, review_snapshot, signer_name, signed_at, completed_at, expires_at",
        )
        .eq("token_hash", tokenHash)
        .maybeSingle();

      if (error || !row) {
        return json({ status: "invalid", error: "Signing link not found." }, 404);
      }

      if (row.status === "completed") {
        return json({
          status: "completed",
          requestId: row.id,
          estimateTitle: row.estimate_title,
          projectId: row.project_id,
          recipientName: row.recipient_name,
          signerName: row.signer_name,
          signedAt: row.signed_at || row.completed_at,
          totalAmount: row.total_amount,
          currencySymbol: row.currency_symbol,
          estimateVersionHash: row.estimate_version_hash,
          hasSignedPdf: Boolean(row.signed_pdf_path),
        });
      }

      if (row.status === "revoked") {
        return json(
          { status: "revoked", requestId: row.id, estimateTitle: row.estimate_title, error: "This signing link was revoked." },
          410,
        );
      }

      const isExpired = row.status === "expired" || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now());
      if (isExpired) {
        if (row.status !== "expired") {
          await serviceClient
            .from("estimate_signing_requests")
            .update({ status: "expired", updated_at: new Date().toISOString() })
            .eq("id", row.id);
        }
        return json(
          {
            status: "expired",
            requestId: row.id,
            estimateTitle: row.estimate_title,
            expiresAt: row.expires_at,
            error: "This signing link has expired.",
          },
          410,
        );
      }

      return json({
        status: row.status,
        requestId: row.id,
        estimateTitle: row.estimate_title,
        projectId: row.project_id,
        recipientName: row.recipient_name,
        recipientEmail: row.recipient_email,
        totalAmount: row.total_amount,
        currencySymbol: row.currency_symbol,
        estimateVersionHash: row.estimate_version_hash,
        expiresAt: row.expires_at,
        hasSentPdf: Boolean(row.sent_pdf_path),
        reviewSnapshot: row.review_snapshot || {},
      });
    }

    if (action === "download-sent-pdf" || action === "download-signed-pdf") {
      const token = String(url.searchParams.get("token") || body.token || "").trim();
      if (!token || token.length < 32) {
        return json({ error: "Invalid signing token" }, 404);
      }
      const tokenHash = await sha256Hex(token);
      const { data: row, error } = await serviceClient
        .from("estimate_signing_requests")
        .select(
          "id, status, project_id, estimate_title, expires_at, sent_pdf_bucket, sent_pdf_path, signed_pdf_bucket, signed_pdf_path",
        )
        .eq("token_hash", tokenHash)
        .maybeSingle();

      if (error || !row) return json({ error: "Signing link not found" }, 404);

      if (action === "download-sent-pdf") {
        if (row.status === "revoked" || row.status === "expired" || new Date(row.expires_at).getTime() <= Date.now()) {
          return json({ error: "Signing link is no longer active" }, 410);
        }
        if (!row.sent_pdf_path) return json({ error: "Sent proposal PDF is not available" }, 404);
        const { data: blob, error: dlErr } = await serviceClient.storage
          .from(row.sent_pdf_bucket || "estimate-documents")
          .download(row.sent_pdf_path);
        if (dlErr || !blob) return json({ error: "Unable to load proposal PDF" }, 500);
        const baseName = String(row.project_id || row.estimate_title || "Estimate").slice(0, 48);
        return pdfResponse(new Uint8Array(await blob.arrayBuffer()), `${baseName}_proposal.pdf`, false);
      }

      if (row.status !== "completed" || !row.signed_pdf_path) {
        return json({ error: "Signed PDF is not available" }, 404);
      }
      const { data: signedBlob, error: signedDlErr } = await serviceClient.storage
        .from(row.signed_pdf_bucket || "estimate-documents")
        .download(row.signed_pdf_path);
      if (signedDlErr || !signedBlob) return json({ error: "Unable to load signed PDF" }, 500);
      const baseName = String(row.project_id || row.estimate_title || "Estimate").slice(0, 48);
      return pdfResponse(new Uint8Array(await signedBlob.arrayBuffer()), `Signed_${baseName}.pdf`, true);
    }

    if (action === "submit-signature") {
      const token = String(body.token || "").trim();
      const signerName = String(body.signerName || "").trim();
      const accepted = body.accepted === true;
      const signatureBase64 = String(body.signatureBase64 || "").trim();
      const declaredMime = typeof body.signatureMimeType === "string" ? body.signatureMimeType.trim().toLowerCase() : undefined;

      if (!token || token.length < 32) {
        return json({ status: "invalid", error: "Invalid signing link." }, 404);
      }
      if (!signerName || !accepted) {
        return json({ error: "Printed name and explicit acceptance are required." }, 400);
      }
      if (!signatureBase64) {
        return json({ error: "Client signature image is required." }, 400);
      }

      let sigBytes: Uint8Array;
      try {
        sigBytes = base64ToBytes(signatureBase64);
      } catch {
        return json({ error: "Invalid signature encoding." }, 400);
      }

      const detectedFormat = detectImageSignatureFormat(sigBytes, declaredMime);
      if (!detectedFormat) {
        return json({ error: "Signature must be a valid PNG or JPEG image under 5 MB." }, 400);
      }

      const tokenHash = await sha256Hex(token);
      const clientIp = req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "";
      const signerIpHash = clientIp ? await sha256Hex(clientIp.split(",")[0].trim()) : null;
      const userAgent = req.headers.get("user-agent") || null;

      const { data: claimData, error: claimErr } = await serviceClient.rpc("claim_estimate_signing_submission_atomic", {
        p_token_hash: tokenHash,
        p_signer_name: signerName,
        p_accepted: accepted,
        p_signer_ip_hash: signerIpHash,
        p_signer_user_agent: userAgent,
      });

      if (claimErr) {
        return json({ error: `Failed claiming signing submission: ${claimErr.message}` }, 500);
      }

      const claim = claimData as Record<string, any>;
      if (!claim || claim.outcome === "invalid_token" || claim.outcome === "not_found") {
        return json({ status: "invalid", error: "Signing link not found." }, 404);
      }
      if (claim.outcome === "validation_failed") {
        return json({ error: claim.message || "Invalid signature submission." }, 400);
      }
      if (claim.outcome === "already_completed") {
        return json(
          {
            status: "completed",
            alreadyCompleted: true,
            requestId: claim.request_id,
            signerName: claim.signer_name,
            signedAt: claim.signed_at,
            error: "This estimate has already been signed.",
          },
          409,
        );
      }
      if (claim.outcome === "expired") {
        return json({ status: "expired", error: "This signing link has expired." }, 410);
      }
      if (claim.outcome === "revoked") {
        return json({ status: "revoked", error: "This signing link has been revoked." }, 410);
      }
      if (claim.outcome === "in_progress") {
        return json({ status: "processing", error: "Submission is already in progress. Please wait." }, 409);
      }

      const requestId = String(claim.request_id);
      const executionToken = String(claim.execution_token);
      const ownerUserId = String(claim.owner_user_id);

      let completedResult: Record<string, any> | null = null;
      let committedSignedPdfSha256 = "";
      try {
        if (!claim.sent_pdf_path) {
          throw new Error("Sent PDF snapshot missing for this signing link.");
        }

        const { data: origBlob, error: origErr } = await serviceClient.storage
          .from(claim.sent_pdf_bucket || "estimate-documents")
          .download(claim.sent_pdf_path);
        if (origErr || !origBlob) {
          throw new Error(`Could not load original sent PDF: ${origErr?.message || "missing file"}`);
        }
        const origBytes = new Uint8Array(await origBlob.arrayBuffer());
        if (claim.sent_pdf_sha256) {
          const actualSha = await sha256Hex(origBytes);
          if (actualSha !== claim.sent_pdf_sha256) {
            throw new Error("Original PDF checksum verification failed.");
          }
        }

        const safeScope = sanitizeScopeSegment(claim.estimate_page_id || claim.ai_estimate_id || claim.estimate_id || requestId);
        const clientSigBucket = "signatures";
        const clientSigPath = `${ownerUserId}/proposal-signatures/${safeScope}/client_esigned_${requestId}_${executionToken}.${detectedFormat.ext}`;

        const { error: sigUpErr } = await serviceClient.storage
          .from(clientSigBucket)
          .upload(clientSigPath, sigBytes, {
            contentType: detectedFormat.mime,
            upsert: false,
          });
        if (sigUpErr) {
          throw new Error(`Failed storing immutable client signature image: ${sigUpErr.message}`);
        }

        const signedAtDate = new Date();
        const signedAtIso = signedAtDate.toISOString();
        const signatureDateText = signedAtDate.toLocaleDateString("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        });

        const { signedPdfBytes, signedPdfSha256 } = await stampClientSignatureOnPdf({
          originalPdfBytes: origBytes,
          signatureImageBytes: sigBytes,
          signatureMimeType: detectedFormat.mime,
          signerName,
          signedAtIso,
          signatureDateText,
          signaturePlacement: claim.signature_placement || null,
          requestId,
        });

        const signedPdfBucket = "estimate-documents";
        committedSignedPdfSha256 = signedPdfSha256;
        const signedPdfPath = buildImmutableSignedPdfPath(ownerUserId, requestId, executionToken);
        const { error: pdfUpErr } = await serviceClient.storage
          .from(signedPdfBucket)
          .upload(signedPdfPath, signedPdfBytes, {
            contentType: "application/pdf",
            upsert: false,
          });
        if (pdfUpErr) {
          throw new Error(`Failed saving immutable signed PDF: ${pdfUpErr.message}`);
        }

        const portalPath = `/?view=signed-estimates&open=${encodeURIComponent(requestId)}`;

        const { data: compData, error: compErr } = await serviceClient.rpc(
          "complete_estimate_signing_submission_atomic",
          {
            p_request_id: requestId,
            p_execution_token: executionToken,
            p_signer_name: signerName,
            p_client_signature_bucket: clientSigBucket,
            p_client_signature_path: clientSigPath,
            p_signed_pdf_bucket: signedPdfBucket,
            p_signed_pdf_path: signedPdfPath,
            p_signed_pdf_sha256: signedPdfSha256,
            p_signature_date_text: signatureDateText,
            p_portal_path: portalPath,
          },
        );
        if (compErr) {
          const code = String((compErr as { code?: string }).code || "");
          if (code === "40001") {
            return json(
              {
                status: "completed",
                alreadyCompleted: true,
                requestId,
                error: "This signing submission was superseded by an already-committed signature.",
              },
              409,
            );
          }
          throw new Error(`Failed committing signature completion: ${compErr.message}`);
        }
        completedResult = compData as Record<string, any>;
        if (completedResult?.outcome === "already_completed") {
          return json(
            {
              status: "completed",
              alreadyCompleted: true,
              requestId,
              signedAt: completedResult.signed_at,
              error: "This estimate has already been signed.",
            },
            409,
          );
        }
      } catch (processingErr) {
        await serviceClient.rpc("release_estimate_signing_claim_atomic", {
          p_request_id: requestId,
          p_execution_token: executionToken,
        });
        return json({ error: (processingErr as Error).message || "Failed completing signature submission." }, 500);
      }

      // Trigger ONE server-side notification ONLY AFTER DB + signed PDF commit
      let notificationOutcome = "queued_retry";
      const notifId = completedResult?.notification_id;
      if (notifId) {
        try {
          const appOrigin = resolveAppOrigin(body.appOrigin, req, envOrigin, envAllowedOrigins);
          const { data: claimedNotifs } = await serviceClient.rpc("claim_owner_signature_notification_atomic", {
            p_notification_id: notifId,
            p_worker_id: `esign-submit-${crypto.randomUUID().slice(0, 8)}`,
            p_limit: 1,
          });
          const notifRow = Array.isArray(claimedNotifs) ? claimedNotifs[0] : claimedNotifs;
          if (notifRow?.id && notifRow?.execution_token) {
            const dispRes = await dispatchOwnerNotificationRecord({
              supabase: serviceClient,
              notification: notifRow,
              signingRequest: {
                estimate_title: claim.estimate_title,
                project_id: claim.project_id,
                recipient_email: claim.recipient_email,
                signer_name: signerName,
                signed_at: String(completedResult?.signed_at || new Date().toISOString()),
                total_amount: claim.total_amount ?? null,
                currency_symbol: claim.currency_symbol || "$",
                signed_pdf_sha256: committedSignedPdfSha256,
              },
              sendGridApiKey,
              appOrigin,
            });
            notificationOutcome = dispRes.outcome;
          }
        } catch (notifErr) {
          console.warn("[estimate-esign] Owner notification left queued for retry:", (notifErr as Error).message);
          notificationOutcome = "queued_retry";
        }
      }

      return json({
        status: "completed",
        requestId,
        signerName,
        signedAt: completedResult?.signed_at || new Date().toISOString(),
        hasSignedPdf: true,
        ownerNotificationStatus: notificationOutcome,
      });
    }

    // =========================================================================
    // OWNER-AUTHENTICATED OR CRON-AUTHORIZED ACTIONS
    // =========================================================================

    if (action === "process-pending-notifications") {
      const providedCronSecret = req.headers.get("x-cron-secret") || "";
      const isCronAuthorized = Boolean(cronSecret && providedCronSecret && constantTimeEqualHex(cronSecret, providedCronSecret));

      const appOrigin = resolveAppOrigin(body.appOrigin, req, envOrigin, envAllowedOrigins);
      if (isCronAuthorized) {
        const processed = await processDueOwnerSignatureNotifications({
          supabase: serviceClient,
          sendGridApiKey,
          appOrigin,
          notificationId: body.notification_id || null,
          limit: Number(body.limit || 10),
        });
        return json({ status: true, processed });
      }

      const ownerUser = await authenticateOwner(req, serviceClient);
      if (!ownerUser) {
        return json({ error: "Unauthorized" }, 401);
      }

      const { data: dueOwned, error: dueErr } = await serviceClient
        .from("estimate_owner_notifications")
        .select("id")
        .eq("owner_user_id", ownerUser.id)
        .eq("status", "pending")
        .lte("next_retry_at", new Date().toISOString())
        .limit(10);

      if (dueErr) return json({ error: dueErr.message }, 500);
      const processed = [];
      for (const n of dueOwned || []) {
        const res = await processDueOwnerSignatureNotifications({
          supabase: serviceClient,
          sendGridApiKey,
          appOrigin,
          notificationId: n.id,
          limit: 1,
        });
        processed.push(...res);
      }
      return json({ status: true, processed });
    }

    const ownerUser = await authenticateOwner(req, serviceClient);
    if (!ownerUser) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (action === "preflight-send") {
      const recipientEmail = String(body.recipient_email || "").trim().toLowerCase();
      if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        return json({ error: "Valid recipient_email is required" }, 400);
      }

      const estimateId = body.estimate_id || null;
      const aiEstimateId = body.ai_estimate_id || null;
      const estimatePageId = body.estimate_page_id || null;
      const targetError = await verifyOwnerSigningTarget(serviceClient, ownerUser.id, {
        estimateId,
        aiEstimateId,
        estimatePageId,
      });
      if (targetError) {
        return json({ error: targetError.error }, targetError.status);
      }

      const appOrigin = resolveAppOrigin(body.app_origin, req, envOrigin, envAllowedOrigins);
      const { error: schemaErr } = await serviceClient
        .from("estimate_signing_requests")
        .select("id")
        .limit(1);
      if (schemaErr) {
        return json({ error: `E-signing database schema is not ready: ${schemaErr.message}` }, 500);
      }

      if (typeof serviceClient?.storage?.getBucket === "function") {
        const { error: bucketErr } = await serviceClient.storage.getBucket("estimate-documents");
        if (bucketErr) {
          return json({ error: `Private e-signing storage bucket is not ready: ${bucketErr.message}` }, 500);
        }
      }

      return json({
        status: true,
        ready: true,
        app_origin: appOrigin,
      });
    }

    if (action === "create-session") {
      const recipientEmail = String(body.recipient_email || "").trim().toLowerCase();
      if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        return json({ error: "Valid recipient_email is required" }, 400);
      }

      const estimateId = body.estimate_id || null;
      const aiEstimateId = body.ai_estimate_id || null;
      const estimatePageId = body.estimate_page_id || null;
      const targetError = await verifyOwnerSigningTarget(serviceClient, ownerUser.id, {
        estimateId,
        aiEstimateId,
        estimatePageId,
      });
      if (targetError) {
        return json({ error: targetError.error }, targetError.status);
      }

      const appOrigin = resolveAppOrigin(body.app_origin, req, envOrigin, envAllowedOrigins);
      const session = await createServerSigningSession({
        supabase: serviceClient,
        ownerUserId: ownerUser.id,
        estimateId,
        aiEstimateId,
        estimatePageId,
        recipientEmail,
        recipientName: body.recipient_name || null,
        estimateTitle: body.estimate_title || null,
        projectId: body.project_id || null,
        totalAmount: typeof body.total_amount === "number" ? body.total_amount : Number(body.total_amount || 0),
        currencySymbol: body.currency_symbol || "$",
        reviewSnapshot: body.review_snapshot || {},
        signaturePlacement: body.signature_placement || null,
        sendChannel: String(body.send_channel || "portal"),
        appOrigin,
        revokePriorPending: false,
      });

      return json({
        status: true,
        signing_request_id: session.signingRequestId,
        signing_url: session.signingUrl,
        expires_at: session.expiresAt,
        estimate_version_hash: session.estimateVersionHash,
      });
    }

    if (action === "finalize-sent-pdf") {
      const signingRequestId = String(body.signing_request_id || "").trim();
      const pdfBase64 = String(body.pdf_base64 || "").trim();
      if (!signingRequestId || !pdfBase64) {
        return json({ error: "signing_request_id and pdf_base64 are required" }, 400);
      }

      const { data: reqRow, error: reqErr } = await serviceClient
        .from("estimate_signing_requests")
        .select("id, owner_user_id, status, estimate_page_id, estimate_id, recipient_email, sent_pdf_path, sent_pdf_sha256")
        .eq("id", signingRequestId)
        .eq("owner_user_id", ownerUser.id)
        .maybeSingle();
      if (reqErr || !reqRow) {
        return json({ error: "Signing request not found or forbidden" }, 404);
      }
      if (reqRow.status !== "pending") {
        return json({ error: `Cannot finalize PDF for request in status '${reqRow.status}'` }, 409);
      }

      const pdfBytes = base64ToBytes(pdfBase64);
      if (!isValidPdfBytes(pdfBytes)) {
        return json({ error: "Invalid PDF document payload" }, 400);
      }

      const sentPdfSha = await sha256Hex(pdfBytes);
      if (reqRow.sent_pdf_path) {
        if (reqRow.sent_pdf_sha256 === sentPdfSha) {
          return json({
            status: true,
            signing_request_id: signingRequestId,
            sent_pdf_sha256: sentPdfSha,
            immutable_replay: true,
          });
        }
        return json({ error: "Sent PDF snapshot is already finalized and immutable." }, 409);
      }

      const sentPdfPath = buildImmutableSentPdfPath(ownerUser.id, signingRequestId, sentPdfSha);
      const { error: upErr } = await serviceClient.storage
        .from("estimate-documents")
        .upload(sentPdfPath, pdfBytes, { contentType: "application/pdf", upsert: false });
      if (upErr) {
        return json({ error: `Failed uploading immutable sent PDF snapshot: ${upErr.message}` }, 500);
      }

      const { data: updRow, error: updErr } = await serviceClient
        .from("estimate_signing_requests")
        .update({
          sent_pdf_bucket: "estimate-documents",
          sent_pdf_path: sentPdfPath,
          sent_pdf_sha256: sentPdfSha,
          ...(body.signature_placement ? { signature_placement: body.signature_placement } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("id", signingRequestId)
        .eq("owner_user_id", ownerUser.id)
        .is("sent_pdf_path", null)
        .select("id")
        .maybeSingle();
      if (updErr || !updRow) {
        return json({ error: `Failed saving immutable sent PDF metadata: ${updErr?.message || "already finalized"}` }, 409);
      }

      // Optionally revoke superseded pending requests ONLY for this same page & recipient
      if (body.revoke_prior_pending === true && (reqRow.estimate_page_id || reqRow.estimate_id)) {
        let revQ = serviceClient
          .from("estimate_signing_requests")
          .update({ status: "revoked", revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq("owner_user_id", ownerUser.id)
          .eq("recipient_email", reqRow.recipient_email)
          .eq("status", "pending")
          .neq("id", signingRequestId);
        if (reqRow.estimate_page_id) revQ = revQ.eq("estimate_page_id", reqRow.estimate_page_id);
        else if (reqRow.estimate_id) revQ = revQ.eq("estimate_id", reqRow.estimate_id);
        await revQ;
      }

      return json({
        status: true,
        signing_request_id: signingRequestId,
        sent_pdf_sha256: sentPdfSha,
      });
    }

    if (action === "owner-list-signed") {
      const { data: rows, error: listErr } = await serviceClient
        .from("estimate_signing_requests")
        .select(
          "id, estimate_id, ai_estimate_id, estimate_page_id, estimate_title, project_id, recipient_email, recipient_name, signer_name, total_amount, currency_symbol, signed_at, completed_at, created_at, send_channel, signed_pdf_path",
        )
        .eq("owner_user_id", ownerUser.id)
        .eq("status", "completed")
        .order("signed_at", { ascending: false });

      if (listErr) {
        return json({ error: `Failed loading signed estimates: ${listErr.message}` }, 500);
      }

      const rawRows = Array.isArray(rows) ? rows : [];
      const aiIds = Array.from(new Set(rawRows.map((r: any) => r.ai_estimate_id).filter(Boolean)));
      const estIds = Array.from(new Set(rawRows.map((r: any) => r.estimate_id).filter(Boolean)));

      const aiNameMap = new Map<string, string>();
      if (aiIds.length > 0) {
        const { data: aiRows } = await serviceClient
          .from("ai_estimates")
          .select("id, name")
          .eq("user_id", ownerUser.id)
          .in("id", aiIds);
        for (const a of Array.isArray(aiRows) ? aiRows : []) {
          if (a?.id && typeof a.name === "string" && a.name.trim()) {
            aiNameMap.set(a.id, a.name.trim());
          }
        }
      }

      const estMap = new Map<string, { estimateNumber?: string; clientName?: string }>();
      if (estIds.length > 0) {
        const { data: estRows } = await serviceClient
          .from("estimates")
          .select("id, estimate_number, clients(name)")
          .eq("user_id", ownerUser.id)
          .in("id", estIds);
        for (const e of Array.isArray(estRows) ? estRows : []) {
          if (!e?.id) continue;
          const clientObj = Array.isArray(e.clients) ? e.clients[0] : e.clients;
          estMap.set(e.id, {
            estimateNumber: typeof e.estimate_number === "string" ? e.estimate_number.trim() : undefined,
            clientName: typeof clientObj?.name === "string" ? clientObj.name.trim() : undefined,
          });
        }
      }

      const genericTitles = new Set([
        "",
        "construction takeoff & budget estimate",
        "construction proposal",
        "construction estimate",
        "ai estimate",
        "estimate",
      ]);

      const items = rawRows.map((row: any) => {
        const isAi = Boolean(row.ai_estimate_id || row.estimate_page_id || row.send_channel === "ai-chat");
        const estimateType = isAi ? "ai" : "regular";
        let resolvedTitle = typeof row.estimate_title === "string" ? row.estimate_title.trim() : "";
        const isGeneric = genericTitles.has(resolvedTitle.toLowerCase());

        if (isAi && row.ai_estimate_id && aiNameMap.has(row.ai_estimate_id) && isGeneric) {
          resolvedTitle = aiNameMap.get(row.ai_estimate_id)!;
        } else if (!isAi && row.estimate_id && estMap.has(row.estimate_id) && isGeneric) {
          const info = estMap.get(row.estimate_id)!;
          if (info.estimateNumber) {
            resolvedTitle = info.clientName
              ? `Estimate #${info.estimateNumber} — ${info.clientName}`
              : `Estimate #${info.estimateNumber}`;
          }
        }

        return {
          id: row.id,
          estimateId: row.estimate_id || null,
          aiEstimateId: row.ai_estimate_id || null,
          estimatePageId: row.estimate_page_id || null,
          estimateTitle: resolvedTitle || (row.project_id ? `${isAi ? "AI Estimate" : "Estimate #"} ${row.project_id}` : null),
          estimateType,
          projectId: row.project_id || null,
          recipientEmail: row.recipient_email,
          recipientName: row.recipient_name || null,
          signerName: row.signer_name || null,
          totalAmount: row.total_amount ?? null,
          currencySymbol: row.currency_symbol || "$",
          signedAt: row.signed_at || row.completed_at || row.created_at,
          createdAt: row.created_at,
          sendChannel: row.send_channel || null,
          hasSignedPdf: Boolean(row.signed_pdf_path),
        };
      });

      return json({ status: true, items });
    }

    if (action === "owner-download-signed-pdf") {
      const signingRequestId = String(url.searchParams.get("signing_request_id") || body.signing_request_id || "").trim();
      const disposition = String(url.searchParams.get("disposition") || body.disposition || "attachment").toLowerCase();
      if (!signingRequestId) {
        return json({ error: "signing_request_id is required" }, 400);
      }
      const { data: row, error } = await serviceClient
        .from("estimate_signing_requests")
        .select("id, owner_user_id, status, project_id, estimate_title, signed_pdf_bucket, signed_pdf_path")
        .eq("id", signingRequestId)
        .eq("owner_user_id", ownerUser.id)
        .maybeSingle();

      if (error || !row) return json({ error: "Signing request not found or forbidden" }, 404);
      if (row.status !== "completed" || !row.signed_pdf_path) {
        return json({ error: "Signed PDF is not ready yet" }, 404);
      }
      const { data: signedBlob, error: dlErr } = await serviceClient.storage
        .from(row.signed_pdf_bucket || "estimate-documents")
        .download(row.signed_pdf_path);
      if (dlErr || !signedBlob) {
        return json({ error: "Failed downloading signed PDF" }, 500);
      }
      const baseName = String(row.project_id || row.estimate_title || "Estimate").slice(0, 48);
      return pdfResponse(new Uint8Array(await signedBlob.arrayBuffer()), `Signed_${baseName}.pdf`, disposition !== "inline");
    }

    return json({ error: "Invalid action" }, 400);
  } catch (err) {
    return json({ error: (err as Error).message || "Internal server error" }, 500);
  }
});
