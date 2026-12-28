import { type Request, type Response, Router } from "express";
import { authenticateToken, requireDoctorId } from "../middleware/auth.js";
import { changeDoctorPassword } from "../services/doctor.password.js";

const router = Router();
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;

function pickFirstDefined(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

const changePasswordHandler = async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }

  const record = req.body as Record<string, unknown>;
  const currentPassword = pickFirstDefined(record, [
    "current_password",
    "old_password",
    "currentPassword",
    "oldPassword",
  ]);
  const newPassword = pickFirstDefined(record, [
    "new_password",
    "newPassword",
    "password",
  ]);
  const confirmPassword = pickFirstDefined(record, [
    "confirm_password",
    "confirmPassword",
  ]);

  if (typeof currentPassword !== "string" || !currentPassword) {
    return res.status(400).json({ message: "current_password is required" });
  }
  if (currentPassword.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({ message: `current_password must be at most ${MAX_PASSWORD_LENGTH} characters` });
  }

  if (typeof newPassword !== "string" || !newPassword) {
    return res.status(400).json({ message: "new_password is required" });
  }
  if (!newPassword.trim() || newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ message: `new_password must be at least ${MIN_PASSWORD_LENGTH} characters` });
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    return res.status(400).json({ message: `new_password must be at most ${MAX_PASSWORD_LENGTH} characters` });
  }

  if (confirmPassword !== undefined && (typeof confirmPassword !== "string" || confirmPassword !== newPassword)) {
    return res.status(400).json({ message: "confirm_password must match new_password" });
  }

  try {
    const result = await changeDoctorPassword(doctorId, currentPassword, newPassword);
    switch (result) {
      case "not_found":
        return res.status(404).json({ message: "Doctor not found" });
      case "invalid_current_password":
        return res.status(401).json({ message: "Invalid current password" });
      case "same_password":
        return res.status(400).json({ message: "new_password must be different from current_password" });
      case "updated":
        return res.status(200).json({ message: "Password changed successfully" });
    }
  } catch (error) {
    console.error("Change doctor password failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

router.post("/change-password", authenticateToken, changePasswordHandler);
router.patch("/change-password", authenticateToken, changePasswordHandler);

export default router;
