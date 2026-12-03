// Camada fina sobre a API do Google Calendar.
// Guardamos os dados do agendamento (cliente, serviço, status, origem) em
// extendedProperties.private, que não aparece para o Elias na tela do app do
// Google Agenda, mas o servidor consegue ler e filtrar.

const { google } = require("googleapis");
const path = require("path");
const { env } = require("./config");
const { comRetry, ehPassageiro } = require("./alerts");
const { limitador } = require("./fila");

// No máximo 4 chamadas ao Google ao mesmo tempo: rajadas (ex.: lembretes das 18h + respostas) estouram o limite.
const naVez = limitador(4);

let calendarClientPromise = null;

// "Rate Limit Exceeded" do Google (403/429, ou quota por minuto) passa sozinho em alguns segundos:
// vários lembretes e respostas de clientes ao mesmo tempo (ex.: às 18h) podem estourar o limite.
function ehLimiteDoGoogle(err) {
  if (ehPassageiro(err)) return true;
  const status = Number(err && (err.status || err.code || (err.response && err.response.status)));
  const texto = `${(err && err.message) || ""} ${JSON.stringify((err && err.errors) || (err && err.response && err.response.data) || "")}`;
  return (status === 403 || status === 429) && /rate ?limit|quota|userRateLimit|too many requests/i.test(texto);
}

// Devolve o cliente do Calendar com nova tentativa automática (espera 0,8s, 2,4s, 7,2s) nas chamadas de eventos.
function comNovaTentativa(calendar) {
  // Os métodos do googleapis ficam no protótipo (Object.keys não os vê), então listamos pelo nome.
  const eventos = calendar.events;
  const envolto = {};
  for (const nome of ["list", "get", "insert", "patch", "update", "delete", "move", "instances", "quickAdd", "import", "watch"]) {
    if (typeof eventos[nome] !== "function") continue;
    const original = eventos[nome].bind(eventos);
    envolto[nome] = (...args) => comRetry(() => naVez(() => original(...args)), { tentativas: 4, baseMs: 800, passageiro: ehLimiteDoGoogle });
  }
  return { calendars: calendar.calendars, events: envolto };
}

function getCalendarClient() {
  if (!calendarClientPromise) {
    const keyFile = path.resolve(process.cwd(), env.googleKeyPath);
    const auth = new google.auth.GoogleAuth({
      keyFile,
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    calendarClientPromise = auth.getClient().then(
      (authClient) => comNovaTentativa(google.calendar({ version: "v3", auth: authClient }))
    );
  }
  return calendarClientPromise;
}

function toRFC3339(dateISO, timeHM, timeZone = "America/Sao_Paulo") {
  // dateISO: "2026-09-26", timeHM: "14:30"
  return { dateTime: `${dateISO}T${timeHM}:00`, timeZone };
}

function addMinutes(timeHM, minutes) {
  const [h, m] = timeHM.split(":").map(Number);
  const total = h * 60 + m + minutes;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

async function listEvents(calendarId, timeMin, timeMax) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.list({
    calendarId,
    timeMin,
    timeMax,
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 250,
  });
  return (res.data.items || [])
    .filter((ev) => ev.status !== "cancelled")
    .map(parseEvent);
}

// Igual a listEvents, mas percorre todas as páginas (para relatórios de várias semanas).
async function listEventsAll(calendarId, timeMin, timeMax) {
  const calendar = await getCalendarClient();
  const out = [];
  let pageToken;
  do {
    const res = await calendar.events.list({ calendarId, timeMin, timeMax, singleEvents: true, orderBy: "startTime", maxResults: 250, pageToken });
    (res.data.items || []).filter((ev) => ev.status !== "cancelled").forEach((ev) => out.push(parseEvent(ev)));
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return out;
}

// Lista os eventos (não cancelados) de um dia inteiro na agenda do cliente.
async function listEventsForDay(calendarId, dateISO) {
  return listEvents(calendarId, `${dateISO}T00:00:00-03:00`, `${dateISO}T23:59:59-03:00`);
}

// Busca os agendamentos futuros (próximos N dias) de um telefone específico,
// varrendo a agenda inteira do cliente (independente do dia).
async function listUpcomingForPhone(calendarId, telefone, diasAFrente = 45) {
  const now = new Date();
  const until = new Date(now.getTime() + diasAFrente * 24 * 60 * 60 * 1000);
  const events = await listEvents(calendarId, now.toISOString(), until.toISOString());
  return events.filter((ev) => ev.telefone === telefone && ev.situacao !== "cancelado");
}

function parseEvent(ev) {
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  const hora = ev.start && ev.start.dateTime ? ev.start.dateTime.slice(11, 16) : null;
  return {
    id: ev.id,
    hora,
    fimHora: ev.end && ev.end.dateTime ? ev.end.dateTime.slice(11, 16) : null,
    cliente: priv.cliente || (ev.summary || "").split(" - ")[0] || "Cliente",
    servico: priv.servico || "Corte",
    barbeiro: priv.barbeiro || "Elias",
    telefone: priv.telefone || "",
    origem: priv.origem || "balcao",
    situacao: priv.situacao || "agendado", // agendado | confirmado | cancelado | faltou
    lembreteEm: priv.lembreteEm || null, // quando o lembrete da véspera foi enviado (ISO); fica no próprio evento, então sobrevive a reinício do servidor
    raw: ev,
  };
}

async function createEvent(calendarId, { dateISO, hora, minutos, cliente, servico, barbeiro, telefone, origem }) {
  const calendar = await getCalendarClient();
  const fim = addMinutes(hora, minutos);
  const res = await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: `${cliente} - ${servico}`,
      description: `Agendado via Combinado.\nCliente: ${cliente}\nTelefone: ${telefone}\nServiço: ${servico}`,
      start: toRFC3339(dateISO, hora),
      end: toRFC3339(dateISO, fim),
      extendedProperties: {
        private: { cliente, servico, barbeiro, telefone, origem: origem || "assistente", situacao: "agendado" },
      },
    },
  });
  return parseEvent(res.data);
}

// ---------- cadastro de clientes (nome por telefone, permanente) ----------
// Guardamos como um evento oculto (datado no passado, "2020-01-01") pra não
// aparecer na agenda do dia a dia do Elias. Um evento por telefone.
const REGISTRO_DATA = "2020-01-01";

// Guarda o id do registro oculto de cada telefone: salvar o histórico passa a ser 1 chamada em vez de 2.
const idRegistro = new Map(); // `${calendarId}|${telefone}` -> eventId

async function findRegistroCliente(calendarId, telefone) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.list({
    calendarId,
    privateExtendedProperty: [`tipo=cadastro_cliente`, `telefone=${telefone}`],
    maxResults: 1,
    showDeleted: false,
  });
  const ev = (res.data.items || [])[0];
  if (!ev) return null;
  idRegistro.set(`${calendarId}|${telefone}`, ev.id);
  const priv = (ev.extendedProperties && ev.extendedProperties.private) || {};
  return { id: ev.id, cliente: priv.cliente || null, priv };
}

// Busca só o nome (usado pra montar o contexto da conversa).
async function nomeConhecido(calendarId, telefone) {
  const registro = await findRegistroCliente(calendarId, telefone);
  return registro ? registro.cliente : null;
}

// Salva ou atualiza o nome do cliente pra aquele telefone. Chamado sempre que
// um agendamento é criado, pra ir "aprendendo" os clientes com o tempo.
async function salvarNomeCliente(calendarId, telefone, nome) {
  if (!telefone || !nome) return;
  const calendar = await getCalendarClient();
  const existente = await findRegistroCliente(calendarId, telefone);
  if (existente) {
    if (existente.cliente === nome) return; // já está certo, não precisa gravar de novo
    await calendar.events.patch({
      calendarId,
      eventId: existente.id,
      requestBody: { extendedProperties: { private: { tipo: "cadastro_cliente", telefone, cliente: nome } } },
    });
    return;
  }
  const novo = await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: "Cadastro de cliente (Combinado)",
      description: "Registro interno do Combinado, não é um agendamento.",
      start: { date: REGISTRO_DATA },
      end: { date: "2020-01-02" }, // eventos de dia inteiro: data final é exclusiva
      transparency: "transparent",
      visibility: "private",
      extendedProperties: {
        private: { tipo: "cadastro_cliente", telefone, cliente: nome },
      },
    },
  });
  if (novo && novo.data && novo.data.id) idRegistro.set(`${calendarId}|${telefone}`, novo.data.id);
}


// ---------- memória da conversa (sobrevive a reinício do servidor) ----------
// Guarda as últimas mensagens (curtas) no mesmo registro oculto do cliente.
// Cada propriedade privada aceita ~1000 caracteres, então o JSON é partido em pedaços.
const HIST_MAX_TURNOS = 6;
const HIST_MAX_CHARS_TURNO = 160;
const HIST_PEDACO = 900;
const HIST_MAX_PEDACOS = 5;

function empacotarHistorico(history) {
  const turnos = (history || [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content)
    .slice(-HIST_MAX_TURNOS)
    .map((m) => ({ r: m.role === "user" ? "u" : "a", c: m.content.slice(0, HIST_MAX_CHARS_TURNO) }));
  const json = JSON.stringify(turnos);
  const pedacos = [];
  for (let i = 0; i < json.length && pedacos.length < HIST_MAX_PEDACOS; i += HIST_PEDACO) pedacos.push(json.slice(i, i + HIST_PEDACO));
  return pedacos;
}

function desempacotarHistorico(priv) {
  try {
    const n = Number(priv.hist_n || 0);
    if (!n) return [];
    let json = "";
    for (let i = 0; i < n; i++) json += priv[`hist_${i}`] || "";
    const turnos = JSON.parse(json);
    return turnos.map((t) => ({ role: t.r === "u" ? "user" : "assistant", content: t.c }));
  } catch (_) {
    return []; // histórico corrompido ou cortado: começa do zero
  }
}

async function salvarHistorico(calendarId, telefone, history) {
  if (!telefone) return;
  const pedacos = empacotarHistorico(history);
  const priv = { tipo: "cadastro_cliente", telefone, hist_n: String(pedacos.length) };
  for (let i = 0; i < HIST_MAX_PEDACOS; i++) priv[`hist_${i}`] = i < pedacos.length ? pedacos[i] : null;
  const calendar = await getCalendarClient();
  const chave = `${calendarId}|${telefone}`;
  const id = idRegistro.get(chave) || ((await findRegistroCliente(calendarId, telefone)) || {}).id;
  if (id) {
    try {
      await calendar.events.patch({ calendarId, eventId: id, requestBody: { extendedProperties: { private: priv } } });
      return;
    } catch (err) {
      const status = Number(err && (err.status || err.code));
      if (status !== 404 && status !== 410) throw err;
      idRegistro.delete(chave); // registro apagado à mão: cria outro abaixo
    }
  }
  for (const k of Object.keys(priv)) if (priv[k] === null) delete priv[k];
  const novo = await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: "Cadastro de cliente (Combinado)",
      description: "Registro interno do Combinado, não é um agendamento.",
      start: { date: REGISTRO_DATA },
      end: { date: "2020-01-02" },
      transparency: "transparent",
      visibility: "private",
      extendedProperties: { private: priv },
    },
  });
  if (novo && novo.data && novo.data.id) idRegistro.set(chave, novo.data.id);
}

async function carregarHistorico(calendarId, telefone) {
  const registro = await findRegistroCliente(calendarId, telefone);
  return registro ? desempacotarHistorico(registro.priv) : [];
}

// Histórico e nome salvos numa leitura só (antes eram duas buscas iguais a cada mensagem).
async function carregarRegistro(calendarId, telefone) {
  const registro = await findRegistroCliente(calendarId, telefone);
  return registro ? { historico: desempacotarHistorico(registro.priv), nome: registro.cliente } : { historico: [], nome: null };
}

// ---------- fechamento do dia (permanente, no Google Calendar) ----------
// Guardado como um evento oculto de dia inteiro, datado no próprio dia do
// fechamento (ex.: 2026-09-26), pra facilitar somar por semana/mês depois.
// Isso substitui o antigo store.writeJSON local (disco do Render free não é
// permanente — some a cada reinício do servidor).

async function findFechamentoDia(calendarId, dateISO) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.list({
    calendarId,
    privateExtendedProperty: [`tipo=fechamento_dia`, `data=${dateISO}`],
    maxResults: 1,
    showDeleted: false,
  });
  return (res.data.items || [])[0] || null;
}

// Salva (ou substitui) o fechamento de um dia. "dados" vem de registrar_fechamento.
async function salvarFechamentoDia(calendarId, dateISO, dados) {
  const calendar = await getCalendarClient();
  const priv = {
    tipo: "fechamento_dia",
    data: dateISO,
    previsto: String(dados.previsto || 0),
    real: String(dados.real || 0),
    perdido: String(dados.perdido || 0),
    extra: String(dados.extra || 0),
    atendidos: String(dados.atendidos || 0),
    // arrays viram texto simples pra caber em extendedProperties (só strings).
    faltas: (dados.faltas || []).join("|").slice(0, 1000),
    encaixes: (dados.encaixes || []).map((e) => `${e.servico}:${e.quantidade}`).join(",").slice(0, 1000),
  };
  const existente = await findFechamentoDia(calendarId, dateISO);
  if (existente) {
    await calendar.events.patch({ calendarId, eventId: existente.id, requestBody: { extendedProperties: { private: priv } } });
    return;
  }
  const [y, m, d] = dateISO.split("-").map(Number);
  const amanha = new Date(y, m - 1, d + 1);
  const amanhaISO = `${amanha.getFullYear()}-${String(amanha.getMonth() + 1).padStart(2, "0")}-${String(amanha.getDate()).padStart(2, "0")}`;
  await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: `Fechamento ${dateISO} (Combinado)`,
      description: "Registro interno do Combinado, não é um agendamento.",
      start: { date: dateISO },
      end: { date: amanhaISO },
      transparency: "transparent",
      visibility: "private",
      extendedProperties: { private: priv },
    },
  });
}

// Devolve o fechamento salvo daquele dia, ou null se o dono nunca fechou esse dia.
async function buscarFechamentoDia(calendarId, dateISO) {
  const ev = await findFechamentoDia(calendarId, dateISO);
  if (!ev) return null;
  return lerFechamento((ev.extendedProperties && ev.extendedProperties.private) || {}, dateISO);
}

function lerFechamento(p, dateISO = p.data) {
  return {
    data: dateISO,
    previsto: Number(p.previsto || 0),
    real: Number(p.real || 0),
    perdido: Number(p.perdido || 0),
    extra: Number(p.extra || 0),
    atendidos: Number(p.atendidos || 0),
    faltas: p.faltas ? p.faltas.split("|").filter(Boolean) : [],
    encaixes: p.encaixes
      ? p.encaixes.split(",").filter(Boolean).map((s) => {
          const [servico, quantidade] = s.split(":");
          return { servico, quantidade: Number(quantidade || 0) };
        })
      : [],
  };
}


// ---------- custos do dono (lista fixa, permanente) ----------
// Um evento oculto de dia inteiro (2020-01-03) com a lista de custos fixos
// mensais e o custo de material por serviço.
const CUSTOS_DATA = "2020-01-03";

async function buscarCustos(calendarId) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.list({ calendarId, privateExtendedProperty: ["tipo=custos_config"], maxResults: 1, showDeleted: false });
  const ev = (res.data.items || [])[0];
  if (!ev) return { id: null, fixos: "", variaveis: "", percentuais: "", meta: 0, financeiro: false };
  const p = (ev.extendedProperties && ev.extendedProperties.private) || {};
  return { id: ev.id, fixos: p.fixos || "", variaveis: p.variaveis || "", percentuais: p.percentuais || "", meta: Number(p.meta || 0), financeiro: p.financeiro === "1" };
}

async function salvarCustos(calendarId, { fixos, variaveis, percentuais = "", meta = 0, financeiro }) {
  if (fixos.length > 1000 || variaveis.length > 1000 || percentuais.length > 1000) throw new Error("Lista de custos grande demais. Junte itens parecidos.");
  const calendar = await getCalendarClient();
  const atual = await buscarCustos(calendarId);
  const priv = { tipo: "custos_config", fixos, variaveis, percentuais, meta: String(meta || 0), financeiro: financeiro ? "1" : "0", atualizadoEm: new Date().toISOString() };
  if (atual.id) {
    await calendar.events.patch({ calendarId, eventId: atual.id, requestBody: { extendedProperties: { private: priv } } });
    return;
  }
  await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: "Custos do negócio (Combinado)",
      description: "Registro interno do Combinado, não é um agendamento.",
      start: { date: CUSTOS_DATA }, end: { date: "2020-01-04" },
      transparency: "transparent", visibility: "private",
      extendedProperties: { private: priv },
    },
  });
}

async function getEvent(calendarId, eventId) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.get({ calendarId, eventId });
  return res.data;
}

// A API do Calendar substitui o mapa extendedProperties.private inteiro a
// cada patch (não faz merge por chave). Por isso, sempre buscamos o evento
// atual e mesclamos manualmente antes de enviar o patch.
async function patchEvent(calendarId, eventId, patch) {
  const calendar = await getCalendarClient();
  if (patch.extendedProperties && patch.extendedProperties.private) {
    const current = await getEvent(calendarId, eventId);
    const currentPrivate = (current.extendedProperties && current.extendedProperties.private) || {};
    patch = {
      ...patch,
      extendedProperties: { private: { ...currentPrivate, ...patch.extendedProperties.private } },
    };
  }
  const res = await calendar.events.patch({ calendarId, eventId, requestBody: patch });
  return parseEvent(res.data);
}

async function moveEvent(calendarId, eventId, { dateISO, hora, minutos, barbeiro }) {
  const fim = addMinutes(hora, minutos);
  return patchEvent(calendarId, eventId, {
    start: toRFC3339(dateISO, hora),
    end: toRFC3339(dateISO, fim),
    extendedProperties: { private: { barbeiro, situacao: "agendado" } },
  });
}

async function setSituacao(calendarId, eventId, situacao) {
  return patchEvent(calendarId, eventId, { extendedProperties: { private: { situacao } } });
}

async function cancelEvent(calendarId, eventId) {
  const calendar = await getCalendarClient();
  await calendar.events.patch({ calendarId, eventId, requestBody: { status: "cancelled" } });
  return { ok: true };
}

// ---------- horário especial de um dia (dono avisa: "hoje só até as 17h") ----------
// Um evento oculto por dia (datado em 2020, como os outros registros internos), com
// tipo=horario_dia e dia=AAAA-MM-DD. O assistente consulta isso antes de oferecer horários.
const HORARIO_DATA = "2020-01-05";

// Cache curto: cada mensagem e cada consulta de horário liam isso de novo no Google.
const ESPECIAIS_MS = 60 * 1000;
const cacheEspeciais = new Map(); // calendarId -> { em, promessa }

function listarHorariosEspeciais(calendarId) {
  const c = cacheEspeciais.get(calendarId);
  if (c && Date.now() - c.em < ESPECIAIS_MS) return c.promessa;
  const promessa = lerHorariosEspeciais(calendarId);
  cacheEspeciais.set(calendarId, { em: Date.now(), promessa });
  promessa.catch(() => cacheEspeciais.delete(calendarId)); // erro não fica guardado
  return promessa;
}

async function lerHorariosEspeciais(calendarId) {
  const calendar = await getCalendarClient();
  const res = await calendar.events.list({ calendarId, privateExtendedProperty: ["tipo=horario_dia"], maxResults: 100, showDeleted: false });
  const hoje = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const mapa = {};
  (res.data.items || []).forEach((ev) => {
    const p = (ev.extendedProperties && ev.extendedProperties.private) || {};
    if (!p.dia || p.dia < hoje) return; // dias passados não valem mais
    mapa[p.dia] = { id: ev.id, abre: p.abre || "", fecha: p.fecha || "", fechado: p.fechado === "1", motivo: p.motivo || "" };
  });
  return mapa;
}

async function salvarHorarioEspecial(calendarId, dateISO, { abre = "", fecha = "", fechado = false, motivo = "" }) {
  const calendar = await getCalendarClient();
  cacheEspeciais.delete(calendarId);
  const atual = (await listarHorariosEspeciais(calendarId))[dateISO];
  const priv = { tipo: "horario_dia", dia: dateISO, abre, fecha, fechado: fechado ? "1" : "0", motivo: String(motivo).slice(0, 200), atualizadoEm: new Date().toISOString() };
  if (atual) {
    await calendar.events.patch({ calendarId, eventId: atual.id, requestBody: { extendedProperties: { private: priv } } });
    return;
  }
  await calendar.events.insert({
    calendarId,
    requestBody: {
      summary: `Horário especial ${dateISO} (Combinado)`,
      description: "Registro interno do Combinado, não é um agendamento.",
      start: { date: HORARIO_DATA }, end: { date: "2020-01-06" },
      transparency: "transparent", visibility: "private",
      extendedProperties: { private: priv },
    },
  });
  cacheEspeciais.delete(calendarId);
}

async function removerHorarioEspecial(calendarId, dateISO) {
  const calendar = await getCalendarClient();
  cacheEspeciais.delete(calendarId);
  const atual = (await listarHorariosEspeciais(calendarId))[dateISO];
  if (!atual) return false;
  await calendar.events.delete({ calendarId, eventId: atual.id });
  cacheEspeciais.delete(calendarId);
  return true;
}

// ---------- leituras de período numa chamada só (relatórios do dono) ----------
// Antes, o resumo do mês fazia 2 chamadas por dia (até ~60 seguidas) e estourava o limite do Google.
async function eventosPorDia(calendarId, inicioISO, fimISO) {
  const eventos = await listEventsAll(calendarId, `${inicioISO}T00:00:00-03:00`, `${fimISO}T23:59:59-03:00`);
  const mapa = {};
  for (const e of eventos) {
    const dia = e.raw && e.raw.start && e.raw.start.dateTime ? e.raw.start.dateTime.slice(0, 10) : null;
    if (!dia) continue; // registros internos de dia inteiro
    (mapa[dia] = mapa[dia] || []).push(e);
  }
  return mapa;
}

async function fechamentosDoPeriodo(calendarId, inicioISO, fimISO) {
  const calendar = await getCalendarClient();
  const mapa = {};
  let pageToken;
  do {
    const res = await calendar.events.list({ calendarId, privateExtendedProperty: ["tipo=fechamento_dia"], maxResults: 250, showDeleted: false, pageToken });
    for (const ev of res.data.items || []) {
      const p = (ev.extendedProperties && ev.extendedProperties.private) || {};
      if (!p.data || p.data < inicioISO || p.data > fimISO || ev.status === "cancelled") continue;
      mapa[p.data] = lerFechamento(p);
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);
  return mapa;
}

module.exports = {
  comNovaTentativa,
  carregarRegistro,
  eventosPorDia,
  fechamentosDoPeriodo,
  listarHorariosEspeciais,
  salvarHorarioEspecial,
  removerHorarioEspecial,
  listEvents,
  listEventsAll,
  listEventsForDay,
  listUpcomingForPhone,
  createEvent,
  patchEvent,
  moveEvent,
  setSituacao,
  cancelEvent,
  addMinutes,
  nomeConhecido,
  salvarNomeCliente,
  salvarHistorico,
  carregarHistorico,
  empacotarHistorico,
  desempacotarHistorico,
  salvarFechamentoDia,
  buscarFechamentoDia,
  buscarCustos,
  salvarCustos,
};
