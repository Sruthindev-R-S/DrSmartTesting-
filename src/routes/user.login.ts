import { Router, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { verifyPassword } from "../utils/argon2.js";
import { createAccessToken } from "../middleware/auth.js";

const router = Router();

interface LoginRequestBody {
    email: string;
    password: string;
    phone_number?: string;
}

router.post("/login", async (req: Request, res: Response) => {
    try {
        const { email, password, phone_number }: LoginRequestBody = req.body;

        if (!email || !password) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const whereClause: { email: string; phone_number?: string } = { email };
        if (phone_number) {
            whereClause.phone_number = phone_number;
        }

        const user = await prisma.user.findFirst({
            where: whereClause,
        });

        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }

        const isPasswordValid = await verifyPassword(password, user.password);

        if (!isPasswordValid) {
            return res.status(401).json({ message: "Invalid password" });
        }

        return res.status(200).json({
            message: "Login successful",
            accessToken: createAccessToken(user.id, "user"),
            tokenType: "Bearer",
            expiresIn: process.env.JWT_EXPIRES_IN || "1h",
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone_number: user.phone_number,
                age: user.age
            }
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
