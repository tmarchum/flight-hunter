// =============================================================
// handle-payment — SUMIT redirect + webhook → mark paid + send full details
// Idempotent: safe to call multiple times.
// =============================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  SB_URL, SB_PUBLISHABLE, SB_SERVICE,
  corsHeaders, jsonResponse,
  heCity, tripLabel, sendNotice, sendFlight, metaReady,
  fetchWithTimeout,
  logInfo, logError,
} from "../_shared/utils.ts";

// =============================================================
// SUMIT payment verification — the redirect URL is guessable
// (it embeds only the request UUID), so before releasing paid
// results we confirm with SUMIT that a real payment happened.
// =============================================================

interface VerifyResult {
  ok: boolean;
  verifiedAmount?: number;
  reason?: string;
}

async function verifySumitPayment(
  settings: any,
  paymentId: string,
  expectedPrice: number
): Promise<VerifyResult> {
  const creds = {
    CompanyID: parseInt(settings.sumit_company_id),
    APIKey: settings.sumit_api_key,
  };
  if (!creds.CompanyID || !creds.APIKey) return { ok: false, reason: "sumit not configured" };

  // Strong path: verify the specific payment by ID
  if (paymentId && /^\d+$/.test(paymentId)) {
    try {
      const r = await fetchWithTimeout("https://api.sumit.co.il/billing/payments/get/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        timeoutMs: 12_000,
        body: JSON.stringify({ Credentials: creds, PaymentID: parseInt(paymentId) }),
      });
      const data = await r.json();
      const p = data.Data?.Payment;
      if (p?.ValidPayment === true && Number(p.Amount) >= expectedPrice) {
        return { ok: true, verifiedAmount: Number(p.Amount) };
      }
      return { ok: false, reason: `payment ${paymentId}: valid=${p?.ValidPayment} amount=${p?.Amount} expected=${expectedPrice}` };
    } catch (e) {
      return { ok: false, reason: `payments/get error: ${e}` };
    }
  }

  // Fallback path (redirect without a payment id): look for a valid payment
  // of the exact expected amount within the last 3 hours.
  try {
    const now = new Date();
    const from = new Date(now.getTime() - 24 * 3600 * 1000);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);
    const r = await fetchWithTimeout("https://api.sumit.co.il/billing/payments/list/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      timeoutMs: 12_000,
      body: JSON.stringify({
        Credentials: creds,
        Date_From: fmt(from),
        Date_To: fmt(new Date(now.getTime() + 24 * 3600 * 1000)),
      }),
    });
    const data = await r.json();
    const payments = data.Data?.Payments || [];
    const cutoff = now.getTime() - 3 * 3600 * 1000;
    const match = payments.find((p: any) =>
      p.ValidPayment === true &&
      Number(p.Amount) === expectedPrice &&
      new Date(p.Date).getTime() >= cutoff
    );
    if (match) return { ok: true, verifiedAmount: Number(match.Amount) };
    return { ok: false, reason: `no valid ₪${expectedPrice} payment in the last 3h` };
  } catch (e) {
    return { ok: false, reason: `payments/list error: ${e}` };
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const sb = createClient(SB_URL, SB_SERVICE);
    const url = new URL(req.url);

    // ---- Parse SUMIT redirect (GET) or webhook (POST) ----
    let requestId = "";
    let paymentId = "";
    let docNumber = "";
    let amountPaid = 0;

    if (req.method === "GET") {
      // SUMIT's redirect uses OG-prefixed params (OG-PaymentID, OG-ExternalIdentifier,
      // OG-DocumentNumber). Keep the legacy names as fallbacks.
      requestId = url.searchParams.get("request_id") || url.searchParams.get("OG-ExternalIdentifier") || "";
      paymentId = url.searchParams.get("OG-PaymentID") || url.searchParams.get("PaymentId") || url.searchParams.get("payment_id") || "";
      docNumber = url.searchParams.get("OG-DocumentNumber") || "";
    } else {
      const body = await req.json().catch(() => ({}));
      requestId = body.request_id || body.CustomFields?.request_id || body.ExternalIdentifier ||
                  url.searchParams.get("request_id") || "";
      paymentId = body.PaymentId || body.Data?.PaymentId || body.payment_id || "";
      docNumber = body.DocumentNumber || body.Data?.DocumentNumber || "";
      amountPaid = Number(body.Total || body.Data?.Total || body.amount || 0);
    }

    if (!requestId) return jsonResponse({ error: "missing request_id" }, 400);

    // ---- Load request + settings ----
    const { data: request, error: reqErr } = await sb
      .from("requests").select("*").eq("id", requestId).single();
    if (reqErr || !request) return jsonResponse({ error: "request not found" }, 404);

    const { data: settingsData } = await sb.rpc("get_settings_json");
    const settings = settingsData || {};
    const isVip = request.type === "vip";
    const isAuto = request.type === "auto";
    const expectedPrice = parseInt(isVip ? (settings.vip_price || "399") : (settings.service_price || "249"));
    if (!amountPaid) amountPaid = expectedPrice;

    // ---- Idempotency: if already in terminal "sent" state, return early ----
    if (request.status === "sent") {
      logInfo("payment.duplicate_ignored", { request_id: requestId, status: request.status });
      // Still redirect (so user lands on success page) but don't re-send WhatsApp
      if (req.method === "GET") {
        const siteUrl = settings.site_url || "https://tmarchum.github.io/flight-hunter";
        return new Response(null, {
          status: 302,
          headers: { Location: `${siteUrl}?page=payment-success&request_id=${requestId}` },
        });
      }
      return jsonResponse({ success: true, request_id: requestId, status: "sent", duplicate: true });
    }

    // ---- Verify the payment actually happened ----
    // TEST_MODE trigger is honored only while test_mode is enabled in settings —
    // otherwise an attacker could POST {payment_id:"TEST_MODE"} to skip paying.
    const testMode = settings.test_mode === "true";
    const isTestTrigger = paymentId === "TEST_MODE" || request.payment_id === "TEST_MODE";

    if (!(testMode && isTestTrigger) && request.status !== "paid") {
      const verdict = await verifySumitPayment(settings, paymentId, expectedPrice);
      if (!verdict.ok) {
        logError("payment.verification_failed", verdict.reason, { request_id: requestId });
        await sb.from("requests").update({
          admin_notes: `payment verification failed: ${verdict.reason}`,
        }).eq("id", requestId);
        if (settings.admin_email) {
          await sendNotice(settings, settings.admin_email, "⚠️ אימות תשלום נכשל — צייד טיסות",
            `⚠️ *אימות תשלום נכשל!*\n\n` +
            `👤 ${request.name} (${request.whatsapp})\n` +
            `📋 בקשה: ${requestId.slice(0, 8)}\n` +
            `סיבה: ${verdict.reason}\n\n` +
            `אם הלקוח באמת שילם — בדוק ב-SUMIT ושחרר ידנית מהדשבורד.\n_צייד טיסות ✈️_`);
        }
        // Customer-friendly: don't error the redirect, show a "verifying" page
        if (req.method === "GET") {
          return new Response(
            `<html dir="rtl"><body style="font-family:sans-serif;text-align:center;padding:40px">
              <h2>⏳ התשלום בבדיקה</h2>
              <p>קיבלנו את הפנייה ואנחנו מאמתים את התשלום מול חברת הסליקה.</p>
              <p>הפרטים המלאים יישלחו אליך ב-WhatsApp מיד לאחר האימות.</p>
            </body></html>`,
            { headers: { ...corsHeaders, "Content-Type": "text/html; charset=utf-8" } }
          );
        }
        return jsonResponse({ error: "payment not verified", reason: verdict.reason }, 402);
      }
      if (verdict.verifiedAmount) amountPaid = verdict.verifiedAmount;
      logInfo("payment.verified", { request_id: requestId, amount: amountPaid });
    }

    // ---- Mark paid (only if not already paid) ----
    if (request.status !== "paid") {
      await sb.from("requests").update({
        status: "paid",
        payment_id: paymentId || request.payment_id || null,
        amount_paid: amountPaid,
        paid_at: new Date().toISOString(),
        admin_notes: docNumber ? `SUMIT חשבונית #${docNumber}` : null,
      }).eq("id", requestId);
    } else if (!request.amount_paid && amountPaid) {
      // Backfill amount_paid if test mode left it null
      await sb.from("requests").update({ amount_paid: amountPaid }).eq("id", requestId);
    }

    // ---- Hold the full details for delay_full_min, then let the sweep send ----
    // The customer still gets the success page immediately; the detailed message
    // is delivered by the search-flights sweep once full_send_at has passed.
    const fullDelayMin = parseInt(settings.delay_full_min || "60");
    const deferFull = fullDelayMin > 0 && request.status !== "sent";

    if (deferFull) {
      if (!request.full_send_at) {
        await sb.from("requests").update({
          full_send_at: new Date(Date.now() + fullDelayMin * 60_000).toISOString(),
        }).eq("id", requestId);
        if (settings.admin_email) {
          await sendNotice(settings, settings.admin_email, "💳 תשלום התקבל — הפרטים יישלחו בהשהיה",
            `💳 *תשלום התקבל!*\n👤 ${request.name} (${request.whatsapp})\n💰 ₪${amountPaid}\n📋 בקשה: ${requestId.slice(0, 8)}\n\n` +
            `⏳ הפרטים המלאים יישלחו ללקוח בעוד כ-${fullDelayMin} דק'.\n_צייד טיסות ✈️_`);
        }
      }
    // ---- OR send full details immediately (delay_full_min = 0) ----
    } else if (metaReady(settings) || settings.resend_api_key) {
      const aiResp = request.ai_response || {};
      const customerFull = aiResp.customer_full || "";

      let msg = `שלום ${request.name} 🎉\n\n✅ התשלום התקבל! תודה רבה!\n\n`;

      if (isVip) {
        msg += `👑 *שירות VIP*\n\n`;
        if (customerFull) msg += customerFull;
        msg += `\nסוכן אישי ייצור איתך קשר בהקדם עם כל הפרטים וההמלצות.\n`;
      } else if (request.type === "explore") {
        // Explore: customerFull already carries the full destination list + header
        msg += customerFull || `\n⚠️ לא נמצאו יעדים. צור קשר לקבלת עזרה.\n`;
      } else if (isAuto) {
        // Auto: free-text request, no structured route. customerFull carries the full answer.
        msg += `הנה *הפרטים המלאים* שלך:\n`;
        msg += customerFull || `\n⚠️ לא נמצאו פרטי טיסות. צור קשר לקבלת עזרה.\n`;
      } else {
        msg += `הנה *הפרטים המלאים* שלך:\n\n`;
        msg += `✈️ *${heCity(request.from_iata)} → ${heCity(request.to_iata)}*\n`;
        msg += `🔄 ${tripLabel(request)}\n`;
        msg += `📅 ${request.depart_date}${request.return_date ? " — " + request.return_date : ""}\n`;
        msg += `👥 ${request.adults} מבוגרים${request.children ? " + " + request.children + " ילדים" : ""}\n`;
        if (customerFull) msg += customerFull;
        else msg += `\n⚠️ לא נמצאו פרטי טיסות. צור קשר לקבלת עזרה.\n`;
      }

      msg += `\n⚠️ *שים לב:*\n`;
      msg += `• המחירים נכונים לרגע החיפוש ועשויים להשתנות\n`;
      msg += `• אנחנו מאתרים טיסות — ההזמנה מתבצעת ישירות מול חברת התעופה או אתר ההזמנות\n`;
      msg += `• כבודה, בחירת מושב ותוספות נוספות עשויים להיות בתשלום נפרד\n`;
      msg += `\n💡 *טיפ:* הזמן מוקדם — המחירים עשויים להשתנות!\n\n`;
      msg += `שאלות? פשוט שלח הודעה 😊\n\n📋 מספר בקשה: ${requestId}\n`;
      msg += `_צייד טיסות ✈️ — תודה שבחרת בנו!_`;

      const sendRes = await sendFlight(
        settings, { phone: request.whatsapp, email: request.email }, "full",
        { name: request.name, details: customerFull || "הפרטים המלאים יישלחו אליך בנפרד בהקדם." },
      );
      if (sendRes.ok) {
        await sb.from("requests").update({
          status: "sent",
          sent_at: new Date().toISOString(),
        }).eq("id", requestId);
      } else {
        logError("payment.whatsapp_send", sendRes.error, { request_id: requestId });
      }

      // Notify admin
      if (settings.admin_email) {
        const adminMsg =
          `💳 *תשלום התקבל!*\n\n` +
          `👤 ${request.name} (${request.whatsapp})\n` +
          (isVip
            ? `👑 VIP — בקשה: ${(request.notes || "").slice(0, 100)}\n`
            : isAuto
            ? `🔎 אוטומטי — בקשה: ${(request.notes || "").slice(0, 100)}\n`
            : `✈️ ${heCity(request.from_iata)} → ${heCity(request.to_iata)}\n`) +
          `💰 ₪${amountPaid}\n📋 בקשה: ${requestId.slice(0, 8)}\n\n` +
          `${sendRes.ok ? "✅ פרטי הטיסות נשלחו ללקוח." : "⚠️ שליחת ההודעה ללקוח נכשלה — בדוק ידנית."}\n` +
          `_צייד טיסות ✈️_`;
        await sendNotice(settings, settings.admin_email, "💳 תשלום התקבל — צייד טיסות", adminMsg);
      }
    }

    // ---- GET: redirect to SPA success page ----
    if (req.method === "GET") {
      const siteUrl = settings.site_url || "https://tmarchum.github.io/flight-hunter";
      return new Response(null, {
        status: 302,
        headers: { Location: `${siteUrl}?page=payment-success&request_id=${requestId}` },
      });
    }

    return jsonResponse({ success: true, request_id: requestId, status: "sent" });
  } catch (err) {
    logError("handle_payment", err);
    return jsonResponse({ error: String(err) }, 500);
  }
});
