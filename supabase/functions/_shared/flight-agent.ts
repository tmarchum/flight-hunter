// =============================================================
// Shared conversational flight agent.
// Free-text Hebrew (multi-turn) → Claude + a real search_flights tool
// backed by SerpApi (Google Flights) → concise Hebrew answer.
//
// Stateless: the caller passes the conversation so far (text turns only)
// and gets back the final assistant text. The tool-use loop runs on top
// of that history each call; intermediate tool calls are NOT persisted.
// =============================================================
import { fetchWithTimeout, logError } from "./utils.ts";

const AGENT_MODEL = "claude-haiku-4-5-20251001";
const DEADLINE_MS = 20_000; // keep WhatsApp replies snappy + inside Edge budget
const MAX_TURNS = 4;
const MAX_SEARCHES = 4;

const SEARCH_TOOL = {
  name: "search_flights",
  description:
    "חיפוש טיסות אמיתי דרך Google Flights. מקבל קודי IATA (3 אותיות) של שדות תעופה, תאריך יציאה (YYYY-MM-DD), ואופציונלית תאריך חזרה. מחזיר את הטיסות הזולות ביותר עם מחיר (USD), חברה, מספר עצירות ושעות. לטיסת הלוך-ושוב אפשר תאריך חזרה, או קריאה לכל כיוון.",
  input_schema: {
    type: "object",
    properties: {
      from_iata: { type: "string", description: "IATA code of origin airport, e.g. TLV" },
      to_iata: { type: "string", description: "IATA code of destination airport, e.g. ATH" },
      date: { type: "string", description: "Departure date YYYY-MM-DD" },
      return_date: { type: "string", description: "Optional return date YYYY-MM-DD for round trips" },
      adults: { type: "integer", description: "Number of adult passengers (default 1)" },
    },
    required: ["from_iata", "to_iata", "date"],
  },
};

async function serpSearch(
  serpKey: string,
  inp: { from_iata: string; to_iata: string; date: string; return_date?: string; adults?: number },
): Promise<any> {
  const params = new URLSearchParams({
    engine: "google_flights",
    departure_id: String(inp.from_iata).toUpperCase(),
    arrival_id: String(inp.to_iata).toUpperCase(),
    outbound_date: inp.date,
    type: inp.return_date ? "1" : "2",
    adults: String(inp.adults || 1),
    currency: "USD",
    api_key: serpKey,
  });
  if (inp.return_date) params.set("return_date", inp.return_date);

  const r = await fetchWithTimeout(`https://serpapi.com/search.json?${params}`, { timeoutMs: 15_000 });
  if (!r.ok) return { error: `serpapi http ${r.status}` };
  const d = await r.json();
  if (d.error) return { error: String(d.error) };

  const flights = [...(d.best_flights || []), ...(d.other_flights || [])]
    .filter((f: any) => {
      const cls = (f.flights?.[0]?.travel_class || "").toLowerCase();
      return !cls.includes("business") && !cls.includes("first") && !cls.includes("premium");
    })
    .slice(0, 6)
    .map((f: any) => ({
      price_usd: f.price,
      airline: f.flights?.[0]?.airline,
      stops: (f.flights?.length || 1) - 1,
      depart: f.flights?.[0]?.departure_airport?.time,
      arrive: f.flights?.[f.flights.length - 1]?.arrival_airport?.time,
      duration_min: f.total_duration,
    }));
  return { count: flights.length, flights };
}

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export async function runFlightAgent(opts: {
  claudeKey: string;
  serpKey: string;
  history: ChatTurn[]; // conversation so far, ending with the latest user message
  adults?: number;
  model?: string;
}): Promise<{ reply: string; cheapest: number | null; error?: string }> {
  if (!opts.claudeKey || !opts.serpKey) {
    return { reply: "", cheapest: null, error: "missing claude or serpapi key" };
  }
  const today = new Date().toISOString().slice(0, 10);
  const system =
    `אתה "צייד טיסות" — עוזר AI ישראלי שמוצא טיסות זולות, בשיחת WhatsApp. היום ${today}.\n` +
    `אנחנו עוסקים אך ורק בטיסות (לא מלונות/רכב/חבילות). אם נשאלת על משהו אחר — החזר בעדינות לנושא הטיסות.\n` +
    `כללי עבודה:\n` +
    `1. הבן את הבקשה מתוך כל השיחה: מוצא, יעד, תאריכים, נוסעים, העדפות. אם לא צוין מוצא — הנח תל אביב (TLV).\n` +
    `2. המר שמות ערים לקודי IATA בעצמך (אתונה=ATH, לונדון=LHR, רומא=FCO, פריז=CDG, ניו יורק=JFK וכו').\n` +
    `3. אם תאריך מעורפל ("סוף דצמבר", "בקיץ") — בחר תאריך קונקרטי סביר. התאריך חייב להיות עתידי (אחרי ${today}); אם חודש/תאריך בלי שנה כבר עבר השנה — קח את השנה הבאה. לעולם אל תחפש תאריך שעבר.\n` +
    `4. חובה לקרוא לכלי search_flights לקבלת מחירים אמיתיים לפני שאתה נותן מחירים. אל תמציא מחירים.\n` +
    `5. אם חסר פרט אחד בלבד וקריטי (למשל אין יעד) — שאל שאלה קצרה אחת במקום לנחש. אחרת הנח הנחה סבירה, חפש, וציין מה הנחת.\n` +
    `6. אם חיפוש החזיר 0 תוצאות — ודא שהתאריך עתידי וקוד היעד תקין, ונסה שוב לפני שאתה מוותר.\n\n` +
    `סגנון תשובה ל-WhatsApp: קצר וברור, שורות קצרות, אימוג'ים מתונים. עד 3-4 טיסות מובילות, כל אחת: חברה | $ | ישירה/עצירות | שעות. בלי markdown ובלי כוכביות. ציין בקצרה אם בחרת תאריך/הנחת הנחה.\n` +
    `ענה תמיד בעברית.`;

  const messages: any[] = opts.history.map((t) => ({ role: t.role, content: t.text }));
  const deadline = Date.now() + DEADLINE_MS;
  let cheapest: number | null = null;
  let searches = 0;

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (Date.now() > deadline) {
        return { reply: "", cheapest, error: "agent: deadline before final" };
      }
      const resp = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": opts.claudeKey,
          "anthropic-version": "2023-06-01",
        },
        timeoutMs: 18_000,
        body: JSON.stringify({
          model: opts.model || AGENT_MODEL,
          max_tokens: 1200,
          system,
          tools: [SEARCH_TOOL],
          messages,
        }),
      });
      const data = await resp.json();
      if (data.error) {
        return { reply: "", cheapest, error: `agent api: ${data.error.type || ""}: ${(data.error.message || "").slice(0, 200)}` };
      }

      messages.push({ role: "assistant", content: data.content });
      const toolUses = (data.content || []).filter((b: any) => b.type === "tool_use");

      if (toolUses.length === 0) {
        const text = (data.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
        if (text) return { reply: text, cheapest };
        return { reply: "", cheapest, error: "agent: empty final message" };
      }

      const results: any[] = [];
      for (const tu of toolUses) {
        const inp = tu.input || {};
        let out: any;
        if (searches >= MAX_SEARCHES) {
          out = { error: "search budget exceeded — answer with what you already have" };
        } else if (!inp.from_iata || !inp.to_iata || !inp.date) {
          out = { error: "missing from_iata / to_iata / date" };
        } else {
          searches++;
          out = await serpSearch(opts.serpKey, { ...inp, adults: opts.adults || inp.adults || 1 });
          const top = out.flights?.[0]?.price_usd;
          if (typeof top === "number" && (cheapest === null || top < cheapest)) cheapest = top;
        }
        results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) });
      }
      messages.push({ role: "user", content: results });
    }
    return { reply: "", cheapest, error: "agent: max turns reached" };
  } catch (e) {
    logError("flight_agent", e);
    return { reply: "", cheapest, error: `agent: ${e instanceof Error ? e.message : String(e)}` };
  }
}
