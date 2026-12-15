export class BookingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookingValidationError";
  }
}

export interface ParsedTimePeriod {
  period: string;
  startMinutes: number;
  endMinutes: number;
}

interface ParsedClockEndpoint {
  hour: number;
  minute: number;
  meridiem?: "AM" | "PM";
  hasLeadingZero: boolean;
  hasMinutes: boolean;
  is24HourOnly: boolean;
}

const MAX_TIME_PERIOD_LENGTH = 64;
const PERIOD_SEPARATOR_REGEX = /^(.+?)\s*(?:-|–|to)\s*(.+)$/i;
const CLOCK_ENDPOINT_REGEX = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i;
const LEGACY_CLOCK_REGEX = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i;

function parseClockEndpoint(value: string): ParsedClockEndpoint | null {
  const match = value.trim().match(CLOCK_ENDPOINT_REGEX);
  if (!match) return null;

  const hourToken = match[1];
  const hour = Number(hourToken);
  const hasMinutes = match[2] !== undefined;
  const minute = Number(match[2] ?? "0");
  const meridiem = match[3]?.toUpperCase() as "AM" | "PM" | undefined;

  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    return {
      hour,
      minute,
      meridiem,
      hasLeadingZero: false,
      hasMinutes,
      is24HourOnly: false,
    };
  }

  if (hour < 0 || hour > 24 || (hour === 24 && minute !== 0)) {
    return null;
  }

  return {
    hour,
    minute,
    hasLeadingZero: hourToken.length === 2 && hourToken.startsWith("0"),
    hasMinutes,
    is24HourOnly: hour === 0 || hour >= 13,
  };
}

function toMeridiemMinutes(hour: number, minute: number, meridiem: "AM" | "PM"): number {
  return ((hour % 12) + (meridiem === "PM" ? 12 : 0)) * 60 + minute;
}

function resolvePeriodMinutes(
  start: ParsedClockEndpoint,
  end: ParsedClockEndpoint,
): { startMinutes: number; endMinutes: number } | null {
  if (start.meridiem && end.meridiem) {
    const startMinutes = toMeridiemMinutes(start.hour, start.minute, start.meridiem);
    let endMinutes = toMeridiemMinutes(end.hour, end.minute, end.meridiem);
    if (end.meridiem === "AM" && end.hour === 12 && end.minute === 0 && startMinutes > 0) {
      endMinutes = 24 * 60;
    }
    return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
  }

  if (start.meridiem && !end.meridiem) {
    const startMinutes = toMeridiemMinutes(start.hour, start.minute, start.meridiem);
    let endMinutes = end.hour * 60 + end.minute;
    if (end.is24HourOnly) {
      if (end.hour === 0 && end.minute === 0 && startMinutes > 0) endMinutes = 24 * 60;
      return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
    }

    if (end.hour === 12 && end.minute === 0 && start.meridiem === "PM") {
      endMinutes = 24 * 60;
    } else if (start.meridiem === "AM" && start.hour === 12 && end.hour === 12 && end.minute > start.minute) {
      endMinutes = end.minute;
    } else if (end.hour < 12 && (start.meridiem === "PM" || endMinutes <= startMinutes)) {
      endMinutes += 12 * 60;
    }
    return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
  }

  if (!start.meridiem && end.meridiem) {
    let endMinutes = toMeridiemMinutes(end.hour, end.minute, end.meridiem);
    if (start.is24HourOnly) {
      const startMinutes = start.hour * 60 + start.minute;
      if (end.meridiem === "AM" && end.hour === 12 && end.minute === 0 && startMinutes > 0) {
        endMinutes = 24 * 60;
      }
      return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
    }

    if (end.meridiem === "AM" && end.hour === 12 && end.minute === 0) {
      endMinutes = 24 * 60;
      const startAsPm = toMeridiemMinutes(start.hour, start.minute, "PM");
      if (!start.hasLeadingZero && start.hour < 12 && startAsPm < endMinutes) {
        return { startMinutes: startAsPm, endMinutes };
      }
      const startAsAm = toMeridiemMinutes(start.hour, start.minute, "AM");
      return endMinutes > startAsAm ? { startMinutes: startAsAm, endMinutes } : null;
    }

    const sameMeridiemStart = toMeridiemMinutes(start.hour, start.minute, end.meridiem);
    if (sameMeridiemStart < endMinutes) {
      return { startMinutes: sameMeridiemStart, endMinutes };
    }

    const startMinutes = start.hour * 60 + start.minute;
    return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
  }

  // Neither side specified AM/PM.
  const rawStart = start.hour * 60 + start.minute;
  const rawEnd = end.hour * 60 + end.minute;

  if (start.is24HourOnly || end.is24HourOnly) {
    const endMinutes = end.hour === 0 && end.minute === 0 && rawStart > 0 ? 24 * 60 : rawEnd;
    return endMinutes > rawStart ? { startMinutes: rawStart, endMinutes } : null;
  }

  // Explicit 24-hour HH:MM - HH:MM (e.g., "02:00 - 04:00", "08:00 - 12:00")
  if (start.hasLeadingZero && start.hasMinutes && end.hasLeadingZero && end.hasMinutes && rawEnd > rawStart) {
    return { startMinutes: rawStart, endMinutes: rawEnd };
  }

  let startMinutes = rawStart;
  let endMinutes = rawEnd;

  // Short clinic hours without AM/PM (e.g., "2 - 4", "4 - 6" mean afternoon PM)
  if (!start.hasLeadingZero && start.hour >= 1 && start.hour <= 6) {
    startMinutes += 12 * 60;
    if (end.hour < 12) {
      endMinutes += 12 * 60;
    } else {
      // e.g. "6 - 12" means 6:00 AM - 12:00 PM
      startMinutes = rawStart;
    }
  } else if (endMinutes <= startMinutes && end.hour < 12) {
    // e.g. "12 - 2", "10 - 2", "12:00 - 02:00", "09:00 - 02:00"
    endMinutes += 12 * 60;
  }

  return endMinutes > startMinutes ? { startMinutes, endMinutes } : null;
}

export function parseTimePeriod(value: string): ParsedTimePeriod | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TIME_PERIOD_LENGTH) return null;

  const range = trimmed.match(PERIOD_SEPARATOR_REGEX);
  if (!range) return null;

  const start = parseClockEndpoint(range[1]);
  const end = parseClockEndpoint(range[2]);
  if (!start || !end) return null;

  const resolved = resolvePeriodMinutes(start, end);
  if (!resolved) return null;

  return {
    period: trimmed,
    startMinutes: resolved.startMinutes,
    endMinutes: resolved.endMinutes,
  };
}

export function requireTimePeriod(value: string): ParsedTimePeriod {
  const parsed = parseTimePeriod(value);
  if (!parsed) {
    throw new BookingValidationError(
      "Booking time must use a valid time period such as 12 - 2 or 10:00 AM - 02:00 PM",
    );
  }
  return parsed;
}

export function parseLegacySingleTimeMinutes(value: string): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TIME_PERIOD_LENGTH) return null;
  const match = trimmed.match(LEGACY_CLOCK_REGEX);
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return null;
  }

  return toMeridiemMinutes(hour, minute, match[3].toUpperCase() as "AM" | "PM");
}

export interface TimeRangeMinutes {
  startMinutes: number;
  endMinutes: number;
}

export function parseBookingTimeRange(
  value: string,
  legacyDurationMinutes = 30,
): TimeRangeMinutes | null {
  const period = parseTimePeriod(value);
  if (period) {
    return { startMinutes: period.startMinutes, endMinutes: period.endMinutes };
  }

  const legacyStart = parseLegacySingleTimeMinutes(value);
  if (legacyStart !== null) {
    return {
      startMinutes: legacyStart,
      endMinutes: legacyStart + legacyDurationMinutes,
    };
  }

  return null;
}

export function doTimeRangesOverlap(left: TimeRangeMinutes, right: TimeRangeMinutes): boolean {
  return left.startMinutes < right.endMinutes && right.startMinutes < left.endMinutes;
}

export function parseConsultationTimes(value: unknown, depth = 0): string[] {
  if (depth > 1) return [];

  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .flatMap((item) => item.split(","))
      .map((item) => item.trim())
      .filter(Boolean);
  }

  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed) return [];

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) || typeof parsed === "string") {
      return parseConsultationTimes(parsed, depth + 1);
    }
  } catch {
    // Plain comma-separated or single consultation period string.
  }

  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatWhatsAppPeriodTitle(period: string): string {
  const trimmed = period.trim();
  if (trimmed.length <= 24) return trimmed;
  if (trimmed.length > 128) return trimmed.slice(0, 24).trimEnd();

  const compact = trimmed
    .replace(/:00\b/g, "")
    .replace(/\s+to\s+/gi, " - ")
    .replace(/\s*([–-])\s*/g, "$1")
    .trim();
  if (compact.length <= 24) return compact;

  return compact.slice(0, 24).trimEnd();
}
