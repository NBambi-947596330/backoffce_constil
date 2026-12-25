import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  extractReplyCorrelationFromInputs,
  normalizeEmailAddress,
  verifyBasicAuthHeader,
  verifySignedReplyToken,
} from "./emailAutomationCore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function stripHtmlBasic(html: string): string {
  return String(html || "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isAutomatedBounceOrLoop(fromEmail: string, rawHeaders: string): boolean {
  const lowerFrom = fromEmail.toLowerCase();
  if (
    lowerFrom.startsWith("mailer-daemon@") ||
    lowerFrom.startsWith("postmaster@") ||
    lowerFrom.endsWith("@constil.com")
  ) {
    return true;
  }
  if (/^Auto-Submitted:\s*(auto-replied|auto-generated)/im.test(rawHeaders)) {
    return true;
  }
  return false;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const basicUser = Deno.env.get("SENDGRID_INBOUND_BASIC_USER");
    const basicPass = Deno.env.get("SENDGRID_INBOUND_BASIC_PASS");
    const hmacSecret = Deno.env.get("SENDGRID_INBOUND_HMAC_SECRET");

    if (!supabaseUrl || !supabaseKey || !basicUser || !basicPass || !hmacSecret) {
      return json({ error: "SendGrid Inbound Parse configuration incomplete" }, 500);
    }

    // Strict fail-closed HTTP Basic Authentication configured on the SendGrid Inbound Parse URL
    const authHeader = req.headers.get("Authorization");
    if (!verifyBasicAuthHeader(authHeader, basicUser, basicPass)) {
      return new Response(JSON.stringify({ error: "Unauthorized inbound parse request" }), {
        status: 401,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Basic realm="Constil SendGrid Inbound Parse"',
        },
      });
    }

    const contentType = req.headers.get("content-type") || "";
    let fromRaw = "";
    let toRaw = "";
    let ccRaw = "";
    let envelopeRaw = "";
    let headersRaw = "";
    let subject = "";
    let textBody = "";
    let htmlBody = "";

    if (contentType.includes("multipart/form-data") || contentType.includes("application/x-www-form-urlencoded")) {
      const form = await req.formData();
      fromRaw = String(form.get("from") || "");
      toRaw = String(form.get("to") || "");
      ccRaw = String(form.get("cc") || "");
      envelopeRaw = String(form.get("envelope") || "");
      headersRaw = String(form.get("headers") || "");
      subject = String(form.get("subject") || "");
      textBody = String(form.get("text") || "");
      htmlBody = String(form.get("html") || "");
    } else {
      const body = await req.json().catch(() => ({}));
      fromRaw = String(body.from || "");
      toRaw = String(body.to || "");
      ccRaw = String(body.cc || "");
      envelopeRaw = typeof body.envelope === "string" ? body.envelope : JSON.stringify(body.envelope || "");
      headersRaw = String(body.headers || "");
      subject = String(body.subject || "");
      textBody = String(body.text || "");
      htmlBody = String(body.html || "");
    }

    const senderEmail = normalizeEmailAddress(fromRaw);
    if (!senderEmail || isAutomatedBounceOrLoop(senderEmail, headersRaw)) {
      return json({ success: true, ignored: true, reason: "automated_or_invalid_sender" });
    }

    // Extract & cryptographically verify unique Reply-To correlation token
    const candidates = extractReplyCorrelationFromInputs([toRaw, ccRaw, envelopeRaw, headersRaw]);
    let verifiedMatch: { token: string; address: string } | null = null;
    for (const candidate of candidates) {
      const validSig = await verifySignedReplyToken(candidate.token, candidate.signature, hmacSecret);
      if (validSig) {
        verifiedMatch = { token: candidate.token, address: candidate.address };
        break;
      }
    }

    if (!verifiedMatch) {
      return json({ success: true, ignored: true, reason: "no_verified_reply_correlation_token" });
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    // Strictly resolve sequence by verified unique reply_token; surface DB errors as HTTP 500
    const { data: followup, error: efErr } = await supabase
      .from("estimate_followups")
      .select("id, user_id")
      .eq("reply_token", verifiedMatch.token)
      .maybeSingle();

    if (efErr) {
      throw new Error(`Failed loading follow-up by reply_token: ${efErr.message}`);
    }

    if (!followup || !followup.user_id) {
      return json({ success: true, ignored: true, reason: "correlation_token_not_found" });
    }

    const msgIdMatch = headersRaw.match(/^Message-ID:\s*<?([^>\r\n]+)>?/im);
    const headerMsgId = msgIdMatch?.[1]?.trim() || "";
    const eventKey = await sha256Hex(
      headerMsgId
        ? `${verifiedMatch.token}:${headerMsgId}`
        : `${verifiedMatch.token}:${senderEmail}:${subject}:${textBody.slice(0, 200)}`,
    );

    // 1. Atomic recoverable inbound claim: distinguishes duplicate vs in_flight vs DB error
    const { data: claimState, error: claimErr } = await supabase.rpc("claim_sendgrid_inbound_event", {
      p_event_key: eventKey,
      p_user_id: followup.user_id,
      p_followup_id: followup.id,
      p_sender_email: senderEmail,
      p_recipient_address: verifiedMatch.address,
      p_subject: subject || "(No Subject)",
      p_stale_seconds: 120,
    });

    if (claimErr) {
      throw new Error(`claim_sendgrid_inbound_event failed: ${claimErr.message}`);
    }

    if (claimState === "duplicate") {
      return json({ success: true, duplicate: true });
    }

    if (claimState === "in_flight") {
      return json({ retryable: true, message: "Inbound reply currently being processed" }, 503);
    }

    const nowIso = new Date().toISOString();
    const cleanReplyText = (textBody || stripHtmlBasic(htmlBody) || "").trim();

    // 2. Single atomic transaction updates raw_emails, fences active worker, stops follow-up, logs notification & marks processed
    const { data: recordResult, error: recordErr } = await supabase.rpc("record_sendgrid_inbound_reply_atomic", {
      p_event_key: eventKey,
      p_followup_id: followup.id,
      p_sender_email: senderEmail,
      p_recipient_address: verifiedMatch.address,
      p_subject: subject || "(No Subject)",
      p_body: cleanReplyText,
      p_provider_msg_id: headerMsgId || `sg_inbound_${eventKey}`,
      p_now: nowIso,
    });

    if (recordErr) {
      await supabase.rpc("mark_sendgrid_inbound_event_failed", {
        p_event_key: eventKey,
        p_error: recordErr.message,
      });
      throw new Error(`record_sendgrid_inbound_reply_atomic failed: ${recordErr.message}`);
    }

    if (recordResult?.duplicate === true) {
      return json({ success: true, duplicate: true });
    }

    return json({
      success: true,
      matched_followup_id: followup.id,
      status: recordResult?.status || "replied",
    });
  } catch (error) {
    console.error("SendGrid inbound parse error:", error);
    return json({ error: (error as Error).message }, 500);
  }
});
