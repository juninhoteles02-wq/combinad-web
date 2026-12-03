// Lembrete da véspera: todo dia às 18h (horário de Brasília), olha os
// agendamentos de amanhã de cada cliente e manda um template aprovado
// perguntando se a pessoa confirma ou quer remarcar.
//
// IMPORTANTE: mensagens que a empresa inicia (o cliente não mandou nada nas
// últimas 24h) só podem ser um "template" pré-aprovado pela Meta. Crie um
// em Meta for Developers > WhatsApp > Modelos de mensagem, por exemplo:
//   Nome: lembrete_vespera
//   Corpo: "Oi {{1}}! Passando pra lembrar do seu horário amanhã às {{2}}, {{3}}.
//           Responda 1 para confirmar ou 2 para remarcar."
// e ajuste ELIAS_REMINDER_TEMPLATE no .env com o nome exato.

const cron = require("node-cron");
const { CLIENTS } = require("./config");
const gcal = require("./googleCalendar");
const sched = require("./scheduling");
const wa = require("./whatsapp");
const alerts = require("./alerts");
const { getClientConvo } = require("./state");

const PAUSA_ENTRE_LEMBRETES_MS = Number(process.env.PAUSA_LEMBRETES_MS || 20000);

function tomorrowISO() {
  const hoje = sched.fromIso(sched.isoToday());
  const d = new Date(hoje);
  d.setDate(hoje.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function sendRemindersForClient(client) {
  const amanha = tomorrowISO();
  if (!sched.isOpenDay(amanha, client.businessHours)) return;
  const events = await gcal.listEventsForDay(client.calendarId, amanha);
  // Pula quem já recebeu o lembrete (ex.: o job rodou duas vezes ou o servidor reiniciou).
  const pendentes = events.filter((e) => e.situacao === "agendado" && e.telefone && !e.lembreteEm);

  for (const ev of pendentes) {
    const dia = `${sched.WEEK[sched.fromIso(amanha).getDay()]} (${sched.br(amanha)})`;
    const ok = await wa.sendTemplate(client.phoneNumberId, ev.telefone, client.reminderTemplate, "pt_BR", [
      {
        type: "body",
        parameters: [
          { type: "text", text: ev.cliente },
          { type: "text", text: `${dia} às ${ev.hora}` },
          { type: "text", text: ev.servico },
        ],
      },
    ]);
    if (ok) {
      const convo = getClientConvo(ev.telefone);
      convo.lastReminderEventId = ev.id;
      try {
        await gcal.patchEvent(client.calendarId, ev.id, { extendedProperties: { private: { lembreteEm: new Date().toISOString() } } });
      } catch (err) {
        console.error(`Lembrete enviado, mas não consegui gravar o marcador no evento ${ev.id}:`, err.message);
      }
      console.log(`Lembrete enviado para ${ev.cliente} (${ev.telefone}) - ${client.displayName}`);
    }
    // Espaça os envios: as respostas dos clientes chegam espalhadas em vez de todas no mesmo minuto.
    await new Promise((r) => setTimeout(r, PAUSA_ENTRE_LEMBRETES_MS));
  }
}

function start() {
  // Todo dia às 18h, sempre no horário de Brasília (não depende do fuso do servidor).
  cron.schedule("0 18 * * *", async () => {
    for (const client of CLIENTS) {
      if (!client.calendarId || !client.phoneNumberId) continue;
      try {
        await sendRemindersForClient(client);
      } catch (err) {
        console.error(`Erro ao enviar lembretes de ${client.displayName}:`, err);
        alerts.notify("lembretes da véspera", { erro: err, detalhe: client.displayName });
      }
    }
  }, { timezone: "America/Sao_Paulo" });
}

start();

module.exports = { sendRemindersForClient };
