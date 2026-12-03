process.env.TZ = process.env.TZ || "America/Sao_Paulo"; // horário de Brasília por padrão
const express = require("express");
const { env, CLIENTS, getClientByPhoneNumberId } = require("./config");
const wa = require("./whatsapp");
const gcal = require("./googleCalendar");
const sched = require("./scheduling");
const { buildTools, describe } = require("./tools");
const { buildOwnerTools } = require("./ownerTools");
const { clientRules, ownerRules } = require("./prompts");
const { ehMarcadorInterno, limparHistorico } = require("./historicoLimpo");
const ownerSession = require("./ownerSession");
const ai = require("./ai");
const alerts = require("./alerts");
const metricas = require("./metricas");
const fin = require("./financeiro");
const { paginaCadastro } = require("./admin");
const { ePerguntaDeServico, opcoesServico, eOutrosServicos, nomeDeServico } = require("./botoes");
const { enfileirar } = require("./fila");
require("./reminders"); // agenda o lembrete da véspera (node-cron)

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Imagens públicas que o assistente envia (ex.: tabela de preços). A Meta baixa daqui.
app.use("/midia", express.static(require("path").join(__dirname, "..", "media"), { maxAge: "1h", index: false }));

// ---------- estado em memória (por conversa) ----------
const { getClientConvo, lembretePendente } = require("./state");
const ownerConversations = new Map(); // phone -> { history }
const ownerPending = new Map(); // phone -> { awaitingCode: bool, pendingText: string|null }
const seenMessageIds = [];
const seenMessageSet = new Set();

function markSeen(id) {
  if (!id) return false;
  if (seenMessageSet.has(id)) return true;
  seenMessageSet.add(id);
  seenMessageIds.push(id);
  if (seenMessageIds.length > 1000) {
    const old = seenMessageIds.shift();
    seenMessageSet.delete(old);
  }
  return false;
}

function getOwnerConvo(phone) {
  if (!ownerConversations.has(phone)) ownerConversations.set(phone, { history: [] });
  return ownerConversations.get(phone);
}

// ---------- verificação do webhook (GET) ----------
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === env.verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ---------- recebimento de mensagens (POST) ----------
app.post("/webhook", async (req, res) => {
  res.sendStatus(200); // responde rápido pra Meta; processamos em seguida
  try {
    const incoming = wa.parseIncoming(req.body);
    for (const msg of incoming) {
      if (markSeen(msg.waMessageId)) continue; // evita responder duplicado
      const client = getClientByPhoneNumberId(msg.phoneNumberId);
      if (!client) {
        console.warn("Mensagem recebida para phone_number_id sem cliente configurado:", msg.phoneNumberId);
        continue;
      }
      if (msg.unsupported) {
        const marca = (client.emoji && client.emoji.marca) || "💈";
        wa.sendText(
          client.phoneNumberId,
          msg.from,
          `Só leio mensagem de texto por aqui, não consigo abrir isso (${msg.unsupported}). Pode me escrever, por favor? ${marca}`
        ).catch((err) => console.error("Erro ao responder mensagem não suportada:", err));
        continue;
      }
      // Fila por telefone: mensagens seguidas do mesmo cliente viram um turno só, nunca dois em paralelo.
      const from = msg.from;
      enfileirar(`${client.id}|${from}`, msg.text, async (textos) => {
        const isOwner = client.owner.phone && from === client.owner.phone;
        // Dono: uma por vez, na ordem (o código de acesso precisa chegar sozinho). Cliente: junta tudo num turno.
        const turnos = isOwner ? textos : [textos.join("\n")];
        for (const t of turnos) {
          await handleMessage(client, from, t).catch((err) => falhaAoProcessar(client, from, err));
        }
      });
    }
  } catch (err) {
    console.error("Erro no webhook:", err);
    alerts.notify("recebimento de mensagens (webhook)", { erro: err });
  }
});

// Quando o processamento de uma mensagem falha (IA fora do ar, Google com erro,
// bug inesperado), antes o cliente ficava sem resposta nenhuma. Agora ele recebe
// um aviso simples e quem cuida do Combinado é alertado.
async function falhaAoProcessar(client, from, err) {
  console.error("Erro ao processar mensagem:", err);
  alerts.notify("processamento de uma mensagem", { erro: err, telefone: from, detalhe: client.displayName });
  try {
    await wa.sendText(client.phoneNumberId, from, "Tive um problema aqui agora e não consegui responder direito. Pode mandar sua mensagem de novo em alguns instantes?");
  } catch (e) {
    console.error("Também não consegui avisar o cliente do problema:", e && e.message);
  }
}

// Erros que escapam de tudo: avisa e, no caso grave, deixa o Render reiniciar o servidor.
process.on("unhandledRejection", (reason) => {
  alerts.notify("erro inesperado (promessa rejeitada)", { erro: reason instanceof Error ? reason : new Error(String(reason)) });
});
process.on("uncaughtException", async (err) => {
  await Promise.race([alerts.notify("erro grave: o servidor vai reiniciar", { erro: err }), new Promise((r) => setTimeout(r, 4000))]);
  process.exit(1);
});

async function handleMessage(client, from, text) {
  const isOwner = client.owner.phone && from === client.owner.phone;
  if (isOwner) return handleOwnerMessage(client, from, text);
  return handleClientMessage(client, from, text);
}

async function handleClientMessage(client, from, text) {
  const convo = getClientConvo(from);
  if (convo.history.length === 0 && !convo.historicoCarregado) {
    // Servidor reiniciou (ou conversa nova): tenta recuperar o contexto salvo.
    convo.historicoCarregado = true;
    try {
      const reg = await gcal.carregarRegistro(client.calendarId, from);
      convo.history = reg.historico;
      convo.nomeSalvo = reg.nome;
    } catch (err) {
      console.error("Não consegui carregar o histórico salvo:", err.message);
    }
  }
  convo.history = limparHistorico(convo.history);

  // O cliente tocou em "Outros serviços": abre a lista com o resto, sem passar pela IA.
  const { restantes } = opcoesServico(client);
  if (eOutrosServicos(text) && restantes.length) {
    const ok = await wa.sendList(
      client.phoneNumberId,
      from,
      "Escolha o serviço:",
      "Ver serviços",
      restantes.map((n) => ({ id: n, title: n, description: `R$ ${client.services[n].price} · ${client.services[n].min} min` }))
    );
    if (ok) return;
  }
  // O cliente tocou num botão/lista de serviço: o texto chega só como "Corte + Barba". Já sabemos a
  // resposta (qual serviço), então o código segue sozinho para o dia e o horário, sem passar pela IA
  // (mais rápido e sem perguntar o serviço de novo). O histórico guarda os dois lados para a IA continuar.
  const servicoEscolhido = nomeDeServico(text, client.services);
  if (servicoEscolhido) {
    const marca = (client.emoji && client.emoji.marca) || "💈";
    const sv = client.services[servicoEscolhido];
    const resposta = `Show! ${servicoEscolhido} (R$ ${sv.price}). Pra qual dia e horário você quer? ${marca}`;
    convo.history.push({ role: "user", content: `Quero marcar ${servicoEscolhido}.` });
    convo.history.push({ role: "assistant", content: resposta });
    gcal.salvarHistorico(client.calendarId, from, convo.history).catch((err) => console.error("Não consegui salvar o histórico:", err.message));
    await wa.sendText(client.phoneNumberId, from, resposta);
    return;
  }
  convo.history.push({ role: "user", content: text });

  // Google (agenda do cliente e horários especiais) em paralelo: menos espera antes de a IA responder.
  const especiaisPromise = gcal.listarHorariosEspeciais(client.calendarId).catch((e) => {
    console.error("Não consegui ler horários especiais:", e.message);
    return {};
  });
  const upcoming = await gcal.listUpcomingForPhone(client.calendarId, from);
  const agendaTexto = upcoming
    .map((e) => `${e.id}: ${e.servico} com ${e.barbeiro}, ${sched.WEEK[sched.fromIso(e.raw.start.dateTime.slice(0, 10)).getDay()]} ${sched.br(e.raw.start.dateTime.slice(0, 10))} às ${e.hora} (${e.situacao})`)
    .join("; ");
  // Nome: do agendamento ativo ou do cadastro lido uma vez por conversa (antes era 1 busca no Google por mensagem).
  if (convo.nomeSalvo === undefined) {
    try { convo.nomeSalvo = await gcal.nomeConhecido(client.calendarId, from); } catch (err) { convo.nomeSalvo = null; }
  }
  const nomeSalvo = upcoming[0]?.cliente || convo.nomeSalvo;

  const lembreteId = lembretePendente(convo.lastReminderEventId, upcoming);

  let botoesEnviados = false;
  const ctx = {
    ultimaMensagem: text,
    lastReminderEventId: lembreteId,
    onCallBarber: async (motivo) => {
      if (client.owner.phone) {
        await wa.sendText(client.phoneNumberId, client.owner.phone, `🔔 Um cliente pediu atendimento pelo Combinado.\nMotivo: ${motivo}`);
      }
    },
    enviarTabela: async () => {
      if (botoesEnviados) return true; // já mandou neste turno
      const arquivo = client.images && client.images.tabela;
      if (!arquivo) return false;
      const link = `${env.publicUrl}/midia/${encodeURIComponent(arquivo)}`;
      const marca = (client.emoji && client.emoji.marca) || "💈";
      // Imagem + botões na MESMA mensagem: a ordem não inverte e o cliente só toca no serviço.
      const ok = await wa.sendButtons(
        client.phoneNumberId,
        from,
        `Tabela de serviços ${client.displayName}. Quer marcar um horário? Escolha o serviço: ${marca}`,
        opcoesServico(client).botoes,
        link
      );
      if (ok) { botoesEnviados = true; return true; }
      // Plano B: imagem sozinha e, em seguida, os botões.
      const enviou = await wa.sendImage(client.phoneNumberId, from, link, `Tabela de serviços ${client.displayName}`);
      if (enviou) await ctx.enviarOpcoesServico("Quer marcar um horário? Escolha o serviço:");
      return enviou;
    },
    enviarOpcoesServico: async (intro) => {
      if (botoesEnviados) return; // já mandou neste turno
      // Sem texto de abertura próprio e com tabela em imagem: manda a tabela junto dos botões (ex.: "Oi").
      if (!intro && client.images && client.images.tabela && (await ctx.enviarTabela())) return;
      const marca = (client.emoji && client.emoji.marca) || "💈";
      const linhas = Object.entries(client.services).map(([nome, s]) => `${nome} - R$ ${s.price}`).join("\n");
      await wa.sendButtons(
        client.phoneNumberId,
        from,
        intro ? `${intro} ${marca}` : `Qual serviço você quer? ${marca}\n\n${linhas}`,
        opcoesServico(client).botoes
      );
      botoesEnviados = true;
    },
  };
  const tools = buildTools(client, from, ctx);
  const especiais = await especiaisPromise;
  const systemPrompt = clientRules(client, from, agendaTexto, lembreteId, nomeSalvo, especiais);

  const { text: reply, messages } = await ai.runConversation({
    systemPrompt,
    history: convo.history.slice(-16),
    tools,
  });

  convo.history = trimHistory(messages);
  let finalText = (reply || "").trim();
  if (ehMarcadorInterno(finalText)) finalText = ""; // a IA copiou uma nota interna: não manda isso ao cliente
  if (botoesEnviados) finalText = ""; // tabela/botões já levam a pergunta: texto extra da IA só atrapalha
  if (finalText) convo.history.push({ role: "assistant", content: finalText });
  // Guarda o contexto em segundo plano; se falhar, a conversa segue normal.
  gcal.salvarHistorico(client.calendarId, from, convo.history).catch((err) => console.error("Não consegui salvar o histórico:", err.message));
  if (finalText && !botoesEnviados && ePerguntaDeServico(finalText, client.services)) {
    // A IA perguntou o serviço em texto: troca pelos botões.
    console.log("[IA] pergunta de serviço trocada por botões:", finalText.slice(0, 160));
    await ctx.enviarOpcoesServico();
  } else if (finalText) {
    // A IA escreveu algo: manda normal (cobre também o caso raro de ela
    // escrever algo mesmo depois de mandar os botões).
    await wa.sendText(client.phoneNumberId, from, finalText);
  } else if (!botoesEnviados) {
    // Resposta vazia e nenhum botão foi enviado neste turno: usa o fallback.
    await wa.sendText(client.phoneNumberId, from, `Oi! Posso te mostrar os valores ou marcar um horário. Como posso ajudar?`);
  }
  // Se botoesEnviados e finalText vazio: os botões já carregam a pergunta,
  // não manda nada a mais.
}

async function handleOwnerMessage(client, from, text) {
  const pending = ownerPending.get(from) || { awaitingCode: false, pendingText: null };

  if (ownerSession.isBlocked(client.id)) {
    await wa.sendText(client.phoneNumberId, from, "Acesso bloqueado por algumas tentativas erradas. Tenta de novo daqui a pouco.");
    return;
  }

  if (!ownerSession.isUnlocked(client.id)) {
    if (pending.awaitingCode && /^\d{4}$/.test(text.trim())) {
      if (text.trim() === client.owner.code) {
        ownerSession.unlock(client.id, client.owner.unlockHours);
        const toProcess = pending.pendingText;
        ownerPending.set(from, { awaitingCode: false, pendingText: null });
        if (toProcess) return processOwnerText(client, from, toProcess);
        await wa.sendText(client.phoneNumberId, from, "Código conferido. O que você quer ver?");
        return;
      }
      const { blocked, triesLeft } = ownerSession.registerFailedAttempt(client.id);
      if (blocked) {
        await wa.sendText(client.phoneNumberId, from, "Código errado 3 vezes. Por segurança, o acesso ficou bloqueado por 15 minutos.");
      } else {
        await wa.sendText(client.phoneNumberId, from, `Código incorreto. Tenta de novo (${triesLeft} ${triesLeft === 1 ? "tentativa" : "tentativas"}).`);
      }
      return;
    }
    ownerPending.set(from, { awaitingCode: true, pendingText: text });
    await wa.sendText(client.phoneNumberId, from, "Oi! Esse assunto é restrito. Me manda seu código de acesso de 4 dígitos, por favor.");
    return;
  }

  return processOwnerText(client, from, text);
}

async function processOwnerText(client, from, text) {
  const convo = getOwnerConvo(from);
  convo.history.push({ role: "user", content: text });
  // O recurso financeiro (plano Premium) é ligado pelo formulário de cadastro.
  let comRecursos = client;
  try {
    const custos = await gcal.buscarCustos(client.calendarId);
    comRecursos = { ...client, recursos: { ...(client.recursos || {}), financeiro: !!((client.recursos && client.recursos.financeiro) || custos.financeiro) } };
  } catch (err) {
    console.error("Não consegui ler o cadastro de custos:", err.message);
  }
  const tools = buildOwnerTools(comRecursos);
  const systemPrompt = ownerRules(comRecursos);
  const { text: reply, messages } = await ai.runConversation({
    systemPrompt,
    history: convo.history.slice(-16),
    tools,
  });
  convo.history = trimHistory(messages);
  const finalText = reply || "Pronto.";
  convo.history.push({ role: "assistant", content: finalText });
  await wa.sendText(client.phoneNumberId, from, finalText);
}

// Mantém só role/content (user/assistant) no histórico salvo entre mensagens;
// as chamadas de ferramenta em si não precisam ser lembradas de uma mensagem
// para a outra, só o que foi dito.
function trimHistory(messages) {
  // Só texto puro de cliente e assistente. Mensagem do assistente que veio junto com chamada de ferramenta
  // (o modelo às vezes escreve texto e chama a ferramenta) fica de fora: sem as respostas da ferramenta
  // a OpenAI recusa o histórico ("tool_calls must be followed by tool messages").
  return messages
    .filter((m) => (m.role === "user" || m.role === "assistant") && !m.tool_calls && typeof m.content === "string" && m.content.length > 0)
    .map((m) => ({ role: m.role, content: m.content }))
    .slice(-16);
}

app.get("/", (req, res) => res.send("Combinado está de pé."));

// ---------- autoteste: a agenda responde de verdade? ----------
// Um deploy quebrado (ex.: 3/12, "calendar.events.list is not a function") deixava o robô no ar,
// mas sem responder ninguém, e só aparecia quando um cliente escrevia. Agora:
//  - ao iniciar, o servidor faz uma leitura real da agenda e alerta na hora se falhar;
//  - /saude devolve 503 enquanto a agenda não responde. Com "Health Check Path = /saude" no Render,
//    um deploy novo quebrado nem entra no ar: o Render mantém a versão anterior.
// O resultado fica guardado por 10 min para não gastar o limite do Google.
const saude = { ok: false, em: 0, erro: "ainda não testado", rodando: null };
async function autoteste() {
  if (saude.rodando) return saude.rodando;
  saude.rodando = (async () => {
    try {
      const client = CLIENTS.find((c) => c.calendarId);
      if (!client) throw new Error("nenhum cliente com agenda configurada");
      await gcal.listarHorariosEspeciais(client.calendarId);
      await gcal.listEventsForDay(client.calendarId, sched.isoToday());
      Object.assign(saude, { ok: true, em: Date.now(), erro: "" });
    } catch (err) {
      Object.assign(saude, { ok: false, em: Date.now(), erro: (err && err.message) || String(err) });
    }
    return saude;
  })();
  saude.rodando.finally(() => { saude.rodando = null; });
  return saude.rodando;
}
app.get("/saude", async (req, res) => {
  const velho = Date.now() - saude.em > (saude.ok ? 10 * 60 * 1000 : 30 * 1000);
  if (velho) await autoteste();
  res.status(saude.ok ? 200 : 503).send(saude.ok ? "ok" : `agenda sem resposta: ${saude.erro}`);
});

// Teste manual do alerta de falhas. Só funciona se ALERT_TEST_KEY estiver definida no
// ambiente e a chave da URL for igual. Manda um alerta de verdade para o ALERT_PHONE e
// diz na tela se o WhatsApp aceitou. Não mexe em nenhum dado.
app.get("/teste-alerta", async (req, res) => {
  if (!env.alertTestKey || req.query.chave !== env.alertTestKey) return res.sendStatus(404);
  if (!env.alertPhone) return res.status(400).send("ALERT_PHONE não está configurado no Render.");
  const ok = await alerts.notify("teste do alerta de falhas", { erro: new Error("Isto é só um teste. Se você recebeu esta mensagem, o alerta está funcionando."), forcar: true });
  res
    .status(ok ? 200 : 502)
    .send(ok
      ? "Alerta enviado ao WhatsApp. Confira o seu telefone."
      : "O WhatsApp não aceitou o alerta. Provável causa: você não escreveu para o número do bot nas últimas 24h. Mande uma mensagem para ele e tente de novo (veja também os logs do Render).");
});

// Números de uso (só leitura), protegido pela mesma senha do teste de alerta.
// /metricas?chave=SENHA&dias=30  (padrão: desde o início do piloto, 60 dias)
app.get("/metricas", async (req, res) => {
  if (!env.alertTestKey || req.query.chave !== env.alertTestKey) return res.sendStatus(404);
  try {
    const client = CLIENTS.find((c) => c.calendarId);
    const dias = Math.min(180, Math.max(1, Number(req.query.dias) || 60));
    const fim = new Date(Date.now() + 14 * 24 * 3600 * 1000);
    const ini = new Date(Date.now() - dias * 24 * 3600 * 1000);
    const eventos = await gcal.listEventsAll(client.calendarId, ini.toISOString(), fim.toISOString());
    const r = metricas.calcular(eventos, client.businessHours, sched.isoToday());
    if (req.query.formato === "json") return res.json(r);
    res.send(metricas.paraHtml(r, `${client.displayName}: últimos ${dias} dias (e próximos 14)`));
  } catch (err) {
    alerts.notify("relatório de métricas", { erro: err });
    res.status(500).send("Não consegui montar o relatório agora. Veja os logs do Render.");
  }
});

// Formulário de cadastro de custos (só a equipe do Combinado usa; senha ADMIN_KEY ou ALERT_TEST_KEY).
function clienteAdmin() { return CLIENTS.find((c) => c.calendarId); }
function chaveOk(chave) { return !!env.adminKey && chave === env.adminKey; }
async function mostrarCadastro(res, chave, aviso) {
  const client = clienteAdmin();
  const c = await gcal.buscarCustos(client.calendarId);
  res.send(paginaCadastro({ client, chave, fixos: fin.textoParaFixos(c.fixos), percentuais: fin.textoParaFixos(c.percentuais), meta: c.meta, variaveis: fin.textoParaVariaveis(c.variaveis), financeiro: c.financeiro, aviso }));
}
app.get("/admin/cadastro", async (req, res) => {
  if (!chaveOk(req.query.chave)) return res.sendStatus(404);
  try { await mostrarCadastro(res, req.query.chave); } catch (err) { alerts.notify("cadastro de custos", { erro: err }); res.status(500).send("Não consegui abrir o cadastro agora."); }
});
app.post("/admin/cadastro", async (req, res) => {
  if (!chaveOk(req.body && req.body.chave)) return res.sendStatus(404);
  try {
    const client = clienteAdmin();
    const dados = fin.formParaCustos(req.body, client.services);
    await gcal.salvarCustos(client.calendarId, { fixos: fin.fixosParaTexto(dados.fixos), variaveis: fin.variaveisParaTexto(dados.variaveis), percentuais: fin.fixosParaTexto(dados.percentuais), meta: dados.meta, financeiro: dados.financeiro });
    await mostrarCadastro(res, req.body.chave, `Salvo: ${dados.fixos.length} custos fixos (R$ ${fin.totalFixos(dados.fixos)} por mês), ${dados.percentuais.length} custos em %, meta de lucro R$ ${dados.meta}. Plano Premium ${dados.financeiro ? "ligado" : "desligado"}.`);
  } catch (err) {
    alerts.notify("cadastro de custos", { erro: err });
    res.status(500).send("Não consegui salvar agora. Veja os logs do Render.");
  }
});

app.listen(env.port, () => {
  console.log(`Combinado rodando na porta ${env.port}`);
  if (env.alertOnBoot) alerts.notify("início do servidor (reinício ou volta do sono)", { erro: "" });
  autoteste().then((r) => {
    if (r.ok) console.log("[SAUDE] agenda respondeu no início");
    else alerts.notify("autoteste ao iniciar: a agenda não respondeu (o robô não vai conseguir atender)", { erro: new Error(r.erro), forcar: true });
  });
});
