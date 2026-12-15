import { pool } from "../config/prisma.js";
import { isBookingSlotOver } from "../services/booking.cleanup.js";
import { BookingValidationError, requireTimePeriod } from "../utils/time.period.js";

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
    const doctorResult = await client.query<{ id: number; name: string; count: number }>(
      'SELECT "id", "name", "count" FROM "Doctor" WHERE "phone_number" = $1',
      [doctorPhone],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) throw new Error("Doctor not found");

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