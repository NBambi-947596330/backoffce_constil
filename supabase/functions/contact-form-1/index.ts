import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { firstName, lastName, email, phoneNumber, message, companyName } =
      await req.json();

    // Garantindo que campos obrigatórios no seu banco (NOT NULL) não sejam nulos
    const safeLastName = lastName || "";
    const safeMessage = message || "N/A";
    const safePhoneNumber = phoneNumber || "N/A";
    const safeCompanyName = companyName || null;

    const sendgridApiKey =
      Deno.env.get("SENDGRID_API_KEYnew") || Deno.env.get("SENDGRID_API_KEY");
    if (!sendgridApiKey) {
      console.error("Missing SendGrid API Key secret!");
      return new Response(JSON.stringify({ error: "Missing API Key" }), {
        status: 500,
        headers: corsHeaders,
      });
    }

    // 1. Insert into Supabase database
    // Usando a SERVICE_ROLE_KEY para ignorar o RLS e garantir a gravação
    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    const { error: dbError } = await supabaseAdmin
      .from("contact_messages")
      .insert([
        {
          first_name: firstName,
          last_name: safeLastName,
          email: email,
          phone_number: safePhoneNumber,
          message: safeMessage,
          company_name: safeCompanyName,
        },
      ]);

    // Se der erro no banco, paramos aqui e retornamos erro
    if (dbError) {
      console.error("Erro ao inserir no banco:", dbError);
      return new Response(
        JSON.stringify({
          error: "Falha ao salvar no banco de dados",
          details: dbError,
        }),
        { status: 500, headers: corsHeaders },
      );
    }

    // 2. Send email using SendGrid
    let emailResponse = null;

    const sgResponse = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sendgridApiKey}`,
      },
      body: JSON.stringify({
        personalizations: [
          {
            to: [{ email: "marketing@constil.com" }],
            subject: "New Contact Form Inquiry from Constil Website",
          },
        ],
        from: { email: "support@constil.com" },
        reply_to: { email: email },
        content: [
          {
            type: "text/html",
            value: `
              <p><strong>Full Name:</strong> ${firstName} ${safeLastName}</p>
              <p><strong>Company Name:</strong> ${safeCompanyName || "N/A"}</p>
              <p><strong>Email Address:</strong> ${email}</p>
              <p><strong>Phone Number:</strong> ${safePhoneNumber}</p>
              <p><strong>Message:</strong></p>
              <p>${safeMessage}</p>
            `,
          },
        ],
      }),
    });

    if (!sgResponse.ok) {
      const errText = await sgResponse.text();
      console.error("SendGrid failed with status:", sgResponse.status, errText);
      return new Response(JSON.stringify({ error: errText }), {
        status: sgResponse.status,
        headers: corsHeaders,
      });
    }

    if (sgResponse.status === 202) {
      emailResponse = { success: true };
    } else {
      console.error(
        "SendGrid returned non-202 success status:",
        sgResponse.status,
      );
      return new Response(
        JSON.stringify({ error: "Unexpected SendGrid status" }),
        { status: 500, headers: corsHeaders },
      );
    }

    return new Response(
      JSON.stringify({ success: true, email: emailResponse }),
      {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      },
    );
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 400,
    });
  }
});
