import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import { hashPassword, verifyPassword } from "../utils/argon2.js";
import { generateEightDigitPassword } from "../utils/password.generate.js";
import { sendForgetPasswordEmail } from "./email.send.js";

interface DoctorLookupRow {
  id: number;
  name: string;
  email: string;
}

interface DoctorAuthRow {
  id: number;
  password: string;
}

export type ChangeDoctorPasswordResult =
  | "updated"
  | "not_found"
  | "invalid_current_password"
  | "same_password";

async function withTransaction<T>(
  operation: (client: PoolClient) => Promise<{ commit: boolean; value: T }>,
): Promise<T> {
  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;
    const { commit, value } = await operation(client);
    await client.query(commit ? "COMMIT" : "ROLLBACK");
    inTransaction = false;
    return value;
  } catch (error) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Generates an 8-digit password for the doctor matching the given email,
 * stores its Argon2 hash, and emails the password. Rolls back on email failure.
 */
export async function resetDoctorPasswordByEmail(email: string): Promise<boolean> {
  const normalizedEmail = email.trim();

  return withTransaction(async (client) => {
    const result = await client.query<DoctorLookupRow>(
      `SELECT "id", "name", "email"
       FROM "Doctor"
       WHERE LOWER("email") = LOWER($1)
       ORDER BY ("email" = $1) DESC, "id" ASC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail],
    );

    const doctor = result.rows[0];
    if (!doctor) {
      return { commit: false, value: false };
    }

    const newPassword = generateEightDigitPassword();
    const hashedPassword = await hashPassword(newPassword);

    await client.query(
      'UPDATE "Doctor" SET "password" = $1 WHERE "id" = $2',
      [hashedPassword, doctor.id],
    );

    await sendForgetPasswordEmail({
      to: doctor.email,
      password: newPassword,
      name: doctor.name,
    });

    return { commit: true, value: true };
  });
}

/**
 * Verifies a doctor's current password and updates it to a new Argon2-hashed password.
 */
export async function changeDoctorPassword(
  doctorId: number,
  currentPassword: string,
  newPassword: string,
): Promise<ChangeDoctorPasswordResult> {
  return withTransaction(async (client) => {
    const result = await client.query<DoctorAuthRow>(
      `SELECT "id", "password"
       FROM "Doctor"
       WHERE "id" = $1
       LIMIT 1
       FOR UPDATE`,
      [doctorId],
    );

    const doctor = result.rows[0];
    if (!doctor) {
      return { commit: false, value: "not_found" };
    }

    const isCurrentPasswordValid = await verifyPassword(currentPassword, doctor.password);
    if (!isCurrentPasswordValid) {
      return { commit: false, value: "invalid_current_password" };
    }

    if (currentPassword === newPassword) {
      return { commit: false, value: "same_password" };
    }

    const hashedPassword = await hashPassword(newPassword);
    await client.query(
      'UPDATE "Doctor" SET "password" = $1 WHERE "id" = $2',
      [hashedPassword, doctor.id],
    );

    return { commit: true, value: "updated" };
  });
}
