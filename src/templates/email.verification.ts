export function emailVerificationTemplate(otp: string) {
  return `
    <h2>Email Verification</h2>
    <p>Your verification PIN is:</p>
    <h1 style="letter-spacing: 8px;">${otp}</h1>
    <p>This PIN expires in 5 minutes.</p>
    <p>Do not share this code with anyone.</p>
  `;
}