import { Request, Response, Router } from "express";
import { sendWhatsAppMessage } from "../services/whatsapp.js";

const router = Router();
const TEST_MESSAGE_COOLDOWN_MS = 60_000;
let lastTestMessageAt = 0;

router.post("/test-whatsapp", async (req: Request, res: Response) => {
  const allowedPhone = process.env.WHATSAPP_TEST_PHONE?.replace(/\D/g, "");
  if (!allowedPhone) {
    return res.status(503).json({ success: false, message: "WhatsApp test phone is not configured" });
  }

  const phone = req.body?.phone;
  if (typeof phone !== "string" || !phone.trim()) {
    return res.status(400).json({ success: false, message: "'phone' is required" });
  }
  if (phone.replace(/\D/g, "") !== allowedPhone) {
    return res.status(403).json({ success: false, message: "Phone is not enabled for test messages" });
  }
  if (Date.now() - lastTestMessageAt < TEST_MESSAGE_COOLDOWN_MS) {
    return res.status(429).json({ success: false, message: "Please wait before sending another test message" });
  }

  try {
    lastTestMessageAt = Date.now();
    const result = await sendWhatsAppMessage({
      to: phone.trim(),
      message: "Hello! This is a test message from DrSmart.",
    });

    return res.status(200).json({
      success: true,
      messageId: result.messages?.[0]?.id,
    });
  } catch (error) {
    console.error("WhatsApp test message failed:", error);
    return res.status(500).json({
      success: false,
      message: "WhatsApp message failed",
    });
  }
});

export default router;