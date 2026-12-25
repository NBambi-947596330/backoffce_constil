// Endpoint DESATIVADO em 2026-12-25.
// Devolvia SUPABASE_SERVICE_ROLE_KEY no corpo HTTP a qualquer conta com papel
// admin; em conjunto com promote-to-admin permitia a qualquer conta autenticada
// obter a chave de serviço. Um segredo de ambiente nunca deve ser exposto por
// HTTP. A rota fica a responder 410; a chave deve ser RODADA no Supabase.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

Deno.serve((req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  return new Response(
    JSON.stringify({
      error: "Endpoint disabled for security reasons: secrets are not delivered over HTTP.",
    }),
    {
      status: 410,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
});
