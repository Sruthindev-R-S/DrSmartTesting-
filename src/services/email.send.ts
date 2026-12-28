import { emailVerificationTemplate } from '../templates/email.verification.js';
import { forgetPasswordTemplate } from '../templates/email.forget-password.js';

interface EmailOptions {
  to: string;
  otp: string;
}

interface ForgetPasswordEmailOptions {
  to: string;
  password: string;
  name?: string;
}

interface ResendEmailPayload {
  to: string;
  subject: string;
  html: string;
  context: string;
}

/**
 * Error raised when Resend email credentials are missing from environment variables.
 */
export class EmailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailConfigError";
  }
}

/**
 * Error raised when the Resend email API fails or rejects delivery.
 */
export class EmailDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryError";
  }
}

async function sendResendEmail({ to, subject, html, context }: ResendEmailPayload): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.RESEND_FROM_EMAIL?.trim();

  if (!apiKey || !from) {
    throw new EmailConfigError("Resend email is not configured; set RESEND_API_KEY and RESEND_FROM_EMAIL");
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        html,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`Resend API returned HTTP ${response.status}: ${errorBody}`);
      throw new EmailDeliveryError(`Resend API returned HTTP ${response.status}`);
    }
  } catch (error) {
    console.error(`Error sending ${context} email through Resend:`, error);
    throw new EmailDeliveryError(`Failed to send ${context} email through Resend`);
  }
}

/**
 * Sends a verification OTP email to a doctor via Resend.
 */
export async function sendEmail({ to, otp }: EmailOptions): Promise<void> {
  await sendResendEmail({
    to,
    subject: "Email Verification from DrSmart",
    html: emailVerificationTemplate(otp),
    context: "verification",
  });
}

/**
 * Sends a newly generated 8-digit password email to a doctor via Resend.
 */
export async function sendForgetPasswordEmail({
  to,
  password,
  name,
}: ForgetPasswordEmailOptions): Promise<void> {
  await sendResendEmail({
    to,
    subject: "Your New DrSmart Password",
    html: forgetPasswordTemplate(password, name),
    context: "password reset",
  });
}
