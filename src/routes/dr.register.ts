import { Request, Response, Router } from 'express';
import prisma from '../config/prisma.js';
import { hashPassword } from '../utils/argon2.js';
import { generateOTP, hashOTP } from '../utils/email.otp.js';
import { sendEmail } from '../services/email.send.js';

const router = Router();

router.post("/register", async (req: Request, res: Response) => {
  try {
    const { name, email, password, phone_number } = req.body;
    const {
      medical_qualifications = req.body.medical_qualification,
      available_days,
      consultation_time = req.body.conslutation_time,
      count,
    }: {
      medical_qualifications?: string[];
      medical_qualification?: string[];
      available_days: string[];
      consultation_time?: string;
      conslutation_time?: string;
      count: number;
    } = req.body;

    if (!name || !email || !password || !phone_number || !available_days || !Number.isInteger(count) || count <= 0) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    const existingDoctor = await prisma.doctor.findFirst({
      where: {
        OR: [
          { email },
          { phone_number }
        ]
      },
      select: { id: true },
    });

    if (existingDoctor) {
      return res.status(400).json({ message: "Doctor already exists" });
    }
    const hashedPassword: string = await hashPassword(password);

    const newDoctor = await prisma.doctor.create({
      data: {
        name,
        email,
        password: hashedPassword,
        phone_number,
        medical_qualifications: medical_qualifications ?? [],
        available_days,
        consultation_time: consultation_time ?? "",
        count,
      },
    });

    const otp = generateOTP();
    const hashedOtp = hashOTP(otp);
    await prisma.otp.create({
      data: {
        otp: hashedOtp,
        name: newDoctor.name,
        email: newDoctor.email,
        doctor_id: String(newDoctor.id),
      },
    });

    await sendEmail({ to: newDoctor.email, otp });
    return res.status(201).json({ message: "verification email sent successfully"});
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;
