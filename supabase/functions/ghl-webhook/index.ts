// supabase/functions/ghl-webhook/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  createClient,
  SupabaseClient,
} from "https://esm.sh/@supabase/supabase-js@2";

// ============================================================================
// INTERFACES & TYPES
// ============================================================================
interface CustomField {
  id: string;
  field_value: string;
}

interface GhlContact {
  id: string;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  customFields?: CustomField[];
}

interface WebhookPayload {
  webhookId?: string;
  contact?: GhlContact;
  id?: string;
  email?: string;
  phone?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================
function extractContact(payload: WebhookPayload): GhlContact | null {
  const c = payload.contact ?? (payload as unknown as GhlContact);
  return c?.id ? c : null;
}

function buildFullName(c: GhlContact): string | null {
  if (c.name?.trim()) return c.name.trim();
  const composed = `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim();
  return composed || null;
}

function normalizeEmail(email?: string | null): string | null {
  if (!email) return null;
  const e = email.trim().toLowerCase();
  return e || null;
}

// Extrai o valor de um custom field baseado no ID (Key) definido no GHL
function getCustomField(
  fields: CustomField[] | undefined,
  key: string,
): string | null {
  if (!fields) return null;
  const field = fields.find((f) => f.id === key);
  return field ? field.field_value : null;
}

// ============================================================================
// CORE LOGIC: Sync Contact
// ============================================================================
async function syncContact(
  supabase: SupabaseClient,
  contact: GhlContact,
  webhookId: string | null,
  payload: any,
): Promise<{ created: boolean; skipped: boolean }> {
  const email = normalizeEmail(contact.email);
  const fullName = buildFullName(contact);

  // 1. Idempotency Check
  if (webhookId) {
    const { data: dup } = await supabase
      .from("ghl_contacts")
      .select("id")
      .eq("last_webhook_id", webhookId)
      .maybeSingle();
    if (dup) return { created: false, skipped: true };
  }

  // 2. Lookup existing contact
  let existing = (
    await supabase
      .from("ghl_contacts")
      .select("id, profile_id, ghl_contact_id")
      .eq("ghl_contact_id", contact.id)
      .maybeSingle()
  ).data;

  if (!existing && email) {
    existing = (
      await supabase
        .from("ghl_contacts")
        .select("id, profile_id, ghl_contact_id")
        .is("ghl_contact_id", null)
        .ilike("email", email)
        .maybeSingle()
    ).data;
  }

  // 3. Extrair Custom Fields do GHL
  const leadSource = getCustomField(contact.customFields, "lead_source");
  const consentStatus = getCustomField(contact.customFields, "consent_status");
  const emailVerification = getCustomField(
    contact.customFields,
    "email_verification",
  );
  const waveNumberRaw = getCustomField(contact.customFields, "wave_number");
  const leadScoreRaw = getCustomField(contact.customFields, "lead_score");

  const waveNumber = waveNumberRaw ? parseInt(waveNumberRaw) : null;
  const leadScore = leadScoreRaw ? parseInt(leadScoreRaw) : null;

  // 4. Se o perfil existir na tabela profiles, atualizamos os campos
  let profileId = existing?.profile_id ?? null;
  if (!profileId && email) {
    const { data: profile } = await supabase
      .from("profiles")
      .select("id")
      .ilike("email", email)
      .maybeSingle();
    profileId = profile?.id || null;
  }

  if (profileId) {
    const { error: profileError } = await supabase
      .from("profiles")
      .update({
        lead_source: leadSource,
        consent_status: consentStatus,
        email_verification: emailVerification,
        wave_number: waveNumber,
        lead_score: leadScore,
      })
      .eq("id", profileId);

    if (profileError) {
      console.error("Erro ao atualizar profiles:", profileError);
    }
  }

  // 5. Preparar dados para a tabela ghl_contacts
  const baseData = {
    ghl_contact_id: contact.id,
    profile_id: profileId,
    email,
    phone: contact.phone ?? null,
    full_name: fullName,
    sync_status: "synced",
    origem: "ghl_webhook",
    sincronizado_em: new Date().toISOString(),
    last_webhook_id: webhookId,
    last_event_at: new Date().toISOString(),
    raw_payload: payload,
    error_message: null,
    error_payload: null,
    error_resolved: true,
    error_at: null,
  };

  // 6. Upsert na ghl_contacts
  if (existing) {
    const { error } = await supabase
      .from("ghl_contacts")
      .update(baseData)
      .eq("id", existing.id);
    if (error) throw error;
    return { created: false, skipped: false };
  }

  const { error } = await supabase.from("ghl_contacts").insert(baseData);
  if (error) throw error;
  return { created: true, skipped: false };
}

// ============================================================================
// MAIN HANDLER
// ============================================================================
serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const expectedKey = Deno.env.get("GHL_WEBHOOK_SECRET");
  const receivedKey = req.headers.get("x-webhook-secret");
  if (expectedKey && receivedKey !== expectedKey) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  let payload: WebhookPayload;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const contact = extractContact(payload);
  if (!contact) {
    return new Response(JSON.stringify({ error: "Missing contact.id" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !supabaseKey) {
    return new Response(
      JSON.stringify({ error: "Missing Supabase ENV variables" }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  try {
    const result = await syncContact(
      supabase,
      contact,
      payload.webhookId ?? null,
      payload,
    );

    return new Response(JSON.stringify({ ok: true, ...result }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (err: any) {
    const message =
      err?.message || err?.details || err?.hint || JSON.stringify(err);
    console.error("SYNC_ERROR_DEBUG:", message);

    try {
      await supabase.from("ghl_contacts").upsert(
        {
          ghl_contact_id: contact.id,
          email: normalizeEmail(contact.email),
          phone: contact.phone ?? null,
          full_name: buildFullName(contact),
          sync_status: "error",
          origem: "ghl_webhook",
          last_webhook_id: payload.webhookId ?? null,
          last_event_at: new Date().toISOString(),
          raw_payload: payload,
          error_message: message,
          error_payload: payload,
          error_resolved: false,
          error_at: new Date().toISOString(),
        },
        { onConflict: "ghl_contact_id" },
      );
    } catch (dbErr) {
      console.error("FAILED TO LOG ERROR TO DB:", dbErr);
    }

    return new Response(
      JSON.stringify({
        ok: false,
        error: message,
      }),
      {
        headers: { "Content-Type": "application/json" },
        status: 500,
      },
    );
  }
});
