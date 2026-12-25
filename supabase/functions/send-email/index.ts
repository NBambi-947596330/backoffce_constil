import { serve } from "https://deno.land/std@0.168.0/http/server.ts"

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
}

serve(async (req) => {
  // CORS Preflight handles karein explicit status 200 ke sath (403 fix karne ke liye sabse zaroori)
  if (req.method === 'OPTIONS') {
    return new Response('ok', { 
      status: 200, 
      headers: CORS_HEADERS 
    })
  }

  try {
    const { toEmail } = await req.json()
    const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY')

    if (!SENDGRID_API_KEY) {
      return new Response(JSON.stringify({ error: 'SendGrid Key missing from Supabase Secrets' }), { 
        status: 500, 
        headers: CORS_HEADERS 
      })
    }

    const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SENDGRID_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: toEmail }] }],
        from: { email: 'hnhtechsolutions.ltd@gmail.com' }, 
        subject: 'Your Estimate Details',
        content: [{ type: 'text/plain', value: 'Please find your estimate details attached.' }],
      }),
    })

    if (!response.ok) {
      const sendgridError = await response.text();
      return new Response(JSON.stringify({ error: `SendGrid API Error: ${sendgridError}` }), { 
        status: response.status, 
        headers: CORS_HEADERS 
      })
    }

    return new Response(JSON.stringify({ success: true }), { status: 200, headers: CORS_HEADERS })
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: CORS_HEADERS })
  }
})