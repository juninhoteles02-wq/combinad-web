const assert = require("assert");
const { enfileirar, comTrava, limitador } = require("../src/fila");
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // mensagens seguidas viram um turno; o que chega durante o processamento vira o próximo
  const turnos = [];
  const proc = async (textos) => { turnos.push(textos); await espera(50); };
  enfileirar("a", "Oi", proc, { esperaMs: 20 });
  enfileirar("a", "queria cortar amanhã", proc, { esperaMs: 20 });
  await espera(35);
  enfileirar("a", "às 10h", proc, { esperaMs: 20 });
  enfileirar("b", "outro cliente", proc, { esperaMs: 20 });
  await espera(200);
  assert.deepStrictEqual(turnos.filter((t) => t[0] !== "outro cliente"), [["Oi", "queria cortar amanhã"], ["às 10h"]]);
  assert(turnos.some((t) => t[0] === "outro cliente"), "outro telefone não espera");
  console.log("ok: fila junta mensagens seguidas e não processa o mesmo telefone em paralelo");

  // erro num turno não trava a fila
  const vistos = [];
  enfileirar("c", "1", async () => { throw new Error("x"); }, { esperaMs: 1 });
  await espera(20);
  enfileirar("c", "2", async (t) => vistos.push(...t), { esperaMs: 1 });
  await espera(20);
  assert.deepStrictEqual(vistos, ["2"]);
  console.log("ok: erro num turno não trava a fila");

  // trava: um de cada vez, na ordem; erro libera
  const ordem = [];
  await Promise.allSettled([
    comTrava("cal", async () => { ordem.push("a1"); await espera(30); ordem.push("a2"); }),
    comTrava("cal", async () => { ordem.push("b1"); throw new Error("ocupado"); }),
    comTrava("cal", async () => { ordem.push("c1"); }),
  ]);
  assert.deepStrictEqual(ordem, ["a1", "a2", "b1", "c1"]);
  console.log("ok: trava de agenda serializa e libera após erro");

  // limitador
  const lim = limitador(2);
  let ativos = 0, pico = 0;
  await Promise.all(Array.from({ length: 8 }, () => lim(async () => { ativos++; pico = Math.max(pico, ativos); await espera(10); ativos--; })));
  assert.strictEqual(pico, 2);
  console.log("ok: limitador respeita o máximo");
})().catch((e) => { console.error("FALHOU:", e); process.exit(1); });
