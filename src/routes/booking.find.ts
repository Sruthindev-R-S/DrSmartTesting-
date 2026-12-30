import { Request, Response, Router } from "express";
import prisma, { pool } from "../config/prisma.js";
import { authenticateToken, type AuthenticatedRequest } from "../middleware/auth.js";
const router = Router();

router.get("/booking", authenticateToken, async (req: Request, res: Response) => {
    try {
        const auth = (req as AuthenticatedRequest).auth;
        if (!auth || auth.role === "admin") {
            return res.status(401).json({ message: "Authentication required" });
        }

        let where: { patient_phone?: string; doctor_id?: string };
        if (auth.role === "doctor") {
            where = { doctor_id: String(auth.id) };
        } else {
            const user = await pool.query<{ phone_number: string }>(
                'SELECT "phone_number" FROM "user" WHERE "id" = $1',
                [auth.id],
            );
            if (!user.rows[0]) {
                return res.status(401).json({ message: "Account not found" });
            }
            where = { patient_phone: user.rows[0].phone_number };
        }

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
