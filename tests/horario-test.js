// Horário especial do dia: o dono diz "hoje só até as 17h" e o assistente respeita.
process.env.ELIAS_PHONE_NUMBER_ID = "PN";
process.env.ELIAS_CALENDAR_ID = "cal";
const assert = require("assert");
const { getClientById } = require("../src/config");
const sched = require("../src/scheduling");
const gcal = require("../src/googleCalendar");
const { buildTools } = require("../src/tools");
const { buildOwnerTools } = require("../src/ownerTools");
const { clientRules } = require("../src/prompts");

const client = getClientById("elias");
const futuro = (dow) => { const d = new Date(); d.setDate(d.getDate() + 7); while (d.getDay() !== dow) d.setDate(d.getDate() + 1); return sched.isoFromDate ? sched.isoFromDate(d) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const terca = futuro(2), quarta = futuro(3);

// ---- regras puras ----
const base = client.businessHours;
const ate17 = sched.horasDoDia(base, { fecha: "17:00" });
const grade = sched.timesOfDay(ate17);
assert.strictEqual(grade[0], "09:00");
assert.strictEqual(grade[grade.length - 1], "16:30");
assert.strictEqual(sched.timesOfDay(sched.horasDoDia(base, { abre: "11:30" }))[0], "11:30");
assert.deepStrictEqual(sched.timesOfDay(sched.horasDoDia(base, { fechado: true })), []);
assert.strictEqual(sched.horasDoDia(base, undefined), base);
assert.strictEqual(sched.timesOfDay(base).pop(), "19:30", "horário padrão (o mais largo) não muda");
assert(!sched.canFit(terca, "Elias", "17:00", 30, ate17, [], null, client.services), "17:00 já passou do fechamento");
assert(sched.canFit(terca, "Elias", "16:30", 30, ate17, [], null, client.services));
assert(!sched.canFit(terca, "Elias", "16:30", 60, ate17, [], null, client.services), "60 min estoura o fechamento");
console.log("OK: regras do horário especial");

(async () => {
  // ---- calendário simulado ----
  let especiais = {};
  let eventos = [];
  gcal.listarHorariosEspeciais = async () => especiais;
  gcal.salvarHorarioEspecial = async (cal, dia, d) => { especiais[dia] = { ...d }; };
  gcal.removerHorarioEspecial = async (cal, dia) => { const t = !!especiais[dia]; delete especiais[dia]; return t; };
  gcal.listEventsForDay = async () => eventos;

  const owner = buildOwnerTools(client);
  const definir = owner.find((t) => t.name === "definir_horario_do_dia");
  assert.ok(definir && owner.find((t) => t.name === "voltar_horario_normal") && owner.find((t) => t.name === "ver_horarios_especiais"));

  // agendamento já marcado para as 17:30: continua, mas é avisado
  eventos = [{ id: "e1", hora: "17:30", cliente: "Paulo", servico: "Corte", situacao: "agendado", origem: "assistente" }];
  const r = await definir.execute({ data: terca, fecha: "17:00" });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.horario, "09:00 às 17:00");
  assert.deepStrictEqual(r.agendamentos_fora_do_novo_horario, [{ hora: "17:30", cliente: "Paulo", servico: "Corte" }]);
  assert.strictEqual(especiais[terca].fecha, "17:00");

  // validações
  await assert.rejects(() => definir.execute({ data: terca, fecha: "17:15" }), /horas cheias ou meias/);
  await assert.rejects(() => definir.execute({ data: terca }), /Informe/);
  await assert.rejects(() => definir.execute({ data: terca, abre: "18:00", fecha: "17:00" }), /antes do fechamento/);
  await assert.rejects(() => definir.execute({ data: "2020-01-07", fecha: "17:00" }), /passou/);

  // cliente: só vê horários até 16:30
  eventos = [];
  const tools = buildTools(client, "5521911112222", {});
  const livres = await tools.find((t) => t.name === "ver_horarios_livres").execute({ data: terca, servico: "Corte" });
  const lista = livres.livres.Elias;
  assert.ok(lista.includes("16:30") && !lista.includes("17:00") && !lista.includes("18:00"), "oferece só até 16:30: " + lista.join(","));
  // outro dia segue normal
  const normal = await tools.find((t) => t.name === "ver_horarios_livres").execute({ data: quarta, servico: "Corte" });
  assert.ok(normal.livres.Elias.includes("16:30"));
  // tentar marcar fora do horário é recusado
  await assert.rejects(() => tools.find((t) => t.name === "criar_agendamento").execute({ data: terca, hora: "17:30", servico: "Corte", nome_cliente: "Ana" }), /./);
  console.log("OK: assistente respeita o horário especial");

  // prompt do cliente cita o horário especial
  assert.ok(clientRules(client, "5521911112222", "", null, null, especiais).includes("até as 17:00"));
  assert.ok(!clientRules(client, "5521911112222", "", null, null, {}).includes("HORÁRIOS ESPECIAIS"));

  // dia fechado
  await definir.execute({ data: quarta, fechado: true });
  await assert.rejects(() => tools.find((t) => t.name === "ver_horarios_livres").execute({ data: quarta, servico: "Corte" }), /não vai abrir/);

  // volta ao normal
  const v = owner.find((t) => t.name === "voltar_horario_normal");
  assert.strictEqual((await v.execute({ data: terca })).tinha_horario_especial, true);
  const depois = await tools.find((t) => t.name === "ver_horarios_livres").execute({ data: terca, servico: "Corte" });
  assert.ok(depois.livres.Elias.includes("16:30"));
  console.log("OK: dono define, fecha o dia e volta ao normal");
  console.log("horario-test OK");

  // ---- dono: agendar cliente, bloquear UM horário, liberar; janela curta exige confirmação ----
  let criados = [], cancelados = [];
  gcal.createEvent = async (cal, d) => { const ev = { id: "N" + criados.length, hora: d.hora, fimHora: (() => { const t = Number(d.hora.slice(0, 2)) * 60 + Number(d.hora.slice(3)) + d.minutos; return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`; })(), cliente: d.cliente, servico: d.servico, barbeiro: d.barbeiro, origem: d.origem, situacao: "agendado" }; criados.push(ev); eventos.push(ev); return ev; };
  gcal.cancelEvent = async (cal, id) => { cancelados.push(id); eventos = eventos.filter((e) => e.id !== id); return { ok: true }; };
  especiais = {}; eventos = [];
  const agendar = owner.find((t) => t.name === "agendar_para_cliente");
  const bloquear = owner.find((t) => t.name === "bloquear_horario");
  const liberar = owner.find((t) => t.name === "liberar_horario");
  assert.ok(agendar && bloquear && liberar);
  // janela curta (o erro real do Elias: "fecha o horário das 9:30" virou expediente 9:30-10:00)
  await assert.rejects(() => definir.execute({ data: quarta, abre: "09:30", fecha: "10:00" }), /bloquear_horario/);
  assert.strictEqual(especiais[quarta], undefined, "não pode salvar horário especial curto sem confirmação");
  // bloquear só 9:30: o resto do dia continua livre
  const b = await bloquear.execute({ data: quarta, hora_inicio: "09:30" });
  assert.strictEqual(b.bloqueado, "09:30 às 10:00");
  const tools2 = buildTools(client, "5521911112222", {});
  let listaB = (await tools2.find((t) => t.name === "ver_horarios_livres").execute({ data: quarta, servico: "Corte" })).livres.Elias;
  assert.ok(!listaB.includes("09:30") && listaB.includes("09:00") && listaB.includes("10:00") && listaB.includes("13:00"), listaB.join(","));
  // liberar volta o horário
  assert.strictEqual((await liberar.execute({ data: quarta, hora_inicio: "09:30" })).bloqueios_removidos, 1);
  listaB = (await tools2.find((t) => t.name === "ver_horarios_livres").execute({ data: quarta, servico: "Corte" })).livres.Elias;
  assert.ok(listaB.includes("09:30"));
  // agendar para cliente: marca; segundo no mesmo horário é recusado
  const a = await agendar.execute({ data: quarta, hora: "9:30", servico: "Corte simples", nome_cliente: "Kauan" });
  assert.strictEqual(a.ok, true); assert.strictEqual(a.hora, "09:30");
  await assert.rejects(() => agendar.execute({ data: quarta, hora: "09:30", servico: "Corte", nome_cliente: "Outro" }), /bate com Kauan/);
  // agendamento criado à mão com duração diferente (fim no evento) bloqueia o tempo real
  eventos.push({ id: "m1", hora: "14:00", fimHora: "15:30", cliente: "Mão", servico: "Corte", barbeiro: "Elias", situacao: "agendado", origem: "balcao" });
  listaB = (await tools2.find((t) => t.name === "ver_horarios_livres").execute({ data: quarta, servico: "Corte" })).livres.Elias;
  assert.ok(!listaB.includes("14:00") && !listaB.includes("14:30") && !listaB.includes("15:00") && listaB.includes("15:30"), listaB.join(","));
  // dono troca o horário de um cliente (move o mesmo, não duplica) e cancela
  gcal.moveEvent = async (cal, id, d) => { const e = eventos.find((x) => x.id === id); e.hora = d.hora; e.fimHora = null; return { hora: d.hora }; };
  gcal.cancelEvent = async (cal, id) => { eventos.find((x) => x.id === id).situacao = "cancelado"; return { ok: true }; };
  eventos.push({ id: "z1", hora: "15:30", cliente: "Mizrahi", servico: "Corte", barbeiro: "Elias", situacao: "agendado", origem: "balcao" });
  const remarcar = owner.find((t) => t.name === "remarcar_cliente");
  const cancelar = owner.find((t) => t.name === "cancelar_agendamento_cliente");
  const rem = await remarcar.execute({ data: quarta, hora_atual: "15:30", nova_hora: "13:30" });
  assert.strictEqual(rem.ok, true);
  assert.strictEqual(eventos.filter((e) => e.cliente === "Mizrahi" && e.situacao !== "cancelado").length, 1);
  assert.strictEqual(eventos.find((e) => e.id === "z1").hora, "13:30");
  await assert.rejects(() => remarcar.execute({ data: quarta, nome_cliente: "Mizrahi", nova_hora: "14:00" }), /bate com Mão/);
  await cancelar.execute({ data: quarta, nome_cliente: "mizrahi" });
  assert.strictEqual(eventos.find((e) => e.id === "z1").situacao, "cancelado");
  console.log("OK: dono troca e cancela cliente sem duplicar");
  // dono registra atendimento de hoje que já passou
  const hojeISO = sched.isoToday();
  if (sched.isOpenDay(hojeISO, client.businessHours) && sched.nowHM() > "10:30") {
    const dh = sched.horariosDoDia(client.businessHours, hojeISO);
    if (dh.openTime && dh.openTime <= "09:00") {
      eventos = []; especiais = {};
      const pass = await agendar.execute({ hora: "09:30", servico: "Corte simples", nome_cliente: "Kauan" });
      assert.strictEqual(pass.hora, "09:30");
    }
  }
  console.log("OK: dono agenda cliente, bloqueia e libera um horário; expediente curto exige confirmação");
})().catch((e) => { console.error(e); process.exit(1); });

// ---- horário diferente por dia da semana (Don Correia) ----
(() => {
  const assert = require("assert");
  const sched = require("../src/scheduling");
  const { CLIENTS } = require("../src/config");
  const { clientRules } = require("../src/prompts");
  const c = CLIENTS.find((x) => x.id === "elias");
  const dia = (iso) => sched.horariosDoDia(c.businessHours, iso);
  const livres = (iso, min) => sched.timesOfDay(dia(iso)).filter((t) => sched.canFit("2099-01-01", "Elias", t, min, dia(iso), [], null, c.services));
  // 2099-01-06 = terça, 08 = quinta, 09 = sexta, 10 = sábado
  const ter = livres("2099-01-06", 30), sex = livres("2099-01-09", 30), sab = livres("2099-01-10", 30);
  assert.strictEqual(ter[0], "09:00"); assert.strictEqual(ter[ter.length - 1], "16:30");
  assert.ok(!ter.includes("12:00") && !ter.includes("12:30") && ter.includes("13:00"));
  assert.strictEqual(sex[0], "10:00"); assert.strictEqual(sex[sex.length - 1], "19:30");
  assert.ok(!sex.includes("12:00") && sex.includes("13:00"));
  assert.strictEqual(sab[0], "09:00"); assert.strictEqual(sab[sab.length - 1], "17:30");
  assert.ok(sab.includes("12:00") && !sab.includes("12:30") && sab.includes("13:00"), "sábado: almoço só 12:30 às 13:00");
  // Corte + Barba (60 min) não pode atravessar o almoço nem passar do fechamento
  const cb = livres("2099-01-10", 60);
  assert.ok(!cb.includes("12:00") && !cb.includes("12:30") && cb.includes("11:00") && cb.includes("13:00") && cb[cb.length - 1] === "17:00");
  const cbTer = livres("2099-01-06", 60);
  assert.strictEqual(cbTer[cbTer.length - 1], "16:00");
  // horário especial por cima do dia (sexta só até 17h)
  const esp = sched.horasDoDia(dia("2099-01-09"), { fecha: "17:00" });
  assert.strictEqual(esp.openTime, "10:00"); assert.strictEqual(esp.closeTime, "17:00");
  const txt = clientRules(c, "5521999990000", "", null, null, {});
  assert.ok(txt.includes("sexta-feira das 10h às 20h") && txt.includes("sábado das 9h às 18h (almoço 12h30 às 13h)"), txt.match(/Funcionamento:.*/)[0]);
  console.log("OK: horário por dia da semana (ter-qui 9-17, sex 10-20, sáb 9-18, almoço sáb 12:30)");
})();
{
  const assert = require("assert");
  const s = require("../src/scheduling");
  const H = { openTime: "09:00", closeTime: "17:00", lunchStartTime: "12:00", lunchEndTime: "13:00" };
  const ev = [{ id: "a", hora: "16:00", fimHora: "17:00", cliente: "Rezande", servico: "Corte + Barba", barbeiro: "Elias", situacao: "confirmado" }];
  assert(/vai até 17:00/.test(s.motivoNaoCabe("Elias", "18:00", 30, H, ev)));
  assert(/Rezande/.test(s.motivoNaoCabe("Elias", "16:30", 30, H, ev)));
  assert(/almo/.test(s.motivoNaoCabe("Elias", "12:00", 30, H, ev)));
  console.log("ok: motivo claro quando o dono tenta marcar e não cabe");
}
// ---- horários de fim de ano do cadastro (Don Correia, dez/2026) ----
(() => {
  const assert = require("assert");
  const sched = require("../src/scheduling");
  const { CLIENTS } = require("../src/config");
  const c = CLIENTS.find((x) => x.id === "elias");
  const H = c.businessHours;
  const grade = (iso, min = 30) => sched.timesOfDay(sched.horariosDoDia(H, iso)).filter((t) => sched.canFit("0000-00-00", "Elias", t, min, sched.horariosDoDia(H, iso), [], null, c.services));
  assert(sched.isOpenDay("2026-12-20", H) && sched.isOpenDay("2026-12-21", H), "domingo 20 e segunda 21 abrem");
  assert(!sched.isOpenDay("2026-12-25", H), "Natal fechado");
  assert(!sched.isOpenDay("2027-01-03", H), "domingo comum continua fechado");
  assert.strictEqual(grade("2026-12-20")[0], "10:00"); assert.strictEqual(grade("2026-12-20").pop(), "14:30");
  assert.strictEqual(grade("2026-12-23")[0], "07:00"); assert.strictEqual(grade("2026-12-23").pop(), "21:30");
  assert.strictEqual(grade("2026-12-31").pop(), "13:30");
  assert.strictEqual(grade("2026-12-29")[0], "08:00"); assert.strictEqual(grade("2026-12-29").pop(), "20:30");
  assert(!grade("2026-12-23").includes("12:00"), "almoço mantido");
  assert.strictEqual(grade("2027-01-06").pop(), "18:30", "quarta normal depois do fim de ano");
  if (sched.isoToday() <= "2026-12-25") assert.throws(() => sched.checkDay("2026-12-25", H), /não abre/);
  console.log("OK: horários especiais de fim de ano");
})();
(() => {
  const assert = require("assert");
  const sched = require("../src/scheduling");
  const c = require("../src/config").CLIENTS.find((x) => x.id === "elias");
  const H = sched.horariosDoDia(c.businessHours, "2026-12-31");
  const g = sched.timesOfDay(H).filter((t) => sched.canFit("0000-00-00", "Elias", t, 30, H, [], null, c.services));
  assert(g.includes("12:00") && g.includes("12:30") && g[0] === "09:00" && g.pop() === "13:30", g.join(","));
  console.log("OK: 31/12 sem almoço");
})();
