import type { Response } from "express";
import { pool } from "../config/prisma.js";
import { isBookingSlotOver } from "../services/booking.cleanup.js";
import { isSlotOnLeave, parseDoctorLeaves } from "../utils/doctor.leave.js";
import { BookingValidationError, requireTimePeriod } from "../utils/time.period.js";

const BOOKING_CONFLICT_MESSAGES = new Set([
  "No booking slots available",
  "Booking slot has already ended",
  "Doctor is on leave for this date",
  "Doctor is on leave for this time slot",
]);

export function handleBookingRouteError(res: Response, error: unknown): Response {
  if (error instanceof BookingValidationError) {
    return res.status(400).json({ message: error.message });
  }
  if (error instanceof Error && error.message === "Doctor not found") {
    return res.status(404).json({ message: error.message });
  }
  if (error instanceof Error && BOOKING_CONFLICT_MESSAGES.has(error.message)) {
    return res.status(409).json({ message: error.message });
  }
  console.error(error);
  return res.status(500).json({ message: "Internal server error" });
}

export async function Book(
  doctorPhone: string,
  patientName: string,
  bookingDate: string,
  bookingTime: string,
  patientPhone: string,
  patientAge = 0,
  bookingType = "user",
) {
  if (!Number.isInteger(patientAge) || patientAge < 0 || patientAge > 120) {
    throw new BookingValidationError("patient_age must be an integer between 0 and 120");
  }
  const { period: normalizedBookingTime } = requireTimePeriod(bookingTime);
  if (isBookingSlotOver(bookingDate, normalizedBookingTime)) {
    throw new Error("Booking slot has already ended");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const doctorResult = await client.query<{ id: number; name: string; count: number; leave_dates: unknown }>(
      'SELECT "id", "name", "count", "leave_dates" FROM "Doctor" WHERE "phone_number" = $1 FOR SHARE',
      [doctorPhone],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) throw new Error("Doctor not found");

    const leaves = parseDoctorLeaves(doctor.leave_dates);
    if (isSlotOnLeave(leaves, bookingDate, normalizedBookingTime)) {
      throw new Error(
        leaves.fullDates.has(bookingDate)
          ? "Doctor is on leave for this date"
          : "Doctor is on leave for this time slot",
      );
    }

    const slotKey = `${doctor.id}:${bookingDate}:${normalizedBookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);

    const usageResult = await client.query<{ used: number }>(
      `SELECT COUNT(*)::integer AS "used"
       FROM "bookings"
       WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
      [String(doctor.id), bookingDate, normalizedBookingTime],
    );
    const used = usageResult.rows[0]?.used ?? 0;
    if (used >= doctor.count) throw new Error("No booking slots available");

    const tokenResult = await client.query<{ token_number: number }>(
      `SELECT slot.token_number::integer AS "token_number"
       FROM generate_series(1, $4::integer) AS slot(token_number)
       WHERE NOT EXISTS (
         SELECT 1 FROM "bookings" AS existing
         WHERE existing."doctor_id" = $1
           AND existing."booking_date" = $2
           AND existing."booking_time" = $3
           AND existing."token_number" = slot.token_number
       )
       ORDER BY slot.token_number
       LIMIT 1`,
      [String(doctor.id), bookingDate, normalizedBookingTime, used + 1],
    );
    const tokenNumber = tokenResult.rows[0]?.token_number;
    if (!tokenNumber) throw new Error("No booking slots available");

    const bookingResult = await client.query(
      `INSERT INTO "bookings" (
        "patient_name", "booking_type", "doctor_name", "booking_date", "patient_age",
        "booking_time", "patient_phone", "doctor_id", "token_number", "status"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
      RETURNING *`,
      [patientName, bookingType, doctor.name, bookingDate, patientAge, normalizedBookingTime,
        patientPhone, String(doctor.id), tokenNumber],
    );

    await client.query("COMMIT");
    return bookingResult.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}