import { type Request, type Response, Router } from "express";
import { withSchemaRetry } from "../config/ensureSchema.js";
import { RazorpayConfigError } from "../config/razorpay.js";
import { authenticateToken, requireDoctorId } from "../middleware/auth.js";
import {
  cancelDoctorSubscription,
  createDoctorSubscription,
  getDoctorSubscriptionSummary,
  listSubscriptionPlans,
  SubscriptionConflictError,
  SubscriptionNotFoundError,
  SubscriptionValidationError,
  syncSubscriptionPlans,
  verifyDoctorSubscriptionPayment,
} from "../services/subscription.js";

const router = Router();

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function handleSubscriptionError(res: Response, error: unknown): Response {
  if (error instanceof SubscriptionValidationError) {
    return res.status(400).json({ message: error.message });
  }
  if (error instanceof SubscriptionNotFoundError) {
    return res.status(404).json({ message: error.message });
  }
  if (error instanceof SubscriptionConflictError) {
    return res.status(409).json({ message: error.message });
  }
  if (error instanceof RazorpayConfigError) {
    return res.status(503).json({ message: error.message });
  }
  console.error("Doctor subscription error:", error);
  return res.status(500).json({ message: "Internal server error" });
}

router.get("/subscription/plans", async (_req: Request, res: Response) => {
  try {
    const plans = await withSchemaRetry(() => listSubscriptionPlans());
    return res.status(200).json({ plans });
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

router.post("/subscription/plans/sync", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  try {
    const plans = await withSchemaRetry(() => syncSubscriptionPlans());
    return res.status(200).json({
      message: "Subscription plans synced successfully",
      plans,
    });
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

router.get("/subscription", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  try {
    const summary = await withSchemaRetry(() => getDoctorSubscriptionSummary(doctorId));
    return res.status(200).json(summary);
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

router.post("/subscription", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  if (!isJsonObject(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }

  const rawPlan = req.body.plan ?? req.body.plan_code ?? req.body.billing_cycle;
  try {
    const created = await withSchemaRetry(() =>
      createDoctorSubscription(doctorId, rawPlan, {
        totalCount: req.body.total_count,
        customerNotify: req.body.customer_notify,
      }),
    );
    return res.status(201).json({
      message: "Subscription created successfully",
      ...created,
    });
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

router.post("/subscription/verify", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  if (!isJsonObject(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }

  try {
    const result = await withSchemaRetry(() =>
      verifyDoctorSubscriptionPayment(doctorId, {
        razorpayPaymentId: req.body.razorpay_payment_id,
        razorpaySubscriptionId: req.body.razorpay_subscription_id,
        razorpaySignature: req.body.razorpay_signature,
      }),
    );
    return res.status(200).json({
      message: "Subscription payment verified successfully",
      ...result,
    });
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

router.post("/subscription/cancel", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  if (req.body !== undefined && !isJsonObject(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }
  const body = isJsonObject(req.body) ? req.body : {};

  try {
    const result = await withSchemaRetry(() =>
      cancelDoctorSubscription(doctorId, {
        subscriptionId: body.subscription_id,
        cancelAtCycleEnd: body.cancel_at_cycle_end,
      }),
    );
    return res.status(200).json({
      message: result.cancel_at_cycle_end
        ? "Subscription scheduled to cancel at end of current billing cycle"
        : "Subscription cancelled successfully",
      ...result,
    });
  } catch (error) {
    return handleSubscriptionError(res, error);
  }
});

export default router;
