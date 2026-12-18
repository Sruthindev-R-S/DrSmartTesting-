import express, { type NextFunction, type Request, type Response, Router } from "express";
import { withSchemaRetry } from "../config/ensureSchema.js";
import {
  parseRazorpayWebhookPayload,
  processRazorpayWebhook,
  verifyRazorpayWebhookSignature,
} from "../services/razorpay.webhook.js";

const router = Router();

interface RazorpayRawBodyRequest extends Request {
  rawBody?: Buffer;
}

// Capture rawBody when this router is mounted outside src/app.ts without re-parsing already-ended streams.
router.use((req: Request, res: Response, next: NextFunction) => {
  const typedReq = req as RazorpayRawBodyRequest;
  if (typedReq.rawBody !== undefined || req.readableEnded) {
    next();
    return;
  }

  express.json({
    verify: (innerReq, _res, buffer) => {
      (innerReq as RazorpayRawBodyRequest).rawBody = Buffer.from(buffer);
    },
  })(req, res, next);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof SyntaxError) {
    res.status(400).json({ message: "Invalid JSON payload" });
    return;
  }
  next(error);
});

router.get("/", (_req: Request, res: Response) => {
  return res.status(200).json({
    ok: true,
    configured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET?.trim()),
    message: "Razorpay webhook endpoint is active. Send POST requests with X-Razorpay-Signature.",
  });
});

router.post("/", async (req: Request, res: Response) => {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    return res.status(503).json({ message: "Razorpay webhook signature verification is not configured" });
  }

  const signature = req.header("x-razorpay-signature");
  const rawBody = (req as RazorpayRawBodyRequest).rawBody;
  if (!signature || !rawBody || !verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret)) {
    return res.status(401).json({ message: "Invalid Razorpay webhook signature" });
  }

  const payload = parseRazorpayWebhookPayload(req.body);
  if (!payload) {
    return res.status(400).json({ message: "Invalid Razorpay webhook payload" });
  }

  const eventId = req.header("x-razorpay-event-id")?.trim() || null;

  try {
    const result = await withSchemaRetry(() => processRazorpayWebhook(payload, eventId));
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error("Razorpay webhook processing failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;
