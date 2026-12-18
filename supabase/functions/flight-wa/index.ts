// flight-wa — INDEPENDENT Meta Cloud management for צייד טיסות.
// Token enrollment (bot → function, never through chat), template registration,
// status, and a test send. Zero dependency on vaad1's `whatsapp` function; it
// only shares the Meta number asset (אות, WABA 129478240252416).
//
// Actions (POST JSON { action, ... }):
//   enroll        { code, token, app_secret? }  — one-time code writes the token to settings
//   sync-templates                              — register/refresh the flight_* templates (needs x-admin)
//   status                                      — config + template statuses (needs x-admin)
//   test-send     { to }                        — send flight_received sample (needs x-admin)
//
// verify_jwt = false (the Grok bot and admin call it server-to-server).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createHash } from "node:crypto";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

async function loadSettings(sb: any): Promise<Record<string, string>> {
  const { data } = await sb.from("settings").select("key,value");
  const out: Record<string, string> = {};
  for (const r of data || []) out[r.key] = r.value;
  return out;
}
async function setSetting(sb: any, key: string, value: string) {
  await sb.from("settings").upsert({ key, value }, { onConflict: "key" });
}

// ---- The flight templates (Hebrew, signed "צייד טיסות ✈️") ------------------
// Structural rules enforced: name [a-z0-9_], body <=1024, never ends with a
// placeholder, numbering starts at 1 with no gaps, no whitespace-only-adjacent
// placeholders, example count == placeholder count, no newline/tab in examples.
type Tpl = { name: string; category: string; body: string; example: string[] };
const TEMPLATES: Tpl[] = [
  {
    name: "flight_received",
    category: "UTILITY",
    body:
      "שלום {{1}} 👋\n" +
      "קיבלנו את הבקשה שלך בצייד טיסות ✈️:\n" +
      "\"{{2}}\"\n" +
      "מתחילים לחפש עבורך עכשיו, והתשובה תגיע לכאן בהקדם.\n" +
      "— צייד טיסות ✈️",
    example: ["דנה", "טיסה זולה לאתונה באמצע ינואר לארבעה ימים"],
  },
  {
    name: "flight_offer",
    category: "UTILITY",
    body:
      "שלום {{1}} 👋\n" +
      "מצאנו עבורך הצעה מתאימה:\n" +
      "{{2}}\n" +
      "לקבלת התאריכים המדויקים, חברת התעופה והשעות — יש להשלים תשלום על שירות האיתור בקישור המאובטח:\n" +
      "{{3}}\n" +
      "— צייד טיסות ✈️",
    example: [
      "דנה",
      "אתונה · הלוך יום ראשון, חזרה יום רביעי · 3 לילות · טיסה ישירה · כ-$180 לנוסע",
      "https://pay.sumit.co.il/xxxxxx",
    ],
  },
  {
    name: "flight_full",
    category: "UTILITY",
    body:
      "שלום {{1}} 🎉\n" +
      "התשלום התקבל, תודה! הנה הפרטים המלאים:\n" +
      "{{2}}\n" +
      "שאלות? אפשר להשיב כאן ונשמח לעזור.\n" +
      "— צייד טיסות ✈️",
    example: ["דנה", "אל על LY311 TLV 08:40 → ATH 11:05, ישיר, ₪520 הלוך-חזור"],
  },
  {
    name: "flight_notfound",
    category: "UTILITY",
    body:
      "שלום {{1}} 🙏\n" +
      "סרקנו עבור הבקשה \"{{2}}\" אך לא מצאנו כרגע הצעה מתאימה — לא בוצע חיוב.\n" +
      "אפשר לנסות להרחיב תאריכים, שעות או תקציב ולשלוח בקשה חדשה.\n" +
      "— צייד טיסות ✈️",
    example: ["דנה", "טיסה לאתונה בתקציב נמוך"],
  },
];

function graphBase(s: Record<string, string>) {
  return `https://graph.facebook.com/${(s.meta_api_version || "v27.0").trim()}`;
}

// Look up an existing template id by name (any status), so we can EDIT it
// instead of trying to create a duplicate (Meta rejects a repeated name).
async function findTemplateId(s: Record<string, string>, name: string): Promise<string | null> {
  const r = await fetch(
    `${graphBase(s)}/${s.meta_waba_id}/message_templates?fields=name,id,status&limit=200`,
    { headers: { Authorization: `Bearer ${s.meta_token}` } },
  );
  const d = await r.json().catch(() => ({}));
  const hit = Array.isArray(d.data) ? d.data.find((x: any) => x.name === name) : null;
  return hit?.id || null;
}

async function registerTemplate(s: Record<string, string>, t: Tpl) {
  const components = [{ type: "BODY", text: t.body, example: { body_text: [t.example] } }];
  const existingId = await findTemplateId(s, t.name);

  if (existingId) {
    // Edit in place: name/language/category are fixed on an approved template —
    // Meta rejects a category change — so send ONLY components. An approved
    // template re-enters review after an edit.
    const r = await fetch(`${graphBase(s)}/${existingId}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.meta_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ components }),
    });
    const data = await r.json().catch(() => ({}));
    return { name: t.name, mode: "edit", id: existingId, status: r.status, ok: r.ok, data };
  }

  const r = await fetch(`${graphBase(s)}/${s.meta_waba_id}/message_templates`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.meta_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: t.name, language: "he", category: t.category, components }),
  });
  const data = await r.json().catch(() => ({}));
  return { name: t.name, mode: "create", status: r.status, ok: r.ok, data };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const sb = createClient(SB_URL, SB_SERVICE);
  let body: any = {};
  try { body = await req.json(); } catch { /* */ }
  const action = body.action || "";

  // ---- enroll: one-time code writes the token (token never passes through chat) ----
  if (action === "enroll") {
    const code = String(body.code || "");
    const token = String(body.token || "");
    if (!code || !token) return json({ error: "code and token required" }, 400);
    const hash = createHash("sha256").update(code).digest("hex");
    const { data: row } = await sb.from("meta_enrollment").select("*").eq("code_hash", hash).maybeSingle();
    if (!row) return json({ error: "invalid code" }, 403);
    if (row.used_at) return json({ error: "code already used" }, 403);
    if (new Date(row.expires_at).getTime() < Date.now()) return json({ error: "code expired" }, 403);
    await setSetting(sb, "meta_token", token);
    if (body.app_secret) await setSetting(sb, "meta_app_secret", String(body.app_secret));
    await sb.from("meta_enrollment").update({ used_at: new Date().toISOString() }).eq("code_hash", hash);
    return json({ ok: true, stored: ["meta_token", ...(body.app_secret ? ["meta_app_secret"] : [])] });
  }

  // ---- admin-gated actions ----
  const s = await loadSettings(sb);
  const admin = req.headers.get("x-admin") || "";
  if (!s.admin_password || admin !== s.admin_password) return json({ error: "unauthorized" }, 401);

  if (action === "status") {
    let templates: unknown = "no token";
    if (s.meta_token && s.meta_waba_id) {
      const r = await fetch(
        `${graphBase(s)}/${s.meta_waba_id}/message_templates?fields=name,status,category&limit=200`,
        { headers: { Authorization: `Bearer ${s.meta_token}` } },
      );
      const d = await r.json().catch(() => ({}));
      templates = Array.isArray(d.data) ? d.data.filter((t: any) => String(t.name).startsWith("flight_")) : d;
    }
    return json({
      ok: true,
      config: {
        has_token: !!s.meta_token,
        phone_id: s.meta_phone_id || null,
        waba_id: s.meta_waba_id || null,
        api_version: s.meta_api_version || null,
        has_app_secret: !!s.meta_app_secret,
      },
      templates,
    });
  }

  if (action === "sync-templates") {
    if (!s.meta_token || !s.meta_waba_id) return json({ error: "token/waba not configured" }, 400);
    // Optional { only: ["flight_offer", ...] } to edit a subset — avoids
    // re-submitting unchanged templates (Meta caps edits per template).
    const only: string[] = Array.isArray(body.only) ? body.only : [];
    const list = only.length ? TEMPLATES.filter((t) => only.includes(t.name)) : TEMPLATES;
    const results = [];
    for (const t of list) results.push(await registerTemplate(s, t));
    return json({ ok: true, results });
  }

  if (action === "test-send") {
    if (!s.meta_token || !s.meta_phone_id) return json({ error: "token/phone not configured" }, 400);
    const to = String(body.to || s.admin_whatsapp || "");
    const intl = to.replace(/\D/g, "").replace(/^0/, "972");
    const r = await fetch(`${graphBase(s)}/${s.meta_phone_id}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.meta_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: intl,
        type: "template",
        template: {
          name: "flight_received",
          language: { code: "he" },
          components: [{ type: "body", parameters: [
            { type: "text", text: "בדיקה" },
            { type: "text", text: "הודעת בדיקה מצייד טיסות" },
          ] }],
        },
      }),
    });
    const d = await r.json().catch(() => ({}));
    return json({ ok: r.ok, status: r.status, data: d });
  }

  return json({ error: "unknown action" }, 400);
});
