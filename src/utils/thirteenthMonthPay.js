// src/utils/thirteenthMonthPay.js
// Official 13th Month Pay calculation engine (PD 851 / DOLE compliant).
// - Strictly starts January 1, 2027 (year 2026 is completely excluded).
// - Uses pure basic salary earned: SUM(days_present * daily_rate) / 12.
// - Does NOT subtract late deductions, and excludes OT, holiday premiums,
//   cash advances, and government deductions.

export const MIN_THIRTEENTH_MONTH_YEAR = 2027;

export const THIRTEENTH_MONTH_NAMES = [
  { month: 1, name: "January", short: "Jan" },
  { month: 2, name: "February", short: "Feb" },
  { month: 3, name: "March", short: "Mar" },
  { month: 4, name: "April", short: "Apr" },
  { month: 5, name: "May", short: "May" },
  { month: 6, name: "June", short: "Jun" },
  { month: 7, name: "July", short: "Jul" },
  { month: 8, name: "August", short: "Aug" },
  { month: 9, name: "September", short: "Sep" },
  { month: 10, name: "October", short: "Oct" },
  { month: 11, name: "November", short: "Nov" },
  { month: 12, name: "December", short: "Dec" },
];

export function round2(val) {
  return Math.round(Number(val || 0) * 100) / 100;
}

export function normalizeDepartmentKey(dept) {
  return String(dept || "").trim().toLowerCase();
}

/**
 * Return selectable years starting strictly from 2027 (never includes 2026).
 */
export function getAvailableThirteenthMonthYears(referenceYear = new Date().getFullYear()) {
  const ref = Number.isFinite(Number(referenceYear)) ? Number(referenceYear) : MIN_THIRTEENTH_MONTH_YEAR;
  const maxYear = Math.max(MIN_THIRTEENTH_MONTH_YEAR + 3, ref + 2);
  const years = [];
  for (let y = MIN_THIRTEENTH_MONTH_YEAR; y <= maxYear; y++) {
    years.push(y);
  }
  return years;
}

/**
 * Return default selected year (clamped to >= 2027).
 */
export function getDefaultThirteenthMonthYear(referenceYear = new Date().getFullYear()) {
  const ref = Number(referenceYear);
  if (!Number.isFinite(ref) || ref < MIN_THIRTEENTH_MONTH_YEAR) {
    return MIN_THIRTEENTH_MONTH_YEAR;
  }
  return ref;
}

/**
 * Parse a payroll_periods.period string like "2027-01-01_to_2027-01-15" into start/end YMD dates.
 */
export function parsePayrollPeriodRange(periodStr) {
  if (!periodStr) return null;
  const matches = Array.from(String(periodStr).matchAll(/(\d{4})-(\d{2})-(\d{2})/g));
  if (matches.length === 0) return null;

  const first = matches[0];
  const last = matches.length >= 2 ? matches[1] : matches[0];
  const start = `${first[1]}-${first[2]}-${first[3]}`;
  const end = `${last[1]}-${last[2]}-${last[3]}`;

  return {
    start,
    end,
    startYear: parseInt(first[1], 10),
    startMonth: parseInt(first[2], 10),
    endYear: parseInt(last[1], 10),
    endMonth: parseInt(last[2], 10),
  };
}

/**
 * Return inclusive date range boundaries for the requested 13th month year & cutoff mode.
 * Returns null if year < 2027.
 */
export function getThirteenthMonthCutoffBounds(year, cutoffMode = "full-year") {
  const y = parseInt(year, 10);
  if (!Number.isInteger(y) || y < MIN_THIRTEENTH_MONTH_YEAR) {
    return null;
  }
  const start = `${y}-01-01`;
  const end = cutoffMode === "dec-15" ? `${y}-12-15` : `${y}-12-31`;
  return {
    year: y,
    start,
    end,
    label: cutoffMode === "dec-15" ? `Jan 1 – Dec 15, ${y}` : `Jan 1 – Dec 31, ${y}`,
  };
}

function createEmptyMonthlyBreakdown() {
  return THIRTEENTH_MONTH_NAMES.map((m) => ({
    month: m.month,
    monthName: m.name,
    shortName: m.short,
    daysPresent: 0,
    basicPay: 0,
    averageDailyRate: 0,
    periodsCount: 0,
    releasedPeriodsCount: 0,
    periods: [],
  }));
}

/**
 * Compute 13th Month Pay records for employees for a given calendar year (>= 2027).
 *
 * Pure basic pay formula (no late deductions):
 *   periodBasicPay = round2(days_present * daily_rate)
 *   totalBasicSalary = SUM(periodBasicPay across Jan..Dec within cutoff)
 *   thirteenthMonthPay = round2(max(0, totalBasicSalary + adjustment) / 12)
 */
export function computeThirteenthMonthRecords({
  persons = [],
  payrollPeriods = [],
  releasedPayouts = [],
  year = MIN_THIRTEENTH_MONTH_YEAR,
  cutoffMode = "full-year",
  includeUnreleased = false,
  includeArchived = false,
  excludedDepartments = [],
  adjustmentsByPersonId = {},
} = {}) {
  const bounds = getThirteenthMonthCutoffBounds(year, cutoffMode);
  if (!bounds) {
    return [];
  }

  const excludedDeptSet = new Set(
    (Array.isArray(excludedDepartments)
      ? excludedDepartments
      : Array.from(excludedDepartments || [])
    )
      .map(normalizeDepartmentKey)
      .filter(Boolean)
  );

  // Index existing released 13th-month payouts by person_id for this year
  const payoutByPersonMap = new Map();
  for (const p of releasedPayouts || []) {
    if (!p || Number(p.year) !== bounds.year) continue;
    payoutByPersonMap.set(String(p.person_id), p);
  }

  // Group qualifying payroll_periods by person_id (strictly >= 2027-01-01 and within cutoff)
  const periodsByPersonMap = new Map();
  for (const row of payrollPeriods || []) {
    if (!row || !row.person_id) continue;
    const isReleased = Boolean(Number(row.released));
    if (!includeUnreleased && !isReleased) continue;

    const range = parsePayrollPeriodRange(row.period);
    if (!range) continue;

    // Strict exclusion of any 2026 (or prior) period and out-of-range cutoffs
    if (range.startYear < MIN_THIRTEENTH_MONTH_YEAR) continue;
    if (range.start < bounds.start || range.end > bounds.end) continue;

    const pid = String(row.person_id);
    if (!periodsByPersonMap.has(pid)) {
      periodsByPersonMap.set(pid, []);
    }
    periodsByPersonMap.get(pid).push({ row, range, isReleased });
  }

  // Filter eligible employee list (exclude pure portal admin/secretary accounts without employee records)
  const employeeList = (persons || []).filter((person) => {
    if (!person || !person.id) return false;
    const role = String(person.role || "").trim().toLowerCase();
    if (role === "admin" || role === "secretary") return false;
    const isArchived = Boolean(Number(person.archived));
    if (!includeArchived && isArchived) return false;
    return true;
  });

  return employeeList
    .map((person) => {
      const pid = String(person.id);
      const deptKey = normalizeDepartmentKey(person.department);
      const isDepartmentExcluded = Boolean(deptKey && excludedDeptSet.has(deptKey));
      const existingPayout = payoutByPersonMap.get(pid) || null;
      const isReleasedPayout = Boolean(existingPayout && Number(existingPayout.released) !== 0);

      const monthly = createEmptyMonthlyBreakdown();
      const matchedPeriods = periodsByPersonMap.get(pid) || [];

      // Sort: released periods first, then standard shorter cutoffs, then chronologically.
      // Prevent overlapping draft/unreleased periods from double-counting the same dates.
      const sortedPeriods = [...matchedPeriods].sort((a, b) => {
        if (a.isReleased !== b.isReleased) return a.isReleased ? -1 : 1;
        if (a.range.start !== b.range.start) return a.range.start.localeCompare(b.range.start);
        return a.range.end.localeCompare(b.range.end);
      });

      const seenPeriodKeys = new Set();
      const acceptedRanges = [];
      for (const entry of sortedPeriods) {
        const periodKey = String(entry.row.period || "").trim();
        if (!periodKey || seenPeriodKeys.has(periodKey)) continue;

        const overlapsAccepted = acceptedRanges.some(
          (r) => entry.range.start <= r.end && entry.range.end >= r.start
        );
        // Never let an unreleased draft overlap an already accepted cutoff
        if (!entry.isReleased && overlapsAccepted) continue;

        seenPeriodKeys.add(periodKey);
        acceptedRanges.push(entry.range);

        const daysPresent = Math.max(0, Number(entry.row.days_present || 0));
        const dailyRate = Math.max(0, Number(entry.row.daily_rate || person.daily_rate || 0));
        // Pure basic pay only — explicitly ignores late_penalty / total_late_deduction / OT / holiday
        const periodBasicPay = round2(daysPresent * dailyRate);

        const bucketIdx = Math.min(11, Math.max(0, entry.range.startMonth - 1));
        const bucket = monthly[bucketIdx];
        bucket.daysPresent = round2(bucket.daysPresent + daysPresent);
        bucket.basicPay = round2(bucket.basicPay + periodBasicPay);
        bucket.periodsCount += 1;
        if (entry.isReleased) bucket.releasedPeriodsCount += 1;
        bucket.periods.push({
          id: entry.row.id || null,
          period: periodKey,
          daysPresent,
          dailyRate,
          basicPay: periodBasicPay,
          released: entry.isReleased,
        });
      }

      for (const bucket of monthly) {
        if (bucket.daysPresent > 0) {
          bucket.averageDailyRate = round2(bucket.basicPay / bucket.daysPresent);
        }
      }

      const monthsWorked = monthly.filter((m) => m.daysPresent > 0 || m.basicPay > 0).length;
      const totalDaysPresent = round2(monthly.reduce((acc, m) => acc + m.daysPresent, 0));
      const totalBasicSalary = round2(monthly.reduce((acc, m) => acc + m.basicPay, 0));

      const draftAdj = adjustmentsByPersonId[pid] || null;
      const adjustment = isReleasedPayout
        ? round2(Number(existingPayout.adjustment || 0))
        : round2(Number(draftAdj?.amount || 0));
      const adjustmentNote = isReleasedPayout
        ? existingPayout.adjustment_note || ""
        : draftAdj?.note || "";

      const adjustedBasicSalary = round2(Math.max(0, totalBasicSalary + adjustment));
      const computedThirteenthMonth = round2(adjustedBasicSalary / 12);

      // If already released, preserve locked payout numbers
      const finalBasicSalary = isReleasedPayout
        ? round2(Number(existingPayout.total_basic_salary || totalBasicSalary))
        : totalBasicSalary;
      const finalThirteenthMonth = isReleasedPayout
        ? round2(Number(existingPayout.thirteenth_month_pay || computedThirteenthMonth))
        : computedThirteenthMonth;
      const finalMonthsWorked = isReleasedPayout
        ? Number(existingPayout.months_worked || monthsWorked)
        : monthsWorked;
      const finalDaysPresent = isReleasedPayout
        ? round2(Number(existingPayout.total_days_present || totalDaysPresent))
        : totalDaysPresent;
      const finalMonthlyBreakdown =
        isReleasedPayout && Array.isArray(existingPayout.monthly_breakdown)
          ? existingPayout.monthly_breakdown
          : monthly;

      const isEligible = !isDepartmentExcluded && finalMonthsWorked >= 1 && finalBasicSalary > 0;

      let status = "scheduled";
      if (isReleasedPayout) {
        status = "released";
      } else if (isDepartmentExcluded) {
        status = "excluded";
      } else if (isEligible) {
        status = "eligible";
      } else if (finalDaysPresent > 0) {
        status = "accruing";
      }

      return {
        personId: pid,
        name: person.name || `Employee ${pid}`,
        department: person.department || "Unassigned",
        dailyRate: Number(person.daily_rate || 0),
        archived: Boolean(Number(person.archived)),
        year: bounds.year,
        cutoffMode,
        cutoffLabel: bounds.label,
        monthsWorked: finalMonthsWorked,
        totalDaysPresent: finalDaysPresent,
        totalBasicSalary: finalBasicSalary,
        adjustment,
        adjustmentNote,
        thirteenthMonthPay: finalThirteenthMonth,
        monthlyBreakdown: finalMonthlyBreakdown,
        isDepartmentExcluded,
        isEligible,
        released: isReleasedPayout,
        releasedBy: existingPayout?.released_by || null,
        releasedAt: existingPayout?.released_at || null,
        payoutId: existingPayout?.id || null,
        status,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
