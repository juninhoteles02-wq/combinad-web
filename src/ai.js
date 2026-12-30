// Ponte entre as ferramentas (tools.js / ownerTools.js) e o modelo de IA.
// Hoje usa a OpenAI (chat.completions com "tools"), porque foi o crédito
// disponível no começo do projeto. Para trocar para o Claude depois, troque
// só este arquivo: a Anthropic tem o mesmo conceito de "tools" na Messages
// API, só muda o formato da chamada e da resposta.

const OpenAI = require("openai");
const { env } = require("./config");
const alerts = require("./alerts");

// Sem limite, uma chamada travada deixava o cliente esperando minutos (o padrão da biblioteca é 10 min).
// 45s por tentativa, até 2 novas tentativas automáticas em erro passageiro (429/5xx/rede).
const client = new OpenAI({ apiKey: env.openaiKey, timeout: 45 * 1000, maxRetries: 2 });

function toOpenAiTools(tools) {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters || { type: "object", properties: {} } },
  }));
}

// Modelo principal (OPENAI_MODEL). Se a conta não tiver acesso a ele (erro 404/modelo inexistente),
// cai para o modelo reserva em vez de derrubar o atendimento, e avisa quem cuida.
const MODELO_RESERVA = "gpt-4o-mini";
let modeloAtual = env.openaiModel;
async function criar(messages, tools) {
  try {
    return await client.chat.completions.create({ model: modeloAtual, messages, tools: toOpenAiTools(tools) });
  } catch (err) {
    const semAcesso = (err && (err.status === 404 || err.code === "model_not_found")) && modeloAtual !== MODELO_RESERVA;
    if (!semAcesso) throw err;
    alerts.notify(`modelo de IA ${modeloAtual} indisponível; usando ${MODELO_RESERVA}`, { erro: err });
    modeloAtual = MODELO_RESERVA;
    return client.chat.completions.create({ model: modeloAtual, messages, tools: toOpenAiTools(tools) });
  }
}

// Texto que só promete fazer algo ("vou verificar", "um momento") em vez de responder.
function ehAnuncio(texto) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return t.length > 0 && t.length < 200 && /(vou (verificar|consultar|checar|ver|conferir|buscar)|um (momento|instante)|so um (momento|instante)|aguard[ea]|ja (volto|retorno|te respondo|confirmo))/.test(t);
}

// Texto que fala de horários livres/disponíveis (com hora citada) como se tivesse consultado a agenda.
function falaDeHorarios(texto) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const temHora = /\b\d{1,2}(:\d{2}|h\d{0,2})\b/.test(t);
  if (temHora && /(disponiv|livre|livres|vago|vaga|\btemos\b|posso marcar|podemos marcar|quer confirmar|confirmar para|nao temos|sem horario)/.test(t)) return true;
  // Dizer que a barbearia não abre num dia sem ter consultado a agenda (ex.: 4/12, "não abre dia 30/12", uma quarta).
  return /(nao (vai |vamos |iremos )?(abr|funcion|atend|trabalh)|(estara|estaremos|vai estar|esta) fechad|feriado|recesso|nao tem expediente|nao esta dentro dos proximos|envie uma data entre|escolha uma data entre|dentro dos proximos dias)/.test(t);
}

// Texto que diz que marcou / que já está marcado (ex.: 30/12, "Já tem um Igor agendado às 15:30"
// e "Agendei o Gustavo..." sem ter chamado ferramenta nenhuma: nada foi gravado na agenda).
function afirmaAgendamento(texto) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return /(agendei|marquei|remarquei|cancelei|desmarquei|reagendei|(ja |esta |estao |foi |ficou |fica )(agendad|marcad|confirmad|remarcad|cancelad)|ja tem (um |uma |o |a )?.{0,30}(agendad|marcad)|seu (corte|horario|agendamento) (esta|foi|ficou)|agendamento (feito|criado|confirmado))/.test(t);
}

// history: [{role: "user"|"assistant", content: "..."}]  (sem o system prompt)
// tools: array vindo de buildTools()/buildOwnerTools(), cada um com .execute(args)
async function runConversation({ systemPrompt, history, tools, maxRounds = 6 }) {
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const messages = [{ role: "system", content: systemPrompt }, ...history];
  let empurrada = false;
  let cobrouAgenda = false;
  const descartaveis = [];
  const consultou = new Set(); // ferramentas chamadas neste atendimento

  for (let round = 0; round < maxRounds; round++) {
    const res = await criar(messages, tools);
    const msg = res.choices[0].message;
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      const texto = (msg.content || "").trim();
      // A IA às vezes "anuncia" ("vou verificar, um momento") e para, sem chamar a ferramenta.
      // Uma vez por conversa, manda ela fazer de verdade; o aviso e a bronca não ficam no histórico.
      if (!empurrada && ehAnuncio(texto) && round < maxRounds - 1) {
        empurrada = true;
        const nota = { role: "user", content: "[sistema] Não avise que vai fazer: faça agora usando as ferramentas e responda ao cliente já com o resultado." };
        descartaveis.push(msg, nota);
        messages.push(nota);
        continue;
      }
      // Falou de horários livres sem consultar a agenda neste atendimento: é chute. Manda consultar de verdade.
      if (!empurrada && round < maxRounds - 1 && !consultou.has("ver_horarios_livres") && toolByName.has("ver_horarios_livres") && falaDeHorarios(texto)) {
        empurrada = true;
        console.log("[IA] resposta sobre horários sem consulta à agenda; pedindo para consultar:", texto.slice(0, 120));
        const nota = { role: "user", content: "[sistema] Você falou de horários sem consultar a agenda. Chame ver_horarios_livres agora, com o dia e o serviço certos, e responda ao cliente usando só o que ela devolver (nunca ofereça um horário que já passou hoje)." };
        descartaveis.push(msg, nota);
        messages.push(nota);
        continue;
      }
      // Disse que agendou / que já está agendado sem ter chamado nenhuma ferramenta neste turno: inventou.
      // O histórico só guarda texto, então a IA às vezes copia respostas antigas ("Agendei o X...").
      if (consultou.size === 0 && afirmaAgendamento(texto)) {
        if (!cobrouAgenda && round < maxRounds - 1) {
          cobrouAgenda = true;
          console.log("[IA] afirmou agendamento sem usar ferramenta; mandando usar a agenda:", texto.slice(0, 120));
          const nota = { role: "user", content: "[sistema] Você respondeu sobre agendamento sem usar nenhuma ferramenta, então nada foi gravado nem conferido. O histórico pode estar desatualizado: não confie nele. Faça agora o que foi pedido com as ferramentas (para marcar, chame a ferramenta de agendamento; para saber se já existe, consulte a agenda do dia) e responda só com o resultado delas." };
          descartaveis.push(msg, nota);
          messages.push(nota);
          continue;
        }
        console.log("[IA] insistiu em afirmar agendamento sem ferramenta; resposta trocada:", texto.slice(0, 120));
        return { text: "Não consegui confirmar isso na agenda agora. Pode mandar o pedido de novo?", messages: messages.slice(1).filter((m) => !descartaveis.includes(m) && m !== msg) };
      }
      return { text: texto, messages: messages.slice(1).filter((m) => !descartaveis.includes(m)) };
    }

    for (const call of msg.tool_calls) {
      const tool = toolByName.get(call.function.name);
      consultou.add(call.function.name);
      let result;
      if (!tool) {
        result = { error: `Ferramenta desconhecida: ${call.function.name}` };
      } else {
        try {
          const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          result = await tool.execute(args);
        } catch (err) {
          result = { error: err.message || String(err) };
          // Erro de regra ("horário não está livre") é normal e o modelo explica ao cliente.
          // Erro de infraestrutura (Google fora do ar, credencial vencida) precisa chegar a quem cuida.
          if (alerts.ehErroDeInfra(err)) alerts.notify(`ferramenta ${call.function.name}`, { erro: err });
        }
      }
      // Registro curto de cada decisão da IA (sem telefone), para entender depois "por que ele respondeu isso".
      console.log(`[IA] ${call.function.name} ${String(call.function.arguments || "").slice(0, 200)} -> ${JSON.stringify(result).slice(0, 400)}`);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  return { text: "Desculpa, não consegui terminar agora. Pode repetir sua última mensagem?", messages: messages.slice(1) };
}

module.exports = { runConversation, ehAnuncio, falaDeHorarios, afirmaAgendamento };
