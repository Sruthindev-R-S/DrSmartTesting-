import { Router, Request, Response } from "express";
import { Book } from "../controllers/Booking.js";

const router = Router();

interface GuestBookingRequestBody {
    name?: string;
    patient_name?: string;
    booking_date: string;
    booking_time: string;
    patient_phone: string;
    doctor_phone: string;
    patient_age?: number;
}

router.post("/guest-booking", async (req: Request, res: Response) => {
    try {
        const {
            name,
            patient_name,
            booking_date,
            booking_time,
            patient_phone,
            doctor_phone,
            patient_age,
        }: GuestBookingRequestBody = req.body;

        const resolvedPatientName = patient_name || name;

        if (
            !resolvedPatientName ||
            !booking_date ||
            !booking_time ||
            !patient_phone ||
            !doctor_phone
        ) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const newBooking = await Book(doctor_phone, resolvedPatientName, booking_date, booking_time, patient_phone, patient_age, "guest");

        return res.status(201).json({ message: "Booking created successfully", booking: newBooking });
    } catch (error) {
        if (error instanceof Error && error.message === "Doctor not found") {
            return res.status(404).json({ message: error.message });
        }
        if (error instanceof Error && error.message === "No booking slots available") {
            return res.status(409).json({ message: error.message });
        }
        if (error instanceof Error && error.message === "Booking slot has already ended") {
            return res.status(409).json({ message: error.message });
        }
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
