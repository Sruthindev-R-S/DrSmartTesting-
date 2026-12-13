import { Request, Response, Router } from "express";
import { pool } from "../config/prisma.js";
import { authenticateToken, type AuthenticatedRequest } from "../middleware/auth.js";
import { sendEmail } from "../services/email.send.js";
import { generateOTP, hashOTP } from "../utils/email.otp.js";

const router = Router();
const WEEKDAYS = new Set(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
const EDITABLE_FIELDS = new Set([
  "name",
  "email",
  "phone_number",
  "medical_qualifications",
  "specialty",
  "consultation_time",
  "leave_dates",
  "available_days",
]);

interface DoctorProfileRow {
  id: number;
  name: string;
  email: string;
  phone_number: string;
  medical_qualifications: unknown;
  specialty: string;
  consultation_time: unknown;
  leave_dates: unknown;
  available_days: unknown;
  verified: boolean;
}

function doctorIdFromRequest(req: Request, res: Response): number | null {
  const auth = (req as AuthenticatedRequest).auth;
  if (!auth || auth.role !== "doctor") {
    res.status(403).json({ message: "Doctor account required" });
    return null;
  }
  return auth.id;
}

function clinicReference(id: number): string {
  return `DR-${String(id).padStart(5, "0")}`;
}

function serializeProfile(doctor: DoctorProfileRow) {
  return {
    id: doctor.id,
    clinic_ref: clinicReference(doctor.id),
    name: doctor.name,
    medical_qualifications: doctor.medical_qualifications,
    specialty: doctor.specialty,
    email: doctor.email,
    phone_number: doctor.phone_number,
    consultation_time: doctor.consultation_time,
    leave_dates: doctor.leave_dates,
    available_days: doctor.available_days,
    verified: doctor.verified,
  };
}

function normalizeStringList(value: unknown, field: string): string[] {
  const values = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(values) || !values.every((item) => typeof item === "string")) {
    throw new Error(`${field} must be a string or an array of strings`);
  }
  return values.map((item) => item.trim()).filter(Boolean);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseSessionTime(value: string): number | null {
  const match = value.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  if (hour < 1 || hour > 12 || minute > 59) return null;
  return ((hour % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0)) * 60 + minute;
}

function isValidSessionRange(value: string): boolean {
  const match = value.match(/^(.+?)\s*(?:-|–|to)\s*(.+)$/i);
  if (!match) return false;
  const start = parseSessionTime(match[1]);
  const end = parseSessionTime(match[2]);
  return start !== null && end !== null && end > start;
}

router.get("/profile", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = doctorIdFromRequest(req, res);
  if (doctorId === null) return;

  try {
    const result = await pool.query<DoctorProfileRow>(
      `SELECT "id", "name", "email", "phone_number", "medical_qualifications",
              "specialty", "consultation_time", "leave_dates", "available_days", "verified"
       FROM "Doctor" WHERE "id" = $1`,
      [doctorId],
    );
    if (!result.rows[0]) return res.status(404).json({ message: "Doctor not found" });
    return res.status(200).json({ doctor: serializeProfile(result.rows[0]) });
  } catch (error) {
    console.error("Doctor profile load failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

router.patch("/profile", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = doctorIdFromRequest(req, res);
  if (doctorId === null) return;

  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ message: "Request body must be a JSON object" });
  }

  const updates = body as Record<string, unknown>;
  const unsupportedFields = Object.keys(updates).filter((field) => !EDITABLE_FIELDS.has(field));
  if (unsupportedFields.length) {
    return res.status(400).json({ message: "Unsupported profile fields", fields: unsupportedFields });
  }
  if (!Object.keys(updates).length) {
    return res.status(400).json({ message: "At least one profile field is required" });
  }

  try {
    const values: unknown[] = [];
    const assignments: string[] = [];
    const addValue = (column: string, value: unknown, json = false) => {
      values.push(json ? JSON.stringify(value) : value);
      const parameter = `$${values.length}${json ? "::jsonb" : ""}`;
      assignments.push(`"${column}" = ${parameter}`);
    };

    if ("name" in updates) {
      if (typeof updates.name !== "string" || !updates.name.trim() || updates.name.trim().length > 120) {
        return res.status(400).json({ message: "name must contain 1 to 120 characters" });
      }
      addValue("name", updates.name.trim());
    }

    if ("email" in updates) {
      if (typeof updates.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email.trim())) {
        return res.status(400).json({ message: "email must be a valid email address" });
      }
      addValue("email", updates.email.trim().toLowerCase());
    }

    if ("phone_number" in updates) {
      if (typeof updates.phone_number !== "string" || updates.phone_number.replace(/\D/g, "").length < 7 || updates.phone_number.replace(/\D/g, "").length > 15) {
        return res.status(400).json({ message: "phone_number must contain 7 to 15 digits" });
      }
      addValue("phone_number", updates.phone_number.trim());
    }

    if ("medical_qualifications" in updates) {
      const qualifications = normalizeStringList(updates.medical_qualifications, "medical_qualifications");
      addValue("medical_qualifications", qualifications, true);
    }

    if ("specialty" in updates) {
      if (typeof updates.specialty !== "string" || updates.specialty.trim().length > 120) {
        return res.status(400).json({ message: "specialty must be a string up to 120 characters" });
      }
      addValue("specialty", updates.specialty.trim());
    }

    if ("consultation_time" in updates) {
      const sessions = normalizeStringList(updates.consultation_time, "consultation_time");
      if (!sessions.length || sessions.some((session) => !isValidSessionRange(session))) {
        return res.status(400).json({ message: "consultation_time must contain valid ranges such as 10:00 AM - 02:00 PM" });
      }
      addValue("consultation_time", sessions, true);
    }

    if ("leave_dates" in updates) {
      const leaveDates = normalizeStringList(updates.leave_dates, "leave_dates");
      if (leaveDates.some((date) => !isIsoDate(date))) {
        return res.status(400).json({ message: "leave_dates must contain valid YYYY-MM-DD dates" });
      }
      addValue("leave_dates", [...new Set(leaveDates)], true);
    }

    if ("available_days" in updates) {
      const availableDays = normalizeStringList(updates.available_days, "available_days");
      if (availableDays.some((day) => !WEEKDAYS.has(day))) {
        return res.status(400).json({ message: "available_days contains an invalid weekday" });
      }
      addValue("available_days", [...new Set(availableDays)], true);
    }

    const currentResult = await pool.query<{ email: string }>(
      'SELECT "email" FROM "Doctor" WHERE "id" = $1',
      [doctorId],
    );
    if (!currentResult.rows[0]) return res.status(404).json({ message: "Doctor not found" });

    const emailChanged = "email" in updates && updates.email !== currentResult.rows[0].email;
    if (emailChanged) assignments.push('"verified" = false');

    values.push(doctorId);
    const updatedResult = await pool.query<DoctorProfileRow>(
      `UPDATE "Doctor" SET ${assignments.join(", ")}
       WHERE "id" = $${values.length}
       RETURNING "id", "name", "email", "phone_number", "medical_qualifications",
                 "specialty", "consultation_time", "leave_dates", "available_days", "verified"`,
      values,
    );
    const doctor = updatedResult.rows[0];

    if (emailChanged) {
      const otp = generateOTP();
      await pool.query(
        'INSERT INTO "otp" ("otp", "name", "email", "doctor_id") VALUES ($1, $2, $3, $4)',
        [hashOTP(otp), doctor.name, doctor.email, String(doctor.id)],
      );
      try {
        await sendEmail({ to: doctor.email, otp });
      } catch (error) {
        console.error("Updated doctor email verification send failed:", error);
        return res.status(502).json({
          message: "Profile updated, but verification email could not be sent",
          emailVerificationRequired: true,
          doctor: serializeProfile(doctor),
        });
      }
    }

    return res.status(200).json({
      message: emailChanged ? "Profile updated; verify the new email address" : "Profile updated successfully",
      emailVerificationRequired: Boolean(emailChanged),
      doctor: serializeProfile(doctor),
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      return res.status(409).json({ message: "Email or phone number is already in use" });
    }
    console.error("Doctor profile update failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;