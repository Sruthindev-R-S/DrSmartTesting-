import { timingSafeEqual } from "node:crypto";
import { Router } from "express";
import prisma from "../config/prisma.js";
import { hashPassword } from "../utils/argon2.js";

const registration = Router();

function page(message = "", created = false) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Administrator setup | DrSmart</title>
<style>
* { box-sizing:border-box }
body { margin:0; min-height:100svh; display:grid; place-items:center; padding:24px 16px;
  background:radial-gradient(ellipse at top left,#d6f4ee,transparent 62%),#f2f6fa;
  font:16px/1.5 system-ui,sans-serif; color:#142f41 }
main { width:min(100%,460px); padding:clamp(22px,6vw,40px); background:white;
  border:1px solid #dde8ec; border-radius:22px; box-shadow:0 18px 58px #12354b12 }
header { display:flex; align-items:center; gap:10px; font-size:20px; font-weight:750 }
svg { background:#08665e; border-radius:10px; padding:7px }
h1 { margin:28px 0 6px; font-size:26px; letter-spacing:-.75px; line-height:1.25 }
p { color:#516778; font-size:14px; margin:0 0 20px }
label { display:block; margin:16px 0 6px; font-size:14px; font-weight:600 }
input,button { width:100%; padding:12px; border:1px solid #b1c4ce; border-radius:9px; font:inherit }
:focus-visible { outline:3px solid #39b9a5; outline-offset:2px }
button { margin-top:24px; background:#08665e; color:white; border:0; font-weight:650; cursor:pointer }
button:hover { background:#064c47 }
small { color:#516778 }
[role=alert] { background:#fff0ee; color:#972f24; padding:12px; border-radius:8px }
</style>
</head>
<body><main>
<header><svg width="36" height="36" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18" stroke="white" stroke-width="5" stroke-linecap="round"/></svg>DrSmart</header>
${created ? `<h1>Administrator created</h1><p>Sign in with your email and password. You can close this page.</p>` : `
<h1>Create administrator</h1>
<p>This account can review and approve doctor registrations.</p>
${message ? '<p role="alert">' + message + '</p>' : ''}
<form method="post" action="/admin/register">
<label for="email">User ID (email)</label>
<input id="email" name="email" type="email" autocomplete="username" maxlength="254" required>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="256" required aria-describedby="hint">
<small id="hint">Use at least 12 characters.</small>
<label for="confirm">Confirm password</label>
<input id="confirm" name="confirm" type="password" autocomplete="new-password" required>
<label for="secret">Registration secret</label>
<input id="secret" name="secret" type="password" autocomplete="off" required>
<button>Create administrator</button>
</form>`}
</main></body></html>`;
}

registration.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  const secret = process.env.ADMIN_REGISTRATION_SECRET;
  if (!secret || secret.length < 32) return res.sendStatus(404);
  res.locals.registrationKey = Buffer.from(secret);
  next();
});

registration.get("/", (_req, res) => res.send(page()));

registration.post("/", async (req, res) => {
  const { email, password, confirm, secret } = req.body ?? {};
  const key = res.locals.registrationKey;
  if (typeof secret !== "string" || Buffer.byteLength(secret) !== key.length ||
      !timingSafeEqual(Buffer.from(secret), key)) {
    return res.status(403).send(page("Check the registration secret and try again."));
  }
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).send(page("Enter a valid email address."));
  }
  if (typeof password !== "string" || password.length < 12 || password.length > 256 || password !== confirm) {
    return res.status(400).send(page("Enter matching passwords of 12 to 256 characters."));
  }
  try {
    await prisma.administrator.create({
      data: { email: email.trim().toLowerCase(), password: await hashPassword(password) },
      select: { id: true },
    });
    return res.status(201).send(page("", true));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "P2002") {
      return res.status(409).send(page("This email is already registered."));
    }
    return res.status(500).send(page("Could not create the account. Check the database configuration."));
  }
});

export default registration;
