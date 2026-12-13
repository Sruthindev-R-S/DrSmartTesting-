import { pool } from "../config/prisma.js";

export async function GenerateBookingToken(doctorPhone: string, bookingDate?: string, bookingTime?: string): Promise<number> {
    const doctor = await pool.query<{ id: number }>(
        'SELECT "id" FROM "Doctor" WHERE "phone_number" = $1',
        [doctorPhone],
    );
    if (!doctor.rows[0]) throw new Error("Doctor not found");

    const result = await pool.query<{ token_number: number }>(
        `SELECT "token_number"
         FROM "bookings"
         WHERE "doctor_id" = $1
         ${bookingDate && bookingTime ? 'AND "booking_date" = $2 AND "booking_time" = $3' : ""}`,
        bookingDate && bookingTime
            ? [String(doctor.rows[0].id), bookingDate, bookingTime]
            : [String(doctor.rows[0].id)],
    );
    const usedTokens = new Set(result.rows.map((booking) => booking.token_number));
    let tokenNumber = 1;
    while (usedTokens.has(tokenNumber)) tokenNumber += 1;
    return tokenNumber;
}
