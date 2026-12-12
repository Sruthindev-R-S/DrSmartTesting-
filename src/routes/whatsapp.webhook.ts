import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response, Router } from "express";
import prisma from "../config/prisma.js";
import { sendWhatsAppMessage } from "../services/whatsapp.js";

const router = Router();

type WhatsAppWebhookBody = {
  entry?: Array<{
    changes?: Array<{
      value?: {
        statuses?: Array<{
          status?: string;
          recipient_id?: string;
          errors?: unknown[];
        }>;
        messages?: Array<{
          from?: string;
          type?: string;
          text?: { body?: string };
        }>;
      };
    }>;
  }>;
};

async function processWebhookEvent(body: WhatsAppWebhookBody): Promise<void> {
  const value = body.entry?.[0]?.changes?.[0]?.value;
  const status = value?.statuses?.[0];

  if (status) {
    console.log(`Status: ${status.status ?? "unknown"} to ${status.recipient_id ?? "unknown"}`,
      status.errors ? JSON.stringify(status.errors) : "");
    return;
  }

  const message = value?.messages?.[0];
  if (!message?.from) return;

  if (message.type === "text" && typeof message.text?.body === "string") {
    const text = message.text.body.trim();
    console.log(`Message from ${message.from}: ${text}`);

    if (text.toLowerCase() === "hi") {
      await sendWhatsAppMessage({
        to: message.from,
        message: "Hello! Please enter the doctor's booking number to find their name and available days.",
      });
      return;
    }

    const digits = text.replace(/\D/g, "");
    const isPhoneNumber = /^[+\d\s()-]+$/.test(text) && digits.length >= 10;
    let doctor = isPhoneNumber
      ? await prisma.doctor.findUnique({
          where: { phone_number: text },
          select: { name: true, available_days: true },
        })
      : null;

    if (!doctor && isPhoneNumber && digits !== text) {
      doctor = await prisma.doctor.findUnique({
        where: { phone_number: digits },
        select: { name: true, available_days: true },
      });
    }

    const doctorId = Number(text);
    if (!doctor && /^\d+$/.test(text) && Number.isSafeInteger(doctorId) && doctorId > 0 && doctorId <= 2_147_483_647) {
      doctor = await prisma.doctor.findUnique({
        where: { id: doctorId },
        select: { name: true, available_days: true },
      });
    }

    if (isPhoneNumber || /^\d+$/.test(text)) {
      const availableDays = doctor
        ? Array.isArray(doctor.available_days)
          ? doctor.available_days.map(String).join(", ")
          : typeof doctor.available_days === "string"
            ? doctor.available_days
            : JSON.stringify(doctor.available_days)
        : "";

      await sendWhatsAppMessage({
        to: message.from,
        message: doctor
          ? `Doctor: ${doctor.name}\nAvailable days: ${availableDays || "Not provided"}`
          : "No doctor was found with that booking number. Please check the number and try again.",
      });
      return;
    }

    await sendWhatsAppMessage({
      to: message.from,
      message: "Send 'Hi' to start, or enter the doctor's booking number.",
    });
    return;
  }

  console.log(`Received ${message.type ?? "unknown message type"} from ${message.from}`);
}

router.get("/", (req: Request, res: Response) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (!verifyToken) {
    return res.status(503).send("Webhook verification is not configured");
  }

  if (mode === "subscribe" && token === verifyToken && typeof challenge === "string") {
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

router.post("/", (req: Request, res: Response) => {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  const signature = req.header("x-hub-signature-256");
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

  if (!appSecret) {
    return res.status(503).json({ message: "Webhook signature verification is not configured" });
  }

  if (!signature || !rawBody) {
    return res.sendStatus(401);
  }

  const expectedSignature = createHmac("sha256", appSecret).update(rawBody).digest();
  const receivedHex = signature.match(/^sha256=([a-f0-9]{64})$/i)?.[1];
  if (!receivedHex) {
    return res.sendStatus(401);
  }

  const receivedSignature = Buffer.from(receivedHex, "hex");
  if (!timingSafeEqual(expectedSignature, receivedSignature)) {
    return res.sendStatus(401);
  }

  if (req.body?.object !== "whatsapp_business_account") {
    return res.sendStatus(400);
  }

  res.sendStatus(200);
  void processWebhookEvent(req.body as WhatsAppWebhookBody).catch((error: unknown) => {
    console.error("Webhook error:", error);
  });
});

export default router;