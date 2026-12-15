// =============================================================
// wa-flight-agent — conversational WhatsApp flight assistant.
//
// Shared-number model: the official "אות" Meta Cloud number has ONE
// inbound webhook (owned by the ועד1 app). That webhook detects a
// flight-intent message and dispatches it here as { from, text };
// we run the agent over the rolling conversation history and return
// { reply }. The caller sends the reply from the same number, so no
// Meta token lives in Flight Hunter. Sender stays "אות"; the reply
// body carries the "צייד טיסות ✈️" signature per the group convention.
//
// Auth: X-Dispatch-Key header must match settings.wa_dispatch_key.
// =============================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  SB_URL, SB_SERVICE, corsHeaders, jsonResponse,
  logInfo, logError,
} from "../_shared/utils.ts";
import { runFlightAgent, ChatTurn } from "../_shared/flight-agent.ts";

const SIGNATURE = "\n\n— צייד טיסות ✈️";
const MAX_TURNS_STORED = 12;        // rolling window of text turns
const CONTEXT_TTL_MS = 3 * 24 * 3600_000; // start fresh if last activity > 3 days
const FALLBACK =
  "סליחה, לא הצלחתי להשלים את החיפוש כרגע 🙏 אפשר לנסות שוב בעוד רגע, או לכתוב לי מוצא, יעד ותאריך משוער." + SIGNATURE;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method === "GET") return jsonResponse({ ok: true, service: "wa-flight-agent" });

  try {
    const sb = createClient(SB_URL, SB_SERVICE);
    const body = await req.json().catch(() => ({} as any));

    const { data: settingsData } = await sb.rpc("get_settings_json");
    const settings = settingsData || {};

    // Shared-secret gate (server-to-server dispatch from the ועד1 webhook)
    const dispatchKey = settings.wa_dispatch_key;
    if (dispatchKey && req.headers.get("x-dispatch-key") !== dispatchKey) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    const fromRaw = String(body.from || body.phone || "").trim();
    const text = String(body.text || body.message || "").trim();
    if (!fromRaw || !text) return jsonResponse({ error: "missing from/text" }, 400);

    // Key by the digits exactly as the caller (the "אות" webhook) sends them —
    // Meta delivers E.164 digits (e.g. 9725XXXXXXXX). Keeping the raw digits means
    // the dispatcher's own stickiness check (eq('phone', msg.from)) matches 1:1,
    // with no normalization needing to agree on both sides.
    const phone = fromRaw.replace(/[^0-9]/g, "") || fromRaw;

    // ---- Load (or start) the conversation ----
    let history: ChatTurn[] = [];
    if (!body.reset) {
      const { data: convo } = await sb
        .from("flight_wa_conversations")
        .select("history, updated_at")
        .eq("phone", phone)
        .maybeSingle();
      if (convo && convo.updated_at && Date.now() - new Date(convo.updated_at).getTime() < CONTEXT_TTL_MS) {
        history = Array.isArray(convo.history) ? convo.history : [];
      }
    }
    history.push({ role: "user", text });
    // keep the most recent window as context
    const windowed = history.slice(-MAX_TURNS_STORED);

    // ---- Run the agent ----
    const { reply, cheapest, error } = await runFlightAgent({
      claudeKey: settings.claude_key,
      serpKey: settings.serpapi_key,
      model: settings.vip_model || undefined,
      history: windowed,
      adults: 1,
    });

    const finalReply = (reply && reply.trim())
      ? reply.trim() + SIGNATURE
      : FALLBACK;

    // ---- Persist (store the clean user+assistant text turns) ----
    const toStore = [...windowed, { role: "assistant" as const, text: reply && reply.trim() ? reply.trim() : FALLBACK }]
      .slice(-MAX_TURNS_STORED);
    const { error: upErr } = await sb.from("flight_wa_conversations").upsert({
      phone,
      history: toStore,
      turns: toStore.length,
      updated_at: new Date().toISOString(),
    }, { onConflict: "phone" });
    if (upErr) logError("wa_agent.persist", upErr, { phone });

    logInfo("wa_agent.reply", { phone, cheapest, turns: toStore.length, had_error: !!error });

    return jsonResponse({ reply: finalReply, cheapest: cheapest ?? null, agent_error: error || null });
  } catch (err) {
    logError("wa_agent.outer", err);
    // Always hand the caller a sendable message so the customer isn't left hanging.
    return jsonResponse({ reply: FALLBACK, error: String(err) }, 200);
  }
});
