// Rede de segurança dos botões de serviço: se a IA perguntar "qual serviço?"
// em texto (em vez de chamar a ferramenta dos botões), o código percebe e troca
// a resposta pelos botões.

function semAcento(s) {
  return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// true se o texto é a IA perguntando qual serviço o cliente quer.
function ePerguntaDeServico(texto, services) {
  const t = semAcento(texto);
  if (!t.includes("?")) return false;
  if (/(agendad|confirmad|marcad|cancelad|remarcad)/.test(t)) return false; // confirmação, não pergunta
  const perguntaDireta = /(qual|que|quais) (servico|tipo de servico)|o que (voce )?(vai|quer|deseja|gostaria)|que servico/.test(t);
  const nomes = Object.keys(services || {}).filter((n) => t.includes(semAcento(n))).length;
  return perguntaDireta || (t.includes("servico") && nomes >= 2) || nomes >= 3;
}

const OUTROS = "Outros serviços";

// Botões de serviço (máximo 3 no WhatsApp). Com mais de 3 serviços, os "principais" viram botões
// e o terceiro botão é "Outros serviços", que abre uma lista com o resto.
function opcoesServico(client) {
  const nomes = Object.keys(client.services);
  if (nomes.length <= 3) return { botoes: nomes.map((n) => ({ id: n, title: n })), restantes: [] };
  const principais = (client.principais || nomes).filter((n) => nomes.includes(n)).slice(0, 2);
  const restantes = nomes.filter((n) => !principais.includes(n));
  return { botoes: [...principais.map((n) => ({ id: n, title: n })), { id: "outros", title: OUTROS }], restantes };
}

function eOutrosServicos(texto) {
  return semAcento(texto) === semAcento(OUTROS);
}

// Nome exato do serviço quando o texto é só isso (toque num botão ou item da lista); senão null.
function nomeDeServico(texto, services) {
  const t = semAcento(texto).trim();
  return Object.keys(services || {}).find((n) => semAcento(n) === t) || null;
}

// A mensagem do cliente já diz qual serviço quer (ex.: "quero corte+barba hoje 16h") e não é pedido de preço?
// Nesse caso não faz sentido mandar tabela nem botões: é só seguir para o horário.
function jaDisseOServico(texto) {
  const t = semAcento(texto);
  if (/(valor|valores|preco|precos|quanto|tabela|cardapio|catalogo)/.test(t)) return false;
  return /(corte\s*(\+|e|com)\s*(a\s*)?barba|cabelo\s*(\+|e|com)\s*(a\s*)?barba|\bbarba\b|acabament|corte simples)/.test(t);
}

module.exports = { ePerguntaDeServico, opcoesServico, eOutrosServicos, nomeDeServico, jaDisseOServico, OUTROS };
