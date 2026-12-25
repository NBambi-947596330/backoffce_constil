import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  buildSignedReplyToAddress,
  buildStableOperationKey,
  classifyProviderOutcome,
  computeNextActionAt,
  DEFAULT_FOLLOWUP_STEPS,
  generateReplyTokenHex,
  isTerminalEstimateStatus,
  resolveEstimateReplyToAddress,
  stripDangerousHtml,
} from "./emailAutomationCore.ts";
import {
  buildCustomerEstimateEmailHtml,
  prepareVerifiedSigningSend,
  resolveAppOrigin,
  SigningSendValidationError,
} from "./estimateSigningCore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, idempotency-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return json({ error: "Missing Authorization header" }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const fireworksApiKey = Deno.env.get("FIREWORKS_API_KEY");

    if (!supabaseUrl || !supabaseKey) {
      return json({ error: "Server configuration missing" }, 500);
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    const token = authHeader.replace("Bearer ", "").trim();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return json({ error: "Unauthorized" }, 401);
    }

    // Separate request-scoped, user-authenticated Supabase client so SECURITY INVOKER RPCs resolve auth.uid() = user.id
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") || req.headers.get("apikey") || supabaseKey;
    const userScopedClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });

    const body = await req.json();
    const { action, estimate_page_id } = body;

    if (typeof action === "string" && action.startsWith("nylas-")) {
      return json(
        { error: "Nylas integration has been retired. Constil sends and tracks emails exclusively via SendGrid." },
        410,
      );
    }

    let pageData: any = null;
    if (["chat", "apply", "history"].includes(action)) {
      if (!estimate_page_id) {
        return json({ error: "estimate_page_id is required for this action" }, 400);
      }

      const { data, error: pageError } = await supabase
        .from("ai_estimate_results")
        .select("*, ai_estimates!inner(user_id)")
        .eq("id", estimate_page_id)
        .eq("ai_estimates.user_id", user.id)
        .single();

      if (pageError || !data) {
        return json({ error: "Estimate page not found" }, 404);
      }
      pageData = data;
    }

    const callAI = async (
      systemPrompt: string,
      userPrompt: string,
      model = "accounts/fireworks/models/gpt-oss-120b",
    ) => {
      if (!fireworksApiKey) throw new Error("FIREWORKS_API_KEY not configured");
      const res = await fetch("https://api.fireworks.ai/inference/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${fireworksApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || "AI Request Failed");
      return data.choices[0].message.content;
    };

    // --- Action: CHAT ---
    if (action === "chat") {
      const { query } = body;
      if (!query) return json({ error: "query is required" }, 400);

      const qa_system_prompt = `You are a helpful, data-bound Construction Cost Estimation Assistant.
      You are provided with a single source of truth called **ESTIMATE DATA** (in Markdown format).
      
      ESTIMATE DATA:
      ${pageData.output_markdown}

      CORE RULES:
      1. For questions asking about quantities, costs, or other details of the estimate, answer ONLY using information explicitly present in the ESTIMATE DATA. Use exact wording, quantities, and costs.
      2. If the user is asking to modify, change, update, increase, decrease, adjust, or edit any value:
         a. Check if the item is present in the ESTIMATE DATA.
         b. If present, state the change and instruct the user to click "Apply to Sheet".
         c. If NOT present, respond with: "The provided estimate doesn't contain information about this."
      3. If info is missing for a general question, respond with: "The provided estimate doesn't contain information about this."`;

      const responseText = await callAI(qa_system_prompt, query);

      const { data: chatRecord, error: insertError } = await supabase
        .from("ai_estimate_chatbot")
        .insert({
          estimate_page_id,
          user_id: user.id,
          query,
          response: { text: responseText },
        })
        .select()
        .single();

      if (insertError) throw insertError;

      return json({ status: true, data: chatRecord });
    }

    // --- Action: APPLY ---
    if (action === "apply") {
      const { conversation_history, query: user_query } = body;
      let finalQuery = user_query;
      if (!finalQuery && conversation_history?.messages?.length > 0) {
        finalQuery = conversation_history.messages[conversation_history.messages.length - 1].human;
      }

      const modifierPrompt = `You are an expert construction estimator. Your task is to apply specific modifications to a construction estimate based on a user's request.
      USER REQUEST: ${finalQuery || "Apply changes from history"}
      HISTORY: ${JSON.stringify(conversation_history)}
      CURRENT ESTIMATE DATA (JSON): ${JSON.stringify(pageData.output_json)}
      CURRENT ESTIMATE TEXT (MARKDOWN): ${pageData.output_markdown}
      Return ONLY raw JSON: { "requires_changes": true, "final_output": { "tables": [...] }, "updated_markdown": "..." }`;

      const aiResponse = await callAI("You are a JSON generator. Return only raw JSON.", modifierPrompt);
      const result = JSON.parse(aiResponse.replace(/```json|```/g, "").trim());

      if (result.requires_changes && result.final_output) {
        const tablePatch: Record<string, unknown> =
          result.final_output && typeof result.final_output === "object" && !Array.isArray(result.final_output)
            ? { tables: (result.final_output as Record<string, unknown>).tables ?? result.final_output }
            : { tables: result.final_output };

        const { data: mergeRes, error: mergeErr } = await userScopedClient.rpc("merge_estimate_page_fields", {
          p_page_id: estimate_page_id,
          p_patch: tablePatch,
          p_output_markdown: result.updated_markdown ?? null,
        });

        if (mergeErr || !mergeRes || mergeRes.status !== "persisted") {
          throw mergeErr || new Error("Atomic update merge_estimate_page_fields failed for AI chat apply.");
        }

        const { data: updatedPage, error: fetchError } = await userScopedClient
          .from("ai_estimate_results")
          .select("*")
          .eq("id", estimate_page_id)
          .single();

        if (fetchError) throw fetchError;

        return json({ status: true, massage: "updated", ai_response: updatedPage });
      }

      return json(
        { status: true, action: "chat", message: "No changes were made to the estimate.", ai_response: null },
        402,
      );
    }

    // --- Action: HISTORY ---
    if (action === "history") {
      const { data } = await supabase
        .from("ai_estimate_chatbot")
        .select("*")
        .eq("estimate_page_id", estimate_page_id)
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });
      return json({ status: true, data });
    }

    // --- Action: SUMMARIZE-EMAIL ---
    if (action === "summarize-email") {
      const { emailBody, attachmentsInfo } = body;
      const systemPrompt = `You are a concise email summarizer. Summarize the following email clearly and briefly in 2-4 sentences. If there are attachments listed in 'Attachments Info', explicitly mention what they are at the end of your summary. Do not output anything other than the summary.`;
      const userPrompt = `Email Content:\n${emailBody}\n\nAttachments Info: ${attachmentsInfo || "None"}`;

      const summary = await callAI(systemPrompt, userPrompt);
      return json({ status: true, summary });
    }

    // --- Action: SEND-EMAIL-CAPABILITIES (Pre-dispatch e-signing contract probe) ---
    if (action === "send-email-capabilities") {
      const sendgridConfigured = Boolean(Deno.env.get("SENDGRID_API_KEY"));
      try {
        const appOrigin = resolveAppOrigin(
          body.app_origin,
          req,
          Deno.env.get("APP_BASE_URL") || undefined,
          Deno.env.get("ALLOWED_APP_ORIGINS") || undefined,
        );
        return json(
          {
            ok: sendgridConfigured,
            contract: "link_only_signing_v1",
            signing_link_supported: true,
            pdf_attachment_disabled_for_signing: true,
            sendgrid_configured: sendgridConfigured,
            app_origin: appOrigin,
            ...(sendgridConfigured ? {} : { error: "SENDGRID_API_KEY is not configured." }),
          },
          sendgridConfigured ? 200 : 503,
        );
      } catch (capErr) {
        const status = capErr instanceof SigningSendValidationError ? capErr.statusCode : 500;
        return json(
          {
            ok: false,
            contract: "link_only_signing_v1",
            signing_link_supported: false,
            sendgrid_configured: sendgridConfigured,
            error: (capErr as Error).message || "E-signing origin configuration invalid.",
          },
          status,
        );
      }
    }

    // --- Action: SEND-EMAIL (Server-side SendGrid with pre-send reservation & backlog/terminal protection) ---
    if (action === "send-email") {
      const {
        email,
        recipientName,
        subject,
        pdfBase64,
        bodyText,
        publicUrl,
        projectId,
        estimateId,
        aiEstimateId,
        totalAmount,
        isManualFollowup,
      } = body;

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
        return json({ error: "Valid email is required" }, 400);
      }
      if (!pdfBase64 && !bodyText && !body.signing_request_id) {
        return json({ error: "Either pdfBase64, bodyText, or signing_request_id is required" }, 400);
      }

      const sendGridApiKey = Deno.env.get("SENDGRID_API_KEY");
      if (!sendGridApiKey) {
        return json({ error: "SENDGRID_API_KEY secret is not configured." }, 500);
      }

      const inboundDomain = Deno.env.get("SENDGRID_INBOUND_DOMAIN");
      const inboundHmacSecret = Deno.env.get("SENDGRID_INBOUND_HMAC_SECRET");

      const recipient = String(email).trim();
      const targetEstimateId = estimateId || null;
      const targetAiEstimateId = aiEstimateId || estimateId || null;

      let isTerminalEstimate = false;

      if (targetEstimateId) {
        const { data: ownedEst } = await supabase
          .from("estimates")
          .select("id, status")
          .eq("id", targetEstimateId)
          .eq("user_id", user.id)
          .maybeSingle();
        if (ownedEst) {
          isTerminalEstimate = isTerminalEstimateStatus(ownedEst.status);
        } else {
          const { data: ownedAi } = await supabase
            .from("ai_estimates")
            .select("id, status")
            .eq("id", targetEstimateId)
            .eq("user_id", user.id)
            .maybeSingle();
          if (!ownedAi) {
            return json({ error: "Estimate not found or forbidden" }, 404);
          }
          isTerminalEstimate = isTerminalEstimateStatus(ownedAi.status);
        }
      } else if (targetAiEstimateId) {
        const { data: ownedAi } = await supabase
          .from("ai_estimates")
          .select("id, status")
          .eq("id", targetAiEstimateId)
          .eq("user_id", user.id)
          .maybeSingle();
        if (ownedAi) {
          isTerminalEstimate = isTerminalEstimateStatus(ownedAi.status);
        }
      }

      // Resolve existing sequence read-only to preserve backlog quarantine & reply_token
      let existingFollowup: any = null;
      if (targetEstimateId || targetAiEstimateId) {
        if (targetEstimateId) {
          const { data: efByEst } = await supabase
            .from("estimate_followups")
            .select("*")
            .eq("user_id", user.id)
            .eq("estimate_id", targetEstimateId)
            .order("reply_token", { ascending: false, nullsFirst: false })
            .order("updated_at", { ascending: false })
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          existingFollowup = efByEst;
        }
        if (!existingFollowup && targetAiEstimateId) {
          const { data: efByAi } = await supabase
            .from("estimate_followups")
            .select("*")
            .eq("user_id", user.id)
            .eq("ai_estimate_id", targetAiEstimateId)
            .order("reply_token", { ascending: false, nullsFirst: false })
            .order("updated_at", { ascending: false })
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          existingFollowup = efByAi;
        }
      }

      const proposedReplyToken = existingFollowup?.reply_token || generateReplyTokenHex(12);
      const emailSubject =
        subject || `Construction Proposal & Budget Estimate - Project #${projectId || "Estimate"}`;
      const entityType = isManualFollowup ? "manual_followup" : "initial_estimate";

      // Stable user-scoped idempotency key (no Date.now())
      const stableKey = await buildStableOperationKey({
        explicitKey: body.idempotency_key || req.headers.get("Idempotency-Key"),
        userId: user.id,
        entityType,
        entityId: targetEstimateId || targetAiEstimateId || String(projectId || "ai"),
        recipients: [recipient],
        subject: emailSubject,
        contentSample: String(bodyText || pdfBase64 || "").slice(0, 512),
      });

      const resolvedRecipientName =
        recipientName || existingFollowup?.recipient_name || recipient.split("@")[0];

      const operationContext = {
        project_id: projectId || null,
        estimate_id: targetEstimateId,
        ai_estimate_id: targetAiEstimateId,
        recipient_email: recipient,
        recipient_name: resolvedRecipientName,
        subject: emailSubject,
        is_manual_followup: Boolean(isManualFollowup),
        total_amount: totalAmount ?? existingFollowup?.total_amount ?? null,
        is_terminal_estimate: isTerminalEstimate,
        followup_upserted: false,
      };

      const proposedDispatchId = crypto.randomUUID();
      const { data: reserveRows, error: reserveErr } = await supabase.rpc("reserve_email_dispatch_atomic", {
        p_dispatch_id: proposedDispatchId,
        p_user_id: user.id,
        p_entity_type: entityType,
        p_entity_id: targetEstimateId || targetAiEstimateId || null,
        p_followup_id: existingFollowup?.id || null,
        p_reminder_id: null,
        p_step_number: null,
        p_idempotency_key: stableKey,
        p_recipient_email: recipient,
        p_subject: emailSubject,
        p_body_preview: String(bodyText || "").slice(0, 280),
        p_allow_retry_failed: Boolean(body.retry_failed),
        p_execution_token: null,
        p_operation_context: operationContext,
        p_reply_token: proposedReplyToken,
      });

      if (reserveErr) {
        return json({ error: `Dispatch reservation failed: ${reserveErr.message}` }, 500);
      }

      const reserve = Array.isArray(reserveRows) ? reserveRows[0] : reserveRows;
      const dispatchLogId = reserve?.dispatch_id || proposedDispatchId;
      const activeReplyToken = reserve?.existing_reply_token || proposedReplyToken;
      const replyToAddress = await resolveEstimateReplyToAddress({
        replyToken: activeReplyToken,
        inboundDomain,
        hmacSecret: inboundHmacSecret,
        imapUser: Deno.env.get("FOLLOWUP_IMAP_USER"),
      });

      if (reserve?.outcome === "blocked_ambiguous") {
        return json(
          {
            error: "A SendGrid request for this email is already in progress or had an ambiguous timeout. Check Delivery Logs before resending.",
            ambiguous: true,
          },
          409,
        );
      }

      if (reserve?.outcome === "already_accepted" && reserve?.post_send_reconciled === true) {
        const prevCtx = (reserve.existing_operation_context || {}) as Record<string, unknown>;
        return json({
          status: true,
          deduplicated: true,
          delivery_status: reserve.existing_status || "accepted",
          provider: "sendgrid",
          message_id: reserve.existing_message_id || null,
          followup: existingFollowup,
          signing_request_id: prevCtx.signing_request_id || null,
          signing_url: prevCtx.signing_url || null,
          signing_link_sent: Boolean(prevCtx.signing_url),
          message: "Email was already accepted by SendGrid for this operation.",
        });
      }

      const reconcilingAfterCrash = reserve?.outcome === "already_accepted";
      if (!reconcilingAfterCrash && reserve?.outcome !== "reserved") {
        return json({ error: "Email previously failed permanently. Change request or supply retry_failed=true to retry." }, 409);
      }

      const prevCtx = (reserve?.existing_operation_context || {}) as Record<string, unknown>;
      let activeSigningRequestId: string | null = (prevCtx.signing_request_id as string) || null;
      let activeSigningUrl: string | null = (prevCtx.signing_url as string) || null;
      let finalPdfBase64: string | null =
        typeof pdfBase64 === "string" && pdfBase64.trim().length > 0
          ? String(pdfBase64).replace(/^data:[^;]+;base64,/, "").trim()
          : null;

      if (!reconcilingAfterCrash && !isManualFollowup) {
        try {
          const appOrigin = resolveAppOrigin(
            body.app_origin,
            req,
            Deno.env.get("APP_BASE_URL") || undefined,
            Deno.env.get("ALLOWED_APP_ORIGINS") || undefined,
          );
          const verifiedSend = await prepareVerifiedSigningSend({
            supabase,
            ownerUserId: user.id,
            sendChannel: "ai-chat",
            recipientEmail: recipient,
            recipientName: resolvedRecipientName,
            estimateId: targetEstimateId,
            aiEstimateId: targetAiEstimateId,
            estimatePageId: estimate_page_id || null,
            estimateTitle: body.estimate_title || `Estimate #${projectId || "Proposal"}`,
            projectId: projectId ? String(projectId) : null,
            totalAmount: typeof totalAmount === "number" ? totalAmount : Number(totalAmount || 0) || null,
            currencySymbol: body.currency_symbol || "$",
            documentUrl: publicUrl ? String(publicUrl) : null,
            reviewSnapshot: body.review_snapshot || {
              estimateTitle: body.estimate_title || `Estimate #${projectId || "Proposal"}`,
              projectId: projectId || "",
              preparedFor: resolvedRecipientName,
              pricing: { total: totalAmount ?? 0 },
            },
            signaturePlacement: body.signature_placement || null,
            suppliedSigningRequestId:
              typeof body.signing_request_id === "string" && body.signing_request_id.trim()
                ? body.signing_request_id.trim()
                : null,
            suppliedSigningUrl: typeof body.signing_url === "string" ? body.signing_url.trim() : null,
            suppliedPdfBase64: finalPdfBase64,
            suppliedPdfSha256: typeof body.sent_pdf_sha256 === "string" ? body.sent_pdf_sha256.trim() : null,
            appOrigin,
          });
          activeSigningRequestId = verifiedSend.signingRequestId;
          activeSigningUrl = verifiedSend.signingUrl;
          finalPdfBase64 = verifiedSend.pdfBase64;
          await supabase.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: dispatchLogId,
            p_user_id: user.id,
            p_patch: {
              signing_request_id: activeSigningRequestId,
              signing_url: activeSigningUrl,
              sent_pdf_sha256: verifiedSend.sentPdfSha256,
            },
            p_mark_reconciled: false,
          });
        } catch (prepErr) {
          const reason = (prepErr as Error).message || "Failed preparing verified signing snapshot";
          await supabase.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: dispatchLogId,
            p_status: "failed",
            p_provider_message_id: null,
            p_error_message: reason,
            p_ambiguous: false,
          });
          const status = prepErr instanceof SigningSendValidationError ? prepErr.statusCode : 500;
          return json({ error: reason }, status);
        }
      }

      if (body.require_signing_link === true && (!activeSigningRequestId || !activeSigningUrl)) {
        await supabase.rpc("finalize_dispatch_log_atomic", {
          p_dispatch_id: dispatchLogId,
          p_status: "failed",
          p_provider_message_id: null,
          p_error_message: "Signing link could not be prepared for this estimate send.",
          p_ambiguous: false,
        });
        return json({ error: "Signing link is required but could not be prepared." }, 400);
      }

      let acceptedMessageId: string | null = reserve?.existing_message_id || null;
      if (!reconcilingAfterCrash) {

      const { data: senderProfile } = await supabase
        .from("profiles")
        .select("company_name")
        .eq("user_id", user.id)
        .maybeSingle();
      const senderCompanyName =
        (typeof senderProfile?.company_name === "string" && senderProfile.company_name.trim()) ||
        (typeof body.review_snapshot?.preparedBy === "string" && body.review_snapshot.preparedBy.trim()) ||
        (typeof body.review_snapshot?.companyName === "string" && body.review_snapshot.companyName.trim()) ||
        "CONSTIL Estimating Portal";

      const htmlBody = buildCustomerEstimateEmailHtml({
        bodyText: bodyText ? String(bodyText) : null,
        signingUrl: activeSigningUrl,
        documentUrl: activeSigningUrl ? null : publicUrl ? String(publicUrl) : null,
        estimateNumber: projectId ? String(projectId) : null,
        recipientName: resolvedRecipientName,
        referenceToken: activeReplyToken,
        companyName: senderCompanyName,
      });

      const sgBody: Record<string, unknown> = {
        personalizations: [
          {
            to: [{ email: recipient }],
            custom_args: {
              dispatch_log_id: dispatchLogId,
              user_id: user.id,
              entity_type: entityType,
              ...(existingFollowup?.id ? { followup_id: existingFollowup.id } : {}),
            },
          },
        ],
        from: { email: "support@constil.com", name: senderCompanyName },
        subject: emailSubject,
        content: [{ type: "text/html", value: htmlBody }],
      };

      if (replyToAddress) {
        sgBody.reply_to = { email: replyToAddress, name: senderCompanyName };
      }
      // Do NOT attach any PDF when sending a customer signing link email
      if (finalPdfBase64 && (!activeSigningUrl || isManualFollowup)) {
        sgBody.attachments = [
          {
            content: finalPdfBase64,
            filename: `Proposal_${projectId || "Estimate"}.pdf`,
            type: "application/pdf",
            disposition: "attachment",
          },
        ];
      }

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), 15000);
      let sgRes: Response;
      try {
        sgRes = await fetch("https://api.sendgrid.com/v3/mail/send", {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sendGridApiKey}`,
          },
          body: JSON.stringify(sgBody),
        });
      } catch (fetchErr) {
        clearTimeout(timeoutHandle);
        const outcome = classifyProviderOutcome({
          provider: "sendgrid",
          timedOut: (fetchErr as Error)?.name === "AbortError",
          networkAbortAfterWrite: true,
        });
        await supabase.rpc("finalize_dispatch_log_atomic", {
          p_dispatch_id: dispatchLogId,
          p_status: "ambiguous",
          p_provider_message_id: null,
          p_error_message: outcome.reason,
          p_ambiguous: true,
        });
        return json({ error: outcome.reason, ambiguous: true }, 504);
      }
      clearTimeout(timeoutHandle);

      const sgText = await sgRes.text();
      const outcome = classifyProviderOutcome({
        provider: "sendgrid",
        httpStatus: sgRes.status,
        responseBody: sgText,
        responseHeaders: {
          "x-message-id": sgRes.headers.get("x-message-id") || undefined,
        },
      });

      if (outcome.kind !== "accepted") {
        const isAmb = outcome.kind === "ambiguous";
        await supabase.rpc("finalize_dispatch_log_atomic", {
          p_dispatch_id: dispatchLogId,
          p_status: isAmb ? "ambiguous" : "failed",
          p_provider_message_id: null,
          p_error_message: outcome.reason,
          p_ambiguous: isAmb,
        });
        return json({ error: outcome.reason, ambiguous: isAmb }, sgRes.status || 502);
      }

      const { error: finErr } = await supabase.rpc("finalize_dispatch_log_atomic", {
        p_dispatch_id: dispatchLogId,
        p_status: "accepted",
        p_provider_message_id: outcome.messageId || null,
        p_error_message: null,
        p_ambiguous: false,
      });
      if (finErr) {
        return json({ error: `Email accepted by SendGrid but failed finalizing dispatch log: ${finErr.message}` }, 500);
      }
      acceptedMessageId = outcome.messageId || null;
      }

      const nowIso = new Date().toISOString();
      const { data: activeTpl } = await supabase
        .from("followup_templates")
        .select("*")
        .eq("user_id", user.id)
        .eq("is_active", true)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const steps =
        Array.isArray(activeTpl?.steps) && activeTpl.steps.length > 0 ? activeTpl.steps : DEFAULT_FOLLOWUP_STEPS;
      const tplTz = activeTpl?.timezone || "UTC";

      const newCount = isManualFollowup ? Number(existingFollowup?.followup_count || 0) + 1 : 0;
      const newEvent = {
        sent_at: nowIso,
        dispatch_id: dispatchLogId,
        subject: emailSubject,
        recipient_email: recipient,
        recipient_name: resolvedRecipientName,
        message_id: acceptedMessageId || dispatchLogId,
        provider: "sendgrid",
        delivery_status: "accepted",
        type: isManualFollowup ? "followup" : "initial",
        body: bodyText || `Sent estimate proposal PDF for project #${projectId || "Estimate"}`,
      };

      const baseSentAt = isManualFollowup ? existingFollowup?.sent_at || nowIso : nowIso;
      const stepIdx = isManualFollowup ? newCount : 0;
      const nextStepObj = steps[stepIdx] || null;
      let nextActionAt: string | null = nextStepObj
        ? computeNextActionAt({
            baseTimestamp: baseSentAt,
            delayValue: nextStepObj.delay_value,
            delayUnit: nextStepObj.delay_unit,
            timezone: tplTz,
          })
        : null;
      if (nextActionAt && new Date(nextActionAt).getTime() <= Date.now()) {
        nextActionAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      }

      // Preserve backlog quarantine & terminal/replied states atomically inside Postgres (idempotent on crash retry)
      const { data: savedFollowup, error: upsertErr } = await supabase.rpc(
        "upsert_followup_after_manual_send_atomic",
        {
          p_user_id: user.id,
          p_estimate_id: targetEstimateId,
          p_ai_estimate_id: targetAiEstimateId,
          p_recipient_email: recipient,
          p_recipient_name: resolvedRecipientName,
          p_subject: emailSubject,
          p_message_id: acceptedMessageId || dispatchLogId,
          p_reply_token: activeReplyToken,
          p_total_amount: totalAmount ?? existingFollowup?.total_amount ?? null,
          p_template_id: activeTpl?.id || existingFollowup?.template_id || null,
          p_timezone: tplTz,
          p_is_manual_followup: Boolean(isManualFollowup),
          p_followup_count: newCount,
          p_next_step: nextStepObj ? stepIdx + 1 : Math.max(1, stepIdx),
          p_next_action_at: nextActionAt,
          p_has_next_step: Boolean(nextStepObj),
          p_is_terminal_estimate: isTerminalEstimate,
          p_history_event: newEvent,
        },
      );

      if (upsertErr) {
        return json({ error: `SendGrid accepted email but failed recording follow-up sequence: ${upsertErr.message}` }, 500);
      }

      const { error: recErr } = await supabase.rpc("update_dispatch_operation_context_atomic", {
        p_dispatch_id: dispatchLogId,
        p_user_id: user.id,
        p_patch: { followup_upserted: true },
        p_mark_reconciled: true,
      });
      if (recErr) {
        console.warn("Non-fatal dispatch reconciliation checkpoint warning:", recErr.message);
      }

      return json({
        status: true,
        delivery_status: "accepted",
        provider: "sendgrid",
        message_id: acceptedMessageId,
        reconciled_after_crash: reconcilingAfterCrash,
        deduplicated: reconcilingAfterCrash,
        followup: savedFollowup,
        signing_request_id: activeSigningRequestId,
        signing_url: activeSigningUrl,
        signing_link_sent: Boolean(activeSigningUrl),
        message: reconcilingAfterCrash
          ? "Reconciled post-send state for already-accepted SendGrid delivery without resending"
          : "Email accepted for delivery via SendGrid",
      });
    }

    return json({ error: "Invalid action" }, 400);
  } catch (error) {
    return json({ status: false, error: (error as Error).message }, 500);
  }
});
