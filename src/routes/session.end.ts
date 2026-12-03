import { Request,Response,Router } from "express";
import { prisma } from "../config/prisma.js";

const router = Router();

router.post("/session-end", async (req: Request, res: Response) => {
    try{
        const { doctor_id,date, time } = req.body;
        if(!doctor_id || !date || !time){
            return res.status(400).json({ message: "Missing required fields" });
        }

        const booking = await prisma.bookings.findFirst({
            where: {
                doctor_id: String(doctor_id),
                booking_date: String(date),
                booking_time: String(time)
            }
        });

        if (!booking) {
            return res.status(404).json({ message: "Booking not found" });
        }

        await prisma.bookings.delete({
            where: {
                id: booking.id
            }
        });

        return res.status(200).json({ message: "Session ended successfully" });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;