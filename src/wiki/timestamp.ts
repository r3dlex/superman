export type IsoDateParseResult =
  { ok: true; year: number; month: number; day: number; value: string } | { ok: false; reason: string };

export type IsoTimestampParseResult = { ok: true; epochMs: number; value: string } | { ok: false; reason: string };

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

function parseCalendarDateParts(
  yearText: string,
  monthText: string,
  dayText: string,
  context: string,
): { ok: true; year: number; month: number; day: number } | { ok: false; reason: string } {
  const year = Number.parseInt(yearText, 10);
  const month = Number.parseInt(monthText, 10);
  const day = Number.parseInt(dayText, 10);
  if (month < 1 || month > 12) {
    return { ok: false, reason: `invalid calendar month ${monthText} in ${context}` };
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return { ok: false, reason: `invalid calendar day ${dayText} for ${yearText}-${monthText} in ${context}` };
  }
  return { ok: true, year, month, day };
}

export function parseIsoDate(value: string): IsoDateParseResult {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) {
    return { ok: false, reason: `expected YYYY-MM-DD calendar date, got "${value}"` };
  }
  const parsed = parseCalendarDateParts(match[1] as string, match[2] as string, match[3] as string, `"${value}"`);
  return parsed.ok ? { ...parsed, value } : parsed;
}

export function parseIsoTimestamp(value: string): IsoTimestampParseResult {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return {
      ok: false,
      reason: `date-only timestamp "${value}" is missing time and explicit UTC offset (Z or ±HH:MM)`,
    };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/u.exec(value);
  if (!match) {
    return {
      ok: false,
      reason: `invalid ISO 8601 timestamp "${value}"; expected YYYY-MM-DDTHH:MM:SS(.fraction)?(Z|±HH:MM)`,
    };
  }
  const parsedDate = parseCalendarDateParts(
    match[1] as string,
    match[2] as string,
    match[3] as string,
    `timestamp "${value}"`,
  );
  if (!parsedDate.ok) return parsedDate;
  const { year, month, day } = parsedDate;
  const hour = Number.parseInt(match[4] as string, 10);
  const minute = Number.parseInt(match[5] as string, 10);
  const second = Number.parseInt(match[6] as string, 10);
  const fraction = match[7];
  const offsetToken = match[8] as string;
  const offsetSign = match[9];
  const offsetHour = match[10] ? Number.parseInt(match[10], 10) : 0;
  const offsetMin = match[11] ? Number.parseInt(match[11], 10) : 0;

  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: `invalid time component in timestamp "${value}"` };
  }
  if (offsetHour > 23 || offsetMin > 59) {
    return { ok: false, reason: `invalid UTC offset "${offsetToken}" in timestamp "${value}"` };
  }

  const ms = fraction ? Number.parseInt(fraction.slice(0, 3).padEnd(3, "0"), 10) : 0;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const offsetMinutes = (offsetSign === "-" ? -1 : 1) * (offsetHour * 60 + offsetMin);
  return { ok: true, epochMs: date.getTime() - offsetMinutes * 60_000, value };
}
