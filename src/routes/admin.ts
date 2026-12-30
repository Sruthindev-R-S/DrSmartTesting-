import registration from "./admin.registration.js";
import { Router } from "express";
import prisma from "../config/prisma.js";
import { authenticateToken, createAccessToken, type AuthenticatedRequest } from "../middleware/auth.js";
import { verifyPassword } from "../utils/argon2.js";

const router = Router();
router.use("/register", registration);

function credentials(body: unknown) {
  if (!body || typeof body !== "object" || !("email" in body) || !("password" in body)) return;
  if (typeof body.email !== "string" || typeof body.password !== "string") return;
  const email = body.email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !body.password) return;
  return { email, password: body.password };
}


router.post("/login", async (req, res) => {
  const input = credentials(req.body);
  if (!input) return res.status(400).json({ message: "Valid email and password required" });
  const admin = await prisma.administrator.findUnique({ where: { email: input.email } });
  if (!admin || !(await verifyPassword(input.password, admin.password))) {
    return res.status(401).json({ message: "Invalid credentials" });
  }
  return res.json({ accessToken: createAccessToken(admin.id, "admin"), tokenType: "Bearer" });
});

router.use("/doctors", authenticateToken, (req: AuthenticatedRequest, res, next) => {
  if (req.auth?.role !== "admin") return res.status(403).json({ message: "Administrator required" });
  next();
});

router.get("/doctors/pending", async (_req, res) => {
  const doctors = await prisma.doctor.findMany({
    where: { status: false },
    select: { id: true, name: true, email: true, verified: true, medical_qualifications: true },
    orderBy: { id: "asc" },
  });
  return res.json(doctors);
});

router.patch("/doctors/:id/approve", async (req, res) => {
  const id = Number(req.params.id);
  if (!/^[1-9]\d*$/.test(req.params.id) || id > 2147483647) {
    return res.status(400).json({ message: "Invalid doctor ID" });
  }
  const result = await prisma.doctor.updateMany({ where: { id }, data: { status: true } });
  if (!result.count) return res.status(404).json({ message: "Doctor not found" });
  return res.json({ id, status: true });
});

export default router;
