import assert from "node:assert/strict";
import { it, mock } from "node:test";
import { once } from "node:events";
import express from "express";
import prisma, { pool } from "../src/config/prisma.js";
import { createAccessToken } from "../src/middleware/auth.js";
import profile from "../src/routes/dr.profile.js";
import register from "../src/routes/dr.register.js";
import { getNextWeekCandidateDates } from "../src/routes/whatsapp.webhook.js";
import { readSchedule, scheduledTime, sessionsForDate, validateSchedule } from "../src/utils/doctor.schedule.js";

const morning = "09:00 AM - 12:00 PM";
const evening = "04:00 PM - 06:00 PM";
const schedule = { Monday: [morning, evening], Tuesday: [morning] };

it("sorts sessions, allows adjacent periods and rejects invalid or overlapping sessions", () => {
  assert.deepEqual(validateSchedule({ Monday: [evening, morning] }).Monday, schedule.Monday);
  assert.equal(validateSchedule({ Monday: [morning, "12:00 PM - 01:00 PM"] }).Monday.length, 2);
  for (const bad of [null, [], { Mon: [morning] }, { Monday: [] }, { Monday: ["bad"] },
    { Monday: [morning, morning] }, { Monday: [morning, "11:00 AM - 01:00 PM"] }]) {
    assert.throws(() => validateSchedule(bad));
  }
});

it("uses the clinic weekday for availability, session leave and legacy rows", () => {
  assert.equal(scheduledTime(schedule, "2027-01-04", evening), evening);
  assert.throws(() => scheduledTime(schedule, "2027-01-05", evening));
  assert.deepEqual(sessionsForDate(schedule, "2027-01-06"), []);
  const legacy = readSchedule({ available_days: "Mon, Tue", consultation_time: [morning, evening] });
  assert.deepEqual(legacy.Tuesday, [morning, evening]);
  assert.deepEqual(getNextWeekCandidateDates(Object.keys(schedule), [
    { date: "2027-01-05", time: morning },
  ], schedule, new Date("2027-01-04T08:00:00Z"), "Asia/Kolkata"), ["2027-01-04", "2027-01-11"]);
});

it("saves the full weekday map in a profile edit and rejects conflicting inputs", async () => {
  process.env.JWT_SECRET = "x".repeat(40);
  Object.assign(prisma.doctor, { findUnique: async () => ({ id: 7 }) });
  const row = { id: 7, leave_dates: [], available_days: ["Monday"], consultation_time: [morning] };
  mock.method(pool, "query", async (sql: string, values: string[]) => {
    if (sql.startsWith("UPDATE")) {
      row.consultation_time = JSON.parse(values[0]);
      row.available_days = JSON.parse(values[1]);
    }
    return { rows: [row] };
  });
  const server = express().use(express.json()).use("/dr", profile, register).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const send = (body: unknown, path = "profile") => fetch('http://127.0.0.1:' + address.port + '/dr/' + path, {
      method: path === "profile" ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + createAccessToken(7, "doctor") },
      body: JSON.stringify(body),
    });
    const response = await send({ schedule });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).doctor.schedule, schedule);
    assert.deepEqual(row.available_days, ["Monday", "Tuesday"]);
    assert.equal((await send({ available_days: ["Tuesday"] })).status, 400);
    assert.equal((await send({ leave_slots: [{ date: "2027-01-05", time: evening }] })).status, 400);
    assert.equal((await send({ schedule, available_days: ["Monday"] }, "register")).status, 400);
  } finally {
    server.close();
    mock.restoreAll();
  }
});
