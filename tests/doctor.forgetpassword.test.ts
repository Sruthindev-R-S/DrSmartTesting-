import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import express from "express";
import type { PoolClient } from "pg";
import { pool } from "../src/config/prisma.js";
import drForgetPasswordRoutes from "../src/routes/dr.forgetpassword.js";
import { forgetPasswordTemplate } from "../src/templates/email.forget-password.js";
import { verifyPassword } from "../src/utils/argon2.js";
import { generateEightDigitPassword } from "../src/utils/password.generate.js";

const ORIGINAL_RESEND_API_KEY = process.env.RESEND_API_KEY;
const ORIGINAL_RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL;
const REAL_FETCH = globalThis.fetch;

interface DoctorRecord {
  id: number;
  name: string;
  email: string;
  password: string;
}

function createFakeDb(doctors: DoctorRecord[], failOnUpdate = false) {
  let committedDoctors = doctors.map((doctor) => ({ ...doctor }));
  let workingDoctors = committedDoctors.map((doctor) => ({ ...doctor }));
  const transactions: string[] = [];
  let released = false;

  const client = {
    async query(text: string, values: unknown[] = []) {
      if (text === "BEGIN") {
        transactions.push("BEGIN");
        workingDoctors = committedDoctors.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text === "COMMIT") {
        transactions.push("COMMIT");
        committedDoctors = workingDoctors.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text === "ROLLBACK") {
        transactions.push("ROLLBACK");
        workingDoctors = committedDoctors.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM "Doctor"') && text.includes('LOWER("email") = LOWER($1)')) {
        const lookupEmail = String(values[0]).toLowerCase();
        const matches = workingDoctors
          .filter((doctor) => doctor.email.toLowerCase() === lookupEmail)
          .sort((a, b) => {
            const exactDiff = Number(b.email === values[0]) - Number(a.email === values[0]);
            return exactDiff !== 0 ? exactDiff : a.id - b.id;
          });
        const match = matches[0];
        return {
          rows: match ? [{ id: match.id, name: match.name, email: match.email }] : [],
        };
      }
      if (text.includes('UPDATE "Doctor" SET "password"')) {
        if (failOnUpdate) {
          throw new Error("DB write failure");
        }
        const newHash = String(values[0]);
        const doctorId = Number(values[1]);
        const target = workingDoctors.find((doctor) => doctor.id === doctorId);
        if (target) {
          target.password = newHash;
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }
      throw new Error(`Unexpected query: ${text}`);
    },
    release() {
      released = true;
    },
  } as unknown as PoolClient;

  return {
    client,
    transactions,
    getCommittedDoctors: () => committedDoctors,
    isReleased: () => released,
  };
}

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use("/dr", drForgetPasswordRoutes);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });

  try {
    const address = server.address() as { port: number };
    await run(`http://127.0.0.1:${address.port}/dr`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function mockResendFetch(
  handler: (payload: { from: string; to: string[]; subject: string; html: string }) => Promise<Response> | Response,
) {
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.resend.com/emails") {
      const payload = JSON.parse(String(init?.body)) as {
        from: string;
        to: string[];
        subject: string;
        html: string;
      };
      return handler(payload);
    }
    return REAL_FETCH(input, init);
  });
}

afterEach(() => {
  mock.restoreAll();
  if (ORIGINAL_RESEND_API_KEY === undefined) {
    delete process.env.RESEND_API_KEY;
  } else {
    process.env.RESEND_API_KEY = ORIGINAL_RESEND_API_KEY;
  }
  if (ORIGINAL_RESEND_FROM_EMAIL === undefined) {
    delete process.env.RESEND_FROM_EMAIL;
  } else {
    process.env.RESEND_FROM_EMAIL = ORIGINAL_RESEND_FROM_EMAIL;
  }
});

describe("forget-password helpers", () => {
  it("generates 8-digit numeric passwords", () => {
    for (let i = 0; i < 200; i += 1) {
      const password = generateEightDigitPassword();
      assert.match(password, /^\d{8}$/);
    }
  });

  it("renders the 8-digit password and escapes HTML in doctor name", () => {
    const html = forgetPasswordTemplate("04829135", 'Dr. <Anita> & "Co"');
    assert.match(html, /04829135/);
    assert.match(html, /Dr\. &lt;Anita&gt; &amp; &quot;Co&quot;/);
    assert.equal(html.includes("<Anita>"), false);
  });
});

describe("POST /dr/forget-password and /dr/forgot-password", () => {
  it("validates request body and email format with 400", async () => {
    const connectMock = mock.method(pool, "connect", async () => {
      throw new Error("Should not hit DB for invalid request");
    });

    await withServer(async (baseUrl) => {
      const nonObjectRes = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(["not-an-object"]),
      });
      assert.equal(nonObjectRes.status, 400);

      const missingEmailRes = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "   " }),
      });
      assert.equal(missingEmailRes.status, 400);

      const invalidEmailRes = await REAL_FETCH(`${baseUrl}/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "not-an-email" }),
      });
      assert.equal(invalidEmailRes.status, 400);
    });

    assert.equal(connectMock.mock.callCount(), 0);
  });

  it("returns 404 when doctor email is not found", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.RESEND_FROM_EMAIL = "noreply@drsmart.test";

    const fakeDb = createFakeDb([
      { id: 1, name: "Dr. Anita", email: "anita@clinic.test", password: "old-hash" },
    ]);
    mock.method(pool, "connect", async () => fakeDb.client);

    let resendCalled = false;
    mockResendFetch(() => {
      resendCalled = true;
      return new Response("{}", { status: 200 });
    });

    await withServer(async (baseUrl) => {
      const res = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "unknown@clinic.test" }),
      });
      assert.equal(res.status, 404);
      const body = (await res.json()) as { message: string };
      assert.equal(body.message, "Doctor not found");
    });

    assert.equal(resendCalled, false);
    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.isReleased(), true);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, "old-hash");
  });

  it("updates password hash, emails an 8-digit password, and works for both route aliases", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.RESEND_FROM_EMAIL = "noreply@drsmart.test";

    const fakeDb = createFakeDb([
      { id: 7, name: "Dr. Anita", email: "Dr.Anita@Clinic.test", password: "initial-password-hash" },
    ]);
    mock.method(pool, "connect", async () => fakeDb.client);

    const sentEmails: Array<{ from: string; to: string[]; subject: string; html: string }> = [];
    mockResendFetch((payload) => {
      sentEmails.push(payload);
      return new Response(JSON.stringify({ id: "email_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await withServer(async (baseUrl) => {
      const firstRes = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "  dr.anita@clinic.test  " }),
      });
      assert.equal(firstRes.status, 200);
      const firstBody = (await firstRes.json()) as Record<string, unknown>;
      assert.equal(firstBody.message, "New 8-digit password sent to email successfully");
      assert.equal("password" in firstBody, false);

      assert.equal(sentEmails.length, 1);
      assert.deepEqual(sentEmails[0].to, ["Dr.Anita@Clinic.test"]);
      const firstPasswordMatch = sentEmails[0].html.match(/\b(\d{8})\b/);
      assert.ok(firstPasswordMatch, "Expected 8-digit password in email HTML");
      const firstSentPassword = firstPasswordMatch[1];

      const storedHashAfterFirst = fakeDb.getCommittedDoctors()[0].password;
      assert.notEqual(storedHashAfterFirst, "initial-password-hash");
      assert.equal(await verifyPassword(firstSentPassword, storedHashAfterFirst), true);

      const secondRes = await REAL_FETCH(`${baseUrl}/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "Dr.Anita@Clinic.test" }),
      });
      assert.equal(secondRes.status, 200);
      assert.equal(sentEmails.length, 2);

      const secondPasswordMatch = sentEmails[1].html.match(/\b(\d{8})\b/);
      assert.ok(secondPasswordMatch, "Expected 8-digit password in second email HTML");
      const secondSentPassword = secondPasswordMatch[1];

      const storedHashAfterSecond = fakeDb.getCommittedDoctors()[0].password;
      assert.equal(await verifyPassword(secondSentPassword, storedHashAfterSecond), true);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "COMMIT", "BEGIN", "COMMIT"]);
    assert.equal(fakeDb.isReleased(), true);
  });

  it("rolls back password update and returns 503 when Resend is unconfigured", async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.RESEND_FROM_EMAIL;

    const fakeDb = createFakeDb([
      { id: 7, name: "Dr. Anita", email: "anita@clinic.test", password: "original-hash" },
    ]);
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (baseUrl) => {
      const res = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "anita@clinic.test" }),
      });
      assert.equal(res.status, 503);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, "original-hash");
    assert.equal(fakeDb.isReleased(), true);
  });

  it("rolls back password update and returns 502 when Resend delivery fails", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.RESEND_FROM_EMAIL = "noreply@drsmart.test";

    const fakeDb = createFakeDb([
      { id: 7, name: "Dr. Anita", email: "anita@clinic.test", password: "original-hash" },
    ]);
    mock.method(pool, "connect", async () => fakeDb.client);

    mockResendFetch(() => new Response("upstream error", { status: 500 }));

    await withServer(async (baseUrl) => {
      const res = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "anita@clinic.test" }),
      });
      assert.equal(res.status, 502);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, "original-hash");
    assert.equal(fakeDb.isReleased(), true);
  });

  it("rolls back and returns 500 on database error", async () => {
    process.env.RESEND_API_KEY = "re_test_key";
    process.env.RESEND_FROM_EMAIL = "noreply@drsmart.test";

    const fakeDb = createFakeDb(
      [{ id: 7, name: "Dr. Anita", email: "anita@clinic.test", password: "original-hash" }],
      true,
    );
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (baseUrl) => {
      const res = await REAL_FETCH(`${baseUrl}/forget-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "anita@clinic.test" }),
      });
      assert.equal(res.status, 500);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, "original-hash");
    assert.equal(fakeDb.isReleased(), true);
  });
});
