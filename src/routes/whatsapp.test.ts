import { Request, Response, Router } from "express";
import { sendWhatsAppMessage } from "../services/whatsapp.js";

const router = Router();

router.post("/test-whatsapp", async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === "production") {
    return res.sendStatus(404);
  }

  const phone = req.body?.phone;
  if (typeof phone !== "string" || !phone.trim()) {
    return res.status(400).json({ success: false, message: "'phone' is required" });
  }

  try {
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