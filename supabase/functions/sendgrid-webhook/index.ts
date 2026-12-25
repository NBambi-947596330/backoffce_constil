import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { verifySendGridEventSignature } from "./emailAutomationCore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-twilio-email-event-webhook-signature, x-twilio-email-event-webhook-timestamp",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const publicKeyPem = Deno.env.get("SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY");
    const maxAgeSec = Number(Deno.env.get("SENDGRID_EVENT_MAX_AGE_SECONDS") || "600");

    if (!supabaseUrl || !supabaseKey || !publicKeyPem) {
      return json(
        { error: "SendGrid Event Webhook configuration incomplete (SENDGRID_EVENT_WEBHOOK_PUBLIC_KEY required)" },
        500,
      );
    }

    const signatureHeader = req.headers.get("x-twilio-email-event-webhook-signature");
    const timestampHeader = req.headers.get("x-twilio-email-event-webhook-timestamp");
    const rawBody = await req.text();

    // Strict fail-closed SendGrid ECDSA P-256 verification
    const valid = await verifySendGridEventSignature({
      publicKeyPem,
      signatureBase64: signatureHeader,
      timestamp: timestampHeader,
      rawBody,
      maxAgeSeconds: Number.isFinite(maxAgeSec) ? maxAgeSec : 600,
    });

    if (!valid) {
      return json({ error: "Invalid SendGrid Event Webhook signature" }, 401);
    }

    let events: unknown;
    try {
      events = JSON.parse(rawBody);
    } catch {
      return json({ error: "Invalid JSON payload" }, 400);
    }

    if (!Array.isArray(events)) {
      return json({ error: "Expected array of SendGrid events" }, 400);
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    let processedCount = 0;
    let duplicateCount = 0;
    let outOfOrderIgnored = 0;
    let retryRequested = false;

    for (const evt of events as Array<Record<string, unknown>>) {
      const eventName = String(evt.event || "").toLowerCase();
      const sgMessageId = String(evt.sg_message_id || "").split(".")[0].trim();
      const sgEventId = String(evt.sg_event_id || "").trim() || `${sgMessageId}:${eventName}:${evt.timestamp || ""}`;
      if (!sgEventId) continue;

      // 1. Atomic recoverable claim: distinguishes duplicate vs in_flight vs DB error
      const { data: claimState, error: claimErr } = await supabase.rpc("claim_sendgrid_webhook_event", {
        p_event_id: sgEventId,
        p_event_type: eventName,
        p_sg_message_id: sgMessageId || null,
        p_stale_seconds: 120,
      });

      if (claimErr) {
        throw new Error(`claim_sendgrid_webhook_event failed for ${sgEventId}: ${claimErr.message}`);
      }

      if (claimState === "duplicate") {
        duplicateCount++;
        continue;
      }

      if (claimState === "in_flight") {
        retryRequested = true;
        continue;
      }

      const evtUnix = Number(evt.timestamp);
      const eventAtDate = Number.isFinite(evtUnix) && evtUnix > 0 ? new Date(evtUnix * 1000) : new Date();
      const eventAtIso = eventAtDate.toISOString();
      const eventAgeSeconds = (Date.now() - eventAtDate.getTime()) / 1000;

      let targetStatus: string | null = null;
      if (eventName === "processed") targetStatus = "accepted";
      else if (eventName === "delivered") targetStatus = "delivered";
      else if (eventName === "deferred") targetStatus = "deferred";
      else if (eventName === "bounce") targetStatus = "bounced";
      else if (eventName === "dropped") targetStatus = "dropped";
      else if (eventName === "blocked" || eventName === "spamreport") targetStatus = "failed";

      const reason = String(evt.reason || evt.response || `SendGrid ${eventName}`);
      const rawCustomId = typeof evt.dispatch_log_id === "string" ? evt.dispatch_log_id.trim() : "";
      const customDispatchId = UUID_REGEX.test(rawCustomId) ? rawCustomId : null;

      try {
        if (!targetStatus) {
          // Non-tracked event type (e.g. open/click); mark cleanly processed without side effects
          const { error: markErr } = await supabase
            .from("sendgrid_webhook_events")
            .update({ processing_status: "processed", processed_at: new Date().toISOString(), last_error: null })
            .eq("event_id", sgEventId);
          if (markErr) throw new Error(markErr.message);
          processedCount++;
          continue;
        }

        // If early event arrived within 5 minutes before dispatch finalization, request retry rather than dropping;
        // if older (> 300s), allow unmatched archival after failing earlier correlation attempts.
        const allowUnmatched = eventAgeSeconds > 300;

        const { data: applyOutcome, error: applyErr } = await supabase.rpc("apply_sendgrid_event_atomic", {
          p_event_id: sgEventId,
          p_dispatch_log_id: customDispatchId,
          p_sg_message_id: sgMessageId || null,
          p_target_status: targetStatus,
          p_reason: reason,
          p_event_at: eventAtIso,
          p_allow_unmatched: allowUnmatched,
        });

        if (applyErr) {
          throw new Error(applyErr.message);
        }

        if (applyOutcome === "duplicate") {
          duplicateCount++;
          continue;
        }

        if (applyOutcome === "not_found_yet") {
          retryRequested = true;
          continue;
        }

        if (applyOutcome === "ignored_out_of_order") {
          outOfOrderIgnored++;
        } else {
          processedCount++;
        }
      } catch (eventErr) {
        const msg = (eventErr as Error).message || "Failed applying SendGrid webhook event";
        await supabase.rpc("mark_sendgrid_webhook_event_failed", {
          p_event_id: sgEventId,
          p_error: msg,
        });
        throw new Error(msg);
      }
    }

    if (retryRequested) {
      return json(
        {
          retryable: true,
          processed: processedCount,
          duplicates_ignored: duplicateCount,
          out_of_order_ignored: outOfOrderIgnored,
          message: "One or more events are in-flight or awaiting dispatch ledger visibility; please retry.",
        },
        503,
      );
    }

    return json({
      success: true,
      processed: processedCount,
      duplicates_ignored: duplicateCount,
      out_of_order_ignored: outOfOrderIgnored,
    });
  } catch (error) {
    console.error("SendGrid webhook error:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
