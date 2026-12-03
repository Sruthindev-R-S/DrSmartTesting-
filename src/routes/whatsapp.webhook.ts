import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response, Router } from "express";

const router = Router();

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

  return res.sendStatus(200);
});

export default router;