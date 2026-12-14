// The app's single source of "now". Everything time-dependent (policy, digests,
// timestamps written to the DB) reads this, so a demo can fast-forward a day
// in seconds and tests can pin time.

let offsetMs = 0;

export function now(): Date {
  return new Date(Date.now() + offsetMs);
}

export function nowIso(): string {
  return now().toISOString();
}

/** Shift the clock forward (or back). Admin/demo use only. */
export function advanceClock(hours: number): void {
  offsetMs += hours * 3_600_000;
}

export function setClockOffsetHours(hours: number): void {
  offsetMs = hours * 3_600_000;
}

export function clockOffsetHours(): number {
  return offsetMs / 3_600_000;
}
