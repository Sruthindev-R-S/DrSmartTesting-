import { randomInt } from "node:crypto";

/**
 * Generates a cryptographically random 8-digit numeric password string.
 */
export function generateEightDigitPassword(): string {
  return randomInt(0, 100_000_000).toString().padStart(8, "0");
}
