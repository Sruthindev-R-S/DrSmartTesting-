import prisma from "../config/prisma.js";
import type { NextFunction, Request, Response } from "express";
import jwt, { type SignOptions } from "jsonwebtoken";

export type AuthRole = "doctor" | "user" | "admin";

export interface AuthenticatedRequest extends Request {
  auth?: {
    id: number;
    role: AuthRole;
  };
}

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 characters");
  }
  return secret;
}

export function createAccessToken(id: number, role: AuthRole): string {
  const expiresIn = (process.env.JWT_EXPIRES_IN || "1h") as SignOptions["expiresIn"];
  return jwt.sign({ role }, getJwtSecret(), {
    subject: String(id),
    expiresIn,
    issuer: "drsmart-api",
    audience: "drsmart-client",
    algorithm: "HS256",
  });
}

export async function authenticateToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authorization = req.header("authorization");
  const token = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1];
  if (!token) {
    res.status(401).json({ message: "Bearer token required" });
    return;
  }

  try {
    const payload = jwt.verify(token, getJwtSecret(), {
      issuer: "drsmart-api",
      audience: "drsmart-client",
      algorithms: ["HS256"],
    });
    if (typeof payload === "string" || !["doctor", "user", "admin"].includes(payload.role)) {
      res.status(401).json({ message: "Invalid access token" });
      return;
    }

    const id = Number(payload.sub);
    if (!Number.isSafeInteger(id) || id < 1) {
      res.status(401).json({ message: "Invalid access token" });
      return;
    }

    (req as AuthenticatedRequest).auth = { id, role: payload.role as AuthRole };
  } catch {
    res.status(401).json({ message: "Invalid or expired access token" });
    return;
  }

  const auth = (req as AuthenticatedRequest).auth!;
  if (auth.role === "doctor") {
    const approved = await prisma.doctor.findUnique({
      where: { id: auth.id, status: true },
      select: { id: true },
    });
    if (!approved) {
      res.status(403).json({ message: "Doctor approval required" });
      return;
    }
  }
  next();
}

export function requireDoctorId(req: Request, res: Response): number | null {
  const auth = (req as AuthenticatedRequest).auth;
  if (!auth || auth.role !== "doctor") {
    res.status(403).json({ message: "Doctor account required" });
    return null;
  }
  return auth.id;
}