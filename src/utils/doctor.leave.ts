import { isValidIsoDate, parseBookingDate } from "../services/booking.cleanup.js";
import {
  doTimeRangesOverlap,
  parseBookingTimeRange,
  parseConsultationTimes,
  parseTimePeriod,
  requireTimePeriod,
} from "./time.period.js";

export interface DoctorTimeLeave {
  date: string;
  time: string;
}

export type DoctorLeaveEntry = string | DoctorTimeLeave;

export interface ParsedDoctorLeaves {
  fullDates: Set<string>;
  timeLeavesByDate: Map<string, DoctorTimeLeave[]>;
}

function cloneLeaves(leaves: ParsedDoctorLeaves): ParsedDoctorLeaves {
  const fullDates = new Set(leaves.fullDates);
  const timeLeavesByDate = new Map<string, DoctorTimeLeave[]>();
  for (const [date, entries] of leaves.timeLeavesByDate.entries()) {
    if (!fullDates.has(date)) {
      timeLeavesByDate.set(date, entries.map((entry) => ({ ...entry })));
    }
  }
  return { fullDates, timeLeavesByDate };
}

function addSlotLeaveEntry(
  timeLeavesByDate: Map<string, DoctorTimeLeave[]>,
  date: string,
  time: string,
): void {
  const parsed = parseTimePeriod(time);
  if (!parsed) return;

  const existing = timeLeavesByDate.get(date) ?? [];
  const duplicate = existing.some((entry) => {
    const existingParsed = parseTimePeriod(entry.time);
    return existingParsed?.startMinutes === parsed.startMinutes
      && existingParsed?.endMinutes === parsed.endMinutes;
  });
  if (!duplicate) {
    existing.push({ date, time: parsed.period });
    timeLeavesByDate.set(date, existing);
  }
}

function normalizeLeaveSource(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Parses Doctor.leave_dates JSON into full-day leaves ("YYYY-MM-DD") and slot leaves ({ date, time }).
 */
export function parseDoctorLeaves(value: unknown): ParsedDoctorLeaves {
  const rawEntries = normalizeLeaveSource(value);
  const fullDates = new Set<string>();
  const timeLeavesByDate = new Map<string, DoctorTimeLeave[]>();

  for (const item of rawEntries) {
    if (typeof item === "string") {
      const date = item.trim();
      if (isValidIsoDate(date)) fullDates.add(date);
      continue;
    }

    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as { date?: unknown; time?: unknown };
      if (typeof record.date === "string" && typeof record.time === "string") {
        const date = record.date.trim();
        const time = record.time.trim();
        if (isValidIsoDate(date) && parseTimePeriod(time)) {
          addSlotLeaveEntry(timeLeavesByDate, date, time);
        }
      }
    }
  }

  for (const date of fullDates) {
    timeLeavesByDate.delete(date);
  }

  return { fullDates, timeLeavesByDate };
}

export function listDoctorLeaveDates(leaves: ParsedDoctorLeaves): string[] {
  return [...leaves.fullDates].sort();
}

export function listDoctorTimeLeaves(leaves: ParsedDoctorLeaves): DoctorTimeLeave[] {
  const entries: DoctorTimeLeave[] = [];
  for (const date of [...leaves.timeLeavesByDate.keys()].sort()) {
    if (leaves.fullDates.has(date)) continue;
    const daySlots = [...(leaves.timeLeavesByDate.get(date) ?? [])].sort((left, right) => {
      const leftStart = parseTimePeriod(left.time)?.startMinutes ?? 0;
      const rightStart = parseTimePeriod(right.time)?.startMinutes ?? 0;
      return leftStart - rightStart;
    });
    entries.push(...daySlots);
  }
  return entries;
}

export function serializeDoctorLeaves(leaves: ParsedDoctorLeaves): DoctorLeaveEntry[] {
  return [...listDoctorLeaveDates(leaves), ...listDoctorTimeLeaves(leaves)];
}

/**
 * Resolves a leave time period to the matching doctor consultation slot label when present.
 */
export function resolveDoctorLeaveTime(timeInput: string, consultationTime: unknown): string {
  const parsed = requireTimePeriod(timeInput);
  const configuredSlots = parseConsultationTimes(consultationTime);

  for (const slot of configuredSlots) {
    const parsedSlot = parseTimePeriod(slot);
    if (
      parsedSlot
      && parsedSlot.startMinutes === parsed.startMinutes
      && parsedSlot.endMinutes === parsed.endMinutes
    ) {
      return parsedSlot.period;
    }
  }

  return parsed.period;
}

export function isSlotOnLeave(
  leaves: ParsedDoctorLeaves,
  bookingDate: string,
  bookingTime: string,
): boolean {
  if (leaves.fullDates.has(bookingDate)) return true;

  const slotLeaves = leaves.timeLeavesByDate.get(bookingDate);
  if (!slotLeaves?.length) return false;

  const bookingRange = parseBookingTimeRange(bookingTime);
  return slotLeaves.some((leave) => {
    const leaveRange = parseBookingTimeRange(leave.time);
    if (bookingRange && leaveRange) {
      return doTimeRangesOverlap(bookingRange, leaveRange);
    }
    return leave.time.trim().toLowerCase() === bookingTime.trim().toLowerCase();
  });
}

export function doesLeaveMatchBookingTime(
  bookingTime: string,
  cancelledTimes?: string[],
): boolean {
  if (!cancelledTimes?.length) return true;

  const bookingRange = parseBookingTimeRange(bookingTime);
  return cancelledTimes.some((cancelledTime) => {
    const cancelledRange = parseBookingTimeRange(cancelledTime);
    if (bookingRange && cancelledRange) {
      return doTimeRangesOverlap(bookingRange, cancelledRange);
    }
    return cancelledTime.trim().toLowerCase() === bookingTime.trim().toLowerCase();
  });
}

export function applyDoctorLeave(
  leaves: ParsedDoctorLeaves,
  date: string,
  times?: string[],
): ParsedDoctorLeaves {
  parseBookingDate(date);
  const updated = cloneLeaves(leaves);

  if (!times?.length) {
    updated.fullDates.add(date);
    updated.timeLeavesByDate.delete(date);
    return updated;
  }

  if (!updated.fullDates.has(date)) {
    for (const time of times) {
      const parsed = requireTimePeriod(time);
      addSlotLeaveEntry(updated.timeLeavesByDate, date, parsed.period);
    }
  }
  return updated;
}

export function removeDoctorLeave(
  leaves: ParsedDoctorLeaves,
  date: string,
  times?: string[],
  consultationTime?: unknown,
): { updated: ParsedDoctorLeaves; removed: boolean } {
  parseBookingDate(date);
  const updated = cloneLeaves(leaves);

  if (!times?.length) {
    const hadFullDate = updated.fullDates.delete(date);
    const hadSlots = updated.timeLeavesByDate.delete(date);
    return { updated, removed: hadFullDate || hadSlots };
  }

  const targetRanges = times.map((time) => requireTimePeriod(time));

  if (updated.fullDates.has(date)) {
    updated.fullDates.delete(date);
    const configuredSlots = parseConsultationTimes(consultationTime);
    for (const slot of configuredSlots) {
      const parsedSlot = parseTimePeriod(slot);
      if (!parsedSlot) continue;
      const matchesTarget = targetRanges.some((target) => doTimeRangesOverlap(parsedSlot, target));
      if (!matchesTarget) {
        addSlotLeaveEntry(updated.timeLeavesByDate, date, parsedSlot.period);
      }
    }
    return { updated, removed: true };
  }

  const existing = updated.timeLeavesByDate.get(date);
  if (!existing?.length) return { updated, removed: false };

  const remaining = existing.filter((entry) => {
    const entryRange = parseTimePeriod(entry.time);
    if (!entryRange) return false;
    return !targetRanges.some((target) => doTimeRangesOverlap(entryRange, target));
  });

  if (remaining.length === existing.length) {
    return { updated, removed: false };
  }

  if (remaining.length) {
    updated.timeLeavesByDate.set(date, remaining);
  } else {
    updated.timeLeavesByDate.delete(date);
  }
  return { updated, removed: true };
}
