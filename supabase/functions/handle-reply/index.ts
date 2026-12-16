// =============================================================
// handle-reply — DISABLED.
//
// This was the Green API inbound-WhatsApp webhook. Green has been removed
// entirely from Flight Hunter. The active customer channel is email (Resend),
// switching to Meta WhatsApp templates once approved.
//
// Inbound WhatsApp replies are no longer handled here. If a Meta inbound
// webhook is set up in the future it will be a new handler with the Meta
// payload shape — not this one. This endpoint is kept as a harmless no-op so
// any stale webhook POST (e.g. a leftover Green config) returns 200 and does
// nothing, instead of erroring.
// =============================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve((req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  return new Response(
    JSON.stringify({ success: true, action: "ignored", reason: "handle-reply disabled (Green removed)" }),
    { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } },
  );
});
