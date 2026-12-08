type WhatsAppPayload = {
  to: string;
  type: "text" | "template";
  text?: { body: string };
  template?: { name: string; language: { code: string } };
};

export type WhatsAppApiResult = {
  ok: boolean;
  data: unknown;
};

export async function sendToWhatsApp(payload: WhatsAppPayload): Promise<WhatsAppApiResult> {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.PHONE_NUMBER_ID;

  if (!token || !phoneNumberId) {
    throw new Error("WhatsApp Cloud API is not configured");
  }

  const apiVersion = process.env.WHATSAPP_API_VERSION || "v25.0";
  const response = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
  });

  const data: unknown = await response.json();
  if (!response.ok) {
    console.error("WhatsApp API error:", JSON.stringify(data));
  }

  return { ok: response.ok, data };
}

export function sendText(to: string, body: string): Promise<WhatsAppApiResult> {
  return sendToWhatsApp({ to, type: "text", text: { body } });
}

export function sendTemplate(
  to: string,
  name = "hello_world",
  languageCode = "en_US",
): Promise<WhatsAppApiResult> {
  return sendToWhatsApp({
    to,
    type: "template",
    template: { name, language: { code: languageCode } },
  });
}