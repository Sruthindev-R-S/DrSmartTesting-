import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { PoolClient } from "pg";
import { pool } from "../src/config/prisma.js";
import {
  cleanupCompletedBookingSlot,
  deleteExpiredBookings,
  isBookingDateOver,
  isBookingSlotOver,
} from "../src/services/booking.cleanup.js";
import { BookingValidationError } from "../src/utils/time.period.js";

interface RecordedQuery {
  text: string;
  values?: unknown[];
}

function createFakeClient(
  handler: (text: string, values?: unknown[]) => { rows?: unknown[]; rowCount?: number | null } | Promise<{ rows?: unknown[]; rowCount?: number | null }>,
) {
  const queries: RecordedQuery[] = [];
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

  return {
    client,
    queries,
    isReleased: () => released,
  };
}

afterEach(() => {
  mock.restoreAll();
});

describe("isBookingDateOver", () => {
  it("returns true for past dates and false for today or future dates", () => {
    const now = new Date("2026-12-15T18:29:59.000Z"); // 2026-12-15 23:59:59 Asia/Kolkata

    assert.equal(isBookingDateOver("2026-12-14", now, "Asia/Kolkata"), true);
    assert.equal(isBookingDateOver("2026-12-15", now, "Asia/Kolkata"), false);
    assert.equal(isBookingDateOver("2026-12-16", now, "Asia/Kolkata"), false);
  });

  it("uses the configured timezone boundary at local midnight", () => {
    const midnightKolkata = new Date("2026-12-14T18:30:00.000Z"); // 2026-12-15 00:00 Asia/Kolkata

    assert.equal(isBookingDateOver("2026-12-14", midnightKolkata, "Asia/Kolkata"), true);
    assert.equal(isBookingDateOver("2026-12-14", midnightKolkata, "UTC"), false);
  });

  it("validates date format, calendar validity, current time, and timezone", () => {
    const validNow = new Date("2026-12-15T08:00:00.000Z");

    assert.throws(() => isBookingDateOver("15/12/2026", validNow, "UTC"), BookingValidationError);
    assert.throws(() => isBookingDateOver("2026-02-30", validNow, "UTC"), BookingValidationError);
    assert.throws(() => isBookingDateOver("2026-12-14", new Date("invalid"), "UTC"), /Invalid current time/);
    assert.throws(() => isBookingDateOver("2026-12-14", validNow, "Invalid/Zone"), RangeError);
  });
});

describe("isBookingSlotOver", () => {
  it("checks consultation periods and legacy single-time windows", () => {
    const now = new Date("2026-12-15T08:30:00.000Z"); // 14:00 Asia/Kolkata

    assert.equal(isBookingSlotOver("2026-12-15", "12 - 2", now, "Asia/Kolkata"), true);
    assert.equal(isBookingSlotOver("2026-12-15", "2 - 4", now, "Asia/Kolkata"), false);
    assert.equal(isBookingSlotOver("2026-12-15", "01:30 PM", now, "Asia/Kolkata"), true);
    assert.equal(isBookingSlotOver("2026-12-15", "01:45 PM", now, "Asia/Kolkata"), false);
    assert.equal(
      isBookingSlotOver("2026-12-14", "10:00 PM - 12:00 AM", new Date("2026-12-14T18:30:00.000Z"), "Asia/Kolkata"),
      true,
    );
  });
});

describe("deleteExpiredBookings", () => {
  it("throws before connecting to the database for invalid time or timezone", async () => {
    const connectMock = mock.method(pool, "connect", async () => {
      throw new Error("Should not connect");
    });

    await assert.rejects(
      () => deleteExpiredBookings(new Date("invalid"), "Asia/Kolkata"),
      /Invalid current time/,
    );
    await assert.rejects(
      () => deleteExpiredBookings(new Date("2026-12-15T08:00:00.000Z"), "Invalid/Zone"),
      RangeError,
    );
    assert.equal(connectMock.mock.callCount(), 0);
  });

  it("returns 0 without starting a write transaction when no expired bookings exist", async () => {
    const fake = createFakeClient((text) => {
      if (text.includes('SELECT DISTINCT "doctor_id"')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    const deleted = await deleteExpiredBookings(new Date("2026-12-15T18:30:00.000Z"), "Asia/Kolkata");
    assert.equal(deleted, 0);
    assert.equal(fake.queries.length, 1);
    assert.deepEqual(fake.queries[0].values, ["2026-12-16"]);
    assert.equal(fake.isReleased(), true);
  });

  it("keeps a legacy 30-minute appointment still running after midnight", async () => {
    const fake = createFakeClient((text) => {
      if (text.includes('SELECT DISTINCT "doctor_id"')) {
        return { rows: [{ doctor_id: "1", booking_date: "2026-12-14", booking_time: "11:50 PM" }] };
      }
      throw new Error("Unexpected write before slot end");
    });
    mock.method(pool, "connect", async () => fake.client);
    const now = new Date("2026-12-14T18:35:00Z"); // 00:05 in Kolkata
    assert.equal(await deleteExpiredBookings(now, "Asia/Kolkata"), 0);
    assert.equal(fake.queries.length, 1);
  });

  it("skips invalid calendar dates and deletes valid expired booking slots with advisory locks", async () => {
    const fake = createFakeClient((text) => {
      if (text.includes('SELECT DISTINCT "doctor_id"')) {
        return {
          rows: [
            { doctor_id: "2", booking_date: "2026-02-30", booking_time: "10 - 12" },
            { doctor_id: "2", booking_date: "2026-12-14", booking_time: " 12 - 2 " },
            { doctor_id: "1", booking_date: "2026-12-13", booking_time: "10:00 AM - 01:00 PM" },
          ],
        };
      }
      if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        return { rows: [], rowCount: 4 };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    const deleted = await deleteExpiredBookings(new Date("2026-12-15T08:00:00.000Z"), "Asia/Kolkata");
    assert.equal(deleted, 4);
    assert.equal(fake.isReleased(), true);

    assert.equal(fake.queries[0].values?.[0], "2026-12-15");
    assert.equal(fake.queries[1].text, "BEGIN");
    assert.deepEqual(fake.queries[2].values, ["bookings-cleanup:expired-date"]);
    assert.deepEqual(fake.queries[3].values, [[
      "1:2026-12-13:10:00 AM - 01:00 PM",
      "2:2026-12-14:12 - 2",
    ]]);
    assert.deepEqual(fake.queries[4].values, [
      ["2", "1"],
      ["2026-12-14", "2026-12-13"],
      [" 12 - 2 ", "10:00 AM - 01:00 PM"],
    ]);
    assert.equal(fake.queries[5].text, "COMMIT");
  });

  it("batches more than 100 distinct expired slots into separate transactions", async () => {
    const candidateRows = Array.from({ length: 105 }, (_, index) => ({
      doctor_id: String(index + 1),
      booking_date: "2026-12-14",
      booking_time: "10 - 12",
    }));

    const deleteBatches: unknown[][] = [];
    const fake = createFakeClient((text, values) => {
      if (text.includes('SELECT DISTINCT "doctor_id"')) {
        return { rows: candidateRows };
      }
      if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        const doctorIds = (values?.[0] as string[]) ?? [];
        deleteBatches.push(doctorIds);
        return { rows: [], rowCount: doctorIds.length * 2 };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    mock.method(pool, "connect", async () => fake.client);

    const deleted = await deleteExpiredBookings(new Date("2026-12-15T08:00:00.000Z"), "Asia/Kolkata");
    assert.equal(deleted, 210);
    assert.equal(deleteBatches.length, 2);
    assert.equal(deleteBatches[0].length, 100);
    assert.equal(deleteBatches[1].length, 5);
    assert.equal(fake.isReleased(), true);
  });

  it("rolls back and releases the client when delete fails", async () => {
    const fake = createFakeClient((text) => {
      if (text.includes('SELECT DISTINCT "doctor_id"')) {
        return {
          rows: [{ doctor_id: "1", booking_date: "2026-12-14", booking_time: "12 - 2" }],
        };
      }
      if (text.includes('DELETE FROM "bookings"')) {
        throw new Error("DB write failure");
      }
      return { rows: [], rowCount: 0 };
    });

    mock.method(pool, "connect", async () => fake.client);

    await assert.rejects(
      () => deleteExpiredBookings(new Date("2026-12-15T08:00:00.000Z"), "Asia/Kolkata"),
      /DB write failure/,
    );
    assert.equal(fake.queries.some((query) => query.text === "ROLLBACK"), true);
    assert.equal(fake.queries.some((query) => query.text === "COMMIT"), false);
    assert.equal(fake.isReleased(), true);
  });
});

describe("cleanupCompletedBookingSlot", () => {
  it("deletes a completed slot under advisory lock and rolls back on failure", async () => {
    const fakeOk = createFakeClient((text) => {
      if (text.includes('DELETE FROM "bookings"')) {
        return { rows: [], rowCount: 3 };
      }
      return { rows: [], rowCount: 0 };
    });

    mock.method(pool, "connect", async () => fakeOk.client);
    const deleted = await cleanupCompletedBookingSlot(
      13,
      "2026-12-14",
      "12 - 2",
      new Date("2026-12-15T08:00:00.000Z"),
    );
    assert.equal(deleted, 3);
    assert.equal(fakeOk.isReleased(), true);

    const fakeErr = createFakeClient((text) => {
      if (text.includes('DELETE FROM "bookings"')) {
        throw new Error("Delete failed");
      }
      return { rows: [], rowCount: 0 };
    });
    mock.method(pool, "connect", async () => fakeErr.client);

    await assert.rejects(
      () => cleanupCompletedBookingSlot(13, "2026-12-14", "12 - 2", new Date("2026-12-15T08:00:00.000Z")),
      /Delete failed/,
    );
    assert.equal(fakeErr.queries.some((query) => query.text === "ROLLBACK"), true);
    assert.equal(fakeErr.isReleased(), true);
  });
});
