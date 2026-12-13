import { pool } from "../config/prisma.js";

const BOOKING_SLOT_DURATION_MINUTES = 30;

function parseBookingTime(value: string): number {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) throw new Error("Booking time must use a format such as 10:00 AM");

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 1 || hour > 12 || minute > 59) throw new Error("Invalid booking time");

  const hour24 = (hour % 12) + (match[3].toUpperCase() === "PM" ? 12 : 0);
  return hour24 * 60 + minute;
}

function localDateAndMinutes(now: Date, timeZone: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

export function isBookingSlotOver(
  bookingDate: string,
  bookingTime: string,
  now = new Date(),
  timeZone = process.env.BOOKING_TIME_ZONE || "Asia/Kolkata",
): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) {
    throw new Error("Booking date must use YYYY-MM-DD format");
  }
  const parsedDate = new Date(`${bookingDate}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== bookingDate) {
    throw new Error("Invalid booking date");
  }
  if (Number.isNaN(now.getTime())) throw new Error("Invalid current time");

  const startMinutes = parseBookingTime(bookingTime);
  const endMinutes = startMinutes + BOOKING_SLOT_DURATION_MINUTES;
  const endDate = endMinutes >= 24 * 60
    ? new Date(parsedDate.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : bookingDate;
  const endMinuteOfDay = endMinutes % (24 * 60);
  const current = localDateAndMinutes(now, timeZone);

  return current.date > endDate || (current.date === endDate && current.minutes >= endMinuteOfDay);
}

export async function cleanupCompletedBookingSlot(
  doctorId: number,
  bookingDate: string,
  bookingTime: string,
  now = new Date(),
): Promise<number> {
  if (!Number.isSafeInteger(doctorId) || doctorId < 1) throw new Error("Invalid doctor ID");
  if (!isBookingSlotOver(bookingDate, bookingTime, now)) {
    throw new Error("Booking slot has not ended yet");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const slotKey = `${doctorId}:${bookingDate}:${bookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);
    const result = await client.query(
      `DELETE FROM "bookings"
       WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
      [String(doctorId), bookingDate, bookingTime],
    );
    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}