// supabase/functions/reconcile-ghl-contacts/index.ts
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GHL_API_KEY = Deno.env.get("GHL_API_KEY");
const GHL_LOCATION_ID = Deno.env.get("GHL_LOCATION_ID");
const GHL_API_URL = "https://services.leadconnectorhq.com/contacts/";

serve(async (req) => {
  console.log("--- INICIANDO RECONCILIAÇÃO ---");

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("TEMP_SERVICE_KEY") ??
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
      "",
  );

  try {
    // 1. Procurar perfis que NÃO estão sincronizados
    const { data: profiles, error: fetchError } = await supabase
      .from("profiles")
      .select("id, email, phone, full_name")
      .neq("ghl_sync_status", "synced")
      .limit(20);

    if (fetchError) throw fetchError;

    if (!profiles || profiles.length === 0) {
      console.log("Nenhum perfil pendente encontrado.");
      return new Response(
        JSON.stringify({ message: "All profiles are already synced!" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    console.log(
      `Encontrados ${profiles.length} perfis pendentes. A processar...`,
    );
    const results = [];

    // 2. Loop pelos perfis pendentes
    for (const profile of profiles) {
      try {
        console.log(`A processar perfil: ${profile.email}`);

        // Garante que a linha em ghl_contacts existe (faz upsert)
        const { data: contactRow, error: upsertError } = await supabase
          .from("ghl_contacts")
          .upsert(
            {
              profile_id: profile.id,
              email: profile.email,
              phone: profile.phone,
              full_name: profile.full_name,
              sync_status: "pending",
              origem: "app_profile",
            },
            { onConflict: "profile_id" },
          )
          .select()
          .single();

        if (upsertError) {
          console.error(`Erro no upsert para ${profile.email}:`, upsertError);
          throw upsertError;
        }

        // 3. Enviar para o GHL
        const nameParts = (profile.full_name || "").trim().split(" ");
        const firstName = nameParts[0] || "Unknown";
        const lastName = nameParts.slice(1).join(" ") || "";

        const ghlResponse = await fetch(GHL_API_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${GHL_API_KEY}`,
            Version: "2021-07-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            locationId: GHL_LOCATION_ID,
            firstName,
            lastName,
            email: profile.email,
            phone: profile.phone,
          }),
        });

        // 4. Lidar com Duplicados ou Sucesso
        if (!ghlResponse.ok) {
          const errorText = await ghlResponse.text();

          // Lógica para contactos duplicados
          if (
            errorText.includes("duplicated contacts") ||
            errorText.includes("duplicate")
          ) {
            console.log(
              `Contacto duplicado no GHL para ${profile.email}. A procurar ID...`,
            );

            const searchResponse = await fetch(
              `https://services.leadconnectorhq.com/contacts/?locationId=${GHL_LOCATION_ID}&query=${profile.email}`,
              {
                method: "GET",
                headers: {
                  Authorization: `Bearer ${GHL_API_KEY}`,
                  Version: "2021-07-28",
                  "Content-Type": "application/json",
                },
              },
            );

            const searchData = await searchResponse.json();
            const existingContact = searchData.contacts?.[0];

            if (existingContact) {
              const now = new Date().toISOString();
              await supabase
                .from("ghl_contacts")
                .update({
                  ghl_contact_id: existingContact.id,
                  sync_status: "synced",
                  sincronizado_em: now,
                  error_message:
                    "Contact already existed in GHL. Linked to existing ID.",
                  error_resolved: true,
                })
                .eq("id", contactRow.id);

              results.push({
                profile_id: profile.id,
                status: "success_linked",
                ghl_id: existingContact.id,
              });
              continue;
            }
          }

          // Se for outro erro do GHL, regista e avança
          console.error(`Erro na API do GHL para ${profile.email}:`, errorText);
          throw new Error(`GHL API Error: ${errorText}`);
        }

        const ghlData = await ghlResponse.json();
        const now = new Date().toISOString();

        // 5. Sucesso Absoluto
        await supabase
          .from("ghl_contacts")
          .update({
            ghl_contact_id: ghlData.contact?.id,
            sync_status: "synced",
            sincronizado_em: now,
            error_message: null,
            error_resolved: true,
          })
          .eq("id", contactRow.id);

        results.push({
          profile_id: profile.id,
          status: "success",
          ghl_id: ghlData.contact?.id,
        });
      } catch (err: any) {
        console.error(`Erro ao processar ${profile.email}:`, err.message);
        // Regista o erro na base de dados
        const now = new Date().toISOString();
        await supabase
          .from("ghl_contacts")
          .update({
            sync_status: "error",
            error_message: err.message,
            error_resolved: false,
            error_at: now,
          })
          .eq("profile_id", profile.id);

        results.push({
          profile_id: profile.id,
          status: "error",
          message: err.message,
        });
      }
    }

    console.log("--- RECONCILIAÇÃO CONCLUÍDA ---");
    return new Response(
      JSON.stringify({
        success: true,
        total_checked: profiles.length,
        results,
      }),
      { headers: { "Content-Type": "application/json" }, status: 200 },
    );
  } catch (err: any) {
    console.error("ERRO FATAL NA FUNÇÃO:", err.message);
    return new Response(JSON.stringify({ error: err.message }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
