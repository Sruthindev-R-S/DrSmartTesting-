import { createHmac, timingSafeEqual } from "node:crypto";
import { Request, Response, Router } from "express";
import type { PoolClient } from "pg";
import { pool } from "../config/prisma.js";
import { isBookingSlotOver } from "../services/booking.cleanup.js";
import { sendWhatsAppListMessage, sendWhatsAppMessage } from "../services/whatsapp.js";

const router = Router();
const CONVERSATION_TTL_MINUTES = 23 * 60;
const MAX_BOOKING_CAPACITY = 2_147_483_647;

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

function parseClockMinutes(value: string): number | null {
  const match = value.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2] ?? "0");
  const meridiem = match[3]?.toUpperCase();
  if (minutes > 59 || hours > 24 || (meridiem && (hours < 1 || hours > 12))) return null;

  if (meridiem) {
    hours %= 12;
    if (meridiem === "PM") hours += 12;
  }

  if (hours > 23) return null;
  return hours * 60 + minutes;
}

function isWithinConsultationTime(time: string, consultationTime: string): boolean {
  const inputMinutes = parseClockMinutes(time);
  const range = consultationTime.match(/(.+?)\s*(?:-|–|to)\s*(.+)/i);
  if (inputMinutes === null || !range) return false;

  const start = parseClockMinutes(range[1]);
  const end = parseClockMinutes(range[2]);
  return start !== null && end !== null && inputMinutes >= start && inputMinutes < end;
}

function parseConsultationTimes(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [value];
  }
  return [value];
}

function formatTime(minutes: number): string {
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const meridiem = hour < 12 ? "AM" : "PM";
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${meridiem}`;
}

function createTimeSlots(consultationTimes: string[]): string[] {
  const slots = new Set<string>();
  for (const consultationTime of consultationTimes) {
    const range = consultationTime.match(/(.+?)\s*(?:-|–|to)\s*(.+)/i);
    if (!range) continue;

    const start = parseClockMinutes(range[1]);
    const end = parseClockMinutes(range[2]);
    if (start === null || end === null || end <= start) continue;

    for (let minutes = start; minutes < end; minutes += 30) slots.add(formatTime(minutes));
  }
  return [...slots].sort((left, right) => parseClockMinutes(left)! - parseClockMinutes(right)!);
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

async function sendReply(to: string, message: string): Promise<void> {
  await sendWhatsAppMessage({ to, message });
}

async function sendDateOptions(to: string, doctorName: string, dates: string[]): Promise<void> {
  await sendWhatsAppListMessage({
    to,
    message: `Dr. ${doctorName}: choose an available date.`,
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
    title: time,
  }));

  if (pageOffset > 0) {
    rows.push({ id: `time-page:${Math.max(0, pageOffset - pageSize)}`, title: "Previous times" });
  }
  if (pageOffset + pageSize < times.length) {
    rows.push({ id: `time-page:${pageOffset + pageSize}`, title: "More times" });
  }

  await sendWhatsAppListMessage({
    to,
    message: `Choose a 30-minute start time for ${state.bookingDate ? displayDate(state.bookingDate) : "your selected date"}.`,
    buttonLabel: "Choose a time",
    sectionTitle: "Available times",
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
    await sendReply(phoneNumber, "You have no bookings to cancel.");
    return;
  }

  const pageSize = 7;
  const maxOffset = Math.floor((result.rows.length - 1) / pageSize) * pageSize;
  const safeOffset = Math.min(Math.max(0, pageOffset), maxOffset);
  const pageRows = result.rows.slice(safeOffset, safeOffset + pageSize).map((booking) => ({
    id: `cancel-booking:${booking.id}`,
    title: `#${booking.id} ${displayDate(booking.booking_date)}`.slice(0, 24),
    description: `${booking.doctor_name} at ${booking.booking_time} (token ${booking.token_number})`.slice(0, 72),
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
    `Cancelled booking #${booking.id} for ${booking.doctor_name} on ${displayDate(booking.booking_date)} at ${booking.booking_time}. Select another booking or choose Done.`,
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
  if (isBookingSlotOver(state.bookingDate, state.bookingTime)) throw new Error("SLOT_PASSED");

  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const slotKey = `${state.doctorId}:${state.bookingDate}:${state.bookingTime}`;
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
      [String(state.doctorId), state.bookingDate, state.bookingTime],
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
      [String(state.doctorId), state.bookingDate, state.bookingTime, used + 1],
    );
    const tokenNumber = tokenResult.rows[0]?.token_number;
    if (!tokenNumber) throw new Error("SLOT_FULL");

    await client.query(
      `INSERT INTO "bookings" (
        "patient_name", "booking_type", "doctor_name", "booking_date", "patient_age",
        "booking_time", "patient_phone", "doctor_id", "token_number", "status", "whatsapp_message_id"
      ) VALUES ($1, 'whatsapp', $2, $3, $4, $5, $6, $7, $8, false, $9)
      ON CONFLICT ("whatsapp_message_id") DO NOTHING`,
      [state.patientName, doctor.name, state.bookingDate, patientAge, state.bookingTime,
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
    await sendReply(phoneNumber, "Welcome! Enter the doctor's registered phone number to see available dates.");
    return;
  }

  const conversation = await loadConversation(phoneNumber);
  if (!conversation) {
    await saveConversation(phoneNumber, "doctor", {});
    await sendReply(phoneNumber, "Send 'Hi' to start booking. Then enter the doctor's registered phone number.");
    return;
  }

  const { step, state } = conversation;

  if (step === "cancel_select") {
    await handleCancellationSelection(phoneNumber, normalizedText);
    return;
  }

  if (step === "doctor") {
    const doctorPhone = normalizedText.replace(/\D/g, "");
    if (!/^[+\d\s()-]+$/.test(normalizedText) || doctorPhone.length < 7 || doctorPhone.length > 15) {
      await sendReply(phoneNumber, "Please enter a valid doctor's phone number, including the country code if possible.");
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
      await sendReply(phoneNumber, "I couldn't find a doctor with that phone number. Check it and send it again.");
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
      else await sendReply(phoneNumber, "That date selection is invalid. Send 'Hi' to start again.");
      return;
    }

    state.bookingDate = selectedDate;
    state.consultationTimes ??= state.consultationTime ? [state.consultationTime] : [];
    state.availableTimes = createTimeSlots(state.consultationTimes);
    state.timePageOffset = 0;
    if (!state.availableTimes.length) {
      await sendReply(phoneNumber, `No selectable time slots are configured for ${state.consultationTime ?? "this doctor"}. Please contact the clinic.`);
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
        await sendReply(phoneNumber, "That time selection is invalid. Send 'Hi' to start again.");
      }
      return;
    }

    const selectedTime = normalizedText.startsWith("time:")
      ? normalizedText.slice("time:".length)
      : normalizedText;
    const availableTimes = state.availableTimes ?? [];
    const consultationTimes = state.consultationTimes ?? (state.consultationTime ? [state.consultationTime] : []);
    if (!consultationTimes.length || !availableTimes.includes(selectedTime) || !consultationTimes.some((range) => isWithinConsultationTime(selectedTime, range))) {
      if (availableTimes.length) await sendTimeOptions(phoneNumber, state, state.timePageOffset ?? 0);
      else await sendReply(phoneNumber, `That time is outside consultation hours (${state.consultationTime ?? "not available"}). Send 'Hi' to start again.`);
      return;
    }

    state.bookingTime = selectedTime;
    await saveConversation(phoneNumber, "patient_name", state);
    await sendReply(phoneNumber, "Please enter the patient's full name.");
    return;
  }

  if (step === "patient_name") {
    if (normalizedText.length < 2 || normalizedText.length > 100) {
      await sendReply(phoneNumber, "Please enter a name between 2 and 100 characters.");
      return;
    }

    state.patientName = normalizedText;
    await saveConversation(phoneNumber, "patient_age", state);
    await sendReply(phoneNumber, "Please enter the patient's age as a number.");
    return;
  }

  const patientAge = Number(normalizedText);
  if (!/^\d+$/.test(normalizedText) || !Number.isInteger(patientAge) || patientAge < 1 || patientAge > 120) {
    await sendReply(phoneNumber, "Please enter a valid age from 1 to 120.");
    return;
  }

  try {
    const booking = await createBooking(state, phoneNumber, patientAge, messageId);
    await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
    await sendReply(phoneNumber,
      `Booking confirmed!\nDoctor: ${state.doctorName}\nDate: ${displayDate(state.bookingDate ?? "")}\nTime: ${state.bookingTime}\nPatient: ${state.patientName}\nToken number: ${booking.tokenNumber}\n${booking.remaining} slot(s) remain for this time.`);
  } catch (error) {
    if (error instanceof Error && error.message === "SLOT_PASSED") {
      await pool.query('DELETE FROM "whatsapp_conversations" WHERE "phone_number" = $1', [phoneNumber]);
      await sendReply(phoneNumber, "That appointment time has already passed. Send 'Hi' to choose a new date and time.");
      return;
    }
    if (error instanceof Error && error.message === "SLOT_FULL") {
      await saveConversation(phoneNumber, "time", state);
      await sendReply(phoneNumber,
        `That time is full for ${state.bookingDate ? displayDate(state.bookingDate) : "your selected date"}. Please choose another available time.`);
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
  if (mode === "subscribe" && token === verifyToken && typeof challenge === "string") {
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