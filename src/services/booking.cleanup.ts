import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import {
  BookingValidationError,
  parseBookingTimeRange,
} from "../utils/time.period.js";

const BOOKING_SLOT_DURATION_MINUTES = 30;
export const DEFAULT_BOOKING_TIME_ZONE = "Asia/Kolkata";
const EXPIRED_DATE_LOCK_KEY = "bookings-cleanup:expired-date";
const EXPIRED_SLOT_BATCH_SIZE = 100;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

interface ExpiredBookingSlotRow {
  doctor_id: string;
  booking_date: string;
  booking_time: string;
}

function bookingEndMinutes(value: string): number {
  const range = parseBookingTimeRange(value, BOOKING_SLOT_DURATION_MINUTES);
  if (range) return range.endMinutes;

  throw new BookingValidationError(
    "Booking time must use a time period such as 12 - 2 or 10:00 AM - 02:00 PM",
  );
}

export function parseBookingDate(bookingDate: string): Date {
  if (!ISO_DATE_REGEX.test(bookingDate)) {
    throw new BookingValidationError("Booking date must use YYYY-MM-DD format");
  }
  const parsedDate = new Date(`${bookingDate}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== bookingDate) {
    throw new BookingValidationError("Invalid booking date");
  }
  return parsedDate;
}

export function isValidIsoDate(value: string): boolean {
  try {
    parseBookingDate(value);
    return true;
  } catch {
    return false;
  }
}

let cachedClock: { timeZone: string; formatter: Intl.DateTimeFormat } | undefined;

function clinicClock(timeZone: string): Intl.DateTimeFormat {
  if (cachedClock?.timeZone === timeZone) return cachedClock.formatter;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  cachedClock = { timeZone, formatter };
  return formatter;
}

export function localDateAndMinutes(now: Date, timeZone: string): { date: string; minutes: number } {
  if (Number.isNaN(now.getTime())) throw new Error("Invalid current time");

  const parts = clinicClock(timeZone).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

async function withClientTransaction<T>(
  client: PoolClient,
  operation: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await operation();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * Returns true when the booking date (YYYY-MM-DD) is strictly before today's local date.
 */
export function isBookingDateOver(
  bookingDate: string,
  now = new Date(),
  timeZone = process.env.BOOKING_TIME_ZONE || DEFAULT_BOOKING_TIME_ZONE,
): boolean {
  parseBookingDate(bookingDate);
  const current = localDateAndMinutes(now, timeZone);
  return current.date > bookingDate;
}

/**
 * Returns true once the booking's consultation period (or legacy 30-minute window) has ended.
 */
export function isBookingSlotOver(
  bookingDate: string,
  bookingTime: string,
  now = new Date(),
  timeZone = process.env.BOOKING_TIME_ZONE || DEFAULT_BOOKING_TIME_ZONE,
): boolean {
  const parsedDate = parseBookingDate(bookingDate);
  const current = localDateAndMinutes(now, timeZone);

  const endMinutes = bookingEndMinutes(bookingTime);
  const endDate = endMinutes >= 24 * 60
    ? new Date(parsedDate.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : bookingDate;
  const endMinuteOfDay = endMinutes % (24 * 60);

  return current.date > endDate || (current.date === endDate && current.minutes >= endMinuteOfDay);
}

/**
 * Deletes bookings for one completed doctor/date/time slot after its consultation period ends.
 */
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
    return await withClientTransaction(client, async () => {
      const slotKey = `${doctorId}:${bookingDate}:${normalizedBookingTime}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);
      const result = await client.query(
        `DELETE FROM "bookings"
         WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
        [String(doctorId), bookingDate, normalizedBookingTime],
      );
      return result.rowCount ?? 0;
    });
  } finally {
    client.release();
  }
}

async function deleteExpiredSlotBatch(
  client: PoolClient,
  batch: ExpiredBookingSlotRow[],
): Promise<number> {
  const doctorIds = batch.map((slot) => slot.doctor_id);
  const bookingDates = batch.map((slot) => slot.booking_date);
  const bookingTimes = batch.map((slot) => slot.booking_time);
  const slotKeys = [
    ...new Set(
      batch.map((slot) => `${slot.doctor_id}:${slot.booking_date}:${slot.booking_time.trim()}`),
    ),
  ].sort();

  return withClientTransaction(client, async () => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [EXPIRED_DATE_LOCK_KEY]);
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext(slot_key))
       FROM unnest($1::text[]) AS slot_key`,
      [slotKeys],
    );

    const result = await client.query(
      `DELETE FROM "bookings" AS b
       USING unnest($1::text[], $2::text[], $3::text[]) AS target(doctor_id, booking_date, booking_time)
       WHERE b."doctor_id" = target.doctor_id
         AND b."booking_date" = target.booking_date
         AND b."booking_time" = target.booking_time`,
      [doctorIds, bookingDates, bookingTimes],
    );

    return result.rowCount ?? 0;
  });
}

/**
 * Deletes all bookings whose booking_date (YYYY-MM-DD) has already passed in the clinic timezone.
 */
export async function deleteExpiredBookings(
  now = new Date(),
  timeZone = process.env.BOOKING_TIME_ZONE || DEFAULT_BOOKING_TIME_ZONE,
): Promise<number> {
  const { date: currentDate, minutes } = localDateAndMinutes(now, timeZone);
  const yesterday = new Date(Date.parse(currentDate) - 86_400_000).toISOString().slice(0, 10);
  const client = await pool.connect();

  try {
    const candidates = await client.query<ExpiredBookingSlotRow>(
      `SELECT DISTINCT "doctor_id", "booking_date", "booking_time"
       FROM "bookings"
       WHERE "booking_date" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         AND "booking_date" < $1
       ORDER BY "doctor_id", "booking_date", "booking_time"`,
      [currentDate],
    );

    const expiredSlots = candidates.rows.filter(({ booking_date, booking_time }) => {
      if (booking_date >= currentDate || !isValidIsoDate(booking_date)) return false;
      // Legacy 30-minute appointments can continue into the next calendar day.
      if (booking_date !== yesterday || minutes >= BOOKING_SLOT_DURATION_MINUTES) return true;
      const range = parseBookingTimeRange(booking_time, BOOKING_SLOT_DURATION_MINUTES);
      return !range || range.endMinutes <= 24 * 60 + minutes;
    });
    if (!expiredSlots.length) return 0;

    let deletedCount = 0;
    for (let index = 0; index < expiredSlots.length; index += EXPIRED_SLOT_BATCH_SIZE) {
      const batch = expiredSlots.slice(index, index + EXPIRED_SLOT_BATCH_SIZE);
      deletedCount += await deleteExpiredSlotBatch(client, batch);
    }
    return deletedCount;
  } finally {
    client.release();
  }
}
