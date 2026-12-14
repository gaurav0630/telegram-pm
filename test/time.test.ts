import { describe, expect, it } from "vitest";
import { formatLocal, inQuietHours, localDateKey, localParts, parseDue, zonedToUtc } from "../src/time.js";

describe("time helpers", () => {
  it("converts local wall time to UTC (IST is +5:30)", () => {
    expect(zonedToUtc(2026, 12, 18, 18, 0, "Asia/Kolkata").toISOString()).toBe("2026-12-18T12:30:00.000Z");
  });

  it("handles DST zones on both sides of the change", () => {
    // New York: EDT (-4) in July, EST (-5) in December.
    expect(zonedToUtc(2026, 7, 1, 9, 0, "America/New_York").toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(zonedToUtc(2026, 12, 1, 9, 0, "America/New_York").toISOString()).toBe("2026-12-01T14:00:00.000Z");
  });

  it("parses date-only deadlines as end of working day, local", () => {
    expect(parseDue("2026-12-18", "Asia/Kolkata")?.toISOString()).toBe("2026-12-18T12:30:00.000Z");
    expect(parseDue("2026-12-18T14:00", "Asia/Kolkata")?.toISOString()).toBe("2026-12-18T08:30:00.000Z");
    expect(parseDue("2026-12-18T14:00:00Z", "Asia/Kolkata")?.toISOString()).toBe("2026-12-18T14:00:00.000Z");
    expect(parseDue("next friday", "Asia/Kolkata")).toBeNull();
  });

  it("reads local parts, date keys and formats", () => {
    const d = new Date("2026-12-13T20:00:00Z"); // Mon 14 Dec 01:30 IST
    expect(localParts(d, "Asia/Kolkata")).toMatchObject({ day: 14, hour: 1, minute: 30, weekday: 1 });
    expect(localDateKey(d, "Asia/Kolkata")).toBe("2026-12-14");
    expect(formatLocal(d, "Asia/Kolkata")).toBe("Mon 14 Dec, 01:30");
  });

  it("quiet hours wrap around midnight", () => {
    expect(inQuietHours(22, 20, 9)).toBe(true);
    expect(inQuietHours(3, 20, 9)).toBe(true);
    expect(inQuietHours(9, 20, 9)).toBe(false);
    expect(inQuietHours(13, 12, 14)).toBe(true);
    expect(inQuietHours(13, 9, 9)).toBe(false);
  });
});
