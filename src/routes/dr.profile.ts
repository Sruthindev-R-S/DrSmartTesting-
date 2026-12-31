import { isDayMap, readSchedule, scheduleFields, scheduledTime, validateSchedule } from "../utils/doctor.schedule.js";
import { Request, Response, Router } from "express";
import { pool } from "../config/prisma.js";
import { authenticateToken, requireDoctorId } from "../middleware/auth.js";
import { isValidIsoDate } from "../services/booking.cleanup.js";
import { sendEmail } from "../services/email.send.js";
import {
  listDoctorLeaveDates,
  listDoctorTimeLeaves,
  parseDoctorLeaves,
  serializeDoctorLeaves,
} from "../utils/doctor.leave.js";
import { generateOTP, hashOTP } from "../utils/email.otp.js";
import { BookingValidationError, parseTimePeriod } from "../utils/time.period.js";

const router = Router();
const WEEKDAYS = new Set(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
const EDITABLE_FIELDS = new Set([
  "name",
  "email",
  "phone_number",
  "medical_qualifications",
  "specialty",
  "schedule",
  "consultation_time",
  "leave_dates",
  "leave_slots",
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

function clinicReference(id: number): string {
  return `DR-${String(id).padStart(5, "0")}`;
}

function serializeProfile(doctor: DoctorProfileRow) {
  const parsedLeaves = parseDoctorLeaves(doctor.leave_dates);
  return {
    id: doctor.id,
    clinic_ref: clinicReference(doctor.id),
    name: doctor.name,
    medical_qualifications: doctor.medical_qualifications,
    specialty: doctor.specialty,
    email: doctor.email,
    phone_number: doctor.phone_number,
    ...scheduleFields(doctor),
    leave_dates: listDoctorLeaveDates(parsedLeaves),
    leave_slots: listDoctorTimeLeaves(parsedLeaves),
    verified: doctor.verified,
  };
}

function normalizeStringList(value: unknown, field: string): string[] {
  const values = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(values) || !values.every((item) => typeof item === "string")) {
    throw new BookingValidationError(`${field} must be a string or an array of strings`);
  }
  return values.map((item) => item.trim()).filter(Boolean);
}

router.get("/profile", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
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
  const doctorId = requireDoctorId(req, res);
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

    const schedule = "schedule" in updates ? validateSchedule(updates.schedule) : undefined;
    const legacyUpdate = "available_days" in updates || "consultation_time" in updates;
    if (schedule) {
      if (legacyUpdate) throw new BookingValidationError("Send schedule alone without available_days or consultation_time");
      addValue("consultation_time", schedule, true);
      addValue("available_days", Object.keys(schedule), true);
    }

    if ("consultation_time" in updates) {
      const sessions = normalizeStringList(updates.consultation_time, "consultation_time");
      if (!sessions.length || sessions.length > 24 || sessions.some((session) => !parseTimePeriod(session))) {
        return res.status(400).json({ message: "consultation_time must contain valid time periods such as 12 - 2 or 10:00 AM - 02:00 PM" });
      }
      addValue("consultation_time", sessions, true);
    }

    let updatedFullLeaveDates: string[] | undefined;
    if ("leave_dates" in updates) {
      const leaveDates = normalizeStringList(updates.leave_dates, "leave_dates");
      if (leaveDates.some((date) => !isValidIsoDate(date))) {
        return res.status(400).json({ message: "leave_dates must contain valid YYYY-MM-DD dates" });
      }
      updatedFullLeaveDates = [...new Set(leaveDates)];
    }

    let updatedLeaveSlots: { date: string; time: string }[] | undefined;
    if ("leave_slots" in updates) {
      if (!Array.isArray(updates.leave_slots)) {
        return res.status(400).json({ message: "leave_slots must be an array of { date, time } objects" });
      }
      for (const entry of updates.leave_slots) {
        if (
          !entry
          || typeof entry !== "object"
          || Array.isArray(entry)
          || typeof (entry as { date?: unknown }).date !== "string"
          || !isValidIsoDate((entry as { date: string }).date.trim())
          || typeof (entry as { time?: unknown }).time !== "string"
          || !parseTimePeriod((entry as { time: string }).time)
        ) {
          return res.status(400).json({ message: "leave_slots entries must contain valid date (YYYY-MM-DD) and time period" });
        }
      }
      updatedLeaveSlots = updates.leave_slots;
    }

    if ("available_days" in updates) {
      const availableDays = normalizeStringList(updates.available_days, "available_days");
      if (availableDays.some((day) => !WEEKDAYS.has(day))) {
        return res.status(400).json({ message: "available_days contains an invalid weekday" });
      }
      addValue("available_days", [...new Set(availableDays)], true);
    }

    const currentResult = await pool.query<Pick<DoctorProfileRow, "email" | "leave_dates" | "available_days" | "consultation_time">>(
      'SELECT "email", "leave_dates", "available_days", "consultation_time" FROM "Doctor" WHERE "id" = $1',
      [doctorId],
    );
    if (!currentResult.rows[0]) return res.status(404).json({ message: "Doctor not found" });

    const current = currentResult.rows[0];
    if (legacyUpdate && isDayMap(current.consultation_time)) {
      throw new BookingValidationError("Update weekday sessions using schedule");
    }
    if (updatedLeaveSlots) {
      const effective = schedule ?? readSchedule({ ...current, ...updates });
      updatedLeaveSlots = updatedLeaveSlots.map(({ date, time }) => ({
        date: date.trim(), time: scheduledTime(effective, date.trim(), time),
      }));
    }

    if (updatedFullLeaveDates !== undefined || updatedLeaveSlots !== undefined) {
      const currentLeaves = parseDoctorLeaves(currentResult.rows[0].leave_dates);
      const nextLeaves = parseDoctorLeaves([
        ...(updatedFullLeaveDates ?? listDoctorLeaveDates(currentLeaves)),
        ...(updatedLeaveSlots ?? listDoctorTimeLeaves(currentLeaves)),
      ]);
      addValue("leave_dates", serializeDoctorLeaves(nextLeaves), true);
    }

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
    if (error instanceof BookingValidationError) {
      return res.status(400).json({ message: error.message });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      return res.status(409).json({ message: "Email or phone number is already in use" });
    }
    console.error("Doctor profile update failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;