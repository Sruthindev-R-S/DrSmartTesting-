import {Router,Request,Response} from "express";
import { prisma } from "../config/prisma.js";
const router = Router();

router.get("/find-doctor", async (req: Request, res: Response) => {
    try{
        const { doctor_phone } = req.query as { doctor_phone?: string };

        if (!doctor_phone) {
            return res.status(400).json({ message: "Missing doctor_phone query parameter" });
        }

        const doctor = await prisma.doctor.findUnique({
            where: { phone_number: doctor_phone },
            select: {
                id: true,
                name: true,
                email: true,
                phone_number: true,
                medical_qualifications: true,
                available_days: true,
                consultation_time: true,
                verified: true
            }
        });

        if (!doctor) {
            return res.status(404).json({ message: "Doctor not found" });
        }

        return res.status(200).json({ message: "Doctor found successfully", doctor });
    }
    catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;