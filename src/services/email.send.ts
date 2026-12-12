import { emailVerificationTemplate } from '../templates/email.verification.js';

interface EmailOptions {
  to: string;
  otp: string;
}

export async function sendEmail({ to, otp }: EmailOptions): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;

  if (!apiKey || !from) {
    throw new Error("Resend email is not configured; set RESEND_API_KEY and RESEND_FROM_EMAIL");
  }

  const html = emailVerificationTemplate(otp);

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
        subject: "Email Verification from DrSmart",
        html,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`Resend API returned HTTP ${response.status}: ${errorBody}`);
      throw new Error(`Resend API returned HTTP ${response.status}`);
    }
  } catch (error) {
    console.error("Error sending verification email through Resend:", error);
    throw new Error("Failed to send verification email through Resend");
  }
}
