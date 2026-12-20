// =============================================================
// search-flights — main Edge Function
// Handles: GET ?action=approve (admin approval), POST {id} (search)
// =============================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  SB_URL, SB_PUBLISHABLE, SB_SERVICE,
  corsHeaders, jsonResponse, htmlResponse,
  AIRPORT_NAMES, heCity, tripLabel,
  normalizeIsraeliPhone,
  fetchWithTimeout, fetchRetry, sendEmail, sendNotice, sendFlight,
  isValidIATA, isValidISODate, isFutureOrTodayDate, isValidEmail,
  logInfo, logError,
} from "../_shared/utils.ts";

// =============================================================
// Constants
// =============================================================

const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";
const MANAGED_AGENTS_DEADLINE_MS = 22_000; // hard cap to stay inside Edge CPU budget
const MANAGED_AGENTS_POLL_MS = 1_500;
const SERPAPI_TIMEOUT_MS = 15_000;
const SKYSCANNER_TIMEOUT_MS = 28_000; // measured 20-23s in production — 15s was silently killing the engine
const KIWI_TIMEOUT_MS = 15_000;

// VIP autonomous agent (free-text → Claude + search_flights tool → real answer)
// 2026-12-17: moved off claude-haiku-4-5-20251001 — it degenerated into a
// repeated-character loop on the full agent system prompt + tools (produced
// garbage "תתתת…" analysis, so every auto request fell through to not_found).
// claude-haiku-5-5 (current generation) handles the agentic tool loop cleanly.
// settings.vip_model still overrides this at runtime.
const VIP_AGENT_MODEL = "claude-haiku-5-5";
// Budget raised 2026-12-17: the browser fires search-flights fire-and-forget, so
// the customer's page never waits on this — the only ceiling is the Edge wall
// clock (far above 45s). A flexible window ("during September") now needs several
// date samples across the month, so the old 22s/4-search budget starved it and
// forced the useless messages-api fallback. See handleVip / runVipAgent.
// Supabase Edge wall-clock hard limit is 150s. The agent must finish searching
// AND the post-search work (SUMIT link + emails) well under that, so the deadline
// is kept conservative and the agent is told to batch its searches (many
// search_flights calls in ONE turn) instead of one slow turn per search.
const VIP_AGENT_DEADLINE_MS = 50_000;
const VIP_AGENT_MAX_TURNS = 8;
const VIP_AGENT_MAX_SEARCHES = 8; // hard cap on SerpApi calls per request (round-trip = 2 legs each)

// =============================================================
// SUMIT — payment link creation
// =============================================================

async function createPaymentLink(
  settings: any,
  request: any,
  priceOverride?: number
): Promise<{ url: string; price: number; error?: string }> {
  const isVip = request.type === "vip";
  const isAuto = request.type === "auto";
  const price = priceOverride ?? parseInt(
    isVip ? (settings.vip_price || "399") : (settings.service_price || "249")
  );

  if (!settings.sumit_company_id || !settings.sumit_api_key) {
    return { url: "", price, error: "sumit not configured" };
  }
  try {
    const itemName = isVip
      ? `צייד טיסות VIP - ${request.id.slice(0, 8)}`
      : `צייד טיסות - ${request.id.slice(0, 8)}`;
    const description = isVip
      ? `VIP — ${request.name}`
      : isAuto
      ? `צייד טיסות — ${request.name}`
      : `${request.from_iata} > ${request.to_iata}`;

    const reqBody = JSON.stringify({
      Credentials: {
        CompanyID: parseInt(settings.sumit_company_id),
        APIKey: settings.sumit_api_key,
      },
      Customer: {
        Name: request.name,
        Phone: normalizeIsraeliPhone(request.whatsapp),
        EmailAddress: request.email || "",
      },
      Items: [{
        Item: { Name: itemName, Price: price, Currency: "ILS" },
        Quantity: 1,
        UnitPrice: price,
        Description: description,
      }],
      VATIncluded: true,
      RedirectURL: `${SB_URL}/functions/v1/handle-payment?request_id=${request.id}`,
      ExternalIdentifier: request.id,
      MaximumPayments: 1,
      SendUpdateByEmailAddress: request.email || "",
      ExpirationHours: 48,
    });

    // SUMIT occasionally answers with an HTML error/maintenance page instead of
    // JSON (observed 2026-12-20: "<!DOCTYPE ..." → JSON parse crash, offer lost).
    // A single such hiccup must not silently drop the offer, so retry a few times,
    // parse the body defensively (read as text first), and surface the real body
    // snippet on failure instead of a bare SyntaxError.
    let lastErr = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 600 * attempt));
      let resp: Response;
      try {
        resp = await fetchWithTimeout("https://api.sumit.co.il/billing/payments/beginredirect/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
          },
          timeoutMs: 12_000,
          body: reqBody,
        });
      } catch (e) {
        lastErr = `network: ${String(e)}`;
        continue; // transient network error — retry
      }
      const raw = await resp.text().catch(() => "");
      let data: any = null;
      try { data = JSON.parse(raw); } catch { /* not JSON (e.g. an HTML page) */ }
      if (!data) {
        lastErr = `sumit non-JSON ${resp.status}: ${raw.replace(/\s+/g, " ").trim().slice(0, 160)}`;
        continue; // HTML/garbage body — transient, retry
      }
      if (data.Status && data.Status !== 0) {
        // Business error (bad credentials, rejected item…) — not retryable.
        return { url: "", price, error: `sumit status ${data.Status}: ${data.UserErrorMessage || "unknown"}` };
      }
      const url = data.RedirectURL || data.Data?.RedirectURL || "";
      if (!url) {
        lastErr = `sumit response missing url: ${JSON.stringify(data).slice(0, 160)}`;
        continue; // unexpected shape — retry
      }
      return { url, price };
    }
    logError("sumit.create", lastErr, { request_id: request.id });
    return { url: "", price, error: lastErr || "sumit: exhausted retries" };
  } catch (e) {
    logError("sumit.create", e, { request_id: request.id });
    return { url: "", price, error: String(e) };
  }
}

// =============================================================
// Cloudflare Turnstile — anti-bot verification (optional)
// =============================================================

/** Verify a Turnstile token server-side. Returns true only on a valid solve. */
async function verifyTurnstile(secret: string, token: string, ip?: string): Promise<boolean> {
  if (!token) return false;
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", token);
    if (ip) form.set("remoteip", ip);
    const r = await fetchWithTimeout("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeoutMs: 8_000,
      body: form.toString(),
    });
    const data = await r.json().catch(() => ({}));
    return data?.success === true;
  } catch {
    return false;
  }
}

// =============================================================
// Send teaser + payment link to customer (or auto-pay in test mode)
// =============================================================

async function sendTeaserWithPayment(sb: any, settings: any, request: any, teaser: string) {
  const isVip = request.type === "vip";
  const price = isVip ? (settings.vip_price || "399") : (settings.service_price || "249");
  const testMode = settings.test_mode === "true";

  const disclaimers =
    `\n\n⚠️ *שים לב:*\n` +
    `• המחירים נכונים לרגע החיפוש ועשויים להשתנות\n` +
    `• אנחנו מאתרים טיסות — ההזמנה מתבצעת ישירות מול חברת התעופה או אתר ההזמנות\n` +
    `• המחירים כוללים מס ועמלות ידועות אך עלולים להשתנות בעת ההזמנה\n` +
    `• כבודה, בחירת מושב ותוספות נוספות עשויים להיות בתשלום נפרד\n`;

  // ---- TEST MODE: send teaser, mark paid, trigger handle-payment ----
  if (testMode) {
    const msg =
      `שלום ${request.name} 👋\n\n` +
      teaser + disclaimers +
      `\n🧪 *מצב טסט* — תשלום אוטומטי\n_צייד טיסות ✈️_`;
    await sendNotice(settings, request.email, "בקשת צייד טיסות — מצב טסט ✈️", msg);

    await sb.from("requests").update({
      status: "paid",
      payment_id: "TEST_MODE",
      amount_paid: parseInt(price),
      paid_at: new Date().toISOString(),
    }).eq("id", request.id);

    try {
      await fetchWithTimeout(`${SB_URL}/functions/v1/handle-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SB_PUBLISHABLE}` },
        body: JSON.stringify({ request_id: request.id, payment_id: "TEST_MODE", amount: parseInt(price) }),
        timeoutMs: 30_000,
      });
    } catch (e) {
      logError("test_mode.handle_payment_trigger", e, { request_id: request.id });
    }
    return;
  }

  // ---- PRODUCTION: build payment link, send teaser+link ----
  const { url: paymentUrl, error: payErr } = await createPaymentLink(settings, request);
  let msg = `שלום ${request.name} 👋\n\n`;
  msg += teaser;
  msg += disclaimers;
  msg += `\n💳 *לתשלום ₪${price} וקבלת הפרטים המלאים:*\n`;
  if (paymentUrl) {
    msg += `${paymentUrl}\n`;
  } else {
    msg += `⚠️ לא הצלחנו ליצור קישור תשלום. צור קשר איתנו ונסדר ידנית.\n`;
  }
  msg += `\n_צייד טיסות ✈️_`;

  // Customer offer goes out on the active channel (email now, Meta "offer"
  // template once approved). The offer needs a payment link; if it could not be
  // built there is nothing to send — log it and let the admin follow up.
  let sendRes: { ok: boolean; error?: string };
  if (paymentUrl) {
    sendRes = await sendFlight(
      settings, { phone: request.whatsapp, email: request.email }, "offer",
      // The offer carries the SAME teaser as the email (days-of-week, nights,
      // direct, price-per-passenger) — identical content on both channels.
      { name: request.name, details: teaser, payUrl: paymentUrl },
    );
  } else {
    sendRes = { ok: false, error: "no payment link — offer not sent" };
  }
  if (sendRes.ok) {
    // Offer genuinely delivered — now it's legitimately awaiting payment.
    await sb.from("requests").update({
      status: "awaiting_payment",
      sent_at: new Date().toISOString(),
      admin_notes: null,
    }).eq("id", request.id);
    return;
  }

  // Send FAILED (no payment link, or the channel rejected the message). Do NOT
  // pretend it was sent — that strands the customer with nothing while the row
  // reads "awaiting_payment". Keep it recoverable instead.
  const errMsg = payErr ? `payment link: ${payErr}` : (sendRes.error || "offer send failed");
  logError("teaser.send", errMsg, { request_id: request.id });
  const attempts = (((request.ai_response && request.ai_response.send_attempts) as number) || 0) + 1;
  const nextAi = { ...(request.ai_response || {}), send_attempts: attempts };
  if (request.type === "auto" && attempts < 4) {
    // Auto requests can safely be rescheduled for the next sweep to retry.
    await sb.from("requests").update({
      status: "scheduled",
      offer_send_at: new Date(Date.now() + 3 * 60_000).toISOString(),
      sent_at: null,
      ai_response: nextAi,
      admin_notes: `offer send failed (attempt ${attempts}/3, retrying): ${errMsg}`,
    }).eq("id", request.id);
  } else {
    // Give up after the cap (or for non-auto, to avoid cross-type re-dispatch
    // loops): park for manual follow-up and alert the admin.
    await sb.from("requests").update({
      status: "send_failed",
      sent_at: null,
      ai_response: nextAi,
      admin_notes: `offer not sent — needs manual follow-up: ${errMsg}`,
    }).eq("id", request.id);
    if (settings.admin_email) await sendNotice(settings, settings.admin_email,
      "⚠️ צייד טיסות — ההצעה לא נשלחה ללקוח (נדרש טיפול)",
      `⚠️ *ההצעה לא נשלחה*\n👤 ${request.name} (${request.whatsapp})\n💵 מ-$${request.cheapest_found ?? "?"}\n📋 ${request.id}\n❌ ${errMsg}\n_צייד טיסות ✈️_`);
  }
}

// =============================================================
// Anthropic Managed Agents — VIP analysis (with Messages API fallback)
// =============================================================

// ---- VIP autonomous agent: searches flights itself and answers ----------
// Free-text request → Claude (with a real search_flights tool backed by
// SerpApi/Google Flights) → a concrete Hebrew answer with actual flights.
// This is the "Instinct model" on our own reliable engine.
const VIP_SEARCH_TOOL = {
  name: "search_flights",
  description:
    "חיפוש טיסות אמיתי דרך Google Flights. מקבל קודי IATA (3 אותיות) של שדות תעופה, תאריך יציאה (YYYY-MM-DD), ואופציונלית תאריך חזרה. מחזיר את הטיסות הזולות ביותר עם מחיר (USD), חברה, מספר עצירות ושעות. לטיסת הלוך-ושוב קרא פעם אחת לכל כיוון.",
  input_schema: {
    type: "object",
    properties: {
      from_iata: { type: "string", description: "IATA code of origin airport, e.g. TLV" },
      to_iata: { type: "string", description: "IATA code of destination airport, e.g. ATH" },
      date: { type: "string", description: "Departure date YYYY-MM-DD" },
    },
    required: ["from_iata", "to_iata", "date"],
  },
};

// ---- Round-trip option building (structured customer answer) ----------------
// A single priced leg the agent found. Kept per search so we can pair outbound
// and return legs into round-trip options deterministically, instead of trusting
// the model's free-text prose for the customer-facing numbers.
type Leg = { route: string; from: string; to: string; date: string; price: number; airline: string; stops: number; depart?: string; arrive?: string; flightNo?: string; layover?: string };
// One offer we present to the customer. Built from legs; the teaser hides the
// exact date + airline (that's the paid value), the full message reveals them.
type TripOption = {
  dest: string; oneWay: boolean; total: number;
  outDate: string; retDate?: string; outDow: string; retDow?: string;
  airlineOut: string; airlineRet?: string; stopsOut: number; stopsRet?: number;
  outDepart?: string; outArrive?: string; retDepart?: string; retArrive?: string;
  flightNoOut?: string; flightNoRet?: string;
  layoverOut?: string; layoverRet?: string;
};

const HE_DOW = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const dowHe = (date: string): string => {
  const d = new Date(date + "T00:00:00Z");
  return isNaN(d.getTime()) ? "" : HE_DOW[d.getUTCDay()];
};
const fmtDate = (date: string): string => {
  const d = new Date(date + "T00:00:00Z");
  return isNaN(d.getTime()) ? date : `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
};
const IATA_HE: Record<string, string> = {
  FCO: "רומא", CIA: "רומא", BUD: "בודפשט", ATH: "אתונה", LCA: "לרנקה", LHR: "לונדון",
  LGW: "לונדון", STN: "לונדון", CDG: "פריז", ORY: "פריז", BCN: "ברצלונה", MAD: "מדריד",
  JFK: "ניו יורק", EWR: "ניו יורק", AMS: "אמסטרדם", BER: "ברלין", PRG: "פראג", VIE: "וינה",
  MXP: "מילאנו", BGY: "מילאנו", TLV: "תל אביב", LIS: "ליסבון", OPO: "פורטו", KRK: "קרקוב",
};
const destHe = (iata: string): string => IATA_HE[iata] || AIRPORT_NAMES[iata] || iata;

// Pair outbound (origin→dest) and return (dest→origin) legs into the cheapest
// round-trip per destination/day-pair; fall back to a one-way option when no
// return leg was priced. Returns the 3 cheapest options.
function buildTripOptions(found: Leg[], lenHint?: { min: number; max: number }, wantRoundTrip = false): TripOption[] {
  if (!found.length) return [];
  // Enforce the requested trip length when known; otherwise cap at 14 nights so a
  // cheap outbound is never paired with a far-off cheap return (free-pairing bug).
  const loN = lenHint ? Math.max(1, lenHint.min) : 1;
  const hiN = lenHint ? Math.min(21, Math.max(loN, lenHint.max)) : 14;
  // Origin = the airport that appears most often as an endpoint (it's on every
  // outbound AND every return leg, so it dominates).
  const endpoint: Record<string, number> = {};
  for (const f of found) { endpoint[f.from] = (endpoint[f.from] || 0) + 1; endpoint[f.to] = (endpoint[f.to] || 0) + 1; }
  let origin = "TLV", best = -1;
  for (const [ap, c] of Object.entries(endpoint)) if (c > best) { best = c; origin = ap; }
  const outbound = found.filter((f) => f.from === origin);
  const ret = found.filter((f) => f.to === origin);
  const dests = [...new Set(outbound.map((f) => f.to))];
  const opts: TripOption[] = [];
  for (const dest of dests) {
    const outs = [...outbound.filter((f) => f.to === dest)].sort((a, b) => a.price - b.price);
    const rets = [...ret.filter((f) => f.from === dest)].sort((a, b) => a.price - b.price);
    let madeRoundTrip = false;
    if (rets.length) {
      for (const o of outs) {
        const od = Date.parse(o.date + "T00:00:00Z");
        let br: Leg | undefined;
        for (const r of rets) {
          const diff = (Date.parse(r.date + "T00:00:00Z") - od) / 86400000;
          if (diff >= loN && diff <= hiN && (!br || r.price < br.price)) br = r;
        }
        if (br) {
          madeRoundTrip = true;
          opts.push({
            dest, oneWay: false, total: o.price + br.price,
            outDate: o.date, retDate: br.date, outDow: dowHe(o.date), retDow: dowHe(br.date),
            airlineOut: o.airline, airlineRet: br.airline, stopsOut: o.stops, stopsRet: br.stops,
            outDepart: o.depart, outArrive: o.arrive, retDepart: br.depart, retArrive: br.arrive,
            flightNoOut: o.flightNo, flightNoRet: br.flightNo,
            layoverOut: o.layover, layoverRet: br.layover,
          });
        }
      }
    }
    // One-way fallback only when the customer did NOT ask for a round trip. Never
    // quote half a trip (and never solicit payment for it) when they wanted both legs.
    if (!madeRoundTrip && !wantRoundTrip && outs[0]) {
      const o = outs[0];
      opts.push({
        dest, oneWay: true, total: o.price, outDate: o.date, outDow: dowHe(o.date),
        airlineOut: o.airline, stopsOut: o.stops, outDepart: o.depart, outArrive: o.arrive,
        flightNoOut: o.flightNo, layoverOut: o.layover,
      });
    }
  }
  return finalizeOptions(opts);
}

const isDirectOpt = (o: TripOption) => o.oneWay ? o.stopsOut === 0 : (o.stopsOut === 0 && o.stopsRet === 0);

// Shared tail: dedup by exact trip (dest + dates, keep cheapest), drop one-way
// when any round-trip exists, then return up to 3 options — the cheapest first
// (recommended), and ALWAYS at least one direct option if one exists (even if
// pricier), then fill with the next cheapest distinct trips.
function finalizeOptions(opts: TripOption[]): TripOption[] {
  const seen = new Map<string, TripOption>();
  for (const o of opts.sort((a, b) => a.total - b.total)) {
    const k = `${o.dest}|${o.outDate}|${o.retDate || ""}`;
    if (!seen.has(k)) seen.set(k, o);
  }
  let all = [...seen.values()];
  // Never mix: a one-way option next to round-trips reads as the "cheapest" but is
  // only half a trip — misleading. Drop one-way whenever round-trips exist.
  if (all.some((o) => !o.oneWay)) all = all.filter((o) => !o.oneWay);
  all.sort((a, b) => a.total - b.total);
  const picked: TripOption[] = [];
  if (all.length) picked.push(all[0]); // cheapest = recommended
  // Guarantee a direct option is offered even if it costs more.
  if (!picked.some(isDirectOpt)) {
    const d = all.find(isDirectOpt);
    if (d) picked.push(d);
  }
  // Fill remaining slots with the next cheapest distinct trips.
  for (const o of all) {
    if (picked.length >= 3) break;
    if (!picked.includes(o)) picked.push(o);
  }
  // Display cheapest-first (the cheapest is the recommended one).
  return picked.sort((a, b) => a.total - b.total).slice(0, 3);
}

// Cheapest priced leg for a specific from→to on a specific date (or null).
function cheapestLeg(found: Leg[], from: string, to: string, date: string): Leg | null {
  let best: Leg | null = null;
  for (const f of found) if (f.from === from && f.to === to && f.date === date && (!best || f.price < best.price)) best = f;
  return best;
}

// Assemble a TripOption from an outbound leg and an optional return leg.
function optFromLegs(dest: string, o: Leg, r: Leg | null): TripOption {
  if (r) return {
    dest, oneWay: false, total: o.price + r.price,
    outDate: o.date, retDate: r.date, outDow: dowHe(o.date), retDow: dowHe(r.date),
    airlineOut: o.airline, airlineRet: r.airline, stopsOut: o.stops, stopsRet: r.stops,
    outDepart: o.depart, outArrive: o.arrive, retDepart: r.depart, retArrive: r.arrive,
    flightNoOut: o.flightNo, flightNoRet: r.flightNo,
    layoverOut: o.layover, layoverRet: r.layover,
  };
  return {
    dest, oneWay: true, total: o.price, outDate: o.date, outDow: dowHe(o.date),
    airlineOut: o.airline, stopsOut: o.stops, outDepart: o.depart, outArrive: o.arrive,
    flightNoOut: o.flightNo, layoverOut: o.layover,
  };
}

// Price from the flight search is the total for the whole party, so the label
// must say so (never "per person") to avoid wrong expectations after payment.
const priceLabel = (_pax: number): string => "מחיר משוער לנוסע";
// Flight-search prices are the total for the whole party; divide by party size so
// every number we show is per-passenger (what the customer asked us to always state).
const perPax = (total: number, pax: number): number => Math.round(total / Math.max(1, pax));

const nightsOf = (o: TripOption): number =>
  o.retDate ? Math.round((Date.parse(o.retDate + "T00:00:00Z") - Date.parse(o.outDate + "T00:00:00Z")) / 86400000) : 0;

// Pre-payment teaser: laid out like a real assistant's answer — a block per
// option, day-of-week + nights + estimated party price. No exact date / airline
// (that's the paid value), no service fee.
function buildTeaser(options: TripOption[], pax = 1, reqLine = ""): string {
  const L = ["א", "ב", "ג"];
  const single = options.length === 1;
  let s = reqLine ? `${reqLine}\n\n` : "";
  s += single
    ? `בדקנו וזו האפשרות הטובה ביותר שמצאנו (${priceLabel(pax)}):\n`
    : `בדקנו כמה תאריכים, והנה האפשרויות הטובות ביותר שמצאנו (${priceLabel(pax)}):\n`;
  options.forEach((o, i) => {
    const direct = o.oneWay ? o.stopsOut === 0 : (o.stopsOut === 0 && o.stopsRet === 0);
    s += single
      ? `\n✈️ ${destHe(o.dest)}\n`
      : `\n✈️ אפשרות ${L[i] || i + 1} — ${destHe(o.dest)}${i === 0 ? " (מומלץ)" : ""}\n`;
    if (o.oneWay) {
      s += `   • הלוך ביום ${o.outDow}\n   • ${direct ? "טיסה ישירה" : "עם עצירה"}\n   • כ-$${perPax(o.total, pax)} לנוסע (הלוך בלבד)\n`;
    } else {
      const n = nightsOf(o);
      s += `   • הלוך ביום ${o.outDow}, חזרה ביום ${o.retDow}${n ? ` (${n} לילות)` : ""}\n   • ${direct ? "טיסה ישירה בשני הכיוונים" : "כולל עצירה"}\n   • כ-$${perPax(o.total, pax)} לנוסע, הלוך-ושוב\n`;
    }
  });
  s += `\n📌 חשוב לדעת:\n`;
  s += `   • הנחנו יציאה מתל אביב (אם לא ציינת אחרת).\n`;
  s += `   • המחירים משוערים ומשתנים בזמן אמת.\n`;
  s += `\n💡 אחרי התשלום נשלח לך את כל הפרטים המדויקים: התאריכים המלאים, חברת התעופה, שעות הטיסה והכוונה להזמנה.`;
  return s;
}

// Post-payment full answer: exact dates, airline and times — the paid value.
function buildFull(options: TripOption[], pax = 1, reqLine = ""): string {
  const single = options.length === 1;
  let s = reqLine ? `${reqLine}\n\n` : "";
  s += single
    ? `הנה הפרטים המלאים של האפשרות שמצאנו (${priceLabel(pax)}):\n`
    : `הנה הפרטים המלאים של האפשרויות שמצאנו (${priceLabel(pax)}):\n`;
  options.forEach((o, i) => {
    s += single ? `\n✈️ ${destHe(o.dest)}\n` : `\n✈️ אפשרות ${i + 1} — ${destHe(o.dest)}\n`;
    const fnOut = o.flightNoOut ? ` · טיסה ${o.flightNoOut}` : "";
    const fnRet = o.flightNoRet ? ` · טיסה ${o.flightNoRet}` : "";
    const stopOut = o.stopsOut === 0 ? "ישיר" : (o.layoverOut || `${o.stopsOut} עצירות`);
    const stopRet = o.stopsRet === 0 ? "ישיר" : (o.layoverRet || `${o.stopsRet} עצירות`);
    const t = (v?: string) => { const m = String(v || "").match(/\d{1,2}:\d{2}/); return m ? m[0] : ""; };
    const legLine = (label: string, date: string, dow: string, dep?: string, arr?: string, airline?: string, fn?: string, stop?: string) => {
      const times = t(dep) && t(arr) ? `\n      המראה ${t(dep)} · נחיתה ${t(arr)}` : "";
      return `   ${label} ${fmtDate(date)} (${dow})${times}\n      ${airline}${fn} · ${stop}\n`;
    };
    if (o.oneWay) {
      s += legLine("🛫 הלוך", o.outDate, o.outDow, o.outDepart, o.outArrive, o.airlineOut, fnOut, stopOut);
      s += `   💰 כ-$${perPax(o.total, pax)} לנוסע (הלוך בלבד)\n`;
    } else {
      const n = nightsOf(o);
      s += legLine("🛫 הלוך", o.outDate, o.outDow, o.outDepart, o.outArrive, o.airlineOut, fnOut, stopOut);
      s += legLine("🛬 חזור", o.retDate!, o.retDow!, o.retDepart, o.retArrive, o.airlineRet, fnRet, stopRet);
      s += `   💰 ${n ? `${n} לילות · ` : ""}כ-$${perPax(o.total, pax)} לנוסע\n`;
    }
  });
  s += `\nהמחירים נכונים לרגע החיפוש ומשתנים בזמן אמת. ההזמנה מתבצעת ישירות מול חברת התעופה או אתר ההזמנות.\nרוצה שנעזור גם בהזמנה עצמה? פשוט השב/י למייל הזה 😊`;
  return s;
}

async function runVipAgent(
  settings: any,
  request: any,
  userPrompt: string,
  lenHint?: { min: number; max: number },
  wantRoundTrip = false,
  searchPax?: { adults: number; children: number }
): Promise<{ analysis: string; source: string; cheapest: number | null; options: TripOption[]; error?: string }> {
  if (!settings.claude_key || !settings.serpapi_key) {
    return { analysis: "", source: "", cheapest: null, options: [], error: "agent: missing claude_key or serpapi_key" };
  }

  const today = new Date().toISOString().slice(0, 10);
  const system =
    `אתה "צייד טיסות" — עוזר AI ישראלי שמוצא טיסות זולות ללקוחות VIP. היום ${today}.\n` +
    `אנחנו עוסקים אך ורק בטיסות (לא מלונות/רכב/חבילות).\n` +
    `הלקוח כותב בקשה חופשית בעברית. תהליך העבודה שלך:\n` +
    `1. הבן את הבקשה: מוצא, יעד(ים), תאריכים/חלון זמן, מספר נוסעים, העדפות. אם לא צוין מוצא — הנח תל אביב (TLV).\n` +
    `2. המר שמות ערים לקודי IATA בעצמך (אתונה=ATH, לונדון=LHR, רומא=FCO, בודפשט=BUD, פריז=CDG, ניו יורק=JFK וכו').\n` +
    `3. התאריך חייב להיות עתידי (אחרי ${today}). אם צוין חודש/תאריך בלי שנה והוא כבר עבר השנה — קח את אותו חודש בשנה הבאה. לעולם אל תחפש תאריך שכבר עבר.\n` +
    `4. *הלוך-ושוב כברירת מחדל:* אלא אם הלקוח ביקש כיוון אחד בלבד, חפש גם טיסת הלוך (מוצא→יעד) וגם טיסת חזור (יעד→מוצא). אם צוין משך שהייה ("3-4 ימים", "שבוע") — טיסת החזור צריכה להיות ~המשך הזה אחרי ההלוך (ל-"3-4 ימים" בחר חזור 3 או 4 ימים אחרי ההלוך).\n` +
    `5. *חלון זמן גמיש* ("במהלך ספטמבר", "בקיץ", "3-4 ימים בספטמבר") = אל תכווץ ליום בודד! לכל יעד דגום 2-3 זוגות של (הלוך, חזור) פרושים על פני החלון — למשל הלוך בתחילת החודש+חזור מתאים, והלוך באמצע/סוף+חזור מתאים. כך נוכל להציג ללקוח כמה אפשרויות מחיר. התאריך חייב להיות עתידי.\n` +
    `6. אם יש כמה יעדים ("רומא או בודפשט") — חפש הלוך-ושוב לכל אחד מהם ודרג לפי מחיר כולל.\n` +
    `6ב. חובה לקרוא לכלי search_flights לפני שאתה עונה — קריאה נפרדת לכל כיוון וכל תאריך. *חשוב למהירות: הוצא כמה קריאות search_flights יחד באותו תור (במקביל) במקום אחת-אחת* — תכנן מראש את כל החיפושים (הלוך+חזור לכל יעד ולכל זוג תאריכים) ושלח אותם בבת אחת. נהל תקציב: עדיף 2 יעדים × 2 זוגות הלוך-חזור (8 חיפושים) מאשר לבזבז הכל על יעד אחד.\n` +
    `7. אם חיפוש החזיר 0 תוצאות — זה לרוב רעש זמני של Google Flights, לא העדר טיסות. נסה יום סמוך (±2-3 ימים) באותו חלון לפני שאתה מסיק שאין טיסות. ודא גם שהתאריך עתידי ושקוד היעד תקין.\n` +
    `8. אם חסר מידע קריטי — הנח הנחה סבירה, בצע חיפוש, וציין בסוף מה הנחת וכדאי לאמת.\n\n` +
    `בסיום החזר תשובה סופית בעברית בפורמט הזה בדיוק (ללא markdown, ללא כוכביות). התחל ישירות במילה "סיכום:" — בלי שום הקדמה, פתיח או טקסט לפניה:\n\n` +
    `סיכום:\n[משפט אחד — מה מצאת]\n\n` +
    `המלצות טיסה:\n1. חברה | מחיר $ | ישירה/עצירות | שעות המראה→נחיתה\n2. ...\n3. ...\n\n` +
    `הערות:\n• [הנחות שהנחת, תאריכים שבחרת, מה כדאי לאמת]`;

  const messages: any[] = [{ role: "user", content: userPrompt }];
  const deadline = Date.now() + VIP_AGENT_DEADLINE_MS;
  let cheapest: number | null = null;
  let searches = 0;
  // Every flight the agent actually found, kept so a price is never lost even if
  // the agent runs out of time/turns before writing its final message. Used to
  // synthesize a real answer instead of falling through to the search-less
  // messages-api fallback (which always reports "not found").
  const found: Leg[] = [];
  const mkOpts = (): TripOption[] => buildTripOptions(found, lenHint, wantRoundTrip);
  const synth = (): string => {
    if (found.length === 0) return "";
    const byPrice = [...found].sort((a, b) => a.price - b.price).slice(0, 3);
    const dates = [...new Set(found.map((f) => f.date))].sort();
    let s = `סיכום:\nמצאנו טיסות מתאימות — החל מ-$${byPrice[0].price}.\n\nהמלצות טיסה:\n`;
    byPrice.forEach((f, i) => {
      s += `${i + 1}. ${f.airline} | $${f.price} | ${f.stops === 0 ? "ישירה" : f.stops + " עצירות"} | ${f.route} ${f.date}\n`;
    });
    s += `\nהערות:\n• בדקנו את התאריכים: ${dates.join(", ")}.\n• המחירים נכונים לרגע החיפוש ועשויים להשתנות.`;
    return s;
  };

  try {
    for (let turn = 0; turn < VIP_AGENT_MAX_TURNS; turn++) {
      if (Date.now() > deadline) {
        const a = synth();
        return a
          ? { analysis: a, source: "vip-agent", cheapest, options: mkOpts() }
          : { analysis: "", source: "", cheapest, options: mkOpts(), error: "agent: deadline before idle" };
      }

      const resp = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": settings.claude_key,
          "anthropic-version": "2023-06-01",
        },
        timeoutMs: 20_000,
        body: JSON.stringify({
          model: settings.vip_model || VIP_AGENT_MODEL,
          max_tokens: 1500,
          system,
          tools: [VIP_SEARCH_TOOL],
          messages,
        }),
      });
      const data = await resp.json();
      if (data.error) {
        return { analysis: "", source: "", cheapest, options: mkOpts(), error: `agent api: ${data.error.type || ""}: ${(data.error.message || "").slice(0, 200)}` };
      }

      messages.push({ role: "assistant", content: data.content });
      const toolUses = (data.content || []).filter((b: any) => b.type === "tool_use");

      if (toolUses.length === 0) {
        const text = (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
        if (text) return { analysis: text, source: "vip-agent", cheapest, options: mkOpts() };
        const a = synth();
        return a
          ? { analysis: a, source: "vip-agent", cheapest, options: mkOpts() }
          : { analysis: "", source: "", cheapest, options: mkOpts(), error: "agent: empty final message" };
      }

      const results: any[] = [];
      for (const tu of toolUses) {
        const inp = tu.input || {};
        let out: any;
        if (Date.now() > deadline) {
          out = { error: "time budget reached — stop searching and answer with what you already have" };
        } else if (searches >= VIP_AGENT_MAX_SEARCHES) {
          out = { error: "search budget exceeded — answer with what you already have" };
        } else if (!inp.from_iata || !inp.to_iata || !inp.date) {
          out = { error: "missing from_iata / to_iata / date" };
        } else {
          searches++;
          const legs = await searchSerpApi(
            settings,
            { adults: searchPax?.adults || request.adults || 1, children: searchPax?.children ?? request.children ?? 0 },
            String(inp.from_iata).toUpperCase(),
            String(inp.to_iata).toUpperCase(),
            inp.date
          );
          const flights = legs.slice(0, 6).map((f) => ({
            price_usd: f.price_usd,
            airline: f.airline,
            stops: f.stops,
            depart: f.departure_time,
            arrive: f.arrival_time,
            duration_min: f.duration_minutes,
          }));
          const top = flights[0]?.price_usd;
          if (typeof top === "number" && (cheapest === null || top < cheapest)) cheapest = top;
          const fromU = String(inp.from_iata).toUpperCase();
          const toU = String(inp.to_iata).toUpperCase();
          const route = `${fromU}→${toU}`;
          for (const f of legs.slice(0, 6)) {
            if (typeof f.price_usd === "number") {
              found.push({ route, from: fromU, to: toU, date: String(inp.date), price: f.price_usd, airline: f.airline, stops: f.stops, depart: f.departure_time, arrive: f.arrival_time, flightNo: flightNoOf(f), layover: layoverTextOf(f) });
            }
          }
          out = { count: flights.length, flights };
        }
        results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) });
      }
      messages.push({ role: "user", content: results });
    }
    {
      const a = synth();
      if (a) return { analysis: a, source: "vip-agent", cheapest, options: mkOpts() };
    }
    return { analysis: "", source: "", cheapest, options: mkOpts(), error: "agent: max turns reached" };
  } catch (e) {
    logError("vip_agent", e);
    return { analysis: "", source: "", cheapest, options: mkOpts(), error: `agent: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// Param extraction tool — the model's only job is to turn the free-text request
// into structured search params; the actual searching is done in code, in
// parallel, which is both far faster (no multi-turn tool loop) and guarantees
// round-trip coverage within the Edge time budget.
const PARAM_TOOL = {
  name: "set_params",
  description: "החזר את פרמטרי החיפוש שחולצו מבקשת הלקוח",
  input_schema: {
    type: "object",
    properties: {
      origin_iata: { type: "string", description: "קוד IATA של שדה המוצא; TLV אם לא צוין" },
      destinations: { type: "array", items: { type: "string" }, description: "קודי IATA של היעדים שהלקוח ציין (אחד או יותר)" },
      month: { type: "integer", description: "חודש היציאה 1-12" },
      year: { type: "integer", description: "שנת היציאה (4 ספרות)" },
      trip_days: { type: "integer", description: "משך השהייה בימים; ל-'3-4 ימים' החזר 4; 0 אם כיוון אחד/לא צוין" },
      trip_days_min: { type: "integer", description: "אורך טיול מינימלי בימים אם צוין טווח; ל-'3-4 ימים' החזר 3; אחרת שווה ל-trip_days" },
      trip_days_max: { type: "integer", description: "אורך טיול מקסימלי בימים אם צוין טווח; ל-'3-4 ימים' החזר 4; אחרת שווה ל-trip_days" },
      earliest_day: { type: "integer", description: "יום-בחודש מוקדם ביותר ליציאה אם צוין חלון ('שבוע ראשון'→1, 'שבוע שני'→8, 'סוף החודש'→20, 'אמצע'→10). 0 אם לא צוין" },
      latest_day: { type: "integer", description: "יום-בחודש מאוחר ביותר ליציאה אם צוין חלון ('שבוע ראשון'→7, 'שבוע שני'→14, 'תחילת החודש'→10). 0 אם לא צוין" },
      one_way: { type: "boolean", description: "true אם הלקוח ביקש כיוון אחד בלבד" },
      adults: { type: "integer", description: "מספר הנוסעים הבוגרים; 'זוג'=2; ברירת מחדל 1" },
      depart_dow: { type: "integer", description: "יום היציאה בשבוע אם צוין יום יחיד: ראשון=0, שני=1, שלישי=2, רביעי=3, חמישי=4, שישי=5, שבת=6. -1 אם לא צוין או אם צוינו כמה" },
      return_dow: { type: "integer", description: "יום החזרה בשבוע אם צוין יום יחיד (אותו קידוד: ראשון=0 ... שבת=6). -1 אם לא צוין או אם צוינו כמה" },
      depart_dows: { type: "array", items: { type: "integer" }, description: "אם צוינו כמה ימי-יציאה אפשריים ('ראשון או שני') החזר מערך הקודים, למשל [0,1]; אחרת מערך ריק" },
      return_dows: { type: "array", items: { type: "integer" }, description: "אם צוינו כמה ימי-חזרה אפשריים ('רביעי או חמישי') החזר מערך הקודים, למשל [3,4]; אחרת מערך ריק" },
      exact_depart_date: { type: "string", description: "תאריך יציאה מדויק בפורמט YYYY-MM-DD אם הלקוח נקב בתאריך; אחרת מחרוזת ריקה" },
      exact_return_date: { type: "string", description: "תאריך חזרה מדויק בפורמט YYYY-MM-DD אם צוין; אחרת מחרוזת ריקה" },
    },
    required: ["destinations", "month"],
  },
};

async function extractSearchParams(settings: any, notes: string): Promise<any | null> {
  if (!settings.claude_key) return null;
  const today = new Date().toISOString().slice(0, 10);
  const sys =
    `אתה מחלץ פרמטרים לחיפוש טיסות מתוך בקשה חופשית בעברית. היום ${today}.\n` +
    `- המר שמות ערים לקודי IATA (אתונה=ATH, לונדון=LHR, רומא=FCO, בודפשט=BUD, פריז=CDG, ברצלונה=BCN, פראג=PRG, וינה=VIE, אמסטרדם=AMS, מדריד=MAD, ליסבון=LIS, ניו יורק=JFK). אם לא צוין מוצא — TLV.\n` +
    `- month=1-12 מהחודש שהוזכר. year: אם לא צוין — אם אותו חודש כבר עבר השנה קח את השנה הבאה, אחרת את השנה הנוכחית. לעולם לא תאריך עבר.\n` +
    `- trip_days = משך השהייה (ל"3-4 ימים" קח 4, ל"שבוע" 7). אם הלקוח ביקש כיוון אחד או לא רלוונטי — one_way=true.\n` +
    `- אם צוין טווח אורך ("3 או 4 ימים", "הפרש 3-4 ימים") החזר trip_days_min=3, trip_days_max=4; אחרת שניהם = trip_days.\n` +
    `- אם צוין חלון בתוך החודש החזר earliest_day/latest_day (יום-בחודש): "שבוע ראשון"→1,7 · "שבוע שני"→8,14 · "שבוע אחרון"/"סוף החודש"→22,31 · "תחילת החודש"→1,10 · "אמצע החודש"→10,20. אחרת 0,0.\n` +
    `- אם צוין יום בשבוע ליציאה/חזרה (ראשון=0, שני=1, שלישי=2, רביעי=3, חמישי=4, שישי=5, שבת=6) החזר depart_dow/return_dow; אחרת -1. דוגמה: "יציאה בראשון חזרה ברביעי" → depart_dow=0, return_dow=3.\n` +
    `- אם צוינו כמה ימים אפשריים ("ראשון או שני", "רביעי או חמישי") החזר אותם במערכים depart_dows/return_dows (למשל [0,1] ו-[3,4]) והשאר depart_dow/return_dow=-1. ל"מחצית ראשונה של החודש" החזר earliest_day=1,latest_day=15; "מחצית שנייה"→16,31.\n` +
    `- אם הלקוח נקב בתאריך מדויק החזר exact_depart_date/exact_return_date בפורמט YYYY-MM-DD; אחרת מחרוזת ריקה.\n` +
    `- קרא תמיד ל-set_params.`;
  try {
    const resp = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": settings.claude_key, "anthropic-version": "2023-06-01" },
      timeoutMs: 15_000,
      body: JSON.stringify({
        model: settings.vip_model || VIP_AGENT_MODEL,
        max_tokens: 400,
        system: sys,
        tools: [PARAM_TOOL],
        tool_choice: { type: "tool", name: "set_params" },
        messages: [{ role: "user", content: notes }],
      }),
    });
    const data = await resp.json();
    if (data.error) return null;
    const tu = (data.content || []).find((b: any) => b.type === "tool_use");
    return tu?.input || null;
  } catch (e) {
    logError("extract_params", e);
    return null;
  }
}

// Run all outbound+return searches for the extracted params in parallel.
async function runStructuredSearch(
  settings: any,
  request: any,
  p: any
): Promise<{ options: TripOption[]; cheapest: number | null; found: Leg[]; pax: number; reqLine: string }> {
  const origin = String(p.origin_iata || "TLV").toUpperCase();
  const dests = [...new Set((p.destinations || []).map((d: any) => String(d).toUpperCase()))]
    .filter((d: any) => isValidIATA(d)).slice(0, 3) as string[];
  if (!dests.length) return { options: [], cheapest: null, found: [], pax: 1, reqLine: "" };

  const month = Math.min(12, Math.max(1, Number(p.month) || new Date().getUTCMonth() + 1));
  const oneWay = !!p.one_way;
  const tripDays = oneWay ? 0 : Math.min(21, Math.max(1, Number(p.trip_days) || 4));
  const pax = { adults: Number(p.adults) || request.adults || 1, children: request.children || 0 };
  const paxCount = pax.adults + pax.children;

  // Constraints the model extracted from the request: specific day-of-week and/or
  // exact dates. These MUST be honored — the whole point is to return what the
  // customer asked for, not a cheaper but different trip.
  const dowOf = (v: any) => { const n = Number(v); return (Number.isInteger(n) && n >= 0 && n <= 6) ? n : -1; };
  const outDowReq = dowOf(p.depart_dow);
  const retDowReq = dowOf(p.return_dow);
  // Multiple allowed weekdays ("ראשון או שני" → [0,1]). Merge the single + array
  // forms so either extraction shape works.
  const dowArr = (v: any) => Array.isArray(v) ? v.map(dowOf).filter((n: number) => n >= 0) : [];
  const outDows = [...new Set([...dowArr(p.depart_dows), ...(outDowReq >= 0 ? [outDowReq] : [])])];
  const retDows = [...new Set([...dowArr(p.return_dows), ...(retDowReq >= 0 ? [retDowReq] : [])])];
  const isDate = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
  const exactOut = isDate(p.exact_depart_date) ? String(p.exact_depart_date) : "";
  const exactRet = isDate(p.exact_return_date) ? String(p.exact_return_date) : "";
  const hasConstraint = !!exactOut || !!exactRet || outDowReq >= 0 || retDowReq >= 0;

  const pad = (n: number) => String(n).padStart(2, "0");
  const future = (ds: string) => { const t = Date.parse(ds + "T00:00:00Z"); return !isNaN(t) && t > Date.now(); };
  const addDays = (ds: string, n: number) => new Date(Date.parse(ds + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
  const dowOfDate = (ds: string) => new Date(ds + "T00:00:00Z").getUTCDay();

  let year = Number(p.year) || new Date().getUTCFullYear();
  // All future dates in (year, month) that fall on a given weekday.
  const dowDatesInMonth = (y: number, dw: number) => {
    const out: string[] = [];
    const last = new Date(Date.UTC(y, month, 0)).getUTCDate();
    for (let d = 1; d <= last; d++) { const ds = `${y}-${pad(month)}-${pad(d)}`; if (dowOfDate(ds) === dw && future(ds)) out.push(ds); }
    return out;
  };
  // Trip-length range in nights ("3-4 ימים" → 3..4), ENFORCED in pairing so we
  // never pair a cheap outbound with a far-off cheap return (the free-pairing bug).
  const tLenMax = oneWay ? 0 : Math.min(21, Math.max(1, Number(p.trip_days_max) || Number(p.trip_days) || 4));
  const tLenMin = oneWay ? 0 : Math.min(tLenMax, Math.max(1, Number(p.trip_days_min) || Number(p.trip_days) || tLenMax));

  // Optional in-month day window ("שבוע ראשון" → days 1..7). 0/absent = whole month.
  const winLo = Math.max(0, Math.min(31, Number(p.earliest_day) || 0));
  const winHi = Math.max(0, Math.min(31, Number(p.latest_day) || 0));
  const inWin = (ds: string) => { const d = Number(ds.slice(8, 10)); return (!winLo || d >= winLo) && (!winHi || d <= winHi); };

  // Up to 6 outbound candidates, honoring exact date / weekday / in-month window.
  const sampleWindow = (y: number): string[] => {
    const last = new Date(Date.UTC(y, month, 0)).getUTCDate();
    const lo = winLo ? Math.min(winLo, last) : 1;
    const hi = winHi ? Math.min(winHi, last) : last;
    const span = Math.max(0, hi - lo);
    const step = span <= 7 ? 1 : span <= 16 ? 3 : 7;
    const out: string[] = [];
    for (let d = lo; d <= hi && out.length < 6; d += step) { const ds = `${y}-${pad(month)}-${pad(d)}`; if (future(ds)) out.push(ds); }
    return out;
  };
  // All future dates in the month on ANY of the given weekdays, within the window.
  const dowDates = (y: number, dws: number[]) => {
    const out: string[] = [];
    for (const dw of dws) out.push(...dowDatesInMonth(y, dw));
    return [...new Set(out)].sort();
  };
  let outDates: string[];
  if (exactOut) outDates = [exactOut];
  else if (outDows.length) {
    const allDow = dowDates(year, outDows);
    let win = allDow.filter(inWin);
    // Narrow window (e.g. "ראשון, תחילת החודש") can leave a single candidate; if
    // that one SerpApi call times out we'd wrongly return nothing. Top up to 2 with
    // the nearest same-weekday dates just outside the window so one timeout can't
    // sink the whole result.
    if (win.length < 2) win = [...new Set([...win, ...allDow.filter((d) => !win.includes(d)).slice(0, 2 - win.length)])].sort();
    if (!win.length) { year += 1; win = dowDates(year, outDows); }
    outDates = win.slice(0, 6);
  }
  else { outDates = sampleWindow(year); if (!outDates.length) { year += 1; outDates = sampleWindow(year); } }
  if (!outDates.length) return { options: [], cheapest: null, found: [], pax: paxCount, reqLine: "" };

  // Return candidates for an outbound: exact date → each requested weekday (first
  // occurrence that is at least the minimum length away) → each length in [min..max].
  const returnsFor = (od: string): string[] => {
    if (oneWay) return [];
    if (exactRet) return [exactRet];
    if (retDows.length) {
      const rs = new Set<string>();
      // Only an explicitly requested minimum filters returns here — the weekday
      // pair itself defines the length (Sun→Wed = 3 nights), so don't apply the
      // length default (4) which would skip a valid shorter pair.
      const minGap = Math.max(1, Number(p.trip_days_min) || Number(p.trip_days) || 1);
      for (const dw of retDows) {
        // Take only the NEAREST occurrence of this weekday (within one week). If it
        // is shorter than the minimum, drop this pair — never jump to next week's
        // same weekday (that produced an absurd 9-night "Mon→Wed").
        for (let i = 1; i <= 7; i++) { const ds = addDays(od, i); if (dowOfDate(ds) === dw) { if (i >= minGap) rs.add(ds); break; } }
      }
      return rs.size ? [...rs] : [addDays(od, Math.max(minGap, tLenMax))];
    }
    const rs = new Set<string>();
    for (let L = tLenMin; L <= tLenMax; L++) rs.add(addDays(od, L));
    return [...rs];
  };

  // A one-line restatement of what we understood, so the answer reads like an
  // assistant that got the request (origin, destinations, days/dates, month).
  const MONTH_HE = ["", "ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];
  const destsHe = dests.map(destHe);
  const dowsHe = (dws: number[]) => dws.map((d) => HE_DOW[d]).join("/");
  const winTxt = (winLo || winHi) ? ` (בין ה-${winLo || 1} ל-${winHi || "סוף"} ב${MONTH_HE[month]})` : "";
  let window = "";
  if (exactOut) window = exactRet ? `, ${fmtDate(exactOut)}–${fmtDate(exactRet)}` : `, ב-${fmtDate(exactOut)}`;
  else if (outDows.length && retDows.length && !oneWay) window = `, הלוך ביום ${dowsHe(outDows)} וחזרה ביום ${dowsHe(retDows)}${winTxt}`;
  else if (outDows.length) window = `, הלוך ביום ${dowsHe(outDows)}${winTxt}`;
  else if (oneWay) window = " (כיוון אחד)";
  else {
    const lenTxt = tLenMin !== tLenMax ? `ל-${tLenMin}-${tLenMax} ימים` : `ל-${tLenMax} ימים`;
    window = `, ${lenTxt}${winTxt}`;
  }
  const reqLine =
    `עברנו על הבקשה שלך — ${paxCount > 1 ? `טיסה ל-${paxCount} נוסעים` : "טיסה"} ` +
    `ל${destsHe.length > 1 ? `-${destsHe.join(" או ")}` : destsHe[0]}${window}, ב${MONTH_HE[month]} ${year}.`;

  const found: Leg[] = [];
  const addLegs = async (from: string, to: string, date: string) => {
    try {
      const legs = await searchSerpApi(settings, pax, from, to, date);
      for (const f of legs.slice(0, 6)) {
        if (typeof f.price_usd === "number") {
          found.push({ route: `${from}→${to}`, from, to, date, price: f.price_usd, airline: f.airline, stops: f.stops, depart: f.departure_time, arrive: f.arrival_time, flightNo: flightNoOf(f), layover: layoverTextOf(f) });
        }
      }
    } catch (e) { logError("structured_search.leg", e, { from, to, date }); }
  };

  const retDates = new Set<string>();
  for (const od of outDates) for (const rd of returnsFor(od)) retDates.add(rd);

  const tasks: Promise<void>[] = [];
  for (const dest of dests) {
    for (const od of outDates) tasks.push(addLegs(origin, dest, od));
    if (!oneWay) for (const rd of retDates) tasks.push(addLegs(dest, origin, rd));
  }
  await Promise.all(tasks);

  let cheapest: number | null = null;
  for (const f of found) if (cheapest === null || f.price < cheapest) cheapest = f.price;

  // Always pair each outbound with ITS OWN return (out + requested length), so the
  // trip duration the customer asked for is preserved — never a cheap-outbound +
  // far-off-cheap-return mismatch (the old free-pairing bug).
  const opts: TripOption[] = [];
  for (const dest of dests) {
    for (const od of outDates) {
      const o = cheapestLeg(found, origin, dest, od);
      if (!o) continue;
      if (oneWay) { opts.push(optFromLegs(dest, o, null)); continue; }
      for (const rd of returnsFor(od)) {
        const r = cheapestLeg(found, dest, origin, rd);
        if (r) opts.push(optFromLegs(dest, o, r));
      }
    }
  }
  // Prefer options whose outbound is inside the requested in-month window. The
  // out-of-window dates we added for timeout-robustness are a fallback ONLY — never
  // let a cheaper out-of-window trip override the window the customer actually asked
  // for when an in-window trip exists.
  const inWinOpts = opts.filter((o) => inWin(o.outDate));
  const options = finalizeOptions(inWinOpts.length ? inWinOpts : opts);
  // Couldn't build a trip that matches what they asked → not-found (no charge)
  // rather than quoting a wrong trip.
  if (!options.length) cheapest = null;
  return { options, cheapest, found, pax: paxCount, reqLine };
}

async function runVipAnalysis(
  settings: any,
  userPrompt: string,
  request: any
): Promise<{ analysis: string; source: string; cheapest?: number | null; options?: TripOption[]; pax?: number; reqLine?: string; error?: string }> {
  let lastError: string | undefined;

  // ---- Primary: param extraction + parallel structured search ----
  // Fast and reliable: one model call to extract params, then all outbound+return
  // searches run concurrently in code and are assembled into round-trip options.
  let p: any = null;
  try {
    p = await extractSearchParams(settings, request.notes || userPrompt);
    if (p && (p.destinations || []).length) {
      const st = await runStructuredSearch(settings, request, p);
      if (st.options.length) {
        return { analysis: buildFull(st.options, st.pax, st.reqLine), source: "structured", cheapest: st.cheapest, options: st.options, pax: st.pax, reqLine: st.reqLine };
      }
      if (st.cheapest != null) {
        return { analysis: `סיכום:\nמצאנו טיסות מתאימות — החל מ-$${st.cheapest}.`, source: "structured", cheapest: st.cheapest, options: [], pax: st.pax, reqLine: st.reqLine };
      }
    }
  } catch (e) {
    logError("structured_primary", e);
  }

  // ---- Fallback: autonomous agent that drives the searches itself ----
  // Pass the requested trip-length (if we extracted one) so the agent's option
  // assembly enforces it too — no free-pairing into an absurd length.
  let lenHint: { min: number; max: number } | undefined;
  if (p && !p.one_way) {
    const mx = Math.min(21, Math.max(0, Number(p.trip_days_max) || Number(p.trip_days) || 0));
    if (mx) lenHint = { min: Math.min(mx, Math.max(1, Number(p.trip_days_min) || Number(p.trip_days) || mx)), max: mx };
  }
  // Round-trip requested? (free-text intent, not the form default). Pass the
  // extracted passenger count so the agent prices for the real party ("זוג"=2).
  const wantRT = !!(p && !p.one_way);
  const agentPax = { adults: Number(p?.adults) || request.adults || 1, children: request.children || 0 };
  const paxCount = agentPax.adults + agentPax.children;
  const agent = await runVipAgent(settings, request, userPrompt, lenHint, wantRT, agentPax);
  // When a round trip was asked for, only a real round-trip option counts. A
  // one-way-only result must become "not found" (no teaser, no charge) — never
  // quote half a trip. So drop any price that isn't backed by a round-trip option.
  const hasRT = agent.options.some((o) => !o.oneWay);
  const agentCheapest = (wantRT && !hasRT) ? null : agent.cheapest;
  // Structured round-trip options are the customer-facing source of truth when
  // present; agent.analysis (prose) is kept only for the admin/debug record.
  if (agent.options.length && (!wantRT || hasRT)) {
    return { analysis: agent.analysis, source: agent.source, cheapest: agent.cheapest, options: agent.options, pax: paxCount };
  }
  if (agent.analysis) return { analysis: agent.analysis, source: agent.source, cheapest: agentCheapest, options: [], pax: paxCount };
  // Backstop: the agent found real prices but produced no text — never discard a
  // real price by falling through to the search-less messages-api fallback.
  if (agentCheapest != null) {
    return {
      analysis: `סיכום:\nמצאנו טיסות מתאימות — החל מ-$${agentCheapest}.`,
      source: "vip-agent",
      cheapest: agentCheapest,
      options: [],
      pax: paxCount,
    };
  }
  lastError = agent.error;

  // ---- Legacy Managed Agents path (opt-in only) ----
  // The autonomous agent above replaced this as the primary. Running both on
  // every failure risks blowing the Edge time budget (each can poll ~22s), so
  // it's off unless explicitly enabled; the fast Messages-API call below is the
  // default graceful fallback.
  if (settings.vip_use_managed_fallback === "true" && settings.claude_key && settings.managed_agent_id && settings.managed_env_id) {
    try {
      const headers = {
        "Content-Type": "application/json",
        "x-api-key": settings.claude_key,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": MANAGED_AGENTS_BETA,
      };
      const sessResp = await fetchWithTimeout("https://api.anthropic.com/v1/sessions", {
        method: "POST", headers, timeoutMs: 10_000,
        body: JSON.stringify({ agent: settings.managed_agent_id, environment_id: settings.managed_env_id }),
      });
      const sessData = await sessResp.json();
      const sessionId = sessData.id;
      if (!sessionId) throw new Error(`no session id: ${JSON.stringify(sessData).slice(0, 200)}`);

      await fetchWithTimeout(`https://api.anthropic.com/v1/sessions/${sessionId}/events`, {
        method: "POST", headers, timeoutMs: 10_000,
        body: JSON.stringify({ events: [{ type: "user.message", content: [{ type: "text", text: userPrompt }] }] }),
      });

      const deadline = Date.now() + MANAGED_AGENTS_DEADLINE_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, MANAGED_AGENTS_POLL_MS));
        const ev = await fetchWithTimeout(`https://api.anthropic.com/v1/sessions/${sessionId}/events`, {
          headers, timeoutMs: 5_000,
        });
        const evData = await ev.json();
        const events = evData.data || [];
        // Surface session-level errors (e.g. billing) before declaring success
        const sessionErr = events.find((e: any) => e.type === "session.error");
        if (sessionErr) {
          lastError = `agent: ${sessionErr.error?.type || "error"}: ${(sessionErr.error?.message || "").slice(0, 200)}`;
          break;
        }
        const idle = events.some((e: any) => e.type === "session.status_idle");
        if (idle) {
          const stopEvt = [...events].reverse().find((e: any) => e.type === "session.status_idle");
          const stopReason = stopEvt?.stop_reason?.type || "";
          if (stopReason && stopReason !== "end_turn") {
            lastError = `agent stopped: ${stopReason}`;
          }
          const agentMsg = [...events].reverse().find((e: any) => e.type === "agent.message");
          if (agentMsg) {
            const text = (agentMsg.content || []).map((c: any) => c.text || "").join("\n").trim();
            if (text) return { analysis: text, source: "managed-agent" };
          }
          break;
        }
      }
      if (!lastError) lastError = "managed agents: timeout waiting for idle";
    } catch (e) {
      lastError = `managed agents: ${e instanceof Error ? e.message : String(e)}`;
      logError("managed_agents", e);
    }
  }

  // ---- Fallback: Messages API ----
  if (settings.claude_key) {
    try {
      const aiResp = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": settings.claude_key,
          "anthropic-version": "2023-06-01",
        },
        timeoutMs: 25_000,
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 1500,
          system: `אתה עוזר של שירות איתור טיסות ישראלי בשם "צייד טיסות". אנחנו עוסקים אך ורק בטיסות. לא מלונות, לא השכרת רכב, לא חבילות נופש — רק טיסות.\n\nענה בעברית בפורמט הבא בדיוק (ללא markdown):\n\nסיכום:\n[משפט אחד]\n\nפרטים שזוהו:\n• מוצא: ...\n• יעד: ...\n• תאריכים: ...\n• הלוך/הלוך ושוב: ...\n• נוסעים: ...\n• תקציב: ...\n• מחלקה: ...\n• העדפות: ...\n• הערות: ...\n\nמשימות לסוכן:\n1. ...\n2. ...\n\nמידע חסר (לברר עם הלקוח):\n• ...`,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
      const aiData = await aiResp.json();
      const text = aiData.content?.[0]?.text || "";
      if (text) return { analysis: text, source: "messages-api" };
      const apiErr = aiData.error;
      if (apiErr) {
        lastError = `messages api: ${apiErr.type || ""}: ${(apiErr.message || "").slice(0, 200)}`;
      } else {
        lastError = lastError || "messages api: empty response";
      }
      logError("messages_api.empty", new Error(lastError), { resp: JSON.stringify(aiData).slice(0, 300) });
    } catch (e) {
      lastError = `messages api: ${e instanceof Error ? e.message : String(e)}`;
      logError("messages_api", e);
    }
  }

  return {
    analysis: "⚠️ ניתוח AI לא זמין כרגע — סוכן אישי יחזור אליך.",
    source: "",
    error: lastError,
  };
}

// =============================================================
// Flight engines
// =============================================================

interface FlightResult {
  source: string;
  price_usd: number;
  airline: string;
  stops: number;
  duration_minutes: number;
  departure_time: string;
  arrival_time: string;
  departure_airport: string;
  arrival_airport: string;
  is_virtual_interline?: boolean;
  booking_token?: string | null;
  booking_url?: string | null;
  layovers?: any[];
  flights_detail?: any[];
}

// Join the per-segment flight numbers of a result into one label, e.g.
// "W6 2345" for a direct flight or "W6 2345 / W6 3312" for a connection.
// SerpApi's flight_number already includes the carrier code.
function flightNoOf(f: FlightResult): string {
  const nums = (f.flights_detail || []).map((s: any) => s?.flight_number).filter(Boolean);
  return nums.join(" / ");
}

// Human-readable layover summary for a leg, e.g. "עצירה 2ש׳ 15ד׳ בוינה".
// SerpApi layover duration is in minutes. Empty string for a direct flight.
function layoverTextOf(f: FlightResult): string {
  const lays = f.layovers || [];
  if (!lays.length) return "";
  const parts = lays.map((l: any) => {
    const mins = Number(l?.duration) || 0;
    const h = Math.floor(mins / 60), m = mins % 60;
    const dur = h ? `${h}ש׳${m ? ` ${m}ד׳` : ""}` : `${m}ד׳`;
    const where = l?.name || l?.id || "";
    return where ? `${dur} ב${where}` : dur;
  });
  return `עצירה ${parts.join(" + ")}`;
}

async function searchSerpApi(
  settings: any, request: any, from: string, to: string, date: string
): Promise<FlightResult[]> {
  if (!settings.serpapi_key) return [];
  // Google Flights (via SerpApi) intermittently returns "hasn't returned any
  // results for this query" for a date that actually has plenty of flights —
  // measured: TLV→BUD 2027-09-10 empty while 09-06/09-20 returned 10+ fares.
  // SerpApi caches by query, so a plain retry just replays the cached empty;
  // the retry forces a fresh fetch with no_cache=true. This protects every
  // flow (auto/beat/research/explore) from a transient false negative.
  const MAX_ATTEMPTS = 2;
  let out: FlightResult[] = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const attemptOut: FlightResult[] = [];
    try {
      const params = new URLSearchParams({
        engine: "google_flights",
        departure_id: from,
        arrival_id: to,
        outbound_date: date,
        type: "2", // one-way
        adults: String(request.adults || 1),
        children: String(request.children || 0),
        currency: "USD",
        api_key: settings.serpapi_key,
      });
      if (attempt > 0) params.set("no_cache", "true");
      const resp = await fetchWithTimeout(`https://serpapi.com/search.json?${params}`, {
        timeoutMs: SERPAPI_TIMEOUT_MS,
      });
      if (!resp.ok) {
        logError("serpapi.http", `${resp.status}`, { from, to, date, attempt });
        return out;
      }
      const data = await resp.json();
      const flights = [...(data.best_flights || []), ...(data.other_flights || [])];
      for (const flight of flights.slice(0, 6)) {
        const firstLeg = flight.flights?.[0];
        const lastLeg = flight.flights?.[flight.flights?.length - 1];
        const airline = firstLeg?.airline || "";
        if (!airline || airline === "Unknown") continue;
        const cls = (firstLeg?.travel_class || "").toLowerCase();
        if (cls.includes("business") || cls.includes("first") || cls.includes("premium")) continue;
        attemptOut.push({
          source: "Google Flights",
          price_usd: flight.price,
          airline,
          stops: flight.flights ? flight.flights.length - 1 : 0,
          duration_minutes: flight.total_duration,
          departure_time: firstLeg?.departure_airport?.time || "",
          arrival_time: lastLeg?.arrival_airport?.time || "",
          departure_airport: firstLeg?.departure_airport?.name || "",
          arrival_airport: lastLeg?.arrival_airport?.name || "",
          booking_token: flight.booking_token || null,
          layovers: flight.layovers || [],
          flights_detail: (flight.flights || []).map((f: any) => ({
            airline: f.airline,
            flight_number: f.flight_number,
            airplane: f.airplane,
            departure: f.departure_airport,
            arrival: f.arrival_airport,
            duration: f.duration,
            legroom: f.legroom,
          })),
        });
      }
    } catch (e) {
      logError("serpapi", e, { from, to, date, attempt });
    }
    out = attemptOut;
    if (out.length > 0) break; // got results — done
  }
  return out;
}

// True round-trip fare (Google type=1). Airlines often price RT packages
// well below the sum of two one-ways — measured 11% on TLV↔LHR — so for
// round-trip requests we fetch this in parallel and surface it when cheaper.
async function searchSerpApiRoundTrip(
  settings: any, request: any
): Promise<{ price: number; airline: string; stops: number } | null> {
  if (!settings.serpapi_key) return null;
  try {
    const params = new URLSearchParams({
      engine: "google_flights",
      departure_id: request.from_iata,
      arrival_id: request.to_iata,
      outbound_date: request.depart_date,
      return_date: request.return_date,
      type: "1", // round trip
      adults: String(request.adults || 1),
      children: String(request.children || 0),
      currency: "USD",
      api_key: settings.serpapi_key,
    });
    const resp = await fetchWithTimeout(`https://serpapi.com/search.json?${params}`, {
      timeoutMs: SERPAPI_TIMEOUT_MS,
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const flights = [...(data.best_flights || []), ...(data.other_flights || [])]
      .filter((f: any) => {
        const cls = (f.flights?.[0]?.travel_class || "").toLowerCase();
        return !cls.includes("business") && !cls.includes("first") && !cls.includes("premium");
      });
    const best = flights[0];
    if (!best?.price) return null;
    return {
      price: best.price,
      airline: best.flights?.[0]?.airline || "",
      stops: Math.max(0, (best.flights?.length || 1) - 1),
    };
  } catch (e) {
    logError("serpapi.roundtrip", e);
    return null;
  }
}

async function searchSkyscanner(
  settings: any, request: any, from: string, to: string, date: string
): Promise<FlightResult[]> {
  if (!settings.skyfare_key) return [];
  const out: FlightResult[] = [];
  try {
    const qs = new URLSearchParams({
      fromEntityId: from,
      toEntityId: to,
      departDate: date,
      adults: String(request.adults || 1),
      currency: "USD",
    }).toString();
    const resp = await fetchWithTimeout(
      `https://flights-sky.p.rapidapi.com/flights/search-one-way?${qs}`,
      {
        headers: {
          "X-RapidAPI-Key": settings.skyfare_key,
          "X-RapidAPI-Host": "flights-sky.p.rapidapi.com",
        },
        timeoutMs: SKYSCANNER_TIMEOUT_MS,
      }
    );
    if (!resp.ok) {
      logError("skyscanner.http", `${resp.status}`, { from, to, date });
      return out;
    }
    const data = await resp.json();
    const itineraries = data.data?.itineraries || [];
    for (const itin of itineraries.slice(0, 6)) {
      const firstLeg = itin.legs?.[0];
      if (!firstLeg) continue;
      const airline = firstLeg.carriers?.marketing?.[0]?.name || "";
      if (!airline || airline === "Unknown") continue;
      out.push({
        source: "Skyscanner",
        price_usd: Math.round(itin.price?.raw || 0),
        airline,
        stops: firstLeg.stopCount || 0,
        duration_minutes: firstLeg.durationInMinutes || 0,
        departure_time: firstLeg.departure || "",
        arrival_time: firstLeg.arrival || "",
        departure_airport: firstLeg.origin?.name || "",
        arrival_airport: firstLeg.destination?.name || "",
        booking_url: null,
        flights_detail: (firstLeg.segments || []).map((s: any) => ({
          airline: s.operatingCarrier?.name || firstLeg.carriers?.marketing?.[0]?.name,
          flight_number: s.flightNumber || "",
          departure: { id: s.origin?.flightPlaceId, name: s.origin?.name, time: s.departure },
          arrival: { id: s.destination?.flightPlaceId, name: s.destination?.name, time: s.arrival },
          duration: s.durationInMinutes,
        })),
      });
    }
  } catch (e) {
    logError("skyscanner", e, { from, to, date });
  }
  return out;
}

async function searchKiwi(
  settings: any, request: any, from: string, to: string, date: string
): Promise<FlightResult[]> {
  if (!settings.skyfare_key) return [];
  const out: FlightResult[] = [];
  try {
    const adults = String(request.adults || 1);
    const children = String(request.children || 0);
    const totalPax = (request.adults || 1) + (request.children || 0);
    const params: Record<string, string> = {
      source: `City:${from}`,
      destination: `City:${to}`,
      outboundDepartureDateStart: `${date}T00:00:00`,
      outboundDepartureDateEnd: `${date}T23:59:59`,
      currency: "usd",
      locale: "en",
      adults,
      children,
      infants: "0",
      handbags: "1",
      holdbags: "0",
      cabinClass: "ECONOMY",
      sortBy: "PRICE",
      sortOrder: "ASCENDING",
      limit: "10",
      transportTypes: "FLIGHT",
      enableSelfTransfer: "true",
      allowDifferentStationConnection: "true",
      allowOvernightStopover: "true",
      enableThrowAwayTicketing: "true",
      allowChangeInboundSource: "true",
      allowChangeInboundDestination: "true",
      applyMixedClasses: "true",
      allowReturnFromDifferentCity: "true",
    };
    const resp = await fetchWithTimeout(
      `https://kiwi-com-cheap-flights.p.rapidapi.com/one-way?${new URLSearchParams(params)}`,
      {
        headers: {
          "Content-Type": "application/json",
          "X-RapidAPI-Key": settings.skyfare_key,
          "X-RapidAPI-Host": "kiwi-com-cheap-flights.p.rapidapi.com",
        },
        timeoutMs: KIWI_TIMEOUT_MS,
      }
    );
    if (!resp.ok) {
      logError("kiwi.http", `${resp.status}`, { from, to, date });
      return out;
    }
    const data = await resp.json();
    const itineraries = data.itineraries || [];
    for (const itin of itineraries.slice(0, 6)) {
      const sectorObj = itin.sector || itin.outbound || {};
      const segs = sectorObj.sectorSegments || [];
      if (segs.length === 0) continue;
      const firstSeg = segs[0]?.segment || {};
      const lastSeg = segs[segs.length - 1]?.segment || firstSeg;
      const pricePerPerson = parseFloat(itin.price?.amount || "0");
      // When adults>1 some Kiwi responses already include the multiplier; fall back to
      // multiplying ourselves only when amount looks per-pax (heuristic: < $5k).
      const priceUsd = pricePerPerson < 5000 ? pricePerPerson * totalPax : pricePerPerson;
      const durationSec = sectorObj.duration || 0;

      const segAirlines = segs.map((ss: any) => ss.segment?.carrier?.name).filter(Boolean);
      const uniqueAirlines = [...new Set(segAirlines)];
      const isVI = uniqueAirlines.length > 1;
      const airline = isVI ? uniqueAirlines.join(" + ") : (firstSeg.carrier?.name || "");
      if (!airline) continue;

      out.push({
        source: "Kiwi.com",
        price_usd: Math.round(priceUsd),
        airline,
        is_virtual_interline: isVI,
        stops: Math.max(0, segs.length - 1),
        duration_minutes: Math.round(durationSec / 60),
        departure_time: firstSeg.source?.localTime || "",
        arrival_time: lastSeg.destination?.localTime || "",
        departure_airport: firstSeg.source?.station?.name || "",
        arrival_airport: lastSeg.destination?.station?.name || "",
        booking_url: null,
        flights_detail: segs.map((ss: any) => {
          const seg = ss.segment || {};
          return {
            airline: seg.carrier?.name || "",
            flight_number: `${seg.carrier?.code || ""}${seg.code || ""}`,
            departure: { id: seg.source?.station?.code, time: seg.source?.localTime },
            arrival: { id: seg.destination?.station?.code, time: seg.destination?.localTime },
            duration: Math.round((seg.duration || 0) / 60),
          };
        }),
      });
    }
  } catch (e) {
    logError("kiwi", e, { from, to, date });
  }
  return out;
}

// =============================================================
// Result processing
// =============================================================

function deduplicateAndSort(rawResults: FlightResult[]): FlightResult[] {
  const dedupMap = new Map<string, FlightResult>();
  for (const r of rawResults) {
    const durBucket = Math.round((r.duration_minutes || 0) / 15) * 15;
    const key = `${r.airline}|${r.stops}|${durBucket}`;
    const existing = dedupMap.get(key);
    if (!existing || r.price_usd < existing.price_usd) dedupMap.set(key, r);
  }
  const deduped = Array.from(dedupMap.values());
  deduped.sort((a, b) => {
    if (a.stops === 0 && b.stops > 0) return -1;
    if (a.stops > 0 && b.stops === 0) return 1;
    return (a.price_usd || 9999) - (b.price_usd || 9999);
  });
  // Only keep connections cheaper than cheapest direct, EXCEPT preserve Kiwi virtual interlines
  const cheapestDirectPrice = deduped.find((r) => r.stops === 0)?.price_usd;
  if (cheapestDirectPrice) {
    return deduped.filter((r) =>
      r.stops === 0 ||
      r.price_usd < cheapestDirectPrice ||
      r.is_virtual_interline === true
    );
  }
  return deduped;
}

const fmtDur = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;

function fmtFlight(r: FlightResult, idx: number): string {
  let line = `${idx}. *$${r.price_usd}* — ${r.airline}`;
  line += ` | ${r.stops === 0 ? "ישירה" : r.stops + " עצירות"}`;
  if (r.is_virtual_interline) line += ` 🔀 (חיבור עצמאי)`;
  if (r.duration_minutes) line += ` | ${fmtDur(r.duration_minutes)} שעות`;
  line += `\n`;
  if (r.departure_time) {
    const dep = r.departure_time?.slice?.(11, 16) || r.departure_time;
    const arr = r.arrival_time?.slice?.(11, 16) || r.arrival_time;
    line += `   🕐 ${dep}${arr ? " → " + arr : ""} | מקור: ${r.source}\n`;
  } else {
    line += `   מקור: ${r.source}\n`;
  }
  return line;
}

function buildDirectionSummary(deduped: FlightResult[], dirLabel: string, fromIata: string, toIata: string, date: string) {
  let admin = "", full = "", teaser = "";
  const directs = deduped.filter((r) => r.stops === 0);
  const conns = deduped.filter((r) => r.stops > 0);
  const top3 = directs.slice(0, 3);
  const cheapestConn = conns[0];
  const header = `\n✈️ *${dirLabel}: ${heCity(fromIata)} → ${heCity(toIata)}* (${date})\n\n`;

  // Admin
  admin += header;
  if (directs.length > 0) {
    admin += `🛫 *טיסות ישירות:*\n`;
    for (let i = 0; i < Math.min(5, directs.length); i++) admin += fmtFlight(directs[i], i + 1);
  }
  if (conns.length > 0) {
    admin += `\n🔗 *קונקשן (זול מישירה):*\n`;
    for (let i = 0; i < Math.min(3, conns.length); i++) {
      const r = conns[i];
      admin += fmtFlight(r, i + 1);
      if (r.flights_detail && r.flights_detail.length > 0) {
        for (let si = 0; si < r.flights_detail.length; si++) {
          const seg = r.flights_detail[si];
          admin += `     ${seg.airline} ${seg.flight_number || ""} | ${seg.departure?.id || ""} ${seg.departure?.time?.slice(11, 16) || ""} → ${seg.arrival?.id || ""} ${seg.arrival?.time?.slice(11, 16) || ""}`;
          if (seg.duration) admin += ` (${fmtDur(seg.duration)})`;
          admin += `\n`;
          if (si < r.flights_detail.length - 1) {
            const next = r.flights_detail[si + 1];
            const arrT = new Date(seg.arrival?.time || 0).getTime();
            const depT = new Date(next.departure?.time || 0).getTime();
            if (arrT && depT && depT > arrT) {
              const lay = Math.round((depT - arrT) / 60_000);
              admin += `     ⏳ המתנה: ${fmtDur(lay)} שעות\n`;
            }
          }
        }
      }
    }
  }
  if (deduped.length === 0) admin += `  ❌ לא נמצאו טיסות לכיוון זה\n`;

  // Full (post-payment)
  full += header;
  if (top3.length > 0) for (let i = 0; i < top3.length; i++) full += fmtFlight(top3[i], i + 1);
  if (cheapestConn) {
    const saving = top3.length > 0 ? top3[0].price_usd - cheapestConn.price_usd : 0;
    full += `\n💡 *קונקשן זול יותר: $${cheapestConn.price_usd}* — ${cheapestConn.airline}\n`;
    full += `   ${cheapestConn.stops} עצירות | ${fmtDur(cheapestConn.duration_minutes)} שעות`;
    if (saving > 0) full += ` | חיסכון $${saving} לעומת ישירה`;
    full += `\n   מקור: ${cheapestConn.source}\n`;
  }
  if (deduped.length === 0) full += `❌ לא נמצאו טיסות לכיוון זה\n`;

  // Teaser (pre-payment)
  teaser += `\n✈️ *${dirLabel}: ${heCity(fromIata)} → ${heCity(toIata)}* (${date})\n`;
  if (top3.length > 0) {
    teaser += `💰 מ-*$${top3[0].price_usd}* | ${directs.length} טיסות ישירות`;
    if (cheapestConn) teaser += ` + קונקשן מ-$${cheapestConn.price_usd}`;
    teaser += `\n`;
  } else if (cheapestConn) {
    teaser += `💰 מ-*$${cheapestConn.price_usd}* (קונקשן)\n`;
  } else {
    teaser += `❌ לא נמצאו טיסות\n`;
  }

  return { admin, full, teaser, cheapest: deduped[0]?.price_usd || null };
}

// =============================================================
// Sweep handler (GET ?action=sweep) — invoked by pg_cron every 15 min
// =============================================================

async function handleSweep(sb: any, settings: any): Promise<Response> {
  const results = { recovered: 0, expired: 0, reminded: 0, delivered: 0, vip_auto: 0, full_sent: 0 };
  const today = new Date().toISOString().slice(0, 10);

  // 1. Recover stuck "searching" rows older than 10 minutes
  const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data: stuck } = await sb.from("requests")
    .select("id").eq("status", "searching").lt("created_at", tenMinAgo);
  if (stuck && stuck.length > 0) {
    await sb.from("requests").update({
      status: "failed",
      admin_notes: "auto-recovered: stuck in searching >10min",
    }).in("id", stuck.map((r: any) => r.id));
    results.recovered = stuck.length;
    logInfo("sweep.recovered", { count: stuck.length });
  }

  // 2. Expire dead approval-pending requests: the departure date already
  //    passed, so approving them would send stale prices for a flight in
  //    the past. Never remind about these — close them out.
  //    VIP is excluded: its depart_date is a placeholder (form sets today);
  //    the real dates live in the free-text notes.
  const { data: dead } = await sb.from("requests")
    .select("id")
    .in("status", ["found", "awaiting_payment"])
    .neq("type", "vip")
    .lt("depart_date", today);
  if (dead && dead.length > 0) {
    await sb.from("requests").update({
      status: "failed",
      admin_notes: "auto-expired: depart date passed before approval/payment",
    }).in("id", dead.map((r: any) => r.id));
    results.expired = dead.length;
    logInfo("sweep.expired", { count: dead.length });
  }

  // 3. Remind admin about FRESH approval-pending requests (last 7 days,
  //    older than 1 hour). Re-remind at most once per 24h per request.
  const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const { data: pending } = await sb.from("requests")
    .select("id, name, whatsapp, type, from_iata, to_iata, depart_date, cheapest_found, created_at, reminded_at")
    .eq("status", "found")
    .lt("created_at", hourAgo)
    .gt("created_at", weekAgo)
    // VIP depart_date is a placeholder — include VIPs regardless of it
    .or(`depart_date.gte.${today},type.eq.vip`)
    .order("created_at", { ascending: true })
    .limit(10);

  const toRemind = (pending || []).filter((r: any) =>
    !r.reminded_at || r.reminded_at < dayAgo
  );

  if (toRemind.length > 0 && settings.admin_email) {
    const siteUrl = settings.site_url || "https://tmarchum.github.io/flight-hunter";
    let msg = `⏰ *תזכורת: ${toRemind.length} בקשות מחכות לאישורך!*\n\n`;
    for (const r of toRemind) {
      const age = Math.round((Date.now() - new Date(r.created_at).getTime()) / 3600_000);
      msg += r.type === "vip"
        ? `👑 VIP — ${r.name}`
        : r.type === "explore"
        ? `🌍 Explore מ-${heCity(r.from_iata)} — ${r.name}`
        : `✈️ ${heCity(r.from_iata)} → ${heCity(r.to_iata)} — ${r.name}`;
      if (r.cheapest_found) msg += ` (מ-$${r.cheapest_found})`;
      msg += ` — לפני ${age} שע'\n`;
    }
    msg += `\n📋 *לצפייה ואישור בדשבורד:*\n${siteUrl}/?page=admin\n`;
    msg += `\n_לקוחות מחכים — כל שעה שעוברת מורידה את הסיכוי לסגירה._\n_צייד טיסות ✈️_`;
    const sendRes = await sendNotice(settings, settings.admin_email, `⏰ ${toRemind.length} בקשות מחכות לאישור — צייד טיסות`, msg);
    if (sendRes.ok) {
      await sb.from("requests").update({ reminded_at: new Date().toISOString() })
        .in("id", toRemind.map((r: any) => r.id));
      results.reminded = toRemind.length;
      logInfo("sweep.reminded", { count: toRemind.length });
    }
  }

  const nowIso = new Date().toISOString();

  // 4. Deliver scheduled AUTO messages whose hold time (offer_send_at) elapsed.
  //    kind='offer' → teaser + fresh payment link; kind='notfound' → no charge.
  const { data: dueAuto } = await sb.from("requests")
    .select("*").eq("status", "scheduled").not("offer_send_at", "is", null)
    .lte("offer_send_at", nowIso).limit(20);
  for (const r of (dueAuto || [])) {
    const kind = (r.ai_response && r.ai_response.scheduled_kind) || "offer";
    try {
      if (kind === "notfound") {
        await sendFlight(settings, { phone: r.whatsapp, email: r.email }, "notfound",
          { name: r.name, summary: r.notes || "" });
        await sb.from("requests").update({ status: "not_found", sent_at: nowIso }).eq("id", r.id);
        if (settings.admin_email) await sendNotice(settings, settings.admin_email,
          "🔎 בקשה אוטומטית — ללא תוצאות (אין חיוב)",
          `🔎 *ללא תוצאות (אין חיוב)*\n👤 ${r.name} (${r.whatsapp})\n📝 ${r.notes || ""}\n📋 ${r.id}\n_צייד טיסות ✈️_`);
      } else {
        // sendTeaserWithPayment builds the fresh payment link and flips the row
        // to awaiting_payment (or paid, in test mode).
        await sendTeaserWithPayment(sb, settings, r, (r.ai_response && r.ai_response.customer_teaser) || "מצאנו עבורך הצעה מתאימה.");
        if (settings.admin_email) await sendNotice(settings, settings.admin_email,
          "🔎 בקשה אוטומטית — הצעה נשלחה ללקוח",
          `🔎 *טיזר+תשלום נשלחו ללקוח*\n👤 ${r.name} (${r.whatsapp})\n💵 מ-$${r.cheapest_found}\n📋 ${r.id}\n_צייד טיסות ✈️_`);
      }
      results.delivered += 1;
    } catch (e) {
      logError("sweep.deliver_auto", e, { request_id: r.id });
    }
  }

  // 5. VIP fallback: the SLA elapsed and Tomer hasn't acted → auto-send the
  //    stored offer (or a no-charge "not found" if nothing was found).
  const { data: dueVip } = await sb.from("requests")
    .select("*").eq("type", "vip").eq("status", "found").not("offer_send_at", "is", null)
    .lte("offer_send_at", nowIso).limit(10);
  for (const r of (dueVip || [])) {
    try {
      if (r.cheapest_found == null) {
        await sendFlight(settings, { phone: r.whatsapp, email: r.email }, "notfound",
          { name: r.name, summary: r.notes || "" });
        await sb.from("requests").update({ status: "not_found", sent_at: nowIso, admin_notes: "VIP SLA elapsed — no offer found" }).eq("id", r.id);
      } else {
        await sendTeaserWithPayment(sb, settings, r, (r.ai_response && r.ai_response.customer_teaser) || "סוכן אישי בדק את הבקשה שלך ואישר אותה.");
        if (settings.admin_email) await sendNotice(settings, settings.admin_email,
          "👑 VIP — נשלח אוטומטית אחרי ה-SLA",
          `👑 *VIP: לא טופל ידנית בזמן — נשלחה הצעה אוטומטית ללקוח*\n👤 ${r.name} (${r.whatsapp})\n💵 מ-$${r.cheapest_found}\n📋 ${r.id}\n_צייד טיסות ✈️_`);
      }
      results.vip_auto += 1;
    } catch (e) {
      logError("sweep.vip_auto", e, { request_id: r.id });
    }
  }

  // 6. Deliver full details held post-payment (full_send_at elapsed).
  const { data: dueFull } = await sb.from("requests")
    .select("*").eq("status", "paid").not("full_send_at", "is", null)
    .lte("full_send_at", nowIso).limit(20);
  for (const r of (dueFull || [])) {
    try {
      const full = (r.ai_response && r.ai_response.customer_full) || "הפרטים המלאים יישלחו אליך בנפרד בהקדם.";
      const sres = await sendFlight(settings, { phone: r.whatsapp, email: r.email }, "full",
        { name: r.name, details: full });
      if (sres.ok) {
        await sb.from("requests").update({ status: "sent", sent_at: nowIso }).eq("id", r.id);
        if (settings.admin_email) await sendNotice(settings, settings.admin_email,
          "✅ פרטים מלאים נשלחו ללקוח",
          `✅ *הפרטים המלאים נשלחו*\n👤 ${r.name} (${r.whatsapp})\n📋 ${r.id}\n_צייד טיסות ✈️_`);
        results.full_sent += 1;
      } else {
        logError("sweep.full_send", sres.error, { request_id: r.id });
      }
    } catch (e) {
      logError("sweep.full_send", e, { request_id: r.id });
    }
  }

  return jsonResponse({ success: true, ...results });
}

// =============================================================
// Admin approval handler (GET ?action=approve)
// =============================================================

async function handleApprove(sb: any, url: URL): Promise<Response> {
  const reqId = url.searchParams.get("request_id") || "";
  const confirmed = url.searchParams.get("confirm") === "yes";
  if (!reqId) return new Response("missing request_id", { status: 400, headers: corsHeaders });

  // Look up by full UUID, or by 8-char prefix (WhatsApp may break links at dashes in RTL)
  let r: any = null;
  if (reqId.length === 36) {
    const { data } = await sb.from("requests").select("*").eq("id", reqId).single();
    r = data;
  } else {
    const { data } = await sb.from("requests").select("*").order("created_at", { ascending: false }).limit(50);
    r = (data || []).find((row: any) => row.id?.startsWith(reqId));
  }
  if (!r) return jsonResponse({ error: "request not found" }, 404);

  if (r.status !== "found") {
    return htmlResponse(
      `<html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:40px">
        <h2>הבקשה כבר טופלה</h2><p>סטטוס: ${r.status}</p><p>בקשה: ${reqId.slice(0, 8)}</p>
      </body></html>`
    );
  }

  // Step 1: confirmation page (so WhatsApp link previews don't auto-trigger)
  if (!confirmed) {
    const confirmUrl = `${SB_URL}/functions/v1/search-flights?action=approve&request_id=${reqId}&confirm=yes`;
    const routeInfo = r.type === "vip"
      ? `<p><b>סוג:</b> 👑 VIP</p><p><b>בקשה:</b> ${(r.notes || "").slice(0, 200)}</p>`
      : r.type === "explore"
      ? `<p><b>סוג:</b> 🌍 Explore — לאן שהכי זול</p><p><b>מ:</b> ${r.from_iata}</p><p><b>תאריך:</b> ${r.depart_date} | המראה ${r.depart_time_from || "?"}–${r.depart_time_to || "?"}</p>`
      : `<p><b>מסלול:</b> ${r.from_iata} → ${r.to_iata}</p><p><b>תאריך:</b> ${r.depart_date}${r.return_date ? " — " + r.return_date : ""}</p>`;
    return htmlResponse(
      `<html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0a0a0f;color:#f0f0f5">
        <h2>✈️ צייד טיסות — אישור בקשה</h2>
        <p><b>לקוח:</b> ${r.name} (${r.whatsapp})</p>
        ${routeInfo}
        <br>
        <a href="${confirmUrl}" style="background:#22c55e;color:white;padding:15px 40px;border-radius:8px;text-decoration:none;font-size:18px">✅ אשר ושלח ללקוח</a>
        <br><br><p style="color:#888">לחץ על הכפתור לאישור</p>
      </body></html>`
    );
  }

  // Step 2: actually approve
  const { data: sData } = await sb.rpc("get_settings_json");
  const s = sData || {};
  const aiResp = r.ai_response || {};
  {
    const teaser = aiResp.customer_teaser || "מצאנו תוצאות מעולות!";
    await sendTeaserWithPayment(sb, s, r, teaser);
  }

  return htmlResponse(
    `<html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:40px;background:#0a0a0f;color:#f0f0f5">
      <h2>✅ הבקשה אושרה!</h2>
      <p>ההצעה נשלחה ללקוח <b>${r.name}</b>.</p>
      <p>בקשה: ${reqId.slice(0, 8)}</p>
    </body></html>`
  );
}

// =============================================================
// Request validation
// =============================================================

function validateRequest(r: any, isVip: boolean): string | null {
  if (!r.name || r.name.length < 2) return "name required";
  if (!r.whatsapp || normalizeIsraeliPhone(r.whatsapp).length < 9) return "valid whatsapp required";
  if (!isValidEmail(r.email)) return "invalid email";
  if (isVip) return null; // VIP is free-text — skip route validation
  if (r.type === "explore") {
    // No destination; validate origin, date, and the departure-time window
    if (!isValidIATA(r.from_iata)) return "invalid from_iata";
    if (!isValidISODate(r.depart_date)) return "invalid depart_date";
    if (!isFutureOrTodayDate(r.depart_date)) return "depart_date must be today or future";
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (r.depart_time_from && !hhmm.test(r.depart_time_from)) return "invalid depart_time_from";
    if (r.depart_time_to && !hhmm.test(r.depart_time_to)) return "invalid depart_time_to";
    return null;
  }
  if (!isValidIATA(r.from_iata)) return "invalid from_iata";
  if (!isValidIATA(r.to_iata)) return "invalid to_iata";
  if (r.from_iata === r.to_iata) return "from and to must differ";
  if (!isValidISODate(r.depart_date)) return "invalid depart_date";
  if (!isFutureOrTodayDate(r.depart_date)) return "depart_date must be today or future";
  if (r.return_date && !isValidISODate(r.return_date)) return "invalid return_date";
  if (r.return_date && new Date(r.return_date) < new Date(r.depart_date)) return "return_date before depart_date";
  if ((r.adults || 1) < 1 || (r.adults || 1) > 9) return "adults must be 1-9";
  if ((r.children || 0) < 0 || (r.children || 0) > 9) return "children must be 0-9";
  return null;
}

// =============================================================
// Explore flow — "cheapest anywhere" from a fixed origin, filtered
// by a departure-time window. Two stages:
//   1. Skyscanner "everywhere" → candidate destinations (indicative)
//   2. Real SerpApi search per top candidate → actual bookable price
//      within the requested departure window (indicative prices are
//      cheapest-anytime and wildly understate a specific date/time).
// =============================================================

interface ExploreResult {
  code: string;
  city: string;
  price: number;
  airline: string;
  depart: string; // HH:MM
  arrive: string; // HH:MM
  stops: number;
}

// Stage 1: candidate destinations (country/city level, indicative price)
async function exploreCandidates(
  settings: any, from: string, date: string
): Promise<{ code: string; city: string; indicative: number }[]> {
  if (!settings.skyfare_key) return [];
  try {
    const qs = new URLSearchParams({
      fromEntityId: from, departDate: date, adults: "1", currency: "USD",
    });
    const r = await fetchWithTimeout(
      `https://flights-sky.p.rapidapi.com/flights/search-everywhere?${qs}`,
      {
        headers: {
          "X-RapidAPI-Key": settings.skyfare_key,
          "X-RapidAPI-Host": "flights-sky.p.rapidapi.com",
        },
        timeoutMs: 20_000,
      }
    );
    if (!r.ok) { logError("explore.everywhere.http", `${r.status}`); return []; }
    const d = await r.json();
    const arr = d.data?.everywhereDestination?.results || [];
    return arr
      .filter((x: any) => x.type === "LOCATION" && x.content?.flightQuotes?.cheapest)
      .map((x: any) => ({
        code: x.content.location.skyCode,
        city: x.content.location.name,
        indicative: x.content.flightQuotes.cheapest.rawPrice,
      }))
      .sort((a: any, b: any) => a.indicative - b.indicative);
  } catch (e) {
    logError("explore.everywhere", e);
    return [];
  }
}

// Country skyCode → primary airport IATA (Skyscanner everywhere returns
// countries; we probe the main gateway of each). Falls back to the code
// itself when it's already an airport.
const COUNTRY_TO_AIRPORT: Record<string, string> = {
  CY: "LCA", IT: "FCO", GR: "ATH", BG: "SOF", AM: "EVN", UK: "LON", HU: "BUD",
  PL: "WAW", SK: "BTS", RO: "OTP", AL: "TIA", LT: "VNO", ES: "BCN", RS: "BEG",
  GE: "TBS", DE: "BER", FR: "PAR", NL: "AMS", AT: "VIE", CZ: "PRG", PT: "LIS",
  BE: "BRU", CH: "ZRH", HR: "ZAG", ME: "TGD", MK: "SKP", MD: "KIV", TR: "IST",
  AE: "DXB", GB: "LON",
};

async function handleExplore(sb: any, settings: any, request: any): Promise<Response> {
  const from = request.from_iata || "TLV";
  const date = request.depart_date;
  const winFrom = request.depart_time_from || "00:00";
  const winTo = request.depart_time_to || "23:59";
  const budget = request.budget_usd || null;
  const toMin = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
  const winStart = toMin(winFrom), winEnd = toMin(winTo);

  // Immediate ack
  await sendNotice(settings, request.email, "בקשתך התקבלה — צייד טיסות ✈️",
    `שלום ${request.name} 👋\n\n✅ בקשת ה-"לאן שהכי זול" שלך התקבלה!\n\n` +
    `✈️ מ-${heCity(from)}\n📅 ${date}\n🕐 המראה ${winFrom}–${winTo}\n` +
    (budget ? `💰 תקציב: עד $${budget}\n` : "") +
    `\nאנחנו סורקים עשרות יעדים ומסננים לפי שעות הטיסה שלך.\nנעדכן ברגע שנסיים! 🌍\n_צייד טיסות ✈️_`);

  // Stage 1
  const candidates = await exploreCandidates(settings, from, date);
  logInfo("explore.candidates", { count: candidates.length });

  // Stage 2: real per-destination search on top candidates (cap to protect API budget)
  const TOP_N = 12;
  const seen = new Set<string>();
  const probes = candidates.slice(0, TOP_N).map((c) => {
    const iata = COUNTRY_TO_AIRPORT[c.code] || c.code;
    if (seen.has(iata) || iata.length !== 3) return null;
    seen.add(iata);
    return { iata, city: c.city };
  }).filter(Boolean) as { iata: string; city: string }[];

  const found: ExploreResult[] = [];
  await Promise.all(probes.map(async (p) => {
    const legs = await searchSerpApi(settings, request, from, p.iata, date);
    // searchSerpApi already filters economy + unknown airlines
    const inWindow = legs
      .filter((f) => {
        const dep = f.departure_time?.slice?.(11, 16);
        if (!dep) return false;
        const mins = toMin(dep);
        return mins >= winStart && mins <= winEnd;
      })
      .filter((f) => !budget || f.price_usd <= budget)
      .sort((a, b) => a.price_usd - b.price_usd);
    const best = inWindow[0];
    if (best) {
      found.push({
        code: p.iata, city: p.city, price: best.price_usd, airline: best.airline,
        depart: best.departure_time?.slice?.(11, 16) || "",
        arrive: best.arrival_time?.slice?.(11, 16) || "",
        stops: best.stops,
      });
    }
  }));
  found.sort((a, b) => a.price - b.price);
  const top = found.slice(0, 6);

  const fmtLine = (r: ExploreResult, i: number) =>
    `${i + 1}. *${heCity(r.code)}* — $${r.price} | ${r.airline} | המראה ${r.depart}${r.arrive ? "→" + r.arrive : ""} | ${r.stops === 0 ? "ישיר" : r.stops + " עצירות"}`;

  let status = "found";
  let adminSummary = "", customerTeaser = "", customerFull = "";

  if (top.length === 0) {
    status = "not_found";
    adminSummary = `🌍 Explore — לא נמצאו טיסות בחלון ${winFrom}-${winTo} ב-${date} מ-${from}${budget ? ` עד $${budget}` : ""}.\nנסרקו ${candidates.length} יעדים, ${probes.length} נבדקו לעומק.`;
    customerTeaser =
      `שלום ${request.name} 👋\n\n` +
      `סרקנו עשרות יעדים מ-${heCity(from)} ב-${date}, אבל לא מצאנו טיסה בחלון ההמראה ${winFrom}–${winTo}${budget ? ` בתקציב $${budget}` : ""}.\n\n` +
      `💡 נסה להרחיב את חלון השעות, את התאריך, או את התקציב.\nללא חיוב 🔄\n\n📋 מספר בקשה: ${request.id}\n_צייד טיסות ✈️_`;
  } else {
    adminSummary = `🌍 *Explore — ${heCity(from)}, ${date}, המראה ${winFrom}-${winTo}*\n`;
    adminSummary += `נסרקו ${candidates.length} יעדים, ${probes.length} נבדקו לעומק, ${found.length} עם טיסה בחלון.\n\n`;
    adminSummary += top.map(fmtLine).join("\n");

    // Teaser: show destinations + "from $X" but not the full per-dest breakdown
    customerTeaser =
      `🌍 מצאנו לך יעדים!\n\n` +
      `✈️ מ-${heCity(from)} | 📅 ${date} | 🕐 המראה ${winFrom}–${winTo}\n\n` +
      `היעד הכי זול: *${heCity(top[0].code)}* מ-*$${top[0].price}*\n` +
      `סה"כ ${top.length} יעדים בטווח שלך, מ-$${top[0].price} עד $${top[top.length - 1].price}.\n\n` +
      `לרשימה המלאה עם חברות, שעות ומחירים לכל יעד — אשר תשלום.\n\n📋 מספר בקשה: ${request.id}`;

    customerFull =
      `🌍 *${top.length} היעדים הזולים ביותר מ-${heCity(from)}*\n📅 ${date} | 🕐 המראה ${winFrom}–${winTo}\n\n` +
      top.map(fmtLine).join("\n") +
      `\n\n🔗 *חפש והזמן ב:*\n• Google Flights: google.com/travel/flights\n• Skyscanner: skyscanner.com\n`;
  }

  await sb.from("requests").update({
    status,
    cheapest_found: top[0]?.price || null,
    ai_response: {
      type: "explore",
      admin_summary: adminSummary,
      customer_teaser: customerTeaser,
      customer_full: customerFull,
      results: top,
      candidates_scanned: candidates.length,
      probed: probes.length,
      search_time: new Date().toISOString(),
    },
  }).eq("id", request.id);

  const adminApproval = settings.admin_approval === "true";

  if (status === "not_found") {
    await sendNotice(settings, request.email, "לא נמצאו יעדים מתאימים — צייד טיסות ✈️", customerTeaser);
    if (settings.admin_email) await sendNotice(settings, settings.admin_email, "⚠️ Explore ללא תוצאות — צייד טיסות",
      `⚠️ *Explore ללא תוצאות*\n👤 ${request.name} (${request.whatsapp})\n\n${adminSummary}\n_צייד טיסות ✈️_`);
  } else if (adminApproval && settings.admin_email) {
    const approveUrl = `${SB_URL}/functions/v1/search-flights?action=approve&request_id=${request.id.slice(0, 8)}`;
    await sendNotice(settings, settings.admin_email, "🔔 בקשת Explore מחכה לאישור — צייד טיסות",
      `🔔 *בקשת Explore מחכה לאישורך!*\n👤 ${request.name} (${request.whatsapp})\n\n${adminSummary}\n\n` +
      `✅ *לאישור ושליחה ללקוח:*\n${approveUrl}\n\n_צייד טיסות ✈️_`);
  } else {
    await sendTeaserWithPayment(sb, settings, request, customerTeaser);
  }

  return jsonResponse({ success: true, status, type: "explore", results_count: top.length });
}

// =============================================================
// VIP flow
// =============================================================

async function handleVip(sb: any, settings: any, request: any, opts: { auto?: boolean } = {}): Promise<Response> {
  const auto = !!opts.auto;                         // auto = smart agent, no human; vip = personal (Tomer)
  const kind = auto ? "auto" : "vip";
  const vipNotes = request.notes || "(ללא פרטים)";
  const vipPrice = settings.vip_price || "399";
  const svcPrice = settings.service_price || "249";

  // AUTO: immediate "received, searching" ack before the (synchronous) search.
  if (auto) {
    const recvMsg =
      `שלום ${request.name} 👋\n\n` +
      `✅ *הבקשה התקבלה!*\n\n` +
      `הסוכן החכם שלנו מחפש עכשיו את ההצעה הטובה ביותר עבורך — נעדכן אותך כאן בתוך רגע.\n\n` +
      `💰 עלות השירות: ₪${svcPrice} — רק אם נמצאה הצעה מתאימה\n\n_צייד טיסות ✈️_`;
    await sendFlight(settings, { phone: request.whatsapp, email: request.email }, "received",
      { name: request.name, summary: vipNotes });
  }

  const userPrompt =
    `בקשת לקוח:\n"${vipNotes}"\n\n` +
    `פרטי הלקוח:\nשם: ${request.name}\nטלפון: ${request.whatsapp}` +
    (request.email ? `\nאימייל: ${request.email}` : "") +
    `\n\nנתח לפי הפורמט המוגדר.`;

  const { analysis, source, cheapest, options = [], pax = (request.adults || 1), reqLine = "", error: aiError } = await runVipAnalysis(settings, userPrompt, request);

  const taskMatch = (analysis || "").match(/משימות לסוכן:\s*\n([\s\S]*?)(?:\n\n|מידע חסר|$)/);
  const aiTasks = taskMatch
    ? taskMatch[1].split("\n").filter((l) => l.trim().match(/^\d+\./)).map((l) => l.trim())
    : [];

  // Structured round-trip options are the customer-facing answer. When we have
  // them, the "price" we quote and gate on is the cheapest round-trip total.
  const hasOptions = options.length > 0;
  const bestPrice: number | null = hasOptions ? Math.round(options[0].total) : (cheapest ?? null);

  // Pre-payment teaser: day-of-week + estimated price only (no exact date /
  // airline / service fee). Post-payment full: exact dates, airline, times.
  const teaser = hasOptions
    ? buildTeaser(options, pax, reqLine)
    : (cheapest
        ? `מצאנו עבורך טיסות מתאימות — החל מ-$${cheapest}.\nאחרי התשלום נשלח לך את כל הפרטים והמלצות הטיסה המלאות.`
        : (auto
            ? `מצאנו עבורך אפשרויות מתאימות.\nאחרי התשלום נשלח לך את כל הפרטים המלאים.`
            : `סוכן אישי בדק את הבקשה שלך ואישר אותה.\nאחרי התשלום נשלח לך את כל הפרטים המלאים.`));

  const full = hasOptions
    ? buildFull(options, pax, reqLine)
    : (analysis || `סוכן אישי ייצור איתך קשר עם הפרטים המלאים.`);

  const aiResponse = {
    type: kind,
    raw_request: vipNotes,
    ai_analysis: analysis,
    ai_source: source,
    ai_error: aiError || null,
    ai_tasks: aiTasks,
    ai_cheapest_usd: bestPrice,
    // Short "starting from" price label for the WhatsApp offer template ({{3}}).
    // Same flight price the teaser/email show — per-passenger USD, no service fee.
    offer_price: hasOptions
      ? `$${perPax(options[0].total, pax)} לנוסע`
      : (cheapest != null ? `$${cheapest}` : ""),
    ai_options: options,
    admin_summary: `${auto ? "🔎 *בקשה אוטומטית*" : "👑 *בקשת VIP*"}\n\n${vipNotes}`,
    customer_teaser: teaser,
    customer_full: full,
    results: [],
  };

  // ===== AUTO path: no human. The search ran now, but the OFFER (or the
  // "not found" message) is HELD and delivered only after delay_auto_min.
  // The sweep (every 15 min) dispatches it when offer_send_at has passed. =====
  if (auto) {
    const autoDelay = Math.max(0, parseInt(settings.delay_auto_min || "60"));
    const offerSendAt = new Date(Date.now() + autoDelay * 60_000).toISOString();
    if (bestPrice == null) {
      await sb.from("requests").update({
        status: "scheduled",
        cheapest_found: null,
        offer_send_at: offerSendAt,
        admin_notes: aiError ? `AI error: ${aiError}` : null,
        ai_response: { ...aiResponse, scheduled_kind: "notfound" },
      }).eq("id", request.id);
      return jsonResponse({ success: true, status: "scheduled", scheduled_kind: "notfound", send_at: offerSendAt, type: "auto", ai_source: source });
    }
    await sb.from("requests").update({
      status: "scheduled",
      cheapest_found: bestPrice,
      offer_send_at: offerSendAt,
      admin_notes: aiError ? `AI error: ${aiError}` : null,
      ai_response: { ...aiResponse, scheduled_kind: "offer" },
    }).eq("id", request.id);
    return jsonResponse({ success: true, status: "scheduled", scheduled_kind: "offer", send_at: offerSendAt, type: "auto", ai_source: source });
  }

  // ===== PERSONAL (VIP) path: Tomer reviews + approves (channel-aware send).
  // If he doesn't act within delay_personal_min, the sweep auto-sends the
  // stored offer so the customer still gets an answer within the SLA. =====
  const personalDelay = Math.max(0, parseInt(settings.delay_personal_min || "1440"));
  await sb.from("requests").update({
    status: "found",
    cheapest_found: bestPrice,
    offer_send_at: new Date(Date.now() + personalDelay * 60_000).toISOString(),
    admin_notes: aiError ? `AI error: ${aiError}` : null,
    ai_response: aiResponse,
  }).eq("id", request.id);

  const ackMsg =
    `שלום ${request.name} 👋\n\n` +
    `👑 *בקשת ה-VIP שלך התקבלה!*\n\n` +
    `סוכן אישי מנתח את הבקשה שלך כרגע ויחזור אליך בהקדם עם הצעה מותאמת אישית.\n\n` +
    `📋 מספר בקשה: ${request.id}\n_צייד טיסות ✈️_`;
  await sendFlight(settings, { phone: request.whatsapp, email: request.email }, "received",
    { name: request.name, summary: vipNotes });

  // Admin notification + approval link
  if (settings.admin_email) {
    const approveUrl = `${SB_URL}/functions/v1/search-flights?action=approve&request_id=${request.id.slice(0, 8)}`;
    let adminMsg = `👑 *בקשת VIP חדשה!*\n\n`;
    adminMsg += `👤 *לקוח:* ${request.name} (${request.whatsapp})\n`;
    if (request.email) adminMsg += `📧 ${request.email}\n`;
    adminMsg += `\n📝 *הבקשה המקורית:*\n${vipNotes}\n`;
    if (analysis && source) {
      const srcLabel = source === "vip-agent" ? "סוכן אוטונומי — חיפוש אמיתי" : source;
      if (cheapest) adminMsg += `\n💵 *מחיר זול שנמצא:* $${cheapest}\n`;
      adminMsg += `\n🤖 *ניתוח AI (${srcLabel}):*\n${analysis}\n`;
    } else if (aiError) {
      adminMsg += `\n⚠️ *ניתוח AI נכשל:* ${aiError}\n` +
                  `(נדרש טיפול ידני — בדוק קרדיט / מפתח Anthropic)\n`;
    }
    adminMsg += `\n💰 מחיר VIP: ₪${vipPrice}\n📋 בקשה: ${request.id}\n\n`;
    adminMsg += `✅ *לאישור ושליחת קישור תשלום ללקוח:*\n${approveUrl}\n\n_צייד טיסות ✈️_`;
    await sendNotice(settings, settings.admin_email, "👑 בקשת VIP חדשה — צייד טיסות", adminMsg);
  }

  return jsonResponse({ success: true, status: "found", type: "vip", ai_source: source });
}

// =============================================================
// Main entrypoint
// =============================================================

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const sb = createClient(SB_URL, SB_SERVICE);
    const url = new URL(req.url);

    // GET ?action=approve — admin approval
    if (req.method === "GET" && url.searchParams.get("action") === "approve") {
      return await handleApprove(sb, url);
    }

    // GET ?action=sweep&key=... — periodic maintenance (invoked by pg_cron):
    //  1. recover requests stuck in "searching" (crashed mid-flight)
    //  2. remind admin about "found" requests awaiting approval
    if (req.method === "GET" && url.searchParams.get("action") === "sweep") {
      const { data: sData } = await sb.rpc("get_settings_json");
      const s = sData || {};
      if (!s.sweep_key || url.searchParams.get("key") !== s.sweep_key) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return await handleSweep(sb, s);
    }

    // POST — flight search
    const body = await req.json();
    const requestId = body.id;
    if (!requestId) return jsonResponse({ error: "missing request id" }, 400);

    const { data: settingsData } = await sb.rpc("get_settings_json");
    const settings = settingsData || {};

    const { data: request, error: reqErr } = await sb
      .from("requests").select("*").eq("id", requestId).single();
    if (reqErr || !request) return jsonResponse({ error: "request not found" }, 404);

    // Re-trigger guard: the pipeline runs a request exactly once. A repeat
    // POST on a processed id (customers have their id in every WhatsApp
    // message) must not re-search, re-ack, or re-notify.
    if (request.status !== "pending") {
      return jsonResponse({ error: "already processed", status: request.status }, 409);
    }

    // Client IP (behind Supabase's proxy). Sanitize hard — the leftmost
    // x-forwarded-for value can be attacker-supplied, and it's used in filters.
    const rawIp = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim()
      || req.headers.get("x-real-ip") || "";
    const clientIp = rawIp.replace(/[^0-9a-fA-F:.]/g, "").slice(0, 45);

    // Anti-bot: Cloudflare Turnstile. Dormant until `turnstile_secret` is set,
    // so existing clients keep working until the widget starts sending a token.
    if (settings.turnstile_secret) {
      const okBot = await verifyTurnstile(settings.turnstile_secret, body.cf_token || "", clientIp);
      if (!okBot) {
        await sb.from("requests").update({
          status: "failed", admin_notes: "turnstile verification failed", client_ip: clientIp,
        }).eq("id", requestId);
        return jsonResponse({ error: "verification failed" }, 403);
      }
    }

    // Basic anti-abuse: max 3 requests per phone per 10 minutes. Protects
    // API credits and prevents WhatsApp spam-by-proxy to arbitrary numbers.
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    const { count: recentCount } = await sb.from("requests")
      .select("id", { count: "exact", head: true })
      .eq("whatsapp", request.whatsapp)
      .gt("created_at", tenMinAgo)
      .neq("id", requestId);
    if ((recentCount ?? 0) >= 3) {
      await sb.from("requests").update({
        status: "failed", admin_notes: "rate limited: >3 requests in 10min from same phone",
      }).eq("id", requestId);
      return jsonResponse({ error: "rate limited" }, 429);
    }

    // Per-IP throttle — catches phone-number rotation from one machine.
    if (clientIp) {
      const ipHour = parseInt(settings.rate_ip_hour || "5");
      const ipDay = parseInt(settings.rate_ip_day || "20");
      const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
      const dayAgo = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      const { count: ipHourCount } = await sb.from("requests")
        .select("id", { count: "exact", head: true })
        .eq("client_ip", clientIp).gt("created_at", hourAgo).neq("id", requestId);
      const { count: ipDayCount } = await sb.from("requests")
        .select("id", { count: "exact", head: true })
        .eq("client_ip", clientIp).gt("created_at", dayAgo).neq("id", requestId);
      if ((ipHourCount ?? 0) >= ipHour || (ipDayCount ?? 0) >= ipDay) {
        await sb.from("requests").update({
          status: "failed",
          admin_notes: `rate limited: IP ${clientIp} (${ipHourCount}/h, ${ipDayCount}/d)`,
          client_ip: clientIp,
        }).eq("id", requestId);
        return jsonResponse({ error: "rate limited" }, 429);
      }
    }

    // Outstanding-unpaid guard — stop piling up free offers without ever paying.
    // Counted by phone and by IP separately (no string-built OR filter — the IP
    // is semi-trusted input). The larger of the two decides.
    const maxOpen = parseInt(settings.max_unpaid_open || "2");
    const openDayAgo = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const { count: openByPhone } = await sb.from("requests")
      .select("id", { count: "exact", head: true })
      .in("status", ["scheduled", "awaiting_payment"])
      .gt("created_at", openDayAgo).eq("whatsapp", request.whatsapp).neq("id", requestId);
    let openByIp = 0;
    if (clientIp) {
      const { count } = await sb.from("requests")
        .select("id", { count: "exact", head: true })
        .in("status", ["scheduled", "awaiting_payment"])
        .gt("created_at", openDayAgo).eq("client_ip", clientIp).neq("id", requestId);
      openByIp = count ?? 0;
    }
    const openCount = Math.max(openByPhone ?? 0, openByIp);
    if (openCount >= maxOpen) {
      await sb.from("requests").update({
        status: "failed",
        admin_notes: `blocked: ${openCount} unpaid open offers in 24h`,
        client_ip: clientIp,
      }).eq("id", requestId);
      return jsonResponse({ error: "unpaid offer already open", open: openCount }, 429);
    }

    // Global daily cap — hard wallet protection regardless of identity.
    const dailyCap = parseInt(settings.daily_search_cap || "150");
    const todayStart = new Date(); todayStart.setUTCHours(0, 0, 0, 0);
    const { count: todayCount } = await sb.from("requests")
      .select("id", { count: "exact", head: true })
      .gt("created_at", todayStart.toISOString())
      .in("type", ["auto", "vip", "explore"])
      .neq("status", "failed").neq("id", requestId);
    if ((todayCount ?? 0) >= dailyCap) {
      await sb.from("requests").update({
        status: "failed",
        admin_notes: `blocked: global daily cap ${dailyCap} reached`,
        client_ip: clientIp,
      }).eq("id", requestId);
      return jsonResponse({ error: "daily cap reached" }, 429);
    }

    // Validate
    const isVip = request.type === "vip";
    const isAuto = request.type === "auto";
    const isExplore = request.type === "explore";
    const validationErr = validateRequest(request, isVip || isAuto);
    if (validationErr) {
      await sb.from("requests").update({
        status: "failed", admin_notes: `validation: ${validationErr}`,
      }).eq("id", requestId);
      return jsonResponse({ error: validationErr }, 400);
    }

    await sb.from("requests").update({ status: "searching", client_ip: clientIp }).eq("id", requestId);

    // Wrap remaining work so errors mark status=failed instead of leaving "searching" forever
    try {
      if (isVip || isAuto) return await handleVip(sb, settings, request, { auto: isAuto });
      if (isExplore) return await handleExplore(sb, settings, request);

      // Immediate ack to customer (sent server-side). VIP has its own ack in handleVip.
      {
        const isBeatAck = request.type === "beat";
        const price = settings.service_price || "249";
        let ack = `שלום ${request.name} 👋\n\n✅ הבקשה שלך התקבלה!\n\n`;
        ack += `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n`;
        ack += `🔄 ${tripLabel(request)}\n`;
        ack += `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n`;
        ack += `👥 ${request.adults} מבוגרים${request.children ? " + " + request.children + " ילדים" : ""}\n`;
        ack += isBeatAck ? `💰 המחיר שמצאת: $${request.customer_price_usd}\n` : `📊 סוג: דוח מחקר\n`;
        ack += `\nהמערכת מחפשת עבורך כרגע בכל המקורות.\nנעדכן אותך ברגע שנסיים! 🔍\n`;
        ack += `💰 עלות השירות: ₪${price} — רק אם הצלחנו\n\n_צייד טיסות ✈️_`;
        await sendNotice(settings, request.email, "בקשתך התקבלה — צייד טיסות ✈️", ack);
      }

      // ---- Beat / Research search ----
      const isRoundTrip = !request.is_one_way && request.return_date;
      const directions = isRoundTrip
        ? [
            { from: request.from_iata, to: request.to_iata, date: request.depart_date, label: "הלוך" },
            { from: request.to_iata, to: request.from_iata, date: request.return_date, label: "חזור" },
          ]
        : [
            { from: request.from_iata, to: request.to_iata, date: request.depart_date, label: "הלוך" },
          ];

      const [searchResults, rtFare] = await Promise.all([
        Promise.all(
          directions.map(async (dir) => {
            const [serp, sky, kiwi] = await Promise.all([
              searchSerpApi(settings, request, dir.from, dir.to, dir.date),
              searchSkyscanner(settings, request, dir.from, dir.to, dir.date),
              searchKiwi(settings, request, dir.from, dir.to, dir.date),
            ]);
            const raw = [...serp, ...sky, ...kiwi];
            return { dir, raw, deduped: deduplicateAndSort(raw) };
          })
        ),
        // True round-trip package fare, in parallel (round trips only)
        isRoundTrip ? searchSerpApiRoundTrip(settings, request) : Promise.resolve(null),
      ]);

      // Compare the RT package with the sum of the two cheapest one-ways
      let rtNote = "";
      if (rtFare) {
        const owSum = searchResults.reduce((acc, dr) => acc + (dr.deduped[0]?.price_usd || 0), 0);
        const bothDirectionsFound = searchResults.every((dr) => dr.deduped.length > 0);
        if (bothDirectionsFound && rtFare.price < owSum) {
          const saving = owSum - rtFare.price;
          rtNote = `\n💡 *חבילת הלוך־ושוב מלאה: $${rtFare.price}* — ${rtFare.airline}` +
            `${rtFare.stops === 0 ? " (ישירה)" : ` (${rtFare.stops} עצירות)`}\n` +
            `   חיסכון $${saving} לעומת שני כרטיסים נפרדים ($${owSum})\n`;
        }
      }

      const allRaw = searchResults.flatMap((d) => d.raw);
      const allDeduped = searchResults.flatMap((d) => d.deduped);

      const googleCount = allRaw.filter((r) => r.source === "Google Flights").length;
      const skyCount = allRaw.filter((r) => r.source === "Skyscanner").length;
      const kiwiCount = allRaw.filter((r) => r.source === "Kiwi.com").length;
      let engineStats = `🔎 *מנועי חיפוש:*\n`;
      if (settings.serpapi_key) engineStats += `  • Google Flights: ${googleCount > 0 ? googleCount + " תוצאות" : "❌ ללא תוצאות"}\n`;
      if (settings.skyfare_key) engineStats += `  • Skyscanner: ${skyCount > 0 ? skyCount + " תוצאות" : "❌ ללא תוצאות"}\n`;
      if (settings.skyfare_key) engineStats += `  • Kiwi.com: ${kiwiCount > 0 ? kiwiCount + " תוצאות" : "❌ ללא תוצאות"}\n`;
      if (!settings.serpapi_key && !settings.skyfare_key) engineStats += `  ⚠️ אין מפתחות API מוגדרים!\n`;
      const viCount = allDeduped.filter((r) => r.is_virtual_interline).length;
      if (viCount > 0) engineStats += `  🔗 קונקשנים חכמים (Virtual Interline): ${viCount}\n`;
      engineStats += `  📊 סה"כ: ${allDeduped.length} תוצאות ייחודיות (מתוך ${allRaw.length})\n`;

      const cheapest = allDeduped.length > 0 ? Math.min(...allDeduped.map((r) => r.price_usd)) : null;
      const isBeat = request.type === "beat";
      let status: "found" | "not_found" = "found";
      let adminSummary = "", customerTeaser = "";

      if (allDeduped.length === 0) {
        status = "not_found";
        adminSummary = `לא נמצאו תוצאות עבור החיפוש הזה.\n`;
        adminSummary += `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n`;
        adminSummary += `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n\n`;
        adminSummary += engineStats;
        customerTeaser =
          `שלום ${request.name} 👋\n\n` +
          `לצערנו, לא הצלחנו למצוא טיסות עבור החיפוש שלך:\n\n` +
          `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n` +
          `🔄 ${tripLabel(request)}\n` +
          `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n\n` +
          `💡 *טיפים לשיפור החיפוש:*\n` +
          `• נסה תאריכים גמישים יותר (±3 ימים)\n` +
          `• בדוק שדות תעופה חלופיים באותו אזור\n` +
          `• נסה לחפש הלוך בלבד במקום הלוך ושוב\n` +
          `• חפש בתקופה שונה — לפעמים שבוע קודם/אחר עושה הבדל גדול\n\n` +
          `רוצה לנסות שוב? פשוט שלח בקשה חדשה באתר 🔄\n` +
          `כמובן — *ללא חיוב* כי לא מצאנו.\n\n` +
          `📋 מספר בקשה: ${requestId}\n_צייד טיסות ✈️_`;
      } else if (isBeat) {
        const customerPrice = request.customer_price_usd || 0;
        const outboundCheapest = searchResults[0]?.deduped[0]?.price_usd;
        if (outboundCheapest && outboundCheapest < customerPrice) {
          const saving = customerPrice - outboundCheapest;
          const savingPct = Math.round((saving / customerPrice) * 100);
          adminSummary = `🎉 מצאנו טיסה זולה יותר!\n\n`;
          adminSummary += `המחיר של הלקוח: $${customerPrice}\n`;
          adminSummary += `המחיר שמצאנו (הלוך): $${outboundCheapest}\n`;
          adminSummary += `חיסכון: $${saving} (${savingPct}%)\n`;
          for (const dr of searchResults) adminSummary += buildDirectionSummary(dr.deduped, dr.dir.label, dr.dir.from, dr.dir.to, dr.dir.date).admin;
          if (rtNote) adminSummary += rtNote;
          adminSummary += `\n${engineStats}`;

          customerTeaser = `🎉 חדשות מעולות!\n\n`;
          customerTeaser += `מצאנו טיסה ב-*$${outboundCheapest}* במקום $${customerPrice} שמצאת!\n`;
          customerTeaser += `💰 חיסכון של *$${saving}* (${savingPct}%)\n`;
          if (isRoundTrip) {
            customerTeaser += `\n🔄 *הלוך ושוב — הצעות לכל כיוון בנפרד:*\n`;
            for (const dr of searchResults) customerTeaser += buildDirectionSummary(dr.deduped, dr.dir.label, dr.dir.from, dr.dir.to, dr.dir.date).teaser;
          }
          if (rtNote) customerTeaser += rtNote;
          customerTeaser += `\nלקבלת כל הפרטים המלאים (חברה, שעות, מקור) — אשר תשלום.\n\n📋 מספר בקשה: ${requestId}`;
        } else {
          status = "not_found";
          adminSummary = `לא מצאנו מחיר זול יותר מ-$${customerPrice}.\nהמחיר הזול ביותר שמצאנו: $${outboundCheapest || cheapest}\nייתכן שהמחיר שמצא הלקוח הוא כבר הדיל הכי טוב.\n\n${engineStats}`;
          customerTeaser =
            `שלום ${request.name} 👋\n\n` +
            `חיפשנו עבורך טיסה זולה יותר מ-*$${customerPrice}* שמצאת:\n\n` +
            `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n` +
            `🔄 ${tripLabel(request)}\n` +
            `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n\n` +
            `לצערנו, המחיר שמצאת הוא כבר מצוין — לא הצלחנו להכות אותו! 👏\n` +
            `המחיר הזול ביותר שמצאנו: *$${outboundCheapest || cheapest}*\n\n` +
            `💡 *טיפים שיכולים לעזור:*\n` +
            `• נסה תאריכים גמישים (±3 ימים) — הפרשים יכולים להגיע ל-30%\n` +
            `• בדוק שדה תעופה חלופי\n` +
            `• נסה טיסה עם עצירה — לפעמים זול משמעותית\n` +
            `• הזמן מוקדם — מחירים עולים ככל שמתקרבים לתאריך\n\n` +
            `רוצה לנסות שוב עם פרמטרים אחרים? שלח בקשה חדשה 🔄\n` +
            `כמובן — *ללא חיוב* כי לא הכינו את המחיר.\n\n` +
            `📋 מספר בקשה: ${requestId}\n_צייד טיסות ✈️_`;
        }
      } else {
        // Research
        adminSummary = `📊 דוח מחקר טיסות\n`;
        adminSummary += `${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n`;
        adminSummary += `🔄 ${tripLabel(request)}\n`;
        adminSummary += `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n`;
        adminSummary += `👥 ${request.adults} מבוגרים${request.children ? " + " + request.children + " ילדים" : ""}\n`;
        for (const dr of searchResults) adminSummary += buildDirectionSummary(dr.deduped, dr.dir.label, dr.dir.from, dr.dir.to, dr.dir.date).admin;
        if (rtNote) adminSummary += rtNote;
        adminSummary += `\n${engineStats}`;

        customerTeaser =
          `📊 הדוח שלך מוכן!\n\n` +
          `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n` +
          `🔄 ${tripLabel(request)}\n` +
          `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n\n`;
        if (isRoundTrip) customerTeaser += `🔄 *הצעות לכל כיוון בנפרד:*\n`;
        for (const dr of searchResults) customerTeaser += buildDirectionSummary(dr.deduped, dr.dir.label, dr.dir.from, dr.dir.to, dr.dir.date).teaser;
        if (rtNote) customerTeaser += rtNote;
        customerTeaser += `\nלקבלת הדוח המלא עם חברות, שעות ומקורות — אשר תשלום.\n\n📋 מספר בקשה: ${requestId}`;
      }

      // Build full customer message (post-payment)
      let customerFull = "";
      if (allDeduped.length > 0) {
        for (const dr of searchResults) customerFull += buildDirectionSummary(dr.deduped, dr.dir.label, dr.dir.from, dr.dir.to, dr.dir.date).full;
        if (rtNote) customerFull += rtNote;
        customerFull += `\n🔗 *חפש והזמן ב:*\n• Google Flights: google.com/travel/flights\n• Skyscanner: skyscanner.com\n• Kiwi.com: kiwi.com\n`;
      }

      const aiResponse = {
        admin_summary: adminSummary,
        customer_teaser: customerTeaser,
        customer_full: customerFull,
        results: allDeduped.slice(0, 10),
        direction_results: searchResults.map((dr) => ({
          label: dr.dir.label, from: dr.dir.from, to: dr.dir.to, date: dr.dir.date,
          results: dr.deduped.slice(0, 5),
        })),
        cheapest_price: cheapest,
        roundtrip_fare: rtFare,
        search_time: new Date().toISOString(),
        sources_searched: [
          settings.serpapi_key ? "Google Flights" : null,
          settings.skyfare_key ? "Skyscanner" : null,
          settings.skyfare_key ? "Kiwi.com" : null,
        ].filter(Boolean),
      };

      await sb.from("requests").update({
        ai_response: aiResponse, cheapest_found: cheapest, status,
      }).eq("id", requestId);

      const adminApproval = settings.admin_approval === "true";
      const approveUrl = `${SB_URL}/functions/v1/search-flights?action=approve&request_id=${requestId.slice(0, 8)}`;

      // Not-found: send tips to customer + admin notification
      if (status === "not_found") {
        await sendNotice(settings, request.email, "לא נמצאו טיסות מתאימות — צייד טיסות ✈️", customerTeaser);
        if (settings.admin_email) {
          const adminMsg =
            `⚠️ *חיפוש ללא תוצאות*\n\n` +
            `👤 ${request.name} (${request.whatsapp})\n` +
            `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n` +
            `🔄 ${tripLabel(request)}\n` +
            `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n\n` +
            adminSummary +
            `\n\n_הלקוח קיבל הודעה עם טיפים לשיפור החיפוש._\n_צייד טיסות ✈️_`;
          await sendNotice(settings, settings.admin_email, "⚠️ חיפוש ללא תוצאות — צייד טיסות", adminMsg);
        }
      }

      // Admin approval flow
      if (adminApproval && status === "found" && settings.admin_email) {
        let adminMsg = `🔔 *בקשה חדשה מחכה לאישורך!*\n\n`;
        adminMsg += `👤 ${request.name} (${request.whatsapp})\n`;
        adminMsg += `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n`;
        adminMsg += `🔄 ${tripLabel(request)}\n`;
        adminMsg += `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n`;
        adminMsg += `👥 ${request.adults} מבוגרים${request.children ? " + " + request.children + " ילדים" : ""}\n`;
        if (isBeat) adminMsg += `💰 המחיר של הלקוח: $${request.customer_price_usd}${request.customer_price_source ? " (" + request.customer_price_source + ")" : ""}\n`;
        adminMsg += `\n${adminSummary}`;
        adminMsg += `\n\n✅ *לאישור ושליחה ללקוח — לחץ כאן:*\n${approveUrl}\n\n_צייד טיסות ✈️_`;
        await sendNotice(settings, settings.admin_email, "🔔 בקשה חדשה מחכה לאישור — צייד טיסות", adminMsg);
      } else if (status === "found") {
        await sendTeaserWithPayment(sb, settings, request, customerTeaser);
      }

      return jsonResponse({ success: true, status, results_count: allDeduped.length });
    } catch (innerErr) {
      logError("search.inner", innerErr, { request_id: requestId });
      await sb.from("requests").update({
        status: "failed", admin_notes: `error: ${String(innerErr).slice(0, 500)}`,
      }).eq("id", requestId);
      return jsonResponse({ error: String(innerErr) }, 500);
    }
  } catch (err) {
    logError("search.outer", err);
    return jsonResponse({ error: String(err) }, 500);
  }
});
