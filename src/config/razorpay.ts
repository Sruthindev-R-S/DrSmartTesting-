import { createHmac, timingSafeEqual } from "node:crypto";
import Razorpay from "razorpay";

export class RazorpayConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RazorpayConfigError";
  }
}

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

let cachedKey = "";
let cachedClient: Razorpay | null = null;

/**
 * Verifies a Razorpay HMAC-SHA256 hex signature in constant time.
 */
export function verifyRazorpaySignature(
  payload: Buffer | string,
  signature: string,
  secret: string,
): boolean {
  if (!secret || !signature) return false;
  const normalizedSignature = signature.trim();
  if (!/^[a-f0-9]{64}$/i.test(normalizedSignature)) return false;

  const expectedSignature = createHmac("sha256", secret).update(payload).digest();
  const receivedSignature = Buffer.from(normalizedSignature, "hex");
  return expectedSignature.length === receivedSignature.length
    && timingSafeEqual(expectedSignature, receivedSignature);
}

/**
 * Reads Razorpay API credentials from the environment or throws RazorpayConfigError.
 */
export function getRazorpayCredentials(): RazorpayCredentials {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    throw new RazorpayConfigError("Razorpay API credentials (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET) are not configured");
  }
  return { keyId, keySecret };
}

/**
 * Lazily returns a configured Razorpay SDK instance.
 */
export function getRazorpayClient(): Razorpay {
  const { keyId, keySecret } = getRazorpayCredentials();
  const cacheKey = `${keyId}:${keySecret}`;
  if (!cachedClient || cachedKey !== cacheKey) {
    cachedClient = new Razorpay({ key_id: keyId, key_secret: keySecret });
    cachedKey = cacheKey;
  }
  return cachedClient;
}

export const razorpayGateway = {
  getClient: getRazorpayClient,
  getCredentials: getRazorpayCredentials,
};
