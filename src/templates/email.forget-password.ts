function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Renders the HTML email body containing a doctor's newly generated 8-digit password.
 */
export function forgetPasswordTemplate(password: string, name?: string): string {
  const trimmedName = name?.trim();
  const greeting = trimmedName ? `<p>Hello ${escapeHtml(trimmedName)},</p>` : "<p>Hello,</p>";

  return `
    <h2>Password Reset</h2>
    ${greeting}
    <p>Your new 8-digit DrSmart password is:</p>
    <h1 style="letter-spacing: 6px;">${password}</h1>
    <p>Use this password to log in to your DrSmart account.</p>
    <p>Do not share this password with anyone.</p>
  `;
}
