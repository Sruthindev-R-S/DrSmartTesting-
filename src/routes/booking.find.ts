import { Request, Response, Router } from "express";
import { prisma } from "../config/prisma.js";
const router = Router();

router.get("/booking", async (req: Request, res: Response) => {
    const patient_phone = req.query.patient_phone as string;
    const doctor_phone = req.query.doctor_phone as string;
    
    if (!patient_phone && !doctor_phone) {
        return res.status(400).json({ message: "Missing required query parameter: patient_phone or doctor_phone" });
    }
    try {
        const doctor = doctor_phone
            ? await prisma.doctor.findUnique({
                where: { phone_number: doctor_phone },
                select: { id: true },
            })
            : null;
        const bookings = await prisma.bookings.findMany({
            where: {
                ...(patient_phone ? { patient_phone } : {}),
                ...(doctor_phone ? { doctor_id: doctor ? String(doctor.id) : "__no_matching_doctor__" } : {}),
            },
            orderBy: { id: "asc" },
        });
        return res.status(200).json(bookings);
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });      
    }
});

export default router;
