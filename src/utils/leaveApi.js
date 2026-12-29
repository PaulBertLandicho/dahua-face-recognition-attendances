// src/utils/leaveApi.js
// API client helpers for employee Absence / Leave Request submission (face-verified)
// and Admin Leave Forms management (JWT-authenticated).
import {
  getApiBase,
  getStoredAccessToken,
  notifyAuthExpired,
} from "./authSession";

export const OFFICIAL_LEAVE_TYPES = [
  "Sick",
  "Vacation",
  "Bereavement",
  "Time Off Without Pay",
  "Military",
  "Jury Duty",
  "Maternity/Paternity",
  "Other",
];

export const LEAVE_DURATION_OPTIONS = [
  { value: "full_day", label: "Full Day" },
  { value: "half_day_am", label: "Half Day (AM)" },
  { value: "half_day_pm", label: "Half Day (PM)" },
];

export const LEAVE_ATTENDANCE_STATUS_LABEL = "submitted a leave form.";
export const ATTACHMENT_RECOMMENDED_TYPES = ["Sick", "Bereavement", "Maternity/Paternity"];
const MAX_ATTACHMENT_RAW_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB before client-side compression
const MAX_ATTACHMENT_PDF_BYTES = 2 * 1024 * 1024; // 2 MB PDF limit
const MAX_ATTACHMENT_IMAGE_DIM = 1400; // crisp medical certificate readability while keeping ~150-300 KB
const MANAGER_SIGNATURE_STORAGE_KEY = "multifactors_default_manager_signature_v1";

export function formatAttachmentBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function estimateDataUrlBytes(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return 0;
  const idx = dataUrl.indexOf(",");
  if (idx < 0) return 0;
  const b64 = dataUrl.slice(idx + 1);
  return Math.floor((b64.length * 3) / 4);
}

export function compressLeaveAttachmentFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error("No file selected."));
      return;
    }

    const mime = String(file.type || "").toLowerCase();
    const isPdf = mime === "application/pdf" || /\.pdf$/i.test(file.name || "");
    const isImage = /^image\/(png|jpeg|jpg|webp)$/i.test(mime);

    if (!isPdf && !isImage) {
      reject(new Error("Please upload a JPG, PNG, WEBP image, or a PDF document."));
      return;
    }

    if (isPdf) {
      if (file.size > MAX_ATTACHMENT_PDF_BYTES) {
        reject(new Error("PDF file must be 2 MB or smaller."));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read PDF file."));
      reader.onload = () => {
        const result = String(reader.result || "");
        if (!result.startsWith("data:application/pdf;base64,")) {
          reject(new Error("Invalid PDF document."));
          return;
        }
        resolve({
          dataUrl: result,
          name: file.name || "supporting-document.pdf",
          mime: "application/pdf",
          sizeBytes: file.size || estimateDataUrlBytes(result),
        });
      };
      reader.readAsDataURL(file);
      return;
    }

    if (file.size > MAX_ATTACHMENT_RAW_IMAGE_BYTES) {
      reject(new Error("Image file is too large (max 10 MB)."));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.onload = () => {
      const rawDataUrl = String(reader.result || "");
      const img = new Image();
      img.onerror = () => reject(new Error("Invalid or corrupted image file."));
      img.onload = () => {
        try {
          const srcW = img.naturalWidth || img.width || 1000;
          const srcH = img.naturalHeight || img.height || 1000;
          const scale = Math.min(1, MAX_ATTACHMENT_IMAGE_DIM / srcW, MAX_ATTACHMENT_IMAGE_DIM / srcH);
          const w = Math.max(1, Math.round(srcW * scale));
          const h = Math.max(1, Math.round(srcH * scale));

          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            resolve({
              dataUrl: rawDataUrl,
              name: file.name || "supporting-document.jpg",
              mime: mime === "image/jpg" ? "image/jpeg" : mime,
              sizeBytes: file.size || estimateDataUrlBytes(rawDataUrl),
            });
            return;
          }
          // Fill white background so transparent PNGs compress cleanly to JPEG
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);

          let compressed = canvas.toDataURL("image/jpeg", 0.78);
          if (compressed.length > 2.5 * 1024 * 1024) {
            compressed = canvas.toDataURL("image/jpeg", 0.6);
          }
          const baseName = String(file.name || "medical-certificate").replace(/\.[^.]+$/, "");
          resolve({
            dataUrl: compressed,
            name: `${baseName}.jpg`,
            mime: "image/jpeg",
            sizeBytes: estimateDataUrlBytes(compressed),
          });
        } catch (_) {
          reject(new Error("Failed to compress image attachment."));
        }
      };
      img.src = rawDataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export function getSavedDefaultManagerSignature() {
  try {
    if (typeof localStorage === "undefined") return "";
    return localStorage.getItem(MANAGER_SIGNATURE_STORAGE_KEY) || "";
  } catch (_) {
    return "";
  }
}

export function saveDefaultManagerSignature(dataUrl) {
  try {
    if (typeof localStorage === "undefined") return;
    if (dataUrl && String(dataUrl).startsWith("data:image/")) {
      localStorage.setItem(MANAGER_SIGNATURE_STORAGE_KEY, dataUrl);
    } else {
      localStorage.removeItem(MANAGER_SIGNATURE_STORAGE_KEY);
    }
  } catch (_) {}
}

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

async function requestJson(
  path,
  { method = "GET", params = null, body = null, headers = {}, isAdmin = false, signal } = {}
) {
  const apiBase = getApiBase();
  const reqHeaders = {
    Accept: "application/json",
    ...(body != null ? { "Content-Type": "application/json" } : {}),
    ...headers,
  };

  let staffToken = null;
  if (isAdmin) {
    staffToken = getStoredAccessToken();
    if (staffToken) {
      reqHeaders.Authorization = `Bearer ${staffToken}`;
    }
  }

  const url = `${apiBase}${path}${params ? buildQueryString(params) : ""}`;
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: body != null ? JSON.stringify(body) : undefined,
    credentials: "omit",
    signal,
  });

  const parsed = await safeParseJson(res);
  if (isAdmin && res.status === 401 && staffToken) {
    notifyAuthExpired(
      parsed?.error?.message || "Your session has expired. Please sign in again."
    );
  }

  if (!res.ok || parsed?.error) {
    const msg =
      (typeof parsed?.error === "object" ? parsed.error?.message : parsed?.error) ||
      parsed?.message ||
      `Request failed with status ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = parsed?.error?.code || null;
    throw err;
  }

  return parsed;
}

// --- Employee Face-Verified Endpoints ---
export async function submitLeaveRequest(payload, faceToken, { signal } = {}) {
  return requestJson("/api/leave-requests/submit", {
    method: "POST",
    body: { ...payload, verification_token: faceToken },
    headers: faceToken ? { "X-Face-Token": faceToken } : {},
    signal,
  });
}

export async function fetchMyRecentLeaveRequests(faceToken, { signal } = {}) {
  return requestJson("/api/leave-requests/my-recent", {
    method: "GET",
    headers: faceToken ? { "X-Face-Token": faceToken } : {},
    signal,
  });
}

export async function fetchLeaveRangeHolidays(
  { startDate, endDate } = {},
  faceToken,
  { signal } = {}
) {
  return requestJson("/api/leave-requests/holidays", {
    method: "GET",
    params: { startDate, endDate },
    headers: faceToken ? { "X-Face-Token": faceToken } : {},
    signal,
  });
}

export async function fetchPendingLeaveCount({ signal } = {}) {
  return requestJson("/api/leave-requests/pending-count", {
    method: "GET",
    isAdmin: true,
    signal,
  });
}

export const LEAVE_REQUESTS_UPDATED_EVENT = "leave-requests-updated";

export function notifyLeaveRequestsUpdated() {
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(LEAVE_REQUESTS_UPDATED_EVENT));
    }
  } catch (_) {}
}

export function computeWorkingLeaveDays(
  startDate,
  endDate,
  durationType = "full_day",
  holidays = []
) {
  const s = normalizeYmdSimple(startDate);
  const e = normalizeYmdSimple(endDate);
  if (!s || !e || e < s) {
    return {
      calendarDays: 0,
      workingDays: 0,
      skippedWeekends: 0,
      skippedHolidays: [],
    };
  }
  if (s === e) {
    const dur = String(durationType || "full_day").toLowerCase();
    return {
      calendarDays: 1,
      workingDays: dur === "full_day" ? 1 : 0.5,
      skippedWeekends: 0,
      skippedHolidays: [],
    };
  }

  const holidayMap = new Map();
  for (const h of holidays || []) {
    const dStr = normalizeYmdSimple(h?.date || h?.holiday_date);
    if (dStr) holidayMap.set(dStr, h?.description || "Holiday");
  }

  let calendarDays = 0;
  let workingDays = 0;
  let skippedWeekends = 0;
  const skippedHolidays = [];
  let cursor = s;
  let guard = 0;
  while (cursor && cursor <= e && guard < 120) {
    guard++;
    calendarDays++;
    const dt = new Date(`${cursor}T00:00:00`);
    const isWeekend = !Number.isNaN(dt.getTime()) && (dt.getDay() === 0 || dt.getDay() === 6);
    if (isWeekend) {
      skippedWeekends++;
    } else if (holidayMap.has(cursor)) {
      skippedHolidays.push({ date: cursor, description: holidayMap.get(cursor) });
    } else {
      workingDays++;
    }
    cursor = shiftYmdSimple(cursor, 1);
  }

  return {
    calendarDays,
    workingDays,
    skippedWeekends,
    skippedHolidays,
  };
}

export async function withdrawMyLeaveRequest(id, faceToken, { signal } = {}) {
  return requestJson(`/api/leave-requests/${encodeURIComponent(id)}/withdraw`, {
    method: "PATCH",
    body: { verification_token: faceToken },
    headers: faceToken ? { "X-Face-Token": faceToken } : {},
    signal,
  });
}

// --- Admin Endpoints ---
export async function fetchAdminLeaveRequests(params = {}, { signal } = {}) {
  return requestJson("/api/leave-requests", {
    method: "GET",
    params,
    isAdmin: true,
    signal,
  });
}

export async function fetchAdminLeaveRequestById(id, { signal } = {}) {
  return requestJson(`/api/leave-requests/${encodeURIComponent(id)}`, {
    method: "GET",
    isAdmin: true,
    signal,
  });
}

export async function updateLeaveRequestStatus(
  id,
  { status, admin_remarks, manager_signature },
  { signal } = {}
) {
  const body = { status, admin_remarks };
  if (manager_signature !== undefined) {
    body.manager_signature = manager_signature;
  }
  return requestJson(`/api/leave-requests/${encodeURIComponent(id)}/status`, {
    method: "PATCH",
    body,
    isAdmin: true,
    signal,
  });
}

export function formatLeaveDaysShort(days) {
  const n = Math.round(Number(days || 0) * 100) / 100;
  if (!n) return "0";
  return Number.isInteger(n) ? String(n) : String(n);
}

export function isUnpaidLeaveType(leaveType) {
  return String(leaveType || "").trim().toLowerCase() === "time off without pay";
}

function normalizeYmdSimple(val) {
  if (!val) return "";
  if (typeof val === "string") {
    const m = val.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  }
  try {
    const d = val instanceof Date ? val : new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  } catch (_) {}
  return "";
}

function shiftYmdSimple(ymd, deltaDays) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  if (!y || !m || !d) return "";
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

export function summarizeApprovedLeavesForPeriod(
  approvedLeaves = [],
  personId,
  periodStartYmd,
  periodEndYmd
) {
  const pStart = normalizeYmdSimple(periodStartYmd);
  const pEnd = normalizeYmdSimple(periodEndYmd);
  const pid = String(personId ?? "").trim();

  if (!pid || !pStart || !pEnd || !Array.isArray(approvedLeaves) || approvedLeaves.length === 0) {
    return {
      totalLeaveDays: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      leaveByDate: {},
      leaves: [],
      summaryBadges: [],
    };
  }

  const matchedLeaves = [];
  const leaveByDate = {};
  const badgeBuckets = new Map();

  for (const lr of approvedLeaves) {
    if (!lr || String(lr.person_id ?? "").trim() !== pid) continue;
    if (Number(lr.archived || 0) === 1) continue;
    if (String(lr.status || "").trim().toLowerCase() !== "approved") continue;

    const lStart = normalizeYmdSimple(lr.start_date);
    const lEnd = normalizeYmdSimple(lr.end_date || lr.start_date);
    if (!lStart || !lEnd || lStart > pEnd || lEnd < pStart) continue;

    const overlapStart = lStart > pStart ? lStart : pStart;
    const overlapEnd = lEnd < pEnd ? lEnd : pEnd;
    if (overlapStart > overlapEnd) continue;

    const isUnpaid = isUnpaidLeaveType(lr.leave_type);
    const typeName =
      lr.leave_type === "Other" && lr.other_leave_type
        ? `Other (${lr.other_leave_type})`
        : lr.leave_type || "Leave";
    const shortTypeName = isUnpaid ? "Unpaid Leave" : typeName;
    const durationType = String(lr.duration_type || "full_day").toLowerCase();
    const isHalfDaySingle = lStart === lEnd && durationType !== "full_day";
    const dayFraction = isHalfDaySingle ? 0.5 : 1;
    const isSingleDayLeave = lStart === lEnd;

    let daysInPeriod = 0;
    let cursor = overlapStart;
    let guard = 0;
    while (cursor && cursor <= overlapEnd && guard < 120) {
      guard++;
      const dt = new Date(`${cursor}T00:00:00`);
      const isWeekend = !Number.isNaN(dt.getTime()) && (dt.getDay() === 0 || dt.getDay() === 6);
      // For multi-day leave ranges, count Mon-Fri workdays; for single-day leaves, always count that date
      if (!isWeekend || isSingleDayLeave) {
        if (!leaveByDate[cursor]) {
          daysInPeriod += dayFraction;
        }
        leaveByDate[cursor] = {
          id: lr.id,
          leaveType: typeName,
          shortLabel: shortTypeName,
          label: isUnpaid
            ? isHalfDaySingle
              ? `Unpaid Leave (${durationType === "half_day_am" ? "AM" : "PM"})`
              : "Unpaid Leave"
            : isHalfDaySingle
            ? `On Leave (${typeName} · ${durationType === "half_day_am" ? "AM" : "PM"})`
            : `On Leave (${typeName})`,
          isUnpaid,
          durationType,
          dayFraction,
        };
      }
      cursor = shiftYmdSimple(cursor, 1);
    }

    if (daysInPeriod > 0) {
      matchedLeaves.push({
        ...lr,
        start_date: lStart,
        end_date: lEnd,
        daysInPeriod: Math.round(daysInPeriod * 100) / 100,
        isUnpaid,
        displayType: typeName,
      });

      const bucketKey = `${isUnpaid ? "unpaid" : "paid"}|${shortTypeName}`;
      const prev = badgeBuckets.get(bucketKey) || {
        label: shortTypeName,
        days: 0,
        isUnpaid,
      };
      prev.days = Math.round((prev.days + daysInPeriod) * 100) / 100;
      badgeBuckets.set(bucketKey, prev);
    }
  }

  let paidLeaveDays = 0;
  let unpaidLeaveDays = 0;
  for (const entry of Object.values(leaveByDate)) {
    if (entry.isUnpaid) unpaidLeaveDays += entry.dayFraction;
    else paidLeaveDays += entry.dayFraction;
  }
  paidLeaveDays = Math.round(paidLeaveDays * 100) / 100;
  unpaidLeaveDays = Math.round(unpaidLeaveDays * 100) / 100;
  const totalLeaveDays = Math.round((paidLeaveDays + unpaidLeaveDays) * 100) / 100;

  return {
    totalLeaveDays,
    paidLeaveDays,
    unpaidLeaveDays,
    leaveByDate,
    leaves: matchedLeaves,
    summaryBadges: Array.from(badgeBuckets.values()),
  };
}

export async function archiveLeaveRequest(id, archived = true, { signal } = {}) {
  return requestJson(`/api/leave-requests/${encodeURIComponent(id)}/archive`, {
    method: "PATCH",
    body: { archived: Boolean(archived) },
    isAdmin: true,
    signal,
  });
}
