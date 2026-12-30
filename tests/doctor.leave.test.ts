import assert from "node:assert/strict";
import { beforeEach, afterEach, describe, it, mock } from "node:test";
import express from "express";
import type { PoolClient } from "pg";
import prisma, { pool } from "../src/config/prisma.js";
import { Book } from "../src/controllers/Booking.js";
import { createAccessToken } from "../src/middleware/auth.js";
import drLeaveRoutes from "../src/routes/dr.leave.js";
import { cancelDoctorLeave, setDoctorLeave } from "../src/services/doctor.leave.js";
import {
  applyDoctorLeave,
  isSlotOnLeave,
  listDoctorLeaveDates,
  listDoctorTimeLeaves,
  parseDoctorLeaves,
  removeDoctorLeave,
  resolveDoctorLeaveTime,
  serializeDoctorLeaves,
} from "../src/utils/doctor.leave.js";
import { BookingValidationError } from "../src/utils/time.period.js";

function createFakeClient(
  handler: (text: string, values?: unknown[]) => { rows?: unknown[]; rowCount?: number | null },
) {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  let released = false;
  const client = {
    async query(text: string, values?: unknown[]) {
      queries.push({ text, values });
      return handler(text, values);
    },
    release() {
      released = true;
    },
  } as unknown as PoolClient;
  return { client, queries, isReleased: () => released };
}

beforeEach(() => {
  Object.assign(prisma.doctor, { findUnique: async () => ({ id: 7 }) });
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe("doctor.leave utils", () => {
  it("parses and serializes both full-date leaves and time-slot leaves", () => {
    const parsed = parseDoctorLeaves([
      "2026-12-20",
      { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
      { date: "2026-12-20", time: "04:00 PM - 06:00 PM" }, // superseded by full-date leave
      "invalid-date",
    ]);

    assert.deepEqual(listDoctorLeaveDates(parsed), ["2026-12-20"]);
    assert.deepEqual(listDoctorTimeLeaves(parsed), [
      { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
    ]);
    assert.deepEqual(serializeDoctorLeaves(parsed), [
      "2026-12-20",
      { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
    ]);
  });

  it("matches overlapping time periods and leaves other slots open", () => {
    const parsed = parseDoctorLeaves([
      "2026-12-20",
      { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
    ]);

    assert.equal(isSlotOnLeave(parsed, "2026-12-20", "04:00 PM - 06:00 PM"), true);
    assert.equal(isSlotOnLeave(parsed, "2026-12-18", "10 - 2"), true);
    assert.equal(isSlotOnLeave(parsed, "2026-12-18", "04:00 PM - 06:00 PM"), false);
  });

  it("normalizes leave time to the doctor's configured consultation period and restores partial slots", () => {
    const consultationTime = ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"];
    assert.equal(resolveDoctorLeaveTime("10 - 2", consultationTime), "10:00 AM - 02:00 PM");

    const fullDateLeave = applyDoctorLeave(parseDoctorLeaves([]), "2026-12-18");
    assert.deepEqual(listDoctorLeaveDates(fullDateLeave), ["2026-12-18"]);

    const { updated, removed } = removeDoctorLeave(
      fullDateLeave,
      "2026-12-18",
      ["10:00 AM - 02:00 PM"],
      consultationTime,
    );
    assert.equal(removed, true);
    assert.deepEqual(listDoctorLeaveDates(updated), []);
    assert.deepEqual(listDoctorTimeLeaves(updated), [
      { date: "2026-12-18", time: "04:00 PM - 06:00 PM" },
    ]);
  });
});

describe("setDoctorLeave and cancelDoctorLeave", () => {
  it("cancels an entire date and deletes all bookings on that date", async () => {
    let savedLeaveJson: string | undefined;
    let deletedIds: number[] = [];

    const fake = createFakeClient((text, values) => {
      if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM "Doctor" WHERE "id" = $1 FOR UPDATE')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            available_days: ["Friday"],
            consultation_time: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
            leave_dates: [],
          }],
        };
      }
      if (text.includes('UPDATE "Doctor" SET "leave_dates"')) {
        savedLeaveJson = values?.[0] as string;
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        deletedIds = (values?.[0] as number[]) ?? [];
        return { rows: [], rowCount: deletedIds.length };
      }
      if (text.includes('SELECT "id", "patient_name"')) {
        return {
          rows: [
            {
              id: 101,
              patient_name: "Ravi",
              booking_date: "2026-12-18",
              booking_time: "10:00 AM - 02:00 PM",
              patient_phone: "919999999999",
              booking_type: "user",
              token_number: 1,
            },
            {
              id: 102,
              patient_name: "Meera",
              booking_date: "2026-12-18",
              booking_time: "04:00 PM - 06:00 PM",
              patient_phone: "918888888888",
              booking_type: "user",
              token_number: 1,
            },
          ],
        };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        deletedIds = (values?.[0] as number[]) ?? [];
        return { rows: [], rowCount: deletedIds.length };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    const result = await setDoctorLeave(
      7,
      "2026-12-18",
      undefined,
      true,
      new Date("2026-12-15T08:00:00.000Z"),
    );

    assert.equal(result?.scope, "date");
    assert.equal(result?.cancelled_bookings_count, 2);
    assert.deepEqual(deletedIds, [101, 102]);
    assert.deepEqual(JSON.parse(savedLeaveJson ?? "[]"), ["2026-12-18"]);
    assert.equal(fake.isReleased(), true);
  });

  it("cancels only one time slot and only deletes bookings matching that time slot", async () => {
    let savedLeaveJson: string | undefined;
    let deletedIds: number[] = [];

    const fake = createFakeClient((text, values) => {
      if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM "Doctor" WHERE "id" = $1 FOR UPDATE')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            available_days: ["Friday"],
            consultation_time: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
            leave_dates: [],
          }],
        };
      }
      if (text.includes('UPDATE "Doctor" SET "leave_dates"')) {
        savedLeaveJson = values?.[0] as string;
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        deletedIds = (values?.[0] as number[]) ?? [];
        return { rows: [], rowCount: deletedIds.length };
      }
      if (text.includes('SELECT "id", "patient_name"')) {
        return {
          rows: [
            {
              id: 201,
              patient_name: "Ravi",
              booking_date: "2026-12-18",
              booking_time: "10:00 AM - 02:00 PM",
              patient_phone: "919999999999",
              booking_type: "user",
              token_number: 1,
            },
            {
              id: 202,
              patient_name: "Meera",
              booking_date: "2026-12-18",
              booking_time: "04:00 PM - 06:00 PM",
              patient_phone: "918888888888",
              booking_type: "user",
              token_number: 1,
            },
          ],
        };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        deletedIds = (values?.[0] as number[]) ?? [];
        return { rows: [], rowCount: deletedIds.length };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    const result = await setDoctorLeave(
      7,
      "2026-12-18",
      ["10 - 2"],
      true,
      new Date("2026-12-15T08:00:00.000Z"),
    );

    assert.equal(result?.scope, "time_slot");
    assert.deepEqual(result?.cancelled_times, ["10:00 AM - 02:00 PM"]);
    assert.equal(result?.cancelled_bookings_count, 1);
    assert.deepEqual(deletedIds, [201]);
    assert.deepEqual(JSON.parse(savedLeaveJson ?? "[]"), [
      { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
    ]);
    assert.equal(fake.isReleased(), true);
  });

  it("rejects past dates and removes an existing slot leave cleanly", async () => {
    await assert.rejects(
      () => setDoctorLeave(7, "2026-12-14", undefined, true, new Date("2026-12-15T08:00:00.000Z")),
      BookingValidationError,
    );

    let savedLeaveJson: string | undefined;
    const fake = createFakeClient((text, values) => {
      if (text === "BEGIN" || text === "COMMIT") return { rows: [], rowCount: 0 };
      if (text.includes('FROM "Doctor" WHERE "id" = $1 FOR UPDATE')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            available_days: ["Friday"],
            consultation_time: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
            leave_dates: [
              "2026-12-20",
              { date: "2026-12-18", time: "10:00 AM - 02:00 PM" },
            ],
          }],
        };
      }
      if (text.includes('UPDATE "Doctor" SET "leave_dates"')) {
        savedLeaveJson = values?.[0] as string;
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    mock.method(pool, "connect", async () => fake.client);

    const removed = await cancelDoctorLeave(7, "2026-12-18", ["10:00 AM - 02:00 PM"]);
    assert.equal("scope" in removed && removed.scope, "time_slot");
    assert.deepEqual(JSON.parse(savedLeaveJson ?? "[]"), ["2026-12-20"]);
  });
});

describe("Book leave guard", () => {
  it("rejects booking on a leave date or leave time slot while allowing non-leave slots", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T08:00:00.000Z") });
    const fake = createFakeClient((text) => {
      if (text === "BEGIN" || text === "ROLLBACK" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM "Doctor" WHERE "phone_number"')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            count: 5,
            leave_dates: [
              "2026-12-28",
              { date: "2026-12-29", time: "10:00 AM - 02:00 PM" },
            ],
          }],
        };
      }
      if (text.includes('COUNT(*)::integer AS "used"')) {
        return { rows: [{ used: 0 }] };
      }
      if (text.includes("generate_series")) {
        return { rows: [{ token_number: 1 }] };
      }
      if (text.includes('INSERT INTO "bookings"')) {
        return {
          rows: [{ id: 1, booking_date: "2026-12-29", booking_time: "04:00 PM - 06:00 PM", token_number: 1 }],
        };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    await assert.rejects(
      () => Book("9876543210", "Ravi", "2026-12-28", "04:00 PM - 06:00 PM", "919999999999", 30),
      /Doctor is on leave for this date/,
    );

    await assert.rejects(
      () => Book("9876543210", "Ravi", "2026-12-29", "10 - 2", "919999999999", 30),
      /Doctor is on leave for this time slot/,
    );

    const created = await Book("9876543210", "Ravi", "2026-12-29", "04:00 PM - 06:00 PM", "919999999999", 30);
    assert.equal(created.token_number, 1);
  });
});

describe("/dr/leave HTTP endpoints", () => {
  it("supports GET, POST, and DELETE /dr/leave with doctor JWT auth", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T08:00:00.000Z") });
    process.env.JWT_SECRET = "test-secret-with-at-least-32-characters-1234";
    const doctorToken = createAccessToken(7, "doctor");
    const patientToken = createAccessToken(9, "user");

    let leaveDatesState: unknown[] = [];

    mock.method(pool, "query", async (text: string) => {
      if (text.includes('FROM "Doctor" WHERE "id" = $1')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            available_days: ["Friday", "Saturday"],
            consultation_time: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
            leave_dates: leaveDatesState,
          }],
        };
      }
      throw new Error(`Unexpected pool.query: ${text}`);
    });

    const fake = createFakeClient((text, values) => {
      if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('FROM "Doctor" WHERE "id" = $1 FOR UPDATE')) {
        return {
          rows: [{
            id: 7,
            name: "Anita",
            available_days: ["Friday", "Saturday"],
            consultation_time: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
            leave_dates: leaveDatesState,
          }],
        };
      }
      if (text.includes('UPDATE "Doctor" SET "leave_dates"')) {
        leaveDatesState = JSON.parse(values?.[0] as string) as unknown[];
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        deletedIds = (values?.[0] as number[]) ?? [];
        return { rows: [], rowCount: deletedIds.length };
      }
      if (text.includes('SELECT "id", "patient_name"')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected client.query: ${text}`);
    });
    mock.method(pool, "connect", async () => fake.client);

    const app = express();
    app.use(express.json());
    app.use("/dr", drLeaveRoutes);

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });

    try {
      const address = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${address.port}/dr/leave`;

      const forbiddenRes = await fetch(baseUrl, {
        headers: { Authorization: `Bearer ${patientToken}` },
      });
      assert.equal(forbiddenRes.status, 403);

      const postRes = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ date: "2026-12-26", time: "10 - 2" }),
      });
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as { scope: string; leave_slots: Array<{ date: string; time: string }> };
      assert.equal(postBody.scope, "time_slot");
      assert.deepEqual(postBody.leave_slots, [{ date: "2026-12-26", time: "10:00 AM - 02:00 PM" }]);

      const getRes = await fetch(baseUrl, {
        headers: { Authorization: `Bearer ${doctorToken}` },
      });
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as { leave_slots: Array<{ date: string; time: string }> };
      assert.equal(getBody.leave_slots.length, 1);

      const delRes = await fetch(baseUrl, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${doctorToken}`,
        },
        body: JSON.stringify({ date: "2026-12-26", time: "10:00 AM - 02:00 PM" }),
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { leave_slots: unknown[] };
      assert.deepEqual(delBody.leave_slots, []);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
