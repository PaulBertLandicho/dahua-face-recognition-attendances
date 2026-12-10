// src/utils/phHolidays.js
// Philippine Regular & Special Non-Working Holiday auto-detection,
// Mon-Fri workweek / Sat-Sun rest-day calendar grid helpers, and range queries.

const CHINESE_NEW_YEAR_DATES = {
  2024: "2024-02-10",
  2025: "2025-01-29",
  2026: "2026-02-17",
  2027: "2027-02-06",
  2028: "2028-01-26",
  2029: "2029-02-13",
  2030: "2030-02-03",
  2031: "2031-01-23",
  2032: "2032-02-11",
};

const EIDL_FITR_DATES = {
  2024: "2024-04-10",
  2025: "2025-04-01",
  2026: "2026-03-20",
  2027: "2027-03-10",
  2028: "2028-02-27",
  2029: "2029-02-15",
  2030: "2030-02-05",
  2031: "2031-01-25",
  2032: "2032-01-14",
};

const EIDL_ADHA_DATES = {
  2024: "2024-06-17",
  2025: "2025-06-06",
  2026: "2026-05-27",
  2027: "2027-05-17",
  2028: "2028-05-05",
  2029: "2029-04-24",
  2030: "2030-04-14",
  2031: "2031-04-03",
  2032: "2032-03-22",
};

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// Mon -> Fri working days, Sat & Sun rest days
export const WEEKDAY_HEADERS_MON_FIRST = [
  { key: "mon", short: "Mon", full: "Monday", isRestDay: false },
  { key: "tue", short: "Tue", full: "Tuesday", isRestDay: false },
  { key: "wed", short: "Wed", full: "Wednesday", isRestDay: false },
  { key: "thu", short: "Thu", full: "Thursday", isRestDay: false },
  { key: "fri", short: "Fri", full: "Friday", isRestDay: false },
  { key: "sat", short: "Sat", full: "Saturday", isRestDay: true },
  { key: "sun", short: "Sun", full: "Sunday", isRestDay: true },
];

const JS_DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatUtcYmd(dateObj) {
  return `${dateObj.getUTCFullYear()}-${pad2(dateObj.getUTCMonth() + 1)}-${pad2(dateObj.getUTCDate())}`;
}

function addUtcDays(dateObj, days) {
  const copy = new Date(dateObj.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

/**
 * Normalize a holiday date value (Date, ISO string, or YYYY-MM-DD) into YYYY-MM-DD
 * without local-timezone date drift.
 */
export function normalizeHolidayDate(val) {
  if (!val) return "";
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())}`;
  }
  const str = String(val).trim();
  const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`;
  }
  return "";
}

/**
 * Extract numeric { year, month, day } directly from a YYYY-MM-DD date string.
 */
export function extractYearMonthFromDate(dateStr) {
  const normalized = normalizeHolidayDate(dateStr);
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return {
    year: parseInt(match[1], 10),
    month: parseInt(match[2], 10),
    day: parseInt(match[3], 10),
  };
}

/**
 * Return UTC day of week (0 = Sun, 1 = Mon, ..., 6 = Sat) for YYYY-MM-DD.
 */
export function getDayOfWeekIndex(dateStr) {
  const parts = extractYearMonthFromDate(dateStr);
  if (!parts) return -1;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

export function getDayOfWeekName(dateStr) {
  const idx = getDayOfWeekIndex(dateStr);
  return idx >= 0 ? JS_DAY_NAMES[idx] : "";
}

/**
 * 5-day workweek (Monday to Friday): Saturday (6) and Sunday (0) are Rest Days.
 */
export function isRestDay(dateStr) {
  const idx = getDayOfWeekIndex(dateStr);
  return idx === 0 || idx === 6;
}

/**
 * Anonymous Gregorian Computus algorithm for Easter Sunday (UTC Date).
 */
export function computeEasterSundayUtc(year) {
  const y = Number(year);
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=March, 4=April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
}

/**
 * Last Monday of August (National Heroes Day in the Philippines).
 */
export function computeNationalHeroesDay(year) {
  const y = Number(year);
  const aug31 = new Date(Date.UTC(y, 7, 31)); // Month 7 = August
  const dow = aug31.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const offset = dow === 0 ? 6 : dow - 1;
  return formatUtcYmd(addUtcDays(aug31, -offset));
}

/**
 * Generate built-in Philippine Regular & Special Non-Working Holidays for a given year.
 * Merges overlapping holidays on the same date and flags double regular holidays.
 */
export function getBuiltinPhHolidaysForYear(year) {
  const y = parseInt(year, 10);
  if (!Number.isFinite(y) || y < 1900 || y > 2200) return [];

  const easter = computeEasterSundayUtc(y);
  const maundyThursday = formatUtcYmd(addUtcDays(easter, -3));
  const goodFriday = formatUtcYmd(addUtcDays(easter, -2));
  const blackSaturday = formatUtcYmd(addUtcDays(easter, -1));
  const heroesDay = computeNationalHeroesDay(y);

  const raw = [
    // Fixed Regular Holidays
    { date: `${y}-01-01`, name: "New Year's Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-04-09`, name: "Araw ng Kagitingan", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-05-01`, name: "Labor Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-06-12`, name: "Independence Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-11-30`, name: "Bonifacio Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-12-25`, name: "Christmas Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-12-30`, name: "Rizal Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },

    // Algorithmic Movable Regular Holidays
    { date: maundyThursday, name: "Maundy Thursday", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: goodFriday, name: "Good Friday", type: "regular", needsConfirmation: false, source: "builtin-ph" },
    { date: heroesDay, name: "National Heroes Day", type: "regular", needsConfirmation: false, source: "builtin-ph" },

    // Fixed & Movable Special Non-Working Holidays
    { date: blackSaturday, name: "Black Saturday", type: "special", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-08-21`, name: "Ninoy Aquino Day", type: "special", needsConfirmation: false, source: "builtin-ph" },
    { date: `${y}-11-01`, name: "All Saints' Day", type: "special", needsConfirmation: false, source: "builtin-ph" },
    {
      date: `${y}-11-02`,
      name: "All Souls' Day",
      type: "special",
      needsConfirmation: true,
      proclamationNote: "Subject to annual Malacañang proclamation",
      source: "builtin-ph",
    },
    {
      date: `${y}-12-08`,
      name: "Feast of the Immaculate Conception of Mary",
      type: "special",
      needsConfirmation: false,
      source: "builtin-ph",
    },
    {
      date: `${y}-12-24`,
      name: "Christmas Eve",
      type: "special",
      needsConfirmation: true,
      proclamationNote: "Subject to annual Malacañang proclamation",
      source: "builtin-ph",
    },
    { date: `${y}-12-31`, name: "Last Day of the Year", type: "special", needsConfirmation: false, source: "builtin-ph" },
  ];

  if (CHINESE_NEW_YEAR_DATES[y]) {
    raw.push({
      date: CHINESE_NEW_YEAR_DATES[y],
      name: "Chinese New Year",
      type: "special",
      needsConfirmation: false,
      source: "builtin-ph",
    });
  }

  if (EIDL_FITR_DATES[y]) {
    raw.push({
      date: EIDL_FITR_DATES[y],
      name: "Eid'l Fitr (End of Ramadan)",
      type: "regular",
      needsConfirmation: true,
      proclamationNote: "Estimated lunar date — verify Malacañang proclamation",
      source: "builtin-ph",
    });
  }

  if (EIDL_ADHA_DATES[y]) {
    raw.push({
      date: EIDL_ADHA_DATES[y],
      name: "Eid'l Adha (Feast of Sacrifice)",
      type: "regular",
      needsConfirmation: true,
      proclamationNote: "Estimated lunar date — verify Malacañang proclamation",
      source: "builtin-ph",
    });
  }

  return mergeDetectedHolidays(raw);
}

/**
 * Merge holidays falling on the same date (e.g., Double Regular Holiday when
 * Araw ng Kagitingan coincides with Maundy Thursday / Good Friday, or when
 * remote API supplements built-in entries).
 */
export function mergeDetectedHolidays(...lists) {
  const byDate = new Map();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item) continue;
      const date = normalizeHolidayDate(item.date);
      if (!date) continue;
      const type = String(item.type || "special").toLowerCase() === "regular" ? "regular" : "special";
      const name = String(item.name || item.description || "").trim();
      if (!name) continue;

      const existing = byDate.get(date);
      if (!existing) {
        const parts = extractYearMonthFromDate(date);
        byDate.set(date, {
          date,
          year: parts.year,
          month: parts.month,
          name,
          names: [name],
          type,
          regularCount: type === "regular" ? 1 : 0,
          isDoubleHoliday: false,
          isRestDay: isRestDay(date),
          dayOfWeek: getDayOfWeekName(date),
          needsConfirmation: Boolean(item.needsConfirmation),
          proclamationNote: item.proclamationNote || null,
          source: item.source || "builtin-ph",
        });
      } else {
        const lowerExisting = existing.names.map((n) => n.toLowerCase());
        const isDuplicateName = lowerExisting.some(
          (n) => n === name.toLowerCase() || n.includes(name.toLowerCase()) || name.toLowerCase().includes(n)
        );
        if (!isDuplicateName) {
          existing.names.push(name);
          existing.name = existing.names.join(" / ");
          if (type === "regular") {
            existing.regularCount += 1;
          }
        }
        if (type === "regular") {
          existing.type = "regular";
        }
        if (existing.regularCount >= 2) {
          existing.isDoubleHoliday = true;
          existing.proclamationNote =
            existing.proclamationNote || "Double Regular Holiday — review DOLE double-holiday pay rules";
        }
        if (item.source === "api" && existing.source === "builtin-ph") {
          existing.source = "builtin+api";
        }
      }
    }
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Filter detected PH holidays for a specific month (1-12) and year.
 */
export function getPhHolidaysForMonth(year, month, detectedForYear = null) {
  const list = Array.isArray(detectedForYear) ? detectedForYear : getBuiltinPhHolidaysForYear(year);
  const m = parseInt(month, 10);
  const y = parseInt(year, 10);
  return list.filter((h) => h.year === y && h.month === m);
}

/**
 * Return all built-in detected PH holidays within an inclusive YYYY-MM-DD date range.
 */
export function getPhHolidaysForRange(startDate, endDate) {
  const start = normalizeHolidayDate(startDate);
  const end = normalizeHolidayDate(endDate);
  if (!start || !end || start > end) return [];

  const startYear = parseInt(start.slice(0, 4), 10);
  const endYear = parseInt(end.slice(0, 4), 10);
  const results = [];
  for (let y = startYear; y <= endYear; y++) {
    for (const h of getBuiltinPhHolidaysForYear(y)) {
      if (h.date >= start && h.date <= end) {
        results.push(h);
      }
    }
  }
  return results.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Build a Mon-Sun calendar grid for (year, month 1-12).
 * Columns 0-4 are Mon-Fri (working days); columns 5-6 are Sat-Sun (rest days).
 */
export function buildMonthCalendarCells(year, month) {
  const y = parseInt(year, 10);
  const m = parseInt(month, 10);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return [];

  const firstOfMonth = new Date(Date.UTC(y, m - 1, 1));
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  // Convert JS Sunday=0..Saturday=6 into Monday=0..Sunday=6
  const firstDowMonBased = (firstOfMonth.getUTCDay() + 6) % 7;

  const cells = [];
  for (let i = 0; i < firstDowMonBased; i++) {
    const colIdx = i % 7;
    cells.push({
      key: `pad-start-${i}`,
      isPadding: true,
      date: null,
      dayNumber: null,
      isRestDay: colIdx === 5 || colIdx === 6,
    });
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${y}-${pad2(m)}-${pad2(day)}`;
    const colIdx = (firstDowMonBased + day - 1) % 7;
    cells.push({
      key: dateStr,
      isPadding: false,
      date: dateStr,
      dayNumber: day,
      isRestDay: colIdx === 5 || colIdx === 6,
      dayOfWeek: WEEKDAY_HEADERS_MON_FIRST[colIdx].full,
    });
  }

  const remainder = cells.length % 7;
  if (remainder !== 0) {
    const padEndCount = 7 - remainder;
    for (let i = 0; i < padEndCount; i++) {
      const colIdx = (cells.length) % 7;
      cells.push({
        key: `pad-end-${i}`,
        isPadding: true,
        date: null,
        dayNumber: null,
        isRestDay: colIdx === 5 || colIdx === 6,
      });
    }
  }

  return cells;
}
