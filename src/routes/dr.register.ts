import { Request, Response, Router } from 'express';
import prisma from '../config/prisma.js';
import { hashPassword } from '../utils/argon2.js';
import { generateOTP, hashOTP } from '../utils/email.otp.js';
import { sendEmail } from '../services/email.send.js';
import { validateSchedule } from "../utils/doctor.schedule.js";
import { BookingValidationError, parseConsultationTimes, parseTimePeriod } from '../utils/time.period.js';

const router = Router();

router.post("/register", async (req: Request, res: Response) => {
  const requestStartedAt = performance.now();
  const stepTimings: string[] = [];
  let currentStep = "request validation";
  let stepStartedAt = requestStartedAt;

  const recordStep = (step: string) => {
    const duration = Math.round(performance.now() - stepStartedAt);
    stepTimings.push(`${step.replaceAll(" ", "-")};dur=${duration}`);
    console.info(`[doctor-register] ${step}: ${duration}ms`);
  };

  const setTimingHeader = () => {
    const total = Math.round(performance.now() - requestStartedAt);
    stepTimings.push(`total;dur=${total}`);
    res.setHeader("Server-Timing", stepTimings.join(", "));
  };

  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ message: "Request body must be a JSON object" });
    }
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
      consultation_time?: string | string[];
      conslutation_time?: string | string[];
      count: number;
    } = req.body;

    const schedule = "schedule" in req.body ? validateSchedule(req.body.schedule) : undefined;
    if (schedule && (available_days !== undefined || consultation_time !== undefined)) {
      return res.status(400).json({ message: "Send schedule alone without available_days or consultation_time" });
    }
    if (!name || !email || !password || !phone_number || (!schedule && !available_days) || !Number.isInteger(count) || count <= 0) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    let normalizedConsultationTime: string | string[] = "";
    if (consultation_time !== undefined && consultation_time !== null) {
      const isString = typeof consultation_time === "string";
      const isStringArray = Array.isArray(consultation_time) && consultation_time.every((item) => typeof item === "string");
      if (!isString && !isStringArray) {
        return res.status(400).json({ message: "consultation_time must be a string or an array of time periods" });
      }

      if (isString && !consultation_time.trim()) {
        normalizedConsultationTime = "";
      } else if (isStringArray && consultation_time.length === 0) {
        normalizedConsultationTime = [];
      } else {
        const sessions = parseConsultationTimes(consultation_time);
        if (!sessions.length || sessions.length > 24 || sessions.some((session) => !parseTimePeriod(session))) {
          return res.status(400).json({ message: "consultation_time must contain valid time periods such as 12 - 2 or 10:00 AM - 02:00 PM" });
        }
        normalizedConsultationTime = isString && sessions.length === 1 ? sessions[0] : sessions;
      }
    }

    currentStep = "duplicate doctor lookup";
    stepStartedAt = performance.now();
    const existingDoctor = await prisma.doctor.findFirst({
      where: {
        OR: [
          { email },
          { phone_number }
        ]
      },
      select: { id: true },
    });
    recordStep(currentStep);

    if (existingDoctor) {
      return res.status(400).json({ message: "Doctor already exists" });
    }
    currentStep = "password hashing";
    stepStartedAt = performance.now();
    const hashedPassword: string = await hashPassword(password);
    recordStep(currentStep);

    currentStep = "doctor insert";
    stepStartedAt = performance.now();
    const newDoctor = await prisma.doctor.create({
      data: {
        name,
        email,
        password: hashedPassword,
        status: false,
        phone_number,
        medical_qualifications: medical_qualifications ?? [],
        available_days: schedule ? Object.keys(schedule) : available_days,
        consultation_time: schedule ?? normalizedConsultationTime,
        count,
      },
    });
    recordStep(currentStep);

    currentStep = "OTP generation and hashing";
    stepStartedAt = performance.now();
    const otp = generateOTP();
    const hashedOtp = hashOTP(otp);
    recordStep(currentStep);

    currentStep = "OTP insert";
    stepStartedAt = performance.now();
    await prisma.otp.create({
      data: {
        otp: hashedOtp,
        name: newDoctor.name,
        email: newDoctor.email,
        doctor_id: String(newDoctor.id),
      },
    });
    recordStep(currentStep);

    currentStep = "verification email send";
    stepStartedAt = performance.now();
    await sendEmail({ to: newDoctor.email, otp });
    recordStep(currentStep);
    setTimingHeader();
    return res.status(201).json({ message: "verification email sent successfully"});
  } catch (error) {
    if (error instanceof BookingValidationError) return res.status(400).json({ message: error.message });
    recordStep(`${currentStep} failed`);
    setTimingHeader();
    console.error(`[doctor-register] failed during ${currentStep} after ${Math.round(performance.now() - requestStartedAt)}ms`, error);
    return res.status(500).json({ message: "Internal server error" });
  }
});

export default router;
