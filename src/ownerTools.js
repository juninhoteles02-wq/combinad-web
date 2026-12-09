// Ferramentas do "modo dono" (fechamento do dia). Só chamadas depois que o
// Elias (ou o dono de cada barbearia) já passou pelo código de acesso.

const gcal = require("./googleCalendar");
const sched = require("./scheduling");
const { comTrava } = require("./fila");
const fin = require("./financeiro");
const { normServico } = require("./tools");

// Resolve qual dia a ferramenta deve usar: o que veio em args.data (validado),
// ou hoje se o dono não especificou outro dia. Isso é o que faltava antes —
// sem isso, toda pergunta sobre "sábado" ou "terça" caía sempre em hoje.
function resolveDia(args, tz) {
  const bruto = args && args.data ? String(args.data).trim() : "";
  if (!bruto) return sched.isoToday(tz);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bruto)) {
    throw new Error("Data deve estar no formato AAAA-MM-DD.");
  }
  return bruto;
}

function buildOwnerTools(client) {
  const DATA_PARAM = {
    data: {
      type: "string",
      description: "Dia a consultar, no formato AAAA-MM-DD. Se o dono não citou outro dia, omita — o padrão é hoje. Se ele citou um dia da semana, uma data ou 'ontem'/'anteontem', calcule a data exata (AAAA-MM-DD) a partir de hoje e informe aqui — nunca assuma que é hoje quando ele citou outro dia.",
    },
  };

  const lerHora = (v) => {
    const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(v || "").trim().replace(/h$/i, ":00"));
    if (!m) throw new Error("Horário inválido. Use HH:MM (ex.: 13:30).");
    const out = `${m[1].padStart(2, "0")}:${m[2] || "00"}`;
    if (out.slice(3) !== "00" && out.slice(3) !== "30") throw new Error("Use horas cheias ou meias (ex.: 13:30).");
    return out;
  };
  const semAc = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  // Acha UM agendamento de cliente pelo horário e/ou nome; se houver mais de um, pede para o dono escolher.
  async function acharAgendamento(dia, horaTxt, nome) {
    if (!horaTxt && !nome) throw new Error("Diga o horário ou o nome do cliente.");
    const hora = horaTxt ? lerHora(horaTxt) : null;
    const eventos = (await gcal.listEventsForDay(client.calendarId, dia)).filter((e) => e.hora && e.situacao !== "cancelado" && e.origem !== "bloqueio");
    let achados = eventos.filter((e) => (!hora || e.hora === hora) && (!nome || semAc(e.cliente).includes(semAc(nome)) || semAc(nome).includes(semAc(e.cliente))));
    if (achados.length === 0 && hora) achados = eventos.filter((e) => e.hora === hora);
    if (achados.length === 0) throw new Error(`Não achei agendamento ${nome ? `de ${nome} ` : ""}${hora ? `às ${hora} ` : ""}em ${sched.br(dia)}. Agenda do dia: ${eventos.map((e) => `${e.hora} ${e.cliente}`).join(", ") || "vazia"}.`);
    if (achados.length > 1) throw new Error(`Achei mais de um: ${achados.map((e) => `${e.hora} ${e.cliente} (${e.servico})`).join("; ")}. Pergunte ao dono qual.`);
    return achados[0];
  }

  const todas = [
    {
      name: "ver_agenda_do_dia",
      description: "Mostra a agenda de um dia (hora, cliente, serviço, status) só pra consulta — não é o fechamento do dia, não fala de faturamento e não pergunta sobre faltas ou encaixes. Aceita um parâmetro de data opcional; sem ele, mostra hoje.",
      parameters: { type: "object", properties: { ...DATA_PARAM } },
      async execute(args) {
        const dia = resolveDia(args);
        const events = await gcal.listEventsForDay(client.calendarId, dia);
        const ativos = events.filter((e) => e.situacao !== "cancelado").sort((a, b) => (a.hora || "").localeCompare(b.hora || ""));
        return {
          dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`,
          quantidade: ativos.length,
          agendamentos: ativos.map((e) => ({ hora: e.hora, cliente: e.cliente, servico: e.servico, status: e.situacao })),
        };
      },
    },
    {
      name: "resumo_do_dia",
      description: "Mostra os agendamentos de um dia (cliente, hora, serviço, valor, status) e o valor previsto se todos vierem. Aceita um parâmetro de data opcional; sem ele, mostra hoje.",
      parameters: { type: "object", properties: { ...DATA_PARAM } },
      async execute(args) {
        const dia = resolveDia(args);
        const events = await gcal.listEventsForDay(client.calendarId, dia);
        const ativos = events.filter((e) => e.situacao !== "cancelado");
        const previsto = ativos.reduce((t, e) => t + (client.services[e.servico]?.price || 0), 0);
        return {
          dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`,
          agendamentos: ativos.map((e) => ({
            cliente: e.cliente, hora: e.hora, servico: e.servico,
            valor: client.services[e.servico]?.price || 0,
            status: e.situacao === "faltou" ? "faltou" : "agendado",
          })),
          quantidade: ativos.length,
          previsto,
        };
      },
    },
    {
      name: "resumo_do_periodo",
      description: "Soma o faturamento da semana atual (desde segunda-feira) ou do mês atual (desde o dia 1), até hoje. Usa os fechamentos que o dono já fez dia a dia; dias que ele ainda não fechou entram como estimativa (baseada nos agendamentos, supondo que todos vieram), nunca como valor confirmado.",
      parameters: {
        type: "object",
        properties: { periodo: { type: "string", enum: ["semana", "mes"] } },
        required: ["periodo"],
      },
      async execute(args) {
        const today = sched.isoToday();
        const inicio = args.periodo === "mes" ? sched.startOfMonth(today) : sched.startOfWeek(today);
        const dias = sched.daysBetween(inicio, today);

        let confirmado = 0;
        let atendidosConfirmados = 0;
        let diasFechados = 0;
        const diasNaoFechados = [];
        let estimadoNaoFechado = 0;

        // Duas leituras para o período inteiro (antes eram até 2 por dia e estourava o limite do Google).
        const [fechamentos, porDia] = await Promise.all([
          gcal.fechamentosDoPeriodo(client.calendarId, inicio, today),
          gcal.eventosPorDia(client.calendarId, inicio, today),
        ]);
        for (const dia of dias) {
          const fechamento = fechamentos[dia];
          if (fechamento) {
            confirmado += fechamento.real;
            atendidosConfirmados += fechamento.atendidos;
            diasFechados++;
            continue;
          }
          if (!sched.isOpenDay(dia, client.businessHours)) continue;
          const events = porDia[dia] || [];
          const ativos = events.filter((e) => e.situacao !== "cancelado");
          if (ativos.length === 0) continue;
          estimadoNaoFechado += ativos.reduce((t, e) => t + (client.services[e.servico]?.price || 0), 0);
          diasNaoFechados.push(dia);
        }

        return {
          periodo: args.periodo,
          de: inicio,
          ate: today,
          faturamento_confirmado: confirmado,
          atendidos_confirmados: atendidosConfirmados,
          dias_fechados: diasFechados,
          dias_ainda_nao_fechados: diasNaoFechados,
          faturamento_estimado_dias_nao_fechados: estimadoNaoFechado,
          faturamento_total_projetado: confirmado + estimadoNaoFechado,
        };
      },
    },
    {
      name: "ver_custos",
      description: "Mostra a lista de custos fixos mensais cadastrada (aluguel, luz etc.), o total, e o custo de material por serviço. Use quando o dono perguntar o que está cadastrado.",
      parameters: { type: "object", properties: {} },
      async execute() {
        const c = await gcal.buscarCustos(client.calendarId);
        const fixos = fin.textoParaFixos(c.fixos);
        return { custos_fixos: fixos, total_fixos_mensais: fin.totalFixos(fixos), custos_sobre_faturamento_pct: fin.textoParaFixos(c.percentuais), meta_de_lucro_mensal: c.meta, custo_de_material_por_servico: fin.textoParaVariaveis(c.variaveis) };
      },
    },
    {
      name: "analise_financeira",
      description: "Calcula lucro do mês até agora, ponto de equilíbrio (quantos atendimentos por mês pagam as contas), projeção do mês e custo/margem de cada serviço. Usa só os dias que o dono já fechou (faturamento confirmado). Precisa dos custos cadastrados; se não houver, devolve um aviso para cadastrar primeiro.",
      parameters: { type: "object", properties: {} },
      async execute() {
        const c = await gcal.buscarCustos(client.calendarId);
        const fixos = fin.textoParaFixos(c.fixos);
        const variaveis = fin.textoParaVariaveis(c.variaveis);
        const percentuais = fin.textoParaFixos(c.percentuais);
        if (fixos.length === 0) return { aviso: "Ainda não há custos fixos cadastrados. Peça ao dono a lista (aluguel, luz, água, internet, produtos, etc.) e peça para ele falar com a equipe do Combinado." };

        const hoje = sched.isoToday();
        const inicio = sched.startOfMonth(hoje);
        const [y, m] = hoje.split("-").map(Number);
        const ultimo = `${y}-${String(m).padStart(2, "0")}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
        const diasMes = sched.daysBetween(inicio, ultimo).filter((d) => sched.isOpenDay(d, client.businessHours));
        const diasPassados = diasMes.filter((d) => d <= hoje);

        let faturamento = 0; const porServico = {}; const naoFechados = [];
        const [fechamentos, porDia] = await Promise.all([
          gcal.fechamentosDoPeriodo(client.calendarId, inicio, hoje),
          gcal.eventosPorDia(client.calendarId, inicio, hoje),
        ]);
        for (const dia of diasPassados) {
          const f = fechamentos[dia];
          if (!f) { if ((porDia[dia] || []).some((e) => e.situacao !== "cancelado")) naoFechados.push(dia); continue; }
          faturamento += f.real;
          const evs = (porDia[dia] || []).filter((e) => e.situacao !== "cancelado" && e.situacao !== "faltou");
          evs.forEach((e) => { porServico[e.servico] = (porServico[e.servico] || 0) + 1; });
          (f.encaixes || []).forEach((e) => { porServico[e.servico] = (porServico[e.servico] || 0) + e.quantidade; });
        }
        const diasFechados = diasPassados.filter((d) => !naoFechados.includes(d)).length;
        const r = fin.analisar({ fixos, variaveis, percentuais, meta: c.meta, services: client.services, faturamento, atendimentosPorServico: porServico, diasAbertosDecorridos: diasPassados.length - naoFechados.length, diasAbertosNoMes: diasMes.length });
        return { mes: `${String(m).padStart(2, "0")}/${y}`, dias_fechados: diasFechados, dias_com_agenda_ainda_nao_fechados: naoFechados, material_cadastrado_para: Object.keys(variaveis), ...r };
      },
    },
    {
      name: "definir_horario_do_dia",
      description: "Muda o horário de atendimento de UM dia só, a pedido do dono (ex.: 'hoje só vou até as 17h', 'amanhã abro às 11h', 'sábado não abro'). A partir daí o assistente só oferece e marca horários dentro dele. Não cancela agendamentos que já existem: devolve a lista dos que ficaram fora do novo horário para o dono resolver. Se o dono não citou o dia, é hoje. Horários só em horas cheias ou meias (17:00, 17:30). Para fechar o dia inteiro use fechado=true.",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          abre: { type: "string", description: "Horário de abertura do dia, HH:MM. Omita se a abertura é a normal." },
          fecha: { type: "string", description: "Horário em que o último atendimento TERMINA, HH:MM (ex.: 'até as 17h' = 17:00). Omita se o fechamento é o normal." },
          fechado: { type: "boolean", description: "true para não atender o dia inteiro." },
          motivo: { type: "string", description: "Opcional, só para registro." },
          confirmar_janela_curta: { type: "boolean", description: "Só passe true se o dono confirmou, com todas as letras, que o expediente do dia será mesmo muito curto (menos de 2 horas)." },
        },
      },
      async execute(args) {
        const dia = resolveDia(args, client.timezone);
        if (dia < sched.isoToday(client.timezone)) throw new Error("Esse dia já passou.");
        const hm = (v, nome) => {
          if (!v) return "";
          const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(v).trim());
          if (!m) throw new Error(`${nome} deve estar no formato HH:MM.`);
          const h = Number(m[1]), mi = Number(m[2] || 0);
          if (h > 23 || (mi !== 0 && mi !== 30)) throw new Error(`${nome}: use horas cheias ou meias (ex.: 17:00 ou 17:30).`);
          return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
        };
        const fechado = !!args.fechado;
        const abre = hm(args.abre, "Abertura");
        const fecha = hm(args.fecha, "Fechamento");
        if (!fechado && !abre && !fecha) throw new Error("Informe a nova abertura, o novo fechamento ou fechado=true.");
        const base = sched.horariosDoDia(client.businessHours, dia);
        const ini = abre || base.openTime || `${String(base.openHour).padStart(2, "0")}:00`;
        const fim = fecha || base.closeTime || `${String(base.closeHour).padStart(2, "0")}:00`;
        if (!fechado && ini >= fim) throw new Error("A abertura precisa ser antes do fechamento.");
        const tm = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
        if (!fechado && tm(fim) - tm(ini) < 120 && !args.confirmar_janela_curta) {
          throw new Error(`Isso deixaria o dia com só ${tm(fim) - tm(ini)} minutos de atendimento (${ini} às ${fim}). Se o dono quis bloquear UM horário específico, use bloquear_horario. Se ele quis mesmo um expediente tão curto, confirme com ele e chame de novo com confirmar_janela_curta=true.`);
        }
        await gcal.salvarHorarioEspecial(client.calendarId, dia, { abre, fecha, fechado, motivo: args.motivo || "" });

        // Agendamentos que já existiam e ficaram fora do novo horário (não são cancelados).
        const eventos = await gcal.listEventsForDay(client.calendarId, dia);
        const fora = eventos
          .filter((e) => e.hora && e.situacao !== "cancelado" && e.origem !== "bloqueio")
          .filter((e) => fechado || e.hora < ini || e.hora >= fim)
          .map((e) => ({ hora: e.hora, cliente: e.cliente, servico: e.servico }));
        return {
          ok: true,
          dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`,
          horario: fechado ? "fechado o dia todo" : `${ini} às ${fim}`,
          agendamentos_fora_do_novo_horario: fora,
          aviso: fora.length ? "Esses agendamentos continuam marcados. Pergunte ao dono se quer avisar os clientes e, se ele pedir, ajude a cancelar ou remarcar." : "Nenhum agendamento existente ficou fora do novo horário.",
        };
      },
    },
    {
      name: "voltar_horario_normal",
      description: "Desfaz o horário especial de um dia e volta ao horário normal da barbearia. Use se o dono disser que mudou de ideia ('pode voltar ao normal', 'vou atender até mais tarde mesmo'). Sem data, é hoje.",
      parameters: { type: "object", properties: { ...DATA_PARAM } },
      async execute(args) {
        const dia = resolveDia(args, client.timezone);
        const removeu = await gcal.removerHorarioEspecial(client.calendarId, dia);
        return { ok: true, dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`, tinha_horario_especial: removeu };
      },
    },
    {
      name: "agendar_para_cliente",
      description: "Marca um horário na agenda para um cliente a pedido do DONO (ex.: 'agenda o Kauan às 9:30, corte simples'). Só marca se o horário estiver livre e dentro do expediente do dia. Serve para cliente do balcão ou que ligou; o cliente não é avisado por WhatsApp.",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          hora: { type: "string", description: "Horário de início, HH:MM (horas cheias ou meias)." },
          servico: { type: "string", enum: Object.keys(client.services) },
          nome_cliente: { type: "string", description: "Nome do cliente." },
        },
        required: ["hora", "servico", "nome_cliente"],
      },
      async execute(args) {
        const dia = sched.checkDay(resolveDia(args, client.timezone), client.businessHours);
        const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(args.hora || "").trim().replace(/h$/i, ":00"));
        if (!m) throw new Error("Horário inválido. Use HH:MM (ex.: 09:30).");
        const hora = `${m[1].padStart(2, "0")}:${m[2] || "00"}`;
        if (hora.slice(3) !== "00" && hora.slice(3) !== "30") throw new Error("Use horas cheias ou meias (ex.: 09:30).");
        const servico = normServico(client, args.servico);
        if (!servico) throw new Error(`Serviço inválido. Opções: ${Object.keys(client.services).join(", ")}.`);
        let esp;
        try { esp = (await gcal.listarHorariosEspeciais(client.calendarId))[dia]; } catch (e) { console.error("Não consegui ler horário especial:", e.message); }
        const H = sched.horasDoDia(sched.horariosDoDia(client.businessHours, dia), esp);
        if (H.fechado) throw new Error("A barbearia não vai abrir nesse dia.");
        const minutos = client.services[servico].min;
        const barbeiro = client.barbers[0];
        const ev = await comTrava(client.calendarId, async () => {
          const eventos = await gcal.listEventsForDay(client.calendarId, dia);
          // O dono pode registrar atendimento de hoje que já passou (ex.: o cliente das 9:30 que já foi atendido):
          // a data "0000-00-00" desliga só a checagem de "horário que já passou"; expediente e conflitos continuam valendo.
          if (!sched.canFit("0000-00-00", barbeiro, hora, minutos, H, eventos, null, client.services)) {
            const motivo = sched.motivoNaoCabe(barbeiro, hora, minutos, H, eventos, null, client.services);
            const dica = /expediente/.test(motivo)
              ? " Se o dono quiser atender fora do expediente, use definir_horario_do_dia para estender o horário desse dia (com a confirmação dele) e tente de novo."
              : " Ofereça ao dono o horário livre mais próximo.";
            throw new Error(`Não deu para marcar ${args.nome_cliente} às ${hora}: ${motivo}.${dica}`);
          }
          return gcal.createEvent(client.calendarId, { dateISO: dia, hora, minutos, cliente: args.nome_cliente, servico, barbeiro, telefone: "", origem: "balcao" });
        });
        return { ok: true, dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`, hora: ev.hora, servico, cliente: args.nome_cliente };
      },
    },
    {
      name: "remarcar_cliente",
      description: "MUDA o horário (ou o dia) de um agendamento que JÁ EXISTE, a pedido do DONO (ex.: 'troca o cliente das 15:30 pra 13:30', 'passa o Mizrahi pra 13:30'). Move o mesmo agendamento: não cria outro. Use sempre isto para trocar horário; NUNCA use agendar_para_cliente para trocar. O cliente não é avisado por WhatsApp.",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          hora_atual: { type: "string", description: "HH:MM em que o cliente está marcado hoje (ou no dia informado)." },
          nome_cliente: { type: "string", description: "Nome do cliente, se o dono disse. Ajuda quando há dúvida." },
          nova_hora: { type: "string", description: "HH:MM do novo horário." },
          nova_data: { type: "string", description: "AAAA-MM-DD, só se mudar de dia. Omita para o mesmo dia." },
        },
        required: ["nova_hora"],
      },
      async execute(args) {
        const dia = resolveDia(args, client.timezone);
        const ev = await acharAgendamento(dia, args.hora_atual, args.nome_cliente);
        const novoDia = args.nova_data ? sched.checkDay(String(args.nova_data).trim(), client.businessHours) : dia;
        const hora = lerHora(args.nova_hora);
        let esp;
        try { esp = (await gcal.listarHorariosEspeciais(client.calendarId))[novoDia]; } catch (e) { console.error("Não consegui ler horário especial:", e.message); }
        const H = sched.horasDoDia(sched.horariosDoDia(client.businessHours, novoDia), esp);
        if (H.fechado) throw new Error("A barbearia não vai abrir nesse dia.");
        const tmin = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
        const minutos = ev.fimHora ? tmin(ev.fimHora) - tmin(ev.hora) : ((client.services[ev.servico] || {}).min || 30);
        const barbeiro = ev.barbeiro || client.barbers[0];
        const movido = await comTrava(client.calendarId, async () => {
          const eventos = await gcal.listEventsForDay(client.calendarId, novoDia);
          if (!sched.canFit("0000-00-00", barbeiro, hora, minutos, H, eventos, ev.id, client.services)) {
            throw new Error(`Não deu para passar ${ev.cliente} para ${hora}: ${sched.motivoNaoCabe(barbeiro, hora, minutos, H, eventos, ev.id, client.services)}. O agendamento continua às ${ev.hora}.`);
          }
          return gcal.moveEvent(client.calendarId, ev.id, { dateISO: novoDia, hora, minutos, barbeiro });
        });
        return { ok: true, cliente: ev.cliente, servico: ev.servico, de: `${sched.br(dia)} ${ev.hora}`, para: `${sched.WEEK[sched.fromIso(novoDia).getDay()]} ${sched.br(novoDia)} ${(movido && movido.hora) || hora}`, aviso: ev.telefone ? "O cliente marcou pelo WhatsApp; avise o dono que ele não foi notificado da troca." : undefined };
      },
    },
    {
      name: "cancelar_agendamento_cliente",
      description: "CANCELA um agendamento de cliente a pedido do DONO (ex.: 'cancela o Mizrahi das 15:30', 'desmarca o cliente das 14h'). Some da agenda e o horário fica livre. Para trocar de horário use remarcar_cliente.",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          hora: { type: "string", description: "HH:MM do agendamento a cancelar." },
          nome_cliente: { type: "string", description: "Nome do cliente, se o dono disse." },
        },
        required: [],
      },
      async execute(args) {
        const dia = resolveDia(args, client.timezone);
        const ev = await acharAgendamento(dia, args.hora, args.nome_cliente);
        await gcal.cancelEvent(client.calendarId, ev.id);
        return { ok: true, cancelado: `${ev.cliente}, ${ev.servico}, ${sched.br(dia)} às ${ev.hora}`, aviso: ev.telefone ? "O cliente marcou pelo WhatsApp e não foi avisado do cancelamento." : undefined };
      },
    },
    {
      name: "bloquear_horario",
      description: "Bloqueia UM horário ou uma faixa de horários de um dia (ex.: 'fecha o horário das 9:30', 'bloqueia das 14h às 15h'): o assistente deixa de oferecer esses horários, e o resto do dia continua normal. NÃO use definir_horario_do_dia para isso. Não mexe em agendamentos que já existem.",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          hora_inicio: { type: "string", description: "HH:MM, hora cheia ou meia." },
          hora_fim: { type: "string", description: "HH:MM em que o bloqueio termina. Se o dono falou de um horário só ('fecha o das 9:30'), omita: bloqueia 30 minutos." },
          motivo: { type: "string", description: "Opcional, só para registro." },
        },
        required: ["hora_inicio"],
      },
      async execute(args) {
        const dia = sched.checkDay(resolveDia(args, client.timezone), client.businessHours);
        const hm = (v, nome) => {
          const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(v || "").trim().replace(/h$/i, ":00"));
          if (!m) throw new Error(`${nome} inválido. Use HH:MM.`);
          const out = `${m[1].padStart(2, "0")}:${m[2] || "00"}`;
          if (out.slice(3) !== "00" && out.slice(3) !== "30") throw new Error(`${nome}: use horas cheias ou meias.`);
          return out;
        };
        const ini = hm(args.hora_inicio, "Início");
        const tm = (x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5));
        const fim = args.hora_fim ? hm(args.hora_fim, "Fim") : `${String(Math.floor((tm(ini) + 30) / 60)).padStart(2, "0")}:${String((tm(ini) + 30) % 60).padStart(2, "0")}`;
        if (tm(fim) <= tm(ini)) throw new Error("O fim do bloqueio precisa ser depois do início.");
        const minutos = tm(fim) - tm(ini);
        const conflitos = await comTrava(client.calendarId, async () => {
        const eventos = await gcal.listEventsForDay(client.calendarId, dia);
        const lista = eventos
          .filter((e) => e.hora && e.situacao !== "cancelado" && e.origem !== "bloqueio")
          .filter((e) => { const ei = tm(e.hora), ef = e.fimHora ? tm(e.fimHora) : ei + 30; return ei < tm(fim) && ef > tm(ini); })
          .map((e) => ({ hora: e.hora, cliente: e.cliente, servico: e.servico }));
        await gcal.createEvent(client.calendarId, { dateISO: dia, hora: ini, minutos, cliente: args.motivo || "Horário bloqueado", servico: "Bloqueio", barbeiro: client.barbers[0], telefone: "", origem: "bloqueio" });
        return lista;
        });
        return {
          ok: true,
          dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`,
          bloqueado: `${ini} às ${fim}`,
          agendamentos_que_ja_existiam_nesse_intervalo: conflitos,
          aviso: conflitos.length ? "Já havia agendamento nesse intervalo; ele continua marcado. Avise o dono." : "Pronto, esse intervalo não será mais oferecido aos clientes.",
        };
      },
    },
    {
      name: "liberar_horario",
      description: "Desfaz um bloqueio feito com bloquear_horario (ex.: 'libera o horário das 9:30 de novo'). Só remove bloqueios, nunca agendamentos de clientes.",
      parameters: {
        type: "object",
        properties: { ...DATA_PARAM, hora_inicio: { type: "string", description: "HH:MM do início do bloqueio a liberar." } },
        required: ["hora_inicio"],
      },
      async execute(args) {
        const dia = sched.checkDay(resolveDia(args, client.timezone), client.businessHours);
        const m = /^(\d{1,2}):?(\d{2})?$/.exec(String(args.hora_inicio || "").trim().replace(/h$/i, ":00"));
        if (!m) throw new Error("Horário inválido. Use HH:MM.");
        const hora = `${m[1].padStart(2, "0")}:${m[2] || "00"}`;
        const eventos = await gcal.listEventsForDay(client.calendarId, dia);
        const alvo = eventos.filter((e) => e.origem === "bloqueio" && e.hora === hora && e.situacao !== "cancelado");
        for (const e of alvo) await gcal.cancelEvent(client.calendarId, e.id);
        return { ok: true, dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`, hora, bloqueios_removidos: alvo.length };
      },
    },
    {
      name: "ver_horarios_especiais",
      description: "Lista os dias com horário especial combinado (de hoje em diante).",
      parameters: { type: "object", properties: {} },
      async execute() {
        const mapa = await gcal.listarHorariosEspeciais(client.calendarId);
        return {
          dias: Object.keys(mapa).sort().map((d) => ({
            dia: `${sched.WEEK[sched.fromIso(d).getDay()]} ${sched.br(d)}`,
            horario: mapa[d].fechado ? "fechado" : `${mapa[d].abre || "normal"} até ${mapa[d].fecha || "normal"}`,
          })),
        };
      },
    },
    {
      name: "registrar_fechamento",
      description: "Fecha um dia: registra quem faltou (nomes dos clientes agendados naquele dia) e os encaixes feitos no balcão (serviço e quantidade). Pode ser chamada de novo para corrigir; cada chamada substitui a anterior daquele dia. Devolve o faturamento real. Aceita um parâmetro de data opcional; sem ele, fecha hoje — use-o sempre que o dono estiver fechando um dia passado (ex.: 'fechamento de sábado').",
      parameters: {
        type: "object",
        properties: {
          ...DATA_PARAM,
          faltas: { type: "array", items: { type: "string" }, description: "Nomes dos clientes agendados que não vieram. Vazio se todos vieram." },
          encaixes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                servico: { type: "string", enum: Object.keys(client.services) },
                quantidade: { type: "integer" },
              },
              required: ["servico", "quantidade"],
            },
            description: "Atendimentos sem agendamento feitos no balcão. Vazio se não teve.",
          },
        },
        required: ["faltas", "encaixes"],
      },
      async execute(args) {
        const dia = resolveDia(args);
        if (dia > sched.isoToday()) {
          throw new Error("Não é possível fechar um dia que ainda não chegou.");
        }
        const events = await gcal.listEventsForDay(client.calendarId, dia);
        const ativos = events.filter((e) => e.situacao !== "cancelado");

        // Limpa marcações de falta de uma chamada anterior, para esta ser a fonte da verdade.
        for (const ev of ativos) {
          if (ev.situacao === "faltou") await gcal.setSituacao(client.calendarId, ev.id, "agendado");
        }

        const naoAchei = [];
        const faltaram = [];
        for (const nome of args.faltas || []) {
          const alvo = String(nome).trim().toLowerCase();
          const ev = ativos.find((e) =>
            e.situacao !== "faltou" &&
            (e.cliente.toLowerCase() === alvo || e.cliente.toLowerCase().split(" ")[0] === alvo.split(" ")[0])
          );
          if (ev) {
            await gcal.setSituacao(client.calendarId, ev.id, "faltou");
            faltaram.push(ev);
          } else {
            naoAchei.push(nome);
          }
        }

        const encaixes = (args.encaixes || [])
          .map((e) => ({ servico: e.servico, quantidade: Math.max(0, parseInt(e.quantidade, 10) || 0) }))
          .filter((e) => e.quantidade > 0 && client.services[e.servico]);

        const previsto = ativos.reduce((t, e) => t + (client.services[e.servico]?.price || 0), 0);
        const perdido = faltaram.reduce((t, e) => t + (client.services[e.servico]?.price || 0), 0);
        const extra = encaixes.reduce((t, e) => t + e.quantidade * client.services[e.servico].price, 0);
        const nEncaixes = encaixes.reduce((t, e) => t + e.quantidade, 0);
        const real = previsto - perdido + extra;
        const atendidos = ativos.length - faltaram.length + nEncaixes;

        const fechamento = {
          data: dia, previsto, faltas: faltaram.map((e) => `${e.cliente} (${e.hora}, ${e.servico})`),
          perdido, encaixes, extra, real, atendidos,
        };
        await gcal.salvarFechamentoDia(client.calendarId, dia, fechamento);

        return {
          ok: true, dia: `${sched.WEEK[sched.fromIso(dia).getDay()]} ${sched.br(dia)}`,
          previsto, faltas: fechamento.faltas, valor_perdido_com_faltas: perdido,
          encaixes, valor_encaixes: extra, faturamento_real: real, clientes_atendidos: atendidos,
          nomes_nao_encontrados_na_agenda: naoAchei,
        };
      },
    },
  ];
  // Custos e lucro são do plano Premium: ficam desligados até o cliente ter o recurso
  // (client.recursos.financeiro, ligado pelo formulário de cadastro).
  const FINANCEIRO = ["ver_custos", "analise_financeira"];
  const financeiroLigado = !!(client.recursos && client.recursos.financeiro);
  return todas.filter((t) => financeiroLigado || !FINANCEIRO.includes(t.name));
}

module.exports = { buildOwnerTools };
