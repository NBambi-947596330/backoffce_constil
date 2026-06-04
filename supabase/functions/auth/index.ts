// index.ts - Com rotas admin, auth, payments, credits, email e profile integradas
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// Importar os handlers
import { handleAuth } from "./auth.ts";
import { handleAdminRequests } from "./admin.ts";
import { handlePayments } from "./payments.ts";
import { handleCredits } from "./credits.ts";
import { handleEmail } from "./email.ts";
import { handleProfile } from "./profile.ts";

// Rotas públicas (sem autenticação)
const PUBLIC_PATHS = new Set([
  "packages",
  "register",
  "login",
  "google",
  "auth/google",
  "send-signup-otp",
  "forgot-password",
  "verify-otp",
  "reset-password",
]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const url = new URL(req.url);
  let path = url.pathname;
  
  // Remove o prefixo da função (ex: /auth/api/users -> /api/users)
  if (path.startsWith("/auth/")) {
    path = path.replace("/auth", "");
  }
  
  // Remove /user-api se existir
  if (path.startsWith("/user-api/")) {
    path = path.replace("/user-api", "");
  }
  
  // Remove barra inicial para comparar com PUBLIC_PATHS
  const cleanPath = path.replace(/^\//, "");
  
  console.log(`Path original: ${url.pathname} | Path tratado: ${path} | Clean: ${cleanPath}`);

  // ============================================
  // ROTAS PÚBLICAS (Auth e Payments)
  // ============================================
  if (PUBLIC_PATHS.has(cleanPath) || cleanPath === "packages") {
    
    // ROTA: packages (pública)
    if (req.method === "GET" && cleanPath === "packages") {
      const paymentsResponse = await handlePayments(req, cleanPath, supabase, "", undefined);
      if (paymentsResponse) {
        const headers = { ...corsHeaders, ...Object.fromEntries(paymentsResponse.headers) };
        return new Response(paymentsResponse.body, {
          status: paymentsResponse.status,
          headers,
        });
      }
    }

    // Chamar handler de autenticação para rotas públicas (register, login, etc.)
    const authResponse = await handleAuth(req, cleanPath, supabase);
    if (authResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(authResponse.headers) };
      return new Response(authResponse.body, {
        status: authResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS ADMIN (Requerem autenticação)
  // ============================================
  if (path.startsWith("/admin")) {
    // Extrair userId e userEmail do token
    let userId = "";
    let userEmail = "";
    
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    
    try {
      const token = authHeader.replace("Bearer ", "");
      const anonClient = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_ANON_KEY")!,
        { global: { headers: { Authorization: authHeader } } }
      );
      const { data: claimsData } = await anonClient.auth.getUser(token);
      if (claimsData?.user) {
        userId = claimsData.user.id;
        userEmail = claimsData.user.email || "";
      } else {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    } catch (e) {
      console.error("Erro ao extrair token:", e);
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    
    // Chamar o handler admin
    const adminResponse = await handleAdminRequests(
      req,
      path.replace("/admin", "admin"),
      supabase,
      userId,
      userEmail
    );
    
    if (adminResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(adminResponse.headers) };
      return new Response(adminResponse.body, {
        status: adminResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS AUTENTICADAS (Payments, Credits, Email, Profile)
  // ============================================
  
  // Verificar token para rotas autenticadas
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
  
  let userId = "";
  let userEmail = "";
  
  try {
    const token = authHeader.replace("Bearer ", "");
    const anonClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: claimsData } = await anonClient.auth.getUser(token);
    if (claimsData?.user) {
      userId = claimsData.user.id;
      userEmail = claimsData.user.email || "";
    } else {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  } catch (e) {
    console.error("Erro ao extrair token:", e);
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // ============================================
  // ROTAS DE PROFILE (autenticadas)
  // ============================================
  
  // Verificar se é uma rota de profile
  if (path.startsWith("/profile")) {
    const profileResponse = await handleProfile(req, cleanPath, supabase, userId);
    if (profileResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(profileResponse.headers) };
      return new Response(profileResponse.body, {
        status: profileResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS DE PAYMENTS (autenticadas)
  // ============================================
  
  // Verificar se é uma rota de payments
  if (path.startsWith("/payments") || cleanPath === "packages" || cleanPath === "create-payment-intent") {
    const paymentsResponse = await handlePayments(req, cleanPath, supabase, userId, userEmail);
    if (paymentsResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(paymentsResponse.headers) };
      return new Response(paymentsResponse.body, {
        status: paymentsResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS DE CREDITS (autenticadas)
  // ============================================
  
  // Verificar se é uma rota de credits
  if (path.startsWith("/credits")) {
    const creditsResponse = await handleCredits(req, cleanPath, supabase, userId);
    if (creditsResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(creditsResponse.headers) };
      return new Response(creditsResponse.body, {
        status: creditsResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS DE EMAIL (autenticadas)
  // ============================================
  
  // Verificar se é uma rota de email (template/send-invoice, template/send-estimate, etc.)
  if (path.startsWith("/template") || cleanPath === "template/send-invoice" || cleanPath === "template/send-estimate") {
    const emailResponse = await handleEmail(req, cleanPath, supabase, userId);
    if (emailResponse) {
      const headers = { ...corsHeaders, ...Object.fromEntries(emailResponse.headers) };
      return new Response(emailResponse.body, {
        status: emailResponse.status,
        headers,
      });
    }
  }

  // ============================================
  // ROTAS PÚBLICAS DA API (sem autenticação)
  // ============================================

  // ROTA: /api/users
  if (path === "/api/users") {
    const { data, error } = await supabase
      .from("user_roles")
      .select("*");

    if (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 500 });
    }

    return new Response(JSON.stringify({ users: data }), {
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  }

  // ROTA: /api/profile/{user_id}
  if (path.startsWith("/api/profile/")) {
    const profileUserId = path.replace("/api/profile/", "");
    
    const { data, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("user_id", profileUserId)
      .single();

    if (error) {
      return new Response(JSON.stringify({ error: error.message }), { status: 404 });
    }

    return new Response(JSON.stringify({ profile: data }), {
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  }

  // Resposta padrão para rotas não encontradas
  return new Response(JSON.stringify({ 
    message: "Rota não encontrada", 
    path: url.pathname,
    available_routes: [
      "/api/users", 
      "/api/profile/{user_id}",
      "/profile/*",
      "/admin/*",
      "/register",
      "/login",
      "/packages",
      "/payments/*",
      "/credits/*",
      "/template/send-invoice",
      "/template/send-estimate"
    ]
  }), {
    status: 404,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
});