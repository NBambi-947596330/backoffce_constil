// ============================================================
// _lib/geo.ts - Geolocalização por IP
// ============================================================
// Usa ip-api.com (grátis, 45 req/min) para obter:
//   - país, código do país
//   - região/estado/província
//   - cidade
//   - CEP (quando disponível)
//   - latitude/longitude
//   - ISP
//
// ⚠️ Faz cache em memória para reduzir chamadas externas.
// ============================================================

export interface GeoLocation {
  country: string | null;
  country_code: string | null;
  region: string | null;
  city: string | null;
  postal_code: string | null;
  latitude: number | null;
  longitude: number | null;
  timezone: string | null;
  isp: string | null;
}

// Cache em memória (por instância do Deno)
// Chave: IP, Valor: { data, timestamp }
const geoCache = new Map<string, { data: GeoLocation; timestamp: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora

/**
 * Verifica se um IP é privado/local (não deve ser geolocalizado).
 */
function isPrivateIP(ip: string): boolean {
  if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return true;
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  if (ip.startsWith("172.16.") || ip.startsWith("172.17.") ||
      ip.startsWith("172.18.") || ip.startsWith("172.19.") ||
      ip.startsWith("172.2") || ip.startsWith("172.30.") ||
      ip.startsWith("172.31.")) return true;
  return false;
}

/**
 * Geolocaliza um IP usando ip-api.com.
 * Retorna null se o IP for privado ou a API falhar.
 */
export async function geolocateIP(ip: string): Promise<GeoLocation | null> {
  if (isPrivateIP(ip)) {
    console.log(`[geo] IP privado, skip: ${ip}`);
    return null;
  }

  // Verifica cache
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    // ip-api.com: HTTP (não HTTPS) no free tier. Timeout de 3s.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);

    const res = await fetch(
      `http://ip-api.com/json/${ip}?fields=status,message,country,countryCode,regionName,city,zip,lat,lon,timezone,isp`,
      { signal: controller.signal },
    );

    clearTimeout(timeoutId);

    if (!res.ok) {
      console.warn(`[geo] HTTP ${res.status} para ${ip}`);
      return null;
    }

    const data = await res.json();

    if (data.status !== "success") {
      console.warn(`[geo] API retornou erro para ${ip}: ${data.message}`);
      return null;
    }

    const location: GeoLocation = {
      country: data.country || null,
      country_code: data.countryCode || null,
      region: data.regionName || null,
      city: data.city || null,
      postal_code: data.zip || null,
      latitude: data.lat != null ? Number(data.lat) : null,
      longitude: data.lon != null ? Number(data.lon) : null,
      timezone: data.timezone || null,
      isp: data.isp || null,
    };

    // Salva no cache
    geoCache.set(ip, { data: location, timestamp: Date.now() });

    console.log(`[geo] ${ip} → ${location.city}, ${location.country}`);
    return location;
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      console.warn(`[geo] Timeout para ${ip}`);
    } else {
      console.error(`[geo] Erro para ${ip}:`, (err as Error).message);
    }
    return null;
  }
}

/**
 * Verifica se o IP está fora do país de operação (ex: Angola).
 * Útil para alertas de segurança.
 */
export function isForeignIP(country_code: string | null, allowedCountries: string[] = ["AO"]): boolean {
  if (!country_code) return false;
  return !allowedCountries.includes(country_code);
}