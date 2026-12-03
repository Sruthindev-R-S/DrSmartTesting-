import { Router, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { hashOTP } from "../utils/email.otp.js";

const router = Router();

const verifyEmailHandler = async (req: Request, res: Response) => {
  const { email, otp } = req.body as { email?: string; otp?: string };

  if (!email || !otp) {
    return res.status(400).json({ message: "invalid otp" });
  }

  try {
    const otpRecord = await prisma.otp.findFirst({
      where: { email },
      orderBy: { id: "desc" },
    });

    if (!otpRecord) {
      return res.status(400).json({ message: "invalid otp" });
    }

    const hashedInputOtp = hashOTP(String(otp));
    const isValid = otpRecord.otp === hashedInputOtp || otpRecord.otp === String(otp);

    if (!isValid) {
      return res.status(400).json({ message: "invalid otp" });
    }

    const doctor = await prisma.doctor.findUnique({
      where: { email },
    });

    if (!doctor) {
      return res.status(404).json({ message: "Doctor not found" });
    }

    await prisma.doctor.update({
      where: { email },
      data: { verified: true },
    });

    await prisma.otp.delete({
      where: { id: otpRecord.id },
    }).catch(() => {});

    return res.status(200).json({ message: "Doctor verified successfully", verified: true });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

router.post("/verify-email", verifyEmailHandler);
export default router;
