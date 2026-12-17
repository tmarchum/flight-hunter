// =============================================================
// admin-gate — independent Google sign-in gate for the צייד טיסות admin panel
// -------------------------------------------------------------
// Fully isolated from vaad1: does NOT use the shared Supabase Auth Google
// provider. Verifies a Google ID token (from Google Identity Services in the
// browser) against Google's own tokeninfo endpoint, checks the email against
// the fh_admin_users allowlist, and issues a short-lived HS256 session token.
// All admin operations are then performed server-side with the service role,
// so the 8 admin RPCs can be revoked from anon (the browser can't call them directly).
//
// Secrets (flight-hunter only — never touches vaad1):
//   FH_GOOGLE_CLIENT_ID    — the flight-hunter Google OAuth client id (public)
//   FH_ADMIN_JWT_SECRET    — random secret for signing session tokens
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — auto-injected by the Edge runtime
// =============================================================
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { create, verify, getNumericDate } from "https://deno.land/x/djwt@v3.0.2/mod.ts";

const GOOGLE_CLIENT_ID = Deno.env.get("FH_GOOGLE_CLIENT_ID") ?? "";
const JWT_SECRET_RAW = Deno.env.get("FH_ADMIN_JWT_SECRET") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "https://stncskqjrmecjckxldvi.supabase.co";
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const SESSION_TTL_SECONDS = 60 * 60 * 10; // 10 hours

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-fh-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });

const admin = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });

// HS256 signing key for our own session tokens.
const jwtKey = await crypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(JWT_SECRET_RAW),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign", "verify"],
);

// ---- helpers ---------------------------------------------------------------

/** Verify a Google ID token and return the verified, lowercased email. */
async function verifyGoogleIdToken(idToken: string): Promise<string> {
  if (!idToken) throw new Error("missing id_token");
  const r = await fetch(
    "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken),
  );
  if (!r.ok) throw new Error("google token rejected");
  const p = await r.json();
  if (p.aud !== GOOGLE_CLIENT_ID) throw new Error("token audience mismatch");
  const verified = p.email_verified === true || p.email_verified === "true";
  if (!verified || !p.email) throw new Error("email not verified");
  // exp is seconds; tokeninfo already rejects expired tokens, but double-check.
  if (p.exp && Number(p.exp) * 1000 < Date.now()) throw new Error("token expired");
  return String(p.email).toLowerCase();
}

type AdminRow = { email: string; is_owner: boolean };

async function lookupAdmin(email: string): Promise<AdminRow | null> {
  const { data } = await admin
    .from("fh_admin_users")
    .select("email,is_owner")
    .eq("email", email.toLowerCase())
    .maybeSingle();
  return data as AdminRow | null;
}

async function issueSession(row: AdminRow): Promise<string> {
  return await create(
    { alg: "HS256", typ: "JWT" },
    { email: row.email, is_owner: !!row.is_owner, exp: getNumericDate(SESSION_TTL_SECONDS) },
    jwtKey,
  );
}

/** Validate the x-fh-token session header; re-check the user is still an admin. */
async function requireSession(req: Request): Promise<AdminRow> {
  const token = req.headers.get("x-fh-token") || "";
  if (!token) throw new Error("no session");
  let payload: Record<string, unknown>;
  try {
    payload = await verify(token, jwtKey);
  } catch {
    throw new Error("invalid session");
  }
  const email = String(payload.email || "").toLowerCase();
  const row = await lookupAdmin(email); // ensures a removed admin loses access immediately
  if (!row) throw new Error("not an admin");
  return row;
}

/** The admin password still guards the existing RPCs; read it with the service role. */
async function getAdminPassword(): Promise<string> {
  const { data, error } = await admin
    .from("settings")
    .select("value")
    .eq("key", "admin_password")
    .single();
  if (error || !data) throw new Error("admin password not configured");
  return data.value as string;
}

const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || "");

// ---- handler ---------------------------------------------------------------

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method not allowed" }, 405);

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "bad json" }, 400);
  }
  const action = String(body.action || "");

  try {
    // ---- login: no session required --------------------------------------
    if (action === "login") {
      const email = await verifyGoogleIdToken(String(body.id_token || ""));
      const row = await lookupAdmin(email);
      if (!row) return json({ ok: false, error: "האימייל אינו מורשה לפאנל הניהול" }, 403);
      const token = await issueSession(row);
      return json({ ok: true, data: { token, email: row.email, is_owner: !!row.is_owner } });
    }

    // ---- everything below requires a valid session -----------------------
    const me = await requireSession(req);
    const pw = await getAdminPassword();

    switch (action) {
      case "me":
        return json({ ok: true, data: { email: me.email, is_owner: me.is_owner } });

      case "requests_list": {
        const { data, error } = await admin.rpc("get_admin_requests", { p_password: pw });
        if (error) throw error;
        return json({ ok: true, data: data || [] });
      }
      case "request_update": {
        const fields = (body.fields as Record<string, unknown>) || {};
        const { error } = await admin.rpc("update_admin_request", {
          p_password: pw,
          p_id: body.id,
          p_status: fields.p_status ?? null,
          p_admin_notes: fields.p_admin_notes ?? null,
          p_sent_at: fields.p_sent_at ?? null,
          p_paid_at: fields.p_paid_at ?? null,
        });
        if (error) throw error;
        return json({ ok: true, data: null });
      }
      case "settings_get": {
        const { data, error } = await admin.rpc("get_admin_settings", { p_password: pw });
        if (error) throw error;
        const out = { ...(data || {}) } as Record<string, unknown>;
        delete out.admin_password; // now an internal secret; never expose to the browser
        return json({ ok: true, data: out });
      }
      case "setting_set": {
        const key = String(body.key || "");
        if (key === "admin_password") {
          return json({ ok: false, error: "סיסמת המנהל מנוהלת בצד-שרת ואינה ניתנת לעריכה כאן" }, 400);
        }
        const { error } = await admin.rpc("set_admin_setting", {
          p_password: pw,
          p_key: key,
          p_value: body.value,
        });
        if (error) throw error;
        return json({ ok: true, data: null });
      }
      case "nudnik_list": {
        const { data, error } = await admin.rpc("get_nudnik_watches", { p_password: pw });
        if (error) throw error;
        return json({ ok: true, data: data || [] });
      }
      case "nudnik_create": {
        const { data, error } = await admin.rpc("create_nudnik_watch", {
          p_password: pw,
          p_patch: body.patch,
        });
        if (error) throw error;
        return json({ ok: true, data });
      }
      case "nudnik_update": {
        const { data, error } = await admin.rpc("set_nudnik_watch", {
          p_password: pw,
          p_id: body.id,
          p_patch: body.patch,
        });
        if (error) throw error;
        return json({ ok: true, data });
      }
      case "nudnik_delete": {
        const { error } = await admin.rpc("delete_nudnik_watch", {
          p_password: pw,
          p_id: body.id,
        });
        if (error) throw error;
        return json({ ok: true, data: null });
      }

      // ---- admin management (owner only for writes) ----------------------
      case "admins_list": {
        const { data, error } = await admin
          .from("fh_admin_users")
          .select("email,is_owner,added_by,created_at")
          .order("created_at", { ascending: true });
        if (error) throw error;
        return json({ ok: true, data: data || [] });
      }
      case "admin_add": {
        if (!me.is_owner) return json({ ok: false, error: "רק בעל-ההרשאה יכול להוסיף מנהלים" }, 403);
        const email = String(body.email || "").trim().toLowerCase();
        if (!isEmail(email)) return json({ ok: false, error: "אימייל לא תקין" }, 400);
        const { error } = await admin
          .from("fh_admin_users")
          .upsert({ email, is_owner: false, added_by: me.email }, { onConflict: "email", ignoreDuplicates: true });
        if (error) throw error;
        return json({ ok: true, data: null });
      }
      case "admin_remove": {
        if (!me.is_owner) return json({ ok: false, error: "רק בעל-ההרשאה יכול להסיר מנהלים" }, 403);
        const email = String(body.email || "").trim().toLowerCase();
        const target = await lookupAdmin(email);
        if (!target) return json({ ok: true, data: null }); // already gone
        if (target.is_owner) return json({ ok: false, error: "לא ניתן להסיר בעל-הרשאה" }, 400);
        const { error } = await admin.from("fh_admin_users").delete().eq("email", email).eq("is_owner", false);
        if (error) throw error;
        return json({ ok: true, data: null });
      }

      default:
        return json({ ok: false, error: "unknown action" }, 400);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const authErr = /session|admin|audience|verified|token/i.test(msg);
    return json({ ok: false, error: msg }, authErr ? 401 : 500);
  }
});
