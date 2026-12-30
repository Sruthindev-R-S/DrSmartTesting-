import assert from "node:assert/strict";
import { beforeEach, afterEach, describe, it, mock } from "node:test";
import express from "express";
import type { PoolClient } from "pg";
import prisma, { pool } from "../src/config/prisma.js";
import { createAccessToken } from "../src/middleware/auth.js";
import drChangePasswordRoutes from "../src/routes/dr.changepassword.js";
import { hashPassword, verifyPassword } from "../src/utils/argon2.js";

const ORIGINAL_JWT_SECRET = process.env.JWT_SECRET;
const TEST_JWT_SECRET = "test-secret-with-at-least-32-characters-1234";

interface DoctorAuthState {
  id: number;
  password: string;
}

function createFakeDb(doctors: DoctorAuthState[], failOnUpdate = false) {
  let committed = doctors.map((doctor) => ({ ...doctor }));
  let working = committed.map((doctor) => ({ ...doctor }));
  const transactions: string[] = [];
  let released = false;

  const client = {
    async query(text: string, values: unknown[] = []) {
      if (text === "BEGIN") {
        transactions.push("BEGIN");
        working = committed.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text === "COMMIT") {
        transactions.push("COMMIT");
        committed = working.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text === "ROLLBACK") {
        transactions.push("ROLLBACK");
        working = committed.map((doctor) => ({ ...doctor }));
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('SELECT "id", "password"') && text.includes('FROM "Doctor"')) {
        const doctorId = Number(values[0]);
        const match = working.find((doctor) => doctor.id === doctorId);
        return { rows: match ? [{ id: match.id, password: match.password }] : [] };
      }
      if (text.includes('UPDATE "Doctor" SET "password"')) {
        if (failOnUpdate) {
          throw new Error("DB update failure");
        }
        const nextHash = String(values[0]);
        const doctorId = Number(values[1]);
        const target = working.find((doctor) => doctor.id === doctorId);
        if (target) {
          target.password = nextHash;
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
    getCommittedDoctors: () => committed,
    isReleased: () => released,
  };
}

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use("/dr", drChangePasswordRoutes);

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });

  try {
    const address = server.address() as { port: number };
    await run(`http://127.0.0.1:${address.port}/dr/change-password`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  Object.assign(prisma.doctor, { findUnique: async () => ({ id: 7 }) });
});

afterEach(() => {
  mock.restoreAll();
  if (ORIGINAL_JWT_SECRET === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = ORIGINAL_JWT_SECRET;
  }
});

describe("POST and PATCH /dr/change-password", () => {
  it("requires a doctor JWT (401 without token, 403 for user token)", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const userToken = createAccessToken(9, "user");

    await withServer(async (url) => {
      const noAuthRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: "OldPassword1", new_password: "NewPassword1" }),
      });
      assert.equal(noAuthRes.status, 401);

      const userRes = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ current_password: "OldPassword1", new_password: "NewPassword1" }),
      });
      assert.equal(userRes.status, 403);
    });
  });

  it("validates payload shape, required fields, length >= 8, and confirm_password", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const doctorToken = createAccessToken(7, "doctor");
    const connectMock = mock.method(pool, "connect", async () => {
      throw new Error("Should not hit DB for invalid input");
    });

    await withServer(async (url) => {
      const arrayBodyRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify(["bad"]),
      });
      assert.equal(arrayBodyRes.status, 400);

      const missingCurrentRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ new_password: "NewPassword1" }),
      });
      assert.equal(missingCurrentRes.status, 400);

      const shortPasswordRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ current_password: "OldPassword1", new_password: "short12" }),
      });
      assert.equal(shortPasswordRes.status, 400);

      const spacesPasswordRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ current_password: "OldPassword1", new_password: "        " }),
      });
      assert.equal(spacesPasswordRes.status, 400);

      const mismatchRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "OldPassword1",
          new_password: "NewPassword1",
          confirm_password: "NewPassword2",
        }),
      });
      assert.equal(mismatchRes.status, 400);
    });

    assert.equal(connectMock.mock.callCount(), 0);
  });

  it("returns 404 when doctor record does not exist", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const doctorToken = createAccessToken(99, "doctor");
    const fakeDb = createFakeDb([]);
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (url) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "OldPassword1",
          new_password: "NewPassword1",
        }),
      });
      assert.equal(res.status, 404);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.isReleased(), true);
  });

  it("rejects wrong current_password with 401 and same new_password with 400", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const doctorToken = createAccessToken(7, "doctor");
    const originalHash = await hashPassword("OriginalPass123");
    const fakeDb = createFakeDb([{ id: 7, password: originalHash }]);
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (url) => {
      const wrongCurrentRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "WrongPassword1",
          new_password: "WrongPassword1",
        }),
      });
      assert.equal(wrongCurrentRes.status, 401);

      const samePasswordRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "OriginalPass123",
          new_password: "OriginalPass123",
        }),
      });
      assert.equal(samePasswordRes.status, 400);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK", "BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, originalHash);
    assert.equal(fakeDb.isReleased(), true);
  });

  it("updates password via POST and PATCH /dr/change-password when current password verifies", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const doctorToken = createAccessToken(7, "doctor");
    const initialHash = await hashPassword("12345678");
    const fakeDb = createFakeDb([{ id: 7, password: initialHash }]);
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (url) => {
      const postRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "12345678",
          new_password: "BetterPassword99",
          confirm_password: "BetterPassword99",
        }),
      });
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as { message: string };
      assert.equal(postBody.message, "Password changed successfully");

      const hashAfterPost = fakeDb.getCommittedDoctors()[0].password;
      assert.equal(await verifyPassword("BetterPassword99", hashAfterPost), true);
      assert.equal(await verifyPassword("12345678", hashAfterPost), false);

      const patchRes = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          old_password: "BetterPassword99",
          password: "FinalPassword123",
        }),
      });
      assert.equal(patchRes.status, 200);

      const hashAfterPatch = fakeDb.getCommittedDoctors()[0].password;
      assert.equal(await verifyPassword("FinalPassword123", hashAfterPatch), true);
      assert.equal(await verifyPassword("BetterPassword99", hashAfterPatch), false);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "COMMIT", "BEGIN", "COMMIT"]);
    assert.equal(fakeDb.isReleased(), true);
  });

  it("rolls back and returns 500 when database update fails", async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    const doctorToken = createAccessToken(7, "doctor");
    const initialHash = await hashPassword("OriginalPass123");
    const fakeDb = createFakeDb([{ id: 7, password: initialHash }], true);
    mock.method(pool, "connect", async () => fakeDb.client);

    await withServer(async (url) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({
          current_password: "OriginalPass123",
          new_password: "NewPassword456",
        }),
      });
      assert.equal(res.status, 500);
    });

    assert.deepEqual(fakeDb.transactions, ["BEGIN", "ROLLBACK"]);
    assert.equal(fakeDb.getCommittedDoctors()[0].password, initialHash);
    assert.equal(fakeDb.isReleased(), true);
  });
});
