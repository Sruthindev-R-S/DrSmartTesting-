import { pool } from "../config/prisma.js";
import { hashPassword } from "../utils/argon2.js";
import { generateEightDigitPassword } from "../utils/password.generate.js";
import { sendForgetPasswordEmail } from "./email.send.js";

interface DoctorLookupRow {
  id: number;
  name: string;
  email: string;
}

/**
 * Generates an 8-digit password for the doctor matching the given email,
 * stores its Argon2 hash, and emails the password. Rolls back on email failure.
 */
export async function resetDoctorPasswordByEmail(email: string): Promise<boolean> {
  const normalizedEmail = email.trim();
  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;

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
      await client.query("ROLLBACK");
      inTransaction = false;
      return false;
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

    await client.query("COMMIT");
    inTransaction = false;
    return true;
  } catch (error) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    throw error;
  } finally {
    client.release();
  }
}
