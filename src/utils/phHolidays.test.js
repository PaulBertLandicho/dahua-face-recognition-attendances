import {
  buildMonthCalendarCells,
  computeEasterSundayUtc,
  computeNationalHeroesDay,
  extractYearMonthFromDate,
  getBuiltinPhHolidaysForYear,
  getPhHolidaysForRange,
  isRestDay,
  mergeDetectedHolidays,
  normalizeHolidayDate,
} from "./phHolidays";

describe("phHolidays utility", () => {
  test("computes Easter Sunday and Holy Week holidays accurately for 2026", () => {
    const easter2026 = computeEasterSundayUtc(2026);
    expect(easter2026.toISOString().slice(0, 10)).toBe("2026-04-05");

    const holidays = getBuiltinPhHolidaysForYear(2026);
    const byDate = new Map(holidays.map((h) => [h.date, h]));

    expect(byDate.get("2026-04-02")?.name).toBe("Maundy Thursday");
    expect(byDate.get("2026-04-02")?.type).toBe("regular");
    expect(byDate.get("2026-04-03")?.name).toBe("Good Friday");
    expect(byDate.get("2026-04-03")?.type).toBe("regular");
    expect(byDate.get("2026-04-04")?.name).toBe("Black Saturday");
    expect(byDate.get("2026-04-04")?.type).toBe("special");
    expect(byDate.get("2026-04-04")?.isRestDay).toBe(true);
  });

  test("computes National Heroes Day as the last Monday of August", () => {
    expect(computeNationalHeroesDay(2026)).toBe("2026-08-31");
    expect(computeNationalHeroesDay(2025)).toBe("2025-08-25");
  });

  test("marks Saturday and Sunday as Rest Days and Monday-Friday as working days", () => {
    // 2026-12-07 is Monday ... 2026-12-13 is Sunday
    expect(isRestDay("2026-12-07")).toBe(false); // Mon
    expect(isRestDay("2026-12-11")).toBe(false); // Fri
    expect(isRestDay("2026-12-12")).toBe(true); // Sat
    expect(isRestDay("2026-12-13")).toBe(true); // Sun
  });

  test("builds Mon-first calendar grid with Sat and Sun in columns 5 and 6", () => {
    const cells = buildMonthCalendarCells(2026, 12);
    expect(cells.length % 7).toBe(0);

    // 2026-12-01 is Tuesday -> index 1 (after 1 Monday padding cell)
    expect(cells[0].isPadding).toBe(true);
    expect(cells[1].date).toBe("2026-12-01");
    expect(cells[1].isRestDay).toBe(false);

    // 2026-12-05 is Saturday (col 5), 2026-12-06 is Sunday (col 6)
    expect(cells[5].date).toBe("2026-12-05");
    expect(cells[5].isRestDay).toBe(true);
    expect(cells[6].date).toBe("2026-12-06");
    expect(cells[6].isRestDay).toBe(true);
  });

  test("detects December 2026 cutoff holidays for payroll reminder banner", () => {
    const firstHalf = getPhHolidaysForRange("2026-12-01", "2026-12-15");
    expect(firstHalf.map((h) => h.date)).toEqual(["2026-12-08"]);
    expect(firstHalf[0].type).toBe("special");

    const secondHalf = getPhHolidaysForRange("2026-12-16", "2026-12-31");
    expect(secondHalf.map((h) => h.date)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2026-12-30",
      "2026-12-31",
    ]);
  });

  test("flags double regular holiday when two regular holidays fall on the same date", () => {
    // 2020: Maundy Thursday fell on April 9 (Araw ng Kagitingan)
    const holidays2020 = getBuiltinPhHolidaysForYear(2020);
    const apr9 = holidays2020.find((h) => h.date === "2020-04-09");
    expect(apr9).toBeDefined();
    expect(apr9.type).toBe("regular");
    expect(apr9.isDoubleHoliday).toBe(true);
    expect(apr9.name).toContain("Araw ng Kagitingan");
    expect(apr9.name).toContain("Maundy Thursday");
  });

  test("merges remote API supplements without duplicating existing dates", () => {
    const builtin = getBuiltinPhHolidaysForYear(2026);
    const merged = mergeDetectedHolidays(builtin, [
      { date: "2026-12-25", name: "Christmas Day", type: "regular", source: "api" },
      { date: "2026-08-28", name: "Cagayan de Oro Charter Day", type: "special", source: "api" },
    ]);
    const dec25 = merged.filter((h) => h.date === "2026-12-25");
    expect(dec25).toHaveLength(1);
    expect(dec25[0].source).toBe("builtin+api");

    const aug28 = merged.find((h) => h.date === "2026-08-28");
    expect(aug28).toBeDefined();
    expect(aug28.type).toBe("special");
  });

  test("normalizes dates and extracts year/month accurately", () => {
    expect(normalizeHolidayDate("2026-12-25T00:00:00.000Z")).toBe("2026-12-25");
    expect(extractYearMonthFromDate("2026-11-30")).toEqual({ year: 2026, month: 11, day: 30 });
  });
});
