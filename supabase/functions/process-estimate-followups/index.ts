import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  type AutomationTemplateStep,
  buildDispatchIdempotencyKey,
  buildSignedReplyToAddress,
  classifyProviderOutcome,
  computeFollowupNextActionAt,
  computeNextActionAt,
  computeRetryBackoffAt,
  constantTimeEqualHex,
  constantTimeEqualString,
  DEFAULT_FOLLOWUP_STEPS,
  generateReplyTokenHex,
  interpolateEmailTemplate,
  isTerminalEstimateStatus,
  normalizeTimezone,
  resolveEstimateReplyToAddress,
} from "./emailAutomationCore.ts";
import {
  processDueOwnerSignatureNotifications,
  resolveAppOrigin,
} from "./estimateSigningCore.ts";
import {
  checkImapConnection,
  inspectImapSenders,
  resolveImapConfigFromEnv,
  syncImapReplies,
  verifySignedEmailDeliveryInImap,
} from "./imapReplyClient.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sendViaSendGrid(params: {
  sendGridApiKey: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  fromName: string;
  replyToEmail?: string | null;
  referenceToken?: string | null;
  customArgs?: Record<string, string>;
}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const personalization: Record<string, unknown> = {
      to: [{ email: params.toEmail }],
    };
    if (params.customArgs) {
      personalization.custom_args = params.customArgs;
    }

    const escapedBody = params.bodyText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const refHtml = params.referenceToken
      ? `<p style="font-size: 10px; color: #94a3b8; margin-top: 18px;">Ref: CONSTIL-REF-${String(params.referenceToken).replace(/[^a-f0-9]/gi, "")}</p>`
      : "";

    const sgPayload: Record<string, unknown> = {
      personalizations: [personalization],
      from: { email: "support@constil.com", name: params.fromName || "Constil Portal" },
      subject: params.subject,
      content: [
        {
          type: "text/html",
          value: `<div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; line-height: 1.6; white-space: pre-wrap;">${escapedBody}${refHtml}</div>`,
        },
      ],
    };

    if (params.replyToEmail) {
      sgPayload.reply_to = { email: params.replyToEmail, name: params.fromName || undefined };
    }

    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.sendGridApiKey}`,
      },
      body: JSON.stringify(sgPayload),
    });
    const text = await res.text();
    return classifyProviderOutcome({
      provider: "sendgrid",
      httpStatus: res.status,
      responseBody: text,
      responseHeaders: {
        "x-message-id": res.headers.get("x-message-id") || undefined,
      },
    });
  } catch (err) {
    return classifyProviderOutcome({
      provider: "sendgrid",
      timedOut: (err as Error)?.name === "AbortError",
      networkAbortAfterWrite: true,
    });
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const cronSecret = Deno.env.get("EMAIL_CRON_SECRET");
    const sendGridApiKey = Deno.env.get("SENDGRID_API_KEY");
    const inboundDomain = Deno.env.get("SENDGRID_INBOUND_DOMAIN");
    const inboundHmacSecret = Deno.env.get("SENDGRID_INBOUND_HMAC_SECRET");

    if (!supabaseUrl || !supabaseKey) {
      return json({ error: "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY" }, 500);
    }

    const providedCron = req.headers.get("x-cron-secret") || "";
    const authHeader = req.headers.get("Authorization") || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const apiKeyHeader = (req.headers.get("apikey") || "").trim();

    let authorized =
      (cronSecret && constantTimeEqualString(providedCron, cronSecret)) ||
      constantTimeEqualString(bearer, supabaseKey) ||
      constantTimeEqualString(apiKeyHeader, supabaseKey);

    if (!authorized && bearer.startsWith("eyJ") && bearer.split(".").length === 3) {
      try {
        const adminVerifyRes = await fetch(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=1`, {
          method: "GET",
          headers: {
            apikey: bearer,
            Authorization: `Bearer ${bearer}`,
          },
        });
        authorized = adminVerifyRes.ok;
      } catch {
        authorized = false;
      }
    }

    if (!authorized) {
      return json({ error: "Unauthorized cron invocation" }, 401);
    }

    const reqBody = await req.json().catch(() => ({}));
    const action = typeof reqBody?.action === "string" ? reqBody.action.trim().toLowerCase() : "";
    const dryRunRequested = Boolean(reqBody?.dryRun);
    const workerId = `sg_worker_${crypto.randomUUID().slice(0, 8)}`;

    const imapConfig = resolveImapConfigFromEnv((k) => Deno.env.get(k));

    if (action === "check-imap") {
      const check = await checkImapConnection(imapConfig);
      return json({ success: check.connected && check.authenticated, imap: check }, check.connected && check.authenticated ? 200 : 502);
    }

    if (action === "inspect-imap-senders") {
      const audit = await inspectImapSenders({
        config: imapConfig,
        lookbackDays: typeof reqBody?.lookbackDays === "number" ? reqBody.lookbackDays : 180,
        maxMessages: typeof reqBody?.maxMessages === "number" ? reqBody.maxMessages : 150,
      });
      return json({ success: audit.connected && audit.authenticated, imap_audit: audit }, audit.connected && audit.authenticated ? 200 : 502);
    }

    if (action === "verify-signed-email-delivery") {
      const verifyRes = await verifySignedEmailDeliveryInImap({
        config: imapConfig,
        subjectContains: typeof reqBody?.subjectContains === "string" ? reqBody.subjectContains : "Signed Estimate –",
        lookbackDays: typeof reqBody?.lookbackDays === "number" ? reqBody.lookbackDays : 1,
        maxScan: typeof reqBody?.maxScan === "number" ? reqBody.maxScan : 25,
      });
      return json(
        { success: verifyRes.connected && verifyRes.authenticated && !verifyRes.error, delivery_check: verifyRes },
        verifyRes.connected && verifyRes.authenticated && !verifyRes.error ? 200 : 502,
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    if (action === "sync-imap") {
      const syncRes = await syncImapReplies({
        supabase,
        config: imapConfig,
        lookbackDays: typeof reqBody?.lookbackDays === "number" ? reqBody.lookbackDays : 7,
        maxMessages: typeof reqBody?.maxMessages === "number" ? reqBody.maxMessages : 40,
      });
      return json({
        success: syncRes.connected && syncRes.authenticated && syncRes.errors.length === 0,
        imap_sync: syncRes,
      }, syncRes.connected && syncRes.authenticated ? 200 : 502);
    }

    let imapSyncResult: any = null;
    if (imapConfig && !dryRunRequested && reqBody?.skipImapSync !== true) {
      try {
        imapSyncResult = await syncImapReplies({
          supabase,
          config: imapConfig,
          lookbackDays: typeof reqBody?.lookbackDays === "number" ? reqBody.lookbackDays : 7,
          maxMessages: typeof reqBody?.maxMessages === "number" ? reqBody.maxMessages : 40,
        });
      } catch (imapErr) {
        imapSyncResult = {
          configured: true,
          connected: false,
          authenticated: false,
          errors: [(imapErr as Error)?.message || String(imapErr)],
        };
      }
    }

    // Retry due owner e-signature notifications (requires valid configured APP_BASE_URL; never falls back)
    let ownerSignatureNotifications: any[] = [];
    if (!dryRunRequested && sendGridApiKey) {
      try {
        const appOrigin = resolveAppOrigin(
          undefined,
          req,
          Deno.env.get("APP_BASE_URL") || undefined,
          Deno.env.get("ALLOWED_APP_ORIGINS") || undefined,
        );
        ownerSignatureNotifications = await processDueOwnerSignatureNotifications({
          supabase,
          sendGridApiKey,
          appOrigin,
          workerId,
          limit: 10,
        });
      } catch (ownerNotifErr) {
        console.warn("[process-estimate-followups] Owner signature notification retry warning:", ownerNotifErr);
      }
    }

    const envLiveEnabled = Deno.env.get("AUTOMATION_LIVE_SENDING_ENABLED") === "true";
    const { data: globalConfig, error: cfgErr } = await supabase
      .from("email_automation_settings")
      .select("live_sending_enabled, estimate_followups_enabled, inbound_reply_verified")
      .eq("is_global", true)
      .maybeSingle();

    if (cfgErr) throw new Error(`Failed loading global automation settings: ${cfgErr.message}`);

    const dbLiveEnabled = Boolean(
      globalConfig?.live_sending_enabled &&
        globalConfig?.estimate_followups_enabled &&
        globalConfig?.inbound_reply_verified,
    );

    if (dryRunRequested || !envLiveEnabled || !dbLiveEnabled) {
      const { count } = await supabase
        .from("estimate_followups")
        .select("id", { count: "exact", head: true })
        .eq("backlog_review_required", false)
        .in("status", ["pending", "scheduled", "sent", "day_2_sent"])
        .lte("next_action_at", new Date().toISOString());

      return json({
        success: true,
        provider: "sendgrid",
        live_sending_enabled: envLiveEnabled && dbLiveEnabled,
        inbound_reply_verified: Boolean(globalConfig?.inbound_reply_verified),
        dry_run: true,
        due_count: count || 0,
        imap_sync: imapSyncResult,
        owner_signature_notifications: ownerSignatureNotifications,
        message:
          "Automated follow-ups remain disabled until live sending and SendGrid Inbound Parse reply detection are verified (or dryRun was requested). Zero emails dispatched.",
      });
    }

    if (!sendGridApiKey) {
      return json({ error: "SENDGRID_API_KEY secret is not configured" }, 500);
    }

    const { data: claimedRows, error: claimError } = await supabase.rpc("claim_due_followups_atomic", {
      p_worker_id: workerId,
      p_limit: 10,
      p_lock_timeout_minutes: 15,
    });

    if (claimError) throw new Error(`claim_due_followups_atomic failed: ${claimError.message}`);
    if (!claimedRows || claimedRows.length === 0) {
      return json({
        success: true,
        provider: "sendgrid",
        processed: [],
        owner_signature_notifications: ownerSignatureNotifications,
        message: "No due follow-ups to process.",
      });
    }

    const results: any[] = [];

    for (const followup of claimedRows) {
      const execToken = followup.execution_token;
      const nowIso = new Date().toISOString();

      try {
        if (followup.backlog_review_required || String(followup.status).toLowerCase() === "replied") {
          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: followup.backlog_review_required ? "paused" : "replied",
            p_delivery_status: followup.delivery_status || "pending",
            p_message_id: null,
            p_reply_token: null,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: followup.current_step,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: null,
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: followup.backlog_review_required ? nowIso : null,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "skipped_quarantined_or_replied" });
          continue;
        }

        // 1. Check live estimate / AI estimate terminal state
        let estimateNumber = "";
        let projectName = "";
        let totalAmount: number | string = followup.total_amount || 0;
        let terminalStopReason: string | null = null;

        if (followup.estimate_id) {
          const { data: est, error: estErr } = await supabase
            .from("estimates")
            .select("*")
            .eq("id", followup.estimate_id)
            .maybeSingle();

          if (estErr) {
            throw new Error(`Failed loading estimate ${followup.estimate_id}: ${estErr.message}`);
          }

          if (!est) {
            terminalStopReason = "estimate_deleted";
          } else if (isTerminalEstimateStatus(est.status)) {
            terminalStopReason = `estimate_${String(est.status).toLowerCase()}`;
          } else {
            estimateNumber = est.estimate_number || "";
            projectName = est.name || est.project_name || estimateNumber || "Project";
            totalAmount = est.total ?? est.total_amount ?? totalAmount;
          }
        }

        if (!terminalStopReason && followup.ai_estimate_id) {
          const { data: aiEst, error: aiErr } = await supabase
            .from("ai_estimates")
            .select("*")
            .eq("id", followup.ai_estimate_id)
            .maybeSingle();

          if (aiErr) {
            throw new Error(`Failed loading AI estimate ${followup.ai_estimate_id}: ${aiErr.message}`);
          }

          if (aiEst && isTerminalEstimateStatus(aiEst.status)) {
            terminalStopReason = `ai_estimate_${String(aiEst.status).toLowerCase()}`;
          } else if (aiEst?.name && !projectName) {
            projectName = aiEst.name;
          }
        }

        // Check if customer already completed an e-signature for this estimate
        if (!terminalStopReason && (followup.estimate_id || followup.ai_estimate_id)) {
          let signedReq: { id?: string; estimate_id?: string | null; ai_estimate_id?: string | null } | null = null;
          if (followup.estimate_id) {
            const { data: srByEst, error: srEstErr } = await supabase
              .from("estimate_signing_requests")
              .select("id, estimate_id, ai_estimate_id")
              .eq("owner_user_id", followup.user_id)
              .eq("estimate_id", followup.estimate_id)
              .eq("status", "completed")
              .limit(1)
              .maybeSingle();
            if (srEstErr) {
              throw new Error(`Failed checking estimate_signing_requests for estimate ${followup.estimate_id}: ${srEstErr.message}`);
            }
            signedReq = srByEst;
          }
          if (!signedReq && followup.ai_estimate_id) {
            const { data: srByAiRows, error: srAiErr } = await supabase
              .from("estimate_signing_requests")
              .select("id, estimate_id, ai_estimate_id")
              .eq("owner_user_id", followup.user_id)
              .eq("ai_estimate_id", followup.ai_estimate_id)
              .eq("status", "completed")
              .limit(10);
            if (srAiErr) {
              throw new Error(`Failed checking estimate_signing_requests for AI estimate ${followup.ai_estimate_id}: ${srAiErr.message}`);
            }
            signedReq = (Array.isArray(srByAiRows) ? srByAiRows : []).find(
              (sr) => !followup.estimate_id || !sr.estimate_id || sr.estimate_id === followup.estimate_id,
            ) || null;
          }
          if (signedReq?.id) {
            terminalStopReason = "customer_signed_estimate";
          }
        }

        if (terminalStopReason) {
          const { data: completed } = await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "cancelled",
            p_delivery_status: followup.delivery_status || "pending",
            p_message_id: null,
            p_reply_token: null,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: followup.current_step,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: null,
            p_cancel_reason: terminalStopReason,
            p_completed_at: terminalStopReason === "customer_signed_estimate" ? nowIso : null,
            p_paused_at: null,
            p_history_event: null,
          });
          const outStatus = !completed
            ? "fenced"
            : terminalStopReason === "customer_signed_estimate"
              ? "skipped_signed_estimate"
              : "cancelled";
          results.push({ id: followup.id, status: outStatus, reason: terminalStopReason });
          continue;
        }

        const recipientEmail = String(followup.recipient_email || followup.client_email || "").trim();
        if (!recipientEmail) {
          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "failed",
            p_delivery_status: "failed",
            p_message_id: null,
            p_reply_token: null,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: followup.current_step,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: "Missing recipient email address",
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: null,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "failed", reason: "missing_recipient" });
          continue;
        }

        // 2. Resolve assigned template or active template
        let templateSteps: AutomationTemplateStep[] = DEFAULT_FOLLOWUP_STEPS;
        let templateTz = normalizeTimezone(followup.timezone);

        if (followup.template_id) {
          const { data: assignedTpl } = await supabase
            .from("followup_templates")
            .select("id, steps, timezone")
            .eq("id", followup.template_id)
            .maybeSingle();

          if (assignedTpl?.steps && Array.isArray(assignedTpl.steps) && assignedTpl.steps.length > 0) {
            templateSteps = assignedTpl.steps;
            if (assignedTpl.timezone) templateTz = normalizeTimezone(assignedTpl.timezone);
          }
        } else if (followup.user_id) {
          const { data: activeTpl } = await supabase
            .from("followup_templates")
            .select("id, steps, timezone")
            .eq("user_id", followup.user_id)
            .eq("is_active", true)
            .order("updated_at", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (activeTpl?.steps && Array.isArray(activeTpl.steps) && activeTpl.steps.length > 0) {
            templateSteps = activeTpl.steps;
            if (activeTpl.timezone) templateTz = normalizeTimezone(activeTpl.timezone);
          }
        }

        const currentStepNum = Math.max(1, Number(followup.current_step || 1));
        const stepIdx = currentStepNum - 1;
        if (stepIdx >= templateSteps.length) {
          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "completed",
            p_delivery_status: followup.delivery_status || "accepted",
            p_message_id: null,
            p_reply_token: null,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: currentStepNum,
            p_followup_count: followup.followup_count,
            p_retry_count: 0,
            p_last_error: null,
            p_cancel_reason: null,
            p_completed_at: nowIso,
            p_paused_at: null,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "completed" });
          continue;
        }

        const activeStep = templateSteps[stepIdx];

        // 3. Render message first so durable reservation stores full context BEFORE SendGrid call
        const { data: company } = await supabase
          .from("company_profiles")
          .select("*")
          .eq("user_id", followup.user_id)
          .maybeSingle();
        const { data: profile } = await supabase
          .from("profiles")
          .select("*")
          .eq("user_id", followup.user_id)
          .maybeSingle();

        const contractorCompany =
          company?.company_legal_name || company?.company_name || profile?.company_name || profile?.full_name || "Constil Contractor";
        const fallbackReplyTo = company?.company_email || company?.email || profile?.email || null;

        const replyToken = followup.reply_token || generateReplyTokenHex(12);
        const resolvedReplyTo = await resolveEstimateReplyToAddress({
          replyToken,
          inboundDomain,
          hmacSecret: inboundHmacSecret,
          imapUser: Deno.env.get("FOLLOWUP_IMAP_USER"),
        });

        const renderedSubject = interpolateEmailTemplate(activeStep.subject, {
          client_name: followup.recipient_name || followup.client_name || recipientEmail.split("@")[0],
          project_name: projectName || followup.subject || "Your Project",
          total_amount: totalAmount,
          estimate_number: estimateNumber || `EST-${String(followup.id).slice(0, 6).toUpperCase()}`,
          contractor_company: contractorCompany,
        });

        const renderedBody = interpolateEmailTemplate(activeStep.body, {
          client_name: followup.recipient_name || followup.client_name || recipientEmail.split("@")[0],
          project_name: projectName || followup.subject || "Your Project",
          total_amount: totalAmount,
          estimate_number: estimateNumber || `EST-${String(followup.id).slice(0, 6).toUpperCase()}`,
          contractor_company: contractorCompany,
        });

        // 4. ATOMIC PRE-SEND DISPATCH RESERVATION (MUST happen BEFORE calling SendGrid!)
        const idempotencyKey = buildDispatchIdempotencyKey({
          entityType: "estimate_followup",
          entityId: followup.id,
          stepOrRuleKey: `step_${currentStepNum}`,
        });
        const proposedDispatchId = crypto.randomUUID();

        const { data: reserveRows, error: reserveErr } = await supabase.rpc("reserve_email_dispatch_atomic", {
          p_dispatch_id: proposedDispatchId,
          p_user_id: followup.user_id,
          p_entity_type: "estimate_followup",
          p_entity_id: followup.estimate_id || followup.ai_estimate_id || followup.id,
          p_followup_id: followup.id,
          p_reminder_id: null,
          p_step_number: currentStepNum,
          p_idempotency_key: idempotencyKey,
          p_recipient_email: recipientEmail,
          p_subject: renderedSubject,
          p_body_preview: renderedBody.slice(0, 280),
          p_allow_retry_failed: Number(followup.retry_count || 0) > 0,
          p_execution_token: execToken,
          p_operation_context: { step: currentStepNum },
          p_reply_token: replyToken,
        });

        if (reserveErr) {
          throw new Error(`reserve_email_dispatch_atomic failed: ${reserveErr.message}`);
        }

        const reserve = Array.isArray(reserveRows) ? reserveRows[0] : reserveRows;
        const dispatchLogId = reserve?.dispatch_id || proposedDispatchId;

        if (reserve?.outcome === "fenced_sequence" || reserve?.outcome === "fenced_terminal") {
          results.push({
            id: followup.id,
            status: reserve.outcome === "fenced_terminal" ? "cancelled_terminal_before_dispatch" : "fenced_before_dispatch",
          });
          continue;
        }

        if (reserve?.outcome === "blocked_ambiguous") {
          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "paused",
            p_delivery_status: followup.delivery_status || "ambiguous",
            p_message_id: null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: currentStepNum,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: "Previous SendGrid dispatch attempt was incomplete/ambiguous; held to avoid duplicate emails.",
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: nowIso,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "held_ambiguous_reservation", dispatchId: dispatchLogId });
          continue;
        }

        if (reserve?.outcome === "already_accepted") {
          const baseSentAt = followup.sent_at || followup.created_at || nowIso;
          const nextStepNum = currentStepNum + 1;
          const nextStep = templateSteps[nextStepNum - 1] || null;
          const nextActionAt: string | null = computeFollowupNextActionAt({
            baseSentAt,
            actualReminderSentAt: nowIso,
            nextStep,
            timezone: templateTz,
            minDaysAfterActualSend: 2,
          });

          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: nextStep ? "scheduled" : "completed",
            p_delivery_status: reserve.existing_status || "accepted",
            p_message_id: reserve.existing_message_id || null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: nowIso,
            p_next_action_at: nextActionAt,
            p_next_step: nextStep ? nextStepNum : currentStepNum,
            p_followup_count: Number(followup.followup_count || 0) + 1,
            p_retry_count: 0,
            p_last_error: null,
            p_cancel_reason: null,
            p_completed_at: nextStep ? null : nowIso,
            p_paused_at: null,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "reconciled_existing_dispatch", dispatchId: dispatchLogId });
          continue;
        }

        if (reserve?.outcome !== "reserved") {
          await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "failed",
            p_delivery_status: "failed",
            p_message_id: null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: currentStepNum,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: `Reservation blocked with outcome ${reserve?.outcome || "unknown"}`,
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: null,
            p_history_event: null,
          });
          results.push({ id: followup.id, status: "blocked_failed_reservation", dispatchId: dispatchLogId });
          continue;
        }

        // 5. Dispatch solely via SendGrid now that ledger reservation is durably committed
        const outcome = await sendViaSendGrid({
          sendGridApiKey,
          toEmail: recipientEmail,
          subject: renderedSubject,
          bodyText: renderedBody,
          fromName: contractorCompany,
          replyToEmail: resolvedReplyTo,
          referenceToken: replyToken,
          customArgs: {
            dispatch_log_id: dispatchLogId,
            followup_id: followup.id,
            user_id: String(followup.user_id || ""),
            entity_type: "estimate_followup",
          },
        });

        const dispatchIso = new Date().toISOString();

        // 6. Finalize dispatch log + perform FENCED completion (must not clobber reply/cancel/pause)
        if (outcome.kind === "accepted") {
          const { error: finErr } = await supabase.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: dispatchLogId,
            p_status: "accepted",
            p_provider_message_id: outcome.messageId || null,
            p_error_message: null,
            p_ambiguous: false,
          });
          if (finErr) throw new Error(`finalize_dispatch_log_atomic failed: ${finErr.message}`);

          const histEvent = {
            sent_at: dispatchIso,
            subject: renderedSubject,
            recipient_email: recipientEmail,
            recipient_name: followup.recipient_name || followup.client_name || "",
            message_id: outcome.messageId || idempotencyKey,
            provider: "sendgrid",
            delivery_status: "accepted",
            step_number: currentStepNum,
            type: "followup",
            body: renderedBody,
          };

          const baseSentAt = followup.sent_at || followup.created_at || dispatchIso;
          const nextStepNum = currentStepNum + 1;
          const nextStep = templateSteps[nextStepNum - 1] || null;
          const nextActionAt: string | null = computeFollowupNextActionAt({
            baseSentAt,
            actualReminderSentAt: dispatchIso,
            nextStep,
            timezone: templateTz,
            minDaysAfterActualSend: 2,
          });

          const { data: applied, error: compErr } = await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: nextStep ? "scheduled" : "completed",
            p_delivery_status: "accepted",
            p_message_id: outcome.messageId || followup.message_id || null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: dispatchIso,
            p_next_action_at: nextActionAt,
            p_next_step: nextStep ? nextStepNum : currentStepNum,
            p_followup_count: Number(followup.followup_count || 0) + 1,
            p_retry_count: 0,
            p_last_error: null,
            p_cancel_reason: null,
            p_completed_at: nextStep ? null : dispatchIso,
            p_paused_at: null,
            p_history_event: histEvent,
          });
          if (compErr) throw new Error(`complete_followup_dispatch_atomic failed: ${compErr.message}`);

          results.push({
            id: followup.id,
            status: applied ? "accepted" : "accepted_but_sequence_fenced",
            step: currentStepNum,
            provider: "sendgrid",
          });
        } else if (outcome.kind === "ambiguous") {
          const { error: finErr } = await supabase.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: dispatchLogId,
            p_status: "ambiguous",
            p_provider_message_id: null,
            p_error_message: outcome.reason,
            p_ambiguous: true,
          });
          if (finErr) throw new Error(`finalize_dispatch_log_atomic failed: ${finErr.message}`);

          const { data: applied, error: compErr } = await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: "paused",
            p_delivery_status: "ambiguous",
            p_message_id: null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: null,
            p_next_action_at: null,
            p_next_step: currentStepNum,
            p_followup_count: followup.followup_count,
            p_retry_count: followup.retry_count,
            p_last_error: outcome.reason,
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: dispatchIso,
            p_history_event: null,
          });
          if (compErr) throw new Error(`complete_followup_dispatch_atomic failed: ${compErr.message}`);

          if (applied && followup.user_id) {
            await supabase.from("user_notifications").insert({
              user_id: followup.user_id,
              category: "ambiguous_delivery",
              title: "Follow-Up Paused (Ambiguous Send Result)",
              message: `SendGrid timed out sending step #${currentStepNum} to ${recipientEmail}. Paused automatically for explicit review to prevent duplicates.`,
              entity_type: "estimate_followup",
              entity_id: followup.id,
              action_url: "/automated-sequences",
            });
          }

          results.push({ id: followup.id, status: applied ? "paused_ambiguous" : "fenced_ambiguous", error: outcome.reason });
        } else {
          const nextRetry = Number(followup.retry_count || 0) + 1;
          const maxRetries = Number(followup.max_retries || 3);
          const shouldRetry = outcome.retryable && nextRetry < maxRetries;

          const { error: finErr } = await supabase.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: dispatchLogId,
            p_status: "failed",
            p_provider_message_id: null,
            p_error_message: outcome.reason,
            p_ambiguous: false,
          });
          if (finErr) throw new Error(`finalize_dispatch_log_atomic failed: ${finErr.message}`);

          const { data: applied, error: compErr } = await supabase.rpc("complete_followup_dispatch_atomic", {
            p_followup_id: followup.id,
            p_execution_token: execToken,
            p_next_status: shouldRetry ? "scheduled" : "failed",
            p_delivery_status: shouldRetry ? followup.delivery_status || "pending" : "failed",
            p_message_id: null,
            p_reply_token: replyToken,
            p_last_followup_sent_at: null,
            p_next_action_at: shouldRetry ? computeRetryBackoffAt(nextRetry) : followup.next_action_at,
            p_next_step: currentStepNum,
            p_followup_count: followup.followup_count,
            p_retry_count: nextRetry,
            p_last_error: outcome.reason,
            p_cancel_reason: null,
            p_completed_at: null,
            p_paused_at: null,
            p_history_event: null,
          });
          if (compErr) throw new Error(`complete_followup_dispatch_atomic failed: ${compErr.message}`);

          if (applied && !shouldRetry && followup.user_id) {
            await supabase.from("user_notifications").insert({
              user_id: followup.user_id,
              category: "email_failed",
              title: "Automated Follow-Up Failed",
              message: `Could not send follow-up step #${currentStepNum} to ${recipientEmail}: ${outcome.reason}`,
              entity_type: "estimate_followup",
              entity_id: followup.id,
              action_url: "/automated-sequences",
            });
          }

          results.push({
            id: followup.id,
            status: applied ? (shouldRetry ? "retry_scheduled" : "failed") : "fenced_failed",
            retry: nextRetry,
            error: outcome.reason,
          });
        }
      } catch (rowErr) {
        const msg = (rowErr as Error).message || "Unexpected worker error";
        await supabase.rpc("complete_followup_dispatch_atomic", {
          p_followup_id: followup.id,
          p_execution_token: execToken,
          p_next_status: "paused",
          p_delivery_status: followup.delivery_status || "pending",
          p_message_id: null,
          p_reply_token: null,
          p_last_followup_sent_at: null,
          p_next_action_at: null,
          p_next_step: followup.current_step,
          p_followup_count: followup.followup_count,
          p_retry_count: followup.retry_count,
          p_last_error: msg,
          p_cancel_reason: null,
          p_completed_at: null,
          p_paused_at: nowIso,
          p_history_event: null,
        });
        results.push({ id: followup.id, status: "paused_error", error: msg });
      }
    }

    return json({
      success: true,
      provider: "sendgrid",
      worker: workerId,
      processed: results,
      owner_signature_notifications: ownerSignatureNotifications,
    });
  } catch (error) {
    console.error("Error processing estimate follow-ups:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
