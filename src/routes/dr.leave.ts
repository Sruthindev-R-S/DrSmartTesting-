import { Request, Response, Router } from "express";
import { authenticateToken, requireDoctorId } from "../middleware/auth.js";
import {
  cancelDoctorLeave,
  getDoctorLeaveSummary,
  setDoctorLeave,
} from "../services/doctor.leave.js";
import { BookingValidationError } from "../utils/time.period.js";

const router = Router();
const MAX_LEAVE_TIMES_PER_REQUEST = 24;

interface ParsedLeaveRequest {
  date: string;
  times?: string[];
  cancelBookings: boolean;
}

function parseLeavePayload(
  source: unknown,
  allowCancelBookings: boolean,
): { value?: ParsedLeaveRequest; error?: string } {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return { error: "Request body must be a JSON object" };
  }

  const record = source as Record<string, unknown>;
  const rawDate = record.date ?? record.leave_date ?? record.booking_date;
  if (typeof rawDate !== "string" || !rawDate.trim()) {
    return { error: "date is required in YYYY-MM-DD format" };
  }

  const rawTime = record.time ?? record.time_slot ?? record.booking_time;
  const rawTimes = record.times ?? record.time_slots;

  if (rawTime !== undefined && rawTimes !== undefined) {
    return { error: "Provide either time or times, not both" };
  }

  let times: string[] | undefined;
  if (rawTime !== undefined) {
    if (typeof rawTime !== "string" || !rawTime.trim()) {
      return { error: "time must be a non-empty time period string" };
    }
    times = [rawTime.trim()];
  } else if (rawTimes !== undefined) {
    if (
      !Array.isArray(rawTimes)
      || !rawTimes.length
      || rawTimes.length > MAX_LEAVE_TIMES_PER_REQUEST
      || !rawTimes.every((item) => typeof item === "string" && item.trim())
    ) {
      return { error: "times must be a non-empty array of time period strings" };
    }
    times = rawTimes.map((item) => (item as string).trim());
  }

  let cancelBookings = true;
  if (allowCancelBookings && record.cancel_bookings !== undefined) {
    if (typeof record.cancel_bookings !== "boolean") {
      return { error: "cancel_bookings must be a boolean" };
    }
    cancelBookings = record.cancel_bookings;
  }

  return {
    value: {
      date: rawDate.trim(),
      times,
      cancelBookings,
    },
  };
}

router.get("/leave", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  try {
    const summary = await getDoctorLeaveSummary(doctorId);
    if (!summary) return res.status(404).json({ message: "Doctor not found" });
    return res.status(200).json(summary);
  } catch (error) {
    console.error("Doctor leave lookup failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

router.post("/leave", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  const parsed = parseLeavePayload(req.body, true);
  if (!parsed.value) {
    return res.status(400).json({ message: parsed.error });
  }

  try {
    const result = await setDoctorLeave(
      doctorId,
      parsed.value.date,
      parsed.value.times,
      parsed.value.cancelBookings,
    );
    if (!result) return res.status(404).json({ message: "Doctor not found" });

    const targetLabel = result.scope === "date"
      ? result.date
      : `${result.date} (${result.cancelled_times.join(", ")})`;

    return res.status(200).json({
      message: `Leave set for ${targetLabel}`,
      ...result,
    });
  } catch (error) {
    if (error instanceof BookingValidationError) {
      return res.status(400).json({ message: error.message });
    }
    console.error("Set doctor leave failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

router.delete("/leave", authenticateToken, async (req: Request, res: Response) => {
  const doctorId = requireDoctorId(req, res);
  if (doctorId === null) return;

  const source = req.body && typeof req.body === "object" && !Array.isArray(req.body) && Object.keys(req.body).length
    ? req.body
    : req.query;
  const parsed = parseLeavePayload(source, false);
  if (!parsed.value) {
    return res.status(400).json({ message: parsed.error });
  }

  try {
    const result = await cancelDoctorLeave(doctorId, parsed.value.date, parsed.value.times);
    if ("notFoundDoctor" in result) {
      return res.status(404).json({ message: "Doctor not found" });
    }
    if ("notFoundLeave" in result) {
      return res.status(404).json({ message: "Leave not found for the specified date or time slot" });
    }

    const targetLabel = result.scope === "date"
      ? result.date
      : `${result.date} (${result.restored_times.join(", ")})`;

    return res.status(200).json({
      message: `Leave cancelled for ${targetLabel}`,
      ...result,
    });
  } catch (error) {
    if (error instanceof BookingValidationError) {
      return res.status(400).json({ message: error.message });
    }
    console.error("Cancel doctor leave failed:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;
