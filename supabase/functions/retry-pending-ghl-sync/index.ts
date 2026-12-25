// supabase/functions/retry-pending-ghl-sync/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GHL_URL =
  "https://services.leadconnectorhq.com/hooks/gzBOn3zsuXmXfVuB7BDs/webhook-trigger/bdcee232-6ae5-48ff-b739-3d3ff9afa777";
const MAX_ATTEMPTS = 5;

serve(async () => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: pendentes, error } = await supabase
    .from("contact_messages")
    .select("*")
    .eq("ghl_synced", false)
    .lt("ghl_attempts", MAX_ATTEMPTS)
    .order("created_at", { ascending: true })
    .limit(50);

  if (error) {
    console.error("Erro ao buscar pendentes:", error);
    return new Response("db error", { status: 500 });
  }

  let ok = 0;
  let fail = 0;

  for (const r of pendentes ?? []) {
    try {
      const res = await fetch(GHL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          first_name: r.first_name ?? "",
          email: r.email ?? "",
          phone: r.phone_number ?? "",
          main_problem: r.message ?? "",
        }),
      });

      const nextAttempts = (r.ghl_attempts ?? 0) + 1;

      if (res.ok) {
        await supabase
          .from("contact_messages")
          .update({
            ghl_synced: true,
            ghl_synced_at: new Date().toISOString(),
            ghl_sync_error: null,
            ghl_attempts: nextAttempts,
          })
          .eq("id", r.id);
        ok++;
      } else {
        await supabase
          .from("contact_messages")
          .update({
            ghl_sync_error: `HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`,
            ghl_attempts: nextAttempts,
          })
          .eq("id", r.id);
        fail++;
      }
    } catch (e) {
      await supabase
        .from("contact_messages")
        .update({
          ghl_sync_error: String(e).slice(0, 500),
          ghl_attempts: (r.ghl_attempts ?? 0) + 1,
        })
        .eq("id", r.id);
      fail++;
    }
  }

  console.log(
    `Retry GHL: ${ok} ok, ${fail} falhas, ${pendentes?.length ?? 0} processados`,
  );
  return new Response(
    JSON.stringify({ ok, fail, total: pendentes?.length ?? 0 }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});
