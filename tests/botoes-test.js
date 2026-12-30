const assert = require("assert");
const { ePerguntaDeServico } = require("../src/botoes");
const sv = { Corte: {}, Barba: {}, "Corte + Barba": {} };
assert(ePerguntaDeServico("Qual serviço você quer?", sv));
assert(ePerguntaDeServico("Beleza! Que serviço vai ser hoje?", sv));
assert(ePerguntaDeServico("Posso fazer Corte, Barba ou Corte + Barba. Qual prefere?", sv));
assert(!ePerguntaDeServico("Pronto, seu Corte está agendado para terça às 10h!", sv));
assert(!ePerguntaDeServico("Qual horário fica melhor pra você?", sv));
assert(!ePerguntaDeServico("O Corte custa R$ 30.", sv));
console.log("botoes-test OK");

// ---- tabela de preços em imagem ----
(async () => {
  const assert = require("assert");
  const { buildTools } = require("../src/tools");
  const { CLIENTS } = require("../src/config");
  const { clientRules } = require("../src/prompts");
  const elias = CLIENTS.find((c) => c.id === "elias") || CLIENTS[0];
  let enviada = 0;
  const ctx = { enviarTabela: async () => { enviada++; return true; } };
  const tool = buildTools(elias, "5521999990000", ctx).find((t) => t.name === "enviar_tabela_precos");
  assert.ok(tool, "o Elias deve ter a ferramenta da tabela");
  assert.deepStrictEqual(await tool.execute(), { ok: true, aviso: "Imagem e botões de serviço enviados ao cliente. Não escreva nada; responda vazio." });
  assert.strictEqual(enviada, 1);
  const falha = await buildTools(elias, "5521999990000", { enviarTabela: async () => false }).find((t) => t.name === "enviar_tabela_precos").execute();
  assert.strictEqual(falha.ok, false);
  const semImagem = { ...elias, images: undefined };
  assert.ok(!buildTools(semImagem, "5521999990000", {}).some((t) => t.name === "enviar_tabela_precos"), "sem imagem, sem a ferramenta");
  assert.ok(clientRules(elias, "5521999990000", "", null, null).includes("enviar_tabela_precos"));
  assert.ok(!clientRules(semImagem, "5521999990000", "", null, null).includes("enviar_tabela_precos"));
  const fs = require("fs"), path = require("path");
  const f = path.join(__dirname, "..", "media", elias.images.tabela);
  assert.ok(fs.existsSync(f) && fs.statSync(f).size < 5 * 1024 * 1024, "imagem existe e tem menos de 5 MB");
  console.log("OK: tabela de preços em imagem");
})().catch((e) => { console.error(e); process.exit(1); });

// ---- nota interna não vira resposta nem fica no histórico ----
(() => {
  const assert = require("assert");
  const { ehMarcadorInterno, limparHistorico } = require("../src/historicoLimpo");
  assert.ok(ehMarcadorInterno("(opções de serviço enviadas por botões)"));
  assert.ok(ehMarcadorInterno("  (botões enviados)  "));
  assert.ok(!ehMarcadorInterno("Oi! Posso te ajudar?"));
  assert.ok(!ehMarcadorInterno("O corte custa R$ 35 (sem barba)."));
  assert.ok(!ehMarcadorInterno(""));
  const h = limparHistorico([
    { role: "user", content: "oi" },
    { role: "assistant", content: "(opções de serviço enviadas por botões)" },
    { role: "assistant", content: "Posso ajudar?" },
  ]);
  assert.deepStrictEqual(h.map((m) => m.content), ["oi", "Posso ajudar?"]);
  console.log("OK: marcador interno fora do histórico e das respostas");
})();

// ---- botões com a imagem no topo (mesma mensagem) ----
(async () => {
  const assert = require("assert");
  const { env } = require("../src/config");
  const wa = require("../src/whatsapp");
  env.whatsappToken = "token-falso";
  const fetchOriginal = global.fetch;
  let corpo = null;
  global.fetch = async (url, opts) => { corpo = JSON.parse(opts.body); return { ok: true, status: 200, text: async () => "" }; };
  try {
    assert.strictEqual(await wa.sendButtons("PN", "5521999990000", "Escolha", [{ id: "Corte", title: "Corte" }], "https://x.test/midia/t.jpg"), true);
    assert.deepStrictEqual(corpo.interactive.header, { type: "image", image: { link: "https://x.test/midia/t.jpg" } });
    assert.strictEqual(corpo.interactive.action.buttons.length, 1);
    await wa.sendButtons("PN", "5521999990000", "Escolha", [{ id: "Corte", title: "Corte" }]);
    assert.strictEqual(corpo.interactive.header, undefined, "sem imagem, sem header");
    console.log("OK: botões com imagem no topo");
  } finally { global.fetch = fetchOriginal; }
})().catch((e) => { console.error(e); process.exit(1); });

// ---- "Outros serviços": 3 botões + lista ----
(async () => {
  await new Promise((r) => setTimeout(r, 300)); // espera o bloco anterior terminar (os dois trocam o fetch global)
  const assert = require("assert");
  const { opcoesServico, eOutrosServicos } = require("../src/botoes");
  const { CLIENTS } = require("../src/config");
  const { buildTools } = require("../src/tools");
  const elias = CLIENTS.find((c) => c.id === "elias") || CLIENTS[0];
  const o = opcoesServico(elias);
  assert.strictEqual(o.botoes.length, 3, "WhatsApp aceita no máximo 3 botões");
  assert.deepStrictEqual(o.botoes.map((b) => b.title), ["Corte", "Corte + Barba", "Outros serviços"]);
  assert.deepStrictEqual(o.restantes, ["Barba", "Corte simples", "Acabamentos"]);
  assert.ok(eOutrosServicos("Outros serviços") && eOutrosServicos("outros servicos") && !eOutrosServicos("Corte"));
  // com até 3 serviços, sem "Outros"
  const pequeno = { services: { A: { min: 30, price: 1 }, B: { min: 30, price: 2 } } };
  assert.deepStrictEqual(opcoesServico(pequeno).botoes.map((b) => b.title), ["A", "B"]);
  assert.deepStrictEqual(opcoesServico(pequeno).restantes, []);
  // nomes próprios não viram "Corte"
  const { normServico } = require("../src/tools");
  if (normServico) {
    assert.strictEqual(normServico(elias, "Corte simples"), "Corte simples");
    assert.strictEqual(normServico(elias, "Acabamentos"), "Acabamentos");
    assert.strictEqual(normServico(elias, "corte"), "Corte");
    assert.strictEqual(normServico(elias, "corte e barba"), "Corte + Barba");
    assert.strictEqual(normServico(elias, "barba"), "Barba");
  }
  // sendList: payload e leitura da resposta
  const { env } = require("../src/config");
  const wa = require("../src/whatsapp");
  env.whatsappToken = "token-falso";
  const f0 = global.fetch; let corpo;
  global.fetch = async (u, op) => { corpo = JSON.parse(op.body); return { ok: true, status: 200, text: async () => "" }; };
  try {
    await wa.sendList("PN", "5521999990000", "Escolha", "Ver serviços", [{ id: "Barba", title: "Barba", description: "R$ 25 · 30 min" }]);
    assert.strictEqual(corpo.interactive.type, "list");
    assert.strictEqual(corpo.interactive.action.sections[0].rows[0].description, "R$ 25 · 30 min");
  } finally { global.fetch = f0; }
  const msgs = wa.parseIncoming({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "PN" }, messages: [{ from: "5521", id: "w1", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "Barba", title: "Barba" } } }] } }] }] });
  assert.strictEqual(msgs[0].text, "Barba");
  console.log("OK: Outros serviços (3 botões + lista)");
})().catch((e) => { console.error(e); process.exit(1); });

// ---- toque em botão de serviço vira pedido claro ----
(() => {
  const assert = require("assert");
  const { nomeDeServico } = require("../src/botoes");
  const sv = { Corte: {}, "Corte + Barba": {}, Acabamentos: {} };
  assert.strictEqual(nomeDeServico("Corte + Barba", sv), "Corte + Barba");
  assert.strictEqual(nomeDeServico("acabamentos", sv), "Acabamentos");
  assert.strictEqual(nomeDeServico("quero um corte amanhã", sv), null);
  console.log("OK: toque no botão de serviço é reconhecido");
})();

// ---- cliente que já disse o serviço não recebe tabela/botões ----
(() => {
  const assert = require("assert");
  const { jaDisseOServico } = require("../src/botoes");
  assert.ok(jaDisseOServico("Oi, quero corte+barba hoje 16h"));
  assert.ok(jaDisseOServico("quero corte e barba amanhã"));
  assert.ok(jaDisseOServico("só a barba"));
  assert.ok(!jaDisseOServico("Quais os valores?"));
  assert.ok(!jaDisseOServico("quanto custa corte e barba?"));
  assert.ok(!jaDisseOServico("Oi"));
  console.log("OK: pedido com serviço dispensa tabela e botões");
})();

// ---- IA que só "anuncia" em vez de agir ----
(() => {
  const assert = require("assert");
  const { ehAnuncio } = require("../src/ai");
  assert.ok(ehAnuncio("Vou verificar se tem horário disponível hoje às 16h para Corte + Barba. Um momento."));
  assert.ok(ehAnuncio("Só um instante, já te respondo!"));
  assert.ok(!ehAnuncio("Hoje às 16h está livre. Posso marcar?"));
  assert.ok(!ehAnuncio("Agendamento confirmado para Corte + Barba, terça às 17h."));
  console.log("OK: anúncio sem ação é detectado");
})();

// ---- histórico nunca carrega tool_calls ----
(() => {
  const assert = require("assert");
  const { limparHistorico } = require("../src/historicoLimpo");
  const sujo = [
    { role: "user", content: "oi" },
    { role: "assistant", content: "Vou ver", tool_calls: [{ id: "x" }] },
    { role: "tool", tool_call_id: "x", content: "{}" },
    { role: "assistant", content: "Pronto" },
  ];
  const limpo = limparHistorico(sujo);
  assert.deepStrictEqual(limpo, [{ role: "user", content: "oi" }, { role: "assistant", content: "Pronto" }]);
  console.log("OK: histórico sem restos de ferramenta");
})();

// ---- horário sem consulta à agenda ----
(() => {
  const assert = require("assert");
  const { falaDeHorarios } = require("../src/ai");
  assert.ok(falaDeHorarios("Hoje, quarta-feira 02/12, temos disponível só das 9:30 às 10:00. Quer confirmar para 02/12 às 9:30?"));
  assert.ok(falaDeHorarios("Hoje não temos mais horários livres para corte. Quer ver outras datas?") === false);
  assert.ok(falaDeHorarios("Posso marcar às 15h ou 15h30, qual prefere?"));
  assert.ok(!falaDeHorarios("Oi! Posso te mostrar os valores ou marcar um horário."));
  assert.ok(!falaDeHorarios("Show! Corte (R$ 35). Pra qual dia e horário você quer?"));
  console.log("OK: detecta resposta de horários sem consulta");
})();

// ---- "Corte + Barba" num texto não é pergunta de serviço ----
(() => {
  const assert = require("assert");
  const { ePerguntaDeServico } = require("../src/botoes");
  const { getClientById } = require("../src/config");
  const sv = getClientById("elias").services;
  assert.ok(!ePerguntaDeServico("Sábado, 05/12, às 9h está livre para Corte + Barba. Quer confirmar?", sv));
  assert.ok(!ePerguntaDeServico("Perfeito! Corte + Barba no sábado. Qual horário prefere?", sv));
  assert.ok(ePerguntaDeServico("Qual serviço você quer?", sv));
  assert.ok(ePerguntaDeServico("Temos Corte, Barba e Acabamentos. Qual você quer?", sv));
  console.log("OK: 'Corte + Barba' não dispara a tabela por engano");
})();
{
  const { falaDeHorarios } = require("../src/ai");
  const assert = require("assert");
  assert(falaDeHorarios("Infelizmente a barbearia não vai abrir no dia 30/12."));
  assert(falaDeHorarios("Nesse dia estaremos fechados por causa do feriado."));
  assert(!falaDeHorarios("Show! Qual serviço você quer?"));
  console.log("ok: 'não abre' sem consultar a agenda é barrado");
}
{
  const { falaDeHorarios } = require("../src/ai");
  const assert = require("assert");
  assert(falaDeHorarios("O dia 19 não está dentro dos próximos dias de atendimento que temos disponíveis. Por favor, envie uma data entre 08/12 e 15/12."));
  const sched = require("../src/scheduling");
  const cal = sched.calendario({ openDay: 2, closeDay: 6 }, 60);
  assert(cal.split("; ").length === 60 && /= \d{4}-\d{2}-\d{2}/.test(cal));
  console.log("ok: data distante não é recusada e calendário de 60 dias");
}
{
  const assert = require("assert");
  const { afirmaAgendamento } = require("../src/ai");
  assert(afirmaAgendamento("Já tem um Igor agendado para hoje às 15:30. Esse é o mesmo cliente?"));
  assert(afirmaAgendamento("Já está agendado o Gustavo para hoje, quarta-feira, 30/12, às 14:30"));
  assert(afirmaAgendamento("Agendei o Gustavo para hoje às 14:30."));
  assert(!afirmaAgendamento("Show! Pra qual dia e horário você quer?"));
  assert(!afirmaAgendamento("Qual o nome do cliente?"));
  console.log("ok: 'agendei' / 'já está agendado' sem ferramenta é barrado");
}
