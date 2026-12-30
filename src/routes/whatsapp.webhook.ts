import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response, Router } from "express";
import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import {
  DEFAULT_BOOKING_TIME_ZONE,
  isBookingSlotOver,
  localDateAndMinutes,
} from "../services/booking.cleanup.js";
import {
  sendWhatsAppButtonsMessage,
  sendWhatsAppListMessage,
  sendWhatsAppMessage,
  type WhatsAppReplyButton,
} from "../services/whatsapp.js";
import { isSlotOnLeave, parseDoctorLeaves } from "../utils/doctor.leave.js";
import {
  BookingValidationError,
  formatWhatsAppPeriodTitle,
  parseConsultationTimes,
  parseTimePeriod,
  requireTimePeriod,
} from "../utils/time.period.js";

const router = Router();
export const CONVERSATION_TTL_MINUTES = 10;
export const NEXT_WEEK_LOOKAHEAD_DAYS = 7;
const MAX_BOOKING_CAPACITY = 2_147_483_647;
export const SESSION_TIMEOUT_MESSAGE =
  "Your booking session has timed out after 10 minutes of inactivity. Send 'Hi' to start a new booking or /cancel to cancel an existing booking.";

const GREETING_COMMANDS = new Set(["hi", "hello", "hey", "start", "restart", "menu", "/start", "/menu"]);

type BookingStep = "menu" | "doctor" | "date" | "time" | "patient_name" | "patient_age" | "cancel_select";

interface BookingState {
  doctorId?: number;
  doctorName?: string;
  availableDates?: string[];
  availableTimes?: string[];
  timePageOffset?: number;
  cancelPageOffset?: number;
  consultationTime?: string;
  consultationTimes?: string[];
  bookingDate?: string;
  bookingTime?: string;
  patientName?: string;
}

interface DoctorScheduleRow {
  id: number;
  name: string;
  available_days: unknown;
  consultation_time: unknown;
  leave_dates: unknown;
  count: number;
}

interface SlotRemaining {
  period: string;
  remaining: number;
}

type WhatsAppWebhookBody = {
  entry?: Array<{
    changes?: Array<{
      value?: {
        statuses?: Array<{
          status?: string;
          recipient_id?: string;
          errors?: unknown[];
        }>;
        messages?: Array<{
          id?: string;
          from?: string;
          type?: string;
          text?: { body?: string };
          interactive?: {
            type?: string;
            list_reply?: { id?: string; title?: string };
            button_reply?: { id?: string; title?: string };
          };
        }>;
      };
    }>;
  }>;
};

function clinicTimeZone(): string {
  return process.env.BOOKING_TIME_ZONE || DEFAULT_BOOKING_TIME_ZONE;
}

function addDaysIso(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function parseAvailableDays(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return [];

  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    return value.split(",").map((day) => day.trim()).filter(Boolean);
  }

  return [];
}

function createTimeSlots(consultationTimes: string[]): string[] {
  const slotsBySpan = new Map<string, { period: string; startMinutes: number; endMinutes: number }>();
  for (const consultationTime of consultationTimes) {
    const parsed = parseTimePeriod(consultationTime);
    if (!parsed) continue;
    const spanKey = `${parsed.startMinutes}:${parsed.endMinutes}`;
    if (!slotsBySpan.has(spanKey)) slotsBySpan.set(spanKey, parsed);
  }
  return [...slotsBySpan.values()]
    .sort((left, right) => left.startMinutes - right.startMinutes || left.endMinutes - right.endMinutes)
    .map((slot) => slot.period);
}

/**
 * Returns candidate booking dates within the next 7 days only, excluding full-day leaves and ended slots.
 */
export function getNextWeekCandidateDates(
  days: string[],
  leaveData: unknown = [],
  consultationTimes: string[] = [],
  now = new Date(),
  timeZone = clinicTimeZone(),
): string[] {
  const dayNumbers = new Set(
    days
      .map((day) => day.trim().slice(0, 3).toLowerCase())
      .map((day) => ({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 })[day])
      .filter((day): day is number => day !== undefined),
  );
  const leaves = parseDoctorLeaves(leaveData);
  const slots = createTimeSlots(consultationTimes);
  const { date: todayIso } = localDateAndMinutes(now, timeZone);
  const dates: string[] = [];

  for (let offset = 0; offset <= NEXT_WEEK_LOOKAHEAD_DAYS; offset += 1) {
    const isoDate = addDaysIso(todayIso, offset);
    const weekday = new Date(`${isoDate}T00:00:00.000Z`).getUTCDay();
    if (!dayNumbers.has(weekday) || leaves.fullDates.has(isoDate)) continue;

    if (slots.length) {
      const hasOpenSlot = slots.some(
        (slot) => !isSlotOnLeave(leaves, isoDate, slot) && !isBookingSlotOver(isoDate, slot, now, timeZone),
      );
      if (!hasOpenSlot) continue;
    }

    dates.push(isoDate);
  }

  return dates;
}

function displayDate(date: string): string {
  const [year, month, day] = date.split("-");
  if (!year || !month || !day) return date;
  return `${day}/${month}/${year}`;
}

function formatWhatsAppDateTitle(date: string, todayIso: string, tomorrowIso: string): string {
  const formatted = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00.000Z`));

  if (date === todayIso) {
    return `Today (${formatted.replace(/^[^,]+,\s*/, "")})`.slice(0, 24);
  }
  if (date === tomorrowIso) {
    return `Tomorrow (${formatted.replace(/^[^,]+,\s*/, "")})`.slice(0, 24);
  }
  return formatted.slice(0, 24);
}

async function getOpenSlotsByDate(
  doctor: DoctorScheduleRow,
  dates: string[],
  now = new Date(),
  timeZone = clinicTimeZone(),
): Promise<Map<string, SlotRemaining[]>> {
  const openByDate = new Map<string, SlotRemaining[]>();
  if (!dates.length) return openByDate;

  const consultationSlots = createTimeSlots(parseConsultationTimes(doctor.consultation_time));
  if (!consultationSlots.length) return openByDate;

  const leaves = parseDoctorLeaves(doctor.leave_dates);
  const capacity = Math.min(doctor.count, MAX_BOOKING_CAPACITY);
  const usageResult = await pool.query<{ booking_date: string; booking_time: string; used: number }>(
    `SELECT "booking_date", "booking_time", COUNT(*)::integer AS "used"
     FROM "bookings"
     WHERE "doctor_id" = $1 AND "booking_date" = ANY($2::text[])
     GROUP BY "booking_date", "booking_time"`,
    [String(doctor.id), dates],
  );

  const usedMap = new Map<string, number>();
  for (const row of usageResult.rows) {
    usedMap.set(`${row.booking_date}:${row.booking_time}`, row.used);
  }

  for (const date of dates) {
    const openSlots: SlotRemaining[] = [];
    for (const slot of consultationSlots) {
      if (isSlotOnLeave(leaves, date, slot) || isBookingSlotOver(date, slot, now, timeZone)) {
        continue;
      }
      const used = usedMap.get(`${date}:${slot}`) ?? 0;
      const remaining = capacity - used;
      if (remaining > 0) {
        openSlots.push({ period: slot, remaining });
      }
    }
    if (openSlots.length) {
      openByDate.set(date, openSlots);
    }
  }

  return openByDate;
}

async function saveConversation(
  phoneNumber: string,
  step: BookingStep,
  state: BookingState,
): Promise<void> {
  await pool.query(
    `INSERT INTO "whatsapp_conversations" ("phone_number", "step", "state", "updated_at")
     VALUES ($1, $2, $3::jsonb, CURRENT_TIMESTAMP)
     ON CONFLICT ("phone_number") DO UPDATE
     SET "step" = EXCLUDED."step", "state" = EXCLUDED."state", "updated_at" = CURRENT_TIMESTAMP`,
    [phoneNumber, step, JSON.stringify(state)],
  );
}

async function loadConversation(phoneNumber: string): Promise<{ step: BookingStep; state: BookingState } | null> {
  const result = await pool.query<{ step: BookingStep; state: BookingState }>(
    `SELECT "step", "state" FROM "whatsapp_conversations"
     WHERE "phone_number" = $1 AND "updated_at" > CURRENT_TIMESTAMP - ($2 * INTERVAL '1 minute')`,
    [phoneNumber, CONVERSATION_TTL_MINUTES],
  );
  return result.rows[0] ?? null;
}

async function expireConversationForPhone(phoneNumber: string): Promise<boolean> {
  const result = await pool.query<{ phone_number: string }>(
    `DELETE FROM "whatsapp_conversations"
     WHERE "phone_number" = $1
       AND "updated_at" <= CURRENT_TIMESTAMP - ($2 * INTERVAL '1 minute')
     RETURNING "phone_number"`,
    [phoneNumber, CONVERSATION_TTL_MINUTES],
  );
  return result.rows.length > 0;
}

export async function expireTimedOutWhatsAppSessions(): Promise<number> {
  const result = await pool.query<{ phone_number: string }>(
    `DELETE FROM "whatsapp_conversations"
     WHERE "updated_at" <= CURRENT_TIMESTAMP - ($1 * INTERVAL '1 minute')
     RETURNING "phone_number"`,
    [CONVERSATION_TTL_MINUTES],
  );

  for (const row of result.rows) {
    try {
      await sendReply(row.phone_number, SESSION_TIMEOUT_MESSAGE);
    } catch (error) {
      console.error(`Failed to send WhatsApp session timeout message to ${row.phone_number}:`, error);
    }
  }

  return result.rowCount ?? result.rows.length;
}

export function startWhatsAppSessionTimeoutWatcher(intervalMs = 30_000): NodeJS.Timeout {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void expireTimedOutWhatsAppSessions()
      .catch((error: unknown) => {
        console.error("WhatsApp session timeout check failed:", error);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return timer;
}

async function sendReply(to: string, message: string): Promise<void> {
  await sendWhatsAppMessage({ to, message });
}

async function sendButtons(to: string, message: string, buttons: WhatsAppReplyButton[]): Promise<void> {
  await sendWhatsAppButtonsMessage({ to, message, buttons });
}

async function sendMainMenu(to: string, notice?: string): Promise<void> {
  const prefix = notice ? `${notice}\n\n` : "";
  await sendButtons(
    to,
    `${prefix}Welcome to DrSmart!\nTap an option below, or reply directly with your doctor's phone number.`,
    [
      { id: "action:book", title: "Book Appointment" },
      { id: "action:cancel", title: "Cancel Booking" },
    ],
  );
}

async function sendDoctorPrompt(to: string, notice?: string): Promise<void> {
  const prefix = notice ? `${notice}\n\n` : "";
  await sendButtons(
    to,
    `${prefix}Enter the doctor's phone number (for example, 9876543210).`,
    [
      { id: "action:menu", title: "Main Menu" },
      { id: "action:cancel", title: "Cancel Booking" },
    ],
  );
}

async function sendDateOptions(
  to: string,
  doctorName: string,
  dates: string[],
  openSlotCounts?: Map<string, number>,
  notice?: string,
): Promise<void> {
  const todayIso = localDateAndMinutes(new Date(), clinicTimeZone()).date;
  const tomorrowIso = addDaysIso(todayIso, 1);

  const rows = dates.slice(0, 9).map((date) => {
    const count = openSlotCounts?.get(date);
    const countLabel = count !== undefined ? ` • ${count} slot${count === 1 ? "" : "s"}` : "";
    return {
      id: `date:${date}`,
      title: formatWhatsAppDateTitle(date, todayIso, tomorrowIso),
      description: `${displayDate(date)}${countLabel}`.slice(0, 72),
    };
  });
  rows.push({
    id: "nav:back",
    title: "Change Doctor",
    description: "Search another doctor",
  });

  const prefix = notice ? `${notice}\n\n` : "";
  await sendWhatsAppListMessage({
    to,
    message: `${prefix}Dr. ${doctorName}\nChoose an available date in the next week:`,
    buttonLabel: "Choose Date",
    sectionTitle: "Next 7 Days",
    rows,
  });
}

async function sendTimeOptions(
  to: string,
  state: BookingState,
  pageOffset = 0,
  slotDetails?: SlotRemaining[],
  notice?: string,
): Promise<void> {
  const times = state.availableTimes ?? [];
  const pageSize = 7;
  const remainingLookup = new Map(slotDetails?.map((slot) => [slot.period, slot.remaining]) ?? []);
  const rows: Array<{ id: string; title: string; description?: string }> = times
    .slice(pageOffset, pageOffset + pageSize)
    .map((time) => {
      const remaining = remainingLookup.get(time);
      return {
        id: `time:${time}`,
        title: formatWhatsAppPeriodTitle(time),
        description: remaining !== undefined
          ? `${remaining} appointment slot${remaining === 1 ? "" : "s"} left`.slice(0, 72)
          : undefined,
      };
    });

  if (pageOffset > 0) {
    rows.push({ id: `time-page:${Math.max(0, pageOffset - pageSize)}`, title: "Previous periods" });
  }
  if (pageOffset + pageSize < times.length) {
    rows.push({ id: `time-page:${pageOffset + pageSize}`, title: "More periods" });
  }
  rows.push({
    id: "nav:back",
    title: "Change Date",
    description: "Choose another date",
  });

  const prefix = notice ? `${notice}\n\n` : "";
  await sendWhatsAppListMessage({
    to,
    message: `${prefix}Date: ${state.bookingDate ? displayDate(state.bookingDate) : "Selected date"}\nChoose a consultation period:`,
    buttonLabel: "Choose Time",
    sectionTitle: "Available Periods",
    rows,
  });
}

async function sendPatientNamePrompt(to: string, state: BookingState, notice?: string): Promise<void> {
  const prefix = notice ? `${notice}\n\n` : "";
  await sendButtons(
    to,
    `${prefix}Date: ${state.bookingDate ? displayDate(state.bookingDate) : ""}\nTime: ${state.bookingTime ?? ""}\n\nEnter the patient's full name:`,
    [
      { id: "nav:back", title: "Change Time" },
      { id: "action:cancel", title: "Cancel Booking" },
    ],
  );
}

async function sendPatientAgePrompt(to: string, state: BookingState, notice?: string): Promise<void> {
  const prefix = notice ? `${notice}\n\n` : "";
  await sendButtons(
    to,
    `${prefix}Patient: ${state.patientName ?? ""}\n\nEnter the patient's age (1–120):`,
    [
      { id: "nav:back", title: "Edit Name" },
      { id: "action:cancel", title: "Cancel Booking" },
    ],
  );
}

interface CancellationBooking {
  id: number;
  booking_date: string;
  booking_time: string;
  doctor_name: string;
  token_number: number;
}

async function sendCancellationOptions(
  phoneNumber: string,
  pageOffset = 0,
  notice = "Select a booking to cancel, or tap Done.",
): Promise<void> {
  const result = await pool.query<CancellationBooking>(
    `SELECT "id", "booking_date", "booking_time", "doctor_name", "token_number"
     FROM "bookings"
     WHERE "patient_phone" = $1
     ORDER BY "booking_date", "booking_time", "id"`,
    [phoneNumber],
  );

  if (!result.rows.length) {
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendButtons(
      phoneNumber,
      "You have no active bookings to cancel.",
      [
        { id: "action:book", title: "Book Appointment" },
        { id: "action:menu", title: "Main Menu" },
      ],
    );
    return;
  }

  const pageSize = 7;
  const maxOffset = Math.floor((result.rows.length - 1) / pageSize) * pageSize;
  const safeOffset = Math.min(Math.max(0, pageOffset), maxOffset);
  const pageRows = result.rows.slice(safeOffset, safeOffset + pageSize).map((booking) => ({
    id: `cancel-booking:${booking.id}`,
    title: `#${booking.id} ${displayDate(booking.booking_date)}`.slice(0, 24),
    description: `${booking.doctor_name} (${booking.booking_time}, token ${booking.token_number})`.slice(0, 72),
  }));

  const rows: Array<{ id: string; title: string; description?: string }> = [...pageRows];
  if (safeOffset > 0) {
    rows.push({ id: `cancel-page:${safeOffset - pageSize}`, title: "Previous bookings" });
  }
  if (safeOffset + pageSize < result.rows.length) {
    rows.push({ id: `cancel-page:${safeOffset + pageSize}`, title: "More bookings" });
  }
  rows.push({ id: "cancel-done", title: "Done" });

  await saveConversation(phoneNumber, "cancel_select", { cancelPageOffset: safeOffset });
  await sendWhatsAppListMessage({
    to: phoneNumber,
    message: `${notice} (${result.rows.length} total)`,
    buttonLabel: "Manage Bookings",
    sectionTitle: "Your Bookings",
    rows,
  });
}

async function handleCancellationSelection(
  phoneNumber: string,
  selection: string,
): Promise<void> {
  if (selection === "cancel-done") {
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendButtons(
      phoneNumber,
      "Done. Your remaining bookings were not changed.",
      [
        { id: "action:book", title: "Book Appointment" },
        { id: "action:menu", title: "Main Menu" },
      ],
    );
    return;
  }

  if (selection.startsWith("cancel-page:")) {
    const offset = Number(selection.slice("cancel-page:".length));
    if (!Number.isSafeInteger(offset) || offset < 0) {
      await sendCancellationOptions(phoneNumber, 0, "Invalid page selection. Select a booking below.");
      return;
    }
    await sendCancellationOptions(phoneNumber, offset);
    return;
  }

  const bookingId = Number(selection.slice("cancel-booking:".length));
  if (!selection.startsWith("cancel-booking:") || !Number.isSafeInteger(bookingId) || bookingId < 1) {
    await sendCancellationOptions(phoneNumber, 0, "Please choose a booking from the list.");
    return;
  }

  const client: PoolClient = await pool.connect();
  let deleted: { rows: CancellationBooking[]; rowCount: number | null };
  try {
    await client.query("BEGIN");
    const bookingResult = await client.query<CancellationBooking & { doctor_id: string }>(
      `SELECT "id", "doctor_id", "booking_date", "booking_time", "doctor_name", "token_number"
       FROM "bookings" WHERE "id" = $1 AND "patient_phone" = $2 FOR UPDATE`,
      [bookingId, phoneNumber],
    );

    if (!bookingResult.rows[0]) {
      await client.query("COMMIT");
      deleted = { rows: [], rowCount: 0 };
    } else {
      const booking = bookingResult.rows[0];
      const slotKey = `${booking.doctor_id}:${booking.booking_date}:${booking.booking_time}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);
      deleted = await client.query<CancellationBooking>(
        `DELETE FROM "bookings"
         WHERE "id" = $1 AND "patient_phone" = $2
         RETURNING "id", "booking_date", "booking_time", "doctor_name", "token_number"`,
        [bookingId, phoneNumber],
      );
      await client.query("COMMIT");
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  if (!deleted.rowCount) {
    await sendCancellationOptions(phoneNumber, 0, "That booking is no longer available to cancel.");
    return;
  }

  const booking = deleted.rows[0];
  await sendCancellationOptions(
    phoneNumber,
    0,
    `Cancelled booking #${booking.id} for Dr. ${booking.doctor_name} on ${displayDate(booking.booking_date)} (${booking.booking_time}).`,
  );
}

async function createBooking(
  state: BookingState,
  patientPhone: string,
  patientAge: number,
  messageId: string | undefined,
): Promise<{ tokenNumber: number; remaining: number }> {
  if (!state.doctorId || !state.doctorName || !state.bookingDate || !state.bookingTime || !state.patientName) {
    throw new Error("Booking conversation is missing required state");
  }
  const { period: bookingTime } = requireTimePeriod(state.bookingTime);
  if (isBookingSlotOver(state.bookingDate, bookingTime)) throw new Error("SLOT_PASSED");

  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const doctorResult = await client.query<{ count: number; name: string; leave_dates: unknown }>(
      'SELECT "count", "name", "leave_dates" FROM "Doctor" WHERE "id" = $1 AND "status" = true FOR SHARE',
      [state.doctorId],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) throw new Error("DOCTOR_NOT_FOUND");

    const leaves = parseDoctorLeaves(doctor.leave_dates);
    if (isSlotOnLeave(leaves, state.bookingDate, bookingTime)) {
      throw new Error("SLOT_ON_LEAVE");
    }

    const slotKey = `${state.doctorId}:${state.bookingDate}:${bookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);

    const usageResult = await client.query<{ used: number }>(
      `SELECT COUNT(*)::integer AS "used"
       FROM "bookings"
       WHERE "doctor_id" = $1 AND "booking_date" = $2 AND "booking_time" = $3`,
      [String(state.doctorId), state.bookingDate, bookingTime],
    );
    const used = usageResult.rows[0]?.used ?? 0;
    const capacity = Math.min(doctor.count, MAX_BOOKING_CAPACITY);
    if (used >= capacity) throw new Error("SLOT_FULL");

    const tokenResult = await client.query<{ token_number: number }>(
      `SELECT slot.token_number::integer AS "token_number"
       FROM generate_series(1, $4::integer) AS slot(token_number)
       WHERE NOT EXISTS (
         SELECT 1 FROM "bookings" AS existing
         WHERE existing."doctor_id" = $1
           AND existing."booking_date" = $2
           AND existing."booking_time" = $3
           AND existing."token_number" = slot.token_number
       )
       ORDER BY slot.token_number
       LIMIT 1`,
      [String(state.doctorId), state.bookingDate, bookingTime, used + 1],
    );
    const tokenNumber = tokenResult.rows[0]?.token_number;
    if (!tokenNumber) throw new Error("SLOT_FULL");

    await client.query(
      `INSERT INTO "bookings" (
        "patient_name", "booking_type", "doctor_name", "booking_date", "patient_age",
        "booking_time", "patient_phone", "doctor_id", "token_number", "status", "whatsapp_message_id"
      ) VALUES ($1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8, false, $9)
      ON CONFLICT ("whatsapp_message_id") DO NOTHING`,
      [state.patientName, doctor.name, state.bookingDate, patientAge, bookingTime,
        patientPhone, String(state.doctorId), tokenNumber, messageId ?? null],
    );

    await client.query("COMMIT");
    return { tokenNumber, remaining: capacity - used - 1 };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function loadDoctorById(doctorId: number): Promise<DoctorScheduleRow | null> {
  const result = await pool.query<DoctorScheduleRow>(
    `SELECT "id", "name", "available_days", "consultation_time", "leave_dates", "count"
     FROM "Doctor" WHERE "id" = $1 AND "status" = true LIMIT 1`,
    [doctorId],
  );
  return result.rows[0] ?? null;
}

async function showDoctorDates(
  phoneNumber: string,
  doctor: DoctorScheduleRow,
  notice?: string,
): Promise<boolean> {
  const consultationTimes = parseConsultationTimes(doctor.consultation_time);
  const candidateDates = getNextWeekCandidateDates(
    parseAvailableDays(doctor.available_days),
    doctor.leave_dates,
    consultationTimes,
  );
  const openByDate = await getOpenSlotsByDate(doctor, candidateDates);
  const availableDates = candidateDates.filter((date) => (openByDate.get(date)?.length ?? 0) > 0);

  if (!availableDates.length) {
    await saveConversation(phoneNumber, "doctor", {});
    const message = notice
      ? `${notice}\n\nDr. ${doctor.name} has no available slots in the next week. Enter another doctor's phone number.`
      : `Dr. ${doctor.name} has no available slots in the next week. Enter another doctor's phone number.`;
    await sendButtons(phoneNumber, message, [
      { id: "action:menu", title: "Main Menu" },
      { id: "action:cancel", title: "Cancel Booking" },
    ]);
    return false;
  }

  const slotCounts = new Map(
    availableDates.map((date) => [date, openByDate.get(date)?.length ?? 0]),
  );
  const nextState: BookingState = {
    doctorId: doctor.id,
    doctorName: doctor.name,
    availableDates,
    consultationTime: consultationTimes.join(", "),
    consultationTimes,
  };
  await saveConversation(phoneNumber, "date", nextState);
  await sendDateOptions(phoneNumber, doctor.name, availableDates, slotCounts, notice);
  return true;
}

async function handleDoctorLookup(phoneNumber: string, normalizedText: string): Promise<void> {
  const doctorPhone = normalizedText.replace(/\D/g, "");
  if (!/^[+\d\s()-]+$/.test(normalizedText) || doctorPhone.length < 7 || doctorPhone.length > 15) {
    await sendDoctorPrompt(phoneNumber, "That phone number looks invalid.");
    return;
  }

  const phoneCandidates = [doctorPhone];
  if (doctorPhone.startsWith("91") && doctorPhone.length === 12) {
    phoneCandidates.push(doctorPhone.slice(2));
  } else if (doctorPhone.length === 10) {
    phoneCandidates.push(`91${doctorPhone}`);
  }

  const result = await pool.query<DoctorScheduleRow>(
    `SELECT "id", "name", "available_days", "consultation_time", "leave_dates", "count"
     FROM "Doctor"
     WHERE "status" = true AND regexp_replace("phone_number", '[^0-9]', '', 'g') = ANY($1::text[])
     LIMIT 1`,
    [phoneCandidates],
  );
  const doctor = result.rows[0];
  if (!doctor) {
    await sendDoctorPrompt(phoneNumber, "No doctor was found with that phone number.");
    return;
  }

  await showDoctorDates(phoneNumber, doctor);
}

async function showTimesForSelectedDate(
  phoneNumber: string,
  state: BookingState,
  selectedDate: string,
  notice?: string,
): Promise<boolean> {
  if (!state.doctorId) {
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber);
    return false;
  }

  const doctor = await loadDoctorById(state.doctorId);
  if (!doctor) {
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber, "That doctor is no longer available.");
    return false;
  }

  const openByDate = await getOpenSlotsByDate(doctor, [selectedDate]);
  const openSlots = openByDate.get(selectedDate) ?? [];

  if (!openSlots.length) {
    await showDoctorDates(
      phoneNumber,
      doctor,
      notice ?? `No slots are left on ${displayDate(selectedDate)}. Please pick another date.`,
    );
    return false;
  }

  const nextState: BookingState = {
    ...state,
    doctorName: doctor.name,
    consultationTimes: parseConsultationTimes(doctor.consultation_time),
    bookingDate: selectedDate,
    availableTimes: openSlots.map((slot) => slot.period),
    timePageOffset: 0,
    bookingTime: undefined,
    patientName: undefined,
  };
  await saveConversation(phoneNumber, "time", nextState);
  await sendTimeOptions(phoneNumber, nextState, 0, openSlots, notice);
  return true;
}

async function handleBackCommand(
  phoneNumber: string,
  step: BookingStep,
  state: BookingState,
): Promise<void> {
  if (step === "cancel_select") {
    await sendCancellationOptions(phoneNumber, state.cancelPageOffset ?? 0);
    return;
  }

  if (step === "menu") {
    await sendMainMenu(phoneNumber);
    return;
  }

  if (step === "doctor") {
    await saveConversation(phoneNumber, "menu", {});
    await sendMainMenu(phoneNumber);
    return;
  }

  if (step === "date") {
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber);
    return;
  }

  if (step === "time") {
    if (state.doctorId) {
      const doctor = await loadDoctorById(state.doctorId);
      if (doctor) {
        await showDoctorDates(phoneNumber, doctor);
        return;
      }
    }
    if (state.doctorName && state.availableDates?.length) {
      const dateState: BookingState = {
        doctorId: state.doctorId,
        doctorName: state.doctorName,
        availableDates: state.availableDates,
        consultationTime: state.consultationTime,
        consultationTimes: state.consultationTimes,
      };
      await saveConversation(phoneNumber, "date", dateState);
      await sendDateOptions(phoneNumber, state.doctorName, state.availableDates);
      return;
    }
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber);
    return;
  }

  if (step === "patient_name") {
    if (state.bookingDate && state.doctorId) {
      await showTimesForSelectedDate(phoneNumber, state, state.bookingDate);
      return;
    }
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber);
    return;
  }

  const nameState: BookingState = {
    ...state,
    patientName: undefined,
  };
  await saveConversation(phoneNumber, "patient_name", nameState);
  await sendPatientNamePrompt(phoneNumber, nameState);
}

export async function processTextMessage(
  phoneNumber: string,
  messageId: string | undefined,
  text: string,
): Promise<void> {
  const normalizedText = text.trim();
  const lower = normalizedText.toLowerCase();

  if (lower === "/cancel" || normalizedText === "action:cancel") {
    await sendCancellationOptions(phoneNumber);
    return;
  }

  if (GREETING_COMMANDS.has(lower) || normalizedText === "action:menu") {
    await saveConversation(phoneNumber, "menu", {});
    await sendMainMenu(phoneNumber);
    return;
  }

  if (normalizedText === "action:book") {
    await saveConversation(phoneNumber, "doctor", {});
    await sendDoctorPrompt(phoneNumber);
    return;
  }

  if (await expireConversationForPhone(phoneNumber)) {
    await sendButtons(phoneNumber, SESSION_TIMEOUT_MESSAGE, [
      { id: "action:book", title: "Book Appointment" },
      { id: "action:cancel", title: "Cancel Booking" },
    ]);
    return;
  }

  const conversation = await loadConversation(phoneNumber);
  if (!conversation) {
    if (/^[+\d\s()-]{7,20}$/.test(normalizedText) && normalizedText.replace(/\D/g, "").length >= 7) {
      await saveConversation(phoneNumber, "doctor", {});
      await handleDoctorLookup(phoneNumber, normalizedText);
      return;
    }
    await saveConversation(phoneNumber, "menu", {});
    await sendMainMenu(phoneNumber);
    return;
  }

  const { step, state } = conversation;

  if (lower === "/back" || normalizedText === "nav:back") {
    await handleBackCommand(phoneNumber, step, state);
    return;
  }

  if (step === "cancel_select") {
    await handleCancellationSelection(phoneNumber, normalizedText);
    return;
  }

  if (step === "menu") {
    if (/^[+\d\s()-]{7,20}$/.test(normalizedText) && normalizedText.replace(/\D/g, "").length >= 7) {
      await handleDoctorLookup(phoneNumber, normalizedText);
      return;
    }
    await sendMainMenu(phoneNumber);
    return;
  }

  if (step === "doctor") {
    await handleDoctorLookup(phoneNumber, normalizedText);
    return;
  }

  if (step === "date") {
    const dates = state.availableDates ?? [];
    const selectedDate = normalizedText.startsWith("date:")
      ? normalizedText.slice("date:".length)
      : /^\d+$/.test(normalizedText)
        ? dates[Number(normalizedText) - 1]
        : undefined;
    if (!selectedDate || !dates.includes(selectedDate)) {
      if (state.doctorName && dates.length) {
        await sendDateOptions(phoneNumber, state.doctorName, dates);
      } else {
        await saveConversation(phoneNumber, "doctor", {});
        await sendDoctorPrompt(phoneNumber, "That date selection is invalid.");
      }
      return;
    }

    await showTimesForSelectedDate(phoneNumber, state, selectedDate);
    return;
  }

  if (step === "time") {
    if (normalizedText.startsWith("time-page:")) {
      const pageOffset = Number(normalizedText.slice("time-page:".length));
      if (Number.isInteger(pageOffset) && pageOffset >= 0 && pageOffset < (state.availableTimes?.length ?? 0)) {
        state.timePageOffset = pageOffset;
        await saveConversation(phoneNumber, "time", state);
        await sendTimeOptions(phoneNumber, state, pageOffset);
      } else {
        await sendTimeOptions(phoneNumber, state, state.timePageOffset ?? 0);
      }
      return;
    }

    const selectedTime = normalizedText.startsWith("time:")
      ? normalizedText.slice("time:".length).trim()
      : normalizedText;
    const availableTimes = state.availableTimes ?? [];
    const parsedSelected = parseTimePeriod(selectedTime);
    const matchedSlot = availableTimes.find((slot) => slot === selectedTime)
      ?? (parsedSelected
        ? (() => {
            const matches = availableTimes.filter((slot) => {
              const parsedSlot = parseTimePeriod(slot);
              return parsedSlot?.startMinutes === parsedSelected.startMinutes
                && parsedSlot?.endMinutes === parsedSelected.endMinutes;
            });
            return matches.length === 1 ? matches[0] : undefined;
          })()
        : undefined);

    if (!matchedSlot) {
      if (availableTimes.length) {
        await sendTimeOptions(phoneNumber, state, state.timePageOffset ?? 0);
      } else if (state.bookingDate) {
        await showTimesForSelectedDate(phoneNumber, state, state.bookingDate);
      } else {
        await saveConversation(phoneNumber, "doctor", {});
        await sendDoctorPrompt(phoneNumber);
      }
      return;
    }

    state.bookingTime = matchedSlot;
    await saveConversation(phoneNumber, "patient_name", state);
    await sendPatientNamePrompt(phoneNumber, state);
    return;
  }

  if (step === "patient_name") {
    if (
      /^(date:|time:|time-page:|cancel-|action:|nav:)/i.test(normalizedText)
      || normalizedText.length < 2
      || normalizedText.length > 100
    ) {
      await sendPatientNamePrompt(phoneNumber, state, "Please enter a valid name (2 to 100 characters).");
      return;
    }

    state.patientName = normalizedText;
    await saveConversation(phoneNumber, "patient_age", state);
    await sendPatientAgePrompt(phoneNumber, state);
    return;
  }

  const patientAge = Number(normalizedText);
  if (!/^\d+$/.test(normalizedText) || !Number.isInteger(patientAge) || patientAge < 1 || patientAge > 120) {
    await sendPatientAgePrompt(phoneNumber, state, "Please enter a valid age between 1 and 120.");
    return;
  }

  try {
    const booking = await createBooking(state, phoneNumber, patientAge, messageId);
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendButtons(
      phoneNumber,
      [
        `Booking Confirmed!`,
        ``,
        `Doctor: Dr. ${state.doctorName}`,
        `Date: ${displayDate(state.bookingDate ?? "")}`,
        `Time: ${state.bookingTime}`,
        `Patient: ${state.patientName} (Age ${patientAge})`,
        `Token: #${booking.tokenNumber}`,
        `Remaining slots: ${booking.remaining}`,
      ].join("\n"),
      [
        { id: "action:book", title: "Book Another" },
        { id: "action:cancel", title: "Cancel Booking" },
      ],
    );
  } catch (error) {
    if (error instanceof BookingValidationError) {
      await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
      await sendMainMenu(phoneNumber, "That selected time is no longer valid.");
      return;
    }
    if (error instanceof Error && error.message === "SLOT_ON_LEAVE") {
      if (state.bookingDate) {
        await showTimesForSelectedDate(
          phoneNumber,
          state,
          state.bookingDate,
          "Sorry, the doctor just set leave for that time slot.",
        );
      } else {
        await saveConversation(phoneNumber, "menu", {});
        await sendMainMenu(phoneNumber, "That slot is unavailable due to doctor leave.");
      }
      return;
    }
    if (error instanceof Error && error.message === "SLOT_PASSED") {
      if (state.bookingDate) {
        await showTimesForSelectedDate(
          phoneNumber,
          state,
          state.bookingDate,
          "That appointment time period has already passed.",
        );
      } else {
        await saveConversation(phoneNumber, "menu", {});
        await sendMainMenu(phoneNumber, "That appointment time period has already passed.");
      }
      return;
    }
    if (error instanceof Error && error.message === "SLOT_FULL") {
      if (state.bookingDate) {
        await showTimesForSelectedDate(
          phoneNumber,
          state,
          state.bookingDate,
          `That time period is full for ${displayDate(state.bookingDate)}. Please choose another period.`,
        );
      } else {
        await saveConversation(phoneNumber, "menu", {});
        await sendMainMenu(phoneNumber, "That time period is full.");
      }
      return;
    }
    throw error;
  }
}

async function processWebhookEvent(body: WhatsAppWebhookBody): Promise<void> {
  const value = body.entry?.[0]?.changes?.[0]?.value;
  const status = value?.statuses?.[0];
  if (status) {
    console.log(`Status: ${status.status ?? "unknown"} to ${status.recipient_id ?? "unknown"}`,
      status.errors ? JSON.stringify(status.errors) : "");
    return;
  }

  const message = value?.messages?.[0];
  if (!message?.from) return;
  const interactiveReply = message.interactive?.list_reply?.id ?? message.interactive?.button_reply?.id;
  if (interactiveReply) {
    console.log(`Interactive selection from ${message.from}: ${interactiveReply}`);
    await processTextMessage(message.from, message.id, interactiveReply);
    return;
  }

  if (message.type !== "text" || typeof message.text?.body !== "string") {
    await sendButtons(message.from, "Please tap an option or send a text message to continue.", [
      { id: "action:book", title: "Book Appointment" },
      { id: "action:cancel", title: "Cancel Booking" },
    ]);
    return;
  }

  console.log(`Message from ${message.from}: ${message.text.body}`);
  await processTextMessage(message.from, message.id, message.text.body);
}

router.get("/", (req: Request, res: Response) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (!verifyToken) return res.status(503).send("Webhook verification is not configured");
  const tokenBuffer = typeof token === "string" ? Buffer.from(token) : null;
  const verifyBuffer = Buffer.from(verifyToken);
  const tokenMatches = tokenBuffer !== null
    && tokenBuffer.length === verifyBuffer.length
    && timingSafeEqual(tokenBuffer, verifyBuffer);
  if (mode === "subscribe" && tokenMatches && typeof challenge === "string") {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

router.post("/", (req: Request, res: Response) => {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  const signature = req.header("x-hub-signature-256");
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

  if (!appSecret) return res.status(503).json({ message: "Webhook signature verification is not configured" });
  if (!signature || !rawBody) return res.sendStatus(401);

  const expectedSignature = createHmac("sha256", appSecret).update(rawBody).digest();
  const receivedHex = signature.match(/^sha256=([a-f0-9]{64})$/i)?.[1];
  if (!receivedHex) return res.sendStatus(401);

  const receivedSignature = Buffer.from(receivedHex, "hex");
  if (!timingSafeEqual(expectedSignature, receivedSignature)) return res.sendStatus(401);
  if (req.body?.object !== "whatsapp_business_account") return res.sendStatus(400);

  res.sendStatus(200);
  void processWebhookEvent(req.body as WhatsAppWebhookBody).catch((error: unknown) => {
    console.error("Webhook error:", error);
  });
});

export default router;
