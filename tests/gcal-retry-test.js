// O googleapis põe os métodos no protótipo de uma classe. O envoltório precisa achá-los mesmo assim.
const { comNovaTentativa } = require("../src/googleCalendar");
class Events { constructor() { this.n = 0; } async list(p) { if (++this.n < 2) throw Object.assign(new Error("Rate Limit Exceeded"), { code: 403 }); return { data: { items: [p.calendarId] } }; } async patch() { return { data: { ok: 1 } }; } }
(async () => {
  const cal = comNovaTentativa({ events: new Events(), calendars: {} });
  if (typeof cal.events.list !== "function" || typeof cal.events.patch !== "function") throw new Error("métodos sumiram");
  const r = await cal.events.list({ calendarId: "x" });
  if (r.data.items[0] !== "x") throw new Error("retorno errado");
  console.log("ok: envoltório do Calendar mantém métodos do protótipo e tenta de novo");
})().catch((e) => { console.error(e); process.exit(1); });
