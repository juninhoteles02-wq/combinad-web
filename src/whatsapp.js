const { env } = require("./config");
const alerts = require("./alerts");

// Envio comum: tenta de novo quando a falha é passageira (rede, 429, 5xx) e,
// se mesmo assim não der, avisa quem cuida do Combinado (ver alerts.js).
// Devolve true/false como antes: quem chama não precisa mudar nada.
async function postMessage(phoneNumberId, payload, rotulo, telefone) {
  const url = `https://graph.facebook.com/${env.graphVersion}/${phoneNumberId}/messages`;
  try {
    await alerts.comRetry(async () => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.whatsappToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ messaging_product: "whatsapp", to: payload.to, ...payload.body }),
      });
      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`WhatsApp respondeu ${res.status}: ${errText.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
    }, { tentativas: 4, baseMs: 1000 }); // ~1s, 3s, 9s: a Meta costuma voltar em segundos
    return true;
  } catch (err) {
    console.error(`Falha ao enviar ${rotulo}:`, err.message);
    alerts.notify(`envio de ${rotulo} pelo WhatsApp`, { erro: err, telefone }); // sem await: não atrasa a resposta
    return false;
  }
}

async function sendText(phoneNumberId, to, body) {
  return postMessage(phoneNumberId, { to, body: { type: "text", text: { body } } }, "mensagem", to);
}

// Envia um template aprovado (necessário para o lembrete da véspera, que é
// mensagem iniciada pela empresa, fora da janela de 24h de conversa aberta).
async function sendTemplate(phoneNumberId, to, templateName, languageCode, components) {
  return postMessage(
    phoneNumberId,
    {
      to,
      body: {
        type: "template",
        template: { name: templateName, language: { code: languageCode || "pt_BR" }, components: components || [] },
      },
    },
    "template",
    to
  );
}

// Envia uma imagem por link público (a Meta baixa o arquivo; máximo 5 MB, JPG ou PNG).
async function sendImage(phoneNumberId, to, link, caption) {
  const image = { link };
  if (caption) image.caption = caption;
  return postMessage(phoneNumberId, { to, body: { type: "image", image } }, "imagem", to);
}

// Envia até 3 botões de resposta rápida (o cliente toca, não precisa digitar).
// buttons: [{ id, title }], title com no máximo 20 caracteres (limite da Meta).
// imagemLink (opcional): mostra a imagem no topo da própria mensagem de botões, então imagem e botões
// chegam juntos e na ordem certa (enviar a imagem à parte pode chegar depois dos botões).
async function sendButtons(phoneNumberId, to, bodyText, buttons, imagemLink) {
  return postMessage(
    phoneNumberId,
    {
      to,
      body: {
        type: "interactive",
        interactive: {
          type: "button",
          ...(imagemLink ? { header: { type: "image", image: { link: imagemLink } } } : {}),
          body: { text: bodyText },
          action: {
            buttons: buttons.slice(0, 3).map((b) => ({
              type: "reply",
              reply: { id: String(b.id).slice(0, 256), title: String(b.title).slice(0, 20) },
            })),
          },
        },
      },
    },
    "botões",
    to
  );
}

// Lista de opções (até 10 linhas): o cliente toca no botão, abre a lista e escolhe.
// rows: [{ id, title (até 24 caracteres), description (até 72) }]
async function sendList(phoneNumberId, to, bodyText, botao, rows) {
  return postMessage(
    phoneNumberId,
    {
      to,
      body: {
        type: "interactive",
        interactive: {
          type: "list",
          body: { text: bodyText },
          action: {
            button: String(botao).slice(0, 20),
            sections: [{
              title: "Serviços",
              rows: rows.slice(0, 10).map((r) => ({
                id: String(r.id).slice(0, 200),
                title: String(r.title).slice(0, 24),
                ...(r.description ? { description: String(r.description).slice(0, 72) } : {}),
              })),
            }],
          },
        },
      },
    },
    "lista",
    to
  );
}

// Tipos de mensagem que recebemos mas não conseguimos "ler" (não é texto).
// Mapeados pro nome em português usado na resposta automática.
const TIPOS_NAO_SUPORTADOS = {
  audio: "áudio",
  image: "foto",
  video: "vídeo",
  document: "arquivo",
  sticker: "figurinha",
  location: "localização",
  contacts: "contato",
};

// Extrai as mensagens de um payload de webhook da Meta.
// Devolve uma lista de { phoneNumberId, from, text, waMessageId, unsupported }
// (pode vir vazia: por ex. quando o webhook é só uma atualização de status
// "entregue/lido"). Quando "unsupported" vem preenchido, "text" vem null —
// é uma mensagem que recebemos mas não sabemos processar (áudio, foto etc.).
function parseIncoming(body) {
  const out = [];
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const phoneNumberId = value.metadata && value.metadata.phone_number_id;
      for (const m of value.messages || []) {
        if (m.type === "text" && m.text) {
          out.push({ phoneNumberId, from: m.from, text: m.text.body, waMessageId: m.id });
        } else if (m.type === "button" && m.button) {
          out.push({ phoneNumberId, from: m.from, text: m.button.text, waMessageId: m.id });
        } else if (m.interactive && m.interactive.button_reply) {
          out.push({ phoneNumberId, from: m.from, text: m.interactive.button_reply.title, waMessageId: m.id });
        } else if (m.interactive && m.interactive.list_reply) {
          out.push({ phoneNumberId, from: m.from, text: m.interactive.list_reply.title, waMessageId: m.id });
        } else if (TIPOS_NAO_SUPORTADOS[m.type]) {
          out.push({ phoneNumberId, from: m.from, text: null, unsupported: TIPOS_NAO_SUPORTADOS[m.type], waMessageId: m.id });
        }
      }
    }
  }
  return out;
}

module.exports = { sendText, sendTemplate, sendImage, sendButtons, sendList, parseIncoming };
