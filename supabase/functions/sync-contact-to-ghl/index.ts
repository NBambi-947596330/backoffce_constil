// supabase/functions/sync-contact-to-ghl/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GHL_URL =
  "https://services.leadconnectorhq.com/hooks/gzBOn3zsuXmXfVuB7BDs/webhook-trigger/bdcee232-6ae5-48ff-b739-3d3ff9afa777";

serve(async (req) => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const payload = await req.json();

    if (payload.type !== "INSERT" || !payload.record) {
      return new Response("ignored", { status: 200 });
    }

    const r = payload.record;

    // 🔎 Mapeamento para o formato EXIGIDO pelo GHL
    const ghlPayload = {
      first_name: r.first_name ?? "",
      email: r.email ?? "",
      phone: r.phone_number ?? "",
      main_problem: r.message ?? "",
    };

    const res = await fetch(GHL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ghlPayload),
    });

    const nextAttempts = (r.ghl_attempts ?? 0) + 1;

    if (!res.ok) {
      const errText = await res.text();

      const { error: updateError } = await supabase
        .from("contact_messages")
        .update({
          ghl_synced: false,
          ghl_sync_error: `HTTP ${res.status}: ${errText.slice(0, 500)}`,
          ghl_attempts: nextAttempts,
        })
        .eq("id", r.id);

      if (updateError) {
        console.error("Falha ao marcar erro no DB:", updateError);
      } else {
        console.warn(`GHL falhou (tentativa ${nextAttempts}) para ${r.email}`);
      }

      // Retorna 200 mesmo assim: o retry real é feito pelo Cron
      return new Response("ghl failed, marked for retry", { status: 200 });
    }

    // ✅ Sucesso → marca como sincronizado
    const { error: updateError } = await supabase
      .from("contact_messages")
      .update({
        ghl_synced: true,
        ghl_synced_at: new Date().toISOString(),
        ghl_sync_error: null,
        ghl_attempts: nextAttempts,
      })
      .eq("id", r.id);

    if (updateError) {
      console.error("GHL OK, mas falha ao marcar sucesso no DB:", updateError);
      return new Response("ok but db update failed", { status: 500 });
    }

    console.log(`Sincronizado com GHL: ${r.email}`);
    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error("sync-contact-to-ghl erro:", err);
    return new Response("error", { status: 500 });
  }
});
