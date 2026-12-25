// Endpoint DESATIVADO em 2026-12-25.
// A implementação anterior permitia que qualquer sessão autenticada
// promovesse o próprio utilizador a admin (auto-escalada de privilégios).
// Mantemos a rota a responder 410 para não transformar chamadas antigas em 404
// enquanto os catálogos/administração são limpos. A promoção de papéis deve ser
// feita por um admin através de uma ferramenta autenticada e auditada.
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
      error: "Endpoint disabled for security reasons: self-promotion is not allowed.",
    }),
    {
      status: 410,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
});
