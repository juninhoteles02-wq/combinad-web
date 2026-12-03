// Fumaça de ponta a ponta: carrega o servidor de verdade (index.js) com Google, OpenAI, Express e
// WhatsApp falsos, manda webhooks como a Meta manda e confere o que sairia para o cliente.
// Pega erro de "montagem" (ex.: função que não existe) que os testes de pedaços não pegam.
const assert = require("assert");
Object.assign(process.env, {
  ELIAS_PHONE_NUMBER_ID: "PNID", ELIAS_CALENDAR_ID: "cal@teste", ELIAS_OWNER_PHONE: "5521900000000",
  ELIAS_OWNER_CODE: "4321", GOOGLE_KEY_PATH: "x.json", OPENAI_API_KEY: "sk-teste", WHATSAPP_TOKEN: "t", PAUSA_LEMBRETES_MS: "0",
});
const events = require("./fakeGoogle").instalarGoogleFalso();

// Express falso: guarda as rotas
const rotas = {};
const fakeExpress = () => ({ use() {}, get(p, h) { rotas[`GET ${p}`] = h; }, post(p, h) { rotas[`POST ${p}`] = h; }, listen(_, cb) { if (cb) cb(); } });
fakeExpress.json = () => {}; fakeExpress.urlencoded = () => {}; fakeExpress.static = () => {};
require.cache[require.resolve("express")] = { id: "express", filename: "express", loaded: true, exports: fakeExpress };

// OpenAI falsa: roteiro de respostas
const chamadasIA = [];
let roteiro = [];
class FakeOpenAI { constructor() { this.chat = { completions: { create: async (req) => { chamadasIA.push(req); const r = roteiro.shift() || { content: "Certo!" }; return { choices: [{ message: { role: "assistant", content: r.content || null, tool_calls: r.tool_calls } }] }; } } }; } }
require.cache[require.resolve("openai")] = { id: "openai", filename: "openai", loaded: true, exports: FakeOpenAI };

// WhatsApp falso
const enviados = [];
global.fetch = async (url, opt) => { const b = JSON.parse(opt.body); enviados.push(b); return { ok: true, status: 200, text: async () => "{}" }; };

require("../src/index.js");
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const res = () => ({ codigo: null, corpo: null, sendStatus(c) { this.codigo = c; return this; }, status(c) { this.codigo = c; return this; }, send(b) { this.corpo = b; if (this.codigo == null) this.codigo = 200; return this; }, json(b) { this.corpo = b; return this; } });
let nId = 0;
const webhook = (from, texto) => rotas["POST /webhook"]({ body: { entry: [{ changes: [{ value: { metadata: { phone_number_id: "PNID" }, messages: [{ id: `m${++nId}`, from, type: "text", text: { body: texto } }] } }] }] } }, res());

(async () => {
  // 1) /saude: agenda responde
  await espera(50);
  const r1 = res(); await rotas["GET /saude"]({}, r1);
  assert.strictEqual(r1.codigo, 200, `saude: ${r1.corpo}`);

  // 2) duas mensagens seguidas do mesmo cliente = um turno de IA e uma resposta
  const amanha = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  roteiro = [{ content: "Show! Qual horário?" }];
  webhook("5521911112222", "Oi");
  webhook("5521911112222", "quero corte amanhã");
  await espera(2500);
  assert.strictEqual(chamadasIA.length, 1, `esperava 1 chamada à IA, veio ${chamadasIA.length}`);
  const ultimaUser = chamadasIA[0].messages.filter((m) => m.role === "user").pop().content;
  assert(ultimaUser.includes("Oi") && ultimaUser.includes("quero corte amanhã"), "as duas mensagens chegam juntas à IA");
  const textos = enviados.filter((b) => b.to === "5521911112222" && b.type === "text");
  assert.strictEqual(textos.length, 1);
  assert.strictEqual(textos[0].text.body, "Show! Qual horário?");

  // 3) agendamento pela ferramenta, com Rate Limit no meio: grava mesmo assim
  events.falharProximas = 1;
  roteiro = [
    { tool_calls: [{ id: "c1", type: "function", function: { name: "criar_agendamento", arguments: JSON.stringify({ data: amanha, hora: "10:00", servico: "Corte", nome_cliente: "Ana" }) } }] },
    { content: "Marcado!" },
  ];
  const dia = new Date(`${amanha}T12:00:00-03:00`).getDay();
  webhook("5521911112222", "10h, meu nome é Ana");
  await espera(6000);
  const marcados = events.itens.filter((e) => e.start && e.start.dateTime && e.start.dateTime.startsWith(`${amanha}T10:00`));
  if ([2, 3, 4, 5, 6].includes(dia)) assert.strictEqual(marcados.length, 1, "agendamento gravado");
  assert(enviados.some((b) => b.type === "text" && /Marcado!|problema/.test(b.text.body)));

  // 4) clique em botão de serviço é respondido pelo código, sem IA
  const antes = chamadasIA.length;
  webhook("5521933334444", "Corte + Barba");
  await espera(2000);
  assert.strictEqual(chamadasIA.length, antes, "toque no botão não chama a IA");
  assert(enviados.some((b) => b.to === "5521933334444" && /Corte \+ Barba/.test(b.text && b.text.body)));

  console.log("ok: servidor de ponta a ponta (saúde, fila, agendamento com rate limit, botão)");
  process.exit(0);
})().catch((e) => { console.error("FALHOU:", e); process.exit(1); });
