// Supabase Edge Function: constil-remodel
// Canonical authenticated backend for CONSTIL AI Remodel Studio.
// Replaces standalone dev Vite middleware, Vercel serverless handlers, InsForge, and Python OpenRouter flows.
// Requires valid authenticated Supabase user JWT on every request.

import { createClient } from "@supabase/supabase-js";

const REMODEL_BUCKET = "remodel-studio-assets";
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB uploaded room photo
const MAX_DESIGN_BYTES = 25 * 1024 * 1024; // 25 MB generated design
const SIGNED_URL_TTL = 3600; // 1 hour
const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

const ALLOWED_ORIGINS = new Set(
  [
    "https://app.constil.com",
    "https://constil.com",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    ...(Deno.env.get("REMODEL_ALLOWED_ORIGINS") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ],
);

function buildCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") || "";
  const isNgrok = /^https:\/\/[a-z0-9-]+\.(ngrok-free\.dev|ngrok\.app)$/i.test(origin);
  const allowedOrigin = !origin
    ? "https://app.constil.com"
    : ALLOWED_ORIGINS.has(origin) || isNgrok
    ? origin
    : "";

  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }
  return headers;
}

function jsonRes(req: Request, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...buildCorsHeaders(req), "Content-Type": "application/json" },
  });
}

function parseModelList(envVal: string | undefined, defaults: string[]): string[] {
  const parsed = String(envVal || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return parsed.length ? parsed : defaults;
}

const VISION_MODELS = parseModelList(Deno.env.get("REMODEL_VISION_MODEL"), [
  "gpt-6.1-terra",
  "gpt-6-luna",
]);
const IMAGE_MODELS = parseModelList(Deno.env.get("REMODEL_IMAGE_MODEL"), [
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
]);

function checkLiveProviderAccess(userId: string): { allowed: boolean; reason: string } {
  const globallyEnabled = Deno.env.get("REMODEL_LIVE_PROVIDERS_ENABLED") === "true";
  const allowlist = new Set(
    String(Deno.env.get("REMODEL_ALLOWED_TEST_USER_IDS") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (globallyEnabled || allowlist.has(userId)) {
    return { allowed: true, reason: "" };
  }
  return {
    allowed: false,
    reason:
      "AI Remodel Studio live AI and supplier lookups are locked until commercial billing and usage rules are approved by the workspace owner.",
  };
}

function scheduleBackgroundWork(promise: Promise<unknown>) {
  const edgeRuntime = (globalThis as unknown as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } })
    ?.EdgeRuntime;
  if (edgeRuntime && typeof edgeRuntime.waitUntil === "function") {
    edgeRuntime.waitUntil(promise);
  }
  // If EdgeRuntime.waitUntil is unavailable (e.g., local test), caller receives 202 and promise runs best-effort
}

interface MarketDef {
  code: string;
  name: string;
  currency: string;
  locale: string;
  actor: string;
}

const MARKETS: MarketDef[] = [
  { code: "US", name: "United States", currency: "USD", locale: "en-US", actor: "US" },
  { code: "CA", name: "Canada", currency: "CAD", locale: "en-CA", actor: "CA" },
  { code: "GB", name: "England", currency: "GBP", locale: "en-GB", actor: "GB" },
  { code: "FR", name: "France", currency: "EUR", locale: "fr-FR", actor: "FR" },
  { code: "DE", name: "Germany", currency: "EUR", locale: "de-DE", actor: "DE" },
  { code: "IT", name: "Italy", currency: "EUR", locale: "it-IT", actor: "IT" },
  { code: "ES", name: "Spain", currency: "EUR", locale: "es-ES", actor: "ES" },
  { code: "NL", name: "Netherlands", currency: "EUR", locale: "nl-NL", actor: "NL" },
  { code: "BE", name: "Belgium", currency: "EUR", locale: "nl-BE", actor: "BE" },
  { code: "AT", name: "Austria", currency: "EUR", locale: "de-AT", actor: "AT" },
  { code: "IE", name: "Ireland", currency: "EUR", locale: "en-IE", actor: "IE" },
  { code: "PT", name: "Portugal", currency: "EUR", locale: "pt-PT", actor: "PT" },
  { code: "FI", name: "Finland", currency: "EUR", locale: "fi-FI", actor: "FI" },
  { code: "NO", name: "Norway", currency: "NOK", locale: "nb-NO", actor: "NO" },
  { code: "DK", name: "Denmark", currency: "DKK", locale: "da-DK", actor: "DK" },
  { code: "SE", name: "Sweden", currency: "SEK", locale: "sv-SE", actor: "SE" },
  { code: "CH", name: "Switzerland", currency: "CHF", locale: "de-CH", actor: "CH" },
  { code: "PL", name: "Poland", currency: "PLN", locale: "pl-PL", actor: "PL" },
];

function marketFor(code: string): MarketDef {
  const upper = String(code || "").trim().toUpperCase();
  return MARKETS.find((m) => m.code === upper) || MARKETS[1];
}

function resolveRequestedMarket(rawCode: unknown): { market: MarketDef | null; requestedCode: string } {
  const trimmed = String(rawCode ?? "").trim().toUpperCase();
  if (!trimmed) {
    return { market: MARKETS[1], requestedCode: MARKETS[1].code };
  }
  const found = MARKETS.find((m) => m.code === trimmed) || null;
  return { market: found, requestedCode: trimmed };
}

const VISION_PROMPT = `Inspect these remodel photos of one room. Return a single JSON object and nothing else.
Schema:
{"room_type":"bathroom or kitchen or unknown","fixtures":["short names of visible fixtures"],"visible":{"tub":false,"shower":false,"vanity":false,"tile":false,"cabinets":false,"countertop":false,"appliances":false},"condition":"one sentence","length_ft":null,"width_ft":null,"height_ft":null,"length_low_ft":null,"length_high_ft":null,"width_low_ft":null,"width_high_ft":null,"height_low_ft":null,"height_high_ft":null,"confidence":"low or medium or high","notes":"the size cue, or why the size is unknown"}
Rules:
- length and width are the floor footprint in feet. height is the ceiling.
- Use null for any dimension you cannot support from the photo. Never invent a precise measurement.
- confidence is high only when a clear reference and most of the floor are visible.
- fixtures must be visible. A bathtub is not a shower. Cabinets are not a countertop. Tile means tile you can see.`;

const QUESTION_PROMPT = `You are an interior designer standing in this room on a first visit. Look at the photograph and write the opening plus one spoken question for every id you are given.

Return JSON only:
{"opening":"two sentences about this exact photo","questions":[{"id":"scope","prompt":"one or two sentences, asked out loud"}]}

Rules:
- Mention only fixtures you can actually see in the photo.
- Do not ask the client to keep a tub, shower, cabinet, counter, or tile unless that choice is in the list for that id.
- Do not add ids. Do not paste the option list into the prompt.
- Sound like a designer talking, not a form.
- One prompt per id.`;

const LAYOUT_PROMPT = `You are drawing an architect's floor plan of this one room, the way a property map shows a room from above. Match the photo. Do not invent a different room.

Return JSON only:
{"note":"one sentence about the furniture that belongs on a plan","door":"south","walkway":{"x":0.5,"y":0.45,"label":"Open floor"},"pieces":[{"label":"Bed","x":0.1,"y":0.08,"w":0.42,"h":0.34,"tone":"wood","clear":true}]}

Coordinates are fractions of the room, 0 to 1. x,y is the top-left of a piece. w and h are its floor footprint.
x runs left to right as seen in the photo. y = 0 is the far wall. y = 1 is the near edge, closest to the camera.
A counter or cooktop that fills the bottom foreground of the photo is an island close to the camera: y around 0.62 to 0.82. Do not move that cooktop onto the far wall.
A faucet, sink, or backsplash against the far wall stays on the back counter: y around 0 to 0.16.
Appliances stacked on the right side of the photo sit on the right wall, x around 0.72 to 0.9.

A floor plan is a map. It shows only built-in fixtures and large furniture:
Bed, Sofa, Table, Desk, Wardrobe, Counter, Island, Sink, Hob, Oven, Fridge, Vanity, Toilet, Bathtub, Shower.
The label must be exactly one of those words.

Leave out everything else. Never include toys, stuffed animals, plants, flowers, art, rugs, lamps, curtains, pillows, towels, mirrors, baskets, or decoration.
Do not add a fridge, table, tub, or shower unless it is in the frame. If you see an island, label it Island and put the hob on that island, not on the back counter.
Use 2 to 6 pieces. If no door is visible, set door to south. Put the walkway on the open floor, not on top of a piece.
tone is water, steel, wood, tile, or stone.
Set clear to true only when that object is large and unmistakable. Set clear to false when it is small, far away, or tucked in an alcove.`;

const PLAN_PIECE_KINDS = [
  { test: /toilet|\bwc\b|water closet/, label: "Toilet", kind: "wc" },
  { test: /shower/, label: "Shower", kind: "shower" },
  { test: /tub|\bbath\b/, label: "Bathtub", kind: "tub" },
  { test: /vanity/, label: "Vanity", kind: "vanity" },
  { test: /sink|basin/, label: "Sink", kind: "sink" },
  { test: /hob|stove|cooktop|range|burner/, label: "Hob", kind: "hob" },
  { test: /oven/, label: "Oven", kind: "oven" },
  { test: /fridge|refrigerator/, label: "Fridge", kind: "fridge" },
  { test: /island/, label: "Island", kind: "island" },
  { test: /wardrobe|closet|dresser|bookshelf/, label: "Wardrobe", kind: "wardrobe" },
  { test: /desk/, label: "Desk", kind: "desk" },
  { test: /crib|bunk|\bbed\b/, label: "Bed", kind: "bed" },
  { test: /sofa|couch|sectional|loveseat|armchair/, label: "Sofa", kind: "sofa" },
  { test: /dining|table|console/, label: "Table", kind: "table" },
  { test: /counter|cabinet/, label: "Counter", kind: "counter" },
];

function normalizePlanPiece(label: unknown) {
  const name = String(label || "").toLowerCase();
  const match = PLAN_PIECE_KINDS.find((item) => item.test.test(name));
  return match ? { label: match.label, kind: match.kind } : null;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function cleanLayout(data: Record<string, unknown>) {
  const tones = new Set(["water", "steel", "wood", "tile", "stone"]);
  const rawPieces = Array.isArray(data.pieces) ? data.pieces : [];
  const pieces = rawPieces.slice(0, 8).flatMap((piece: Record<string, unknown>) => {
    const named = normalizePlanPiece(piece?.label);
    if (!named) return [];
    const tone = String(piece?.tone || "");
    return [
      {
        label: named.label,
        kind: named.kind,
        x: clamp(piece?.x, 0, 0.9, 0.1),
        y: clamp(piece?.y, 0, 0.9, 0.1),
        w: clamp(piece?.w, 0.08, 0.85, 0.2),
        h: clamp(piece?.h, 0.06, 0.6, 0.14),
        tone: tones.has(tone) ? tone : "stone",
        clear:
          piece?.clear !== false &&
          !(/toilet|wc|shower|tub|bath/i.test(named.label) && Number(piece?.y) < 0.3),
      },
    ];
  });
  if (!pieces.length) {
    throw new Error("This picture did not show furniture a floor plan can draw.");
  }
  const door = ["north", "south", "east", "west"].includes(String(data.door || ""))
    ? String(data.door)
    : "south";
  const walk =
    data.walkway && typeof data.walkway === "object"
      ? (data.walkway as Record<string, unknown>)
      : {};
  return {
    note: String(data.note || "Pieces sit where they appear in the photo.")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 220),
    door,
    walkway: {
      x: clamp(walk.x, 0.15, 0.85, 0.5),
      y: clamp(walk.y, 0.15, 0.85, 0.5),
      label:
        String(walk.label || "Clear walkway").replace(/\s+/g, " ").trim().slice(0, 24) ||
        "Clear walkway",
    },
    pieces,
  };
}

function cleanQuestions(data: Record<string, unknown>, ids: string[]) {
  const allowed = new Set(ids);
  const prompts: Record<string, string> = {};
  const list = Array.isArray(data.questions) ? data.questions : [];
  for (const item of list as Array<Record<string, unknown>>) {
    const id = String(item?.id || "");
    const prompt = String(item?.prompt || "").replace(/\s+/g, " ").trim().slice(0, 420);
    if (allowed.has(id) && prompt) prompts[id] = prompt;
  }
  if (Object.keys(prompts).length < Math.min(3, ids.length)) {
    throw new Error("OpenAI did not write usable questions for that photo.");
  }
  return {
    opening: String(data.opening || "").replace(/\s+/g, " ").trim().slice(0, 500),
    prompts,
  };
}

function isValidUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v || "");
}

function isSafeStoragePath(path: string, userId: string, expectedProjectId?: string | null): boolean {
  if (!path || path.length > 300) return false;
  if (path.includes("..") || path.includes("//") || path.startsWith("/")) return false;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]+\.(jpg|jpeg|png|webp)$/i.test(path)) {
    return false;
  }
  const [pathUserId, pathProjectId] = path.split("/");
  if (pathUserId !== userId) return false;
  if (expectedProjectId && pathProjectId !== expectedProjectId) return false;
  return true;
}

function sanitizeErrorMsg(raw: unknown): string {
  return String(raw || "Request failed")
    .replace(/apify_api_[A-Za-z0-9_-]+/gi, "apify_token_redacted")
    .replace(/sk-[A-Za-z0-9_-]{12,}/gi, "openai_key_redacted")
    .slice(0, 320);
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Strict anti-SSRF image validator: accepts ONLY user-owned storage paths inside
// remodel-studio-assets OR strictly bounded base64 data URLs. Rejects external URLs.
async function resolveValidatedImages(
  serviceClient: any,
  userId: string,
  inputs: unknown[],
  maxCount = 3,
  expectedProjectId?: string | null,
): Promise<string[]> {
  if (!Array.isArray(inputs)) return [];
  const out: string[] = [];

  for (const entry of inputs.slice(0, maxCount)) {
    if (typeof entry !== "string") continue;
    const val = entry.trim();
    if (!val) continue;

    if (val.startsWith("data:image/")) {
      const match = val.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
      if (!match) {
        throw new Error("Only JPEG, PNG, and WebP base64 images are accepted.");
      }
      const approxBytes = Math.floor((match[2].length * 3) / 4);
      if (approxBytes <= 0 || approxBytes > MAX_UPLOAD_BYTES) {
        throw new Error("Image exceeds the 10 MB size limit.");
      }
      out.push(`data:${match[1].toLowerCase()};base64,${match[2]}`);
      continue;
    }

    if (isSafeStoragePath(val, userId, expectedProjectId)) {
      // Confirm DB ownership & expected bucket before any service-role download
      const [{ data: imgRow, error: imgErr }, { data: designRow, error: designErr }] = await Promise.all([
        serviceClient
          .from("remodel_project_images")
          .select("id, storage_bucket, project_id")
          .eq("user_id", userId)
          .eq("storage_path", val)
          .maybeSingle(),
        serviceClient
          .from("remodel_designs")
          .select("id, storage_bucket, project_id")
          .eq("user_id", userId)
          .eq("storage_path", val)
          .maybeSingle(),
      ]);
      if (imgErr && designErr) {
        throw new Error(`Could not verify remodel asset ownership: ${sanitizeErrorMsg(imgErr.message)}`);
      }
      const owned = imgRow || designRow;
      if (!owned || owned.storage_bucket !== REMODEL_BUCKET) {
        throw new Error("Referenced remodel asset does not belong to this user or bucket.");
      }
      if (expectedProjectId && owned.project_id !== expectedProjectId) {
        throw new Error("Referenced remodel asset does not belong to the active project.");
      }

      const { data: blob, error } = await serviceClient.storage
        .from(REMODEL_BUCKET)
        .download(val);
      if (error || !blob) {
        throw new Error("Referenced remodel image could not be loaded from storage.");
      }
      const buf = new Uint8Array(await blob.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_DESIGN_BYTES) {
        throw new Error("Stored image is empty or exceeds the maximum allowed size.");
      }
      const mime = /\.png$/i.test(val)
        ? "image/png"
        : /\.webp$/i.test(val)
        ? "image/webp"
        : "image/jpeg";
      out.push(`data:${mime};base64,${uint8ToBase64(buf)}`);
      continue;
    }

    // Explicitly block http://, https://, file://, metadata IPs, or cross-user paths
    throw new Error(
      "External URLs and unowned storage paths are rejected for security.",
    );
  }
  return out;
}

async function checkRateLimitStrict(
  serviceClient: any,
  userId: string,
  action: string,
  maxReq: number,
  windowSecs = 3600,
): Promise<{ allowed: boolean; reason?: string; status?: number }> {
  try {
    const { data, error } = await serviceClient.rpc("remodel_check_rate_limit", {
      p_user_id: userId,
      p_action: action,
      p_max_requests: maxReq,
      p_window_seconds: windowSecs,
    });
    if (error) {
      return {
        allowed: false,
        status: 503,
        reason: "Usage guard unavailable: rate-limit RPC is missing or unreachable. Refusing uncontrolled provider calls.",
      };
    }
    if (data?.allowed === false) {
      return {
        allowed: false,
        status: 429,
        reason: `Rate limit exceeded for ${action} (${data?.request_count ?? maxReq}/${maxReq}).`,
      };
    }
    return { allowed: true };
  } catch {
    return {
      allowed: false,
      status: 503,
      reason: "Usage guard unavailable. Refusing uncontrolled provider calls.",
    };
  }
}

async function checkRateLimitBestEffort(
  serviceClient: any,
  userId: string,
  action: string,
  maxReq: number,
  windowSecs = 3600,
): Promise<boolean> {
  try {
    const { data, error } = await serviceClient.rpc("remodel_check_rate_limit", {
      p_user_id: userId,
      p_action: action,
      p_max_requests: maxReq,
      p_window_seconds: windowSecs,
    });
    if (error) return true; // Non-billed public FX helper only
    return data?.allowed !== false;
  } catch {
    return true;
  }
}

async function recoverStaleJobsBestEffort(
  serviceClient: any,
  userId: string,
  staleSeconds = 180,
): Promise<void> {
  try {
    const { error } = await serviceClient.rpc("remodel_recover_stale_jobs", {
      p_user_id: userId,
      p_stale_seconds: staleSeconds,
    });
    if (error) {
      console.warn("remodel_recover_stale_jobs failed:", sanitizeErrorMsg(error.message));
    }
  } catch (err) {
    console.warn(
      "remodel_recover_stale_jobs exception:",
      sanitizeErrorMsg(err instanceof Error ? err.message : err),
    );
  }
}

async function claimIdempotentJob(
  serviceClient: any,
  params: {
    userId: string;
    projectId: string | null;
    action: string;
    idempotencyKey: string;
    payloadHash: string;
    variationIndex?: number | null;
    requestMeta?: Record<string, unknown>;
    explicitRetry?: boolean;
  },
) {
  await recoverStaleJobsBestEffort(serviceClient, params.userId, 180);

  const { data, error } = await serviceClient.rpc("remodel_claim_job_atomic", {
    p_user_id: params.userId,
    p_project_id: params.projectId,
    p_action: params.action,
    p_idempotency_key: params.idempotencyKey,
    p_payload_hash: params.payloadHash,
    p_variation_index: params.variationIndex ?? null,
    p_request_meta: params.requestMeta || {},
    p_explicit_retry: Boolean(params.explicitRetry),
  });
  if (error) {
    if (error.code === "PGRST202" || error.message?.includes("Could not find")) {
      throw new Error("Durable job RPC is not installed yet. Run the SQL migration package before invoking paid jobs.");
    }
    throw new Error(sanitizeErrorMsg(error.message));
  }
  if (!data || typeof data !== "object" || !data.claim_status) {
    throw new Error("Durable job claim returned an empty response.");
  }
  if (data.claim_status === "claimed" && (!data.job_id || !data.execution_token)) {
    throw new Error("Durable job claim did not issue a valid execution token.");
  }
  return { schemaMissing: false, ...data };
}

async function heartbeatJob(
  serviceClient: any,
  jobId: string | null,
  executionToken: string | null,
  providerDispatched?: boolean,
): Promise<boolean> {
  if (!jobId || !executionToken) return false;
  try {
    const { data, error } = await serviceClient.rpc("remodel_heartbeat_job_atomic", {
      p_job_id: jobId,
      p_execution_token: executionToken,
      p_provider_dispatched: providerDispatched ?? null,
    });
    if (error) {
      console.warn("remodel_heartbeat_job_atomic failed:", sanitizeErrorMsg(error.message));
      return false;
    }
    return Boolean(data?.updated);
  } catch (err) {
    console.warn("remodel_heartbeat_job_atomic exception:", sanitizeErrorMsg(err instanceof Error ? err.message : err));
    return false;
  }
}

async function updateJobProgress(
  serviceClient: any,
  params: {
    jobId: string | null;
    executionToken: string | null;
    resultMeta: Record<string, unknown>;
    modelUsed?: string;
    providerDispatched?: boolean;
  },
): Promise<boolean> {
  if (!params.jobId || !params.executionToken) return false;
  try {
    const { data, error } = await serviceClient.rpc("remodel_update_job_progress_atomic", {
      p_job_id: params.jobId,
      p_execution_token: params.executionToken,
      p_result_meta: params.resultMeta,
      p_model_used: params.modelUsed || null,
      p_provider_dispatched: params.providerDispatched ?? null,
    });
    if (error) {
      console.warn("remodel_update_job_progress_atomic failed:", sanitizeErrorMsg(error.message));
      return false;
    }
    return Boolean(data?.updated);
  } catch (err) {
    console.warn(
      "remodel_update_job_progress_atomic exception:",
      sanitizeErrorMsg(err instanceof Error ? err.message : err),
    );
    return false;
  }
}

async function isJobCancelled(serviceClient: any, jobId: string | null): Promise<boolean> {
  if (!jobId) return false;
  try {
    const { data, error } = await serviceClient
      .from("remodel_jobs")
      .select("status")
      .eq("id", jobId)
      .maybeSingle();
    if (error) {
      console.warn("isJobCancelled query failed:", sanitizeErrorMsg(error.message));
      return false;
    }
    return data?.status === "cancelled";
  } catch {
    return false;
  }
}

async function completeIdempotentJob(
  serviceClient: any,
  params: {
    jobId: string | null;
    executionToken: string | null;
    status: "completed" | "partially_completed" | "failed" | "cancelled";
    provider?: string;
    modelUsed?: string;
    resultMeta?: Record<string, unknown>;
    errorMessage?: string;
    failureKind?: "pre_dispatch" | "ambiguous_provider" | "provider_rejected" | "timeout" | "cancelled" | null;
    providerDispatched?: boolean;
  },
): Promise<{ updated: boolean; reason: string | null }> {
  if (!params.jobId || !params.executionToken) {
    return { updated: false, reason: "missing_job_or_token" };
  }
  try {
    const { data, error } = await serviceClient.rpc("remodel_complete_job_atomic", {
      p_job_id: params.jobId,
      p_execution_token: params.executionToken,
      p_status: params.status,
      p_provider: params.provider || null,
      p_model_used: params.modelUsed || null,
      p_result_meta: params.resultMeta || null,
      p_error_message: params.errorMessage || null,
      p_failure_kind: params.failureKind || null,
      p_provider_dispatched: params.providerDispatched ?? null,
    });
    if (error) {
      const msg = sanitizeErrorMsg(error.message);
      console.warn("remodel_complete_job_atomic failed:", msg);
      return { updated: false, reason: msg };
    }
    if (data && data.updated === false) {
      console.warn("remodel_complete_job_atomic rejected:", sanitizeErrorMsg(data.reason || data.status || "fenced"));
    }
    return { updated: Boolean(data?.updated), reason: data?.reason || null };
  } catch (err) {
    const msg = sanitizeErrorMsg(err instanceof Error ? err.message : err);
    console.warn("remodel_complete_job_atomic exception:", msg);
    return { updated: false, reason: msg };
  }
}

class ProviderCallError extends Error {
  failureKind: "pre_dispatch" | "ambiguous_provider" | "provider_rejected";
  providerDispatched: boolean;
  constructor(
    message: string,
    failureKind: "pre_dispatch" | "ambiguous_provider" | "provider_rejected",
    providerDispatched: boolean,
  ) {
    super(message);
    this.failureKind = failureKind;
    this.providerDispatched = providerDispatched;
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiChat(
  apiKey: string,
  messages: unknown[],
  onBeforeDispatch?: () => Promise<boolean>,
): Promise<{ json: Record<string, unknown>; model: string }> {
  let lastError = "The OpenAI vision model did not return usable JSON.";
  let dispatchedAny = false;
  for (const model of VISION_MODELS) {
    if (onBeforeDispatch) {
      const stillFenced = await onBeforeDispatch();
      if (!stillFenced) {
        throw new ProviderCallError("Job execution lock lost or cancelled before dispatch.", "pre_dispatch", dispatchedAny);
      }
    }
    dispatchedAny = true;
    let res: Response;
    try {
      res = await fetchWithTimeout(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            response_format: { type: "json_object" },
            messages,
          }),
        },
        35_000,
      );
    } catch (err) {
      throw new ProviderCallError(
        sanitizeErrorMsg(err instanceof Error ? err.message : "OpenAI vision request timed out."),
        "ambiguous_provider",
        true,
      );
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      lastError = data?.error?.message || `OpenAI vision failed (${res.status}).`;
      const errCode = String(data?.error?.code || "");
      const modelMissing = res.status === 404 || errCode === "model_not_found";
      if (!modelMissing) {
        throw new ProviderCallError(
          sanitizeErrorMsg(lastError),
          res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
            ? "provider_rejected"
            : "ambiguous_provider",
          true,
        );
      }
      continue;
    }
    const text = String(data?.choices?.[0]?.message?.content || "");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < start) {
      throw new ProviderCallError("OpenAI returned non-JSON content.", "ambiguous_provider", true);
    }
    return { json: JSON.parse(text.slice(start, end + 1)), model };
  }
  throw new ProviderCallError(sanitizeErrorMsg(lastError), "provider_rejected", dispatchedAny);
}

async function callOpenAiImageSingle(
  apiKey: string,
  prompt: string,
  imageInputs: string[],
  onBeforeDispatch?: () => Promise<boolean>,
): Promise<{ dataUrl: string; b64: string; model: string }> {
  const editing = imageInputs.length > 0;
  let lastError = "OpenAI could not generate that image.";
  let dispatchedAny = false;
  for (const model of IMAGE_MODELS) {
    if (onBeforeDispatch) {
      const stillFenced = await onBeforeDispatch();
      if (!stillFenced) {
        throw new ProviderCallError("Job execution lock lost or cancelled before dispatch.", "pre_dispatch", dispatchedAny);
      }
    }
    const payload: Record<string, unknown> = {
      model,
      prompt,
      size: "1536x1024",
      quality: "medium",
      output_format: "jpeg",
    };
    if (editing) {
      payload.images = imageInputs.slice(0, 3).map((imageUrl) => ({ image_url: imageUrl }));
    }
    dispatchedAny = true;
    let res: Response;
    try {
      res = await fetchWithTimeout(
        editing
          ? "https://api.openai.com/v1/images/edits"
          : "https://api.openai.com/v1/images/generations",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        },
        55_000,
      );
    } catch (err) {
      throw new ProviderCallError(
        sanitizeErrorMsg(err instanceof Error ? err.message : "OpenAI image request timed out."),
        "ambiguous_provider",
        true,
      );
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      lastError = data?.error?.message || `OpenAI image failed (${res.status}).`;
      const errCode = String(data?.error?.code || "");
      const modelMissing = res.status === 404 || errCode === "model_not_found";
      if (!modelMissing) {
        throw new ProviderCallError(
          sanitizeErrorMsg(lastError),
          res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
            ? "provider_rejected"
            : "ambiguous_provider",
          true,
        );
      }
      continue;
    }
    const item = data?.data?.[0];
    if (item?.b64_json) {
      return {
        b64: String(item.b64_json),
        dataUrl: `data:image/jpeg;base64,${item.b64_json}`,
        model,
      };
    }
    if (item?.url) {
      const imgResp = await fetchWithTimeout(String(item.url), {}, 20_000);
      if (imgResp.ok) {
        const bytes = new Uint8Array(await imgResp.arrayBuffer());
        const b64 = uint8ToBase64(bytes);
        return { b64, dataUrl: `data:image/jpeg;base64,${b64}`, model };
      }
    }
    throw new ProviderCallError("OpenAI returned no image payload.", "ambiguous_provider", true);
  }
  throw new ProviderCallError(sanitizeErrorMsg(lastError), "provider_rejected", dispatchedAny);
}

async function persistGeneratedAsset(
  serviceClient: any,
  params: {
    userId: string;
    projectId: string | null;
    jobId: string | null;
    kind: "floor_plan" | "variation" | "edit";
    variationIndex: number | null;
    b64: string;
    promptSummary: string;
    editInstruction?: string;
    modelUsed: string;
    parentDesignId?: string | null;
  },
): Promise<{ storagePath: string | null; signedUrl: string | null; designId: string | null }> {
  if (!params.projectId || !isValidUuid(params.projectId)) {
    return { storagePath: null, signedUrl: null, designId: null };
  }
  try {
    const bytes = base64ToUint8(params.b64);
    const assetUuid = crypto.randomUUID();
    const storagePath = `${params.userId}/${params.projectId}/${params.kind}_${assetUuid}.jpg`;

    const { error: uploadErr } = await serviceClient.storage
      .from(REMODEL_BUCKET)
      .upload(storagePath, bytes, { contentType: "image/jpeg", upsert: false });
    if (uploadErr) {
      return { storagePath: null, signedUrl: null, designId: null };
    }

    const { data: designRow, error: designErr } = await serviceClient
      .from("remodel_designs")
      .insert({
        project_id: params.projectId,
        user_id: params.userId,
        job_id: params.jobId,
        kind: params.kind,
        variation_index: params.variationIndex,
        parent_design_id: params.parentDesignId || null,
        prompt_summary: params.promptSummary.slice(0, 600),
        edit_instruction: params.editInstruction ? params.editInstruction.slice(0, 600) : null,
        model_used: params.modelUsed,
        storage_bucket: REMODEL_BUCKET,
        storage_path: storagePath,
        mime_type: "image/jpeg",
        byte_size: bytes.byteLength,
        is_active: true,
      })
      .select("id")
      .maybeSingle();
    if (designErr) {
      console.warn("remodel_designs insert failed:", sanitizeErrorMsg(designErr.message));
    }

    const { data: signed, error: signErr } = await serviceClient.storage
      .from(REMODEL_BUCKET)
      .createSignedUrl(storagePath, SIGNED_URL_TTL);
    if (signErr) {
      console.warn("createSignedUrl failed:", sanitizeErrorMsg(signErr.message));
    }

    return {
      storagePath,
      signedUrl: signed?.signedUrl || null,
      designId: designErr ? null : (designRow?.id || null),
    };
  } catch (err) {
    console.warn("persistGeneratedAsset exception:", sanitizeErrorMsg(err instanceof Error ? err.message : err));
    return { storagePath: null, signedUrl: null, designId: null };
  }
}

async function getCache(serviceClient: any, key: string) {
  try {
    const { data, error } = await serviceClient
      .from("remodel_provider_cache")
      .select("payload, expires_at")
      .eq("cache_key", key)
      .maybeSingle();
    if (error) return null;
    if (data && new Date(data.expires_at).getTime() > Date.now()) {
      return data.payload;
    }
  } catch {
    // ignore if table not yet applied
  }
  return null;
}

async function setCache(serviceClient: any, key: string, kind: "fx_rate" | "supplier_search", payload: unknown, ttlMs = CACHE_TTL_MS) {
  try {
    const { error } = await serviceClient.from("remodel_provider_cache").upsert({
      cache_key: key,
      cache_kind: kind,
      payload,
      fetched_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + ttlMs).toISOString(),
    });
    if (error) {
      console.warn("remodel_provider_cache upsert failed:", sanitizeErrorMsg(error.message));
    }
  } catch {
    // ignore if table not yet applied
  }
}

async function getDatedUsdRate(
  serviceClient: any,
  currency: string,
): Promise<{ rate: number; rateDate: string; source: string }> {
  const code = String(currency || "USD").toUpperCase();
  if (code === "USD") {
    return {
      rate: 1,
      rateDate: new Date().toISOString().slice(0, 10),
      source: "base_usd",
    };
  }
  const cacheKey = `fx:USD:${code}`;
  const cached = await getCache(serviceClient, cacheKey);
  if (cached && Number(cached.rate) > 0) {
    return {
      rate: Number(cached.rate),
      rateDate: String(cached.rateDate || new Date().toISOString().slice(0, 10)),
      source: "frankfurter.app (cached)",
    };
  }

  const res = await fetchWithTimeout(
    `https://api.frankfurter.app/latest?from=USD&to=${encodeURIComponent(code)}`,
    {},
    10_000,
  );
  const data = await res.json().catch(() => ({}));
  const rate = Number(data?.rates?.[code]);
  if (!res.ok || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("Today's exchange rate could not be loaded.");
  }
  const rateDate = String(data?.date || new Date().toISOString().slice(0, 10));
  await setCache(serviceClient, cacheKey, "fx_rate", { rate, rateDate });
  return { rate, rateDate, source: "frankfurter.app" };
}

function safeStoreUrl(value: unknown): string {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol === "https:" || url.protocol === "http:") return url.toString();
  } catch {
    return "";
  }
  return "";
}

function supplierName(item: Record<string, unknown>): string {
  const named = String(item?.sellerName || item?.cheapestSeller || item?.headlineSeller || "").trim();
  if (named) return named;
  const domain = String(item?.merchantDomain || "").trim().replace(/^www\./i, "");
  if (!domain) return "";
  return domain.split(".")[0].replace(/-/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
}

function formatStorePrice(amount: unknown, currency: string): string {
  const val = Number(amount);
  if (!Number.isFinite(val)) return "";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(val);
  } catch {
    return `${val.toFixed(2)} ${currency}`;
  }
}

function offersFrom(items: Array<Record<string, unknown>>) {
  const candidates: Array<{
    supplier: string;
    amount: number;
    currency: string;
    title: string;
    url: string;
    rank: number;
  }> = [];
  for (const item of items || []) {
    const supplier = supplierName(item);
    const amount = Number(item?.price ?? item?.minPrice ?? item?.minTotalPrice);
    const currency = String(item?.currency || "").trim();
    if (!supplier || !Number.isFinite(amount) || !currency) continue;
    candidates.push({
      supplier,
      amount,
      currency,
      title: String(item.offerTitle || item.productTitle || item.title || supplier).slice(0, 140),
      url: safeStoreUrl(item.offerUrl || item.productUrl || item.googleShoppingUrl),
      rank: item?.type === "offer" ? 0 : 1,
    });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.amount - b.amount);
  const seen = new Set<string>();
  const offers = [];
  for (const c of candidates) {
    const k = c.supplier.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    offers.push({
      supplier: c.supplier,
      title: c.title,
      price: formatStorePrice(c.amount, c.currency),
      url: c.url,
    });
    if (offers.length === 2) break;
  }
  return offers;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: buildCorsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonRes(req, { error: "Method not allowed. Use POST." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return jsonRes(req, { error: "Supabase server configuration missing." }, 500);
  }

  // Strictly authenticate user JWT from Authorization header
  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonRes(req, { error: "Unauthorized: Missing Bearer token." }, 401);
  }
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    return jsonRes(req, { error: "Unauthorized: Empty token." }, 401);
  }

  const serviceClient = createClient(supabaseUrl, serviceKey);
  const { data: userData, error: authErr } = await serviceClient.auth.getUser(token);
  if (authErr || !userData?.user?.id) {
    return jsonRes(req, { error: "Unauthorized: Invalid or expired session." }, 401);
  }
  const userId = userData.user.id;

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return jsonRes(req, { error: "Invalid JSON body." }, 400);
  }

  const action = String(body.action || "").trim().toLowerCase();
  if (!action) {
    return jsonRes(req, { error: "Missing action." }, 400);
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Capabilities / Safe Readiness Check
    // -----------------------------------------------------------------------
    if (action === "capabilities") {
      const openaiConfigured = Boolean(
        Deno.env.get("REMODEL_OPENAI_API_KEY") || Deno.env.get("OPENAI_API_KEY"),
      );
      const apifyConfigured = Boolean(
        Deno.env.get("REMODEL_APIFY_TOKEN") || Deno.env.get("APIFY_TOKEN"),
      );
      const liveGate = checkLiveProviderAccess(userId);
      return jsonRes(req, {
        ok: true,
        user_id: userId,
        vision_models: VISION_MODELS,
        image_models: IMAGE_MODELS,
        live_providers_enabled: Deno.env.get("REMODEL_LIVE_PROVIDERS_ENABLED") === "true",
        user_authorized_for_live: liveGate.allowed,
        providers: {
          openai: openaiConfigured,
          apify: apifyConfigured,
        },
      });
    }

    // -----------------------------------------------------------------------
    // 2. FX Rates (never silently substitutes 1:1 or another country)
    // -----------------------------------------------------------------------
    if (action === "rates") {
      const allowed = await checkRateLimitBestEffort(serviceClient, userId, "rates", 120, 3600);
      if (!allowed) return jsonRes(req, { error: "Rate limit exceeded for FX rates." }, 429);

      const { market, requestedCode } = resolveRequestedMarket(body.country);
      if (!market) {
        return jsonRes(req, { error: `Unsupported country code "${requestedCode}" for FX localization.` }, 400);
      }
      try {
        const fx = await getDatedUsdRate(serviceClient, market.currency);
        return jsonRes(req, {
          country: market.code,
          countryName: market.name,
          currency: market.currency,
          locale: market.locale,
          rate: fx.rate,
          rate_date: fx.rateDate,
          source: fx.source,
          rateReady: true,
          rows: [],
        });
      } catch (err) {
        return jsonRes(
          req,
          {
            country: market.code,
            countryName: market.name,
            currency: market.currency,
            locale: market.locale,
            rate: null,
            rateReady: false,
            error: sanitizeErrorMsg(err instanceof Error ? err.message : err),
          },
          502,
        );
      }
    }

    // -----------------------------------------------------------------------
    // 3. OpenAI Photo Vision Analysis (supports async EdgeRuntime.waitUntil)
    // -----------------------------------------------------------------------
    if (action === "analyze") {
      const gate = checkLiveProviderAccess(userId);
      if (!gate.allowed) return jsonRes(req, { error: gate.reason }, 403);

      const rlHour = await checkRateLimitStrict(serviceClient, userId, "analyze", 25, 3600);
      if (!rlHour.allowed) return jsonRes(req, { error: rlHour.reason }, rlHour.status || 429);

      const rlDay = await checkRateLimitStrict(serviceClient, userId, "analyze", 80, 86400);
      if (!rlDay.allowed) return jsonRes(req, { error: rlDay.reason }, rlDay.status || 429);

      const openaiKey = Deno.env.get("REMODEL_OPENAI_API_KEY") || Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        return jsonRes(req, { error: "REMODEL_OPENAI_API_KEY is not configured on the server." }, 503);
      }

      const projectId = isValidUuid(String(body.project_id || "")) ? String(body.project_id) : null;
      const images = await resolveValidatedImages(serviceClient, userId, body.images || [], 3, projectId);
      if (!images.length) return jsonRes(req, { error: "Upload a photo first." }, 400);

      const idempotencyKey = String(body.idempotency_key || crypto.randomUUID()).slice(0, 120);
      const payloadHash = await sha256Hex(JSON.stringify({ action, projectId, count: images.length, firstLen: images[0].length }));
      const claim = await claimIdempotentJob(serviceClient, {
        userId,
        projectId,
        action: "analyze",
        idempotencyKey,
        payloadHash,
        explicitRetry: Boolean(body.confirm_retry_ambiguous),
      });

      if (claim.claim_status === "payload_mismatch") {
        return jsonRes(req, { error: "Conflicting idempotency key payload." }, 409);
      }
      if (claim.claim_status === "retry_requires_authorization") {
        return jsonRes(
          req,
          {
            job_id: claim.job_id,
            status: claim.job_status,
            provider_dispatched: Boolean(claim.provider_dispatched),
            failure_kind: claim.failure_kind || "ambiguous_provider",
            requires_explicit_retry: true,
            error: "Previous analysis attempt may have reached the AI provider and is blocked from automatic re-execution. Pass confirm_retry_ambiguous: true to authorize retry.",
          },
          409,
        );
      }
      if (claim.claim_status === "replay") {
        if (claim.result_meta?.vision) {
          return jsonRes(req, { vision: claim.result_meta.vision, job_id: claim.job_id, status: claim.job_status, is_replay: true });
        }
        if (claim.job_status === "processing") {
          return jsonRes(req, { job_id: claim.job_id, status: "processing" }, 202);
        }
        return jsonRes(req, { job_id: claim.job_id, status: claim.job_status, error: claim.error_message || "Analysis job already processed." }, 409);
      }

      const runAnalyze = async () => {
        let dispatched = false;
        try {
          const result = await callOpenAiChat(
            openaiKey,
            [
              {
                role: "user",
                content: [
                  { type: "text", text: VISION_PROMPT },
                  ...images.map((url) => ({ type: "image_url", image_url: { url } })),
                ],
              },
            ],
            async () => {
              const ok = await heartbeatJob(serviceClient, claim.job_id, claim.execution_token, true);
              if (ok) dispatched = true;
              return ok;
            },
          );
          await completeIdempotentJob(serviceClient, {
            jobId: claim.job_id,
            executionToken: claim.execution_token,
            status: "completed",
            provider: "openai",
            modelUsed: result.model,
            resultMeta: { vision: result.json },
            providerDispatched: true,
          });
          return { ok: true as const, vision: result.json, model: result.model };
        } catch (err) {
          const isPce = err instanceof ProviderCallError;
          const msg = sanitizeErrorMsg(err instanceof Error ? err.message : err);
          await completeIdempotentJob(serviceClient, {
            jobId: claim.job_id,
            executionToken: claim.execution_token,
            status: "failed",
            provider: "openai",
            errorMessage: msg,
            failureKind: isPce ? err.failureKind : dispatched ? "ambiguous_provider" : "pre_dispatch",
            providerDispatched: dispatched || (isPce && err.providerDispatched),
          });
          return { ok: false as const, error: msg };
        }
      };

      if (body.async === true) {
        scheduleBackgroundWork(runAnalyze());
        return jsonRes(req, { job_id: claim.job_id, status: "processing" }, 202);
      }

      const outcome = await runAnalyze();
      if (!outcome.ok) {
        return jsonRes(req, { error: outcome.error, job_id: claim.job_id }, 502);
      }
      return jsonRes(req, { vision: outcome.vision, model: outcome.model, job_id: claim.job_id, status: "completed" });
    }

    // -----------------------------------------------------------------------
    // 4. OpenAI Dynamic Photo-Specific Designer Questions
    // -----------------------------------------------------------------------
    if (action === "questions") {
      const gate = checkLiveProviderAccess(userId);
      if (!gate.allowed) return jsonRes(req, { error: gate.reason }, 403);

      const rl = await checkRateLimitStrict(serviceClient, userId, "questions", 40, 3600);
      if (!rl.allowed) return jsonRes(req, { error: rl.reason }, rl.status || 429);

      const openaiKey = Deno.env.get("REMODEL_OPENAI_API_KEY") || Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        return jsonRes(req, { error: "REMODEL_OPENAI_API_KEY is not configured on the server." }, 503);
      }

      const images = await resolveValidatedImages(serviceClient, userId, [body.image], 1);
      if (!images.length) return jsonRes(req, { error: "A valid photo is required." }, 400);

      const rawSlots = Array.isArray(body.slots) ? body.slots.slice(0, 12) : [];
      const slots = rawSlots.map((s: any) => ({
        id: String(s?.id || "").slice(0, 40),
        choices: Array.isArray(s?.choices) ? s.choices.map((c: unknown) => String(c).slice(0, 80)).slice(0, 16) : [],
      })).filter((s: { id: string }) => s.id);
      if (!slots.length) return jsonRes(req, { error: "No question slots provided." }, 400);

      const result = await callOpenAiChat(openaiKey, [
        {
          role: "user",
          content: [
            { type: "text", text: `${QUESTION_PROMPT}\n\nDecisions:\n${JSON.stringify(slots)}` },
            { type: "image_url", image_url: { url: images[0] } },
          ],
        },
      ]);
      const cleaned = cleanQuestions(result.json, slots.map((s: { id: string }) => s.id));
      return jsonRes(req, { ...cleaned, model: result.model });
    }

    // -----------------------------------------------------------------------
    // 5. OpenAI Photo-to-SVG Layout Extraction (supports RoomPlan.jsx)
    // -----------------------------------------------------------------------
    if (action === "layout") {
      const gate = checkLiveProviderAccess(userId);
      if (!gate.allowed) return jsonRes(req, { error: gate.reason }, 403);

      const rl = await checkRateLimitStrict(serviceClient, userId, "layout", 40, 3600);
      if (!rl.allowed) return jsonRes(req, { error: rl.reason }, rl.status || 429);

      const openaiKey = Deno.env.get("REMODEL_OPENAI_API_KEY") || Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        return jsonRes(req, { error: "REMODEL_OPENAI_API_KEY is not configured on the server." }, 503);
      }

      const images = await resolveValidatedImages(serviceClient, userId, [body.image], 1);
      if (!images.length) return jsonRes(req, { error: "A valid photo is required." }, 400);

      const result = await callOpenAiChat(openaiKey, [
        {
          role: "user",
          content: [
            { type: "text", text: LAYOUT_PROMPT },
            { type: "image_url", image_url: { url: images[0] } },
          ],
        },
      ]);
      const layout = cleanLayout(result.json);
      return jsonRes(req, { layout, model: result.model });
    }

    // -----------------------------------------------------------------------
    // 6. OpenAI Image Generation / Editing (idempotent, durable, private bucket)
    // -----------------------------------------------------------------------
    if (action === "image") {
      const gate = checkLiveProviderAccess(userId);
      if (!gate.allowed) return jsonRes(req, { error: gate.reason }, 403);

      const rlHour = await checkRateLimitStrict(serviceClient, userId, "image", 30, 3600);
      if (!rlHour.allowed) return jsonRes(req, { error: rlHour.reason }, rlHour.status || 429);

      const rlDay = await checkRateLimitStrict(serviceClient, userId, "image", 90, 86400);
      if (!rlDay.allowed) return jsonRes(req, { error: rlDay.reason }, rlDay.status || 429);

      const openaiKey = Deno.env.get("REMODEL_OPENAI_API_KEY") || Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        return jsonRes(req, { error: "REMODEL_OPENAI_API_KEY is not configured on the server." }, 503);
      }

      const projectId = isValidUuid(String(body.project_id || "")) ? String(body.project_id) : null;
      const prompts = (Array.isArray(body.prompts) ? body.prompts : [body.prompt])
        .map((p: unknown) => String(p || "").trim().slice(0, 4000))
        .filter(Boolean)
        .slice(0, 3);
      if (!prompts.length) return jsonRes(req, { error: "A prompt is required." }, 400);

      const kindRaw = String(body.kind || (body.images?.length ? "edit" : "variation")).toLowerCase();
      const kind: "floor_plan" | "variation" | "edit" =
        kindRaw === "floor_plan" ? "floor_plan" : kindRaw === "edit" ? "edit" : "variation";
      const variationIndex = Number.isInteger(body.variation_index)
        ? Math.max(0, Math.min(2, Number(body.variation_index)))
        : null;

      // Enforce strict cross-tenant ownership on parent_design_id BEFORE claiming or calling OpenAI
      const rawParentId = String(body.parent_design_id || "");
      let validatedParentDesignId: string | null = null;
      if (rawParentId) {
        if (!isValidUuid(rawParentId)) {
          return jsonRes(req, { error: "Invalid parent_design_id." }, 400);
        }
        let q = serviceClient
          .from("remodel_designs")
          .select("id, project_id")
          .eq("id", rawParentId)
          .eq("user_id", userId);
        if (projectId) q = q.eq("project_id", projectId);
        const { data: parentDesign } = await q.maybeSingle();
        if (!parentDesign) {
          return jsonRes(req, { error: "Forbidden: parent_design_id does not belong to your project." }, 403);
        }
        validatedParentDesignId = parentDesign.id;
      }

      const validatedRefs = await resolveValidatedImages(serviceClient, userId, body.images || [], 3, projectId);
      const idempotencyKey = String(body.idempotency_key || crypto.randomUUID()).slice(0, 120);
      const payloadHash = await sha256Hex(JSON.stringify({ action, projectId, kind, variationIndex, prompts, refCount: validatedRefs.length, parentDesignId: validatedParentDesignId }));

      const claim = await claimIdempotentJob(serviceClient, {
        userId,
        projectId,
        action: "image",
        idempotencyKey,
        payloadHash,
        variationIndex,
        requestMeta: { kind, count: prompts.length },
        explicitRetry: Boolean(body.confirm_retry_ambiguous),
      });

      if (claim.claim_status === "payload_mismatch") {
        return jsonRes(req, { error: "Conflicting idempotency key payload." }, 409);
      }
      if (claim.claim_status === "retry_requires_authorization") {
        return jsonRes(
          req,
          {
            job_id: claim.job_id,
            status: claim.job_status,
            provider_dispatched: Boolean(claim.provider_dispatched),
            failure_kind: claim.failure_kind || "ambiguous_provider",
            requires_explicit_retry: true,
            error: "Previous image request may already have been submitted to OpenAI. Automatic retry is blocked to avoid duplicate billing. Confirm explicit retry only after checking for existing designs.",
          },
          409,
        );
      }
      if (claim.claim_status === "replay") {
        if (claim.job_status === "processing") {
          return jsonRes(req, { job_id: claim.job_id, status: "processing" }, 202);
        }
        if (claim.result_meta) {
          const paths: Array<string | null> = Array.isArray(claim.result_meta.storage_paths)
            ? claim.result_meta.storage_paths
            : [];
          const reSigned = await Promise.all(
            paths.map(async (p) => {
              if (!p || !isSafeStoragePath(p, userId, projectId)) return "";
              const { data } = await serviceClient.storage.from(REMODEL_BUCKET).createSignedUrl(p, SIGNED_URL_TTL);
              return data?.signedUrl || "";
            }),
          );
          return jsonRes(req, {
            ...claim.result_meta,
            image: reSigned.find(Boolean) || "",
            images: reSigned,
            job_id: claim.job_id,
            status: claim.job_status,
            is_replay: true,
          });
        }
        return jsonRes(
          req,
          {
            job_id: claim.job_id,
            status: claim.job_status,
            error: "This image generation request was already processed earlier. Start a new explicit request instead of duplicating paid calls.",
          },
          409,
        );
      }

      const executeImageJob = async () => {
        const outputs: Array<{ image: string; storage_path: string | null; design_id: string | null; model: string }> = [];
        let lastError = "";
        let anyDispatched = false;
        let lastFailureKind: "pre_dispatch" | "ambiguous_provider" | "provider_rejected" = "pre_dispatch";

        try {
          for (let i = 0; i < prompts.length; i++) {
            if (await isJobCancelled(serviceClient, claim.job_id)) {
              lastError = "Cancelled by user.";
              break;
            }
            if (i > 0) await new Promise((r) => setTimeout(r, 600));
            try {
              const gen = await callOpenAiImageSingle(
                openaiKey,
                prompts[i],
                validatedRefs,
                async () => {
                  const ok = await heartbeatJob(serviceClient, claim.job_id, claim.execution_token, true);
                  if (ok) anyDispatched = true;
                  return ok;
                },
              );
              const stored = await persistGeneratedAsset(serviceClient, {
                userId,
                projectId,
                jobId: claim.job_id,
                kind,
                variationIndex: kind === "variation" ? (variationIndex ?? i) : variationIndex,
                b64: gen.b64,
                promptSummary: prompts[i],
                editInstruction: kind === "edit" ? String(body.edit_instruction || prompts[i]) : undefined,
                modelUsed: gen.model,
                parentDesignId: validatedParentDesignId,
              });
              outputs.push({
                image: stored.signedUrl || gen.dataUrl,
                storage_path: stored.storagePath,
                design_id: stored.designId,
                model: gen.model,
              });
            } catch (err) {
              const isPce = err instanceof ProviderCallError;
              if (isPce) {
                lastFailureKind = err.failureKind;
                if (err.providerDispatched) anyDispatched = true;
              } else if (anyDispatched) {
                lastFailureKind = "ambiguous_provider";
              }
              lastError = sanitizeErrorMsg(err instanceof Error ? err.message : err);
              outputs.push({ image: "", storage_path: null, design_id: null, model: "" });
            }

            await updateJobProgress(serviceClient, {
              jobId: claim.job_id,
              executionToken: claim.execution_token,
              modelUsed: outputs.find((o) => o.model)?.model || IMAGE_MODELS[0],
              providerDispatched: anyDispatched,
              resultMeta: {
                storage_paths: outputs.map((o) => o.storage_path),
                design_ids: outputs.map((o) => o.design_id),
                completed_steps: outputs.length,
                total_steps: prompts.length,
              },
            });
          }

          const urls = outputs.map((o) => o.image);
          const successCount = urls.filter(Boolean).length;
          if (successCount === 0) {
            await completeIdempotentJob(serviceClient, {
              jobId: claim.job_id,
              executionToken: claim.execution_token,
              status: "failed",
              provider: "openai",
              errorMessage: lastError || "Image generation failed.",
              failureKind: lastFailureKind,
              providerDispatched: anyDispatched,
            });
            return { ok: false as const, error: lastError || "Image generation failed." };
          }

          const jobStatus: "completed" | "partially_completed" =
            successCount < prompts.length ? "partially_completed" : "completed";
          const payload = {
            image: urls.find(Boolean) || "",
            images: urls,
            storage_paths: outputs.map((o) => o.storage_path),
            design_ids: outputs.map((o) => o.design_id),
            model: outputs.find((o) => o.model)?.model || IMAGE_MODELS[0],
            error: lastError,
            job_id: claim.job_id,
            status: jobStatus,
          };

          await completeIdempotentJob(serviceClient, {
            jobId: claim.job_id,
            executionToken: claim.execution_token,
            status: jobStatus,
            provider: "openai",
            modelUsed: payload.model,
            providerDispatched: anyDispatched,
            failureKind: jobStatus === "partially_completed" ? lastFailureKind : null,
            resultMeta: {
              storage_paths: payload.storage_paths,
              design_ids: payload.design_ids,
              model: payload.model,
              completed_steps: outputs.length,
              total_steps: prompts.length,
            },
            errorMessage: lastError || undefined,
          });

          return { ok: true as const, payload };
        } catch (fatalErr) {
          const msg = sanitizeErrorMsg(fatalErr instanceof Error ? fatalErr.message : fatalErr);
          await completeIdempotentJob(serviceClient, {
            jobId: claim.job_id,
            executionToken: claim.execution_token,
            status: "failed",
            provider: "openai",
            errorMessage: msg,
            failureKind: anyDispatched ? "ambiguous_provider" : "pre_dispatch",
            providerDispatched: anyDispatched,
          });
          return { ok: false as const, error: msg };
        }
      };

      if (body.async === true) {
        scheduleBackgroundWork(executeImageJob());
        return jsonRes(req, { job_id: claim.job_id, status: "processing" }, 202);
      }

      const outcome = await executeImageJob();
      if (!outcome.ok) {
        return jsonRes(req, { error: outcome.error, job_id: claim.job_id }, 502);
      }
      return jsonRes(req, outcome.payload);
    }

    // -----------------------------------------------------------------------
    // 7. Apify Google Shopping Supplier Comparison
    // -----------------------------------------------------------------------
    if (action === "suppliers") {
      const { market, requestedCode } = resolveRequestedMarket(body.country);
      if (!market) {
        return jsonRes(
          req,
          { error: `Unsupported supplier country code "${requestedCode}". Please select a supported market.` },
          400,
        );
      }

      const placeRaw = String(body.place || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const place = !placeRaw
        ? ""
        : placeRaw.toLowerCase().includes(market.name.toLowerCase()) ||
          (market.code === "GB" && /\b(united kingdom|uk|england|scotland|wales)\b/i.test(placeRaw))
        ? placeRaw
        : market.code === "GB"
        ? `${placeRaw}, United Kingdom`
        : `${placeRaw}, ${market.name}`;

      let rate = 1;
      let rateDate = new Date().toISOString().slice(0, 10);
      let rateSource = "base_usd";
      const supplierError = "";
      try {
        const fx = await getDatedUsdRate(serviceClient, market.currency);
        rate = fx.rate;
        rateDate = fx.rateDate;
        rateSource = fx.source;
      } catch (err) {
        const msg = sanitizeErrorMsg(err instanceof Error ? err.message : err);
        return jsonRes(
          req,
          {
            country: market.code,
            countryName: market.name,
            currency: market.currency,
            locale: market.locale,
            rate: null,
            rateReady: false,
            rows: [],
            error: msg,
            supplierError: msg,
          },
          502,
        );
      }

      if (body.ratesOnly) {
        return jsonRes(req, {
          country: market.code,
          countryName: market.name,
          currency: market.currency,
          locale: market.locale,
          rate,
          rate_date: rateDate,
          rate_source: rateSource,
          rateReady: true,
          place,
          supplierError: "",
          rows: [],
        });
      }

      const gate = checkLiveProviderAccess(userId);
      if (!gate.allowed) return jsonRes(req, { error: gate.reason }, 403);

      const rlHour = await checkRateLimitStrict(serviceClient, userId, "suppliers", 20, 3600);
      if (!rlHour.allowed) return jsonRes(req, { error: rlHour.reason }, rlHour.status || 429);

      const rlDay = await checkRateLimitStrict(serviceClient, userId, "suppliers", 60, 86400);
      if (!rlDay.allowed) return jsonRes(req, { error: rlDay.reason }, rlDay.status || 429);

      const apifyToken = Deno.env.get("REMODEL_APIFY_TOKEN") || Deno.env.get("APIFY_TOKEN") || "";
      if (!apifyToken) {
        return jsonRes(req, {
          country: market.code,
          countryName: market.name,
          currency: market.currency,
          locale: market.locale,
          rate,
          rate_date: rateDate,
          rateReady: true,
          place,
          supplierError: "REMODEL_APIFY_TOKEN is not set on the server. Store prices cannot be loaded yet.",
          rows: [],
        });
      }

      const materials = (Array.isArray(body.materials) ? body.materials : [])
        .map((m: unknown) => String(m || "").trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 8);
      if (!materials.length) return jsonRes(req, { error: "No materials provided to price." }, 400);

      const room = String(body.room || "").slice(0, 80);
      const roomLower = room.toLowerCase();
      const shoppingRoom = roomLower.includes("bath") || roomLower.includes("powder")
        ? "bathroom"
        : roomLower.includes("kitchen")
        ? "kitchen"
        : room.replace(/\(.*?\)/g, " ").replace(/\s+/g, " ").trim();

      const queries = materials
        .map((m) => `${shoppingRoom} ${m.replace(/\ballowance\b/gi, " ")}`.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (!queries.length) return jsonRes(req, { error: "No searchable material names provided." }, 400);
      const cacheKey = `sup:v2|${market.code}|${place}|${queries.join("|")}`;
      const limitCooldown = await getCache(serviceClient, "sup:daily_limit");
      if (limitCooldown?.notice) {
        return jsonRes(req, {
          country: market.code,
          countryName: market.name,
          currency: market.currency,
          locale: market.locale,
          rate,
          rate_date: rateDate,
          rateReady: true,
          place,
          supplierError: String(limitCooldown.notice),
          rows: [],
        });
      }

      const cachedRows = await getCache(serviceClient, cacheKey);
      if (cachedRows && Array.isArray(cachedRows.rows)) {
        return jsonRes(req, {
          country: market.code,
          countryName: market.name,
          currency: market.currency,
          locale: market.locale,
          rate,
          rate_date: rateDate,
          rateReady: true,
          place,
          supplierError: cachedRows.notice || "",
          rows: cachedRows.rows,
          cached: true,
        });
      }

      if (!/^[A-Z]{2}$/.test(market.actor)) {
        return jsonRes(req, { error: `Invalid supplier country configuration for ${market.name}.` }, 500);
      }

      const actorInput: Record<string, unknown> = {
        queries,
        country: market.actor,
        language: "en",
        condition: "any",
        maxProducts: Math.max(queries.length * 8, 8),
        maxProductsPerQuery: 8,
        fetchOffers: true,
        maxOffersPerProduct: 10,
        includeDetails: false,
        resolveOfferUrls: true,
      };
      if (place) {
        actorInput.location = place;
      }

      const endpoint = new URL(
        "https://api.apify.com/v2/acts/wrenfield-data~google-shopping-price-comparison/run-sync-get-dataset-items",
      );
      endpoint.searchParams.set("timeout", "120");
      endpoint.searchParams.set("maxTotalChargeUsd", "0.8");

      let apifyRes: Response;
      try {
        apifyRes = await fetchWithTimeout(
          endpoint.toString(),
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apifyToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(actorInput),
          },
          125_000,
        );
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err || "");
        const isTimeout = /abort/i.test(rawErr);
        const msg = isTimeout
          ? `Supplier price lookup for ${market.name} timed out. Please try again in a moment.`
          : `Could not reach the supplier lookup service for ${market.name}: ${sanitizeErrorMsg(rawErr)}`;
        return jsonRes(req, { error: msg }, 502);
      }

      const data = await apifyRes.json().catch(() => null);
      if (!apifyRes.ok || !Array.isArray(data)) {
        const rawErrField =
          typeof data?.error === "string"
            ? data.error
            : data?.error?.message || data?.message || "";
        const errDetail = sanitizeErrorMsg(rawErrField);
        const msg = apifyRes.status === 400
          ? `Supplier search parameters were rejected for ${market.name}${errDetail ? `: ${errDetail}` : "."}`
          : apifyRes.status === 402 || apifyRes.status === 429
          ? `Supplier search quota reached for now. Please try again later.`
          : errDetail || `Store search failed (${apifyRes.status}).`;
        return jsonRes(req, { error: msg }, 502);
      }

      const grouped = new Map<string, Array<Record<string, unknown>>>(
        queries.map((q) => [q.toLowerCase(), []]),
      );
      for (const item of data) {
        const q = String(item?.source?.input || "").trim().toLowerCase();
        if (grouped.has(q)) grouped.get(q)!.push(item);
      }

      const rows = materials.map((material, idx) => {
        const items = grouped.get(queries[idx].toLowerCase()) || [];
        const offers = offersFrom(items);
        return {
          material,
          offers,
          error: offers.length === 0
            ? "No listing came back for this material."
            : offers.length === 1
            ? "Only one store listing found for this material."
            : "",
        };
      });

      if (!rows.some((r) => r.offers.length)) {
        try {
          const runsRes = await fetchWithTimeout(
            "https://api.apify.com/v2/acts/wrenfield-data~google-shopping-price-comparison/runs?limit=1&desc=1",
            { headers: { Authorization: `Bearer ${apifyToken}` } },
            10_000,
          );
          const listed = await runsRes.json().catch(() => ({}));
          const runId = listed?.data?.items?.[0]?.id;
          if (runId) {
            const logRes = await fetchWithTimeout(
              `https://api.apify.com/v2/actor-runs/${encodeURIComponent(String(runId))}/log`,
              { headers: { Authorization: `Bearer ${apifyToken}` } },
              10_000,
            );
            const logText = await logRes.text();
            if (/FREE PLAN DAILY LIMIT/i.test(logText)) {
              const notice =
                "The free Apify plan allows 3 store searches a day. Today's searches are used, so this table is empty until tomorrow (UTC) or a paid Apify plan.";
              await setCache(serviceClient, "sup:daily_limit", "supplier_search", { notice }, LIMIT_COOLDOWN_MS);
              return jsonRes(req, {
                country: market.code,
                countryName: market.name,
                currency: market.currency,
                locale: market.locale,
                rate,
                rate_date: rateDate,
                rateReady: true,
                place,
                supplierError: notice,
                rows: [],
              });
            }
          }
        } catch {
          // non-fatal diagnostic check
        }
      }

      await setCache(serviceClient, cacheKey, "supplier_search", { rows, notice: supplierError });

      const projectId = isValidUuid(String(body.project_id || "")) ? String(body.project_id) : null;
      if (projectId) {
        try {
          await serviceClient.from("remodel_supplier_quotes").insert({
            project_id: projectId,
            user_id: userId,
            country_code: market.code,
            country_name: market.name,
            currency_code: market.currency,
            city_or_postal: place,
            fx_rate: rate,
            fx_rate_date: rateDate,
            provider_status: rows.some((r) => r.offers.length) ? "ready" : "partial",
            provider_error: supplierError,
            rows_json: rows,
          });
        } catch {
          // ignore if schema not installed yet
        }
      }

      return jsonRes(req, {
        country: market.code,
        countryName: market.name,
        currency: market.currency,
        locale: market.locale,
        rate,
        rate_date: rateDate,
        rateReady: true,
        place,
        supplierError,
        rows,
      });
    }

    // -----------------------------------------------------------------------
    // 8. Job Status & Cancellation
    // -----------------------------------------------------------------------
    if (action === "job-status") {
      const jobId = String(body.job_id || "");
      if (!isValidUuid(jobId)) return jsonRes(req, { error: "Invalid job_id." }, 400);

      await recoverStaleJobsBestEffort(serviceClient, userId, 180);

      const { data: job, error } = await serviceClient
        .from("remodel_jobs")
        .select("id, user_id, project_id, action, variation_index, status, provider_dispatched, failure_kind, provider, model_used, request_meta, result_meta, error_message, started_at, last_heartbeat_at, completed_at, cancelled_at, created_at, updated_at")
        .eq("id", jobId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) return jsonRes(req, { error: sanitizeErrorMsg(error.message) }, 500);
      if (!job) return jsonRes(req, { error: "Job not found." }, 404);

      let signedImages: string[] = [];
      const rawPaths = Array.isArray(job.result_meta?.storage_paths) ? job.result_meta.storage_paths : [];
      if (rawPaths.length) {
        signedImages = await Promise.all(
          rawPaths.map(async (p: string | null) => {
            if (!p || !isSafeStoragePath(p, userId, job.project_id || null)) return "";
            const { data } = await serviceClient.storage.from(REMODEL_BUCKET).createSignedUrl(p, SIGNED_URL_TTL);
            return data?.signedUrl || "";
          }),
        );
      }

      return jsonRes(req, { job, signed_images: signedImages });
    }

    if (action === "cancel-job") {
      const jobId = String(body.job_id || "");
      if (!isValidUuid(jobId)) return jsonRes(req, { error: "Invalid job_id." }, 400);
      const { data, error } = await serviceClient.rpc("remodel_cancel_job_atomic", {
        p_user_id: userId,
        p_job_id: jobId,
      });
      if (error) return jsonRes(req, { error: sanitizeErrorMsg(error.message) }, 400);
      return jsonRes(req, data || {});
    }

    // -----------------------------------------------------------------------
    // 9. Private Storage Signed Upload & Persistence Actions
    // -----------------------------------------------------------------------
    if (action === "upload-url") {
      const projectId = String(body.project_id || "");
      const filename = String(body.filename || "photo.jpg").trim();
      const contentType = String(body.content_type || "image/jpeg").toLowerCase();
      const byteSize = Number(body.byte_size || 0);
      const sortOrder = Math.max(0, Math.min(2, Number(body.sort_order ?? 0)));

      if (!isValidUuid(projectId)) return jsonRes(req, { error: "Valid project_id is required." }, 400);
      if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
        return jsonRes(req, { error: "Only JPG, PNG, and WebP images are permitted." }, 400);
      }
      if (!Number.isFinite(byteSize) || byteSize <= 0 || byteSize > MAX_UPLOAD_BYTES) {
        return jsonRes(req, { error: "Image must be between 1 byte and 10 MB." }, 400);
      }

      // Verify ownership of project
      const { data: proj } = await serviceClient
        .from("remodel_projects")
        .select("id")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();
      if (!proj) return jsonRes(req, { error: "Project not found." }, 404);

      const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
      const storagePath = `${userId}/${projectId}/source_${sortOrder}_${crypto.randomUUID().slice(0, 8)}.${ext}`;
      const { data: signed, error: signErr } = await serviceClient.storage
        .from(REMODEL_BUCKET)
        .createSignedUploadUrl(storagePath);

      if (signErr || !signed) {
        return jsonRes(req, { error: "Could not create signed upload URL." }, 500);
      }

      const { error: imgUpsertErr } = await serviceClient.from("remodel_project_images").upsert(
        {
          project_id: projectId,
          user_id: userId,
          sort_order: sortOrder,
          original_filename: filename.slice(0, 180),
          mime_type: contentType,
          byte_size: Math.round(byteSize),
          storage_bucket: REMODEL_BUCKET,
          storage_path: storagePath,
        },
        { onConflict: "project_id,sort_order" },
      );
      if (imgUpsertErr) {
        return jsonRes(req, { error: sanitizeErrorMsg(imgUpsertErr.message) }, 500);
      }

      const { data: readUrl } = await serviceClient.storage
        .from(REMODEL_BUCKET)
        .createSignedUrl(storagePath, SIGNED_URL_TTL);

      return jsonRes(req, {
        storage_path: storagePath,
        signed_upload_url: signed.signedUrl,
        token: signed.token,
        signed_read_url: readUrl?.signedUrl || null,
      });
    }

    if (action === "list-projects") {
      const { data, error } = await serviceClient
        .from("remodel_projects")
        .select("id, title, mode, status, room_category, room_type, country_code, city_or_postal, budget_label, dimensions, selected_variation_index, created_at, updated_at")
        .eq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(30);
      if (error) {
        if (error.code === "42P01" || error.message?.includes("does not exist")) {
          return jsonRes(req, { projects: [], schema_pending: true });
        }
        return jsonRes(req, { error: sanitizeErrorMsg(error.message) }, 500);
      }
      return jsonRes(req, { projects: data || [] });
    }

    if (action === "save-project") {
      const incomingId = body.project_id ? String(body.project_id) : "";
      if (incomingId && !isValidUuid(incomingId)) {
        return jsonRes(req, { error: "Invalid project_id." }, 400);
      }
      if (incomingId) {
        const { data: existingProj } = await serviceClient
          .from("remodel_projects")
          .select("user_id")
          .eq("id", incomingId)
          .maybeSingle();
        if (existingProj && existingProj.user_id !== userId) {
          return jsonRes(req, { error: "Forbidden: You do not own this project." }, 403);
        }
      }
      const mode = body.mode === "photo" ? "photo" : "custom";
      const record: Record<string, unknown> = {
        user_id: userId,
        mode,
        title: String(body.title || (mode === "photo" ? "Photo Remodel" : "Custom Room Design")).slice(0, 160),
        status: ["draft", "analyzing", "generating", "completed", "partially_completed", "failed", "cancelled"].includes(String(body.status))
          ? String(body.status)
          : "draft",
        room_category: body.room_category || null,
        room_type: body.room_type ? String(body.room_type).slice(0, 120) : null,
        country_code: String(body.country_code || "CA").slice(0, 4).toUpperCase(),
        city_or_postal: String(body.city_or_postal || "").slice(0, 80),
        budget_label: body.budget_label ? String(body.budget_label).slice(0, 80) : null,
        budget_usd: Number.isFinite(Number(body.budget_usd)) ? Number(body.budget_usd) : null,
        dimensions: body.dimensions && typeof body.dimensions === "object" ? body.dimensions : {},
        vision_json: body.vision_json ?? null,
        answers: body.answers && typeof body.answers === "object" ? body.answers : {},
        questions_json: Array.isArray(body.questions_json) ? body.questions_json : [],
        messages_json: Array.isArray(body.messages_json) ? body.messages_json : [],
        layout_svg_json: body.layout_svg_json ?? null,
        selected_variation_index: Math.max(0, Math.min(2, Number(body.selected_variation_index ?? 0))),
        metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
      };
      if (incomingId) record.id = incomingId;

      const { data: saved, error } = await serviceClient
        .from("remodel_projects")
        .upsert(record, { onConflict: "id" })
        .select("*")
        .single();
      if (error) return jsonRes(req, { error: sanitizeErrorMsg(error.message) }, 500);

      if (body.estimate && typeof body.estimate === "object" && saved?.id) {
        const est = body.estimate;
        const market = marketFor(String(record.country_code));
        // Always derive FX rate verification & currency server-side; never trust client claims
        let serverFxRate = 1;
        let serverFxDate: string | null = new Date().toISOString().slice(0, 10);
        let serverFxSource = "base_usd";
        let serverRateVerified = market.currency === "USD";
        if (market.currency !== "USD") {
          try {
            const fx = await getDatedUsdRate(serviceClient, market.currency);
            serverFxRate = fx.rate;
            serverFxDate = fx.rateDate;
            serverFxSource = fx.source;
            serverRateVerified = true;
          } catch {
            serverFxRate = 1;
            serverFxDate = null;
            serverFxSource = "unavailable";
            serverRateVerified = false;
          }
        }
        const { error: estErr } = await serviceClient.from("remodel_estimates").upsert(
          {
            project_id: saved.id,
            user_id: userId,
            room_type: String(est.room || record.room_type || "bathroom"),
            measurement_system: market.code === "US" ? "US customary" : "Metric (SI)",
            currency_code: serverRateVerified ? market.currency : "USD",
            fx_rate: serverFxRate,
            fx_rate_date: serverFxDate,
            fx_source: serverFxSource,
            is_rate_verified: serverRateVerified,
            length_ft: Math.max(1, Number(est.length || 8)),
            width_ft: Math.max(1, Number(est.width || 6)),
            height_ft: Math.max(1, Number(est.height || 8)),
            sqft: Math.max(1, Number(est.sqft || 48)),
            budget_usd: Math.max(0, Number(est.budget || 0)),
            material_low_usd: Math.max(0, Number(est.materialLow || 0)),
            material_high_usd: Math.max(0, Number(est.materialHigh || 0)),
            labor_low_usd: Math.max(0, Number(est.laborLow || 0)),
            labor_high_usd: Math.max(0, Number(est.laborHigh || 0)),
            total_low_usd: Math.max(0, Number(est.totalLow || 0)),
            total_high_usd: Math.max(0, Number(est.totalHigh || 0)),
            items_json: Array.isArray(est.items) ? est.items : [],
            notes_json: Array.isArray(est.notes) ? est.notes : [],
            benchmark_meta: est.benchmark_meta || {},
            budget_note: String(est.budgetNote || ""),
            disclaimer: String(est.disclaimer || ""),
          },
          { onConflict: "project_id" },
        );
        if (estErr) return jsonRes(req, { error: sanitizeErrorMsg(estErr.message) }, 500);
      }

      return jsonRes(req, { project: saved });
    }

    if (action === "get-project") {
      const projectId = String(body.project_id || "");
      if (!isValidUuid(projectId)) return jsonRes(req, { error: "Invalid project_id." }, 400);

      const { data: project, error } = await serviceClient
        .from("remodel_projects")
        .select("*")
        .eq("id", projectId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error || !project) return jsonRes(req, { error: "Project not found." }, 404);

      const [{ data: photos }, { data: designs }, { data: estimate }, { data: quotes }] = await Promise.all([
        serviceClient.from("remodel_project_images").select("*").eq("project_id", projectId).eq("user_id", userId).order("sort_order"),
        serviceClient.from("remodel_designs").select("*").eq("project_id", projectId).eq("user_id", userId).order("created_at", { ascending: true }),
        serviceClient.from("remodel_estimates").select("*").eq("project_id", projectId).eq("user_id", userId).maybeSingle(),
        serviceClient.from("remodel_supplier_quotes").select("*").eq("project_id", projectId).eq("user_id", userId).order("fetched_at", { ascending: false }).limit(1),
      ]);

      // Sign private bucket URLs dynamically after verifying bucket, owner, and project path
      const sign = async (path: string | null, bucket?: string | null) => {
        if (bucket && bucket !== REMODEL_BUCKET) return null;
        if (!path || !isSafeStoragePath(path, userId, projectId)) return null;
        const { data } = await serviceClient.storage.from(REMODEL_BUCKET).createSignedUrl(path, SIGNED_URL_TTL);
        return data?.signedUrl || null;
      };

      const signedPhotos = await Promise.all((photos || []).map(async (p: any) => ({ ...p, signed_url: await sign(p.storage_path, p.storage_bucket) })));
      const signedDesigns = await Promise.all((designs || []).map(async (d: any) => ({ ...d, signed_url: await sign(d.storage_path, d.storage_bucket) })));

      return jsonRes(req, {
        project,
        photos: signedPhotos,
        designs: signedDesigns,
        estimate: estimate || null,
        latest_quote: quotes?.[0] || null,
      });
    }

    if (action === "delete-project") {
      const projectId = String(body.project_id || "");
      if (!isValidUuid(projectId)) return jsonRes(req, { error: "Invalid project_id." }, 400);

      const [{ data: imgs }, { data: ds }] = await Promise.all([
        serviceClient.from("remodel_project_images").select("storage_path, storage_bucket").eq("project_id", projectId).eq("user_id", userId),
        serviceClient.from("remodel_designs").select("storage_path, storage_bucket").eq("project_id", projectId).eq("user_id", userId),
      ]);
      const paths = [...(imgs || []), ...(ds || [])]
        .filter((r: any) => (!r.storage_bucket || r.storage_bucket === REMODEL_BUCKET) && isSafeStoragePath(r.storage_path, userId, projectId))
        .map((r: any) => r.storage_path);
      if (paths.length) {
        await serviceClient.storage.from(REMODEL_BUCKET).remove(paths);
      }

      const { error } = await serviceClient
        .from("remodel_projects")
        .delete()
        .eq("id", projectId)
        .eq("user_id", userId);
      if (error) return jsonRes(req, { error: sanitizeErrorMsg(error.message) }, 500);
      return jsonRes(req, { deleted: true, project_id: projectId });
    }

    return jsonRes(req, { error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    return jsonRes(req, { error: sanitizeErrorMsg(err instanceof Error ? err.message : err) }, 500);
  }
});
