// ============================================================
// _lib/sendgrid-client.ts - Cliente HTTP para edge function sendgrid
// ============================================================
// Consome a função `sendgrid` standalone via HTTP.
//
// Vantagem: código DRY, uma única fonte de verdade para envio de emails.
// O `user-api-v1-5` NÃO envia emails diretamente — ele delega.
//
// Endpoints disponíveis na função sendgrid:
//   GET  /health                → health check
//   GET  /status                → status dos templates
//   POST /send                  → email simples (sandbox opcional)
//   POST /send-real             → email real
//   POST /otp                   → OTP
//   POST /welcome               → boas-vindas
//   POST /reset-password        → reset de senha
//   POST /confirm               → confirmação
//   POST /notification          → notificação genérica
//   POST /simple                → template simples
//   POST /estimate              → orçamento
//   POST /invoice               → fatura
//   POST /proposal              → proposta
//   POST /contact               → formulário de contato
//   POST /bulk                  → envio em massa
// ============================================================

import { SENDGRID_FUNCTION_URL } from "./config.ts";

// ============================================================
// Tipos
// ============================================================

export interface CallResult<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}

interface CallOptions {
  /** Se true, lança exceção em caso de falha. Default: false (best-effort). */
  critical?: boolean;
}

// ============================================================
// Cliente HTTP
// ============================================================

/**
 * Chama um endpoint da função `sendgrid` via HTTP.
 * Por padrão é "best-effort": falhas são logadas mas NÃO propagadas.
 */
async function callSendgrid<T = any>(
  path: string,
  body: Record<string, unknown>,
  options: CallOptions = {},
): Promise<CallResult<T>> {
  const url = `${SENDGRID_FUNCTION_URL}${path}`;
  const logPrefix = `[sendgrid-client ${path}]`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok || data.success === false) {
      const error = data.error || `HTTP ${res.status}`;
      console.warn(`${logPrefix} falhou:`, error);

      if (options.critical) throw new Error(error);
      return { success: false, error };
    }

    console.log(`${logPrefix} OK`);
    return { success: true, data };
  } catch (err) {
    const error = (err as Error).message;
    console.error(`${logPrefix} EXCEÇÃO:`, error);

    if (options.critical) throw err;
    return { success: false, error };
  }
}

// ============================================================
// Wrappers Tipados
// ============================================================
// Cada wrapper mapeia para um endpoint do sendgrid e é o único
// ponto de contato do user-api-v1-5 com o serviço de email.
// ============================================================

/**
 * Envia email de boas-vindas via template.
 * Usado em: register, google.
 */
export async function sendWelcomeEmail(
  to: string,
  data: {
    name: string;
    company?: string;
    role?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/welcome", { to, ...data });
}

/**
 * Envia OTP de verificação.
 * Usado em: register, send-signup-otp (reenvio).
 */
export async function sendOtpEmail(
  to: string,
  data: {
    code?: string;
    name?: string;
    validity?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/otp", { to, ...data });
}

/**
 * Envia email de reset de senha.
 * Usado em: forgot-password.
 */
export async function sendResetPasswordEmail(
  to: string,
  data: {
    name: string;
    code: string;
    link?: string;
    validity?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/reset-password", { to, ...data });
}

/**
 * Envia email de confirmação de conta.
 * Usado em: confirmação de email (caso não seja OTP).
 */
export async function sendConfirmEmail(
  to: string,
  data: {
    name: string;
    link?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/confirm", { to, ...data });
}

/**
 * Envia notificação genérica.
 * Usado em: alertas do sistema, eventos, etc.
 */
export async function sendNotificationEmail(
  to: string,
  data: {
    title: string;
    message: string;
    name?: string;
    details?: string;
    buttonText?: string;
    buttonLink?: string;
    footerMessage?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/notification", { to, ...data });
}

/**
 * Envia fatura por email.
 * Usado em: /sendgrid/invoice (admin), pós-pagamento.
 */
export async function sendInvoiceEmail(
  to: string,
  data: {
    name: string;
    invoiceNo?: string;
    amount?: string;
    issueDate?: string;
    dueDate?: string;
    downloadLink?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/invoice", { to, ...data });
}

/**
 * Envia orçamento por email.
 * Usado em: /sendgrid/estimate (admin).
 */
export async function sendEstimateEmail(
  to: string,
  data: {
    name: string;
    reference?: string;
    total?: string;
    date?: string;
    downloadLink?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/estimate", { to, ...data });
}

/**
 * Envia proposta por email.
 * Usado em: /sendgrid/proposal (admin).
 */
export async function sendProposalEmail(
  to: string,
  data: {
    name: string;
    reference?: string;
    date?: string;
    downloadLink?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/proposal", { to, ...data });
}

/**
 * Envia email com template simples.
 * Usado em: /sendgrid/simple (admin), mensagens avulsas.
 */
export async function sendSimpleEmail(
  to: string,
  data: {
    message: string;
    subject?: string;
    name?: string;
    buttonText?: string;
    buttonLink?: string;
    footerMessage?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/simple", { to, ...data });
}

/**
 * Envia email do formulário de contato.
 * Usado em: /sendgrid/contact (admin), formulário público.
 */
export async function sendContactEmail(data: {
  firstName: string;
  lastName: string;
  companyName?: string;
  email: string;
  message: string;
  sandbox?: boolean;
}): Promise<CallResult> {
  return callSendgrid("/contact", data);
}

/**
 * Envia email simples (raw HTML/text).
 * Usado em: casos customizados, testes.
 */
export async function sendRawEmail(
  to: string,
  data: {
    subject: string;
    text?: string;
    html?: string;
    sandbox?: boolean;
  },
): Promise<CallResult> {
  return callSendgrid("/send", { to, ...data });
}

/**
 * Envia email real, sem sandbox. Útil para testes de produção.
 */
export async function sendRawRealEmail(
  to: string,
  data: {
    subject: string;
    text?: string;
    html?: string;
  },
): Promise<CallResult> {
  return callSendgrid("/send-real", { to, ...data });
}

/**
 * Health check da função sendgrid.
 * Útil para validar se o serviço está no ar.
 */
export async function checkSendgridHealth(): Promise<CallResult> {
  const url = `${SENDGRID_FUNCTION_URL}/health`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    return { success: res.ok, data };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}
