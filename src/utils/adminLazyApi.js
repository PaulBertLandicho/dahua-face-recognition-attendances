// src/utils/adminLazyApi.js
// Authenticated API helpers for lazy-loaded Dashboard, Released Payroll History,
// Payroll Activity Logs, 13th Month Pay, and Persons pages.
// Uses dedicated backend endpoints when available and falls back gracefully
// to scoped /api/db/query calls if an older server.js is running.
import {
  getApiBase,
  getStoredAccessToken,
  notifyAuthExpired,
} from "./authSession";
import { supabase } from "../mysqlClient";
import { filterAttendanceToPeriod } from "./cutoffPeriod";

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

async function requestAdminJson(path, params = {}, { signal } = {}) {
  const apiBase = getApiBase();
  const staffToken = getStoredAccessToken();
  const headers = { Accept: "application/json" };
  if (staffToken) {
    headers.Authorization = `Bearer ${staffToken}`;
  }

  const url = `${apiBase}${path}${buildQueryString(params)}`;
  const res = await fetch(url, {
    method: "GET",
    headers,
    credentials: "omit",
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

export function getLocalTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function shiftDateKeyLocal(ymd, days) {
  const [y, m, d] = String(ymd || "").split("-").map(Number);
  if (!y || !m || !d) return "";
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function buildFallbackDashboardCharts(attRows = [], todayKey = getLocalTodayKey()) {
  const [ty, tm, td] = todayKey.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const dayMap = new Map();
  for (const r of attRows) {
    const str = String(r?.device_time || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      dayMap.set(str, (dayMap.get(str) || 0) + 1);
    }
  }

  const day = [];
  for (let i = 29; i >= 0; i--) {
    const dt = new Date(Date.UTC(ty, tm - 1, td - i));
    const key = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
    day.push({ key, label: `${monthNames[dt.getUTCMonth()]} ${dt.getUTCDate()}`, value: dayMap.get(key) || 0 });
  }

  const weekTotals = new Map();
  for (const [dk, cnt] of dayMap.entries()) {
    const [y, m, d] = dk.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const offset = (dt.getUTCDay() + 6) % 7;
    const monday = new Date(Date.UTC(y, m - 1, d - offset));
    const wk = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
    weekTotals.set(wk, (weekTotals.get(wk) || 0) + cnt);
  }
  const week = [];
  for (let i = 11; i >= 0; i--) {
    const dt = new Date(Date.UTC(ty, tm - 1, td - i * 7));
    const offset = (dt.getUTCDay() + 6) % 7;
    const monday = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() - offset));
    const key = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
    week.push({ key, label: `${monthNames[monday.getUTCMonth()]} ${monday.getUTCDate()}`, value: weekTotals.get(key) || 0 });
  }

  const monthTotals = new Map();
  for (const [dk, cnt] of dayMap.entries()) {
    const mk = dk.slice(0, 7);
    monthTotals.set(mk, (monthTotals.get(mk) || 0) + cnt);
  }
  const month = [];
  for (let i = 11; i >= 0; i--) {
    const dt = new Date(Date.UTC(ty, tm - 1 - i, 1));
    const key = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}`;
    month.push({ key, label: `${monthNames[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`, value: monthTotals.get(key) || 0 });
  }

  return { day, week, month };
}

// --- 1. Dashboard Summary ---
export async function fetchDashboardSummary({ today = getLocalTodayKey() } = {}, { signal } = {}) {
  try {
    return await requestAdminJson("/api/dashboard/summary", { today }, { signal });
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const cutoff = new Date();
    cutoff.setMonth(cutoff.getMonth() - 6);
    const [attRes, todayRes, personsRes, settingsRes, relRes] = await Promise.all([
      supabase.from("attendance").select("device_time").gte("device_time", cutoff.toISOString()),
      supabase
        .from("attendance")
        .select("id, device_time, person_id, name, department, event, status, method, point, photo")
        .gte("device_time", `${today} 00:00:00`)
        .lte("device_time", `${today} 23:59:59`)
        .order("device_time", { ascending: false }),
      supabase.from("persons").select("id, name, department, registration_photo").eq("archived", 0),
      supabase.from("settings").select("*").eq("id", 1).maybeSingle(),
      supabase
        .from("payroll_released_history")
        .select("id, payroll_period_id, person_id, person_name, department, period, net, released_at, released_by, action", { count: "exact" })
        .order("released_at", { ascending: false })
        .range(0, 9),
    ]);
    const attRows = Array.isArray(attRes?.data) ? attRes.data : [];
    const persons = Array.isArray(personsRes?.data) ? personsRes.data : [];
    return {
      today,
      charts: buildFallbackDashboardCharts(attRows, today),
      totalAttendance: attRows.length,
      todayAttendance: Array.isArray(todayRes?.data) ? todayRes.data : [],
      persons,
      totalEmployees: persons.length,
      settings: settingsRes?.data || null,
      releasedHistory: Array.isArray(relRes?.data) ? relRes.data : [],
      releasedHistoryTotal: Number(relRes?.count ?? (relRes?.data?.length || 0)),
    };
  }
}

// --- 2. Released Payroll History ---
export async function fetchReleasedHistoryPage(
  {
    page = 1,
    pageSize = 10,
    search = "",
    department = "",
    period = "",
    sortKey = "period",
    sortOrder = "desc",
    isExport = false,
  } = {},
  { signal } = {}
) {
  try {
    return await requestAdminJson(
      "/api/payroll/released-history",
      { page, pageSize, search, department, period, sortKey, sortOrder, export: isExport ? "1" : "" },
      { signal }
    );
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const selectCols =
      "id, payroll_period_id, person_id, person_name, department, period, days_present, daily_rate, late_penalty, late_count, gross, total_late_deduction, total_deductions, net, released, action, released_by, released_at";
    const { data, error } = await supabase
      .from("payroll_released_history")
      .select(selectCols)
      .order("released_at", { ascending: false })
      .limit(2000);
    if (error) throw error;
    const all = Array.isArray(data) ? data : [];
    const departments = Array.from(new Set(all.map((r) => r.department).filter(Boolean))).sort();
    const periods = Array.from(new Set(all.map((r) => r.period).filter(Boolean))).sort().reverse();
    const q = String(search || "").trim().toLowerCase();
    const filtered = all.filter((r) => {
      if (department && r.department !== department) return false;
      if (period && r.period !== period) return false;
      if (!q) return true;
      return (
        String(r.person_id || "").toLowerCase().includes(q) ||
        String(r.person_name || "").toLowerCase().includes(q) ||
        String(r.department || "").toLowerCase().includes(q) ||
        String(r.period || "").toLowerCase().includes(q) ||
        String(r.released_by || "").toLowerCase().includes(q)
      );
    });
    const dir = sortOrder === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortKey === "net" || sortKey === "gross") {
        return (Number(a[sortKey] || 0) - Number(b[sortKey] || 0)) * dir;
      }
      const key = sortKey === "name" ? "person_name" : sortKey;
      return String(a[key] || "").localeCompare(String(b[key] || "")) * dir;
    });
    if (isExport) return { data: filtered, total: filtered.length };
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const startIdx = (safePage - 1) * pageSize;
    return {
      data: filtered.slice(startIdx, startIdx + pageSize),
      total,
      totalNet: filtered.reduce((s, r) => s + Number(r.net || 0), 0),
      uniquePeriodsCount: new Set(filtered.map((r) => r.period).filter(Boolean)).size,
      page: safePage,
      pageSize,
      totalPages,
      departments,
      periods,
    };
  }
}

export async function fetchReleasedHistoryDetail(historyId, fallbackRow = null, { signal } = {}) {
  try {
    return await requestAdminJson(
      `/api/payroll/released-history/${encodeURIComponent(historyId)}`,
      {},
      { signal }
    );
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const record = fallbackRow || {};
    const [personRes, settingsRes, deptRes] = await Promise.all([
      supabase
        .from("persons")
        .select("id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance")
        .eq("id", record.person_id)
        .single(),
      supabase.from("settings").select("*").eq("id", 1).maybeSingle(),
      supabase
        .from("department_rates")
        .select("department, daily_rate, late_penalty, sss, pag_ibig, philhealth, sss_employer, pag_ibig_employer, philhealth_employer, ot_rate, regular_holiday_rate, special_holiday_rate, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until"),
    ]);
    let attQuery = supabase
      .from("attendance")
      .select("id, person_id, event, device_time, attendance_work_date, status, ot_status, method, archived")
      .eq("person_id", record.person_id)
      .eq("archived", 0);
    if (typeof record.period === "string" && record.period.includes("_to_")) {
      const [s, e] = record.period.split("_to_");
      if (/^\d{4}-\d{2}-\d{2}$/.test(s) && /^\d{4}-\d{2}-\d{2}$/.test(e)) {
        attQuery = attQuery
          .gte("device_time", `${shiftDateKeyLocal(s, -14)} 00:00:00`)
          .lte("device_time", `${shiftDateKeyLocal(e, 14)} 23:59:59`);
      }
    }
    const { data: attData } = await attQuery.order("device_time", { ascending: true });
    const allAtt = Array.isArray(attData) ? attData : [];
    return {
      record,
      person: personRes?.data || { id: record.person_id, name: record.person_name, department: record.department },
      settings: settingsRes?.data || {},
      departmentRates: deptRes?.data || [],
      attendance: allAtt,
      periodAttendance: filterAttendanceToPeriod(allAtt, record.period),
    };
  }
}

// --- 3. Payroll Activity Logs ---
export async function fetchPayrollActivityLogsPage(
  { page = 1, pageSize = 10, search = "", sortKey = "timestamp", sortOrder = "desc", isExport = false } = {},
  { signal } = {}
) {
  try {
    return await requestAdminJson(
      "/api/payroll/activity-logs",
      { page, pageSize, search, sortKey, sortOrder, export: isExport ? "1" : "" },
      { signal }
    );
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const asc = sortOrder === "asc";
    const orderCol = ["timestamp", "person_name", "released_by", "action"].includes(sortKey) ? sortKey : "timestamp";
    if (!search && !isExport) {
      const start = (page - 1) * pageSize;
      const end = start + pageSize - 1;
      const { data, count, error } = await supabase
        .from("payroll_activity_logs")
        .select("id, payroll_period_id, person_id, person_name, released_by, action, timestamp", { count: "exact" })
        .order(orderCol, { ascending: asc })
        .range(start, end);
      if (error) throw error;
      const total = Number(count ?? (data?.length || 0));
      return {
        data: Array.isArray(data) ? data : [],
        total,
        page,
        pageSize,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      };
    }
    const { data, error } = await supabase
      .from("payroll_activity_logs")
      .select("id, payroll_period_id, person_id, person_name, released_by, action, timestamp")
      .order(orderCol, { ascending: asc })
      .limit(2000);
    if (error) throw error;
    const q = String(search || "").trim().toLowerCase();
    const filtered = (data || []).filter((log) => {
      if (!q) return true;
      return (
        String(log.person_id || "").toLowerCase().includes(q) ||
        String(log.payroll_period_id || "").toLowerCase().includes(q) ||
        String(log.person_name || "").toLowerCase().includes(q) ||
        String(log.released_by || "").toLowerCase().includes(q) ||
        String(log.action || "").toLowerCase().includes(q)
      );
    });
    if (isExport) return { data: filtered, total: filtered.length };
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const startIdx = (safePage - 1) * pageSize;
    return {
      data: filtered.slice(startIdx, startIdx + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
    };
  }
}

// --- 4. 13th Month Pay (Year-Scoped) ---
export async function fetchThirteenthMonthYearData(
  { year, includeMeta = false } = {},
  { signal } = {}
) {
  try {
    return await requestAdminJson(
      "/api/payroll/thirteenth-month-data",
      { year, includeMeta },
      { signal }
    );
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const queries = [
      supabase
        .from("payroll_periods")
        .select("id, person_id, period, days_present, daily_rate, released")
        .like("period", `${year}-%`)
        .limit(5000),
      supabase
        .from("thirteenth_month_payouts")
        .select("*")
        .eq("year", year)
        .limit(5000),
    ];
    if (includeMeta) {
      queries.push(
        supabase.from("persons").select("id, name, department, daily_rate, role, archived").limit(5000),
        supabase.from("department_rates").select("department, daily_rate").limit(500)
      );
    }
    const results = await Promise.all(queries);
    const response = {
      year,
      payrollPeriods: Array.isArray(results[0]?.data) ? results[0].data : [],
      releasedPayouts: Array.isArray(results[1]?.data) ? results[1].data : [],
    };
    if (includeMeta) {
      response.meta = {
        persons: Array.isArray(results[2]?.data) ? results[2].data : [],
        departmentRates: Array.isArray(results[3]?.data) ? results[3].data : [],
      };
    }
    return response;
  }
}

// --- 5. Persons Paginated List & Lazy Face Descriptors ---
export async function fetchPersonsPage(
  {
    page = 1,
    pageSize = 15,
    search = "",
    department = "",
    showArchived = false,
    sortKey = "created_at",
    sortOrder = "desc",
    today = getLocalTodayKey(),
    isExport = false,
  } = {},
  { signal } = {}
) {
  try {
    return await requestAdminJson(
      "/api/persons/list",
      {
        page,
        pageSize,
        search,
        department,
        showArchived,
        sortKey,
        sortOrder,
        today,
        export: isExport ? "1" : "",
      },
      { signal }
    );
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const lightCols =
      "id, name, department, daily_rate, late_penalty, phone_number, email, address, sex, sss, pag_ibig, philhealth, cash_advance, approved, archived, role, card_no, created_at, updated_at" +
      (isExport ? "" : ", registration_photo");
    const [pRes, attRes] = await Promise.all([
      supabase.from("persons").select(lightCols),
      supabase
        .from("attendance")
        .select("person_id, event, device_time")
        .gte("device_time", `${today} 00:00:00`)
        .lte("device_time", `${today} 23:59:59`),
    ]);
    const all = Array.isArray(pRes?.data) ? pRes.data : [];
    const numericIds = all
      .map((r) => (/^\d+$/.test(String(r.id || "").trim()) ? parseInt(String(r.id).trim(), 10) : null))
      .filter((n) => n !== null);
    const nextAvailableId = numericIds.length > 0 ? String(Math.max(...numericIds) + 1) : "EMP001";

    const presenceMap = {};
    for (const r of attRes?.data || []) {
      const pid = String(r.person_id || "");
      if (!pid) continue;
      if (!presenceMap[pid]) presenceMap[pid] = { morning: false, afternoon: false, firstScan: null, hasAttendance: true, present: true };
      const dt = new Date(r.device_time);
      if (!Number.isNaN(dt.getTime())) {
        if (dt.getHours() < 12) presenceMap[pid].morning = true;
        else presenceMap[pid].afternoon = true;
        if (!presenceMap[pid].firstScan || dt.getTime() < new Date(presenceMap[pid].firstScan).getTime()) {
          presenceMap[pid].firstScan = dt.toISOString();
        }
      }
    }

    const q = String(search || "").trim().toLowerCase();
    const filtered = all.filter((p) => {
      if (showArchived ? !p.archived : p.archived) return false;
      if (department && (p.department || "") !== department) return false;
      if (q && !String(p.name || "").toLowerCase().includes(q) && !String(p.id || "").toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      const aP = Boolean(presenceMap[String(a.id)]?.present);
      const bP = Boolean(presenceMap[String(b.id)]?.present);
      if (aP !== bP) return aP ? -1 : 1;
      if (aP && bP) {
        const aT = new Date(presenceMap[String(a.id)]?.firstScan || 0).getTime() || Infinity;
        const bT = new Date(presenceMap[String(b.id)]?.firstScan || 0).getTime() || Infinity;
        if (aT !== bT) return aT - bT;
      }
      const aV = sortKey === "created_at" ? new Date(a.created_at).getTime() || 0 : String(a[sortKey] || "").toLowerCase();
      const bV = sortKey === "created_at" ? new Date(b.created_at).getTime() || 0 : String(b[sortKey] || "").toLowerCase();
      if (aV < bV) return sortOrder === "asc" ? -1 : 1;
      if (aV > bV) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
    if (isExport) return { data: filtered, total: filtered.length, nextAvailableId };
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const startIdx = (safePage - 1) * pageSize;
    return {
      data: filtered.slice(startIdx, startIdx + pageSize),
      presenceMap,
      total,
      page: safePage,
      pageSize,
      totalPages,
      nextAvailableId,
    };
  }
}

export async function fetchPersonsDescriptors({ signal } = {}) {
  try {
    const res = await requestAdminJson("/api/persons/descriptors", {}, { signal });
    return Array.isArray(res?.data) ? res.data : [];
  } catch (err) {
    if (err?.name === "AbortError" || !isEndpointNotFoundError(err)) throw err;
    const { data, error } = await supabase
      .from("persons")
      .select("id, name, descriptor");
    if (error) throw error;
    return (data || []).filter((p) => p && p.descriptor);
  }
}

// --- 6. Automated Missing-Punch Email Notifications (Resend API) ---
async function mutateAdminJson(method, path, body = {}, { signal } = {}) {
  const apiBase = getApiBase();
  const staffToken = getStoredAccessToken();
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (staffToken) {
    headers.Authorization = `Bearer ${staffToken}`;
  }

  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers,
    body: JSON.stringify(body || {}),
    credentials: "omit",
    signal,
  });

  const parsed = await safeParseJson(res);
  if (res.status === 401 && staffToken) {
    notifyAuthExpired(
      parsed?.error?.message || "Your session has expired. Please sign in again."
    );
  }
  if (!res.ok || parsed?.error) {
    const err = new Error(
      parsed?.error?.message ||
        parsed?.message ||
        `Request failed (${res.status})`
    );
    err.status = res.status;
    throw err;
  }
  return parsed;
}

export async function fetchEmailNotificationSettings({ signal } = {}) {
  return requestAdminJson("/api/notifications/settings", {}, { signal });
}

export async function saveEmailNotificationSettings(payload, { signal } = {}) {
  return mutateAdminJson("PUT", "/api/notifications/settings", payload, { signal });
}

export async function fetchEmailNotificationLogs(
  { page = 1, pageSize = 15, status = "", type = "", search = "" } = {},
  { signal } = {}
) {
  return requestAdminJson(
    "/api/notifications/logs",
    { page, pageSize, status, type, search },
    { signal }
  );
}

function buildNotificationLogDeleteParams({
  status = "",
  statuses = [],
  types = [],
  olderThanDays = "",
  dateFrom = "",
  dateTo = "",
} = {}) {
  const params = {};
  const normalizedStatuses = Array.isArray(statuses)
    ? statuses.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const singleStatus = String(status || "").trim().toLowerCase();

  if (normalizedStatuses.length > 0) {
    params.statuses = normalizedStatuses.join(",");
  } else if (singleStatus) {
    params.status = singleStatus;
  }

  const normalizedTypes = Array.isArray(types)
    ? types.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean)
    : [];
  if (normalizedTypes.length > 0) {
    params.types = normalizedTypes.join(",");
  }

  if (olderThanDays !== "" && olderThanDays !== null && olderThanDays !== undefined) {
    params.olderThanDays = String(olderThanDays).trim();
  }
  if (dateFrom) params.dateFrom = String(dateFrom).trim();
  if (dateTo) params.dateTo = String(dateTo).trim();
  return params;
}

export async function previewDeleteEmailNotificationLogs(
  filters = {},
  { signal } = {}
) {
  return requestAdminJson(
    "/api/notifications/logs/delete-preview",
    buildNotificationLogDeleteParams(filters),
    { signal }
  );
}

export async function deleteEmailNotificationLog(id, { signal } = {}) {
  return mutateAdminJson(
    "DELETE",
    `/api/notifications/logs/${encodeURIComponent(id)}`,
    {},
    { signal }
  );
}

export async function clearEmailNotificationLogs(
  filters = {},
  { signal } = {}
) {
  const params = buildNotificationLogDeleteParams(filters);
  const search = new URLSearchParams(params).toString();
  const qs = search ? `?${search}` : "";
  return mutateAdminJson(
    "DELETE",
    `/api/notifications/logs${qs}`,
    params,
    { signal }
  );
}

export async function sendTestNotificationEmail(recipientEmail, { signal } = {}) {
  return mutateAdminJson(
    "POST",
    "/api/notifications/test",
    { recipientEmail },
    { signal }
  );
}

export async function previewMissingPunchNotifications(
  { mode = "both", workDate = null } = {},
  { signal } = {}
) {
  return mutateAdminJson(
    "POST",
    "/api/notifications/missing-punch/preview",
    { mode, workDate },
    { signal }
  );
}

export async function runMissingPunchNotifications(
  { mode = "both", workDate = null } = {},
  { signal } = {}
) {
  return mutateAdminJson(
    "POST",
    "/api/notifications/missing-punch/run",
    { mode, workDate },
    { signal }
  );
}
