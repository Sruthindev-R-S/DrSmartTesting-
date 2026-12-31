import { readSchedule, scheduleFields, scheduledTime, sessionsForDate, type Schedule } from "../utils/doctor.schedule.js";
import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import {
  isBookingDateOver,
  isBookingSlotOver,
  parseBookingDate,
} from "./booking.cleanup.js";
import { sendWhatsAppMessage } from "./whatsapp.js";
import {
  applyDoctorLeave,
  doesLeaveMatchBookingTime,
  type DoctorTimeLeave,
  listDoctorLeaveDates,
  listDoctorTimeLeaves,
  parseDoctorLeaves,
  removeDoctorLeave,
  resolveDoctorLeaveTime,
  serializeDoctorLeaves,
} from "../utils/doctor.leave.js";
import { BookingValidationError } from "../utils/time.period.js";

interface DoctorLeaveRow {
  id: number;
  name: string;
  available_days: unknown;
  consultation_time: unknown;
  leave_dates: unknown;
}

interface AffectedBookingRow {
  id: number;
  patient_name: string;
  booking_date: string;
  booking_time: string;
  patient_phone: string;
  booking_type: string;
  token_number: number;
}

export interface DoctorLeaveSummary {
  leave_dates: string[];
  leave_slots: DoctorTimeLeave[];
  schedule: Schedule;
  consultation_time: string[];
  available_days: unknown;
}

export interface SetDoctorLeaveResult {
  scope: "date" | "time_slot";
  date: string;
  cancelled_times: string[];
  cancelled_bookings_count: number;
  leave_dates: string[];
  leave_slots: DoctorTimeLeave[];
}

export interface RemoveDoctorLeaveResult {
  scope: "date" | "time_slot";
  date: string;
  restored_times: string[];
  leave_dates: string[];
  leave_slots: DoctorTimeLeave[];
}

function formatDisplayDate(date: string): string {
  const [year, month, day] = date.split("-");
  return year && month && day ? `${day}/${month}/${year}` : date;
}

function isWhatsAppConfigured(): boolean {
  return Boolean(
    process.env.WHATSAPP_API_VERSION
      && process.env.WHATSAPP_PHONE_NUMBER_ID
      && process.env.WHATSAPP_ACCESS_TOKEN,
  );
}

async function notifyCancelledWhatsAppBookings(
  doctorName: string,
  bookings: AffectedBookingRow[],
): Promise<void> {
  if (!bookings.length || !isWhatsAppConfigured()) return;

  for (const booking of bookings) {
    if (booking.booking_type !== "whatsapp" || !booking.patient_phone) continue;
    const message = [
      `Appointment Cancelled`,
      ``,
      `Sorry ${booking.patient_name}, Dr. ${doctorName} is unavailable on ${formatDisplayDate(booking.booking_date)} (${booking.booking_time}).`,
      `Your booking (Token #${booking.token_number}) has been cancelled.`,
      `Send 'Hi' to book another slot.`,
    ].join("\n");
    try {
      await sendWhatsAppMessage({ to: booking.patient_phone, message });
    } catch (error) {
      console.error(`Failed to notify WhatsApp patient ${booking.patient_phone} of cancellation:`, error);
    }
  }
}

async function lockAndDeleteBookings(
  client: PoolClient,
  doctorId: number,
  date: string,
  cancelledTimes?: string[],
): Promise<AffectedBookingRow[]> {
  const bookingResult = await client.query<AffectedBookingRow>(
    `SELECT "id", "patient_name", "booking_date", "booking_time", "patient_phone", "booking_type", "token_number"
     FROM "bookings"
     WHERE "doctor_id" = $1 AND "booking_date" = $2
     ORDER BY "booking_time", "id"
     FOR UPDATE`,
    [String(doctorId), date],
  );

  const matchingBookings = bookingResult.rows.filter((row) =>
    doesLeaveMatchBookingTime(row.booking_time, cancelledTimes),
  );
  if (!matchingBookings.length) return [];

  const slotKeys = [
    ...new Set(
      matchingBookings.map((row) => `${doctorId}:${row.booking_date}:${row.booking_time.trim()}`),
    ),
  ].sort();

  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext(slot_key))
     FROM unnest($1::text[]) AS slot_key`,
    [slotKeys],
  );

  const bookingIds = matchingBookings.map((row) => row.id);
  await client.query(
    `DELETE FROM "bookings" WHERE "id" = ANY($1::int[])`,
    [bookingIds],
  );

  return matchingBookings;
}

export async function getDoctorLeaveSummary(doctorId: number): Promise<DoctorLeaveSummary | null> {
  const result = await pool.query<DoctorLeaveRow>(
    `SELECT "id", "name", "available_days", "consultation_time", "leave_dates"
     FROM "Doctor" WHERE "id" = $1`,
    [doctorId],
  );
  const doctor = result.rows[0];
  if (!doctor) return null;

  const parsed = parseDoctorLeaves(doctor.leave_dates);
  return {
    leave_dates: listDoctorLeaveDates(parsed),
    leave_slots: listDoctorTimeLeaves(parsed),
    ...scheduleFields(doctor),
  };
}

export async function setDoctorLeave(
  doctorId: number,
  date: string,
  times?: string[],
  cancelBookings = true,
  now = new Date(),
): Promise<SetDoctorLeaveResult | null> {
  parseBookingDate(date);
  if (isBookingDateOver(date, now)) {
    throw new BookingValidationError("Cannot set leave for a past date");
  }

  if (times?.length) {
    for (const time of times) {
      if (isBookingSlotOver(date, time, now)) {
        throw new BookingValidationError("Cannot set leave for a time slot that has already ended");
      }
    }
  }

  const client = await pool.connect();
  let doctorName = "";
  let cancelledBookings: AffectedBookingRow[] = [];
  let resolvedTimes: string[] = [];
  let serializedResult: ReturnType<typeof parseDoctorLeaves>;

  try {
    await client.query("BEGIN");
    const doctorResult = await client.query<DoctorLeaveRow>(
      `SELECT "id", "name", "available_days", "consultation_time", "leave_dates"
       FROM "Doctor" WHERE "id" = $1 FOR UPDATE`,
      [doctorId],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) {
      await client.query("ROLLBACK");
      return null;
    }

    doctorName = doctor.name;
    const schedule = readSchedule(doctor);
    resolvedTimes = (times ?? []).map((time) => scheduledTime(schedule, date, time));

    const currentLeaves = parseDoctorLeaves(doctor.leave_dates);
    serializedResult = applyDoctorLeave(
      currentLeaves,
      date,
      resolvedTimes.length ? resolvedTimes : undefined,
    );

    await client.query(
      `UPDATE "Doctor" SET "leave_dates" = $1::jsonb WHERE "id" = $2`,
      [JSON.stringify(serializeDoctorLeaves(serializedResult)), doctorId],
    );

    if (cancelBookings) {
      cancelledBookings = await lockAndDeleteBookings(
        client,
        doctorId,
        date,
        resolvedTimes.length ? resolvedTimes : undefined,
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  await notifyCancelledWhatsAppBookings(doctorName, cancelledBookings);

  return {
    scope: resolvedTimes.length ? "time_slot" : "date",
    date,
    cancelled_times: resolvedTimes,
    cancelled_bookings_count: cancelledBookings.length,
    leave_dates: listDoctorLeaveDates(serializedResult),
    leave_slots: listDoctorTimeLeaves(serializedResult),
  };
}

export async function cancelDoctorLeave(
  doctorId: number,
  date: string,
  times?: string[],
): Promise<RemoveDoctorLeaveResult | { notFoundDoctor: true } | { notFoundLeave: true }> {
  parseBookingDate(date);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const doctorResult = await client.query<DoctorLeaveRow>(
      `SELECT "id", "name", "available_days", "consultation_time", "leave_dates"
       FROM "Doctor" WHERE "id" = $1 FOR UPDATE`,
      [doctorId],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) {
      await client.query("ROLLBACK");
      return { notFoundDoctor: true };
    }

    const sessions = sessionsForDate(readSchedule(doctor), date);
    const resolvedTimes = (times ?? []).map((time) =>
      resolveDoctorLeaveTime(time, sessions),
    );
    const currentLeaves = parseDoctorLeaves(doctor.leave_dates);
    const { updated, removed } = removeDoctorLeave(
      currentLeaves,
      date,
      resolvedTimes.length ? resolvedTimes : undefined,
      sessions,
    );

    if (!removed) {
      await client.query("COMMIT");
      return { notFoundLeave: true };
    }

    await client.query(
      `UPDATE "Doctor" SET "leave_dates" = $1::jsonb WHERE "id" = $2`,
      [JSON.stringify(serializeDoctorLeaves(updated)), doctorId],
    );
    await client.query("COMMIT");

    return {
      scope: resolvedTimes.length ? "time_slot" : "date",
      date,
      restored_times: resolvedTimes,
      leave_dates: listDoctorLeaveDates(updated),
      leave_slots: listDoctorTimeLeaves(updated),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
