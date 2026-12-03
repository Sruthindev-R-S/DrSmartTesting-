import { Request, Response, Router } from "express";
import { prisma } from "../config/prisma.js";
const router = Router();

router.get("/booking", async (req: Request, res: Response) => {
    const patient_phone = req.query.patient_phone as string;
    const doctor_id = req.query.doctor_id as string;
    
    if (!patient_phone && !doctor_id) {
        return res.status(400).json({ message: "Missing required query parameter: patient_phone or doctor_id" });
    }
    try {
        const where: any = {};
        if (patient_phone) where.patient_phone = patient_phone;
        if (doctor_id) where.doctor_id = String(doctor_id);

        const bookings = await prisma.bookings.findMany({
            where,
            orderBy: { id: "asc" },
        });
        return res.status(200).json(bookings);
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });      
    }
});

export default router;
