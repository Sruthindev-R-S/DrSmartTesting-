import { type Request, type Response, Router } from "express";
import { resetDoctorPasswordByEmail } from "../services/doctor.password.js";
import { EmailConfigError, EmailDeliveryError } from "../services/email.send.js";

const router = Router();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const forgetPasswordHandler = async (req: Request, res: Response) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }

  const { email } = req.body as { email?: unknown };
  if (typeof email !== "string" || !email.trim()) {
    return res.status(400).json({ message: "email is required" });
  }

  const trimmedEmail = email.trim();
  if (trimmedEmail.length > 320 || !EMAIL_REGEX.test(trimmedEmail)) {
    return res.status(400).json({ message: "email must be a valid email address" });
  }

  try {
    const updated = await resetDoctorPasswordByEmail(trimmedEmail);
    if (!updated) {
      return res.status(404).json({ message: "Doctor not found" });
    }

    return res.status(200).json({
      message: "New 8-digit password sent to email successfully",
    });
  } catch (error) {
    if (error instanceof EmailConfigError) {
      console.error("Forget password email config error:", error);
      return res.status(503).json({ message: "Email service is not configured" });
    }
    if (error instanceof EmailDeliveryError) {
      console.error("Forget password email delivery failed:", error);
      return res.status(502).json({ message: "Failed to send password reset email" });
    }
    console.error("Forget password failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

router.post("/forget-password", forgetPasswordHandler);
router.post("/forgot-password", forgetPasswordHandler);

export default router;
