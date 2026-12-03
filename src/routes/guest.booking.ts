import { Router, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { GenerateBookingToken } from "../utils/token.booking.js";

const router = Router();

interface GuestBookingRequestBody {
    name?: string;
    patient_name?: string;
    booking_type?: string;
    doctor_name: string;
    booking_date: string;
    patient_age: number;
    booking_time: string;
    patient_phone: string;
    doctor_id: string;
}

router.post("/guest-booking", async (req: Request, res: Response) => {
    try {
        const {
            name,
            patient_name,
            booking_type = "guest",
            doctor_name,
            booking_date,
            patient_age,
            booking_time,
            patient_phone,
            doctor_id
        }: GuestBookingRequestBody = req.body;

        const resolvedPatientName = patient_name || name;

        if (
            !resolvedPatientName ||
            !doctor_name ||
            !booking_date ||
            patient_age === undefined ||
            patient_age === null ||
            isNaN(Number(patient_age)) ||
            !booking_time ||
            !patient_phone ||
            !doctor_id
        ) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const token_number = await GenerateBookingToken(String(doctor_id), String(booking_date), String(booking_time));

        const newBooking = await prisma.bookings.create({
            data: {
                patient_name: resolvedPatientName,
                booking_type,
                doctor_name,
                booking_date,
                patient_age: Number(patient_age),
                booking_time,
                patient_phone,
                doctor_id: String(doctor_id),
                token_number
            }
        });

        return res.status(201).json({ message: "Booking created successfully", booking: newBooking });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
