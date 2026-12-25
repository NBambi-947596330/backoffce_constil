import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import Stripe from "https://esm.sh/stripe@18.5.0";
import {
  buildSignedReplyToAddress,
  buildStableOperationKey,
  classifyProviderOutcome,
  computeInvoiceReminderScheduledAt,
  computeNextActionAt,
  DEFAULT_FOLLOWUP_STEPS,
  generateReplyTokenHex,
  isTerminalEstimateStatus,
  isTerminalInvoiceStatus,
  resolveEstimateReplyToAddress,
  stripDangerousHtml,
} from "./emailAutomationCore.ts";
import {
  buildCustomerEstimateEmailHtml,
  prepareVerifiedSigningSend,
  resolveAppOrigin,
  SigningSendValidationError,
} from "./estimateSigningCore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, idempotency-key, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

// === SECURITY HELPERS ===

function sanitize(input: unknown, maxLength = 500): string {
  if (!input || typeof input !== "string") return "";
  return input.replace(/<[^>]*>/g, "").replace(/[<>'"]/g, "").trim().substring(0, maxLength);
}

function isValidUUID(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || "");
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || "") && email.length <= 255;
}

function safeError(message: string, status = 500) {
  // Never expose internal details
  const safeMessages: Record<number, string> = {
    400: "Invalid request",
    401: "Unauthorized",
    402: "Payment required",
    403: "Forbidden",
    404: "Not found",
    429: "Too many requests. Please try again later.",
    500: "Something went wrong",
  };
  return json({ error: safeMessages[status] || message }, status);
}

async function checkRateLimit(
  serviceClient: any,
  identifier: string,
  endpoint: string,
  maxRequests = 60,
  windowSeconds = 60
): Promise<boolean> {
  const windowStart = new Date(Date.now() - windowSeconds * 1000).toISOString();

  const { data } = await serviceClient
    .from("rate_limits")
    .select("request_count")
    .eq("identifier", identifier)
    .eq("endpoint", endpoint)
    .gte("window_start", windowStart)
    .single();

  if (data && data.request_count >= maxRequests) {
    return false; // Rate limited
  }

  if (data) {
    await serviceClient
      .from("rate_limits")
      .update({ request_count: data.request_count + 1 })
      .eq("identifier", identifier)
      .eq("endpoint", endpoint)
      .gte("window_start", windowStart);
  } else {
    await serviceClient.from("rate_limits").insert({
      identifier,
      endpoint,
      request_count: 1,
      window_start: new Date().toISOString(),
    });
  }

  return true;
}

// Clean up old rate limit entries periodically
async function cleanupRateLimits(serviceClient: any) {
  const cutoff = new Date(Date.now() - 300_000).toISOString(); // 5 min ago
  await serviceClient.from("rate_limits").delete().lt("window_start", cutoff);
}

function getStripe() {
  return new Stripe(Deno.env.get("STRIPE_SECRET_KEY") || "", {
    apiVersion: "2024-11-20.acacia",
  });
}

async function resolveDiscount(serviceClient: any, userId: string, couponCode?: string) {
  let discountPercent = 0;
  let couponId: string | null = null;
  let couponCodeResolved: string | null = null;
  let influencerId: string | null = null;
  let managerId: string | null = null;

  if (couponCode) {
    const sanitizedCode = sanitize(couponCode, 50).toUpperCase();
    if (!sanitizedCode) return { discountPercent, couponId, couponCodeResolved, influencerId, managerId };

    const { data: coupon } = await serviceClient
      .from("coupons")
      .select("*, profiles!coupons_influencer_id_fkey(user_id, full_name)")
      .eq("code", sanitizedCode)
      .eq("is_active", true)
      .single();

    if (coupon) {
      const withinLimit = !coupon.usage_limit || coupon.usage_count < coupon.usage_limit;
      const notExpired = !coupon.expiry_date || new Date(coupon.expiry_date) > new Date();
      if (withinLimit && notExpired) {
        discountPercent = Number(coupon.discount_percent);
        couponId = coupon.id;
        couponCodeResolved = coupon.code;
        influencerId = coupon.influencer_id;
        if (coupon.influencer_id) {
          const { data: link } = await serviceClient
            .from("manager_influencers")
            .select("manager_id")
            .eq("influencer_id", coupon.influencer_id)
            .single();
          managerId = link?.manager_id ?? null;
        }
      }
    }
  }

  return { discountPercent, couponId, couponCodeResolved, influencerId, managerId };
}

function calculatePricing(price: number, discountPercent: number) {
  const originalPrice = Number(price);
  const discountAmount = Math.round((originalPrice * discountPercent) / 100 * 100) / 100;
  const finalPrice = Math.max(0, Math.round((originalPrice - discountAmount) * 100) / 100);
  return { originalPrice, discountAmount, finalPrice };
}

async function processSuccessfulPayment(serviceClient: any, txn: any) {
  const txnUserId = txn.user_id;

  const { data: pkg } = await serviceClient
    .from("credit_packages")
    .select("*")
    .eq("id", txn.package_id)
    .single();
  if (!pkg) throw new Error("Package not found");

  if (txn.coupon_id) {
    const { data: coupon } = await serviceClient
      .from("coupons")
      .select("usage_count")
      .eq("id", txn.coupon_id)
      .single();
    if (coupon) {
      await serviceClient
        .from("coupons")
        .update({ usage_count: coupon.usage_count + 1 })
        .eq("id", txn.coupon_id);
    }
  }

  if (txn.influencer_id) {
    const { data: existingAttr } = await serviceClient
      .from("user_attributions")
      .select("id")
      .eq("user_id", txnUserId)
      .single();
    if (!existingAttr) {
      await serviceClient.from("user_attributions").insert({
        user_id: txnUserId,
        influencer_id: txn.influencer_id,
        coupon_id: txn.coupon_id,
      });
    }
  }

  if (pkg.billing_type === "subscription") {
    const interval = txn.billing_type === "yearly" ? 365 : 30;
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + interval);

    const { data: existingSub } = await serviceClient
      .from("subscriptions")
      .select("*")
      .eq("user_id", txnUserId)
      .eq("is_active", true)
      .single();

    if (existingSub) {
      const currentExpiry = new Date(existingSub.expiry_date);
      const newExpiry = currentExpiry > new Date()
        ? new Date(currentExpiry.getTime() + interval * 86400000)
        : expiryDate;
      await serviceClient
        .from("subscriptions")
        .update({
          package_id: pkg.id,
          billing_type: txn.billing_type,
          expiry_date: newExpiry.toISOString(),
          template_tier: pkg.template_tier,
        })
        .eq("id", existingSub.id);
    } else {
      await serviceClient.from("subscriptions").insert({
        user_id: txnUserId,
        package_id: pkg.id,
        billing_type: txn.billing_type,
        expiry_date: expiryDate.toISOString(),
        template_tier: pkg.template_tier,
      });
    }
  }

  const { data: wallet } = await serviceClient
    .from("user_credit_wallets")
    .select("*")
    .eq("user_id", txnUserId)
    .single();

  if (wallet) {
    await serviceClient
      .from("user_credit_wallets")
      .update({
        invoice_remaining: wallet.invoice_remaining + (pkg.invoice_credits || 0),
        estimate_remaining: wallet.estimate_remaining + (pkg.estimate_credits || 0),
        ai_estimate_remaining: wallet.ai_estimate_remaining + (pkg.ai_estimate_credits || 0),
        invoice_unlimited: pkg.invoice_unlimited || wallet.invoice_unlimited,
        estimate_unlimited: pkg.estimate_unlimited || wallet.estimate_unlimited,
        ai_estimate_unlimited: pkg.ai_estimate_unlimited || wallet.ai_estimate_unlimited,
      })
      .eq("user_id", txnUserId);
  } else {
    await serviceClient.from("user_credit_wallets").insert({
      user_id: txnUserId,
      invoice_remaining: pkg.invoice_credits || 0,
      estimate_remaining: pkg.estimate_credits || 0,
      ai_estimate_remaining: pkg.ai_estimate_credits || 0,
      invoice_unlimited: pkg.invoice_unlimited || false,
      estimate_unlimited: pkg.estimate_unlimited || false,
      ai_estimate_unlimited: pkg.ai_estimate_unlimited || false,
    });
  }

  const totalCredits = (pkg.invoice_credits || 0) + (pkg.estimate_credits || 0) + (pkg.ai_estimate_credits || 0) + (pkg.credit_amount || 0);
  const { data: currentCredits } = await serviceClient
    .from("user_credits")
    .select("balance")
    .eq("user_id", txnUserId)
    .single();
  await serviceClient
    .from("user_credits")
    .update({ balance: (currentCredits?.balance ?? 0) + totalCredits })
    .eq("user_id", txnUserId);

  const { data: sale } = await serviceClient.from("sales").insert({
    total_amount: txn.original_price || pkg.price,
    discount_amount: txn.discount_amount || 0,
    final_amount: txn.amount,
    coupon_id: txn.coupon_id || null,
    customer_user_id: txnUserId,
  }).select().single();

  await serviceClient.from("credit_transactions").insert({
    user_id: txnUserId,
    package_id: pkg.id,
    transaction_type: "purchase",
    credits_change: totalCredits,
    amount_paid: txn.amount,
    discount_applied: txn.discount_amount || 0,
    coupon_id: txn.coupon_id || null,
  });

  if (sale && txn.influencer_id) {
    const { data: settings } = await serviceClient
      .from("global_settings")
      .select("*")
      .single();

    if (settings) {
      const { data: existingCommission } = await serviceClient
        .from("commissions")
        .select("id")
        .eq("sale_id", sale.id)
        .single();

      if (!existingCommission) {
        const finalPaid = Number(txn.amount);
        const inflPercent = Number(settings.influencer_commission_percent);
        const mgrPercent = Number(settings.manager_commission_percent);
        const influencerAmount = Math.round((finalPaid * inflPercent) / 100 * 100) / 100;
        const managerAmount = txn.manager_id
          ? Math.round((finalPaid * mgrPercent) / 100 * 100) / 100
          : 0;
        const unlockDate = new Date();
        unlockDate.setDate(unlockDate.getDate() + settings.lock_period_days);

        await serviceClient.from("commissions").insert({
          sale_id: sale.id,
          influencer_id: txn.influencer_id,
          manager_id: txn.manager_id || null,
          influencer_amount: influencerAmount,
          manager_amount: managerAmount,
          status: "locked",
          unlock_date: unlockDate.toISOString(),
        });
      }
    }
  }

  return { totalCredits, packageName: pkg.name };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const url = new URL(req.url);
  const rawPath = url.pathname.replace(/^\/user-api\/?/, "");
  const path = rawPath.replace(/^auth\//, "");

  const serviceClient = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    // Periodic cleanup (non-blocking)
    cleanupRateLimits(serviceClient).catch(() => { });

    // === PUBLIC: GET /packages ===
    if (req.method === "GET" && path === "packages") {
      const { data, error } = await serviceClient
        .from("credit_packages")
        .select("id, name, credit_amount, price, billing_type, billing_interval, template_tier, invoice_credits, estimate_credits, ai_estimate_credits, invoice_unlimited, estimate_unlimited, ai_estimate_unlimited, is_active, trial_enabled, trial_days, created_at")
        .eq("is_active", true)
        .order("price", { ascending: true });
      if (error) return safeError("Failed to fetch packages", 500);
      return json({ packages: data });
    }

    // === PUBLIC: POST /register ===
    if (req.method === "POST" && path === "register") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      const password = body.password;
      const full_name = sanitize(body.full_name, 100);
      const first_name = sanitize(body.first_name, 50);
      const last_name = sanitize(body.last_name, 50);
      const company_name = sanitize(body.company_name, 100);
      const coupon_code = sanitize(body.coupon_code, 50);
      const phone = sanitize(body.phone, 20);
      const address = sanitize(body.address, 500);
      const zip_code = sanitize(body.zip_code, 20);
      const city = sanitize(body.city, 100);
      const state = sanitize(body.state, 100);
      const country = sanitize(body.country, 100);

      if (!email || !password || !full_name) return json({ error: "Missing required fields" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);
      if (typeof password !== "string" || password.length < 8 || password.length > 128) {
        return json({ error: "Password must be 8-128 characters" }, 400);
      }

      // Rate limit registration
      const clientIP = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const allowed = await checkRateLimit(serviceClient, clientIP, "register", 5, 300);
      if (!allowed) return safeError("Too many requests", 429);

      const { data: newUser, error: createErr } = await serviceClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name, first_name, last_name, company_name },
      });
      if (createErr) return json({ error: "Registration failed" }, 400);

      const userId = newUser.user.id;

      // Update profile with ALL fields
      const profileUpdate: any = {
        user_id: userId,
        email: email,
        full_name: full_name,
        phone: phone || null,
        address: address || null,
        zip_code: zip_code || null,
        city: city || null,
        state: state || null,
        country: country || null,
        company_name: company_name || null,
        first_name: first_name || full_name.split(" ")[0],
        last_name: last_name || full_name.split(" ").slice(1).join(" "),
      };
      
      await serviceClient.from("profiles").update(profileUpdate).eq("user_id", userId);

      if (coupon_code) {
        const upperCode = coupon_code.toUpperCase();
        const { data: coupon } = await serviceClient
          .from("coupons")
          .select("*")
          .eq("code", upperCode)
          .eq("is_active", true)
          .single();

        if (coupon) {
          const withinLimit = !coupon.usage_limit || coupon.usage_count < coupon.usage_limit;
          const notExpired = !coupon.expiry_date || new Date(coupon.expiry_date) > new Date();

          if (withinLimit && notExpired) {
            await serviceClient.from("user_attributions").insert({
              user_id: userId,
              influencer_id: coupon.influencer_id,
              coupon_id: coupon.id,
            });
            await serviceClient
              .from("coupons")
              .update({ usage_count: coupon.usage_count + 1 })
              .eq("id", coupon.id);
          }
        }
      }

      return json({
        success: true,
        user: { id: userId, email },
        message: "Account created successfully",
      });
    }

    // === PUBLIC: POST /login ===
    if (req.method === "POST" && path === "login") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      const password = body.password;

      if (!email || !password) return json({ error: "Missing credentials" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

      // Rate limit login attempts
      const clientIP = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const allowed = await checkRateLimit(serviceClient, `${clientIP}:${email}`, "login", 10, 300);
      if (!allowed) return safeError("Too many login attempts. Please try again later.", 429);

      const { data, error } = await serviceClient.auth.signInWithPassword({ email, password });
      if (error) return json({ error: "Invalid credentials" }, 401);

      // Create session record
      await serviceClient.from("sessions").insert({
        user_id: data.user.id,
        is_active: true,
        ip_address: clientIP.substring(0, 45),
        user_agent: (req.headers.get("user-agent") || "").substring(0, 255),
      });

      return json({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        user: { id: data.user.id, email: data.user.email },
      });
    }

    // === PUBLIC: POST /send-signup-otp ===
    if (req.method === "POST" && path === "send-signup-otp") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      if (!email) return json({ error: "Email is required" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

      // ✅ Check if email already exists
      const { data: existingProfile } = await serviceClient
        .from("profiles")
        .select("id")
        .eq("email", email)
        .single();

      if (existingProfile) {
        return json({ error: "This email is already registered. Please login instead." }, 400);
      }

      const clientIP = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const rateLimited = await checkRateLimit(serviceClient, `${clientIP}:${email}`, "send-signup-otp", 3, 300);
      if (!rateLimited) return safeError("Too many requests", 429);

      try {
        // Generate 6-digit OTP
        const otp = String(Math.floor(100000 + Math.random() * 900000));
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

        // Invalidate previous OTPs for this email
        await serviceClient
          .from("password_reset_otps")
          .update({ used: true })
          .eq("email", email)
          .eq("used", false);

        // Store new OTP
        await serviceClient.from("password_reset_otps").insert({
          email,
          otp_code: otp,
          expires_at: expiresAt.toISOString(),
        });

        // Send OTP via SendGrid
        const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || Deno.env.get("SENDGRID_API_KEY") || "";
        const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || SENDGRID_API_KEY;
        if (sendgridKey) {
          await fetch("https://api.sendgrid.com/v3/mail/send", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${sendgridKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              personalizations: [{ to: [{ email }] }],
              from: { email: "support@constil.com", name: "Constil" },
              subject: "Your Constil Verification Code",
              content: [
                {
                  type: "text/html",
                  value: `
                    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
                      <h2 style="color: #1a1a1a; margin-bottom: 16px;">Verify Your Email</h2>
                      <p style="color: #555; font-size: 14px; margin-bottom: 24px;">
                        Use the code below to verify your email address and complete your signup. This code expires in 10 minutes.
                      </p>
                      <div style="background: #f4f4f5; border-radius: 8px; padding: 24px; text-align: center; margin-bottom: 24px;">
                        <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #1a1a1a;">${otp}</span>
                      </div>
                      <p style="color: #999; font-size: 12px;">If you didn't request this, please ignore this email.</p>
                    </div>
                  `,
                },
              ],
            }),
          });
        }
      } catch {
        // Silent
      }

      return json({ success: true, message: "If the email is valid, a verification code has been sent." });
    }

    // === PUBLIC: POST /forgot-password ===
    if (req.method === "POST" && path === "forgot-password") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      if (!email) return json({ error: "Email is required" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

      // Rate limit password reset requests
      const clientIP = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const rateLimited = await checkRateLimit(serviceClient, `${clientIP}:${email}`, "forgot-password", 3, 300);
      if (!rateLimited) return safeError("Too many requests", 429);

      // Always return success to prevent email enumeration
      try {
        // Check if user exists
        const { data: users } = await serviceClient.auth.admin.listUsers();
        const userExists = users?.users?.some((u: any) => u.email?.toLowerCase() === email);

        if (userExists) {
          // Generate 6-digit OTP
          const otp = String(Math.floor(100000 + Math.random() * 900000));
          const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

          // Invalidate previous OTPs for this email
          await serviceClient
            .from("password_reset_otps")
            .update({ used: true })
            .eq("email", email)
            .eq("used", false);

          // Store new OTP
          await serviceClient.from("password_reset_otps").insert({
            email,
            otp_code: otp,
            expires_at: expiresAt.toISOString(),
          });

          // Send OTP via SendGrid
          const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || Deno.env.get("SENDGRID_API_KEY") || "";
          const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || SENDGRID_API_KEY;
          if (sendgridKey) {
            await fetch("https://api.sendgrid.com/v3/mail/send", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${sendgridKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                personalizations: [{ to: [{ email }] }],
                from: { email: "support@constil.com", name: "Constil" },
                subject: "Your Constil Verification Code",
                content: [
                  {
                    type: "text/html",
                    value: `
                      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px;">
                        <h2 style="color: #1a1a1a; margin-bottom: 16px;">Your Verification Code</h2>
                        <p style="color: #555; font-size: 14px; margin-bottom: 24px;">
                          Here is your Constil verification code. This code expires in 10 minutes.
                        </p>
                        <div style="background: #f4f4f5; border-radius: 8px; padding: 24px; text-align: center; margin-bottom: 24px;">
                          <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #1a1a1a;">${otp}</span>
                        </div>
                        <p style="color: #999; font-size: 12px;">If you didn't request this, please ignore this email.</p>
                      </div>
                    `,
                  },
                ],
              }),
            });
          }
        }
      } catch {
        // Silent - don't reveal if email exists
      }

      return json({ success: true, message: "If an account exists with that email, a reset code has been sent." });
    }

    // === PUBLIC: POST /verify-otp ===
    if (req.method === "POST" && path === "verify-otp") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      const otpCode = sanitize(body.otp, 10);

      if (!email || !otpCode) return json({ error: "Email and OTP are required" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);

      const { data: otpRecord } = await serviceClient
        .from("password_reset_otps")
        .select("*")
        .eq("email", email)
        .eq("otp_code", otpCode)
        .eq("used", false)
        .gte("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false })
        .limit(1)
        .single();

      if (!otpRecord) return json({ error: "Invalid or expired code" }, 400);

      return json({ success: true, message: "OTP verified" });
    }

    // === PUBLIC: POST /reset-password ===
    if (req.method === "POST" && path === "reset-password") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const email = sanitize(body.email, 255).toLowerCase();
      const otpCode = sanitize(body.otp, 10);
      const password = body.password;

      if (!email || !otpCode || !password) return json({ error: "Email, OTP and password are required" }, 400);
      if (!isValidEmail(email)) return json({ error: "Invalid email format" }, 400);
      if (typeof password !== "string" || password.length < 8 || password.length > 128) {
        return json({ error: "Password must be 8-128 characters" }, 400);
      }

      // Verify OTP
      const { data: otpRecord } = await serviceClient
        .from("password_reset_otps")
        .select("*")
        .eq("email", email)
        .eq("otp_code", otpCode)
        .eq("used", false)
        .gte("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false })
        .limit(1)
        .single();

      if (!otpRecord) return json({ error: "Invalid or expired code" }, 400);

      // Mark OTP as used
      await serviceClient
        .from("password_reset_otps")
        .update({ used: true })
        .eq("id", otpRecord.id);

      // Find the user and update password
      const { data: users } = await serviceClient.auth.admin.listUsers();
      const targetUser = users?.users?.find((u: any) => u.email?.toLowerCase() === email);
      if (!targetUser) return json({ error: "User not found" }, 404);

      const { error } = await serviceClient.auth.admin.updateUserById(targetUser.id, { password });
      if (error) return json({ error: "Failed to update password" }, 400);

      return json({ success: true, message: "Password updated successfully" });
    }

    // === PUBLIC: POST /google ===
    if (req.method === "POST" && (path === "google" || path === "auth/google")) {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const idToken = body.id_token;

      if (!idToken) {
        return json({ error: "Google id_token is required" }, 400);
      }

      // Rate limit Google auth
      const clientIP = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const googleRateOk = await checkRateLimit(serviceClient, clientIP, "auth/google", 10, 300);
      if (!googleRateOk) return safeError("Too many requests", 429);

      const { data, error } = await serviceClient.auth.signInWithIdToken({
        provider: "google",
        token: idToken,
      });

      if (error) {
        console.error("Google signInWithIdToken error:", error.message);
        return json({ error: "Google sign-in failed", detail: error.message }, 401);
      }

      const userId = data.user.id;
      const isNewUser = data.user.created_at === data.user.updated_at;

      // Update profile with optional fields if provided
      const phone = sanitize(body.phone, 20);
      const address = sanitize(body.address, 500);
      const zip_code = sanitize(body.zip_code, 20);
      const full_name = sanitize(body.full_name, 100);
      const coupon_code = sanitize(body.coupon_code, 50);

      const profileUpdate: Record<string, string> = {};
      if (phone) profileUpdate.phone = phone;
      if (address) profileUpdate.address = address;
      if (zip_code) profileUpdate.zip_code = zip_code;
      if (full_name) profileUpdate.full_name = full_name;

      if (Object.keys(profileUpdate).length > 0) {
        await serviceClient.from("profiles").update(profileUpdate).eq("user_id", userId);
      }

      // Handle coupon attribution for new users
      if (coupon_code && isNewUser) {
        const upperCode = coupon_code.toUpperCase();
        const { data: coupon } = await serviceClient
          .from("coupons")
          .select("*")
          .eq("code", upperCode)
          .eq("is_active", true)
          .single();

        if (coupon) {
          const withinLimit = !coupon.usage_limit || coupon.usage_count < coupon.usage_limit;
          const notExpired = !coupon.expiry_date || new Date(coupon.expiry_date) > new Date();

          if (withinLimit && notExpired) {
            const { data: existingAttr } = await serviceClient
              .from("user_attributions")
              .select("id")
              .eq("user_id", userId)
              .single();

            if (!existingAttr) {
              await serviceClient.from("user_attributions").insert({
                user_id: userId,
                influencer_id: coupon.influencer_id,
                coupon_id: coupon.id,
              });
              await serviceClient
                .from("coupons")
                .update({ usage_count: coupon.usage_count + 1 })
                .eq("id", coupon.id);
            }
          }
        }
      }

      // Create session record
      await serviceClient.from("sessions").insert({
        user_id: userId,
        is_active: true,
        ip_address: clientIP.substring(0, 45),
        user_agent: (req.headers.get("user-agent") || "").substring(0, 255),
      });

      return json({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        user: { id: userId, email: data.user.email },
        is_new_user: isNewUser,
      });
    }

    // ===== AUTHENTICATED ENDPOINTS =====
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return safeError("Unauthorized", 401);
    }

    const anonClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: claimsData, error: claimsErr } = await anonClient.auth.getClaims(token);
    if (claimsErr || !claimsData?.claims) return safeError("Unauthorized", 401);

    const userId = claimsData.claims.sub as string;

    // Rate limit authenticated endpoints
    const allowed = await checkRateLimit(serviceClient, userId, path, 120, 60);
    if (!allowed) return safeError("Too many requests", 429);

    // Get user email for Stripe
    const { data: userProfile } = await serviceClient
      .from("profiles")
      .select("email")
      .eq("user_id", userId)
      .single();
    const userEmail = userProfile?.email;

    // === GET /template/send-estimate/capabilities (Pre-dispatch e-signing contract probe) ===
    if (req.method === "GET" && path === "template/send-estimate/capabilities") {
      const sendgridConfigured = Boolean(Deno.env.get("SENDGRID_API_KEY"));
      try {
        const appOrigin = resolveAppOrigin(
          url.searchParams.get("app_origin") || undefined,
          req,
          Deno.env.get("APP_BASE_URL") || undefined,
          Deno.env.get("ALLOWED_APP_ORIGINS") || undefined,
        );
        return json(
          {
            ok: sendgridConfigured,
            contract: "link_only_signing_v1",
            signing_link_supported: true,
            pdf_attachment_disabled_for_signing: true,
            sendgrid_configured: sendgridConfigured,
            app_origin: appOrigin,
            ...(sendgridConfigured ? {} : { error: "SENDGRID_API_KEY is not configured on server." }),
          },
          sendgridConfigured ? 200 : 503,
        );
      } catch (capErr) {
        const status = capErr instanceof SigningSendValidationError ? capErr.statusCode : 500;
        return json(
          {
            ok: false,
            contract: "link_only_signing_v1",
            signing_link_supported: false,
            sendgrid_configured: sendgridConfigured,
            error: (capErr as Error).message || "E-signing origin configuration invalid.",
          },
          status,
        );
      }
    }

    // === GET /credits ===
    if (req.method === "GET" && path === "credits") {
      const { data, error } = await serviceClient
        .from("user_credits")
        .select("balance")
        .eq("user_id", userId)
        .single();
      if (error) return safeError("Failed to fetch credits", 500);
      return json({ credits: data?.balance ?? 0 });
    }

    // === GET /get_profile (Django-style wrapper) ===
    if (req.method === "GET" && path === "get_profile") {
      const { data, error } = await serviceClient
        .from("profiles")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) {
        return json({ status: false, message: "Failed to fetch profile", data: null }, 500);
      }
      if (!data) {
        return json({ status: false, message: "Profile not found", data: null }, 404);
      }
      return json({ status: true, message: "Success", data });
    }

    // === GET /list_invoices (Django-style wrapper) ===
    if (req.method === "GET" && path === "list_invoices") {
      const { data, error } = await serviceClient
        .from("invoices")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false });
      if (error) {
        return json({ status: false, message: "Failed to fetch invoices", data: [] }, 500);
      }
      return json({ status: true, message: "Success", data: data ?? [] });
    }

    // === POST /create-checkout ===
    if (req.method === "POST" && path === "create-checkout") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const { package_id, billing_type = "one_time", coupon_code, success_url, cancel_url } = body;
      if (!package_id || !isValidUUID(package_id)) return json({ error: "Invalid package_id" }, 400);

      const { data: pkg } = await serviceClient
        .from("credit_packages")
        .select("*")
        .eq("id", package_id)
        .eq("is_active", true)
        .single();
      if (!pkg) return json({ error: "Invalid or inactive package" }, 400);

      const sanitizedCoupon = coupon_code ? sanitize(coupon_code, 50) : undefined;
      const { discountPercent, couponId, couponCodeResolved, influencerId, managerId } =
        await resolveDiscount(serviceClient, userId, sanitizedCoupon);

      const { originalPrice, discountAmount, finalPrice } = calculatePricing(pkg.price, discountPercent);

      const stripe = getStripe();

      let customerId: string | undefined;
      if (userEmail) {
        const customers = await stripe.customers.list({ email: userEmail, limit: 1 });
        if (customers.data.length > 0) customerId = customers.data[0].id;
      }

      const metadata = {
        user_id: userId,
        package_id: pkg.id,
        package_name: pkg.name,
        coupon_id: couponId || "",
        coupon_code: couponCodeResolved || "",
        influencer_id: influencerId || "",
        manager_id: managerId || "",
        original_price: String(originalPrice),
        discount_percent: String(discountPercent),
        discount_amount: String(discountAmount),
        final_price: String(finalPrice),
        billing_type,
      };

      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        customer_email: customerId ? undefined : userEmail,
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: pkg.name,
                description: discountPercent > 0
                  ? `Original: $${originalPrice.toFixed(2)} | Discount: ${discountPercent}% (-$${discountAmount.toFixed(2)})`
                  : undefined,
              },
              unit_amount: Math.round(finalPrice * 100),
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        success_url: success_url || `${req.headers.get("origin") || ""}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: cancel_url || `${req.headers.get("origin") || ""}/checkout?package_id=${pkg.id}`,
        metadata,
      });

      await serviceClient.from("payment_transactions").insert({
        user_id: userId,
        package_id: pkg.id,
        amount: finalPrice,
        original_price: originalPrice,
        discount_amount: discountAmount,
        coupon_code: couponCodeResolved,
        coupon_id: couponId,
        influencer_id: influencerId,
        manager_id: managerId,
        currency: "usd",
        billing_type,
        stripe_payment_intent_id: session.id,
        status: "pending",
        payment_mode: "stripe",
        metadata,
      });

      return json({
        checkout_url: session.url,
        session_id: session.id,
        original_price: originalPrice,
        discount_percent: discountPercent,
        discount_amount: discountAmount,
        final_price: finalPrice,
      });
    }

    // === POST /verify-payment ===
    if (req.method === "POST" && path === "verify-payment") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const { session_id } = body;
      if (!session_id || typeof session_id !== "string") return json({ error: "Missing session_id" }, 400);

      const stripe = getStripe();
      const session = await stripe.checkout.sessions.retrieve(session_id);

      if (session.payment_status !== "paid") {
        return json({ status: "unpaid", message: "Payment not completed" });
      }

      const { data: txn } = await serviceClient
        .from("payment_transactions")
        .select("*")
        .eq("stripe_payment_intent_id", session_id)
        .single();

      if (!txn) return json({ error: "Transaction not found" }, 404);

      // Verify the transaction belongs to the authenticated user
      if (txn.user_id !== userId) return safeError("Unauthorized", 403);

      if (txn.status === "succeeded") {
        return json({ status: "already_processed", message: "Payment already processed" });
      }

      await serviceClient
        .from("payment_transactions")
        .update({ status: "succeeded" })
        .eq("id", txn.id);

      const result = await processSuccessfulPayment(serviceClient, txn);

      return json({
        status: "succeeded",
        credits_added: result.totalCredits,
        package_name: result.packageName,
        final_price: txn.amount,
        original_price: txn.original_price,
        discount_amount: txn.discount_amount,
      });
    }

    // === POST /validate-coupon ===
    if (req.method === "POST" && path === "validate-coupon") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const coupon_code = sanitize(body.coupon_code, 50);
      const package_id = body.package_id;
      if (!coupon_code) return json({ error: "Missing coupon_code" }, 400);
      if (package_id && !isValidUUID(package_id)) return json({ error: "Invalid package_id" }, 400);

      const { data: coupon } = await serviceClient
        .from("coupons")
        .select("*, profiles!coupons_influencer_id_fkey(full_name)")
        .eq("code", coupon_code.toUpperCase())
        .eq("is_active", true)
        .single();

      if (!coupon) return json({ valid: false, error: "Invalid coupon code" });
      if (coupon.usage_limit && coupon.usage_count >= coupon.usage_limit)
        return json({ valid: false, error: "Coupon usage limit reached" });
      if (coupon.expiry_date && new Date(coupon.expiry_date) <= new Date())
        return json({ valid: false, error: "Coupon has expired" });

      const result: any = {
        valid: true,
        discount_percent: Number(coupon.discount_percent),
        influencer_name: coupon.profiles?.full_name || null,
      };

      if (package_id) {
        const { data: pkg } = await serviceClient
          .from("credit_packages")
          .select("price, name")
          .eq("id", package_id)
          .single();
        if (pkg) {
          const { originalPrice, discountAmount, finalPrice } = calculatePricing(pkg.price, Number(coupon.discount_percent));
          result.price_preview = { original_price: originalPrice, discount_amount: discountAmount, final_price: finalPrice, package_name: pkg.name };
        }
      }

      return json(result);
    }

    // === GET /wallet ===
    if (req.method === "GET" && path === "wallet") {
      const { data, error } = await serviceClient
        .from("user_credit_wallets")
        .select("*")
        .eq("user_id", userId)
        .single();
      if (error) {
        if (error.code === "PGRST116") {
          // No wallet record found — return a safe default instead of crashing
          return json({
            wallet: {
              user_id: userId,
              invoice_remaining: 0,
              estimate_remaining: 0,
              ai_estimate_remaining: 0,
              invoice_unlimited: false,
              estimate_unlimited: false,
              ai_estimate_unlimited: false
            }
          });
        }
        return safeError("Failed to fetch wallet", 500);
      }
      return json({ wallet: data });
    }

    // === GET /subscription ===
    if (req.method === "GET" && path === "subscription") {
      const { data, error } = await serviceClient
        .from("subscriptions")
        .select("*, credit_packages(*)")
        .eq("user_id", userId)
        .eq("is_active", true)
        .single();
      if (error && error.code !== "PGRST116") return safeError("Failed to fetch subscription", 500);

      if (data && data.is_trial && data.trial_end_at) {
        const now = new Date();
        const end = new Date(data.trial_end_at);
        const daysLeft = Math.max(0, Math.ceil((end.getTime() - now.getTime()) / 86400000));
        (data as any).trial_days_remaining = daysLeft;
      }

      return json({ subscription: data || null });
    }

    // === POST /start-trial ===
    if (req.method === "POST" && path === "start-trial") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const { package_id, success_url, cancel_url } = body;
      if (!package_id || !isValidUUID(package_id)) return json({ error: "Invalid package_id" }, 400);

      const { data: pkg } = await serviceClient
        .from("credit_packages")
        .select("*")
        .eq("id", package_id)
        .eq("is_active", true)
        .single();
      if (!pkg) return json({ error: "Invalid or inactive package" }, 400);
      if (!pkg.trial_enabled || !pkg.trial_days) return json({ error: "Trial not available for this package" }, 400);

      const { data: existingTrial } = await serviceClient
        .from("subscriptions")
        .select("id")
        .eq("user_id", userId)
        .eq("package_id", package_id)
        .eq("is_trial", true)
        .single();
      if (existingTrial) return json({ error: "You have already used a trial for this package" }, 400);

      const stripe = getStripe();

      let customerId: string | undefined;
      if (userEmail) {
        const customers = await stripe.customers.list({ email: userEmail, limit: 1 });
        if (customers.data.length > 0) {
          customerId = customers.data[0].id;
        }
      }

      const interval = (pkg.billing_interval === "yearly") ? "year" : "month";

      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        customer_email: customerId ? undefined : userEmail,
        payment_method_collection: "always",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: { name: pkg.name },
              unit_amount: Math.round(Number(pkg.price) * 100),
              recurring: { interval },
            },
            quantity: 1,
          },
        ],
        mode: "subscription",
        subscription_data: {
          trial_period_days: pkg.trial_days,
          metadata: {
            user_id: userId,
            package_id: pkg.id,
            package_name: pkg.name,
            is_trial: "true",
          },
        },
        metadata: {
          user_id: userId,
          package_id: pkg.id,
          flow: "trial",
        },
        success_url: success_url || `${req.headers.get("origin") || ""}/payment-success?session_id={CHECKOUT_SESSION_ID}&flow=trial`,
        cancel_url: cancel_url || `${req.headers.get("origin") || ""}/pricing`,
      });

      return json({
        checkout_url: session.url,
        session_id: session.id,
        trial_days: pkg.trial_days,
        package_name: pkg.name,
      });
    }

    // === POST /verify-trial ===
    if (req.method === "POST" && path === "verify-trial") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const { session_id } = body;
      if (!session_id || typeof session_id !== "string") return json({ error: "Missing session_id" }, 400);

      const stripe = getStripe();
      const session = await stripe.checkout.sessions.retrieve(session_id, {
        expand: ["subscription"],
      });

      if (session.status !== "complete") {
        return json({ status: "incomplete", message: "Checkout not completed" });
      }

      const meta = session.metadata || {};
      const sessionUserId = meta.user_id;
      const packageId = meta.package_id;

      if (!sessionUserId || !packageId) return json({ error: "Invalid session" }, 400);

      // Verify the session belongs to the authenticated user
      if (sessionUserId !== userId) return safeError("Unauthorized", 403);

      const { data: existingSub } = await serviceClient
        .from("subscriptions")
        .select("id")
        .eq("user_id", sessionUserId)
        .eq("package_id", packageId)
        .eq("is_trial", true)
        .single();
      if (existingSub) {
        return json({ status: "already_processed", message: "Trial already activated" });
      }

      const { data: pkg } = await serviceClient
        .from("credit_packages")
        .select("*")
        .eq("id", packageId)
        .single();
      if (!pkg) return safeError("Package not found", 404);

      await serviceClient
        .from("subscriptions")
        .update({ is_active: false, status: "replaced" })
        .eq("user_id", sessionUserId)
        .eq("is_active", true);

      const now = new Date();
      const trialEnd = new Date(now.getTime() + (pkg.trial_days || 7) * 86400000);

      const stripeSubscription = typeof session.subscription === "object"
        ? session.subscription
        : null;
      const stripeSubId = stripeSubscription?.id || (session.subscription as string) || null;

      await serviceClient.from("subscriptions").insert({
        user_id: sessionUserId,
        package_id: pkg.id,
        billing_type: pkg.billing_interval || "monthly",
        template_tier: pkg.template_tier,
        is_active: true,
        is_trial: true,
        status: "trial",
        stripe_subscription_id: stripeSubId,
        trial_start_at: now.toISOString(),
        trial_end_at: trialEnd.toISOString(),
        start_date: now.toISOString(),
        expiry_date: trialEnd.toISOString(),
      });

      const trialInvoice = pkg.trial_invoice_credits ?? 0;
      const trialEstimate = pkg.trial_estimate_credits ?? 0;
      const trialAiEstimate = pkg.trial_ai_estimate_credits ?? 0;

      const { data: wallet } = await serviceClient
        .from("user_credit_wallets")
        .select("*")
        .eq("user_id", sessionUserId)
        .single();

      if (wallet) {
        await serviceClient.from("user_credit_wallets").update({
          invoice_remaining: wallet.invoice_remaining + trialInvoice,
          estimate_remaining: wallet.estimate_remaining + trialEstimate,
          ai_estimate_remaining: wallet.ai_estimate_remaining + trialAiEstimate,
          invoice_unlimited: wallet.invoice_unlimited,
          estimate_unlimited: wallet.estimate_unlimited,
          ai_estimate_unlimited: wallet.ai_estimate_unlimited,
        }).eq("user_id", sessionUserId);
      }

      return json({
        status: "trial_activated",
        trial_end: trialEnd.toISOString(),
        trial_days: pkg.trial_days,
        package_name: pkg.name,
      });
    }

    // === GET /template-access ===
    if (req.method === "GET" && path === "template-access") {
      const { data: sub } = await serviceClient
        .from("subscriptions")
        .select("template_tier")
        .eq("user_id", userId)
        .eq("is_active", true)
        .single();

      const tier = sub?.template_tier || "basic";
      const access: Record<string, string[]> = {
        basic: ["basic"],
        professional: ["basic", "professional"],
        enterprise: ["basic", "professional", "enterprise"],
      };
      return json({ tier, templates: access[tier] || ["basic"] });
    }

    // === GET /credit-config ===
    if (req.method === "GET" && path === "credit-config") {
      const { data, error } = await serviceClient
        .from("credit_action_config")
        .select("action_type, credit_cost, is_active")
        .eq("is_active", true);
      if (error) return safeError("Failed to fetch config", 500);
      return json({ config: data });
    }

    // === POST /consume-credit ===
    if (req.method === "POST" && path === "consume-credit") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const action_type = sanitize(body.action_type, 50);
      const reference_id = body.reference_id ? sanitize(body.reference_id, 255) : null;
      if (!action_type) return json({ error: "Missing action_type" }, 400);

      // Validate action_type is one of the allowed values
      const validActions = ["invoice", "estimate", "ai_estimate"];
      if (!validActions.includes(action_type)) return json({ error: "Invalid action type" }, 400);

      const { data: actionConfig } = await serviceClient
        .from("credit_action_config")
        .select("credit_cost, is_active")
        .eq("action_type", action_type)
        .single();

      if (!actionConfig) return json({ error: "Unknown action" }, 400);
      if (!actionConfig.is_active) return json({ error: "Action currently disabled" }, 403);

      const cost = actionConfig.credit_cost;

      const { data: wallet } = await serviceClient
        .from("user_credit_wallets")
        .select("*")
        .eq("user_id", userId)
        .single();

      const bucketMap: Record<string, { remaining: string; unlimited: string }> = {
        invoice: { remaining: "invoice_remaining", unlimited: "invoice_unlimited" },
        estimate: { remaining: "estimate_remaining", unlimited: "estimate_unlimited" },
        ai_estimate: { remaining: "ai_estimate_remaining", unlimited: "ai_estimate_unlimited" },
      };

      const bucket = bucketMap[action_type];

      if (wallet && bucket) {
        const isUnlimited = wallet[bucket.unlimited as keyof typeof wallet] as boolean;
        const remaining = wallet[bucket.remaining as keyof typeof wallet] as number;

        if (isUnlimited) {
          await serviceClient.from("credit_transactions").insert({
            user_id: userId,
            transaction_type: "consumption",
            credits_change: 0,
            amount_paid: 0,
            reference_id: reference_id || `${action_type}_unlimited`,
          });
          return json({ success: true, credits_deducted: 0, remaining_credits: remaining, unlimited: true });
        }

        if (remaining >= cost) {
          await serviceClient
            .from("user_credit_wallets")
            .update({ [bucket.remaining]: remaining - cost })
            .eq("user_id", userId);

          await serviceClient.from("credit_transactions").insert({
            user_id: userId,
            transaction_type: "consumption",
            credits_change: -cost,
            amount_paid: 0,
            reference_id: reference_id || null,
          });

          return json({
            success: true,
            credits_deducted: cost,
            remaining_credits: remaining - cost,
            bucket: action_type,
          });
        }
      }

      // Fallback: legacy pool
      const { data: credits } = await serviceClient
        .from("user_credits")
        .select("balance")
        .eq("user_id", userId)
        .single();

      if (!credits || credits.balance < cost) {
        return json({
          error: "Insufficient credits. Please top up.",
          can_generate: false,
          required: cost,
          available: credits?.balance ?? 0,
        }, 402);
      }

      await serviceClient
        .from("user_credits")
        .update({ balance: credits.balance - cost })
        .eq("user_id", userId);

      await serviceClient.from("credit_transactions").insert({
        user_id: userId,
        transaction_type: "consumption",
        credits_change: -cost,
        amount_paid: 0,
        reference_id: reference_id || null,
      });

      return json({
        success: true,
        credits_deducted: cost,
        remaining_credits: credits.balance - cost,
        can_generate: credits.balance - cost >= cost,
      });
    }

    // === POST /invoice-generated (legacy) ===
    // === POST /invoice-generated (legacy) ===
    if (req.method === "POST" && path === "invoice-generated") {
      const { data: actionConfig } = await serviceClient
        .from("credit_action_config")
        .select("credit_cost")
        .eq("action_type", "invoice")
        .eq("is_active", true)
        .single();

      const cost = actionConfig?.credit_cost ?? 1;

      const { data: credits } = await serviceClient
        .from("user_credits")
        .select("balance")
        .eq("user_id", userId)
        .single();

      if (!credits || credits.balance < cost) {
        return json({ error: "Insufficient credits", can_generate: false }, 402);
      }

      await serviceClient
        .from("user_credits")
        .update({ balance: credits.balance - cost })
        .eq("user_id", userId);

      await serviceClient.from("credit_transactions").insert({
        user_id: userId,
        transaction_type: "consumption",
        credits_change: -cost,
        amount_paid: 0,
        reference_id: null,
      });

      return json({
        success: true,
        remaining_credits: credits.balance - cost,
        can_generate: credits.balance - cost >= cost,
      });
    }

    // === POST /template/send-invoice ===
    if (req.method === "POST" && path === "template/send-invoice") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const invoiceId = body.invoice_id;
      const clientIds = body.clients;

      if (!invoiceId || (!Array.isArray(clientIds) && !body.recipient_email) || (Array.isArray(clientIds) && clientIds.length === 0 && !body.recipient_email)) {
        return json({ error: "Missing invoice_id or recipients" }, 400);
      }

      const { data: invoice, error: invError } = await serviceClient
        .from("invoices")
        .select("*, clients(*)")
        .eq("id", invoiceId)
        .eq("user_id", userId)
        .single();

      if (invError || !invoice) return json({ error: "Invoice not found" }, 404);

      let recipients: string[] = [];
      if (Array.isArray(clientIds) && clientIds.length > 0) {
        const { data: clients, error: clientError } = await serviceClient
          .from("clients")
          .select("email")
          .eq("user_id", userId)
          .in("id", clientIds);

        if (clientError) return json({ error: "Failed to fetch clients" }, 500);
        recipients = (clients || []).map((c: any) => c.email).filter(Boolean);
      }

      if (body.recipient_email && typeof body.recipient_email === "string" && isValidEmail(body.recipient_email.trim())) {
        const cleanRecip = body.recipient_email.trim();
        if (!recipients.includes(cleanRecip)) recipients.push(cleanRecip);
      }
      if (recipients.length === 0) return json({ error: "No valid recipient emails found" }, 400);

      const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || "";
      if (!sendgridKey) return json({ error: "SENDGRID_API_KEY not configured" }, 500);
      const documentUrl = invoice.document_url || invoice.documentUrl;

      if (!documentUrl) return json({ error: "Invoice document not found" }, 404);

      const emailSubject = body.subject || `Invoice ${invoice.invoice_number} from Constil`;
      const emailBody = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 10px; overflow: hidden;">
          <div style="background-color: #1A1E50; color: #fff; padding: 20px; text-align: center;">
            <h2 style="margin: 0;">Invoice ${stripDangerousHtml(invoice.invoice_number)}</h2>
          </div>
          <div style="padding: 24px; line-height: 1.6;">
            ${body.bodyText ? `<div style="white-space: pre-wrap; margin-bottom: 18px;">${stripDangerousHtml(body.bodyText)}</div>` : `<p>Hello,</p><p>Please find your invoice from Constil attached at the link below:</p>`}
            <div style="text-align: center; margin: 30px 0;">
              <a href="${documentUrl}" style="background-color: #448AFF; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">View Invoice PDF</a>
            </div>
            <p style="font-size: 12px; color: #999;">If the button doesn't work, copy and paste this link: ${documentUrl}</p>
          </div>
          <div style="background-color: #f4f4f4; color: #999; padding: 15px; text-align: center; font-size: 12px;">
            This invoice was sent via Constil Portal.
          </div>
        </div>
      `;

      const dispatchLogId = crypto.randomUUID();
      const dispatchKey = await buildStableOperationKey({
        explicitKey: body.idempotency_key || req.headers.get("Idempotency-Key"),
        userId,
        entityType: "initial_invoice",
        entityId: invoiceId,
        recipients,
        subject: emailSubject,
        contentSample: String(body.bodyText || documentUrl || ""),
      });

      const invOperationContext = {
        client_ids: Array.isArray(clientIds) ? clientIds : [],
        recipients,
        document_url: documentUrl,
        invoice_number: invoice.invoice_number || null,
        due_date: invoice.due_date || null,
        is_terminal: isTerminalInvoiceStatus(invoice.status),
        mail_recorded: false,
        doc_updated: false,
        reminders_scheduled: false,
      };

      const { data: resvRows, error: resvErr } = await serviceClient.rpc("reserve_email_dispatch_atomic", {
        p_dispatch_id: dispatchLogId,
        p_user_id: userId,
        p_entity_type: "initial_invoice",
        p_entity_id: invoiceId,
        p_followup_id: null,
        p_reminder_id: null,
        p_step_number: 0,
        p_idempotency_key: dispatchKey,
        p_recipient_email: recipients[0],
        p_subject: emailSubject,
        p_body_preview: String(body.bodyText || `Invoice ${invoice.invoice_number || ""}`).slice(0, 280),
        p_allow_retry_failed: true,
        p_execution_token: null,
        p_operation_context: invOperationContext,
        p_reply_token: null,
      });
      if (resvErr) {
        console.error("Failed reserving invoice dispatch:", resvErr);
        return json({ error: "Failed to reserve email dispatch" }, 500);
      }

      const resv = Array.isArray(resvRows) ? resvRows[0] : resvRows;
      if (resv?.outcome === "blocked_ambiguous") {
        return json({ error: "Previous send attempt had an ambiguous outcome and is held for review." }, 409);
      }
      if (resv?.outcome === "already_accepted" && resv?.post_send_reconciled === true) {
        return json({
          success: true,
          delivery_status: resv.existing_status || "accepted",
          idempotent_replay: true,
          message_id: resv.existing_message_id || null,
          message: "Invoice email already accepted for delivery",
        });
      }

      const reconcilingInvCrash = resv?.outcome === "already_accepted";
      if (!reconcilingInvCrash && resv?.outcome !== "reserved") {
        return json({ error: `Dispatch not reserved: ${resv?.outcome || "unknown"}` }, 409);
      }

      const activeDispatchId = resv.dispatch_id || dispatchLogId;
      const opCtx = (resv?.existing_operation_context && typeof resv.existing_operation_context === "object")
        ? { ...invOperationContext, ...resv.existing_operation_context }
        : invOperationContext;

      try {
        let acceptedMessageId: string | null = resv?.existing_message_id || null;

        if (!reconcilingInvCrash) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 15_000);
          let sgRes: Response;
          let sgText = "";
          try {
            sgRes = await fetch("https://api.sendgrid.com/v3/mail/send", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${sendgridKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                personalizations: [
                  {
                    to: recipients.map((email: string) => ({ email })),
                    custom_args: {
                      dispatch_log_id: activeDispatchId,
                      user_id: userId,
                      entity_type: "initial_invoice",
                    },
                  },
                ],
                from: { email: "support@constil.com", name: "Constil" },
                subject: emailSubject,
                content: [{ type: "text/html", value: emailBody }],
              }),
              signal: controller.signal,
            });
            sgText = await sgRes.text();
          } catch (fetchErr) {
            const reason = (fetchErr as Error)?.name === "AbortError"
              ? "SendGrid request timed out (15s)"
              : ((fetchErr as Error)?.message || "SendGrid transport error");
            await serviceClient.rpc("finalize_dispatch_log_atomic", {
              p_dispatch_id: activeDispatchId,
              p_status: "ambiguous",
              p_provider_message_id: null,
              p_error_message: reason,
              p_ambiguous: true,
            });
            return json({ error: reason, ambiguous_delivery: true }, 504);
          } finally {
            clearTimeout(timeoutId);
          }

          const outcome = classifyProviderOutcome({
            provider: "sendgrid",
            httpStatus: sgRes.status,
            responseBody: sgText,
            responseHeaders: { "x-message-id": sgRes.headers.get("x-message-id") || undefined },
          });

          if (outcome.kind !== "accepted") {
            const { error: finErr } = await serviceClient.rpc("finalize_dispatch_log_atomic", {
              p_dispatch_id: activeDispatchId,
              p_status: outcome.kind === "ambiguous" ? "ambiguous" : "failed",
              p_provider_message_id: outcome.messageId || null,
              p_error_message: outcome.reason || "Failed to send email",
              p_ambiguous: outcome.kind === "ambiguous",
            });
            if (finErr) {
              console.error("Failed finalizing failed invoice dispatch:", finErr);
              return json({ error: "Failed to finalize email dispatch log" }, 500);
            }
            return json({ error: outcome.reason || "Failed to send email" }, outcome.kind === "ambiguous" ? 504 : 502);
          }

          const { error: finErr } = await serviceClient.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: activeDispatchId,
            p_status: "accepted",
            p_provider_message_id: outcome.messageId || null,
            p_error_message: null,
            p_ambiguous: false,
          });
          if (finErr) {
            console.error("Failed finalizing accepted invoice dispatch:", finErr);
            return json({ error: "Failed to finalize email dispatch log" }, 500);
          }
          acceptedMessageId = outcome.messageId || null;
        }

        if (!opCtx.mail_recorded) {
          const { error: invMailErr } = await serviceClient.from("invoice_mails").insert({
            user_id: userId,
            invoice_id: invoiceId,
            client_ids: clientIds,
            recipient_emails: recipients,
            file_url: documentUrl,
            status: "sent",
          });
          if (invMailErr) {
            return json({ error: "Email accepted by SendGrid but failed recording invoice mail audit" }, 500);
          }
          await serviceClient.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: activeDispatchId,
            p_user_id: userId,
            p_patch: { mail_recorded: true },
            p_mark_reconciled: false,
          });
        }

        const isTerminalInv = isTerminalInvoiceStatus(invoice.status);
        if (!isTerminalInv && !opCtx.doc_updated) {
          const { error: invUpdErr } = await serviceClient
            .from("invoices")
            .update({ sent_at: invoice.sent_at || new Date().toISOString(), status: "sent" })
            .eq("id", invoiceId)
            .eq("user_id", userId)
            .not("status", "in", "(paid,cancelled,canceled,void,voided,refunded)");
          if (invUpdErr) {
            return json({ error: "Email accepted by SendGrid but failed updating invoice sent status" }, 500);
          }
          await serviceClient.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: activeDispatchId,
            p_user_id: userId,
            p_patch: { doc_updated: true },
            p_mark_reconciled: false,
          });
        }

        // Auto-schedule invoice reminders when due_date is present and invoice is not already paid/cancelled
        if (invoice.due_date && !isTerminalInv && !opCtx.reminders_scheduled) {
          try {
            const { data: tplList } = await serviceClient
              .from("invoice_reminder_templates")
              .select("*")
              .or(`user_id.eq.${userId},and(is_default.eq.true,user_id.is.null)`)
              .eq("is_active", true);

            const { data: userRules } = await serviceClient
              .from("reminder_rules")
              .select("*")
              .eq("user_id", userId)
              .eq("is_active", true);

            const userSpecificTpls = (tplList || []).filter((t: any) => t.user_id === userId);
            const activeTpls = userSpecificTpls.length > 0 ? userSpecificTpls : (tplList || []);

            const clientObj = Array.isArray(invoice.clients) ? invoice.clients[0] : invoice.clients;
            const reminderRows: any[] = [];

            for (const tpl of activeTpls) {
              const scheduledAt = computeInvoiceReminderScheduledAt({
                dueDateIso: invoice.due_date,
                timing: tpl.timing,
                offsetValue: tpl.offset_value,
                offsetUnit: tpl.offset_unit,
                timezone: tpl.timezone,
              });
              if (scheduledAt) {
                reminderRows.push({
                  user_id: userId,
                  invoice_id: invoiceId,
                  template_id: tpl.id,
                  timing: tpl.timing,
                  offset_value: tpl.offset_value,
                  offset_unit: tpl.offset_unit || "days",
                  stage_key: `${tpl.timing}_${tpl.offset_value}_${tpl.offset_unit || "days"}`,
                  recipient_email: recipients[0],
                  recipient_name: clientObj?.name || null,
                  subject: tpl.subject,
                  body: tpl.body,
                  timezone: tpl.timezone || "UTC",
                  scheduled_at: scheduledAt,
                  status: "scheduled",
                });
              }
            }

            for (const rule of userRules || []) {
              const ruleTiming = rule.timing || "before_due";
              const scheduledAt = computeInvoiceReminderScheduledAt({
                dueDateIso: invoice.due_date,
                timing: ruleTiming,
                offsetValue: rule.days_before ?? 1,
                offsetUnit: rule.offset_unit || "days",
                timezone: rule.timezone,
              });
              if (scheduledAt) {
                reminderRows.push({
                  user_id: userId,
                  invoice_id: invoiceId,
                  rule_id: rule.id,
                  timing: ruleTiming,
                  offset_value: rule.days_before ?? 1,
                  offset_unit: rule.offset_unit || "days",
                  stage_key: `rule_${rule.id}_${ruleTiming}_${rule.days_before ?? 1}`,
                  recipient_email: recipients[0],
                  recipient_name: clientObj?.name || null,
                  subject: rule.subject_template || null,
                  body: rule.body_template || null,
                  timezone: rule.timezone || "UTC",
                  scheduled_at: scheduledAt,
                  status: "scheduled",
                });
              }
            }

            if (reminderRows.length > 0) {
              const { error: remUpsertErr } = await serviceClient
                .from("invoice_reminders")
                .upsert(reminderRows, { onConflict: "invoice_id,stage_key", ignoreDuplicates: true });
              if (remUpsertErr) {
                throw remUpsertErr;
              }
            }
          } catch (remErr) {
            console.warn("Non-blocking invoice reminder scheduling error:", remErr);
          }
        }

        await serviceClient.rpc("update_dispatch_operation_context_atomic", {
          p_dispatch_id: activeDispatchId,
          p_user_id: userId,
          p_patch: { doc_updated: true, mail_recorded: true, reminders_scheduled: true },
          p_mark_reconciled: true,
        });

        return json({
          success: true,
          delivery_status: "accepted",
          message_id: acceptedMessageId,
          reconciled_after_crash: reconcilingInvCrash,
          idempotent_replay: reconcilingInvCrash,
          message: reconcilingInvCrash
            ? "Reconciled post-send state for already-accepted invoice delivery without resending"
            : "Invoice email accepted for delivery",
        });
      } catch (err) {
        console.error("Email send error:", err);
        return json({ error: "Failed to send email" }, 500);
      }
    }

    // === POST /template/send-estimate ===
    if (req.method === "POST" && path === "template/send-estimate") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const estimateId = body.estimate_id;
      const clientIds = body.clients;

      if (!estimateId || (!Array.isArray(clientIds) && !body.recipient_email) || (Array.isArray(clientIds) && clientIds.length === 0 && !body.recipient_email)) {
        return json({ error: "Missing estimate_id or recipients" }, 400);
      }

      const { data: estimate, error: estError } = await serviceClient
        .from("estimates")
        .select("*, clients(*)")
        .eq("id", estimateId)
        .eq("user_id", userId)
        .single();

      if (estError || !estimate) return json({ error: "Estimate not found" }, 404);

      let recipients: string[] = [];
      if (Array.isArray(clientIds) && clientIds.length > 0) {
        const { data: clients, error: clientError } = await serviceClient
          .from("clients")
          .select("email")
          .eq("user_id", userId)
          .in("id", clientIds);

        if (!clientError && clients) {
          recipients = clients.map((c: any) => c.email).filter(Boolean);
        }
      }

      if (body.recipient_email && typeof body.recipient_email === 'string') {
        const cleanRecip = body.recipient_email.trim();
        if (cleanRecip && !recipients.includes(cleanRecip)) {
          recipients.push(cleanRecip);
        }
      }
      if (recipients.length === 0) return json({ error: "No valid recipient emails found" }, 400);

      const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || "";
      if (!sendgridKey) return json({ error: "SENDGRID_API_KEY not configured" }, 500);

      const documentUrl = estimate.document_url || estimate.documentUrl;
      if (!documentUrl && !body.bodyText && !body.pdf_base64 && !body.signing_request_id) {
        return json({ error: "Estimate document not found" }, 404);
      }

      const recipientNameResolvedForSigning =
        body.recipient_name || estimate.clients?.name || recipients[0].split("@")[0];
      const emailSubject = body.subject || `Estimate ${estimate.estimate_number} from Constil`;

      const inboundDomain = Deno.env.get("SENDGRID_INBOUND_DOMAIN");
      const inboundHmacSecret = Deno.env.get("SENDGRID_INBOUND_HMAC_SECRET");

      const { data: existingFollowup } = await serviceClient
        .from("estimate_followups")
        .select("*")
        .eq("estimate_id", estimateId)
        .eq("user_id", userId)
        .order("reply_token", { ascending: false, nullsFirst: false })
        .order("updated_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const proposedReplyToken = existingFollowup?.reply_token || generateReplyTokenHex(12);
      const isTerminalEst = isTerminalEstimateStatus(estimate.status);
      const entityType = body.is_manual_followup ? "manual_followup" : "initial_estimate";
      const dispatchLogId = crypto.randomUUID();
      const suppliedSigningRequestId =
        typeof body.signing_request_id === "string" && body.signing_request_id.trim()
          ? body.signing_request_id.trim()
          : "";
      const rawContentSample = String(body.bodyText || documentUrl || body.pdf_base64 || "").slice(0, 512);
      const fallbackContentSample = suppliedSigningRequestId
        ? `sr:${suppliedSigningRequestId}|${rawContentSample}`.slice(0, 512)
        : rawContentSample;
      const dispatchKey = await buildStableOperationKey({
        explicitKey: body.idempotency_key || req.headers.get("Idempotency-Key"),
        userId,
        entityType,
        entityId: estimateId,
        recipients,
        subject: emailSubject,
        contentSample: fallbackContentSample,
      });

      const recipientNameResolved =
        body.recipient_name || estimate.clients?.name || existingFollowup?.recipient_name || recipients[0].split("@")[0];
      const estOperationContext = {
        client_ids: Array.isArray(clientIds) ? clientIds : [],
        recipients,
        document_url: documentUrl || null,
        estimate_number: estimate.estimate_number || null,
        recipient_name: recipientNameResolved,
        is_manual_followup: Boolean(body.is_manual_followup),
        total_amount: body.total_amount ?? estimate.total ?? estimate.total_amount ?? existingFollowup?.total_amount ?? null,
        is_terminal: isTerminalEst,
        mail_recorded: false,
        doc_updated: false,
        followup_upserted: false,
      };

      const { data: resvRows, error: resvErr } = await serviceClient.rpc("reserve_email_dispatch_atomic", {
        p_dispatch_id: dispatchLogId,
        p_user_id: userId,
        p_entity_type: entityType,
        p_entity_id: estimateId,
        p_followup_id: existingFollowup?.id || null,
        p_reminder_id: null,
        p_step_number: body.is_manual_followup ? Number(existingFollowup?.followup_count || 0) + 1 : 0,
        p_idempotency_key: dispatchKey,
        p_recipient_email: recipients[0],
        p_subject: emailSubject,
        p_body_preview: String(body.bodyText || `Estimate ${estimate.estimate_number || ""}`).slice(0, 280),
        p_allow_retry_failed: true,
        p_execution_token: null,
        p_operation_context: estOperationContext,
        p_reply_token: proposedReplyToken,
      });
      if (resvErr) {
        console.error("Failed reserving estimate dispatch:", resvErr);
        return json({ error: "Failed to reserve email dispatch" }, 500);
      }

      const resv = Array.isArray(resvRows) ? resvRows[0] : resvRows;
      if (resv?.outcome === "blocked_ambiguous") {
        return json({ error: "Previous send attempt had an ambiguous outcome and is held for review." }, 409);
      }
      if (resv?.outcome === "already_accepted" && resv?.post_send_reconciled === true) {
        const prevCtx = (resv.existing_operation_context || {}) as Record<string, unknown>;
        const prevSigningReqId =
          typeof prevCtx.signing_request_id === "string" ? prevCtx.signing_request_id.trim() : "";
        if (suppliedSigningRequestId && prevSigningReqId && prevSigningReqId !== suppliedSigningRequestId) {
          return json(
            {
              error:
                "Idempotency key matched an earlier email dispatch for a different signing session. Start a fresh send instead of reusing an old key.",
              conflicting_signing_request_id: prevSigningReqId,
            },
            409,
          );
        }
        return json({
          success: true,
          delivery_status: resv.existing_status || "accepted",
          provider: "sendgrid",
          idempotent_replay: true,
          message_id: resv.existing_message_id || null,
          followup: existingFollowup || null,
          signing_request_id: prevCtx.signing_request_id || null,
          signing_url: prevCtx.signing_url || null,
          signing_link_sent: Boolean(prevCtx.signing_url),
          message: "Estimate email already accepted for delivery via SendGrid",
        });
      }

      const reconcilingEstCrash = resv?.outcome === "already_accepted";
      if (!reconcilingEstCrash && resv?.outcome !== "reserved") {
        return json({ error: `Dispatch not reserved: ${resv?.outcome || "unknown"}` }, 409);
      }

      const activeDispatchId = resv.dispatch_id || dispatchLogId;
      const activeReplyToken = resv?.existing_reply_token || proposedReplyToken;
      const replyToAddress = await resolveEstimateReplyToAddress({
        replyToken: activeReplyToken,
        inboundDomain,
        hmacSecret: inboundHmacSecret,
        imapUser: Deno.env.get("FOLLOWUP_IMAP_USER"),
      });
      const opCtx = (resv?.existing_operation_context && typeof resv.existing_operation_context === "object")
        ? { ...estOperationContext, ...resv.existing_operation_context }
        : estOperationContext;

      let activeSigningRequestId: string | null = (opCtx.signing_request_id as string) || null;
      let activeSigningUrl: string | null = (opCtx.signing_url as string) || null;
      let resolvedPdfBase64: string | null =
        typeof body.pdf_base64 === "string" && body.pdf_base64.trim().length > 0
          ? body.pdf_base64.replace(/^data:[^;]+;base64,/, "").trim()
          : null;

      if (!reconcilingEstCrash && !body.is_manual_followup) {
        try {
          const appOrigin = resolveAppOrigin(
            body.app_origin,
            req,
            Deno.env.get("APP_BASE_URL") || undefined,
            Deno.env.get("ALLOWED_APP_ORIGINS") || undefined,
          );
          const verifiedSend = await prepareVerifiedSigningSend({
            supabase: serviceClient,
            ownerUserId: userId,
            sendChannel: "user-api",
            recipientEmail: recipients[0],
            recipientName: recipientNameResolvedForSigning,
            estimateId,
            aiEstimateId: body.ai_estimate_id || null,
            estimatePageId: body.estimate_page_id || null,
            estimateTitle: body.estimate_title || `Estimate ${estimate.estimate_number || ""}`.trim(),
            projectId: body.project_id || estimate.estimate_number || null,
            totalAmount: body.total_amount ?? estimate.total ?? estimate.total_amount ?? null,
            currencySymbol: body.currency_symbol || "$",
            documentUrl,
            reviewSnapshot: body.review_snapshot || {
              estimateTitle: body.estimate_title || `Estimate ${estimate.estimate_number || ""}`.trim(),
              projectId: body.project_id || estimate.estimate_number || "",
              preparedFor: recipientNameResolvedForSigning,
              pricing: {
                total: body.total_amount ?? estimate.total ?? estimate.total_amount ?? 0,
              },
            },
            signaturePlacement: body.signature_placement || null,
            suppliedSigningRequestId:
              typeof body.signing_request_id === "string" ? body.signing_request_id.trim() : null,
            suppliedSigningUrl: typeof body.signing_url === "string" ? body.signing_url.trim() : null,
            suppliedPdfBase64: resolvedPdfBase64,
            suppliedPdfSha256: typeof body.sent_pdf_sha256 === "string" ? body.sent_pdf_sha256.trim() : null,
            appOrigin,
          });
          activeSigningRequestId = verifiedSend.signingRequestId;
          activeSigningUrl = verifiedSend.signingUrl;
          resolvedPdfBase64 = verifiedSend.pdfBase64;
          await serviceClient.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: activeDispatchId,
            p_user_id: userId,
            p_patch: {
              signing_request_id: activeSigningRequestId,
              signing_url: activeSigningUrl,
              sent_pdf_sha256: verifiedSend.sentPdfSha256,
            },
            p_mark_reconciled: false,
          });
        } catch (prepErr) {
          const reason = (prepErr as Error).message || "Failed preparing verified signing snapshot";
          await serviceClient.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: activeDispatchId,
            p_status: "failed",
            p_provider_message_id: null,
            p_error_message: reason,
            p_ambiguous: false,
          });
          const status = prepErr instanceof SigningSendValidationError ? prepErr.statusCode : 500;
          return json({ error: reason }, status);
        }
      }

      if (body.require_signing_link === true && (!activeSigningRequestId || !activeSigningUrl)) {
        await serviceClient.rpc("finalize_dispatch_log_atomic", {
          p_dispatch_id: activeDispatchId,
          p_status: "failed",
          p_provider_message_id: null,
          p_error_message: "Signing link could not be prepared for this estimate send.",
          p_ambiguous: false,
        });
        return json({ error: "Signing link is required but could not be prepared." }, 400);
      }

      const { data: senderProfile } = await serviceClient
        .from("profiles")
        .select("company_name")
        .eq("user_id", userId)
        .maybeSingle();
      const senderCompanyName =
        (typeof senderProfile?.company_name === "string" && senderProfile.company_name.trim()) ||
        (typeof body.review_snapshot?.preparedBy === "string" && body.review_snapshot.preparedBy.trim()) ||
        (typeof body.review_snapshot?.companyName === "string" && body.review_snapshot.companyName.trim()) ||
        "Constil";

      const emailContent = body.bodyHtml
        ? `${body.bodyHtml}${
            activeSigningUrl && !String(body.bodyHtml).includes(activeSigningUrl)
              ? `<div style="text-align:center;margin:24px 0;"><a href="${stripDangerousHtml(activeSigningUrl)}" style="background-color:#16a34a;color:#fff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:bold;display:inline-block;">Review &amp; Sign Estimate</a></div>`
              : ""
          }${activeReplyToken ? `<p style="font-size:10px;color:#94a3b8;text-align:center;margin-top:8px;">Ref: CONSTIL-REF-${stripDangerousHtml(activeReplyToken)}</p>` : ""}`
        : buildCustomerEstimateEmailHtml({
            bodyText: body.bodyText || null,
            signingUrl: activeSigningUrl,
            documentUrl: activeSigningUrl ? null : documentUrl,
            estimateNumber: estimate.estimate_number,
            recipientName: recipientNameResolvedForSigning,
            referenceToken: activeReplyToken,
            companyName: senderCompanyName,
          });

      try {
        let acceptedMessageId: string | null = resv?.existing_message_id || null;

        if (!reconcilingEstCrash) {
          const sgPayload: Record<string, unknown> = {
            personalizations: [
              {
                to: recipients.map((email: string) => ({ email })),
                custom_args: {
                  dispatch_log_id: activeDispatchId,
                  user_id: userId,
                  entity_type: entityType,
                  ...(existingFollowup?.id ? { followup_id: existingFollowup.id } : {}),
                },
              },
            ],
            from: { email: "support@constil.com", name: senderCompanyName },
            subject: emailSubject,
            content: [{ type: "text/html", value: emailContent }],
          };
          if (replyToAddress) {
            sgPayload.reply_to = { email: replyToAddress, name: senderCompanyName };
          }
          // Do NOT attach any PDF when sending a customer signing link email
          if (resolvedPdfBase64 && (!activeSigningUrl || Boolean(body.is_manual_followup))) {
            const safeEstName = String(body.project_id || estimate.estimate_number || "Estimate").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
            sgPayload.attachments = [
              {
                content: resolvedPdfBase64,
                filename: `Estimate_${safeEstName}.pdf`,
                type: "application/pdf",
                disposition: "attachment",
              },
            ];
          }

          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 15_000);
          let sgRes: Response;
          let sgText = "";
          try {
            sgRes = await fetch("https://api.sendgrid.com/v3/mail/send", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${sendgridKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(sgPayload),
              signal: controller.signal,
            });
            sgText = await sgRes.text();
          } catch (fetchErr) {
            const reason = (fetchErr as Error)?.name === "AbortError"
              ? "SendGrid request timed out (15s)"
              : ((fetchErr as Error)?.message || "SendGrid transport error");
            await serviceClient.rpc("finalize_dispatch_log_atomic", {
              p_dispatch_id: activeDispatchId,
              p_status: "ambiguous",
              p_provider_message_id: null,
              p_error_message: reason,
              p_ambiguous: true,
            });
            return json({ error: reason, ambiguous_delivery: true }, 504);
          } finally {
            clearTimeout(timeoutId);
          }

          const outcome = classifyProviderOutcome({
            provider: "sendgrid",
            httpStatus: sgRes.status,
            responseBody: sgText,
            responseHeaders: { "x-message-id": sgRes.headers.get("x-message-id") || undefined },
          });

          if (outcome.kind !== "accepted") {
            const { error: finErr } = await serviceClient.rpc("finalize_dispatch_log_atomic", {
              p_dispatch_id: activeDispatchId,
              p_status: outcome.kind === "ambiguous" ? "ambiguous" : "failed",
              p_provider_message_id: outcome.messageId || null,
              p_error_message: outcome.reason || "SendGrid delivery failed",
              p_ambiguous: outcome.kind === "ambiguous",
            });
            if (finErr) {
              console.error("Failed finalizing failed estimate dispatch:", finErr);
              return json({ error: "Failed to finalize email dispatch log" }, 500);
            }
            return json({ error: outcome.reason || "SendGrid delivery failed" }, outcome.kind === "ambiguous" ? 504 : 502);
          }

          const { error: finErr } = await serviceClient.rpc("finalize_dispatch_log_atomic", {
            p_dispatch_id: activeDispatchId,
            p_status: "accepted",
            p_provider_message_id: outcome.messageId || null,
            p_error_message: null,
            p_ambiguous: false,
          });
          if (finErr) {
            console.error("Failed finalizing accepted estimate dispatch:", finErr);
            return json({ error: "Failed to finalize email dispatch log" }, 500);
          }
          acceptedMessageId = outcome.messageId || null;
        }

        const nowIso = new Date().toISOString();
        if (!opCtx.mail_recorded) {
          const { error: mailAuditErr } = await serviceClient.from("estimate_mails").insert({
            user_id: userId,
            estimate_id: estimateId,
            client_ids: Array.isArray(clientIds) ? clientIds : [],
            recipient_emails: recipients,
            file_url: activeSigningUrl || documentUrl || "",
            status: "sent",
          });
          if (mailAuditErr) {
            return json({ error: "Email accepted by SendGrid but failed recording estimate mail audit" }, 500);
          }
          await serviceClient.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: activeDispatchId,
            p_user_id: userId,
            p_patch: { mail_recorded: true },
            p_mark_reconciled: false,
          });
        }

        if (!isTerminalEst && !opCtx.doc_updated) {
          const { error: estUpdateErr } = await serviceClient
            .from("estimates")
            .update({ sent_at: estimate.sent_at || nowIso, status: "sent" })
            .eq("id", estimateId)
            .eq("user_id", userId)
            .not("status", "in", "(approved,accepted,declined,rejected,cancelled,canceled,void,voided,closed,completed)");
          if (estUpdateErr) {
            return json({ error: "Email accepted by SendGrid but failed updating estimate sent status" }, 500);
          }
          await serviceClient.rpc("update_dispatch_operation_context_atomic", {
            p_dispatch_id: activeDispatchId,
            p_user_id: userId,
            p_patch: { doc_updated: true },
            p_mark_reconciled: false,
          });
        }

        // Server-authoritative follow-up upsert (idempotent across crash recovery, preserves quarantine & terminal states)
        const { data: activeTpl } = await serviceClient
          .from("followup_templates")
          .select("*")
          .eq("user_id", userId)
          .eq("is_active", true)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        const steps =
          Array.isArray(activeTpl?.steps) && activeTpl.steps.length > 0 ? activeTpl.steps : DEFAULT_FOLLOWUP_STEPS;
        const tplTz = activeTpl?.timezone || "UTC";

        const isManualFollowup = Boolean(body.is_manual_followup);
        const newCount = isManualFollowup ? Number(existingFollowup?.followup_count || 0) + 1 : 0;
        const baseSentAt = isManualFollowup ? existingFollowup?.sent_at || nowIso : nowIso;
        const stepIdx = isManualFollowup ? newCount : 0;
        const nextStepObj = steps[stepIdx] || null;
        let nextActionAt: string | null = nextStepObj
          ? computeNextActionAt({
              baseTimestamp: baseSentAt,
              delayValue: nextStepObj.delay_value,
              delayUnit: nextStepObj.delay_unit,
              timezone: tplTz,
            })
          : null;
        if (nextActionAt && new Date(nextActionAt).getTime() <= Date.now()) {
          nextActionAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        }

        const newHistEvent = {
          sent_at: nowIso,
          dispatch_id: activeDispatchId,
          subject: emailSubject,
          recipient_email: recipients[0],
          recipient_name: recipientNameResolved,
          message_id: acceptedMessageId || activeDispatchId,
          provider: "sendgrid",
          delivery_status: "accepted",
          type: isManualFollowup ? "followup" : "initial",
          body: body.bodyText || `Estimate ${estimate.estimate_number || ""} sent via SendGrid.`,
        };

        const { data: savedFollowup, error: efUpsertErr } = await serviceClient.rpc(
          "upsert_followup_after_manual_send_atomic",
          {
            p_user_id: userId,
            p_estimate_id: estimateId,
            p_ai_estimate_id: body.ai_estimate_id || existingFollowup?.ai_estimate_id || null,
            p_recipient_email: recipients[0],
            p_recipient_name: recipientNameResolved,
            p_subject: existingFollowup?.subject || emailSubject,
            p_message_id: acceptedMessageId || activeDispatchId,
            p_reply_token: activeReplyToken,
            p_total_amount: body.total_amount ?? estimate.total ?? estimate.total_amount ?? existingFollowup?.total_amount ?? null,
            p_template_id: activeTpl?.id || existingFollowup?.template_id || null,
            p_timezone: tplTz,
            p_is_manual_followup: isManualFollowup,
            p_followup_count: newCount,
            p_next_step: nextStepObj ? stepIdx + 1 : Math.max(1, stepIdx),
            p_next_action_at: nextActionAt,
            p_has_next_step: Boolean(nextStepObj),
            p_is_terminal_estimate: isTerminalEst,
            p_history_event: newHistEvent,
          },
        );
        if (efUpsertErr) {
          console.error("Failed server-side follow-up atomic upsert:", efUpsertErr);
          return json({ error: "Failed saving estimate follow-up state" }, 500);
        }

        await serviceClient.rpc("update_dispatch_operation_context_atomic", {
          p_dispatch_id: activeDispatchId,
          p_user_id: userId,
          p_patch: { doc_updated: true, mail_recorded: true, followup_upserted: true },
          p_mark_reconciled: true,
        });

        return json({
          success: true,
          delivery_status: "accepted",
          provider: "sendgrid",
          message_id: acceptedMessageId,
          reconciled_after_crash: reconcilingEstCrash,
          idempotent_replay: reconcilingEstCrash,
          followup: savedFollowup,
          signing_request_id: activeSigningRequestId,
          signing_url: activeSigningUrl,
          signing_link_sent: Boolean(activeSigningUrl),
          message: reconcilingEstCrash
            ? "Reconciled post-send state for already-accepted estimate delivery without resending"
            : "Estimate email accepted for delivery via SendGrid",
        });
      } catch (err) {
        console.error("Email send error:", err);
        return json({ error: `Email send error: ${(err as Error)?.message || err}` }, 500);
      }
    }

    // === POST /send-direct-email (Authenticated SendGrid email from Communications view) ===
    if (req.method === "POST" && path === "send-direct-email") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const toEmail = String(body.to || "").trim();
      const emailSubject = String(body.subject || "").trim() || "Message from Constil";
      const bodyText = String(body.body || "").trim();
      if (!isValidEmail(toEmail) || !bodyText) {
        return json({ error: "Valid recipient email and message body are required" }, 400);
      }

      const sendgridKey = Deno.env.get("SENDGRID_API_KEY") || "";
      if (!sendgridKey) return json({ error: "SENDGRID_API_KEY not configured" }, 500);

      const dispatchLogId = crypto.randomUUID();
      const targetEntityId = isValidUUID(String(body.entity_id || "")) ? String(body.entity_id) : "00000000-0000-0000-0000-000000000000";
      const dispatchKey = await buildStableOperationKey({
        explicitKey: body.idempotency_key || req.headers.get("Idempotency-Key"),
        userId,
        entityType: "direct_email",
        entityId: targetEntityId,
        recipients: [toEmail],
        subject: emailSubject,
        contentSample: bodyText,
      });

      const { data: resvRows, error: resvErr } = await serviceClient.rpc("reserve_email_dispatch_atomic", {
        p_dispatch_id: dispatchLogId,
        p_user_id: userId,
        p_entity_type: "direct_email",
        p_entity_id: targetEntityId,
        p_followup_id: null,
        p_reminder_id: null,
        p_step_number: 0,
        p_idempotency_key: dispatchKey,
        p_recipient_email: toEmail,
        p_subject: emailSubject,
        p_body_preview: bodyText.slice(0, 280),
        p_allow_retry_failed: true,
        p_execution_token: null,
        p_operation_context: { to: toEmail },
        p_reply_token: null,
      });
      if (resvErr) {
        console.error("Failed reserving direct email dispatch:", resvErr);
        return json({ error: "Failed to reserve email dispatch" }, 500);
      }

      const resv = Array.isArray(resvRows) ? resvRows[0] : resvRows;
      if (resv?.outcome === "blocked_ambiguous") {
        return json({ error: "Previous send attempt had an ambiguous outcome and is held for review." }, 409);
      }
      if (resv?.outcome === "already_accepted") {
        return json({
          success: true,
          delivery_status: "accepted",
          provider: "sendgrid",
          idempotent_replay: true,
          message_id: resv.existing_message_id || null,
        });
      }
      if (resv?.outcome !== "reserved") {
        return json({ error: `Dispatch not reserved: ${resv?.outcome || "unknown"}` }, 409);
      }

      const activeDispatchId = resv.dispatch_id || dispatchLogId;

      const { data: company } = await serviceClient
        .from("company_profiles")
        .select("company_name, email")
        .eq("user_id", userId)
        .maybeSingle();

      const senderName = company?.company_name || "Constil";
      const sgPayload: Record<string, unknown> = {
        personalizations: [
          {
            to: [{ email: toEmail }],
            custom_args: {
              dispatch_log_id: activeDispatchId,
              user_id: userId,
              entity_type: "direct_email",
            },
          },
        ],
        from: { email: "support@constil.com", name: senderName },
        subject: emailSubject,
        content: [
          {
            type: "text/html",
            value: `<div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; line-height: 1.6; white-space: pre-wrap;">${stripDangerousHtml(bodyText)}</div>`,
          },
        ],
      };
      if (company?.email) sgPayload.reply_to = { email: company.email, name: senderName };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      let sgRes: Response;
      let sgText = "";
      try {
        sgRes = await fetch("https://api.sendgrid.com/v3/mail/send", {
          method: "POST",
          headers: { Authorization: `Bearer ${sendgridKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(sgPayload),
          signal: controller.signal,
        });
        sgText = await sgRes.text();
      } catch (fetchErr) {
        const reason = (fetchErr as Error)?.name === "AbortError"
          ? "SendGrid request timed out (15s)"
          : ((fetchErr as Error)?.message || "SendGrid transport error");
        await serviceClient.rpc("finalize_dispatch_log_atomic", {
          p_dispatch_id: activeDispatchId,
          p_status: "ambiguous",
          p_provider_message_id: null,
          p_error_message: reason,
          p_ambiguous: true,
        });
        return json({ error: reason, ambiguous_delivery: true }, 504);
      } finally {
        clearTimeout(timeoutId);
      }

      const outcome = classifyProviderOutcome({
        provider: "sendgrid",
        httpStatus: sgRes.status,
        responseBody: sgText,
        responseHeaders: { "x-message-id": sgRes.headers.get("x-message-id") || undefined },
      });

      const { error: finErr } = await serviceClient.rpc("finalize_dispatch_log_atomic", {
        p_dispatch_id: activeDispatchId,
        p_status: outcome.kind === "accepted" ? "accepted" : outcome.kind === "ambiguous" ? "ambiguous" : "failed",
        p_provider_message_id: outcome.messageId || null,
        p_error_message: outcome.kind === "accepted" ? null : (outcome.reason || "SendGrid send failed"),
        p_ambiguous: outcome.kind === "ambiguous",
      });
      if (finErr) {
        console.error("Failed finalizing direct email dispatch:", finErr);
        return json({ error: "Failed to finalize email dispatch log" }, 500);
      }

      if (outcome.kind !== "accepted") {
        return json({ error: outcome.reason || "SendGrid send failed" }, outcome.kind === "ambiguous" ? 504 : 502);
      }

      return json({ success: true, delivery_status: "accepted", provider: "sendgrid", message_id: outcome.messageId || null });
    }

    // === POST /followup-action (Fenced Pause / Resume / Cancel with strict user_id ownership & backlog lock) ===
    if (req.method === "POST" && path === "followup-action") {
      let body: any;
      try { body = await req.json(); } catch { return safeError("Invalid request body", 400); }

      const targetType = body.target_type === "invoice_reminder" ? "invoice_reminders" : "estimate_followups";
      const recordId = String(body.id || "").trim();
      const actionType = String(body.action || "").trim().toLowerCase();

      if (!isValidUUID(recordId) || !["pause", "resume", "cancel"].includes(actionType)) {
        return json({ error: "Invalid id or action (pause, resume, cancel)" }, 400);
      }

      const { data: updated, error: actErr } = await serviceClient.rpc("transition_automation_sequence_atomic", {
        p_target_type: targetType,
        p_id: recordId,
        p_user_id: userId,
        p_action: actionType,
        p_next_action_at: body.next_action_at || null,
      });

      if (actErr) {
        const msg = String(actErr.message || "");
        if (msg.includes("BACKLOG_QUARANTINED")) {
          return json(
            { error: "Historical backlog follow-up is quarantined pending owner review and cannot be resumed from the client." },
            403,
          );
        }
        if (msg.includes("ALREADY_TERMINAL")) {
          return json({ error: "Automation record is already in a terminal state (replied/cancelled/completed)." }, 409);
        }
        if (msg.includes("NOT_FOUND")) {
          return json({ error: "Automation record not found or forbidden" }, 404);
        }
        console.error("transition_automation_sequence_atomic error:", actErr);
        return json({ error: "Failed to update automation state" }, 500);
      }

      if (!updated) {
        return json({ error: "Automation record not found or forbidden" }, 404);
      }

      return json({ success: true, data: updated });
    }

    // === GET /email-stats (Real tenant email & automation statistics) ===
    if (req.method === "GET" && path === "email-stats") {
      const [invMails, estMails, dispatchAll, followupsAll, notificationsUnread] = await Promise.all([
        serviceClient.from("invoice_mails").select("id", { count: "exact", head: true }).eq("user_id", userId),
        serviceClient.from("estimate_mails").select("id", { count: "exact", head: true }).eq("user_id", userId),
        serviceClient.from("email_dispatch_logs").select("status, entity_type").eq("user_id", userId),
        serviceClient.from("estimate_followups").select("status").eq("user_id", userId),
        serviceClient.from("user_notifications").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("is_read", false),
      ]);

      const dispatchRows = dispatchAll.data || [];
      const followupRows = followupsAll.data || [];
      const followupEmailsCount = dispatchRows.filter((r: any) =>
        ["estimate_followup", "manual_followup"].includes(r.entity_type) &&
        ["accepted", "delivered"].includes(r.status)
      ).length;
      const invoiceReminderCount = dispatchRows.filter((r: any) =>
        r.entity_type === "invoice_reminder" && ["accepted", "delivered"].includes(r.status)
      ).length;
      const deliveredCount = dispatchRows.filter((r: any) => r.status === "delivered").length;
      const acceptedCount = dispatchRows.filter((r: any) => r.status === "accepted").length;
      const failedCount = dispatchRows.filter((r: any) => ["failed", "bounced"].includes(r.status)).length;

      return json({
        invoice_emails: (invMails.count || 0) + invoiceReminderCount,
        estimate_emails: (estMails.count || 0) + followupEmailsCount,
        followup_emails_sent: followupEmailsCount,
        active_followups: followupRows.filter((f: any) => ["pending", "scheduled", "processing", "sent", "day_2_sent"].includes(f.status)).length,
        replied_followups: followupRows.filter((f: any) => f.status === "replied").length,
        accepted_count: acceptedCount,
        delivered_count: deliveredCount,
        failed_count: failedCount,
        unread_notifications: notificationsUnread.count || 0,
      });
    }

    return safeError("Not found", 404);
  } catch (err) {
    console.error("[USER-API] Error:", (err as Error).message);
    return safeError("Something went wrong", 500);
  }
});
