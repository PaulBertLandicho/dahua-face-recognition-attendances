// src/utils/attendanceApi.js
// Authenticated API helpers for server-side lazy-loaded Attendance & Field Site Records
// Uses the dedicated /api/attendance/* & /api/field-attendance/* routes when available,
// and falls back gracefully to paginated /api/db/query calls if an older server.js is running.
import {
  getApiBase,
  getStoredAccessToken,
  notifyAuthExpired,
} from "./authSession";
import { supabase } from "../mysqlClient";
import { attendanceTimestamp } from "./attendanceTime";
import {
  resolveSummaryPeriodRange,
  computeAttendanceSummaryClient,
} from "./attendanceSummaryCalc";

function buildQueryString(params = {}) {
  const sp = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    if (Array.isArray(value)) {
      const cleaned = value.filter((v) => v !== undefined && v !== null && String(v).trim() !== "");
      if (cleaned.length > 0) sp.set(key, cleaned.join(","));
      return;
    }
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

async function requestAttendanceJson(path, params = {}, { signal } = {}) {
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

function shiftDateKeyLocal(dateKey, deltaDays) {
  const parts = String(dateKey || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "";
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getFallbackTodayKey(todayParam) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(todayParam || "").trim())) {
    return String(todayParam).trim();
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function extractDateKey(deviceTime) {
  if (!deviceTime) return "unknown";
  const str = String(deviceTime).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const dt = new Date(deviceTime);
  if (Number.isNaN(dt.getTime())) return "unknown";
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function groupCardsFallback(rows) {
  const groups = [];
  for (const row of rows || []) {
    if (!row.photo) continue;
    const rowTime = row.device_time ? attendanceTimestamp(row.device_time) : 0;
    const matched = groups.find((grp) => {
      if (grp.photo !== row.photo) return false;
      if (grp.event !== row.event) return false;
      const grpTime = grp.device_time ? attendanceTimestamp(grp.device_time) : 0;
      return Math.abs(grpTime - rowTime) <= 300000;
    });
    if (matched) {
      if (!matched.members.some((m) => String(m.person_id) === String(row.person_id))) {
        matched.members.push(row);
      }
      if (!matched.point && row.point) matched.point = row.point;
      if (!matched.notes && row.notes) matched.notes = row.notes;
    } else {
      groups.push({
        id: row.id,
        photo: row.photo,
        event: row.event,
        device_time: row.device_time,
        point: row.point,
        notes: row.notes || null,
        method: row.method || "field-site",
        members: [row],
      });
    }
  }
  return groups;
}

async function fallbackAttendanceRecordsPage(params = {}) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 10));
  const ascending = String(params.sortOrder || "desc").toLowerCase() === "asc";
  const archived = Boolean(params.archived);
  const search = String(params.search || "").trim().toLowerCase();
  const statusFilter = String(params.status || "").trim();
  const department = String(params.department || "").trim();
  const method = String(params.method || "").trim();
  const date = String(params.date || "").trim();
  const isExport = Boolean(params.export);

  const applyBaseFilters = (q) => {
    let query = q.neq("person_id", "").eq("archived", archived ? 1 : 0);
    if (!archived && department) query = query.eq("department", department);
    if (method) query = query.eq("method", method);
    if (!archived && statusFilter) query = query.eq("status", statusFilter);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      query = query
        .gte("device_time", `${date} 00:00:00`)
        .lte("device_time", `${date} 23:59:59`);
    }
    return query.order("device_time", { ascending }).order("id", { ascending });
  };

  if (isExport) {
    let q = applyBaseFilters(
      supabase
        .from("attendance")
        .select("id, person_id, name, department, event, method, point, device_time, status, archived")
    );
    const { data, error } = await q;
    if (error) throw new Error(error.message || "Failed to export attendance records.");
    const filtered = (!archived && search)
      ? (data || []).filter(
          (r) =>
            String(r.name || "").toLowerCase().includes(search) ||
            String(r.person_id || "").toLowerCase().includes(search)
        )
      : (data || []);
    return { data: filtered, total: filtered.length, page: 1, pageSize: filtered.length, totalPages: 1 };
  }

  // Fast SQL-paginated path when no free-text OR search is active (only 10 rows fetched!)
  if (archived || !search) {
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const q = applyBaseFilters(
      supabase
        .from("attendance")
        .select(
          "id, person_id, name, department, event, method, point, device_time, status, archived, photo",
          { count: "exact" }
        )
    ).range(from, to);

    const { data, count, error } = await q;
    if (error) throw new Error(error.message || "Failed to load attendance records.");
    const total = Number(count ?? (data || []).length);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return { data: data || [], total, page: Math.min(page, totalPages), pageSize, totalPages };
  }

  // Search fallback: query scalar columns WITHOUT photo, filter, then fetch photos ONLY for the 10 page IDs
  const { data: candidates, error: candErr } = await applyBaseFilters(
    supabase
      .from("attendance")
      .select("id, person_id, name, department, event, method, point, device_time, status, archived")
  );
  if (candErr) throw new Error(candErr.message || "Failed to search attendance records.");

  const matched = (candidates || []).filter(
    (r) =>
      String(r.name || "").toLowerCase().includes(search) ||
      String(r.person_id || "").toLowerCase().includes(search)
  );
  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const slice = matched.slice((safePage - 1) * pageSize, safePage * pageSize);

  if (slice.length === 0) {
    return { data: [], total, page: safePage, pageSize, totalPages };
  }

  const ids = slice.map((r) => r.id);
  const { data: photoRows } = await supabase
    .from("attendance")
    .select("id, photo")
    .in("id", ids);
  const photoMap = new Map((photoRows || []).map((r) => [String(r.id), r.photo]));

  return {
    data: slice.map((r) => ({ ...r, photo: photoMap.get(String(r.id)) ?? null })),
    total,
    page: safePage,
    pageSize,
    totalPages,
  };
}

function applyFieldBaseFilters(q, params = {}) {
  const ascending = String(params.sortOrder || "desc").toLowerCase() === "asc";
  let query = q
    .neq("person_id", "")
    .eq("archived", 0)
    .neq("method", "face")
    .neq("photo", "");

  if (params.event) query = query.eq("event", params.event);
  if (params.department) query = query.eq("department", params.department);

  const date = String(params.date || "").trim();
  const preset = String(params.datePreset || "all").trim().toLowerCase();
  const todayKey = getFallbackTodayKey(params.today);

  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    query = query
      .gte("device_time", `${date} 00:00:00`)
      .lte("device_time", `${date} 23:59:59`);
  } else if (preset === "today") {
    query = query
      .gte("device_time", `${todayKey} 00:00:00`)
      .lte("device_time", `${todayKey} 23:59:59`);
  } else if (preset === "3d") {
    query = query.gte("device_time", `${shiftDateKeyLocal(todayKey, -2)} 00:00:00`);
  } else if (preset === "7d") {
    query = query.gte("device_time", `${shiftDateKeyLocal(todayKey, -6)} 00:00:00`);
  }

  return query.order("device_time", { ascending }).order("id", { ascending });
}

async function fallbackFieldAttendancePage(params = {}) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 10));
  const search = String(params.search || "").trim().toLowerCase();
  const isExport = Boolean(params.export);

  const runWithCols = async (cols, withRange) => {
    let q = applyFieldBaseFilters(
      supabase.from("attendance").select(cols, withRange ? { count: "exact" } : undefined),
      params
    );
    if (withRange) {
      const from = (page - 1) * pageSize;
      q = q.range(from, from + pageSize - 1);
    }
    return q;
  };

  const baseCols = "id, person_id, name, department, event, method, point, device_time, status, archived, notes";
  const baseColsNoNotes = "id, person_id, name, department, event, method, point, device_time, status, archived";

  if (isExport) {
    let res = await runWithCols(baseCols, false);
    if (res.error && String(res.error.message || "").includes("notes")) {
      res = await runWithCols(baseColsNoNotes, false);
    }
    if (res.error) throw new Error(res.error.message || "Failed to export field records.");
    const rows = (res.data || []).filter((r) => {
      if (!search) return true;
      return (
        String(r.name || "").toLowerCase().includes(search) ||
        String(r.person_id || "").toLowerCase().includes(search) ||
        String(r.department || "").toLowerCase().includes(search)
      );
    });
    return {
      data: rows.map((r) => ({ ...r, has_photo: 1 })),
      total: rows.length,
      page: 1,
      pageSize: rows.length,
      totalPages: 1,
    };
  }

  if (!search) {
    let res = await runWithCols(`${baseCols}, photo`, true);
    if (res.error && String(res.error.message || "").includes("notes")) {
      res = await runWithCols(`${baseColsNoNotes}, photo`, true);
    }
    if (res.error) throw new Error(res.error.message || "Failed to load field records.");
    const total = Number(res.count ?? (res.data || []).length);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return { data: res.data || [], total, page: Math.min(page, totalPages), pageSize, totalPages };
  }

  let res = await runWithCols(baseCols, false);
  if (res.error && String(res.error.message || "").includes("notes")) {
    res = await runWithCols(baseColsNoNotes, false);
  }
  if (res.error) throw new Error(res.error.message || "Failed to search field records.");

  const matched = (res.data || []).filter(
    (r) =>
      String(r.name || "").toLowerCase().includes(search) ||
      String(r.person_id || "").toLowerCase().includes(search) ||
      String(r.department || "").toLowerCase().includes(search)
  );
  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const slice = matched.slice((safePage - 1) * pageSize, safePage * pageSize);
  if (slice.length === 0) return { data: [], total, page: safePage, pageSize, totalPages };

  const { data: photoRows } = await supabase
    .from("attendance")
    .select("id, photo")
    .in("id", slice.map((r) => r.id));
  const photoMap = new Map((photoRows || []).map((r) => [String(r.id), r.photo]));

  return {
    data: slice.map((r) => ({ ...r, photo: photoMap.get(String(r.id)) ?? null })),
    total,
    page: safePage,
    pageSize,
    totalPages,
  };
}

async function fallbackFieldAttendanceDays(params = {}) {
  const page = Math.max(1, Number(params.page) || 1);
  const pageSize = Math.min(31, Math.max(1, Number(params.pageSize) || 10));
  const search = String(params.search || "").trim().toLowerCase();

  // Lightweight query WITHOUT photo column so initial Cards load downloads zero Base64 blobs
  let res = await applyFieldBaseFilters(
    supabase
      .from("attendance")
      .select("id, person_id, name, department, event, method, point, device_time, status, notes"),
    params
  );
  if (res.error && String(res.error.message || "").includes("notes")) {
    res = await applyFieldBaseFilters(
      supabase
        .from("attendance")
        .select("id, person_id, name, department, event, method, point, device_time, status"),
      params
    );
  }
  if (res.error) throw new Error(res.error.message || "Failed to load field attendance days.");

  const rows = (res.data || []).filter((r) => {
    if (!search) return true;
    return (
      String(r.name || "").toLowerCase().includes(search) ||
      String(r.person_id || "").toLowerCase().includes(search) ||
      String(r.department || "").toLowerCase().includes(search)
    );
  });

  const dayMap = new Map();
  const order = [];
  for (const row of rows) {
    const dk = extractDateKey(row.device_time);
    if (!dayMap.has(dk)) {
      dayMap.set(dk, {
        dateKey: dk,
        cardCount: 0,
        recordCount: 0,
        timeInCount: 0,
        timeOutCount: 0,
        uniqueMembers: new Map(),
      });
      order.push(dk);
    }
    const b = dayMap.get(dk);
    b.recordCount += 1;
    b.cardCount += 1;
    if (row.event === "time-in") b.timeInCount += 1;
    else b.timeOutCount += 1;
    const pid = String(row.person_id);
    if (!b.uniqueMembers.has(pid)) {
      b.uniqueMembers.set(pid, { id: pid, name: row.name || `Employee #${pid}` });
    }
  }

  const totalDays = order.length;
  const totalRecords = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalDays / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageKeys = order.slice((safePage - 1) * pageSize, safePage * pageSize);

  return {
    days: pageKeys.map((dk) => {
      const b = dayMap.get(dk);
      return {
        dateKey: b.dateKey,
        cardCount: b.cardCount,
        recordCount: b.recordCount,
        timeInCount: b.timeInCount,
        timeOutCount: b.timeOutCount,
        uniqueMembers: Array.from(b.uniqueMembers.values()),
      };
    }),
    totalDays,
    totalRecords,
    page: safePage,
    pageSize,
    totalPages,
  };
}

async function fallbackFieldAttendanceDayCards(params = {}) {
  const dates = Array.isArray(params.dates)
    ? params.dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    : String(params.dates || "")
        .split(",")
        .map((d) => d.trim())
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const uniqueDates = Array.from(new Set(dates)).slice(0, 10);
  if (uniqueDates.length === 0) return { cardsByDate: {} };

  const sortedDates = [...uniqueDates].sort();
  const minDate = sortedDates[0];
  const maxDate = sortedDates[sortedDates.length - 1];
  const dateSet = new Set(uniqueDates);
  const ascending = String(params.sortOrder || "desc").toLowerCase() === "asc";
  const search = String(params.search || "").trim().toLowerCase();
  const eventFilter = String(params.event || "").trim();
  const departmentFilter = String(params.department || "").trim();

  const runDayQuery = (cols) =>
    supabase
      .from("attendance")
      .select(cols)
      .neq("person_id", "")
      .eq("archived", 0)
      .neq("method", "face")
      .neq("photo", "")
      .gte("device_time", `${minDate} 00:00:00`)
      .lte("device_time", `${maxDate} 23:59:59`)
      .order("device_time", { ascending })
      .order("id", { ascending });

  let res = await runDayQuery(
    "id, person_id, name, department, event, method, point, device_time, status, archived, notes, photo"
  );
  if (res.error && String(res.error.message || "").includes("notes")) {
    res = await runDayQuery(
      "id, person_id, name, department, event, method, point, device_time, status, archived, photo"
    );
  }
  if (res.error) throw new Error(res.error.message || "Failed to load day cards.");

  const scopedRows = (res.data || []).filter((r) => dateSet.has(extractDateKey(r.device_time)));
  const grouped = groupCardsFallback(scopedRows).filter((card) => {
    if (eventFilter && card.event !== eventFilter) return false;
    if (departmentFilter) {
      if (!(card.members || []).some((m) => String(m.department || "") === departmentFilter)) {
        return false;
      }
    }
    if (search) {
      const ok = (card.members || []).some(
        (m) =>
          String(m.name || "").toLowerCase().includes(search) ||
          String(m.person_id || "").toLowerCase().includes(search) ||
          String(m.department || "").toLowerCase().includes(search)
      );
      if (!ok) return false;
    }
    return true;
  });

  const cardsByDate = {};
  uniqueDates.forEach((d) => {
    cardsByDate[d] = [];
  });
  grouped.forEach((card) => {
    const dk = extractDateKey(card.device_time);
    if (cardsByDate[dk]) cardsByDate[dk].push(card);
  });

  return { cardsByDate };
}

export async function fetchAttendanceRecordsPage(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/attendance/records", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackAttendanceRecordsPage(params);
    }
    throw err;
  }
}

export async function fetchAttendanceRecordsExport(params = {}, options = {}) {
  try {
    return await requestAttendanceJson(
      "/api/attendance/records",
      { ...params, export: true },
      options
    );
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackAttendanceRecordsPage({ ...params, export: true });
    }
    throw err;
  }
}

export async function fetchFieldAttendancePage(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/field-attendance/records", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackFieldAttendancePage(params);
    }
    throw err;
  }
}

export async function fetchFieldAttendanceDays(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/field-attendance/days", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackFieldAttendanceDays(params);
    }
    throw err;
  }
}

export async function fetchFieldAttendanceDayCards(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/field-attendance/day-cards", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackFieldAttendanceDayCards(params);
    }
    throw err;
  }
}

export async function fetchFieldAttendanceExport(params = {}, options = {}) {
  try {
    return await requestAttendanceJson(
      "/api/field-attendance/records",
      { ...params, export: true },
      options
    );
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackFieldAttendancePage({ ...params, export: true });
    }
    throw err;
  }
}

async function fallbackAttendanceSummary(params = {}, { includeBreakdown = false } = {}) {
  const range = resolveSummaryPeriodRange({
    mode: params.mode,
    year: params.year,
    month: params.month,
  });
  const targetPersonId = params.personId ? String(params.personId).trim() : null;

  let personsQuery = supabase
    .from("persons")
    .select("id, name, department, role, archived")
    .order("name", { ascending: true });
  if (targetPersonId) {
    personsQuery = personsQuery.eq("id", targetPersonId);
  }

  let attQuery = supabase
    .from("attendance")
    .select(
      "id, person_id, name, department, event, method, device_time, attendance_work_date, status, ot_status, archived"
    )
    .gte("device_time", `${range.startDate} 00:00:00`)
    .lte("device_time", `${range.nextDayAfterEnd} 03:00:00`)
    .order("device_time", { ascending: true });
  if (targetPersonId) {
    attQuery = attQuery.eq("person_id", targetPersonId);
  }

  const [
    personsRes,
    attRes,
    deptRatesRes,
    settingsRes,
    holidaysRes,
    payrollRes,
    leavesRes,
  ] = await Promise.all([
    personsQuery,
    attQuery,
    supabase
      .from("department_rates")
      .select(
        "department, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until"
      ),
    supabase.from("settings").select("*").eq("id", 1).maybeSingle(),
    supabase
      .from("holidays")
      .select("date, type, department, description")
      .gte("date", range.startDate)
      .lte("date", range.endDate),
    supabase
      .from("payroll_periods")
      .select("person_id, period, waive_early_in, waive_overtime"),
    requestAttendanceJson("/api/leave-requests", {
      status: "approved",
      page: 1,
      pageSize: 1000,
    }).catch(() => ({ data: [] })),
  ]);

  if (personsRes.error) throw new Error(personsRes.error.message || "Failed to load employees.");
  if (attRes.error) throw new Error(attRes.error.message || "Failed to load attendance.");

  const summary = computeAttendanceSummaryClient({
    mode: range.mode,
    year: range.year,
    month: range.month,
    todayYmd: range.todayYmd,
    persons: personsRes.data || [],
    attendanceRows: attRes.data || [],
    approvedLeaves: Array.isArray(leavesRes?.data) ? leavesRes.data : [],
    holidays: holidaysRes.data || [],
    departmentRates: deptRatesRes.data || [],
    settings: settingsRes.data || {},
    payrollPeriods: payrollRes.data || [],
    search: params.search || "",
    department: params.department || "",
    personId: targetPersonId,
    includeBreakdown,
  });

  if (includeBreakdown) {
    return {
      period: summary.period,
      employee: summary.rows[0] || null,
    };
  }

  const currentYear = Number(range.todayYmd.slice(0, 4));
  const minY = Math.min(currentYear, range.year, 2025);
  const maxY = Math.max(currentYear, range.year);
  const availableYears = [];
  for (let y = maxY; y >= minY; y -= 1) availableYears.push(y);

  return {
    ...summary,
    availableYears,
  };
}

export async function fetchAttendanceSummary(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/attendance/summary", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackAttendanceSummary(params, { includeBreakdown: false });
    }
    throw err;
  }
}

export async function fetchAttendanceSummaryBreakdown(params = {}, options = {}) {
  try {
    return await requestAttendanceJson("/api/attendance/summary/breakdown", params, options);
  } catch (err) {
    if (isEndpointNotFoundError(err)) {
      return fallbackAttendanceSummary(params, { includeBreakdown: true });
    }
    throw err;
  }
}
