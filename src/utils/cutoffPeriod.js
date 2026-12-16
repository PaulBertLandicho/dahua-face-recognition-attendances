// src/utils/cutoffPeriod.js
// Shared timezone-safe payroll cutoff period parsing, attendance scoping,
// and active cutoff period persistence helpers.

export const ACTIVE_CUTOFF_PERIOD_STORAGE_KEY = "active_payroll_cutoff_period_v1";

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Parse a payroll cutoff period string (e.g. "2026-11-27_to_2026-12-11")
 * into timezone-safe local midnight Date bounds and YYYY-MM-DD strings.
 */
export function parseCutoffPeriod(period) {
  if (!period || typeof period !== "string") return null;

  let startStr = "";
  let endStr = "";

  if (period.includes("_to_")) {
    const [rawStart, rawEnd] = period.split("_to_");
    startStr = String(rawStart || "").trim().replace(/\//g, "-").slice(0, 10);
    endStr = String(rawEnd || "").trim().replace(/\//g, "-").slice(0, 10);
  } else {
    const matches = Array.from(period.matchAll(/(\d{4}[-/]\d{2}[-/]\d{2})/g)).map((m) =>
      m[1].replace(/\//g, "-")
    );
    if (matches.length >= 2) {
      startStr = matches[0];
      endStr = matches[1];
    } else if (matches.length === 1) {
      startStr = matches[0];
      endStr = matches[0];
    }
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(startStr) || !/^\d{4}-\d{2}-\d{2}$/.test(endStr)) {
    return null;
  }

  const startDate = new Date(`${startStr}T00:00:00`);
  const endDate = new Date(`${endStr}T00:00:00`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return null;
  }

  return { startStr, endStr, startDate, endDate };
}

/**
 * Resolve the YYYY-MM-DD work date for an attendance or detailed attendance record.
 * Overnight punches before 03:00 AM without an explicit attendance_work_date
 * are attributed to the previous shift day.
 */
export function getAttendanceWorkDateYmd(rec) {
  if (!rec || typeof rec !== "object") return "";

  const explicit = rec.attendance_work_date || rec.date;
  if (explicit instanceof Date && !Number.isNaN(explicit.getTime())) {
    return `${explicit.getFullYear()}-${pad2(explicit.getMonth() + 1)}-${pad2(explicit.getDate())}`;
  }
  if (typeof explicit === "string") {
    const m = explicit.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }

  if (rec.device_time) {
    if (rec.device_time instanceof Date && !Number.isNaN(rec.device_time.getTime())) {
      const target = new Date(rec.device_time.getTime());
      if (target.getHours() < 3) target.setDate(target.getDate() - 1);
      return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`;
    }
    const str = String(rec.device_time).trim();
    const dt = new Date(str.includes("T") ? str : str.replace(" ", "T"));
    if (!Number.isNaN(dt.getTime())) {
      const target = new Date(dt.getTime());
      if (target.getHours() < 3) target.setDate(target.getDate() - 1);
      return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`;
    }
    const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }

  return "";
}

/**
 * Strictly filter raw attendance or detailed attendance records to those
 * whose work date falls inside the payroll cutoff period [startStr, endStr].
 */
export function filterAttendanceToPeriod(records = [], period) {
  if (!Array.isArray(records)) return [];
  const bounds = parseCutoffPeriod(period);
  if (!bounds) return records;

  return records.filter((rec) => {
    const workDate = getAttendanceWorkDateYmd(rec);
    return Boolean(workDate && workDate >= bounds.startStr && workDate <= bounds.endStr);
  });
}

export function saveActiveCutoffPeriod(startDate, endDate) {
  if (!startDate || !endDate || typeof localStorage === "undefined") return;
  const s = String(startDate).trim().slice(0, 10);
  const e = String(endDate).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return;
  try {
    localStorage.setItem(
      ACTIVE_CUTOFF_PERIOD_STORAGE_KEY,
      JSON.stringify({ startDate: s, endDate: e, period: `${s}_to_${e}` })
    );
  } catch (_) {}
}

export function getSavedActiveCutoffPeriod() {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(ACTIVE_CUTOFF_PERIOD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.startDate || "")) &&
      /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.endDate || ""))
    ) {
      return {
        startDate: parsed.startDate,
        endDate: parsed.endDate,
        period: `${parsed.startDate}_to_${parsed.endDate}`,
      };
    }
  } catch (_) {}
  return null;
}
