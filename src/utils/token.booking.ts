import { pool } from "../config/prisma.js";

export async function GenerateBookingToken(doctorPhone: string, bookingDate?: string, bookingTime?: string): Promise<number> {
    const doctor = await pool.query<{ id: number }>(
        'SELECT "id" FROM "Doctor" WHERE "phone_number" = $1',
        [doctorPhone],
    );
    if (!doctor.rows[0]) throw new Error("Doctor not found");

    const result = await pool.query<{ next_token: number }>(
        `SELECT COALESCE(MAX("token_number"), 0)::integer + 1 AS "next_token"
         FROM "bookings"
         WHERE "doctor_id" = $1
         ${bookingDate && bookingTime ? 'AND "booking_date" = $2 AND "booking_time" = $3' : ""}`,
        bookingDate && bookingTime
            ? [String(doctor.rows[0].id), bookingDate, bookingTime]
            : [String(doctor.rows[0].id)],
    );
    return result.rows[0].next_token;
}
