// Teste de ponta a ponta do googleCalendar.js contra um Google Agenda falso, mas com o MESMO formato
// do googleapis de verdade: métodos no protótipo de uma classe (foi isso que quebrou em 3/12),
// filtro por privateExtendedProperty, patch que mescla extendedProperties e erro "Rate Limit Exceeded".
const assert = require("assert");

const events = require("./fakeGoogle").instalarGoogleFalso();

const gcal = require("../src/googleCalendar");
const CAL = "cal@teste";
const amanha = (() => { const d = new Date(Date.now() + 86400000); return d.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }); })();

(async () => {
  // agendamento + leitura do dia + do telefone
  const ev = await gcal.createEvent(CAL, { dateISO: amanha, hora: "10:00", minutos: 30, cliente: "Ana", servico: "Corte", barbeiro: "Elias", telefone: "5521999990000" });
  assert.strictEqual(ev.hora, "10:00");
  assert.strictEqual((await gcal.listEventsForDay(CAL, amanha)).length, 1);
  assert.strictEqual((await gcal.listUpcomingForPhone(CAL, "5521999990000")).length, 1);

  // confirmar presença mantém os outros campos privados
  const conf = await gcal.setSituacao(CAL, ev.id, "confirmado");
  assert.strictEqual(conf.situacao, "confirmado");
  assert.strictEqual(conf.cliente, "Ana");

  // histórico + nome: cria o registro, depois só atualiza (sem nova busca), e lê de volta numa chamada
  await gcal.salvarNomeCliente(CAL, "5521999990000", "Ana");
  const antes = events.chamadas;
  await gcal.salvarHistorico(CAL, "5521999990000", [{ role: "user", content: "oi" }, { role: "assistant", content: "olá" }]);
  assert.strictEqual(events.chamadas - antes, 1, "salvar histórico com registro conhecido deve ser 1 chamada");
  const reg = await gcal.carregarRegistro(CAL, "5521999990000");
  assert.strictEqual(reg.nome, "Ana", "salvar histórico não pode apagar o nome");
  assert.strictEqual(reg.historico.length, 2);
  assert.strictEqual(events.itens.filter((e) => (e.extendedProperties.private || {}).tipo === "cadastro_cliente").length, 1, "um registro por telefone");

  // registro apagado à mão: salvar histórico recria em vez de quebrar
  events.itens = events.itens.filter((e) => (e.extendedProperties.private || {}).tipo !== "cadastro_cliente");
  await gcal.salvarHistorico(CAL, "5521999990000", [{ role: "user", content: "de novo" }]);
  assert.strictEqual((await gcal.carregarRegistro(CAL, "5521999990000")).historico[0].content, "de novo");

  // horário especial: cache não esconde mudança feita pelo dono
  await gcal.salvarHorarioEspecial(CAL, amanha, { abre: "10:00", fecha: "15:00" });
  assert.strictEqual((await gcal.listarHorariosEspeciais(CAL))[amanha].fecha, "15:00");
  const c1 = events.chamadas;
  await gcal.listarHorariosEspeciais(CAL);
  assert.strictEqual(events.chamadas, c1, "segunda leitura em seguida vem do cache");
  await gcal.removerHorarioEspecial(CAL, amanha);
  assert.strictEqual((await gcal.listarHorariosEspeciais(CAL))[amanha], undefined);

  // fechamento e período numa chamada
  await gcal.salvarFechamentoDia(CAL, amanha, { previsto: 100, real: 90, atendidos: 3, faltas: [], encaixes: [] });
  const fech = await gcal.fechamentosDoPeriodo(CAL, amanha, amanha);
  assert.strictEqual(fech[amanha].real, 90);
  const porDia = await gcal.eventosPorDia(CAL, amanha, amanha);
  assert.strictEqual(porDia[amanha].length, 1);

  // Rate Limit Exceeded: tenta de novo e funciona
  events.falharProximas = 2;
  const ok = await gcal.setSituacao(CAL, ev.id, "agendado");
  assert.strictEqual(ok.situacao, "agendado");

  // rajada: no máximo 4 chamadas ao mesmo tempo
  events.picoEmVoo = 0;
  await Promise.all(Array.from({ length: 12 }, () => gcal.listEventsForDay(CAL, amanha)));
  assert(events.picoEmVoo <= 4, `pico de ${events.picoEmVoo} chamadas simultâneas`);

  console.log("ok: googleCalendar.js funciona contra agenda no formato do googleapis (protótipo, filtros, retry, limite)");
})().catch((e) => { console.error("FALHOU:", e); process.exit(1); });
