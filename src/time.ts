// Timezone math on top of Intl, no dependency. Projects store an IANA timezone;
// quiet hours, weekends, digest time and "Friday" are all local to it.

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function localParts(date: Date, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of partsFormatter(tz).formatToParts(date)) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    weekday: WEEKDAYS[out.weekday ?? "Sun"] ?? 0,
  };
}

/** Local calendar date, e.g. "2026-12-14". Used as the digest period key. */
export function localDateKey(date: Date, tz: string): string {
  const p = localParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function offsetMs(date: Date, tz: string): number {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(date.getTime() / 60_000) * 60_000;
}

/** The UTC instant at which the wall clock in `tz` shows the given local time. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let result = guess - offsetMs(new Date(guess), tz);
  // Second pass fixes the guess when it straddles a DST change.
  result = guess - offsetMs(new Date(result), tz);
  return new Date(result);
}

/** Default time of day for a date-only deadline ("by Friday" = Friday evening). */
export const DEFAULT_DUE_HOUR = 18;

/**
 * Parse a deadline the LLM or a user produced. Accepts:
 *  - "2026-12-18"               -> 18:00 local
 *  - "2026-12-18T14:00"         -> 14:00 local
 *  - "2026-12-18T14:00:00Z" / with offset -> that instant
 * Returns null for anything else.
 */
export function parseDue(input: string, tz: string): Date | null {
  const s = input.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return zonedToUtc(+m[1]!, +m[2]!, +m[3]!, DEFAULT_DUE_HOUR, 0, tz);
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (m) return zonedToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, tz);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Fri 18 Dec, 18:00" in the project's timezone. */
export function formatLocal(date: Date, tz: string, withTime = true): string {
  const p = localParts(date, tz);
  const base = `${DAY_NAMES[p.weekday]} ${p.day} ${MONTHS[p.month - 1]}`;
  return withTime ? `${base}, ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}` : base;
}

/** True if `hour` falls in [start, end), handling windows that wrap midnight (20 -> 9). */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function isWeekend(weekday: number): boolean {
  return weekday === 0 || weekday === 6;
}

export function hoursBetween(a: Date | string, b: Date | string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 3_600_000;
}
