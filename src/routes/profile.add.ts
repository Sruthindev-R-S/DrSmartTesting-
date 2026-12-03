import { Request, Response, Router } from "express";
import { prisma } from "../config/prisma.js";

const router = Router();

interface ProfileRequestBody {
    owner_email?: string;
    email?: string;
    profile_name?: string;
    name?: string;
    profile_age?: number;
    age?: number;
    profile_phone?: string;
    phone_number?: string;
}

router.post("/profile", async (req: Request, res: Response) => {
    try {
        const {
            owner_email,
            email,
            profile_name,
            name,
            profile_age,
            age,
            profile_phone,
            phone_number
        }: ProfileRequestBody = req.body;

        const resolvedOwnerEmail = owner_email || email;
        const resolvedProfileName = profile_name || name;
        const resolvedProfileAge = profile_age !== undefined && profile_age !== null ? profile_age : age;
        const resolvedProfilePhone = profile_phone || phone_number;

        if (
            !resolvedOwnerEmail ||
            !resolvedProfileName ||
            resolvedProfileAge === undefined ||
            resolvedProfileAge === null ||
            isNaN(Number(resolvedProfileAge)) ||
            !resolvedProfilePhone
        ) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const newProfile = await prisma.profile.create({
            data: {
                owner_email: resolvedOwnerEmail,
                profile_name: resolvedProfileName,
                profile_age: Number(resolvedProfileAge),
                profile_phone: String(resolvedProfilePhone)
            }
        });

        return res.status(201).json({ message: "Profile created successfully", profile: newProfile });
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });
    }
});

export default router;
