// ============================================================
// _lib/audit.ts - Auditoria com geolocalização
// ============================================================

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { geolocateIP, isForeignIP } from "./geo.ts";

export interface AuditContext {
  userId: string | null;
  sessionId: string | null;
  ipAddress: string;
  userAgent: string;
  route: string;
  method: string;
  statusCode: number;
  durationMs: number;
  referer: string;
  origin: string;
}

/**
 * Parse simples de User-Agent
 */
export function parseUserAgent(ua: string) {
  const uaLower = ua.toLowerCase();

  let device_type = "desktop";
  if (/mobile|android|iphone|ipod|blackberry|opera mini|iemobile/i.test(ua)) {
    device_type = "mobile";
  } else if (/ipad|tablet|playbook|silk/i.test(ua)) {
    device_type = "tablet";
  }

  let browser = "Unknown";
  if (uaLower.includes("edg/")) browser = "Edge";
  else if (uaLower.includes("chrome/") && !uaLower.includes("edg/")) browser = "Chrome";
  else if (uaLower.includes("firefox/")) browser = "Firefox";
  else if (uaLower.includes("safari/") && !uaLower.includes("chrome/")) browser = "Safari";
  else if (uaLower.includes("opera/") || uaLower.includes("opr/")) browser = "Opera";

  let os = "Unknown";
  if (uaLower.includes("windows")) os = "Windows";
  else if (uaLower.includes("mac os")) os = "macOS";
  else if (uaLower.includes("linux")) os = "Linux";
  else if (uaLower.includes("android")) os = "Android";
  else if (/iphone|ipad|ipod/.test(uaLower)) os = "iOS";

  return { device_type, browser, os };
}

/**
 * Registra uma requisição no audit_logs.
 * Inclui geolocalização por IP (best-effort).
 */
export async function logRequest(
  serviceClient: SupabaseClient,
  ctx: AuditContext,
): Promise<void> {
  try {
    const { device_type, browser, os } = parseUserAgent(ctx.userAgent);

    // 🔍 Geolocalização (best-effort, com cache interno)
    const geo = await geolocateIP(ctx.ipAddress);

    // 🚨 Alerta: se for IP estrangeiro, registra metadata extra
    const isForeign = isForeignIP(geo?.country_code || null);

    const payload: Record<string, unknown> = {
      // Colunas dedicadas
      user_id: ctx.userId,
      action: `request:${ctx.route}`,
      ip_address: ctx.ipAddress,
      user_agent: ctx.userAgent,
      session_id: ctx.sessionId,
      route: ctx.route,
      method: ctx.method,
      status_code: ctx.statusCode,
      duration_ms: ctx.durationMs,
      referer: ctx.referer,
      origin: ctx.origin,
      device_type,
      browser,
      os,
      // Colunas de geolocalização
      country: geo?.country || null,
      country_code: geo?.country_code || null,
      region: geo?.region || null,
      city: geo?.city || null,
      postal_code: geo?.postal_code || null,
      latitude: geo?.latitude ?? null,
      longitude: geo?.longitude ?? null,
      timezone: geo?.timezone || null,
      isp: geo?.isp || null,
      // Metadata
      metadata: {
        referer: ctx.referer,
        origin: ctx.origin,
        session_id: ctx.sessionId,
        is_foreign_ip: isForeign,
      },
    };

    const { data, error } = await serviceClient
      .from("audit_logs")
      .insert(payload)
      .select("id")
      .single();

    if (error) {
      console.error(`[audit] ERRO no insert:`, JSON.stringify(error, null, 2));
      return;
    }

    console.log(`✅ [audit] Log inserido. ID=${data?.id}`);

    // 🚨 Cria alerta se for IP estrangeiro
    if (isForeign && ctx.userId) {
      await serviceClient.from("security_alerts").insert({
        type: "foreign_ip_login",
        severity: "medium",
        description: `Login de IP estrangeiro: ${geo?.country} (${ctx.ipAddress})`,
        metadata: {
          user_id: ctx.userId,
          country: geo?.country,
          city: geo?.city,
          ip: ctx.ipAddress,
          route: ctx.route,
        },
      });
      console.warn(`🚨 [audit] Alerta: IP estrangeiro ${geo?.country} para user ${ctx.userId}`);
    }
  } catch (err) {
    console.error(`💥 [audit] EXCEÇÃO:`, (err as Error).message);
  }
}

/**
 * Registra/atualiza sessão de navegação (com geolocalização).
 */
export async function upsertSession(
  serviceClient: SupabaseClient,
  ctx: {
    userId: string;
    sessionId: string;
    ipAddress: string;
    userAgent: string;
    origin: string;
    referer: string;
  },
): Promise<void> {
  try {
    const { device_type, browser, os } = parseUserAgent(ctx.userAgent);

    // Busca sessão existente
    const { data: existing, error: selectError } = await serviceClient
      .from("user_sessions_audit")
      .select("id, request_count")
      .eq("session_id", ctx.sessionId)
      .eq("is_active", true)
      .maybeSingle();

    if (selectError) {
      console.error(`❌ [audit] Erro ao buscar sessão:`, selectError);
      return;
    }

    if (existing) {
      // Atualiza sessão existente
      const { error: updateError } = await serviceClient
        .from("user_sessions_audit")
        .update({
          last_seen_at: new Date().toISOString(),
          request_count: (existing.request_count || 0) + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id);

      if (updateError) {
        console.error(`❌ [audit] Erro ao atualizar sessão:`, updateError);
      }
    } else {
      // 🔍 Geolocalização
      const geo = await geolocateIP(ctx.ipAddress);

      // Cria nova sessão
      const { error: insertError } = await serviceClient
        .from("user_sessions_audit")
        .insert({
          user_id: ctx.userId,
          session_id: ctx.sessionId,
          ip_address: ctx.ipAddress,
          user_agent: ctx.userAgent,
          device_type,
          browser,
          os,
          origin: ctx.origin,
          referer: ctx.referer,
          country: geo?.country || null,
          country_code: geo?.country_code || null,
          region: geo?.region || null,
          city: geo?.city || null,
          latitude: geo?.latitude ?? null,
          longitude: geo?.longitude ?? null,
          isp: geo?.isp || null,
          is_active: true,
        });

      if (insertError) {
        console.error(`❌ [audit] Erro ao criar sessão:`, insertError);
      } else {
        console.log(`✅ [audit] Nova sessão criada. Localização: ${geo?.city}/${geo?.country}`);
      }
    }
  } catch (err) {
    console.error(`💥 [audit] EXCEÇÃO em upsertSession:`, (err as Error).message);
  }
}