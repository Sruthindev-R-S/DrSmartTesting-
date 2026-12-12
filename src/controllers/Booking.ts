import { pool } from "../config/prisma.js";

export async function Book(
  doctorPhone: string,
  patientName: string,
  bookingDate: string,
  bookingTime: string,
  patientPhone: string,
  patientAge = 0,
  bookingType = "user",
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const doctorResult = await client.query<{ id: number; name: string; count: number }>(
      'SELECT "id", "name", "count" FROM "Doctor" WHERE "phone_number" = $1',
      [doctorPhone],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) throw new Error("Doctor not found");

    const slotKey = `${doctor.id}:${bookingDate}:${bookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);

    const usageResult = await client.query<{ used: number; latest_token: number }>(
      `SELECT COUNT(*)::integer AS "used", COALESCE(MAX("token_number"), 0)::integer AS "latest_token"
       FROM "bookings"
       WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
      [String(doctor.id), bookingDate, bookingTime],
    );
    const used = usageResult.rows[0]?.used ?? 0;
    if (used >= doctor.count) throw new Error("No booking slots available");

    const bookingResult = await client.query(
      `INSERT INTO "bookings" (
        "patient_name", "booking_type", "doctor_name", "booking_date", "patient_age",
        "booking_time", "patient_phone", "doctor_id", "token_number", "status"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
      RETURNING *`,
      [patientName, bookingType, doctor.name, bookingDate, patientAge, bookingTime,
        patientPhone, String(doctor.id), (usageResult.rows[0]?.latest_token ?? 0) + 1],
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