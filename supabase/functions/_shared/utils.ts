// =============================================================
// Shared utilities for צייד טיסות Edge Functions
// =============================================================

// ---- Supabase / CORS ---------------------------------------------------------

export const SB_URL =
  Deno.env.get("SUPABASE_URL") ?? "https://stncskqjrmecjckxldvi.supabase.co";
// Publishable key is ok to embed — RLS + SECURITY DEFINER RPCs gate access.
export const SB_PUBLISHABLE =
  Deno.env.get("SB_PUBLISHABLE_KEY") ?? "sb_publishable_8MkxUO2bv-j-19qulr6Ong_UnVY915I";
// Service-role key — auto-injected by the Edge runtime. Functions run trusted
// server-side code, so they use this and stay unaffected by the RLS lockdown.
export const SB_SERVICE =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? SB_PUBLISHABLE;

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });

export const htmlResponse = (html: string, status = 200) =>
  new Response(html, {
    status,
    headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" },
  });

// ---- Airport names (Hebrew) --------------------------------------------------

export const AIRPORT_NAMES: Record<string, string> = {
  // Israel
  TLV: "תל אביב", ETH: "אילת", VDA: "אילת רמון",
  // UK / Ireland
  LHR: "לונדון", LGW: "לונדון", STN: "לונדון", LTN: "לונדון", LCY: "לונדון",
  MAN: "מנצ'סטר", EDI: "אדינבורו", DUB: "דבלין",
  // France / Belgium / Netherlands
  CDG: "פריז", ORY: "פריז", BVA: "פריז בובה", NCE: "ניס", LYS: "ליון", MRS: "מרסיי",
  AMS: "אמסטרדם", BRU: "בריסל", CRL: "בריסל שרלרואה",
  // Italy
  FCO: "רומא", CIA: "רומא צ'יאמפינו", MXP: "מילאנו", LIN: "מילאנו לינאטה",
  BGY: "מילאנו ברגמו", VCE: "ונציה", NAP: "נאפולי", BLQ: "בולוניה", FLR: "פירנצה",
  CTA: "קטניה", PMO: "פלרמו", BRI: "בארי",
  // Spain / Portugal
  BCN: "ברצלונה", MAD: "מדריד", AGP: "מלגה", VLC: "ולנסיה", IBZ: "איביזה",
  PMI: "מיורקה", LIS: "ליסבון", OPO: "פורטו",
  // Greece / Cyprus / Turkey / Egypt
  ATH: "אתונה", SKG: "סלוניקי", HER: "כרתים", CHQ: "חניה", RHO: "רודוס",
  JMK: "מיקונוס", JTR: "סנטוריני", CFU: "קורפו", ZTH: "זקינתוס", KGS: "קוס",
  LCA: "לרנקה", PFO: "פאפוס", IST: "איסטנבול", SAW: "איסטנבול סבחא", AYT: "אנטליה",
  EVN: "ירוואן", TBS: "טביליסי", BUS: "בטומי", KUT: "קוטאיסי", KIV: "קישינב", BTS: "ברטיסלבה", TIA: "טירנה", SKP: "סקופיה",
  ESB: "אנקרה", ADB: "איזמיר", DLM: "דאלמן", BJV: "בודרום",
  SSH: "שארם א-שייח", HRG: "הורגדה", CAI: "קהיר",
  // Germany / Austria / Switzerland
  BER: "ברלין", MUC: "מינכן", FRA: "פרנקפורט", DUS: "דיסלדורף", HAM: "המבורג",
  CGN: "קלן", STR: "שטוטגרט", VIE: "וינה", ZRH: "ציריך", GVA: "ז'נבה", BSL: "באזל",
  // Eastern Europe
  PRG: "פראג", BUD: "בודפשט", WAW: "ורשה", KRK: "קרקוב", GDN: "גדנסק",
  SOF: "סופיה", OTP: "בוקרשט", BEG: "בלגרד", ZAG: "זאגרב", LJU: "לובליאנה",
  TLL: "טלין", RIX: "ריגה", VNO: "וילנה", KIV: "קישינב",
  // Scandinavia
  CPH: "קופנהגן", OSL: "אוסלו", ARN: "סטוקהולם", GOT: "גטבורג", HEL: "הלסינקי", KEF: "ריקיאוויק",
  // Americas
  JFK: "ניו יורק", EWR: "ניו יורק נוארק", LGA: "ניו יורק לגווארדיה",
  LAX: "לוס אנג'לס", SFO: "סן פרנסיסקו", MIA: "מיאמי", FLL: "פורט לודרדייל",
  ORD: "שיקגו", BOS: "בוסטון", IAD: "וושינגטון", ATL: "אטלנטה", MCO: "אורלנדו",
  LAS: "לאס וגאס", SEA: "סיאטל", DFW: "דאלאס", IAH: "יוסטון", PHL: "פילדלפיה",
  YYZ: "טורונטו", YUL: "מונטריאול", YVR: "ונקובר",
  CUN: "קנקון", MEX: "מקסיקו סיטי", GRU: "סאו פאולו", EZE: "בואנוס איירס",
  // Middle East / Asia
  DXB: "דובאי", AUH: "אבו דאבי", DOH: "דוחא", AMM: "עמאן", BAH: "בחריין",
  RUH: "ריאד", JED: "ג'דה", KWI: "כווית", MCT: "מסקט",
  DEL: "ניו דלהי", BOM: "מומבאי", BLR: "בנגלור",
  BKK: "בנגקוק", DMK: "בנגקוק דון מואנג", HKT: "פוקט", USM: "קוסמוי", CNX: "צ'יאנג מאי",
  KUL: "קואלה לומפור", SIN: "סינגפור", CGK: "ג'קרטה", DPS: "באלי",
  HKG: "הונג קונג", PEK: "בייג'ינג", PVG: "שנגחאי", NRT: "טוקיו", HND: "טוקיו הנדה",
  ICN: "סיאול", KIX: "אוסקה", TPE: "טייפה", MNL: "מנילה",
  // Africa
  JNB: "יוהנסבורג", CPT: "קייפטאון", CMN: "קזבלנקה", RAK: "מרקש", TUN: "תוניס", NBO: "ניירובי",
  // Oceania
  SYD: "סידני", MEL: "מלבורן",
};

export const heCity = (iata: string): string =>
  AIRPORT_NAMES[iata] ? `${AIRPORT_NAMES[iata]} (${iata})` : iata;

export const tripLabel = (r: { is_one_way?: boolean }): string =>
  r.is_one_way ? "הלוך בלבד" : "הלוך ושוב";

// ---- Phone normalization (Israel-first, tolerant of int'l input) ------------

/**
 * Normalize a phone string into its canonical 9-or-10-digit Israeli format
 * starting with leading 0 (e.g. "0505180180").
 * Accepts: "0505180180", "+972505180180", "972 50-518-0180", "(05) 0518-0180".
 */
export function normalizeIsraeliPhone(input: string): string {
  if (!input) return "";
  // Strip everything except digits and leading +
  const digitsOnly = input.replace(/[^\d+]/g, "");
  let digits = digitsOnly.replace(/^\+/, "");
  // 972 country code → 0
  if (digits.startsWith("972")) digits = "0" + digits.slice(3);
  // Pure digits with no leading 0 but length 9 → assume Israeli mobile
  if (!digits.startsWith("0") && digits.length === 9) digits = "0" + digits;
  return digits;
}

/** Convert local Israeli phone to WhatsApp chatId ("972XXXXXXXXX@c.us"). */
export function toChatId(phone: string): string {
  const local = normalizeIsraeliPhone(phone);
  const intl = local.startsWith("0") ? "972" + local.slice(1) : local;
  return `${intl}@c.us`;
}

// ---- HTTP helpers ------------------------------------------------------------

/** fetch with hard timeout. Default 10s — tune per call site. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs = 10_000, ...rest } = init;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...rest, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Minimal exponential-backoff retry. Only retries network errors / 5xx / 429. */
export async function fetchRetry(
  url: string,
  init: RequestInit & { timeoutMs?: number; retries?: number } = {}
): Promise<Response> {
  const retries = init.retries ?? 1;
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetchWithTimeout(url, init);
      if (r.status >= 500 || r.status === 429) {
        if (i === retries) return r;
      } else {
        return r;
      }
    } catch (e) {
      lastErr = e;
      if (i === retries) throw e;
    }
    // backoff: 400ms, 800ms, ...
    await new Promise((res) => setTimeout(res, 400 * Math.pow(2, i)));
  }
  throw lastErr ?? new Error("fetchRetry: exhausted");
}

// ---- Send email via Resend ---------------------------------------------------
// Email is the active customer channel until the Meta WhatsApp templates are
// approved. Sends through Resend's HTTP API with flight-hunter's own key.

export type EmailSettings = {
  resend_api_key?: string;
  email_from?: string;       // e.g. noreply@flighthunter.co.il
  email_from_name?: string;  // e.g. צייד טיסות
};

export async function sendEmail(
  settings: EmailSettings,
  to: string,
  subject: string,
  html: string
): Promise<{ ok: boolean; error?: string }> {
  if (!settings.resend_api_key) return { ok: false, error: "resend not configured" };
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return { ok: false, error: "no/invalid recipient email" };
  const addr = settings.email_from || "noreply@flighthunter.co.il";
  const from = settings.email_from_name ? `${settings.email_from_name} <${addr}>` : addr;
  try {
    const r = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      timeoutMs: 12_000,
      headers: {
        Authorization: `Bearer ${settings.resend_api_key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: `resend ${r.status}: ${JSON.stringify(data?.message || data?.name || data)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// ---- Send WhatsApp via Meta Cloud API (INDEPENDENT channel) -----------------
// Flight-hunter sends on its OWN Meta System-User token, calling Graph directly.
// NO dependency on vaad1's `whatsapp` function. Shares only the Meta number asset
// (אות, +972 55-941-1878, WABA 129478240252416). Sender name stays "אות"; every
// body carries "צייד טיסות ✈️". See docs/step4-meta-comms-spec.md.

/** Local Israeli phone → bare international digits for Graph ("to"), e.g. 97255XXXXXXX. */
export function toIntlPhone(phone: string): string {
  const local = normalizeIsraeliPhone(phone);
  return local.startsWith("0") ? "972" + local.slice(1) : local;
}

type MetaSettings = {
  meta_token?: string;
  meta_phone_id?: string;
  meta_waba_id?: string;
  meta_api_version?: string;
};

/** True when the independent Meta channel is fully configured (token + phone id). */
export function metaReady(settings: MetaSettings): boolean {
  return !!(settings.meta_token && settings.meta_phone_id);
}

/** Low-level: POST one message to Graph with flight-hunter's own token. */
export async function sendViaMeta(
  settings: MetaSettings,
  to: string,
  payload: { template?: string; components?: unknown[]; text?: string }
): Promise<{ ok: boolean; error?: string; id?: string }> {
  if (!metaReady(settings)) return { ok: false, error: "meta not configured" };
  const ver = (settings.meta_api_version || "v27.0").trim();
  const url = `https://graph.facebook.com/${ver}/${settings.meta_phone_id}/messages`;
  const body = payload.template
    ? {
        messaging_product: "whatsapp",
        to: toIntlPhone(to),
        type: "template",
        template: {
          name: payload.template,
          language: { code: "he" },
          ...(payload.components && (payload.components as unknown[]).length
            ? { components: payload.components }
            : {}),
        },
      }
    : {
        messaging_product: "whatsapp",
        to: toIntlPhone(to),
        type: "text",
        text: { body: payload.text || "" },
      };
  try {
    const r = await fetchWithTimeout(url, {
      method: "POST",
      timeoutMs: 12_000,
      headers: {
        Authorization: `Bearer ${settings.meta_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, error: `meta ${r.status}: ${JSON.stringify(data?.error || data)}` };
    }
    return { ok: true, id: data?.messages?.[0]?.id };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

const clip = (s: string, n: number) => (s || "").replace(/\s+/g, " ").trim().slice(0, n);
const bodyParams = (...vals: string[]) => [
  { type: "body", parameters: vals.map((v) => ({ type: "text", text: v || "-" })) },
];

export type FlightMsgKind = "received" | "offer" | "full" | "notfound";

/** Map a funnel message to its approved Meta template + body components. */
export function flightTemplate(
  kind: FlightMsgKind,
  v: { name?: string; summary?: string; price?: string; payUrl?: string; details?: string }
): { template: string; components: unknown[] } {
  const name = clip(v.name || "", 60);
  switch (kind) {
    case "received":
      return { template: "flight_received", components: bodyParams(name, clip(v.summary || "", 250)) };
    case "offer":
      // Carries the SAME teaser the email shows (days-of-week, nights, direct,
      // price-per-passenger). Meta body params can't hold newlines, so clip()
      // flattens the teaser to one readable line.
      return {
        template: "flight_offer",
        components: bodyParams(name, clip(v.details || v.summary || "", 900), clip(v.payUrl || "", 300)),
      };
    case "full":
      return { template: "flight_full", components: bodyParams(name, clip(v.details || "", 1000)) };
    case "notfound":
      return { template: "flight_notfound", components: bodyParams(name, clip(v.summary || "", 250)) };
  }
}

// ---- Email templates (Hebrew, RTL, branded) ---------------------------------

const esc = (s: string) =>
  (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const nl2br = (s: string) => esc(s).replace(/\n/g, "<br>");

function emailWrap(bodyHtml: string): string {
  return (
    `<!DOCTYPE html><html dir="rtl" lang="he"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
    `<body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:24px 0;"><tr><td align="center">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06);">` +
    `<tr><td style="background:#0b5fff;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:bold;">✈️ צייד טיסות</td></tr>` +
    `<tr><td style="padding:28px;direction:rtl;text-align:right;color:#1a1a1a;font-size:16px;line-height:1.7;">${bodyHtml}</td></tr>` +
    `<tr><td style="padding:16px 28px;background:#f0f2f5;color:#888;font-size:12px;direction:rtl;text-align:right;line-height:1.6;">` +
    `הודעה זו נשלחה ע"י צייד טיסות ✈️<br>המחירים נכונים לרגע החיפוש ועשויים להשתנות · ההזמנה מתבצעת ישירות מול חברת התעופה או אתר ההזמנות</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

const quoteBox = (s: string) =>
  `<div style="background:#f4f6f8;border-right:3px solid #0b5fff;padding:12px 16px;margin:14px 0;border-radius:6px;color:#333;">${nl2br(s)}</div>`;

// Render the flight details/teaser text (which uses ✈️/🛫/🛬/💰/•/📌/💡 markers)
// as styled HTML: each ✈️ option becomes a bordered card, legs are bold with a
// muted times line, and the 💰 price is a green badge. Falls back gracefully for
// any plain line. Keeps the email readable instead of a wall of monospace text.
function detailsHtml(s: string): string {
  const lines = esc(s || "").split("\n");
  let html = "";
  let inCard = false;
  const closeCard = () => { if (inCard) { html += "</div>"; inCard = false; } };
  for (const raw of lines) {
    const txt = raw.trim();
    if (!txt) { html += `<div style="height:6px;"></div>`; continue; }
    if (txt.startsWith("✈️")) {
      closeCard();
      html += `<div style="margin:16px 0 0;padding:14px 16px;background:#f6f9ff;border:1px solid #e3ecff;border-radius:10px;">`;
      inCard = true;
      html += `<div style="font-weight:bold;font-size:17px;color:#0b5fff;margin-bottom:8px;">${txt}</div>`;
    } else if (txt.startsWith("🛫") || txt.startsWith("🛬")) {
      html += `<div style="margin:8px 0 2px;font-weight:600;color:#1a1a1a;">${txt}</div>`;
    } else if (txt.startsWith("המראה")) {
      html += `<div style="margin:0 0 2px;color:#555;font-size:14px;">🕐 ${txt}</div>`;
    } else if (txt.startsWith("💰")) {
      html += `<div style="margin:10px 0 2px;display:inline-block;background:#e9f8ef;color:#0a7d33;font-weight:bold;font-size:16px;padding:6px 12px;border-radius:8px;">${txt}</div>`;
    } else if (txt.startsWith("•")) {
      html += `<div style="margin:3px 0;padding-right:8px;color:#333;">${txt}</div>`;
    } else if (txt.startsWith("📌") || txt.startsWith("💡")) {
      closeCard();
      html += `<div style="margin:16px 0 4px;font-weight:600;color:#444;">${txt}</div>`;
    } else {
      html += `<div style="margin:2px 0;color:#333;line-height:1.7;">${txt}</div>`;
    }
  }
  closeCard();
  return html;
}

/** Map a funnel message to a branded HTML email (subject + body). */
export function flightEmail(
  kind: FlightMsgKind,
  v: { name?: string; summary?: string; price?: string; payUrl?: string; details?: string }
): { subject: string; html: string } {
  const name = esc((v.name || "").trim());
  switch (kind) {
    case "received":
      return {
        subject: "קיבלנו את הבקשה שלך — צייד טיסות ✈️",
        html: emailWrap(
          `<p>שלום ${name} 👋</p><p>קיבלנו את הבקשה שלך:</p>${quoteBox(v.summary || "הבקשה שלך")}` +
            `<p>אנחנו מתחילים לחפש עבורך את הטיסות הטובות ביותר, ונעדכן אותך בהקדם.</p>`
        ),
      };
    case "offer":
      return {
        subject: "מצאנו עבורך טיסות מתאימות — צייד טיסות ✈️",
        html: emailWrap(
          `<p>שלום ${name} 👋</p>` +
            `<div style="margin:14px 0;">${detailsHtml(v.details || "מצאנו עבורך טיסות מתאימות לבקשתך.")}</div>` +
            `<p style="text-align:center;margin:28px 0;"><a href="${esc(v.payUrl || "#")}" style="background:#0b5fff;color:#ffffff;text-decoration:none;padding:14px 34px;border-radius:8px;font-weight:bold;display:inline-block;">💳 לתשלום וקבלת הפרטים המלאים</a></p>` +
            `<p style="font-size:13px;color:#888;">אם הכפתור לא עובד, העתק/י את הקישור לדפדפן:<br>${esc(v.payUrl || "")}</p>`
        ),
      };
    case "full":
      return {
        subject: "התשלום התקבל — הפרטים המלאים שלך ✈️",
        html: emailWrap(
          `<p>שלום ${name} 🎉</p><p>התשלום התקבל, תודה רבה! הנה הפרטים המלאים:</p>` +
            `<div style="margin:14px 0;">${detailsHtml(v.details || "הפרטים המלאים יישלחו אליך בהקדם.")}</div>` +
            `<p>שאלות? פשוט השב/י למייל הזה 😊</p>`
        ),
      };
    case "notfound":
      return {
        subject: "לא נמצאו טיסות מתאימות — לא בוצע חיוב ✈️",
        html: emailWrap(
          `<p>שלום ${name} 🙏</p>` +
            `<p>סרקנו עבור הבקשה${v.summary ? ` "${esc(v.summary)}"` : ""} אך לא מצאנו כרגע טיסה מתאימה לתאריכים שביקשת.</p>` +
            `<p style="font-size:17px;"><strong>לא בוצע כל חיוב.</strong></p>` +
            `<p><strong>מה כדאי לנסות עכשיו:</strong></p>` +
            `<ul style="padding-right:18px;margin:8px 0;">` +
            `<li>תאריך אחר או חלון רחב יותר (גם יום-יומיים הבדל משנים מחיר)</li>` +
            `<li>יעד חלופי קרוב, אם יש גמישות</li>` +
            `<li>או — בחר/י <strong>"טיפול אישי"</strong> ונטפל בבקשה ידנית עד שנמצא פתרון</li>` +
            `</ul>` +
            `<p>פשוט שלח/י בקשה חדשה באתר, ונשמח לצוד עבורך 🎯</p>`
        ),
      };
  }
}

/**
 * Send a customer funnel message on the active channel.
 *   channel = "whatsapp"  → Meta Cloud template (only when templates are approved)
 *   channel = "email"     → branded Resend email (the default bridge channel)
 * If WhatsApp is selected but the send fails and an email is on file, the email
 * is used as a safety net so the customer still gets the message.
 */
export async function sendFlight(
  settings: MetaSettings & EmailSettings & { channel?: string },
  contact: { phone?: string; email?: string },
  kind: FlightMsgKind,
  vars: { name?: string; summary?: string; price?: string; payUrl?: string; details?: string }
): Promise<{ ok: boolean; error?: string; via: "whatsapp" | "email" }> {
  const channel = (settings.channel || "email").toLowerCase();

  if (channel === "whatsapp" && metaReady(settings) && contact.phone) {
    const { template, components } = flightTemplate(kind, vars);
    const r = await sendViaMeta(settings, contact.phone, { template, components });
    if (r.ok) return { ok: true, via: "whatsapp" };
    if (contact.email) {
      const { subject, html } = flightEmail(kind, vars);
      const e = await sendEmail(settings, contact.email, subject, html);
      return {
        ok: e.ok,
        error: e.ok ? undefined : `whatsapp failed (${r.error}); email failed (${e.error})`,
        via: "email",
      };
    }
    return { ok: false, error: r.error, via: "whatsapp" };
  }

  // Default: email channel.
  if (contact.email) {
    const { subject, html } = flightEmail(kind, vars);
    const e = await sendEmail(settings, contact.email, subject, html);
    return { ok: e.ok, error: e.error, via: "email" };
  }
  return { ok: false, error: "no email on file (and whatsapp channel unavailable)", via: "email" };
}

/** Send a freeform branded notice email — used for admin alerts and legacy paths. */
export async function sendNotice(
  settings: EmailSettings,
  to: string,
  subject: string,
  text: string
): Promise<{ ok: boolean; error?: string }> {
  return sendEmail(settings, to, subject, emailWrap(`<div>${nl2br(text)}</div>`));
}

// ---- Validation --------------------------------------------------------------

export const isValidIATA = (s: string): boolean => /^[A-Z]{3}$/.test(s || "");
export const isValidISODate = (s: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(Date.parse(s));
export const isFutureOrTodayDate = (s: string): boolean => {
  if (!isValidISODate(s)) return false;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return new Date(s).getTime() >= today.getTime();
};
export const isValidEmail = (s?: string): boolean =>
  !s || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

// ---- Logging -----------------------------------------------------------------

export function logInfo(stage: string, data: unknown = {}) {
  console.log(JSON.stringify({ level: "info", stage, ...(data as object), ts: new Date().toISOString() }));
}
export function logError(stage: string, err: unknown, data: unknown = {}) {
  console.error(
    JSON.stringify({
      level: "error",
      stage,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      ...(data as object),
      ts: new Date().toISOString(),
    })
  );
}
