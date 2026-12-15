import { pool } from "../config/prisma.js";
import {
  BookingValidationError,
  parseLegacySingleTimeMinutes,
  parseTimePeriod,
} from "../utils/time.period.js";

const BOOKING_SLOT_DURATION_MINUTES = 30;

function bookingEndMinutes(value: string): number {
  const period = parseTimePeriod(value);
  if (period) return period.endMinutes;

  const legacyStart = parseLegacySingleTimeMinutes(value);
  if (legacyStart !== null) return legacyStart + BOOKING_SLOT_DURATION_MINUTES;

  throw new BookingValidationError(
    "Booking time must use a time period such as 12 - 2 or 10:00 AM - 02:00 PM",
  );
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
    throw new BookingValidationError("Booking date must use YYYY-MM-DD format");
  }
  const parsedDate = new Date(`${bookingDate}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== bookingDate) {
    throw new BookingValidationError("Invalid booking date");
  }
  if (Number.isNaN(now.getTime())) throw new Error("Invalid current time");

  const endMinutes = bookingEndMinutes(bookingTime);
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
  const normalizedBookingTime = bookingTime.trim();
  if (!isBookingSlotOver(bookingDate, normalizedBookingTime, now)) {
    throw new Error("Booking slot has not ended yet");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const slotKey = `${doctorId}:${bookingDate}:${normalizedBookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);
    const result = await client.query(
      `DELETE FROM "bookings"
       WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
      [String(doctorId), bookingDate, normalizedBookingTime],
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