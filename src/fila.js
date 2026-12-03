// Ordem e travas para o atendimento.
//
// 1) Fila por telefone: o cliente costuma mandar "Oi" e logo depois "queria cortar amanhã".
//    Antes, cada mensagem rodava em paralelo: duas respostas da IA, histórico embaralhado e
//    o dobro de chamadas ao Google. Agora cada telefone tem uma fila: espera um instante para
//    juntar mensagens seguidas e processa uma vez; o que chegar durante o processamento entra
//    junto no próximo turno.
//
// 2) Trava por agenda: dois clientes tentando o mesmo horário ao mesmo tempo. Quem marca
//    (conferir se está livre + gravar) passa por comTrava, um de cada vez.

const filas = new Map(); // chave -> { pendentes: string[], rodando: bool, timer }

function enfileirar(chave, texto, processar, { esperaMs = 1200 } = {}) {
  let f = filas.get(chave);
  if (!f) { f = { pendentes: [], rodando: false, timer: null }; filas.set(chave, f); }
  f.pendentes.push(texto);
  if (f.rodando) return; // entra no próximo turno
  clearTimeout(f.timer);
  f.timer = setTimeout(() => rodar(chave, processar), esperaMs);
}

async function rodar(chave, processar) {
  const f = filas.get(chave);
  if (!f || f.rodando) return;
  f.timer = null;
  while (f.pendentes.length) {
    const textos = f.pendentes.splice(0);
    f.rodando = true;
    try {
      await processar(textos);
    } catch (err) {
      console.error("Erro não tratado na fila:", err); // processar já deve tratar os próprios erros
    } finally {
      f.rodando = false;
    }
  }
  filas.delete(chave);
}

const travas = new Map(); // chave -> Promise da última operação
async function comTrava(chave, fn) {
  const anterior = travas.get(chave) || Promise.resolve();
  let liberar;
  const minha = new Promise((r) => (liberar = r));
  const fila = anterior.then(() => minha);
  travas.set(chave, fila);
  await anterior;
  try {
    return await fn();
  } finally {
    liberar();
    if (travas.get(chave) === fila) travas.delete(chave);
  }
}

// Limita quantas chamadas simultâneas vão ao Google (rajadas estouram o limite por minuto).
function limitador(maximo) {
  let ativos = 0;
  const espera = [];
  return async function (fn) {
    if (ativos >= maximo) await new Promise((r) => espera.push(r)); // a vaga é passada direto por quem sai
    else ativos++;
    try {
      return await fn();
    } finally {
      const prox = espera.shift();
      if (prox) prox(); // entrega a vaga, ativos fica igual
      else ativos--;
    }
  };
}

module.exports = { enfileirar, comTrava, limitador };
