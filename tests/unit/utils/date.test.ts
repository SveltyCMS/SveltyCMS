/**
 * @file tests/unit/utils/date.test.ts
 * @description Tests for date utility functions
 *
 * Tests:
 * - Type guards
 * - Conversions
 * - Formatting
 * - Edge cases
 */

import {
  dateToISODateString,
  formatDisplayDate,
  formatRelativeDate,
  formatDisplayNumber,
  getActiveUiLocale,
  hasIsoDateTimePrefix,
  isISODateString,
  isoDateStringToDate,
  nowISODateString,
  parseISODateStringStrict,
  ReadableExpireIn,
  getCurrentDate,
  toISOString,
} from "@src/utils/date";

describe("Date Utils - Type Guards", () => {
  it("should validate ISO date strings", () => {
    expect(isISODateString("2025-01-20T12:00:00.000Z")).toBe(true);
    expect(isISODateString("2025-01-20")).toBe(true);
    expect(isISODateString("invalid")).toBe(false);
    expect(isISODateString(123)).toBe(false);
    expect(isISODateString(null)).toBe(false);
  });

  it("detects YYYY-MM-DDTHH:mm:ss prefixes without regex", () => {
    expect(hasIsoDateTimePrefix("2025-01-20T12:00:00.000Z")).toBe(true);
    expect(hasIsoDateTimePrefix("2025-01-20")).toBe(false);
    expect(hasIsoDateTimePrefix("not-a-date")).toBe(false);
    expect(hasIsoDateTimePrefix("2025/01/20T12:00:00")).toBe(false);
  });

  it("should convert Date to ISO date string", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");
    const result = dateToISODateString(date);

    expect(result).toBe("2025-01-20T12:00:00.000Z" as any);
    expect(isISODateString(result)).toBe(true);
  });
});

describe("Date Utils - Conversions", () => {
  it("should convert various inputs to ISO string", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");

    // Date object
    expect(toISOString(date)).toBe("2025-01-20T12:00:00.000Z" as any);

    // ISO string
    expect(toISOString("2025-01-20T12:00:00.000Z" as any)).toBe("2025-01-20T12:00:00.000Z" as any);

    // Timestamp
    expect(toISOString(date.getTime())).toBe("2025-01-20T12:00:00.000Z" as any);
  });

  it("should get current time as ISO string", () => {
    const now = nowISODateString();

    expect(isISODateString(now)).toBe(true);
    expect(typeof now).toBe("string");
  });

  it("should convert ISO string back to Date", () => {
    const isoString = "2025-01-20T12:00:00.000Z" as any;
    const date = isoDateStringToDate(isoString);

    expect(date instanceof Date).toBe(true);
    expect(date.toISOString()).toBe(isoString);
  });
});

describe("Date Utils - Formatting", () => {
  it("should format display date with default options", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");
    const formatted = formatDisplayDate(date);

    expect(formatted).toContain("2025");
  });

  it("should format display date with locale", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");

    const enFormatted = formatDisplayDate(date, "en");
    const deFormatted = formatDisplayDate(date, "de");

    expect(enFormatted).not.toBe(deFormatted);
  });

  it("should format display date with custom options", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");
    const formatted = formatDisplayDate(date, "en", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    expect(formatted).toContain("2025");
    expect(formatted).toContain("January");
  });

  it("should format relative dates", () => {
    const now = new Date();

    // Just now
    expect(formatRelativeDate(now)).toContain("now");

    // 5 minutes ago
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);
    const relative = formatRelativeDate(fiveMinutesAgo);
    expect(typeof relative).toBe("string");
  });

  it("treats Date, ISO-string and timestamp inputs as the same instant", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");

    const fromDate = formatDisplayDate(date);
    const fromString = formatDisplayDate("2025-01-20T12:00:00.000Z");
    const fromTimestamp = formatDisplayDate(date.getTime());

    expect(fromDate.length).toBeGreaterThan(0);
    // Equality across input types is the real contract — "is a non-empty string"
    // also held for an implementation that returned a constant.
    expect(fromString).toBe(fromDate);
    expect(fromTimestamp).toBe(fromDate);
  });

  it("should safely resolve active UI locale without throwing", () => {
    const locale = getActiveUiLocale();
    expect(typeof locale).toBe("string");
    expect(locale.length).toBeGreaterThan(0);
  });

  it("should format display numbers with locale awareness", () => {
    const num = 1234567.89;
    const enNum = formatDisplayNumber(num, "en");
    const deNum = formatDisplayNumber(num, "de");

    expect(enNum).toContain("1,234,567.89");
    expect(deNum).toContain("1.234.567,89");
  });
});

describe("Date Utils - Edge Cases", () => {
  it("should handle leap year dates", () => {
    const leapDate = new Date("2024-02-29T00:00:00.000Z");
    const isoString = dateToISODateString(leapDate);

    expect(isoString).toBe("2024-02-29T00:00:00.000Z" as any);
  });

  it("should handle timezone-aware conversions", () => {
    const date = new Date("2025-01-20T12:00:00.000Z");
    const isoString = dateToISODateString(date);

    // Should always return UTC
    expect(isoString).toContain("Z");
  });

  it("should handle Unix epoch", () => {
    const epoch = new Date(0);
    const isoString = dateToISODateString(epoch);

    expect(isoString).toBe("1970-01-01T00:00:00.000Z" as any);
  });

  it("should handle far future dates", () => {
    const futureDate = new Date("2099-12-31T23:59:59.999Z");
    const isoString = dateToISODateString(futureDate);

    expect(isoString).toBe("2099-12-31T23:59:59.999Z" as any);
  });
});

describe("Date Utils — Property-Based Round-Trip", () => {
  it("dateToISODateString → new Date → toISOString preserves value", () => {
    const dates = [
      new Date(),
      new Date("2026-01-01"),
      new Date("1970-01-01"),
      new Date("2099-12-31"),
      new Date(0),
      new Date(1_700_000_000_000),
    ];
    for (const d of dates) {
      const iso = dateToISODateString(d);
      const back = new Date(iso);
      expect(dateToISODateString(back)).toBe(iso);
    }
  });

  it("ReadableExpireIn formats remaining duration accurately", () => {
    // 3600s = 1h
    expect(ReadableExpireIn("3600")).toBe("1h");
    // 86400s = 1d
    expect(ReadableExpireIn("86400")).toBe("1d");
    // 90060s = 1d 1h 1m
    expect(ReadableExpireIn("90060")).toBe("1d 1h 1m");
    // invalid or 0
    expect(ReadableExpireIn("0")).toBe("");
    expect(ReadableExpireIn("invalid")).toBe("");
  });

  it("getCurrentDate returns YYYY-MM-DD matching nowISODateString", () => {
    const today = getCurrentDate();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(today).toBe(nowISODateString().slice(0, 10));
  });
});

describe("isoDateStringToDate invalid input", () => {
  it("does not manufacture the current timestamp for a corrupt ISO string", () => {
    const before = Date.now();
    const result = isoDateStringToDate("not-a-date");
    const after = Date.now();

    // A corrupt string must not resolve to a live timestamp.
    expect(Number.isNaN(result.getTime())).toBe(true);
    // Belt-and-braces: the returned value must not be a "now"-like timestamp.
    expect(result.getTime() >= before && result.getTime() <= after).toBe(false);
  });

  it("keeps parsing valid ISO strings", () => {
    const valid = "2025-01-20T12:00:00.000Z";
    expect(isISODateString(valid)).toBe(true);
    expect(isoDateStringToDate(valid).toISOString()).toBe(valid);
  });

  it("returns null from the strict parser for invalid input", () => {
    expect(parseISODateStringStrict("not-a-date")).toBeNull();
    expect(parseISODateStringStrict("2025-02-30")).toBeNull();
  });

  it("returns a Date from the strict parser for valid input", () => {
    const valid = "2025-01-20T12:00:00.000Z";
    expect(parseISODateStringStrict(valid)?.toISOString()).toBe(valid);
  });
});
