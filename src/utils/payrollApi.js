// src/utils/payrollApi.js
// Authenticated API helpers for cutoff-scoped lazy-loaded View Payroll.
// Uses /api/payroll/period-data and /api/payroll/period-sync when available,
// and falls back gracefully to scoped /api/db/query calls if an older server.js is running.
import {
  getApiBase,
  getStoredAccessToken,
  notifyAuthExpired,
} from "./authSession";
import { supabase } from "../mysqlClient";

function buildQueryString(params = {}) {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    if (typeof value === "boolean") {
      sp.set(key, value ? "1" : "0");
      return;
    }
    sp.set(key, String(value));
  });
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

async function safeParseJson(res) {
  const text = await res.text().catch(() => "");
  if (!text || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (_) {
    return {
      error: {
        message:
          text.includes("<!DOCTYPE") || text.includes("<html")
            ? `Backend server returned HTML instead of JSON (HTTP ${res.status}). Make sure server.js is updated and running.`
            : text || `Invalid JSON response from server (HTTP ${res.status}).`,
      },
    };
  }
}

async function requestPayrollJson(path, { method = "GET", params = {}, body = null, signal } = {}) {
  const apiBase = getApiBase();
  const staffToken = getStoredAccessToken();
  const headers = { Accept: "application/json" };
  if (staffToken) {
    headers.Authorization = `Bearer ${staffToken}`;
  }
  if (body !== null && method !== "GET") {
    headers["Content-Type"] = "application/json";
  }

  const url = `${apiBase}${path}${method === "GET" ? buildQueryString(params) : ""}`;
  const res = await fetch(url, {
    method,
    headers,
    credentials: "omit",
    body: body !== null && method !== "GET" ? JSON.stringify(body) : undefined,
    signal,
  });

  const parsed = await safeParseJson(res);
  if (res.status === 401 && staffToken) {
    notifyAuthExpired(
      parsed?.error?.message || "Your session has expired. Please sign in again."
    );
  }

  if (!res.ok || parsed.error) {
    const msg =
      (typeof parsed.error === "object" ? parsed.error?.message : parsed.error) ||
      `Request failed with status ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  return parsed;
}

function isEndpointNotFoundError(err) {
  return Boolean(
    err &&
      (err.status === 404 ||
        /endpoint not found/i.test(String(err.message || "")))
  );
}

function shiftDateKeyLocal(dateKey, deltaDays) {
  const parts = String(dateKey || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "";
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function extractDateKeyLocal(value) {
  if (!value) return "";
  const str = String(value).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

export function resolveDefaultCutoffPeriod(latestDeviceTime = null) {
  let ymd = extractDateKeyLocal(latestDeviceTime);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    const now = new Date();
    ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }
  const [year, month, day] = ymd.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const yStr = String(year);
  const mStr = pad(month);
  if (day <= 15) {
    return { startDate: `${yStr}-${mStr}-01`, endDate: `${yStr}-${mStr}-15` };
  }
  const lastDay = new Date(year, month, 0).getDate();
  return { startDate: `${yStr}-${mStr}-16`, endDate: `${yStr}-${mStr}-${pad(lastDay)}` };
}

async function fetchPayrollPeriodDataFallback({
  startDate = "",
  endDate = "",
  includeMeta = false,
} = {}) {
  let resolvedStart = String(startDate || "").trim();
  let resolvedEnd = String(endDate || "").trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(resolvedStart) || !/^\d{4}-\d{2}-\d{2}$/.test(resolvedEnd)) {
    const latestRes = await supabase
      .from("attendance")
      .select("device_time")
      .order("device_time", { ascending: false })
      .limit(1);
    const latestTime = Array.isArray(latestRes?.data) && latestRes.data[0]
      ? latestRes.data[0].device_time
      : null;
    const resolved = resolveDefaultCutoffPeriod(latestTime);
    resolvedStart = resolved.startDate;
    resolvedEnd = resolved.endDate;
  }

  const periodKey = `${resolvedStart}_to_${resolvedEnd}`;
  let meta = null;
  let holidays = [];

  if (includeMeta) {
    const [personsRes, deptRes, settingsRes, holidaysRes] = await Promise.all([
      supabase
        .from("persons")
        .select(
          "id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance"
        ),
      supabase.from("department_rates").select("*"),
      supabase.from("settings").select("*").eq("id", 1).maybeSingle(),
      supabase.from("holidays").select("*").limit(5000),
    ]);
    holidays = Array.isArray(holidaysRes?.data) ? holidaysRes.data : [];
    meta = {
      persons: Array.isArray(personsRes?.data) ? personsRes.data : [],
      departmentRates: Array.isArray(deptRes?.data) ? deptRes.data : [],
      settings: settingsRes?.data || {},
      holidays,
    };
  } else {
    const holidaysRes = await supabase
      .from("holidays")
      .select("date, type, department, description")
      .gte("date", resolvedStart)
      .lte("date", resolvedEnd);
    holidays = Array.isArray(holidaysRes?.data) ? holidaysRes.data : [];
  }

  const hasHolidayInPeriod = holidays.some((h) => {
    const hd = extractDateKeyLocal(h?.date || h?.holiday_date);
    return /^\d{4}-\d{2}-\d{2}$/.test(hd) && hd >= resolvedStart && hd <= resolvedEnd;
  });

  const fromBound = hasHolidayInPeriod
    ? `${shiftDateKeyLocal(resolvedStart, -14)} 00:00:00`
    : `${resolvedStart} 00:00:00`;
  const toBound = hasHolidayInPeriod
    ? `${shiftDateKeyLocal(resolvedEnd, 14)} 23:59:59`
    : `${shiftDateKeyLocal(resolvedEnd, 1)} 03:00:00`;

  const [attRes, payrollRes, expByPeriodRes, expByDateRes] = await Promise.all([
    supabase
      .from("attendance")
      .select(
        "id, person_id, name, event, method, device_time, attendance_work_date, status, ot_status, archived"
      )
      .gte("device_time", fromBound)
      .lte("device_time", toBound)
      .order("device_time", { ascending: true }),
    supabase
      .from("payroll_periods")
      .select("*")
      .eq("period", periodKey),
    supabase
      .from("expenses")
      .select("*")
      .eq("period", periodKey),
    supabase
      .from("expenses")
      .select("*")
      .gte("expense_date", resolvedStart)
      .lte("expense_date", resolvedEnd),
  ]);

  const expenseMap = new Map();
  for (const row of [...(expByPeriodRes?.data || []), ...(expByDateRes?.data || [])]) {
    if (!row) continue;
    const key = row.id != null ? String(row.id) : `${row.person_id}|${row.item_name}|${row.amount}|${row.expense_date}`;
    if (!expenseMap.has(key)) expenseMap.set(key, row);
  }

  const result = {
    period: { startDate: resolvedStart, endDate: resolvedEnd, key: periodKey },
    attendanceWindow: { from: fromBound, to: toBound, hasHolidayLookback: hasHolidayInPeriod },
    attendance: Array.isArray(attRes?.data) ? attRes.data : [],
    payrollPeriods: Array.isArray(payrollRes?.data) ? payrollRes.data.filter(Boolean) : [],
    expenses: Array.from(expenseMap.values()),
  };
  if (meta) result.meta = meta;
  return result;
}

export async function fetchPayrollPeriodData(
  { startDate = "", endDate = "", includeMeta = false } = {},
  { signal } = {}
) {
  try {
    return await requestPayrollJson("/api/payroll/period-data", {
      method: "GET",
      params: { startDate, endDate, includeMeta },
      signal,
    });
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) {
      throw err;
    }
    return fetchPayrollPeriodDataFallback({ startDate, endDate, includeMeta });
  }
}

async function syncPayrollPeriodRowsFallback(period, dirtyRows = []) {
  const savedRows = [];
  for (const row of dirtyRows) {
    try {
      if (row.id) {
        const { id, ...payload } = row;
        const { data, error } = await supabase
          .from("payroll_periods")
          .update(payload)
          .eq("id", id)
          .select()
          .single();
        if (!error && data) savedRows.push(data);
      } else {
        const insertPayload = { ...row, period, released: false };
        const { data: upserted, error: upsertErr } = await supabase
          .from("payroll_periods")
          .upsert([insertPayload], { onConflict: ["person_id", "period"] })
          .select()
          .single();
        if (upsertErr) {
          const { data: inserted, error: insertErr } = await supabase
            .from("payroll_periods")
            .insert([insertPayload])
            .select()
            .single();
          if (!insertErr && inserted) savedRows.push(inserted);
        } else if (upserted) {
          savedRows.push(upserted);
        }
      }
    } catch (e) {
      console.error("Fallback payroll_periods sync failed for", row?.person_id, e);
    }
  }
  return { payrollPeriods: savedRows, synced: savedRows.length };
}

export async function syncPayrollPeriodRows(period, dirtyRows = []) {
  if (!period || !Array.isArray(dirtyRows) || dirtyRows.length === 0) {
    return { payrollPeriods: [], synced: 0 };
  }
  try {
    return await requestPayrollJson("/api/payroll/period-sync", {
      method: "POST",
      body: { period, rows: dirtyRows },
    });
  } catch (err) {
    if (!isEndpointNotFoundError(err)) {
      throw err;
    }
    return syncPayrollPeriodRowsFallback(period, dirtyRows);
  }
}
