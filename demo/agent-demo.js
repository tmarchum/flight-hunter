// =============================================================
// Flight Hunter — agentic demo (the "Instinct" model, on our own engine)
// Free-text Hebrew request → Claude agent with a search_flights tool
// backed by SerpApi (Google Flights) → final Hebrew answer.
//
// Run:  node agent-demo.js "טיסה זולה מתל אביב לאתונה סוף דצמבר"
// =============================================================

const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;
const SERPAPI_KEY   = process.env.SERPAPI_KEY;
const MODEL = "claude-haiku-4-5-20251001";

// ---- Tool implementation: real flight search via SerpApi -----------------
async function searchFlights({ from_iata, to_iata, date, return_date, adults = 1 }) {
  const params = new URLSearchParams({
    engine: "google_flights",
    departure_id: from_iata,
    arrival_id: to_iata,
    outbound_date: date,
    type: return_date ? "1" : "2",
    adults: String(adults),
    currency: "USD",
    api_key: SERPAPI_KEY,
  });
  if (return_date) params.set("return_date", return_date);

  const r = await fetch(`https://serpapi.com/search.json?${params}`);
  const d = await r.json();
  if (d.error) return { error: d.error };

  const flights = [...(d.best_flights || []), ...(d.other_flights || [])]
    .filter((f) => {
      const cls = (f.flights?.[0]?.travel_class || "").toLowerCase();
      return !cls.includes("business") && !cls.includes("first") && !cls.includes("premium");
    })
    .slice(0, 6)
    .map((f) => ({
      price_usd: f.price,
      airline: f.flights?.[0]?.airline,
      stops: (f.flights?.length || 1) - 1,
      depart: f.flights?.[0]?.departure_airport?.time,
      arrive: f.flights?.[f.flights.length - 1]?.arrival_airport?.time,
      duration_min: f.total_duration,
    }));
  return { count: flights.length, flights };
}

const TOOLS = [{
  name: "search_flights",
  description: "חיפוש טיסות אמיתי דרך Google Flights. מקבל קודי IATA (3 אותיות) של שדות תעופה, תאריך יציאה (YYYY-MM-DD), ואופציונלית תאריך חזרה. מחזיר את הטיסות הזולות ביותר עם מחיר, חברה, עצירות ושעות.",
  input_schema: {
    type: "object",
    properties: {
      from_iata: { type: "string", description: "IATA code of origin airport, e.g. TLV" },
      to_iata:   { type: "string", description: "IATA code of destination airport, e.g. ATH" },
      date:      { type: "string", description: "Departure date YYYY-MM-DD" },
      return_date: { type: "string", description: "Optional return date YYYY-MM-DD for round trips" },
      adults:    { type: "integer", description: "Number of adult passengers (default 1)" },
    },
    required: ["from_iata", "to_iata", "date"],
  },
}];

const SYSTEM = `אתה "צייד טיסות" — עוזר AI ישראלי למציאת טיסות זולות. היום ${new Date().toISOString().slice(0,10)}.
המשתמש כותב בקשה חופשית בעברית. תפקידך:
1. להבין את הבקשה (מוצא, יעד, תאריכים, נוסעים). אם לא צוין שדה תעופה מוצא, הנח תל אביב (TLV).
2. להמיר שמות ערים לקודי IATA בעצמך (אתה מכיר אותם: אתונה=ATH, לונדון=LHR, רומא=FCO, פריז=CDG וכו').
3. לקרוא לכלי search_flights עם הפרטים. אם התאריך מעורפל ("סוף דצמבר") — בחר תאריך קונקרטי סביר.
4. להחזיר תשובה סופית בעברית: היעד, התאריך, והטיסות הזולות (מחיר, חברה, עצירות, שעות). קצר וברור, עם אימוג'ים מתונים.
ענה תמיד בעברית.`;

async function anthropic(messages) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 1200, system: SYSTEM, tools: TOOLS, messages }),
  });
  return r.json();
}

async function run(userText) {
  console.log(`\n🧑 לקוח: ${userText}\n`);
  const messages = [{ role: "user", content: userText }];

  for (let turn = 0; turn < 5; turn++) {
    const resp = await anthropic(messages);
    if (resp.error) { console.log("❌ Anthropic error:", resp.error); return; }

    messages.push({ role: "assistant", content: resp.content });

    const toolUses = (resp.content || []).filter((b) => b.type === "tool_use");
    if (toolUses.length === 0) {
      const text = (resp.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      console.log(`🤖 צייד טיסות:\n${text}\n`);
      return;
    }

    const results = [];
    for (const tu of toolUses) {
      console.log(`🔎 מחפש: ${tu.input.from_iata}→${tu.input.to_iata} ${tu.input.date}${tu.input.return_date ? " ⇄ " + tu.input.return_date : ""}`);
      const out = await searchFlights(tu.input);
      console.log(`   ↳ ${out.error ? "שגיאה: " + out.error : out.count + " תוצאות, מ-$" + (out.flights?.[0]?.price_usd ?? "?")}`);
      results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
}

const q = process.argv.slice(2).join(" ") || "טיסה זולה מתל אביב לאתונה בסוף דצמבר";
run(q).catch((e) => console.error(e));
