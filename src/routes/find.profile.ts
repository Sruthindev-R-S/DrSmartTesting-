import { Request, Response, Router } from "express";
import { prisma } from "../config/prisma.js";

const router = Router();

router.get("/profile", async (req: Request, res: Response) => {
    const owner_email = (req.query.owner_email || req.query.email) as string;
    
    if (!owner_email) {
        return res.status(400).json({ message: "Missing required field: owner_email" });
    }
    try {
        const profiles = await prisma.profile.findMany({
            where: { owner_email },
        });
        return res.status(200).json(profiles);
    } catch (error) {
        console.error(error);
        return res.status(500).json({ message: "Internal server error" });      
    }
});

export default router;
