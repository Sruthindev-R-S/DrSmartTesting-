import { randomInt, createHmac } from "node:crypto";

export const generateOTP = (): string => {
  return randomInt(0, 10000)
    .toString()
    .padStart(4, "0");
};

export const hashOTP = (otp: string): string => {
  const secret = process.env.OTP_SECRET;
  if (!secret) {
    throw new Error("OTP_SECRET is not configured in environment variables");
  }
  return createHmac("sha256", secret)
    .update(otp)
    .digest("hex");
};
