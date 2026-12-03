import transporter from '../config/nodemailer.setup.js';
import { emailVerificationTemplate } from '../templates/email.verification.js';

interface EmailOptions {
  to: string;
  otp: string;
}

export async function sendEmail({ to, otp }: EmailOptions): Promise<void> {
  const html = emailVerificationTemplate(otp);
  const subject = "Email Verification from drsmart";
  try {
    await transporter.sendMail({
      from: process.env.SMTP_USER,
      to,
      subject,
      html,
    });
  } catch (error) {
    console.error("Error sending email:", error);
    throw new Error("Failed to send email");
  }
}
