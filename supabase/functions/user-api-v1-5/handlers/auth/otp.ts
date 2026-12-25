// ============================================================
// handlers/auth/otp.ts - send-signup-otp, verify-otp
// ============================================================

import { json, safeError } from "../../_lib/response.ts";
import { sanitize, isValidEmail } from "../../_lib/validation.ts";
import { getClientIP } from "../../_lib/auth/index.ts";
import { checkRateLimit } from "../../_lib/rate-limit.ts";
import { RATE_LIMITS, IS_DEV } from "../../_lib/config.ts";
import { generateCode } from "../../_lib/crypto.ts";
import { sendOtpEmail } from "../../_lib/sendgrid-client.ts";
import type { HandlerContext } from "../../_lib/types.ts";

// ============================================================
// POST /send-signup-otp
// ============================================================
// Gera e envia um OTP para verificação de email.
//
// Fluxo:
//   1. Se o email NÃO existe em profiles → sucesso genérico
//      (segurança: não vaza se o email está registrado)
//   2. Se o email EXISTE e JÁ está verificado → retorna ALREADY_VERIFIED
//   3. Se o email EXISTE e NÃO está verificado → gera OTP e envia email
// ============================================================

export async function sendSignupOtpHandler(
  ctx: HandlerContext,
): Promise<Response> {
  const { req, serviceClient } = ctx;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return safeError("Invalid request body", 400);
  }

  const email = sanitize(body.email, 255).toLowerCase();
  if (!email) return json({ error: "Email is required" }, 400);
  if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

  // Rate limit
  const clientIP = getClientIP(req);
  const allowed = await checkRateLimit(
    serviceClient,
    `${clientIP}:${email}`,
    "send-signup-otp",
    RATE_LIMITS["send-signup-otp"].max,
    RATE_LIMITS["send-signup-otp"].window,
  );
  if (!allowed) return safeError("Too many requests", 429);

  // Busca o profile
  const { data: existing, error: profileError } = await serviceClient
    .from("profiles")
    .select("user_id, email_verified, full_name")
    .eq("email", email)
    .single();

  if (profileError) {
    console.error("[send-signup-otp] profileError:", profileError.message);
  }

  // ⚠️ Caso 1: usuário NÃO existe → sucesso genérico
  if (!existing) {
    console.log(`[send-signup-otp] Caso 1: usuário não existe (${email})`);
    return json({
      success: true,
      message: "Verification code sent successfully!",
    });
  }

  // ⚠️ Caso 2: usuário existe e JÁ está verificado → avisa
  if (existing.email_verified) {
    console.log(`[send-signup-otp] Caso 2: já verificado (${email})`);
    return json(
      {
        success: false,
        error: "This email is already verified. Please login instead.",
        code: "ALREADY_VERIFIED",
      },
      400,
    );
  }

  // ✅ Caso 3: usuário existe mas NÃO está verificado → gera OTP
  console.log(`[send-signup-otp] Caso 3: gerando OTP (${email})`);
  const otp = generateCode();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  // Invalida OTPs anteriores ainda não usados
  await serviceClient
    .from("password_reset_otps")
    .update({ used: true })
    .eq("email", email)
    .eq("used", false);

  // Insere o novo OTP
  const { data: insertData, error: otpError } = await serviceClient
    .from("password_reset_otps")
    .insert({
      email,
      otp_code: otp,
      expires_at: expiresAt.toISOString(),
      purpose: "signup",
    })
    .select()
    .single();

  if (otpError) {
    console.error("[send-signup-otp] Erro ao criar OTP:", otpError);
    return safeError("Failed to generate verification code", 500);
  }

  console.log(`✅ [send-signup-otp] OTP inserido: ${insertData.id}`);

  // Envia OTP via sendgrid (best-effort)
  sendOtpEmail(email, {
    code: otp,
    name: existing.full_name || "User",
    validity: "10",
  }).catch((e) => console.error("[send-signup-otp] Falha ao enviar OTP:", e));

  const response: any = {
    success: true,
    message: "Verification code sent successfully!",
    expires_in: "10 minutes",
  };
  if (IS_DEV) response._debug_otp = otp;

  return json(response);
}

// ============================================================
// POST /verify-otp
// ============================================================
// Verifica o OTP e, se for de signup:
//   1. Marca profiles.email_verified = true
//   2. CONFIRMA o email no Supabase Auth (email_confirm: true)
//      → sem isso, /login retorna 401 "Invalid credentials"
// ============================================================

export async function verifyOtpHandler(ctx: HandlerContext): Promise<Response> {
  const { req, serviceClient } = ctx;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return safeError("Invalid request body", 400);
  }

  const email = sanitize(body.email, 255).toLowerCase();
  const otpCode = sanitize(body.otp, 10);
  if (!email || !otpCode) {
    return json({ error: "Email and OTP are required" }, 400);
  }
  if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

  // Busca OTP válido (não usado, não expirado)
  const { data: otpRecord, error: otpError } = await serviceClient
    .from("password_reset_otps")
    .select("*")
    .eq("email", email)
    .eq("otp_code", otpCode)
    .eq("used", false)
    .gte("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .single();

  if (otpError || !otpRecord) {
    return json({ error: "Invalid or expired code", code: "OTP_INVALID" }, 400);
  }

  // Marca OTP como usado
  await serviceClient
    .from("password_reset_otps")
    .update({ used: true })
    .eq("id", otpRecord.id);

  // Se for signup, faz a confirmação dupla
  if (otpRecord.purpose === "signup") {
    console.log(`[verify-otp] Processando signup para: ${email}`);

    // 1. Atualiza profiles (sua camada)
    const { error: profileError } = await serviceClient
      .from("profiles")
      .update({ email_verified: true })
      .eq("email", email);

    if (profileError) {
      console.error(
        `❌ [verify-otp] Erro ao atualizar profiles:`,
        profileError,
      );
    } else {
      console.log(`✅ [verify-otp] profiles.email_verified = true`);
    }

    // 2. Busca o user_id
    const { data: profile, error: selectError } = await serviceClient
      .from("profiles")
      .select("user_id")
      .eq("email", email)
      .single();

    if (selectError || !profile?.user_id) {
      console.error(
        `❌ [verify-otp] profile.user_id não encontrado:`,
        selectError,
      );
    } else {
      // 3. 🔥 CONFIRMA O EMAIL NO SUPABASE AUTH
      const { data: authData, error: authError } =
        await serviceClient.auth.admin.updateUserById(profile.user_id, {
          email_confirm: true,
        });

      if (authError) {
        console.error(
          `❌ [verify-otp] Erro ao confirmar email no Auth:`,
          JSON.stringify(authError, null, 2),
        );
        // Não falha o fluxo — apenas loga
      } else {
        console.log(
          `✅ [verify-otp] Email CONFIRMADO no Auth! email_confirmed_at:`,
          authData?.user?.email_confirmed_at,
        );
      }
    }
  }

  return json({
    success: true,
    message: "OTP verified successfully!",
    purpose: otpRecord.purpose || "generic",
    verified: true,
  });
}
