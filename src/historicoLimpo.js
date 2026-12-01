// Versões antigas guardavam "(opções de serviço enviadas por botões)" no histórico quando só os botões
// iam para o cliente. A IA aprendia a copiar isso como se fosse resposta. Aqui tiramos esses marcadores
// (e qualquer resposta que seja só uma nota entre parênteses) do que ela lê e do que ela escreve.
function ehMarcadorInterno(texto) {
  const t = String(texto || "").trim();
  return t.length > 0 && t.length < 120 && /^\(.*\)$/s.test(t) && /bot[õo]es|enviad|ferramenta/i.test(t);
}
function limparHistorico(history) {
  return (history || [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && !m.tool_calls && typeof m.content === "string" && m.content.length > 0)
    .filter((m) => !(m.role === "assistant" && ehMarcadorInterno(m.content)))
    .map((m) => ({ role: m.role, content: m.content })); // tira restos de chamadas de ferramenta que a OpenAI recusaria
}

module.exports = { ehMarcadorInterno, limparHistorico };
