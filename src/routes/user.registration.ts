import { Router, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { hashPassword } from "../utils/argon2.js";

const router = Router();

interface RegistrationRequestBody {
    name: string;
    email: string;
    password: string;
    phone_number: string;
    age: number;
}

router.post("/register", async (req: Request, res: Response) => {
    try {
        const { name, email, password, phone_number, age }: RegistrationRequestBody = req.body;

        if (!name || !email || !password || !phone_number || age === undefined || age === null || isNaN(Number(age))) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const existingUser = await prisma.user.findFirst({
            where: {
                OR: [
                    { email },
                    { phone_number }
                ]
            },
        });

        if (existingUser) {
            return res.status(400).json({ message: "User already exists" });
        }

        const hashedPassword: string = await hashPassword(password);

        const newUser = await prisma.user.create({
            data: {
                name,
                email,
                password: hashedPassword,
                phone_number,
                age: Number(age)
            },
        });

        return res.status(201).json({
            message: "User registered successfully",
            user: {
                id: newUser.id,
                name: newUser.name,
                email: newUser.email,
                phone_number: newUser.phone_number,
                age: newUser.age
            }
        });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
