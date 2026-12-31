import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { PoolClient } from "pg";
import { pool } from "../src/config/prisma.js";

// Ensure WhatsApp client env vars are present before importing whatsapp module.
process.env.WHATSAPP_API_VERSION ||= "v25.0";
process.env.WHATSAPP_PHONE_NUMBER_ID ||= "123456789";
process.env.WHATSAPP_ACCESS_TOKEN ||= "test-whatsapp-token";

const { getNextWeekCandidateDates, processTextMessage } = await import("../src/routes/whatsapp.webhook.js");

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe("getNextWeekCandidateDates", () => {
  it("returns dates only within the next 7 days and never 2 or 3 weeks later", () => {
    const tuesdayMorning = new Date("2026-12-15T04:00:00.000Z"); // 2026-12-15 09:30 Asia/Kolkata

    // Doctor only works Mondays: next Monday is 2026-12-21 (within 7 days).
    // 2026-12-28 (2 weeks out) and 2027-01-04 (3 weeks out) must NOT be returned.
    const mondayOnly = getNextWeekCandidateDates(
      ["Monday"],
      [],
      ["10:00 AM - 02:00 PM"],
      tuesdayMorning,
      "Asia/Kolkata",
    );
    assert.deepEqual(mondayOnly, ["2026-12-21"]);

    // Doctor works all 7 days, morning slot on Tuesday hasn't ended yet.
    const allDays = getNextWeekCandidateDates(
      ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      [],
      ["10:00 AM - 02:00 PM"],
      tuesdayMorning,
      "Asia/Kolkata",
    );
    assert.equal(allDays[0], "2026-12-15");
    assert.equal(allDays[allDays.length - 1], "2026-12-22");
    assert.equal(allDays.every((date) => date <= "2026-12-22"), true);
  });

  it("excludes full-day leaves and dates where all consultation slots are on leave or already ended", () => {
    const tuesdayEvening = new Date("2026-12-15T14:00:00.000Z"); // 19:30 Asia/Kolkata (both slots ended today)

    const dates = getNextWeekCandidateDates(
      ["Tuesday", "Wednesday", "Friday", "Saturday"],
      [
        "2026-12-16", // full-day leave on Wednesday
        { date: "2026-12-18", time: "10:00 AM - 02:00 PM" }, // Friday: both slots cancelled
        { date: "2026-12-18", time: "04:00 PM - 06:00 PM" },
        { date: "2026-12-19", time: "10:00 AM - 02:00 PM" }, // Saturday: only morning cancelled
      ],
      ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
      tuesdayEvening,
      "Asia/Kolkata",
    );

    assert.deepEqual(dates, ["2026-12-19", "2026-12-22"]);
  });
});

describe("WhatsApp interactive booking flow", () => {
  it("guides the user with interactive buttons, next-week dates, leave-filtered slots, and back navigation", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T08:00:00.000Z") });
    const sentPayloads: Array<Record<string, unknown>> = [];
    mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const sessions = new Map<string, { step: string; state: Record<string, unknown> }>();
    const doctor = {
      id: 7,
      name: "Anita",
      available_days: ["Friday", "Saturday"],
      consultation_time: {
        Friday: ["08:00 AM - 09:00 AM"],
        Saturday: ["10:00 AM - 02:00 PM", "04:00 PM - 06:00 PM"],
      },
      leave_dates: [
        "2026-12-18", // whole Friday cancelled
        { date: "2026-12-19", time: "10:00 AM - 02:00 PM" }, // Saturday morning cancelled
      ],
      count: 5,
    };

    mock.method(pool, "query", async (text: string, values?: unknown[]) => {
      if (text.includes('DELETE FROM "whatsapp_conversations"') && text.includes("RETURNING")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('DELETE FROM "whatsapp_conversations"')) {
        sessions.delete(String(values?.[0]));
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('INSERT INTO "whatsapp_conversations"')) {
        sessions.set(String(values?.[0]), {
          step: String(values?.[1]),
          state: JSON.parse(String(values?.[2])) as Record<string, unknown>,
        });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('SELECT "step", "state" FROM "whatsapp_conversations"')) {
        const entry = sessions.get(String(values?.[0]));
        return { rows: entry ? [entry] : [] };
      }
      if (text.includes('FROM "Doctor"') && text.includes("regexp_replace")) {
        return { rows: [doctor] };
      }
      if (text.includes('FROM "Doctor" WHERE "id" = $1 AND "status" = true')) {
        return { rows: [doctor] };
      }
      if (text.includes('GROUP BY "booking_date", "booking_time"')) {
        return { rows: [{ booking_date: "2026-12-19", booking_time: "04:00 PM - 06:00 PM", used: 2 }] };
      }
      throw new Error(`Unexpected pool.query: ${text}`);
    });

    const fakeClient = {
      async query(text: string) {
        if (text === "BEGIN" || text === "COMMIT" || text.includes("pg_advisory_xact_lock")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes('FROM "Doctor" WHERE "id" = $1 AND "status" = true FOR SHARE')) {
          return { rows: [doctor] };
        }
        if (text.includes('COUNT(*)::integer AS "used"')) {
          return { rows: [{ used: 2 }] };
        }
        if (text.includes("generate_series")) {
          return { rows: [{ token_number: 3 }] };
        }
        if (text.includes('INSERT INTO "bookings"')) {
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected client.query: ${text}`);
      },
      release() {},
    } as unknown as PoolClient;
    mock.method(pool, "connect", async () => fakeClient);

    const phone = "919876543210";

    // 1. User says Hi -> interactive Welcome buttons
    await processTextMessage(phone, "m1", "Hi");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "button");

    // 2. User taps Book Appointment -> interactive Doctor prompt with Main Menu & Cancel buttons
    await processTextMessage(phone, "m2", "action:book");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "button");

    // 3. User enters doctor phone -> interactive Date list (excludes 2026-12-18 full-day leave)
    await processTextMessage(phone, "m3", "9876500000");
    const dateList = sentPayloads.at(-1)?.interactive as {
      type: string;
      action: { sections: Array<{ rows: Array<{ id: string; title: string }> }> };
    };
    assert.equal(dateList.type, "list");
    const dateIds = dateList.action.sections[0].rows.map((r) => r.id);
    assert.equal(dateIds.includes("date:2026-12-18"), false);
    assert.equal(dateIds.includes("date:2026-12-19"), true);
    assert.equal(dateIds.includes("nav:back"), true);

    // 4. User selects 2026-12-19 -> Time list excludes 10-2 slot leave, shows 4-6 with remaining count
    await processTextMessage(phone, "m4", "date:2026-12-19");
    const timeList = sentPayloads.at(-1)?.interactive as {
      type: string;
      action: { sections: Array<{ rows: Array<{ id: string; description?: string }> }> };
    };
    assert.equal(timeList.type, "list");
    const timeRows = timeList.action.sections[0].rows;
    assert.deepEqual(timeRows.map((r) => r.id), ["time:04:00 PM - 06:00 PM", "nav:back"]);
    assert.match(timeRows[0].description ?? "", /3 appointment slots left/);

    // 5. User selects time -> interactive Name prompt with Change Time / Cancel Booking buttons
    await processTextMessage(phone, "m5", "time:04:00 PM - 06:00 PM");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "button");

    // 5b. Tapping Change Time goes back to time list, then user re-selects time
    await processTextMessage(phone, "m5b", "nav:back");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "list");
    await processTextMessage(phone, "m5c", "time:04:00 PM - 06:00 PM");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "button");

    // 6. User enters patient name -> interactive Age prompt
    await processTextMessage(phone, "m6", "Aarav Nair");
    assert.equal((sentPayloads.at(-1)?.interactive as { type: string }).type, "button");

    // 7. User enters age -> booking confirmed with Book Another / Cancel Booking buttons
    await processTextMessage(phone, "m7", "28");
    const confirm = sentPayloads.at(-1)?.interactive as {
      type: string;
      body: { text: string };
      action: { buttons: Array<{ reply: { id: string; title: string } }> };
    };
    assert.equal(confirm.type, "button");
    assert.match(confirm.body.text, /Booking Confirmed!/);
    assert.match(confirm.body.text, /Token: #3/);
    assert.deepEqual(
      confirm.action.buttons.map((b) => b.reply.id),
      ["action:book", "action:cancel"],
    );
    assert.equal(sessions.size, 0);
  });
});
