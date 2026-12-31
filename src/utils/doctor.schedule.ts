import { BookingValidationError, parseConsultationTimes, requireTimePeriod } from "./time.period.js";

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export type Schedule = Record<string, string[]>;
type ScheduleRow = { available_days: unknown; consultation_time: unknown };

export function isDayMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSchedule(input: unknown): Schedule {
  if (!isDayMap(input)) throw new BookingValidationError("schedule must map weekdays to session arrays");
  const schedule: Schedule = {};
  for (const [day, sessions] of Object.entries(input)) {
    if (!weekdays.includes(day)) throw new BookingValidationError("Invalid weekday: " + day);
    if (!Array.isArray(sessions) || !sessions.length || sessions.length > 24) {
      throw new BookingValidationError(day + " requires 1 to 24 sessions");
    }
    const periods = sessions.map(requireTimePeriod).sort((a, b) => a.startMinutes - b.startMinutes);
    if (periods.some((period, i) => i > 0 && period.startMinutes < periods[i - 1].endMinutes)) {
      throw new BookingValidationError(day + " sessions must not overlap");
    }
    schedule[day] = periods.map(({ period }) => period);
  }
  return schedule;
}

export function readSchedule(row: ScheduleRow): Schedule {
  const times = row.consultation_time;
  const schedule: Schedule = {};
  if (isDayMap(times)) {
    for (const day of weekdays) {
      if (Object.hasOwn(times, day)) schedule[day] = parseConsultationTimes(times[day]);
    }
  } else {
    // Legacy doctors use the same sessions on every available day.
    const shared = parseConsultationTimes(times);
    for (const name of parseConsultationTimes(row.available_days)) {
      const day = weekdays.find(d => d.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase());
      if (day) schedule[day] = shared;
    }
  }
  return schedule;
}

export function scheduleFields(row: ScheduleRow) {
  const schedule = readSchedule(row);
  return {
    schedule,
    available_days: Object.keys(schedule),
    consultation_time: [...new Set(Object.values(schedule).flat())],
  };
}

export function sessionsForDate(schedule: Schedule, date: string): string[] {
  return schedule[weekdays[new Date(date + "T00:00:00Z").getUTCDay()]] ?? [];
}

export function scheduledTime(schedule: Schedule, date: string, time: string): string {
  const input = requireTimePeriod(time);
  for (const slot of sessionsForDate(schedule, date)) {
    const period = requireTimePeriod(slot);
    if (period.startMinutes === input.startMinutes && period.endMinutes === input.endMinutes) return period.period;
  }
  throw new BookingValidationError("Session is not scheduled for " + date);
}
