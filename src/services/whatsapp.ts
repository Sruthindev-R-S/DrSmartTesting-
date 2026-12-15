
const API_VERSION = process.env.WHATSAPP_API_VERSION;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;

interface SendTextOptions {
  to: string;
  message: string;
}

export interface WhatsAppListRow {
  id: string;
  title: string;
  description?: string;
}

export interface WhatsAppReplyButton {
  id: string;
  title: string;
}

interface SendListOptions {
  to: string;
  message: string;
  buttonLabel: string;
  sectionTitle: string;
  rows: WhatsAppListRow[];
}

interface SendButtonsOptions {
  to: string;
  message: string;
  buttons: WhatsAppReplyButton[];
}

async function sendPayload(to: string, payload: Record<string, unknown>) {
  if (!API_VERSION || !PHONE_NUMBER_ID || !ACCESS_TOKEN) {
    throw new Error("WhatsApp configuration is missing");
  }

  const recipient = to.replace(/\D/g, "");
  if (!recipient) throw new Error("Invalid recipient");

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipient,
        ...payload,
      }),
    },
  );

  const data = await response.json();
  if (!response.ok) {
    console.error("WhatsApp API error:", data);
    throw new Error("Failed to send WhatsApp message");
  }
  return data;
}

export async function sendWhatsAppMessage({
  to,
  message,
}: SendTextOptions) {
  if (!message.trim()) throw new Error("Invalid message");
  return sendPayload(to, { type: "text", text: { body: message } });
}

export async function sendWhatsAppListMessage({
  to,
  message,
  buttonLabel,
  sectionTitle,
  rows,
}: SendListOptions) {
  if (!message.trim() || !buttonLabel.trim() || !sectionTitle.trim() || rows.length < 1 || rows.length > 10) {
    throw new Error("Invalid WhatsApp list message");
  }

  return sendPayload(to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: message },
      action: {
        button: buttonLabel,
        sections: [{ title: sectionTitle, rows }],
      },
    },
  });
}

export async function sendWhatsAppButtonsMessage({
  to,
  message,
  buttons,
}: SendButtonsOptions) {
  if (!message.trim() || buttons.length < 1 || buttons.length > 3) {
    throw new Error("Invalid WhatsApp buttons message");
  }

  const formattedButtons = buttons.map((button) => {
    const id = button.id.trim();
    const title = button.title.trim();
    if (!id || id.length > 256 || !title || title.length > 20) {
      throw new Error("Invalid WhatsApp button option");
    }
    return {
      type: "reply",
      reply: { id, title },
    };
  });

  return sendPayload(to, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: message },
      action: { buttons: formattedButtons },
    },
  });
}
