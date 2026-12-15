import { Router, Request, Response } from "express";
import { Book } from "../controllers/Booking.js";
import { BookingValidationError } from "../utils/time.period.js";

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
        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
            return res.status(400).json({ message: "Request body must be a JSON object" });
        }

        const {
            name,
            patient_name,
            booking_date,
            booking_time,
            patient_phone,
            doctor_phone,
            patient_age,
        }: GuestBookingRequestBody = req.body;

        const resolvedPatientName = typeof patient_name === "string" && patient_name.trim()
            ? patient_name.trim()
            : typeof name === "string" && name.trim()
                ? name.trim()
                : "";

        if (
            !resolvedPatientName ||
            typeof booking_date !== "string" || !booking_date.trim() ||
            typeof booking_time !== "string" || !booking_time.trim() ||
            typeof patient_phone !== "string" || !patient_phone.trim() ||
            typeof doctor_phone !== "string" || !doctor_phone.trim()
        ) {
            return res.status(400).json({ message: "Missing required fields" });
        }
        if (patient_age !== undefined && (typeof patient_age !== "number" || !Number.isInteger(patient_age) || patient_age < 0 || patient_age > 120)) {
            return res.status(400).json({ message: "patient_age must be an integer between 0 and 120" });
        }

        const newBooking = await Book(doctor_phone.trim(), resolvedPatientName, booking_date.trim(), booking_time, patient_phone.trim(), patient_age, "guest");

        return res.status(201).json({ message: "Booking created successfully", booking: newBooking });
    } catch (error) {
        if (error instanceof BookingValidationError) {
            return res.status(400).json({ message: error.message });
        }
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
