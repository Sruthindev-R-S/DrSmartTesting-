import { Request,Response,Router } from "express";
import { pool } from "../config/prisma.js";

const router = Router();

router.post("/session-end", async (req: Request, res: Response) => {
    try{
        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
            return res.status(400).json({ message: "Request body must be a JSON object" });
        }
        const { doctor_phone, booking_date, booking_time } = req.body;
        if (
            typeof doctor_phone !== "string" || !doctor_phone.trim() ||
            typeof booking_date !== "string" || !booking_date.trim() ||
            typeof booking_time !== "string" || !booking_time.trim()
        ) {
            return res.status(400).json({ message: "Missing required fields" });
        }
        const normalizedDoctorPhone = doctor_phone.trim();
        const normalizedBookingDate = booking_date.trim();
        const normalizedBookingTime = booking_time.trim();

        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            const doctor = await client.query<{ id: number }>(
                'SELECT "id" FROM "Doctor" WHERE "status" = true AND "phone_number" = $1',
                [normalizedDoctorPhone],
            );
            if (!doctor.rows[0]) {
                await client.query("ROLLBACK");
                return res.status(404).json({ message: "Booking not found" });
            }

            const doctorId = doctor.rows[0].id;
            const slotKey = `${doctorId}:${normalizedBookingDate}:${normalizedBookingTime}`;
            await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);
            const booking = await client.query<{ id: number }>(
                `SELECT "id" FROM "bookings"
                 WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3
                 ORDER BY "id" ASC LIMIT 1 FOR UPDATE`,
                [String(doctorId), normalizedBookingDate, normalizedBookingTime],
            );
            if (!booking.rows[0]) {
                await client.query("COMMIT");
                return res.status(404).json({ message: "Booking not found" });
            }

            await client.query(
                `DELETE FROM "bookings"
                 WHERE "id" = $1`,
                [booking.rows[0].id],
            );
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }

        return res.status(200).json({ message: "Session ended successfully" });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;