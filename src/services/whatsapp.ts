
const API_VERSION = process.env.WHATSAPP_API_VERSION;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;

interface SendTextOptions {
  to: string;
  message: string;
}

export async function sendWhatsAppMessage({
  to,
  message,
}: SendTextOptions) {
  if (!API_VERSION || !PHONE_NUMBER_ID || !ACCESS_TOKEN) {
    throw new Error("WhatsApp configuration is missing");
  }

  // Normalize recipient number to country-code + digits.
  const recipient = to.replace(/\D/g, "");

  if (!recipient || !message.trim()) {
    throw new Error("Invalid recipient or message");
  }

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
        type: "text",
        text: {
          body: message,
        },
      }),
    }
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("WhatsApp API error:", data);
    throw new Error("Failed to send WhatsApp message");
  }

  return data;
}
