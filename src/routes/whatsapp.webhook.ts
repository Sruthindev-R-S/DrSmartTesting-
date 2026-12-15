import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response, Router } from "express";
import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import { isBookingSlotOver } from "../services/booking.cleanup.js";
import { sendWhatsAppListMessage, sendWhatsAppMessage } from "../services/whatsapp.js";
import {
  BookingValidationError,
  formatWhatsAppPeriodTitle,
  parseConsultationTimes,
  parseTimePeriod,
  requireTimePeriod,
} from "../utils/time.period.js";

const router = Router();
export const CONVERSATION_TTL_MINUTES = 10;
const MAX_BOOKING_CAPACITY = 2_147_483_647;
export const SESSION_TIMEOUT_MESSAGE =
  "Your booking session has timed out after 10 minutes of inactivity. Send 'Hi' to start a new booking or /cancel to cancel an existing booking.";

type BookingStep = "doctor" | "date" | "time" | "patient_name" | "patient_age" | "cancel_select";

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

function nextAvailableDates(days: string[], count = 5, leaveDates: string[] = []): string[] {
  const dayNumbers = new Set(
    days.map((day) => day.trim().slice(0, 3).toLowerCase()).map((day) =>
      ({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 })[day]
    ).filter((day): day is number => day !== undefined),
  );
  const dates: string[] = [];
  const excludedDates = new Set(leaveDates);
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + 1);

  for (let offset = 0; offset < 60 && dates.length < count; offset += 1) {
    const isoDate = date.toISOString().slice(0, 10);
    if (dayNumbers.has(date.getUTCDay()) && !excludedDates.has(isoDate)) dates.push(isoDate);
    date.setUTCDate(date.getUTCDate() + 1);
  }

  return dates;
}

function displayDate(date: string): string {
  const [year, month, day] = date.split("-");
  if (!year || !month || !day) return date;
  return `${day}/${month}/${year}`;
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

async function sendDateOptions(to: string, doctorName: string, dates: string[]): Promise<void> {
  await sendWhatsAppListMessage({
    to,
    message: `Dr. ${doctorName}: choose an available date.\n\nSend /back to change doctor or /cancel to cancel a booking.`,
    buttonLabel: "Choose a date",
    sectionTitle: "Available dates",
    rows: dates.map((date) => ({
      id: `date:${date}`,
      title: displayDate(date),
      description: displayDate(date),
    })),
  });
}

async function sendTimeOptions(
  to: string,
  state: BookingState,
  pageOffset = 0,
): Promise<void> {
  const times = state.availableTimes ?? [];
  const pageSize = 8;
  const rows = times.slice(pageOffset, pageOffset + pageSize).map((time) => ({
    id: `time:${time}`,
    title: formatWhatsAppPeriodTitle(time),
  }));

  if (pageOffset > 0) {
    rows.push({ id: `time-page:${Math.max(0, pageOffset - pageSize)}`, title: "Previous periods" });
  }
  if (pageOffset + pageSize < times.length) {
    rows.push({ id: `time-page:${pageOffset + pageSize}`, title: "More periods" });
  }

  await sendWhatsAppListMessage({
    to,
    message: `Choose a consultation period for ${state.bookingDate ? displayDate(state.bookingDate) : "your selected date"}.\n\nSend /back to change date or /cancel to cancel a booking.`,
    buttonLabel: "Choose a period",
    sectionTitle: "Consultation periods",
    rows,
  });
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
  notice = "Select a booking to cancel, or choose Done.",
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
    await sendReply(phoneNumber, "You have no bookings to cancel. Send 'Hi' to start a new booking.");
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
    buttonLabel: "Manage bookings",
    sectionTitle: "Your bookings",
    rows,
  });
}

async function handleCancellationSelection(
  phoneNumber: string,
  selection: string,
): Promise<void> {
  if (selection === "cancel-done") {
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendReply(phoneNumber, "Done. Your remaining bookings were not changed.");
    return;
  }

  if (selection.startsWith("cancel-page:")) {
    const offset = Number(selection.slice("cancel-page:".length));
    if (!Number.isSafeInteger(offset) || offset < 0) {
      await sendReply(phoneNumber, "That page selection is invalid. Send /cancel to try again.");
      return;
    }
    await sendCancellationOptions(phoneNumber, offset);
    return;
  }

  const bookingId = Number(selection.slice("cancel-booking:".length));
  if (!selection.startsWith("cancel-booking:") || !Number.isSafeInteger(bookingId) || bookingId < 1) {
    await sendReply(phoneNumber, "That booking selection is invalid. Send /cancel to try again.");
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
    `Cancelled booking #${booking.id} for ${booking.doctor_name} on ${displayDate(booking.booking_date)} (${booking.booking_time}). Select another booking or choose Done.`,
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
    const slotKey = `${state.doctorId}:${state.bookingDate}:${bookingTime}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [slotKey]);

    const doctorResult = await client.query<{ count: number; name: string }>(
      'SELECT "count", "name" FROM "Doctor" WHERE "id" = $1',
      [state.doctorId],
    );
    const doctor = doctorResult.rows[0];
    if (!doctor) throw new Error("DOCTOR_NOT_FOUND");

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

async function handleBackCommand(
  phoneNumber: string,
  step: BookingStep,
  state: BookingState,
): Promise<void> {
  if (step === "cancel_select") {
    await sendReply(phoneNumber, "Select a booking to cancel, choose Done, or send 'Hi' to start a new booking.");
    return;
  }

  if (step === "doctor") {
    await sendReply(
      phoneNumber,
      "You are already at the first step. Enter the doctor's registered phone number, or send /cancel to cancel a booking.",
    );
    return;
  }

  if (step === "date") {
    await saveConversation(phoneNumber, "doctor", {});
    await sendReply(
      phoneNumber,
      "Enter the doctor's registered phone number to see available dates.\nSend /cancel to cancel an existing booking.",
    );
    return;
  }

  if (step === "time") {
    const dateState: BookingState = {
      doctorId: state.doctorId,
      doctorName: state.doctorName,
      availableDates: state.availableDates,
      consultationTime: state.consultationTime,
      consultationTimes: state.consultationTimes,
    };
    if (dateState.doctorName && dateState.availableDates?.length) {
      await saveConversation(phoneNumber, "date", dateState);
      await sendDateOptions(phoneNumber, dateState.doctorName, dateState.availableDates);
    } else {
      await saveConversation(phoneNumber, "doctor", {});
      await sendReply(
        phoneNumber,
        "Enter the doctor's registered phone number to see available dates.\nSend /cancel to cancel an existing booking.",
      );
    }
    return;
  }

  if (step === "patient_name") {
    const consultationTimes = state.consultationTimes ?? (state.consultationTime ? parseConsultationTimes(state.consultationTime) : []);
    const availableTimes = state.availableTimes?.length ? state.availableTimes : createTimeSlots(consultationTimes);
    if (availableTimes.length) {
      const safeOffset = Math.min(Math.max(0, state.timePageOffset ?? 0), availableTimes.length - 1);
      const timeState: BookingState = {
        ...state,
        consultationTimes,
        availableTimes,
        timePageOffset: safeOffset,
        bookingTime: undefined,
        patientName: undefined,
      };
      await saveConversation(phoneNumber, "time", timeState);
      await sendTimeOptions(phoneNumber, timeState, safeOffset);
      return;
    }

    if (state.doctorName && state.availableDates?.length) {
      const dateState: BookingState = {
        doctorId: state.doctorId,
        doctorName: state.doctorName,
        availableDates: state.availableDates,
        consultationTime: state.consultationTime,
        consultationTimes,
      };
      await saveConversation(phoneNumber, "date", dateState);
      await sendDateOptions(phoneNumber, state.doctorName, state.availableDates);
      return;
    }

    await saveConversation(phoneNumber, "doctor", {});
    await sendReply(
      phoneNumber,
      "Enter the doctor's registered phone number to see available dates.\nSend /cancel to cancel an existing booking.",
    );
    return;
  }

  const nameState: BookingState = {
    ...state,
    patientName: undefined,
  };
  await saveConversation(phoneNumber, "patient_name", nameState);
  await sendReply(
    phoneNumber,
    "Please enter the patient's full name.\n\nSend /back to change the time period or /cancel to cancel a booking.",
  );
}

export async function processTextMessage(
  phoneNumber: string,
  messageId: string | undefined,
  text: string,
): Promise<void> {
  const normalizedText = text.trim();
  if (normalizedText.toLowerCase() === "/cancel") {
    await sendCancellationOptions(phoneNumber);
    return;
  }

  if (normalizedText.toLowerCase() === "hi" || normalizedText.toLowerCase() === "restart") {
    await saveConversation(phoneNumber, "doctor", {});
    await sendReply(
      phoneNumber,
      "Welcome! Enter the doctor's registered phone number to see available dates.\nSend /cancel anytime to cancel an existing booking.",
    );
    return;
  }

  if (await expireConversationForPhone(phoneNumber)) {
    await sendReply(phoneNumber, SESSION_TIMEOUT_MESSAGE);
    return;
  }

  const conversation = await loadConversation(phoneNumber);
  if (!conversation) {
    await saveConversation(phoneNumber, "doctor", {});
    await sendReply(
      phoneNumber,
      "Send 'Hi' to start booking. Then enter the doctor's registered phone number, or send /cancel to cancel an existing booking.",
    );
    return;
  }

  const { step, state } = conversation;

  if (normalizedText.toLowerCase() === "/back") {
    await handleBackCommand(phoneNumber, step, state);
    return;
  }

  if (step === "cancel_select") {
    await handleCancellationSelection(phoneNumber, normalizedText);
    return;
  }

  if (step === "doctor") {
    const doctorPhone = normalizedText.replace(/\D/g, "");
    if (!/^[+\d\s()-]+$/.test(normalizedText) || doctorPhone.length < 7 || doctorPhone.length > 15) {
      await sendReply(
        phoneNumber,
        "Please enter a valid doctor's phone number, including the country code if possible.\nSend /cancel to cancel an existing booking.",
      );
      return;
    }

    const phoneCandidates = [doctorPhone];
    if (doctorPhone.startsWith("91") && doctorPhone.length === 12) {
      phoneCandidates.push(doctorPhone.slice(2));
    } else if (doctorPhone.length === 10) {
      phoneCandidates.push(`91${doctorPhone}`);
    }

    const result = await pool.query<{ id: number; name: string; available_days: unknown; consultation_time: unknown; leave_dates: unknown }>(
      `SELECT "id", "name", "available_days", "consultation_time", "leave_dates" FROM "Doctor"
       WHERE regexp_replace("phone_number", '[^0-9]', '', 'g') = ANY($1::text[])
       LIMIT 1`,
      [phoneCandidates],
    );
    const doctor = result.rows[0];
    if (!doctor) {
      await sendReply(
        phoneNumber,
        "I couldn't find a doctor with that phone number. Check it and send it again, or send /cancel to cancel an existing booking.",
      );
      return;
    }

    const dates = nextAvailableDates(
      parseAvailableDays(doctor.available_days),
      5,
      Array.isArray(doctor.leave_dates) ? doctor.leave_dates.map(String) : [],
    );
    const consultationTimes = parseConsultationTimes(doctor.consultation_time);
    const consultationTime = consultationTimes.join(", ");
    if (!dates.length) {
      await sendReply(phoneNumber, "That doctor has no available days configured. Please contact the clinic.");
      return;
    }

    const nextState: BookingState = {
      doctorId: doctor.id,
      doctorName: doctor.name,
      availableDates: dates,
      consultationTime,
      consultationTimes,
    };
    await saveConversation(phoneNumber, "date", nextState);
    await sendDateOptions(phoneNumber, doctor.name, dates);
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
      if (state.doctorName) await sendDateOptions(phoneNumber, state.doctorName, dates);
      else await sendReply(phoneNumber, "That date selection is invalid. Send 'Hi' to start again or /cancel to cancel a booking.");
      return;
    }

    state.bookingDate = selectedDate;
    state.consultationTimes ??= state.consultationTime ? parseConsultationTimes(state.consultationTime) : [];
    state.availableTimes = createTimeSlots(state.consultationTimes);
    state.timePageOffset = 0;
    if (!state.availableTimes.length) {
      await sendReply(
        phoneNumber,
        `No selectable time periods are configured for ${state.consultationTime ?? "this doctor"}. Please contact the clinic.\nSend /back to choose another date or /cancel to cancel a booking.`,
      );
      return;
    }
    await saveConversation(phoneNumber, "time", state);
    await sendTimeOptions(phoneNumber, state);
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
        await sendReply(phoneNumber, "That time period selection is invalid. Send /back to change date or 'Hi' to start again.");
      }
      return;
    }

    const selectedTime = normalizedText.startsWith("time:")
      ? normalizedText.slice("time:".length).trim()
      : normalizedText;
    const availableTimes = state.availableTimes ?? [];
    const consultationTimes = state.consultationTimes ?? (state.consultationTime ? parseConsultationTimes(state.consultationTime) : []);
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
    if (!consultationTimes.length || !matchedSlot) {
      if (availableTimes.length) await sendTimeOptions(phoneNumber, state, state.timePageOffset ?? 0);
      else await sendReply(phoneNumber, `That time period is outside consultation hours (${state.consultationTime ?? "not available"}). Send /back to change date, 'Hi' to start again, or /cancel to cancel a booking.`);
      return;
    }

    state.bookingTime = matchedSlot;
    await saveConversation(phoneNumber, "patient_name", state);
    await sendReply(
      phoneNumber,
      "Please enter the patient's full name.\n\nSend /back to change the time period or /cancel to cancel a booking.",
    );
    return;
  }

  if (step === "patient_name") {
    if (
      /^(date:|time:|time-page:|cancel-)/i.test(normalizedText)
      || normalizedText.length < 2
      || normalizedText.length > 100
    ) {
      await sendReply(
        phoneNumber,
        "Please enter a valid patient name between 2 and 100 characters.\nSend /back to change the time period or /cancel to cancel a booking.",
      );
      return;
    }

    state.patientName = normalizedText;
    await saveConversation(phoneNumber, "patient_age", state);
    await sendReply(
      phoneNumber,
      "Please enter the patient's age as a number.\n\nSend /back to edit the patient's name or /cancel to cancel a booking.",
    );
    return;
  }

  const patientAge = Number(normalizedText);
  if (!/^\d+$/.test(normalizedText) || !Number.isInteger(patientAge) || patientAge < 1 || patientAge > 120) {
    await sendReply(
      phoneNumber,
      "Please enter a valid age from 1 to 120.\nSend /back to edit the patient's name or /cancel to cancel a booking.",
    );
    return;
  }

  try {
    const booking = await createBooking(state, phoneNumber, patientAge, messageId);
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendReply(phoneNumber,
      `Booking confirmed!\nDoctor: ${state.doctorName}\nDate: ${displayDate(state.bookingDate ?? "")}\nTime period: ${state.bookingTime}\nPatient: ${state.patientName}\nToken number: ${booking.tokenNumber}\n${booking.remaining} slot(s) remain for this time period.\n\nSend 'Hi' to book another appointment or /cancel to cancel a booking.`);
  } catch (error) {
    if (error instanceof BookingValidationError) {
      await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
      await sendReply(phoneNumber, "Your selected time is no longer valid as a consultation period. Send 'Hi' to choose a new date and time period or /cancel to cancel a booking.");
      return;
    }
    if (error instanceof Error && error.message === "SLOT_PASSED") {
      await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
      await sendReply(phoneNumber, "That appointment time period has already passed. Send 'Hi' to choose a new date and time period or /cancel to cancel a booking.");
      return;
    }
    if (error instanceof Error && error.message === "SLOT_FULL") {
      await saveConversation(phoneNumber, "time", state);
      await sendReply(phoneNumber,
        `That time period is full for ${state.bookingDate ? displayDate(state.bookingDate) : "your selected date"}. Please choose another available time period (or send /back to change date, /cancel to cancel a booking).`);
      await sendTimeOptions(phoneNumber, state, state.timePageOffset ?? 0);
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
    await sendReply(message.from, "Please send a text message to book an appointment.");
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