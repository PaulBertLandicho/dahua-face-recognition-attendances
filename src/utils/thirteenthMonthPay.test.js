import {
  MIN_THIRTEENTH_MONTH_YEAR,
  computeThirteenthMonthRecords,
  getAvailableThirteenthMonthYears,
  getDefaultThirteenthMonthYear,
  getThirteenthMonthCutoffBounds,
  parsePayrollPeriodRange,
} from "./thirteenthMonthPay";

describe("thirteenthMonthPay utility (2027+ strict)", () => {
  test("never includes year 2026 in available years or default year", () => {
    expect(MIN_THIRTEENTH_MONTH_YEAR).toBe(2027);
    expect(getDefaultThirteenthMonthYear(2026)).toBe(2027);
    expect(getDefaultThirteenthMonthYear(2027)).toBe(2027);
    expect(getDefaultThirteenthMonthYear(2028)).toBe(2028);

    const yearsFrom2026 = getAvailableThirteenthMonthYears(2026);
    expect(yearsFrom2026[0]).toBe(2027);
    expect(yearsFrom2026).not.toContain(2026);

    expect(getThirteenthMonthCutoffBounds(2026, "full-year")).toBeNull();
    expect(getThirteenthMonthCutoffBounds(2027, "full-year")).toEqual({
      year: 2027,
      start: "2027-01-01",
      end: "2027-12-31",
      label: "Jan 1 – Dec 31, 2027",
    });
    expect(getThirteenthMonthCutoffBounds(2027, "dec-15")).toEqual({
      year: 2027,
      start: "2027-01-01",
      end: "2027-12-15",
      label: "Jan 1 – Dec 15, 2027",
    });
  });

  test("strictly ignores 2026 payroll periods and returns empty when year=2026", () => {
    const persons = [{ id: "2", name: "Nathan", department: "IT-STAFF", daily_rate: 600, archived: 0 }];
    const periods = [
      { id: "p1", person_id: "2", period: "2026-12-01_to_2026-12-15", days_present: 12, daily_rate: 600, released: 1 },
      { id: "p2", person_id: "2", period: "2027-01-01_to_2027-01-15", days_present: 10, daily_rate: 600, released: 1 },
    ];

    expect(computeThirteenthMonthRecords({ persons, payrollPeriods: periods, year: 2026 })).toEqual([]);

    const rows2027 = computeThirteenthMonthRecords({ persons, payrollPeriods: periods, year: 2027 });
    expect(rows2027).toHaveLength(1);
    expect(rows2027[0].totalDaysPresent).toBe(10);
    expect(rows2027[0].totalBasicSalary).toBe(6000);
    expect(rows2027[0].thirteenthMonthPay).toBe(500); // 6000 / 12
  });

  test("computes pure basic pay (days_present * daily_rate / 12) WITHOUT subtracting late deductions", () => {
    const persons = [{ id: "7", name: "Ruby", department: "ACCOUNTING/SALES", daily_rate: 550, archived: 0 }];
    const periods = [
      {
        id: "p-jan-1",
        person_id: "7",
        period: "2027-01-01_to_2027-01-15",
        days_present: 11,
        daily_rate: 550,
        late_penalty: 250,
        total_late_deduction: 250,
        total_deductions: 800,
        gross: 7500, // includes OT/holiday
        net: 6700,
        released: 1,
      },
      {
        id: "p-jul-1",
        person_id: "7",
        period: "2027-07-01_to_2027-07-15",
        days_present: 10,
        daily_rate: 600, // mid-year raise
        late_penalty: 100,
        total_late_deduction: 100,
        total_deductions: 500,
        gross: 6000,
        net: 5500,
        released: 1,
      },
    ];

    const [ruby] = computeThirteenthMonthRecords({ persons, payrollPeriods: periods, year: 2027 });
    // Jan: 11 * 550 = 6050; Jul: 10 * 600 = 6000 -> total = 12050 (late deductions NOT subtracted)
    expect(ruby.totalBasicSalary).toBe(12050);
    expect(ruby.thirteenthMonthPay).toBe(1004.17); // 12050 / 12 = 1004.1666 -> 1004.17
    expect(ruby.monthsWorked).toBe(2);
    expect(ruby.isEligible).toBe(true);
    expect(ruby.monthlyBreakdown[0].basicPay).toBe(6050);
    expect(ruby.monthlyBreakdown[6].basicPay).toBe(6000);
  });

  test("respects department exclusions and early Dec 15 cutoff mode", () => {
    const persons = [
      { id: "2", name: "Nathan", department: "IT-STAFF", daily_rate: 600, archived: 0 },
      { id: "15", name: "Rodel", department: "ON CALL- TECHNICAL PERSONNEL I", daily_rate: 500, archived: 0 },
    ];
    const periods = [
      { id: "a", person_id: "2", period: "2027-12-01_to_2027-12-15", days_present: 10, daily_rate: 600, released: 1 },
      { id: "b", person_id: "2", period: "2027-12-16_to_2027-12-31", days_present: 10, daily_rate: 600, released: 1 },
      { id: "c", person_id: "15", period: "2027-12-01_to_2027-12-15", days_present: 10, daily_rate: 500, released: 1 },
    ];

    const rows = computeThirteenthMonthRecords({
      persons,
      payrollPeriods: periods,
      year: 2027,
      cutoffMode: "dec-15",
      excludedDepartments: ["ON CALL- TECHNICAL PERSONNEL I"],
    });

    const nathan = rows.find((r) => r.personId === "2");
    const rodel = rows.find((r) => r.personId === "15");

    // Dec 16-31 excluded in dec-15 mode
    expect(nathan.totalBasicSalary).toBe(6000);
    expect(nathan.isEligible).toBe(true);
    expect(nathan.isDepartmentExcluded).toBe(false);

    // Rodel excluded by department rule
    expect(rodel.isDepartmentExcluded).toBe(true);
    expect(rodel.isEligible).toBe(false);
    expect(rodel.status).toBe("excluded");
  });

  test("excludes unreleased payroll periods by default unless includeUnreleased is true", () => {
    const persons = [{ id: "11", name: "Roy", department: "UTILITY", daily_rate: 500, archived: 0 }];
    const periods = [
      { id: "r1", person_id: "11", period: "2027-02-01_to_2027-02-15", days_present: 10, daily_rate: 500, released: 0 },
    ];

    const [releasedOnly] = computeThirteenthMonthRecords({
      persons,
      payrollPeriods: periods,
      year: 2027,
      includeUnreleased: false,
    });
    expect(releasedOnly.totalBasicSalary).toBe(0);

    const [withUnreleased] = computeThirteenthMonthRecords({
      persons,
      payrollPeriods: periods,
      year: 2027,
      includeUnreleased: true,
    });
    expect(withUnreleased.totalBasicSalary).toBe(5000);
    expect(withUnreleased.thirteenthMonthPay).toBe(416.67);
  });

  test("prevents overlapping unreleased draft periods from double-counting dates", () => {
    const persons = [{ id: "2", name: "Nathan", department: "IT-STAFF", daily_rate: 600, archived: 0 }];
    const periods = [
      { id: "rel", person_id: "2", period: "2027-10-29_to_2027-11-11", days_present: 10, daily_rate: 600, released: 1 },
      { id: "draft-overlap", person_id: "2", period: "2027-11-01_to_2027-11-15", days_present: 10, daily_rate: 600, released: 0 },
      { id: "draft-clean", person_id: "2", period: "2027-11-16_to_2027-11-30", days_present: 10, daily_rate: 600, released: 0 },
    ];

    const [nathan] = computeThirteenthMonthRecords({
      persons,
      payrollPeriods: periods,
      year: 2027,
      includeUnreleased: true,
    });
    // Should count released (6000) + non-overlapping draft (6000) = 12000, skipping the overlapping draft
    expect(nathan.totalBasicSalary).toBe(12000);
    expect(nathan.thirteenthMonthPay).toBe(1000);
  });

  test("parses payroll period strings cleanly", () => {
    expect(parsePayrollPeriodRange("2027-03-01_to_2027-03-15")).toEqual({
      start: "2027-03-01",
      end: "2027-03-15",
      startYear: 2027,
      startMonth: 3,
      endYear: 2027,
      endMonth: 3,
    });
  });
});
