// admin.ts - Módulo COMPLETO COM SUPER ADMIN EFÊMERO, OTP POR EMAIL E CRIAÇÃO DE USUÁRIOS
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { json, safeError, sanitize, isValidEmail } from "./security.ts";

// ============================================
// CONFIGURAÇÕES
// ============================================
const SENDGRID_ENDPOINT = process.env.SENDGRID_ENDPOINT;
const SENDGRID_FROM_EMAIL = process.env.SENDGRID_FROM_EMAIL;
const SENDGRID_FROM_NAME = process.env.SENDGRID_FROM_NAME;

// Constantes de segurança
const SUPER_ADMIN_MAX_DURATION_HOURS = 4;
const SUPER_ADMIN_EMERGENCY_DURATION_MINUTES = 30;
const COOLDOWN_MINUTES = 1;
const OTP_EXPIRY_MINUTES = 5;

// ============================================
// FUNÇÕES AUXILIARES
// ============================================
function generateUniqueToken(): string {
  return crypto.randomUUID() + "-" + Date.now();
}

function generateRandomPassword(): string {
  const length = 16;
  const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  let password = "";
  for (let i = 0; i < length; i++) {
    password += charset[array[i] % charset.length];
  }
  return password;
}

function generateOTP(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

async function hashData(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ============================================
// FUNÇÕES DE EMAIL
// ============================================
async function sendEmailViaSystem(recipients: string[], subject: string, html: string): Promise<boolean> {
  const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || "";
  
  if (!sendgridKey) {
    console.error("❌ SENDGRID_API_KEY not configured");
    return false;
  }
  
  try {
    const res = await fetch(`${SENDGRID_ENDPOINT}/v3/mail/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sendgridKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: recipients.map(email => ({ email })) }],
        from: { email: SENDGRID_FROM_EMAIL, name: SENDGRID_FROM_NAME },
        subject,
        content: [{ type: "text/html", value: html }],
      }),
    });
    return res.ok;
  } catch (error) {
    console.error("Error sending email:", error);
    return false;
  }
}

// Função para enviar email de aprovação (legada)
async function sendApprovalEmail(
  toEmail: string,
  adminName: string,
  newAdminEmail: string,
  token: string,
  origin: string,
): Promise<boolean> {
  const approveUrl = `${origin}/admin/approve/${token}`;
  const rejectUrl = `${origin}/admin/reject/${token}`;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1A1E50;">New Administrator Request</h2>
      <p>Dear ${sanitize(adminName)},</p>
      <p>A request has been made to grant administrator privileges to:</p>
      <div style="background: #f4f4f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <strong>Email:</strong> ${sanitize(newAdminEmail)}<br>
        <strong>Requested at:</strong> ${new Date().toLocaleString()}
      </div>
      <p>Please review this request:</p>
      <div style="margin: 30px 0;">
        <a href="${approveUrl}" 
           style="background: #10b981; color: white; padding: 12px 24px; 
                  text-decoration: none; border-radius: 6px; margin-right: 10px;
                  display: inline-block;">
          ✅ Approve Administrator
        </a>
        <a href="${rejectUrl}" 
           style="background: #ef4444; color: white; padding: 12px 24px; 
                  text-decoration: none; border-radius: 6px;
                  display: inline-block;">
          ❌ Reject Request
        </a>
      </div>
      <p style="font-size: 12px; color: #666;">
        This link expires in 7 days. If you didn't request this, please ignore this email.
      </p>
    </div>
  `;

  return sendEmailViaSystem([toEmail], "New Administrator Approval Required", html);
}

// Função para enviar email com senha temporária (legada)
async function sendTempPasswordEmail(email: string, password: string, name: string): Promise<boolean> {
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1A1E50;">Welcome as Administrator! 🎉</h2>
      <p>Dear ${sanitize(name)},</p>
      <p>Your administrator account has been created. Use the credentials below to login:</p>
      <div style="background: #f4f4f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <strong>📧 Email:</strong> ${sanitize(email)}<br>
        <strong>🔑 Temporary Password:</strong> <code style="background: #e5e7eb; padding: 4px 8px; border-radius: 4px;">${password}</code>
      </div>
      <p style="color: #ef4444; font-weight: bold;">
        ⚠️ <strong>Important:</strong> Please change your password after first login!
      </p>
      <a href="https://app.constil.com/login" 
         style="background: #1A1E50; color: white; padding: 12px 24px; 
                text-decoration: none; border-radius: 6px; display: inline-block;">
        🔐 Login to Dashboard
      </a>
    </div>
  `;
  
  return sendEmailViaSystem([email], "Your Administrator Account Has Been Created", html);
}

/**
 * Envia email de boas-vindas com senha temporária (para Manager/Influencer)
 */
async function sendWelcomeEmail(email: string, password: string, name: string, role: string): Promise<boolean> {
  const roleName = role === 'manager' ? 'Manager' : 'Influencer';
  
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1A1E50;">Welcome to Constil! 🎉</h2>
      <p>Dear ${sanitize(name)},</p>
      <p>Your account has been created as <strong>${roleName}</strong>. Use the credentials below to login:</p>
      <div style="background: #f4f4f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <strong>📧 Email:</strong> ${sanitize(email)}<br>
        <strong>🔑 Temporary Password:</strong> <code style="background: #e5e7eb; padding: 4px 8px; border-radius: 4px;">${password}</code>
      </div>
      <p style="color: #ef4444; font-weight: bold;">
        ⚠️ <strong>Important:</strong> Please change your password after first login!
      </p>
      <a href="https://app.constil.com/login" 
         style="background: #1A1E50; color: white; padding: 12px 24px; 
                text-decoration: none; border-radius: 6px; display: inline-block;">
        🔐 Login to Dashboard
      </a>
      <hr style="margin: 30px 0; border: none; border-top: 1px solid #e5e7eb;">
      <p style="font-size: 12px; color: #666;">
        This is an automated message. Please do not reply to this email.
      </p>
    </div>
  `;
  
  return sendEmailViaSystem([email], `Welcome to Constil - ${roleName} Account`, html);
}

// ============================================
// FUNÇÕES DE OTP POR EMAIL
// ============================================

/**
 * Gera e envia OTP por email para o usuário
 */
async function generateAndSendOTP(
  serviceClient: any,
  userId: string,
  email: string,
  sessionId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const otpCode = generateOTP();
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
    
    await serviceClient.from("mfa_otps").insert({
      user_id: userId,
      session_id: sessionId,
      otp_code: otpCode,
      expires_at: expiresAt.toISOString(),
      used: false
    });
    
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #1A1E50;">🔐 Seu código de verificação</h2>
        <p>Olá,</p>
        <p>Você solicitou acesso como <strong>Super Admin</strong>. Use o código abaixo para completar a autenticação:</p>
        <div style="background: #f4f4f5; padding: 20px; border-radius: 8px; text-align: center; margin: 20px 0;">
          <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #1A1E50;">${otpCode}</span>
        </div>
        <p style="color: #666;">Este código expira em ${OTP_EXPIRY_MINUTES} minutos.</p>
        <p style="color: #666;">Se você não solicitou este código, ignore este email.</p>
        <hr style="margin: 30px 0; border: none; border-top: 1px solid #e5e7eb;">
        <p style="font-size: 12px; color: #999;">Constil - Sistema de Gestão</p>
      </div>
    `;
    
    const emailSent = await sendEmailViaSystem([email], "🔐 Seu código de verificação - Super Admin Constil", html);
    
    if (!emailSent) {
      return { success: false, error: "Failed to send OTP email" };
    }
    
    return { success: true };
  } catch (error) {
    console.error("Error generating OTP:", error);
    return { success: false, error: "Failed to generate OTP" };
  }
}

/**
 * Verifica o código OTP enviado por email
 */
async function verifyOTP(
  serviceClient: any,
  userId: string,
  sessionId: string,
  otpCode: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const { data: otpRecord, error } = await serviceClient
      .from("mfa_otps")
      .select("*")
      .eq("user_id", userId)
      .eq("session_id", sessionId)
      .eq("otp_code", otpCode)
      .eq("used", false)
      .gte("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false })
      .limit(1)
      .single();
    
    if (error || !otpRecord) {
      return { success: false, error: "Invalid or expired OTP code" };
    }
    
    await serviceClient
      .from("mfa_otps")
      .update({ used: true, verified_at: new Date().toISOString() })
      .eq("id", otpRecord.id);
    
    return { success: true };
  } catch (error) {
    console.error("Error verifying OTP:", error);
    return { success: false, error: "Failed to verify OTP" };
  }
}

// ============================================
// CENÁRIO ZERO: CERIMÔNIA DE INSTALAÇÃO COM ASSINATURA DIGITAL
// ============================================

async function verifyInstallationSignature(
  serviceClient: any,
  email: string,
  signature: string,
  expiresAt: string
): Promise<{ valid: boolean; error?: string }> {
  const { data: publicKeyData } = await serviceClient
    .from("system_keys")
    .select("public_key")
    .eq("key_type", "installation")
    .single();
  
  if (!publicKeyData) {
    return { valid: false, error: "Installation public key not found. Please run the offline setup first." };
  }
  
  if (new Date(expiresAt) < new Date()) {
    return { valid: false, error: "Installation token has expired" };
  }
  
  const payload = `${email}:${expiresAt}`;
  const expectedHash = await hashData(payload);
  const isValid = signature === expectedHash;
  
  if (!isValid) {
    return { valid: false, error: "Invalid signature" };
  }
  
  return { valid: true };
}

async function createFirstAdminWithSignature(
  serviceClient: any,
  email: string,
  fullName: string,
  signature: string,
  expiresAt: string
): Promise<{ success: boolean; error?: string }> {
  const { count } = await serviceClient.from("profiles").select("user_id", { count: 'exact', head: true });
  if (count && count > 0) {
    return { success: false, error: "System already has users" };
  }
  
  const signatureValid = await verifyInstallationSignature(serviceClient, email, signature, expiresAt);
  if (!signatureValid.valid) {
    return { success: false, error: signatureValid.error };
  }
  
  const tempPassword = generateRandomPassword();
  
  const { data: newUser, error: createError } = await serviceClient.auth.admin.createUser({
    email: email,
    password: tempPassword,
    email_confirm: true,
    user_metadata: {
      full_name: fullName,
      is_admin: true,
      created_via: "signed_ceremony"
    }
  });
  
  if (createError) {
    return { success: false, error: createError.message };
  }
  
  await serviceClient.from("user_roles").insert({
    user_id: newUser.user.id,
    role: "admin"
  });
  
  await serviceClient.from("profiles").update({
    full_name: fullName,
    email: email
  }).eq("user_id", newUser.user.id);
  
  await serviceClient.from("system_audit_log").insert({
    event: "system_birth_signed",
    first_admin_email: email,
    method: "signed_ceremony",
    timestamp: new Date().toISOString(),
    audit_hash: await hashData(`${email}:${Date.now()}`)
  });
  
  const magicLinkToken = generateUniqueToken();
  await serviceClient.from("magic_links").insert({
    email: email,
    token: magicLinkToken,
    user_id: newUser.user.id,
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  });
  
  const magicLink = `https://app.constil.com/auth/magic/${magicLinkToken}`;
  
  await sendEmailViaSystem(
    [email],
    "🎉 Welcome as First Administrator - Constil",
    `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1A1E50;">Welcome, ${fullName}!</h2>
      <p>You have been successfully set as the first administrator of Constil.</p>
      <div style="background: #f4f4f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <p><strong>📧 Email:</strong> ${email}</p>
        <p><strong>🔐 Temporary Password:</strong> <code>${tempPassword}</code></p>
      </div>
      <a href="${magicLink}" style="background: #1A1E50; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
        🔐 Access Your Account
      </a>
      <p style="font-size: 12px; color: #666; margin-top: 20px;">
        This link expires in 24 hours. Please change your password after first login.
      </p>
    </div>
    `
  );
  
  return { success: true };
}

// ============================================
// SUPER ADMIN - PROCESSO (PASSOS 1, 2, 3 e 5)
// ============================================

/**
 * PASSO 1: Justificativa Pública
 */
async function step1PublicJustification(
  serviceClient: any,
  userId: string,
  userEmail: string,
  reason: string,
  taskDescription: string
): Promise<{ justificationHash: string; success: boolean }> {
  const justificationData = JSON.stringify({
    user_id: userId,
    user_email: userEmail,
    reason: reason,
    task_description: taskDescription,
    timestamp: new Date().toISOString()
  });
  
  const justificationHash = await hashData(justificationData);
  
  await serviceClient.from("audit_logs").insert({
    event: "super_admin_justification",
    user_id: userId,
    details: {
      reason: reason,
      task_description: taskDescription,
      justification_hash: justificationHash
    },
    timestamp: new Date().toISOString()
  });
  
  const emergencyContacts = Deno.env.get("EMERGENCY_CONTACTS")?.split(",") || [];
  for (const contact of emergencyContacts) {
    await sendEmailViaSystem(
      [contact],
      "🚨 SUPER ADMIN JUSTIFICATION - ACTION REQUIRED",
      `
      <h2>Super Admin Justification</h2>
      <p><strong>User:</strong> ${userEmail}</p>
      <p><strong>Reason:</strong> ${reason}</p>
      <p><strong>Task:</strong> ${taskDescription}</p>
      <p><strong>Hash:</strong> ${justificationHash}</p>
      <p><strong>Time:</strong> ${new Date().toLocaleString()}</p>
      `
    );
  }
  
  return { justificationHash, success: true };
}

/**
 * PASSO 2: Cooldown de Segurança
 */
async function step2Cooldown(
  serviceClient: any,
  userId: string,
  justificationHash: string
): Promise<{ sessionId: string; cooldownUntil: Date; success: boolean; error?: string }> {
  
  const lastMonth = new Date();
  lastMonth.setMonth(lastMonth.getMonth() - 1);
  
  const { count } = await serviceClient
    .from("super_admin_sessions")
    .select("id", { count: 'exact', head: true })
    .eq("user_id", userId)
    .gte("created_at", lastMonth.toISOString())
    .in("status", ["active", "pending_cooldown"]);
  
  if (count && count >= 1) {
    return { 
      success: false, 
      error: "You have already requested Super Admin this month. Create another admin first.",
      sessionId: "",
      cooldownUntil: new Date()
    };
  }
  
  const cooldownUntil = new Date(Date.now() + COOLDOWN_MINUTES * 60 * 1000);
  const expiresAt = new Date(Date.now() + SUPER_ADMIN_EMERGENCY_DURATION_MINUTES * 60 * 1000);
  
  const { data: session, error: sessionError } = await serviceClient
    .from("super_admin_sessions")
    .insert({
      user_id: userId,
      status: "pending_cooldown",
      justification_hash: justificationHash,
      cooldown_until: cooldownUntil.toISOString(),
      expires_at: expiresAt.toISOString(),
      duration_minutes: SUPER_ADMIN_EMERGENCY_DURATION_MINUTES
    })
    .select()
    .single();
  
  if (sessionError) {
    return { success: false, error: "Failed to create cooldown session", sessionId: "", cooldownUntil: new Date() };
  }
  
  return { success: true, sessionId: session.id, cooldownUntil };
}

/**
 * PASSO 3a: Solicitar OTP por Email
 */
async function step3RequestOTP(
  serviceClient: any,
  userId: string,
  userEmail: string,
  sessionId: string
): Promise<{ success: boolean; message?: string; error?: string }> {
  
  const { data: session } = await serviceClient
    .from("super_admin_sessions")
    .select("*")
    .eq("id", sessionId)
    .eq("user_id", userId)
    .single();
  
  if (!session || session.status !== "pending_cooldown") {
    return { success: false, error: "Invalid or expired session" };
  }
  
  if (new Date(session.cooldown_until) > new Date()) {
    const remainingMinutes = Math.ceil((new Date(session.cooldown_until).getTime() - Date.now()) / 60000);
    return { success: false, error: `Cooldown active. Please wait ${remainingMinutes} minutes.` };
  }
  
  const otpResult = await generateAndSendOTP(serviceClient, userId, userEmail, sessionId);
  
  if (!otpResult.success) {
    return { success: false, error: otpResult.error };
  }
  
  await serviceClient
    .from("super_admin_sessions")
    .update({ 
      status: "awaiting_otp"
    })
    .eq("id", sessionId);
  
  return { 
    success: true, 
    message: `OTP code sent to ${userEmail}. Valid for ${OTP_EXPIRY_MINUTES} minutes.` 
  };
}

/**
 * PASSO 3b: Verificar OTP e Emergency Password
 */
async function step3VerifyOTPAndEmergency(
  serviceClient: any,
  userId: string,
  sessionId: string,
  otpCode: string,
  emergencyPassword: string
): Promise<{ success: boolean; error?: string }> {
  
  const { data: session } = await serviceClient
    .from("super_admin_sessions")
    .select("*")
    .eq("id", sessionId)
    .eq("user_id", userId)
    .single();
  
  if (!session || session.status !== "awaiting_otp") {
    return { success: false, error: "Invalid session state. Please request OTP first." };
  }
  
  const otpValid = await verifyOTP(serviceClient, userId, sessionId, otpCode);
  if (!otpValid.success) {
    return { success: false, error: otpValid.error };
  }
  
  const storedEmergencyPassword = Deno.env.get("EMERGENCY_ACCESS_CODE");
  if (!emergencyPassword || emergencyPassword !== storedEmergencyPassword) {
    return { success: false, error: "Invalid emergency access code" };
  }
  
  return { success: true };
}

/**
 * PASSO 5: Acesso Concedido com Corrente de Quebra
 */
async function step5GrantAccess(
  serviceClient: any,
  userId: string,
  sessionId: string
): Promise<{ success: boolean; sessionToken?: string; expiresAt?: Date; error?: string }> {
  
  const { data: session } = await serviceClient
    .from("super_admin_sessions")
    .select("*")
    .eq("id", sessionId)
    .eq("user_id", userId)
    .single();
  
  if (!session || session.status !== "awaiting_otp") {
    return { success: false, error: "Session not ready for activation. Complete OTP verification first." };
  }
  
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + SUPER_ADMIN_EMERGENCY_DURATION_MINUTES);
  
  await serviceClient
    .from("super_admin_sessions")
    .update({
      status: "active",
      expires_at: expiresAt.toISOString(),
      activated_at: new Date().toISOString()
    })
    .eq("id", sessionId);
  
  const sessionToken = generateUniqueToken();
  
  await serviceClient.from("super_admin_tokens").insert({
    session_id: sessionId,
    token: sessionToken,
    expires_at: expiresAt.toISOString()
  });
  
  await serviceClient.from("audit_logs").insert({
    event: "super_admin_activated",
    user_id: userId,
    session_id: sessionId,
    details: { expires_at: expiresAt }
  });
  
  return { success: true, sessionToken, expiresAt };
}

/**
 * Revoga sessão Super Admin
 */
async function revokeSuperAdminSession(
  serviceClient: any,
  sessionId: string,
  revokerUserId: string,
  reason: string
): Promise<{ success: boolean; error?: string }> {
  
  const { data: session } = await serviceClient
    .from("super_admin_sessions")
    .select("*")
    .eq("id", sessionId)
    .eq("status", "active")
    .single();
  
  if (!session) {
    return { success: false, error: "Session not found or already inactive" };
  }
  
  await serviceClient
    .from("super_admin_sessions")
    .update({
      status: "revoked",
      revoked_at: new Date().toISOString(),
      revoked_by: revokerUserId,
      revoke_reason: reason
    })
    .eq("id", sessionId);
  
  await serviceClient
    .from("super_admin_tokens")
    .update({ is_revoked: true })
    .eq("session_id", sessionId);
  
  await serviceClient.from("audit_logs").insert({
    event: "super_admin_revoked",
    user_id: revokerUserId,
    session_id: sessionId,
    details: { reason: reason }
  });
  
  return { success: true };
}

// ============================================
// VERIFICAÇÕES DE PAPEL
// ============================================

async function isAdmin(serviceClient: any, userId: string): Promise<boolean> {
  const { data, error } = await serviceClient
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .single();
  
  if (error || !data) return false;
  return data.role === "admin";
}

async function isManager(serviceClient: any, userId: string): Promise<boolean> {
  try {
    const { data, error } = await serviceClient
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .single();
    
    if (!error && data) {
      return data.role === "manager" || data.role === "admin";
    }
    return false;
  } catch {
    return false;
  }
}

async function countActiveAdmins(serviceClient: any): Promise<number> {
  const { count, error } = await serviceClient
    .from("user_roles")
    .select("user_id", { count: 'exact', head: true })
    .eq("role", "admin");
  
  if (error) return 0;
  return count || 0;
}

async function getActiveSuperAdminSession(serviceClient: any, userId: string): Promise<any | null> {
  const { data, error } = await serviceClient
    .from("super_admin_sessions")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "active")
    .maybeSingle();
  
  if (error || !data) return null;
  
  if (new Date(data.expires_at) < new Date()) {
    await serviceClient.from("super_admin_sessions").update({ status: "expired" }).eq("id", data.id);
    return null;
  }
  
  return data;
}

// ============================================
// HANDLER PRINCIPAL
// ============================================

export async function handleAdminRequests(
  req: Request,
  path: string,
  serviceClient: any,
  userId: string,
  userEmail: string,
): Promise<Response | null> {
  
  // ========================================
  // CENÁRIO ZERO: Cerimônia Assinada
  // ========================================
  if (req.method === "POST" && path === "admin/setup/signed") {
    try {
      const body = await req.json();
      const { email, full_name, signature, expires_at } = body;
      
      if (!email || !full_name || !signature || !expires_at) {
        return json({ error: "Missing required fields: email, full_name, signature, expires_at" }, 400);
      }
      
      if (!isValidEmail(email)) {
        return json({ error: "Invalid email format" }, 400);
      }
      
      const result = await createFirstAdminWithSignature(
        serviceClient,
        email,
        full_name,
        signature,
        expires_at
      );
      
      if (!result.success) {
        return json({ error: result.error }, 400);
      }
      
      return json({
        success: true,
        message: "First administrator created via signed ceremony. Check your email for access link.",
        scenario: "unicorn"
      });
      
    } catch (error) {
      console.error("Signed setup error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // SUPER ADMIN - PASSO 1: Justificativa
  // ========================================
  if (req.method === "POST" && path === "admin/super/justify") {
    try {
      const isRequesterAdmin = await isAdmin(serviceClient, userId);
      if (!isRequesterAdmin) {
        return json({ error: "Only admins can request super admin elevation" }, 403);
      }
      
      const body = await req.json();
      const { reason, task_description } = body;
      
      if (!reason || !task_description) {
        return json({ error: "Reason and task description are required" }, 400);
      }
      
      const result = await step1PublicJustification(
        serviceClient,
        userId,
        userEmail,
        reason,
        task_description
      );
      
      if (!result.success) {
        return json({ error: "Failed to submit justification" }, 500);
      }
      
      const cooldownResult = await step2Cooldown(serviceClient, userId, result.justificationHash);
      
      if (!cooldownResult.success) {
        return json({ error: cooldownResult.error }, 400);
      }
      
      return json({
        success: true,
        step: 1,
        justification_hash: result.justificationHash,
        session_id: cooldownResult.sessionId,
        cooldown_until: cooldownResult.cooldownUntil,
        message: `Justification recorded. Cooldown active for ${COOLDOWN_MINUTES} minutes.`,
        next_step: "POST /admin/super/request-otp with { session_id }"
      });
      
    } catch (error) {
      console.error("Super admin justification error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // SUPER ADMIN - PASSO 3a: Solicitar OTP por Email
  // ========================================
  if (req.method === "POST" && path === "admin/super/request-otp") {
    try {
      const body = await req.json();
      const { session_id } = body;
      
      if (!session_id) {
        return json({ error: "Session ID is required" }, 400);
      }
      
      const result = await step3RequestOTP(
        serviceClient,
        userId,
        userEmail,
        session_id
      );
      
      if (!result.success) {
        return json({ error: result.error }, 400);
      }
      
      return json({
        success: true,
        step: 3,
        session_id: session_id,
        message: result.message,
        next_step: "POST /admin/super/verify-otp with { session_id, otp_code, emergency_password }"
      });
      
    } catch (error) {
      console.error("OTP request error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // SUPER ADMIN - PASSO 3b: Verificar OTP e Emergency
  // ========================================
  if (req.method === "POST" && path === "admin/super/verify-otp") {
    try {
      const body = await req.json();
      const { session_id, otp_code, emergency_password } = body;
      
      if (!session_id || !otp_code || !emergency_password) {
        return json({ error: "Session ID, OTP code, and emergency password are required" }, 400);
      }
      
      const result = await step3VerifyOTPAndEmergency(
        serviceClient,
        userId,
        session_id,
        otp_code,
        emergency_password
      );
      
      if (!result.success) {
        return json({ error: result.error }, 401);
      }
      
      return json({
        success: true,
        step: 3,
        session_id: session_id,
        message: "Multi-factor authentication verified. You can now activate Super Admin.",
        next_step: "POST /admin/super/activate with { session_id }"
      });
      
    } catch (error) {
      console.error("OTP verification error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // SUPER ADMIN - PASSO 5: Ativação
  // ========================================
  if (req.method === "POST" && path === "admin/super/activate") {
    try {
      const body = await req.json();
      const { session_id } = body;
      
      if (!session_id) {
        return json({ error: "Session ID is required" }, 400);
      }
      
      const result = await step5GrantAccess(
        serviceClient,
        userId,
        session_id
      );
      
      if (!result.success) {
        return json({ error: result.error }, 400);
      }
      
      return json({
        success: true,
        step: 5,
        session_token: result.sessionToken,
        expires_at: result.expiresAt,
        message: `Super Admin access granted for ${SUPER_ADMIN_EMERGENCY_DURATION_MINUTES} minutes.`
      });
      
    } catch (error) {
      console.error("Activation error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // REVOGAR SESSÃO SUPER ADMIN
  // ========================================
  if (req.method === "POST" && path === "admin/super/revoke") {
    try {
      const body = await req.json();
      const { session_id, reason } = body;
      
      if (!session_id) {
        return json({ error: "Session ID is required" }, 400);
      }
      
      const result = await revokeSuperAdminSession(
        serviceClient,
        session_id,
        userId,
        reason || "No reason provided"
      );
      
      if (!result.success) {
        return json({ error: result.error }, 400);
      }
      
      return json({
        success: true,
        message: "Super Admin session revoked"
      });
      
    } catch (error) {
      console.error("Revocation error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // VERIFICAR SESSÃO ATIVA
  // ========================================
  if (req.method === "GET" && path === "admin/super/status") {
    try {
      const activeSession = await getActiveSuperAdminSession(serviceClient, userId);
      const adminCount = await countActiveAdmins(serviceClient);
      const isRequesterAdmin = await isAdmin(serviceClient, userId);
      
      return json({
        has_active_session: !!activeSession,
        is_admin: isRequesterAdmin,
        session: activeSession ? {
          expires_at: activeSession.expires_at,
          remaining_minutes: Math.max(0, Math.floor((new Date(activeSession.expires_at).getTime() - Date.now()) / 60000))
        } : null,
        admin_count: adminCount,
        recommendation: adminCount === 1 ? "You are the only admin. Create another admin for security." : null
      });
      
    } catch (error) {
      console.error("Status check error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // CRIAR USUÁRIO (Manager ou Influencer) - NOVA ROTA
  // ========================================
  if (req.method === "POST" && path === "admin/users/create") {
    try {
      // 1. Verificar permissões (Admin ou Manager)
      const isRequesterAdmin = await isAdmin(serviceClient, userId);
      const isRequesterManager = await isManager(serviceClient, userId);
      
      if (!isRequesterAdmin && !isRequesterManager) {
        return json({ error: "Only admins and managers can create users" }, 403);
      }
      
      // 2. Obter dados do body
      const body = await req.json();
      const { email, full_name, role, manager_id } = body;
      
      // 3. Validações básicas
      if (!email || !full_name) {
        return json({ error: "Missing required fields: email, full_name" }, 400);
      }
      
      if (!isValidEmail(email)) {
        return json({ error: "Invalid email format" }, 400);
      }
      
      // 4. Definir role (Manager só pode criar Influencer)
      let targetRole = "influencer"; // padrão
      if (isRequesterAdmin) {
        // Admin pode escolher 'manager' ou 'influencer'
        if (role === "manager") targetRole = "manager";
        else targetRole = "influencer";
      } else if (isRequesterManager) {
        // Manager só pode criar influencer
        targetRole = "influencer";
      }
      
      // 5. Verificar se email já existe
      const { data: existingUser } = await serviceClient
        .from("profiles")
        .select("user_id")
        .eq("email", email)
        .maybeSingle();
      
      if (existingUser) {
        return json({ error: "Email already registered" }, 400);
      }
      
      // 6. Gerar senha temporária
      const tempPassword = generateRandomPassword();
      
      // 7. Criar usuário no Supabase Auth
      const { data: newUser, error: createError } = await serviceClient.auth.admin.createUser({
        email: email,
        password: tempPassword,
        email_confirm: true,
        user_metadata: {
          full_name: full_name,
          is_admin: false
        }
      });
      
      if (createError) {
        console.error("Error creating user:", createError);
        return json({ error: createError.message }, 400);
      }
      
      // 8. Adicionar role na tabela user_roles
      const { error: roleError } = await serviceClient
        .from("user_roles")
        .insert({
          user_id: newUser.user.id,
          role: targetRole
        });
      
      if (roleError) {
        console.error("Error assigning role:", roleError);
        // Continuamos mesmo assim, pois o usuário foi criado
      }
      
      // 9. Atualizar perfil
      await serviceClient
        .from("profiles")
        .update({
          full_name: full_name,
          email: email
        })
        .eq("user_id", newUser.user.id);
      
      // 10. Associar Influencer ao Manager (se aplicável)
      if (targetRole === "influencer") {
        let linkManagerId = manager_id;
        
        // Se quem criou é Manager e não especificou manager_id, usar ele mesmo
        if (isRequesterManager && !linkManagerId) {
          linkManagerId = userId;
        }
        
        if (linkManagerId) {
          // Verificar se a tabela manager_influencers existe
          try {
            await serviceClient
              .from("manager_influencers")
              .insert({
                manager_id: linkManagerId,
                influencer_id: newUser.user.id
              });
          } catch (e) {
            console.log("Note: manager_influencers table may not exist yet");
          }
        }
      }
      
      // 11. Enviar email de boas-vindas
      await sendWelcomeEmail(email, tempPassword, full_name, targetRole);
      
      // 12. Resposta
      return json({
        success: true,
        user_id: newUser.user.id,
        email: email,
        role: targetRole,
        temporary_password: tempPassword,
        message: `User created with role ${targetRole}. Temporary password sent to email.`
      });
      
    } catch (error) {
      console.error("User creation error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
  
  // ========================================
  // ROTA LEGADA: POST /admin/request - Solicitar novo admin
  // ========================================
  if (req.method === "POST" && path === "admin/request") {
    try {
      const body = await req.json();
      const {
        new_admin_email,
        new_admin_password,
        new_admin_full_name,
        current_admin_password,
      } = body;

      if (!new_admin_email || !new_admin_password || !new_admin_full_name) {
        return json({ error: "Missing required fields" }, 400);
      }

      if (!isValidEmail(new_admin_email)) {
        return json({ error: "Invalid email format" }, 400);
      }

      if (new_admin_password.length < 8) {
        return json({ error: "Password must be at least 8 characters" }, 400);
      }

      const { error: signInError } = await serviceClient.auth.signInWithPassword({
        email: userEmail,
        password: current_admin_password,
      });

      if (signInError) {
        return json({ error: "Current admin password is incorrect" }, 401);
      }

      const { data: existingUser } = await serviceClient
        .from("profiles")
        .select("user_id")
        .eq("email", new_admin_email)
        .single();

      if (existingUser) {
        return json({ error: "Email already registered" }, 400);
      }

      const { data: existingRequest } = await serviceClient
        .from("admin_requests")
        .select("id, status")
        .eq("email", new_admin_email)
        .eq("status", "pending")
        .single();

      if (existingRequest) {
        return json({ error: "Pending request already exists for this email" }, 400);
      }

      const token = generateUniqueToken();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 7);

      const encoder = new TextEncoder();
      const passwordHash = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(new_admin_password),
      );
      const passwordHashHex = Array.from(new Uint8Array(passwordHash))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const { data: request, error: requestError } = await serviceClient
        .from("admin_requests")
        .insert({
          email: new_admin_email,
          password_hash: passwordHashHex,
          full_name: new_admin_full_name,
          token: token,
          status: "pending",
          requested_by: userId,
          expires_at: expiresAt.toISOString(),
        })
        .select()
        .single();

      if (requestError) {
        console.error("Error creating request:", requestError);
        return json({ error: "Failed to create admin request" }, 500);
      }

      const { data: adminProfile } = await serviceClient
        .from("profiles")
        .select("full_name")
        .eq("user_id", userId)
        .single();

      const adminName = adminProfile?.full_name || "Administrator";
      const origin = req.headers.get("origin") || "https://app.constil.com";

      const emailSent = await sendApprovalEmail(
        userEmail,
        adminName,
        new_admin_email,
        token,
        origin,
      );

      return json({
        success: true,
        message: emailSent
          ? "Admin request submitted. Approval email sent."
          : "Admin request created but email could not be sent.",
        request_id: request.id,
        ...(Deno.env.get("ENV") === "development" && { token: token }),
        expires_at: expiresAt.toISOString(),
      });
    } catch (error) {
      console.error("Admin request error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }

  // ========================================
  // ROTA LEGADA: POST /admin/approve/:token - Aprovar novo admin
  // ========================================
  if (req.method === "POST" && path.startsWith("admin/approve/")) {
    try {
      const token = path.replace("admin/approve/", "");

      if (!token) {
        return json({ error: "Token is required" }, 400);
      }

      const { data: request, error: requestError } = await serviceClient
        .from("admin_requests")
        .select("*")
        .eq("token", token)
        .eq("status", "pending")
        .single();

      if (requestError || !request) {
        return json({ error: "Invalid or expired token" }, 404);
      }

      if (new Date(request.expires_at) < new Date()) {
        await serviceClient
          .from("admin_requests")
          .update({ status: "expired" })
          .eq("id", request.id);
        return json({ error: "Request has expired" }, 410);
      }

      const tempPassword = generateRandomPassword();

      const { data: newUser, error: createError } = await serviceClient.auth.admin.createUser({
        email: request.email,
        password: tempPassword,
        email_confirm: true,
        user_metadata: {
          full_name: request.full_name,
          is_admin: true,
        },
      });

      if (createError) {
        console.error("Error creating user:", createError);
        return json({ error: "Failed to create user: " + createError.message }, 500);
      }

      const { error: roleError } = await serviceClient
        .from("user_roles")
        .insert({
          user_id: newUser.user.id,
          role: "admin",
        });

      if (roleError) {
        console.error("Error assigning role:", roleError);
        return json({ error: "Failed to assign admin role" }, 500);
      }

      await serviceClient
        .from("profiles")
        .update({
          full_name: request.full_name,
          email: request.email,
        })
        .eq("user_id", newUser.user.id);

      await serviceClient
        .from("admin_requests")
        .update({
          status: "approved",
          approved_at: new Date().toISOString(),
          approved_by: userId,
        })
        .eq("id", request.id);

      await sendTempPasswordEmail(request.email, tempPassword, request.full_name);

      return json({
        success: true,
        message: "Administrator created successfully",
        user: {
          id: newUser.user.id,
          email: newUser.user.email,
        },
      });
    } catch (error) {
      console.error("Admin approval error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }

  // ========================================
  // ROTA LEGADA: POST /admin/reject/:token - Rejeitar novo admin
  // ========================================
  if (req.method === "POST" && path.startsWith("admin/reject/")) {
    try {
      const token = path.replace("admin/reject/", "");

      if (!token) {
        return json({ error: "Token is required" }, 400);
      }

      const { data: request, error: requestError } = await serviceClient
        .from("admin_requests")
        .select("*")
        .eq("token", token)
        .eq("status", "pending")
        .single();

      if (requestError || !request) {
        return json({ error: "Invalid or expired token" }, 404);
      }

      await serviceClient
        .from("admin_requests")
        .update({
          status: "rejected",
          approved_at: new Date().toISOString(),
          approved_by: userId,
        })
        .eq("id", request.id);

      return json({
        success: true,
        message: "Admin request rejected",
      });
    } catch (error) {
      console.error("Admin reject error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }

  // ========================================
  // ROTA LEGADA: GET /admin/requests - Listar requests pendentes
  // ========================================
  if (req.method === "GET" && path === "admin/requests") {
    try {
      const userIsAdmin = await isAdmin(serviceClient, userId);

      if (!userIsAdmin) {
        return safeError("Forbidden", 403);
      }

      const { data: requests, error } = await serviceClient
        .from("admin_requests")
        .select("*")
        .eq("status", "pending")
        .order("requested_at", { ascending: false });

      if (error) {
        return json({ error: "Failed to fetch requests" }, 500);
      }

      return json({ requests });
    } catch (error) {
      console.error("List requests error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }

  return null;
}