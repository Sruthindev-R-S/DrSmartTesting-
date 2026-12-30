import assert from "node:assert/strict";
import { it } from "node:test";
import express from "express";
import { once } from "node:events";
import prisma from "../src/config/prisma.js";
import admin from "../src/routes/admin.js";
import login from "../src/routes/dr.login.js";
import { createAccessToken } from "../src/middleware/auth.js";
import { hashPassword, verifyPassword } from "../src/utils/argon2.js";

it("keeps pending doctors private until an authenticated administrator approves them", async () => {
  process.env.JWT_SECRET = "a".repeat(40);
  delete process.env.ADMIN_REGISTRATION_SECRET;
  const input = { email: "admin@example.org", password: "testing password" };
  const account = { id: 1, email: input.email, password: await hashPassword(input.password) };
  const doctor = { id: 4, status: false, verified: true, password: await hashPassword(input.password) };
  Object.assign(prisma.administrator, {
    findUnique: async () => account,
  });
  Object.assign(prisma.doctor, {
    findFirst: async () => doctor,
    findUnique: async ({ where }: any) => where.status === doctor.status ? doctor : null,
    updateMany: async ({ where, data }: any) => {
      if (where.id !== doctor.id) return { count: 0 };
      doctor.status = data.status;
      return { count: 1 };
    },
  });
  const server = express().use(express.json()).use("/admin", admin).use("/dr", login).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const post = (path: string) => fetch('http://127.0.0.1:' + address.port + path, {
      method: "POST", body: JSON.stringify(input),
      headers: { "Content-Type": "application/json" },
    });
    const approve = (token: string, id = 4) => fetch('http://127.0.0.1:' + address.port + '/admin/doctors/' + id + '/approve', {
      method: "PATCH", headers: { Authorization: 'Bearer ' + token },
    });
    const denied = await post("/dr/login");
    assert.equal(denied.status, 403);
    assert.deepEqual(Object.keys(await denied.json()), ["message"]);
    assert.equal((await post("/admin/register")).status, 404);
    assert.equal((await approve(createAccessToken(4, "doctor"))).status, 403);
    assert.equal((await approve(createAccessToken(4, "user"))).status, 403);
    const { accessToken } = await (await post("/admin/login")).json();
    assert.equal((await approve(accessToken, 0)).status, 400);
    assert.equal((await approve(accessToken, 5)).status, 404);
    assert.deepEqual(await (await approve(accessToken)).json(), { id: 4, status: true });
    assert.ok((await (await post("/dr/login")).json()).accessToken);
  } finally {
    server.close();
  }
});

it("gates the temporary HTML form and hashes submitted administrator passwords", async () => {
  const secret = "s".repeat(40);
  const password = "sample-long-password";
  const form = { email: "Admin@example.org", password, confirm: password, secret };
  let saved: { email: string; password: string } | undefined;
  Object.assign(prisma.administrator, {
    create: async ({ data }: { data: typeof form }) => {
      if (saved) throw Object.assign(new Error(), { code: "P2002" });
      saved = data;
    },
  });
  const server = express().use(express.urlencoded({ extended: true })).use("/admin", admin).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = 'http://127.0.0.1:' + address.port + '/admin/register';
    const post = (fields = form) => fetch(url, { method: "POST", body: new URLSearchParams(fields) });
    process.env.ADMIN_REGISTRATION_SECRET = "short";
    assert.equal((await fetch(url)).status, 404);
    assert.equal((await post()).status, 404);
    process.env.ADMIN_REGISTRATION_SECRET = secret;
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.match(html, /<form method="post"/);
    assert.ok(!html.includes(secret));
    assert.equal((await post({ ...form, secret: "x".repeat(40) })).status, 403);
    assert.equal((await post({ ...form, confirm: "wrong" })).status, 400);
    const response = await post();
    assert.equal(response.status, 201);
    assert.ok(!(await response.text()).includes(password));
    assert.equal(saved?.email, "admin@example.org");
    assert.ok(saved && await verifyPassword(password, saved.password));
    assert.equal((await post()).status, 409);
  } finally {
    delete process.env.ADMIN_REGISTRATION_SECRET;
    server.close();
  }
});
