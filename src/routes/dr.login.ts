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
    const requestStartedAt = performance.now();
    const timings: string[] = [];
    let currentStep = "request validation";
    let stepStartedAt = requestStartedAt;

    const recordStep = (step: string) => {
        const duration = Math.round(performance.now() - stepStartedAt);
        timings.push(`${step.replaceAll(" ", "-")};dur=${duration}`);
        console.info(`[doctor-login] ${step}: ${duration}ms`);
    };

    const setTimingHeader = () => {
        timings.push(`total;dur=${Math.round(performance.now() - requestStartedAt)}`);
        res.setHeader("Server-Timing", timings.join(", "));
    };

    try {
        const { email, password, phone_number }: LoginRequestBody = req.body;
        if (!email || !password) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const whereClause: { email: string; phone_number?: string } = { email };
        if (phone_number) {
            whereClause.phone_number = phone_number;
        }

        currentStep = "doctor lookup";
        stepStartedAt = performance.now();
        const doctor = await prisma.doctor.findFirst({
            where: whereClause,
            select: {
                id: true,
                name: true,
                email: true,
                phone_number: true,
                password: true,
                verified: true,
                status: true,
            },
        });
        recordStep(currentStep);

        if (!doctor) {
            setTimingHeader();
            return res.status(404).json({ message: "Doctor not found" });
        }

        currentStep = "password verification";
        stepStartedAt = performance.now();
        const isPasswordValid = await verifyPassword(password, doctor.password);
        recordStep(currentStep);
        if (!isPasswordValid) {
            setTimingHeader();
            return res.status(401).json({ message: "Invalid password" });
        }

        setTimingHeader();
        if (!doctor.status) {
            return res.status(403).json({ message: "Awaiting administrator approval" });
        }
        return res.status(200).json({
            message: "Login successful",
            accessToken: createAccessToken(doctor.id, "doctor"),
            tokenType: "Bearer",
            expiresIn: process.env.JWT_EXPIRES_IN || "1h",
            doctor: {
                id: doctor.id,
                name: doctor.name,
                email: doctor.email,
                phone_number: doctor.phone_number,
                verified: doctor.verified
            }
        });
    } catch (error) {
        recordStep(`${currentStep} failed`);
        setTimingHeader();
        console.error(`[doctor-login] failed during ${currentStep} after ${Math.round(performance.now() - requestStartedAt)}ms`, error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
