import { Request, Response, Router } from "express";
import { sendTemplate, sendText } from "../services/whatsapp.api.js";

const router = Router();

router.post("/send", async (req: Request, res: Response) => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: "WhatsApp send endpoint is not configured" });
  }

  if (req.get("x-api-key") !== apiKey) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const { to, text, template } = req.body ?? {};
  if (typeof to !== "string" || !to.trim()) {
    return res.status(400).json({ error: "'to' is required" });
  }
  if (template !== undefined && (typeof template !== "string" || !template.trim())) {
    return res.status(400).json({ error: "'template' must be a non-empty string" });
  }
  if (!template && text !== undefined && typeof text !== "string") {
    return res.status(400).json({ error: "'text' must be a string" });
  }

  try {
    const result = template
      ? await sendTemplate(to.trim(), template.trim())
      : await sendText(to.trim(), typeof text === "string" && text ? text : "Hello from my server");

    return res.status(result.ok ? 200 : 502).json(result.data);
  } catch (error) {
    if (error instanceof Error && error.message === "WhatsApp Cloud API is not configured") {
      return res.status(503).json({ error: error.message });
    }
    console.error("WhatsApp send failed:", error);
    return res.status(502).json({ error: "WhatsApp message could not be sent" });
  }
});

export default router;