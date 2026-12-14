// Regras puras de agenda: horários possíveis, dia útil, se um serviço cabe
// num horário etc. Não fala com o Google nem com a IA, só faz contas.

const WEEK = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
const WEEK_S = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

function pad(n) { return String(n).padStart(2, "0"); }

function isoToday(tz = "America/Sao_Paulo") {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: tz }));
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function nowHM(tz = "America/Sao_Paulo") {
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: tz }));
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function fromIso(dateISO) {
  const [y, m, d] = dateISO.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function br(dateISO) {
  const [, m, d] = dateISO.split("-");
  return `${d}/${m}`;
}

// hours.especiais: datas fixas no cadastro que trocam o horário normal (ex.: fim de ano).
// { "2026-12-20": { abre: "10:00", fecha: "15:00" }, "2026-12-25": { fechado: true } }
function especialDoCadastro(hours, dateISO) {
  return (hours && hours.especiais && hours.especiais[dateISO]) || null;
}

function isOpenDay(dateISO, hours) {
  const e = especialDoCadastro(hours, dateISO);
  if (e) return !e.fechado;
  const dow = fromIso(dateISO).getDay();
  return dow >= hours.openDay && dow <= hours.closeDay;
}

function isLunch(timeHM, hours) {
  const ini = hours.lunchStartTime || `${pad(hours.lunchStart)}:00`;
  const fim = hours.lunchEndTime || `${pad(hours.lunchEnd)}:00`;
  return timeHM >= ini && timeHM < fim;
}

// Horário de funcionamento de UM dia: usa hours.dias[diaDaSemana] (abre, fecha, almoco) quando existe;
// senão o padrão (openHour/closeHour/lunchStart/lunchEnd).
function horariosDoDia(hours, dateISO) {
  const d = hours.dias && hours.dias[fromIso(dateISO).getDay()];
  const e = especialDoCadastro(hours, dateISO);
  if (!d && !e) return hours;
  const out = { ...hours };
  for (const x of [d, e]) {
    if (!x) continue;
    if (x.abre) out.openTime = x.abre;
    if (x.fecha) out.closeTime = x.fecha;
    if (x.almoco) { out.lunchStartTime = x.almoco[0]; out.lunchEndTime = x.almoco[1]; }
    if (x.almoco === null) { out.lunchStartTime = "00:00"; out.lunchEndTime = "00:00"; }
  }
  if (e && e.fechado) out.fechado = true;
  return out;
}

function toMin(hm) {
  const [h, m] = String(hm).split(":").map(Number);
  return h * 60 + (m || 0);
}

// Horários do dia em passos de 30 min. Normalmente vão de openHour a closeHour;
// num dia com horário especial, openTime/closeTime ("HH:MM") valem no lugar.
function timesOfDay(hours) {
  const out = [];
  const ini = hours.openTime ? toMin(hours.openTime) : hours.openHour * 60;
  const fim = hours.closeTime ? toMin(hours.closeTime) : hours.closeHour * 60;
  for (let t = ini; t < fim; t += 30) out.push(`${pad(Math.floor(t / 60))}:${pad(t % 60)}`);
  return out;
}

// Horário do dia: o normal, ou o especial combinado com o dono (ex.: hoje só até 17h).
// esp: { abre?: "HH:MM", fecha?: "HH:MM", fechado?: bool } ou undefined.
function horasDoDia(base, esp) {
  if (!esp) return base;
  if (esp.fechado) return { ...base, openTime: "00:00", closeTime: "00:00", fechado: true };
  return { ...base, openTime: esp.abre || base.openTime, closeTime: esp.fecha || base.closeTime };
}

function nextOpenDays(hours, n = 6, tz = "America/Sao_Paulo") {
  const out = [];
  const start = fromIso(isoToday(tz));
  for (let i = 0; out.length < n && i < 30; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (isOpenDay(iso, hours)) out.push(iso);
  }
  return out;
}

// Calendário dos próximos N dias (todos, abertos ou não), para a IA não calcular dia da semana de cabeça.
// Ex.: "sáb 19/12 = 2026-12-19 (fechado)".
const CURTO = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
function calendario(hours, n = 60, tz = "America/Sao_Paulo") {
  const out = [];
  const start = fromIso(isoToday(tz));
  for (let i = 0; i < n; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    out.push(`${CURTO[d.getDay()]} ${pad(d.getDate())}/${pad(d.getMonth() + 1)} = ${iso}${isOpenDay(iso, hours) ? "" : " (fechado)"}`);
  }
  return out.join("; ");
}

// Próxima data (hoje ou depois) com esse dia do mês: "dia 19" em 07/12 -> 2026-12-19; em 20/12 -> 2027-01-19.
function proximoDiaDoMes(dia, tz = "America/Sao_Paulo") {
  const hoje = fromIso(isoToday(tz));
  for (let m = 0; m < 14; m++) {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() + m, dia);
    if (d.getDate() !== dia) continue; // mês sem esse dia (ex.: 31)
    if (d >= hoje) return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  return isoToday(tz);
}

// Lança erro com mensagem amigável (a IA repassa isso pro cliente) se a data
// não servir; devolve a data validada (string) se estiver tudo certo.
function checkDay(dateISO, hours, tz = "America/Sao_Paulo") {
  dateISO = String(dateISO || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) {
    throw new Error("Data deve estar no formato AAAA-MM-DD.");
  }
  // Data passada vem antes de "não abre": em 7/12 a IA mandou 2026-01-19 (ano/mês errados) para "dia 19"
  // e respondeu ao cliente que 19/12 era segunda. Aqui o erro já aponta a data certa.
  const hoje = isoToday(tz);
  if (dateISO < hoje) {
    const certa = proximoDiaDoMes(Number(dateISO.slice(8, 10)), tz);
    throw new Error(`DATA ERRADA: ${dateISO} já passou (hoje é ${hoje}). Se o cliente falou "dia ${Number(dateISO.slice(8, 10))}", a data certa é ${certa} (${WEEK[fromIso(certa).getDay()]}). Chame a ferramenta de novo com ${certa}; não diga nada ao cliente sobre este erro.`);
  }
  if (!isOpenDay(dateISO, hours)) {
    throw new Error(`A barbearia não abre ${WEEK[fromIso(dateISO).getDay()]} (${br(dateISO)}). Dias de atendimento: ${WEEK[hours.openDay]} a ${WEEK[hours.closeDay]}.`);
  }
  return dateISO;
}

function isPast(dateISO, timeHM, tz = "America/Sao_Paulo") {
  return dateISO === isoToday(tz) && timeHM <= nowHM(tz);
}

// events: lista já filtrada (parseEvent do googleCalendar.js) do dia inteiro
function occupiedSlots(events, barbeiro, ignoreId, minutosPorSlotFn) {
  const set = new Set();
  events.forEach((ev) => {
    if (ev.barbeiro !== barbeiro) return;
    if (ev.situacao === "cancelado") return;
    if (ev.id === ignoreId) return;
    // Duração real do evento (início e fim na agenda) vale mais que a do serviço: cobre bloqueios e
    // agendamentos que o dono criou à mão com outra duração.
    const dur = ev.fimHora && ev.hora && toMin(ev.fimHora) > toMin(ev.hora) ? toMin(ev.fimHora) - toMin(ev.hora) : minutosPorSlotFn(ev.servico);
    const slots = Math.max(1, Math.ceil(dur / 30));
    const times = timesOfDayFromHora(ev.hora, slots);
    times.forEach((t) => set.add(t));
  });
  return set;
}

function timesOfDayFromHora(horaInicio, quantidadeSlots) {
  const [h, m] = horaInicio.split(":").map(Number);
  const out = [];
  let total = h * 60 + m;
  for (let i = 0; i < quantidadeSlots; i++) {
    out.push(`${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`);
    total += 30;
  }
  return out;
}

function canFit(dateISO, barbeiro, timeHM, minutos, hours, events, ignoreId, services, tz) {
  const n = Math.round(minutos / 30);
  const times = timesOfDayFromHora(timeHM, n);
  const dayTimes = new Set(timesOfDay(hours));
  // Cada agendamento já existente ocupa os slots da SUA PRÓPRIA duração
  // (ex.: Corte + Barba = 60 min), não a duração do serviço que está sendo
  // verificado agora. Por isso precisamos do mapa de serviços aqui.
  const occ = occupiedSlots(events, barbeiro, ignoreId, (servico) =>
    (services && services[servico] ? services[servico].min : minutos)
  );
  for (const t of times) {
    if (!dayTimes.has(t)) return false;
    if (occ.has(t)) return false;
    if (isLunch(t, hours)) return false;
    if (isPast(dateISO, t, tz)) return false;
  }
  return true;
}

// Por que um horário não cabe, em português, para o dono entender (canFit só diz sim/não).
function motivoNaoCabe(barbeiro, timeHM, minutos, hours, events, ignoreId, services) {
  const ini = hours.openTime ? toMin(hours.openTime) : hours.openHour * 60;
  const fim = hours.closeTime ? toMin(hours.closeTime) : hours.closeHour * 60;
  const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const comeca = toMin(timeHM), termina = comeca + minutos;
  if (comeca < ini) return `o expediente desse dia começa às ${hm(ini)}`;
  if (termina > fim) return `o expediente desse dia vai até ${hm(fim)} e o serviço (${minutos} min) terminaria às ${hm(termina)}`;
  for (const t of timesOfDayFromHora(timeHM, Math.round(minutos / 30))) {
    if (isLunch(t, hours)) return `cai no horário de almoço (${t})`;
  }
  for (const ev of events || []) {
    if (ev.id === ignoreId || ev.situacao === "cancelado" || (ev.barbeiro && barbeiro && ev.barbeiro !== barbeiro)) continue;
    const dur = ev.fimHora ? toMin(ev.fimHora) - toMin(ev.hora) : ((services && services[ev.servico] && services[ev.servico].min) || 30);
    const a = toMin(ev.hora), b = a + dur;
    if (a < termina && comeca < b) return `bate com ${ev.cliente} (${ev.servico}, ${ev.hora} às ${hm(b)})`;
  }
  return "o horário não está livre";
}

function isoFromDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Segunda-feira da semana de dateISO (pra somar o fechamento "dessa semana").
function startOfWeek(dateISO) {
  const d = fromIso(dateISO);
  const dow = d.getDay(); // 0=domingo .. 6=sábado
  const diffParaSegunda = dow === 0 ? -6 : 1 - dow;
  const segunda = new Date(d);
  segunda.setDate(d.getDate() + diffParaSegunda);
  return isoFromDate(segunda);
}

// Dia 1 do mês de dateISO (pra somar o fechamento "desse mês").
function startOfMonth(dateISO) {
  const d = fromIso(dateISO);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
}

// Lista (inclusive) todos os dias ISO entre startISO e endISO.
function daysBetween(startISO, endISO) {
  const out = [];
  let d = fromIso(startISO);
  const end = fromIso(endISO);
  while (d <= end) {
    out.push(isoFromDate(d));
    d = new Date(d);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

module.exports = {
  WEEK, WEEK_S,
  isoToday, nowHM, fromIso, br,
  isOpenDay, isLunch, timesOfDay, horasDoDia, horariosDoDia, nextOpenDays, calendario, proximoDiaDoMes,
  checkDay, isPast, occupiedSlots, canFit, motivoNaoCabe, timesOfDayFromHora,
  startOfWeek, startOfMonth, daysBetween,
};
