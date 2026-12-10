// HolidayManager.js
// Interactive Mon-Fri workweek holiday calendar with Sat/Sun Rest Day labels,
// Philippine holiday auto-detection, explicit Regular/Special approval workflow,
// full-year overview, full edit modal, and duplicate/date-mismatch safeguards.

import React, { useEffect, useState, useMemo, useCallback } from "react";
import Swal from "sweetalert2";
import {
  FiCalendar,
  FiTrash2,
  FiX,
  FiEdit2,
  FiChevronLeft,
  FiChevronRight,
  FiCheck,
  FiCheckCircle,
  FiRefreshCw,
  FiAlertTriangle,
  FiPlus,
  FiRotateCcw,
} from "react-icons/fi";
import { supabase } from "../mysqlClient";
import { fetchDetectedPhHolidays } from "../utils/dahuaApi";
import {
  MONTH_NAMES,
  WEEKDAY_HEADERS_MON_FIRST,
  buildMonthCalendarCells,
  extractYearMonthFromDate,
  getBuiltinPhHolidaysForYear,
  getDayOfWeekName,
  isRestDay,
  mergeDetectedHolidays,
  normalizeHolidayDate,
} from "../utils/phHolidays";

const DISMISSED_STORAGE_KEY = "dismissed_ph_holidays_v1";

function loadDismissedDates() {
  try {
    const raw = localStorage.getItem(DISMISSED_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch (e) {
    return new Set();
  }
}

function saveDismissedDates(setObj) {
  try {
    localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(Array.from(setObj)));
  } catch (e) {}
}

function getTodayYmd() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseInitialMonth(initialMonth) {
  if (typeof initialMonth === "string" && /^\d{4}-\d{2}$/.test(initialMonth)) {
    const [y, m] = initialMonth.split("-").map(Number);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12) {
      return { year: y, month: m };
    }
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

export default function HolidayManagerGlobal({
  regularRate = 100,
  specialRate = 30,
  initialMonth = null,
}) {
  const initial = parseInitialMonth(initialMonth);
  const [selectedYear, setSelectedYear] = useState(initial.year);
  const [selectedMonth, setSelectedMonth] = useState(initial.month); // 1-12
  const [viewMode, setViewMode] = useState("calendar"); // "calendar" | "year"
  const [selectedDate, setSelectedDate] = useState(null);
  const [quickAddDesc, setQuickAddDesc] = useState("");

  // Manual batch inputs
  const [regularHolidays, setRegularHolidays] = useState([]);
  const [specialHolidays, setSpecialHolidays] = useState([]);
  const [showManualForm, setShowManualForm] = useState(false);

  // Saved global holidays for the selected year (powers both Calendar & Year views + duplicate checks)
  const [yearSavedHolidays, setYearSavedHolidays] = useState([]);
  const [loadingHolidays, setLoadingHolidays] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  // Auto-detection remote supplement (merged with deterministic built-in PH rules)
  const [remoteDetectedByYear, setRemoteDetectedByYear] = useState({});
  const [detectingRemote, setDetectingRemote] = useState(false);
  const [detectStatusNote, setDetectStatusNote] = useState("");

  // Dismissed auto-detected holiday dates (YYYY-MM-DD)
  const [dismissedDates, setDismissedDates] = useState(() => loadDismissedDates());

  const todayYmd = getTodayYmd();
  const monthKey = `${selectedYear}-${String(selectedMonth).padStart(2, "0")}`;

  // Update selection if initialMonth prop changes (e.g., from Payroll reminder link)
  useEffect(() => {
    if (typeof initialMonth === "string" && /^\d{4}-\d{2}$/.test(initialMonth)) {
      const [y, m] = initialMonth.split("-").map(Number);
      if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12) {
        setSelectedYear(y);
        setSelectedMonth(m);
        setSelectedDate(null);
      }
    }
  }, [initialMonth]);

  // Clear pending manual rows & active date drawer when month/year changes
  useEffect(() => {
    setRegularHolidays([]);
    setSpecialHolidays([]);
    setSelectedDate(null);
    setQuickAddDesc("");
  }, [selectedYear, selectedMonth]);

  const showToast = useCallback((title, icon = "success") => {
    Swal.fire({
      toast: true,
      position: "top-end",
      icon,
      title,
      showConfirmButton: false,
      timer: 2600,
      timerProgressBar: true,
      iconColor: icon === "success" ? "#237227" : undefined,
      customClass: {
        popup:
          "!rounded-2xl !shadow-[0_12px_30px_rgba(0,0,0,0.12)] !border !border-gray-200 !px-4 !py-3 !bg-white font-sans",
        title: "!text-sm !font-semibold !text-gray-800 !m-0 !leading-tight",
        timerProgressBar: "!bg-[#237227]",
      },
    });
  }, []);

  // Fetch all saved global holidays for selectedYear
  useEffect(() => {
    let active = true;
    async function loadYearHolidays() {
      setLoadingHolidays(true);
      try {
        const { data, error } = await supabase
          .from("holidays")
          .select("id, date, type, description, month, year, department")
          .is("department", null)
          .eq("year", selectedYear);
        if (!active) return;
        if (!error && Array.isArray(data)) {
          const normalized = data
            .map((row) => ({
              ...row,
              date: normalizeHolidayDate(row.date),
              type: String(row.type || "special").toLowerCase() === "regular" ? "regular" : "special",
            }))
            .filter((row) => row.date)
            .sort((a, b) => a.date.localeCompare(b.date));
          setYearSavedHolidays(normalized);
        } else {
          setYearSavedHolidays([]);
        }
      } catch (err) {
        if (active) setYearSavedHolidays([]);
      } finally {
        if (active) setLoadingHolidays(false);
      }
    }
    loadYearHolidays();
    return () => {
      active = false;
    };
  }, [selectedYear, refreshTick]);

  // Trigger a refresh of live PH holiday detection via backend endpoint
  const handleRefreshOnlineHolidays = useCallback(
    async (silent = false) => {
      setDetectingRemote(true);
      try {
        const res = await fetchDetectedPhHolidays(selectedYear);
        const list = Array.isArray(res?.holidays) ? res.holidays : [];
        setRemoteDetectedByYear((prev) => ({
          ...prev,
          [selectedYear]: list,
        }));
        if (res?.source === "offline-fallback") {
          setDetectStatusNote("Using built-in PH holiday calendar (online check unavailable).");
          if (!silent) showToast("Using built-in PH holiday calendar.", "info");
        } else {
          setDetectStatusNote(
            list.length
              ? `Synced ${list.length} PH holiday entries from online calendar for ${selectedYear}.`
              : `Using built-in PH holiday calendar for ${selectedYear}.`
          );
          if (!silent) showToast(`Auto-detection refreshed for ${selectedYear}!`, "success");
        }
      } catch (err) {
        setDetectStatusNote("Using built-in PH holiday calendar (offline mode).");
        if (!silent) showToast("Could not reach online holiday API; using built-in PH rules.", "info");
      } finally {
        setDetectingRemote(false);
      }
    },
    [selectedYear, showToast]
  );

  // Saved holidays indexed by date + filtered for current month
  const savedByDateMap = useMemo(() => {
    const map = new Map();
    for (const h of yearSavedHolidays) {
      if (!map.has(h.date)) {
        map.set(h.date, h);
      }
    }
    return map;
  }, [yearSavedHolidays]);

  const monthSavedHolidays = useMemo(() => {
    return yearSavedHolidays.filter((h) => {
      const parts = extractYearMonthFromDate(h.date);
      return parts && parts.year === selectedYear && parts.month === selectedMonth;
    });
  }, [yearSavedHolidays, selectedYear, selectedMonth]);

  // Merged auto-detected PH holidays for the selected year
  const yearDetectedHolidays = useMemo(() => {
    const builtin = getBuiltinPhHolidaysForYear(selectedYear);
    const remote = remoteDetectedByYear[selectedYear] || [];
    return mergeDetectedHolidays(builtin, remote);
  }, [selectedYear, remoteDetectedByYear]);

  // Pending approval = detected, not already saved in DB, and not dismissed
  const yearPendingHolidays = useMemo(() => {
    return yearDetectedHolidays.filter(
      (h) => !savedByDateMap.has(h.date) && !dismissedDates.has(h.date)
    );
  }, [yearDetectedHolidays, savedByDateMap, dismissedDates]);

  const monthPendingHolidays = useMemo(() => {
    return yearPendingHolidays.filter((h) => h.month === selectedMonth);
  }, [yearPendingHolidays, selectedMonth]);

  const monthDismissedCount = useMemo(() => {
    return yearDetectedHolidays.filter(
      (h) => h.month === selectedMonth && !savedByDateMap.has(h.date) && dismissedDates.has(h.date)
    ).length;
  }, [yearDetectedHolidays, selectedMonth, savedByDateMap, dismissedDates]);

  const yearDismissedCount = useMemo(() => {
    return yearDetectedHolidays.filter(
      (h) => !savedByDateMap.has(h.date) && dismissedDates.has(h.date)
    ).length;
  }, [yearDetectedHolidays, savedByDateMap, dismissedDates]);

  const pendingByDateMap = useMemo(() => {
    const map = new Map();
    for (const h of yearPendingHolidays) {
      map.set(h.date, h);
    }
    return map;
  }, [yearPendingHolidays]);

  // Calendar grid (Mon -> Fri working days, Sat & Sun Rest Days)
  const calendarCells = useMemo(
    () => buildMonthCalendarCells(selectedYear, selectedMonth),
    [selectedYear, selectedMonth]
  );

  // Month summary counts
  const monthSummary = useMemo(() => {
    const regularCount = monthSavedHolidays.filter((h) => h.type === "regular").length;
    const specialCount = monthSavedHolidays.filter((h) => h.type === "special").length;
    const restDayCount = calendarCells.filter((c) => !c.isPadding && c.isRestDay).length;
    return {
      regularCount,
      specialCount,
      pendingCount: monthPendingHolidays.length,
      restDayCount,
    };
  }, [monthSavedHolidays, monthPendingHolidays, calendarCells]);

  // Year summary counts
  const yearSummary = useMemo(() => {
    const regularCount = yearSavedHolidays.filter((h) => h.type === "regular").length;
    const specialCount = yearSavedHolidays.filter((h) => h.type === "special").length;
    return {
      regularCount,
      specialCount,
      pendingCount: yearPendingHolidays.length,
    };
  }, [yearSavedHolidays, yearPendingHolidays]);

  // Year selector options
  const yearOptions = useMemo(() => {
    const currentY = new Date().getFullYear();
    const minY = Math.min(currentY - 2, selectedYear - 1);
    const maxY = Math.max(currentY + 4, selectedYear + 1);
    const list = [];
    for (let y = minY; y <= maxY; y++) list.push(y);
    return list;
  }, [selectedYear]);

  // Navigation helpers
  const goToPrevMonth = () => {
    if (selectedMonth === 1) {
      setSelectedYear((y) => y - 1);
      setSelectedMonth(12);
    } else {
      setSelectedMonth((m) => m - 1);
    }
  };

  const goToNextMonth = () => {
    if (selectedMonth === 12) {
      setSelectedYear((y) => y + 1);
      setSelectedMonth(1);
    } else {
      setSelectedMonth((m) => m + 1);
    }
  };

  const goToThisMonth = () => {
    const now = new Date();
    setSelectedYear(now.getFullYear());
    setSelectedMonth(now.getMonth() + 1);
    setSelectedDate(getTodayYmd());
  };

  // Dismiss / restore auto-detected holiday suggestions
  const handleDismissDetected = (dateStr) => {
    const next = new Set(dismissedDates);
    next.add(dateStr);
    setDismissedDates(next);
    saveDismissedDates(next);
    if (selectedDate === dateStr) setSelectedDate(null);
    showToast(`Dismissed suggestion for ${dateStr}`, "info");
  };

  const handleRestoreDismissed = (scope = "month") => {
    const next = new Set(dismissedDates);
    for (const h of yearDetectedHolidays) {
      if (scope === "year" || h.month === selectedMonth) {
        next.delete(h.date);
      }
    }
    setDismissedDates(next);
    saveDismissedDates(next);
    showToast("Restored dismissed holiday suggestions.", "success");
  };

  // Approve a single detected (or quick-added) holiday as "regular" or "special"
  const handleApproveHoliday = async (dateStr, chosenType, descriptionText) => {
    const normalizedDate = normalizeHolidayDate(dateStr);
    const parts = extractYearMonthFromDate(normalizedDate);
    if (!parts) {
      showToast("Invalid holiday date.", "error");
      return;
    }

    // Duplicate safeguard (checks same year cache + DB)
    if (savedByDateMap.has(normalizedDate)) {
      showToast(`A holiday is already saved on ${normalizedDate}. Edit it instead.`, "warning");
      return;
    }

    setSaving(true);
    try {
      const { data: existing } = await supabase
        .from("holidays")
        .select("id")
        .is("department", null)
        .eq("date", normalizedDate);

      if (Array.isArray(existing) && existing.length > 0) {
        showToast(`Holiday on ${normalizedDate} already exists in database.`, "warning");
        setRefreshTick((t) => t + 1);
        return;
      }

      const typeVal = chosenType === "regular" ? "regular" : "special";
      const payload = {
        department: null,
        date: normalizedDate,
        description: (descriptionText || "").trim() || null,
        type: typeVal,
        month: parts.month,
        year: parts.year,
      };

      const { error } = await supabase.from("holidays").insert([payload]);
      if (error) {
        showToast(error.message || "Failed to approve holiday.", "error");
      } else {
        // Ensure it is not lingering in dismissed list
        if (dismissedDates.has(normalizedDate)) {
          const next = new Set(dismissedDates);
          next.delete(normalizedDate);
          setDismissedDates(next);
          saveDismissedDates(next);
        }
        showToast(
          `Approved ${normalizedDate} as ${typeVal === "regular" ? "Regular" : "Special"} Holiday!`,
          "success"
        );
        setQuickAddDesc("");
        setRefreshTick((t) => t + 1);
      }
    } finally {
      setSaving(false);
    }
  };

  // Bulk approve all pending detected holidays in the current scope (month or full year)
  const handleApproveAllSuggested = async (list, scopeLabel) => {
    if (!list.length) return;
    const regularCount = list.filter((h) => h.type === "regular").length;
    const specialCount = list.filter((h) => h.type === "special").length;

    const confirm = await Swal.fire({
      title: `Approve ${list.length} Holiday(s)?`,
      html: `<p style="color:#4b5563;font-size:0.9rem;margin:0">This will approve and save <strong>${list.length}</strong> auto-detected Philippine holiday(s) for <strong>${scopeLabel}</strong> (${regularCount} Regular, ${specialCount} Special) so they become active in payroll.</p>`,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Approve All",
      cancelButtonText: "Cancel",
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.12)] !px-8 !py-8 !max-w-[420px]",
        title: "!text-gray-800 !text-[1.35rem] !font-bold !mt-2 !mb-1",
        actions: "!flex !items-center !justify-center !gap-3 !mt-5 !w-full",
        confirmButton:
          "!bg-[#237227] !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none !border-none cursor-pointer !m-0 !min-w-[115px]",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    setSaving(true);
    try {
      const inserts = [];
      const seenDates = new Set(yearSavedHolidays.map((h) => h.date));
      for (const h of list) {
        const d = normalizeHolidayDate(h.date);
        const parts = extractYearMonthFromDate(d);
        if (!parts || seenDates.has(d)) continue;
        seenDates.add(d);
        inserts.push({
          department: null,
          date: d,
          description: (h.name || "").trim() || null,
          type: h.type === "regular" ? "regular" : "special",
          month: parts.month,
          year: parts.year,
        });
      }

      if (!inserts.length) {
        showToast("All suggested holidays are already saved.", "info");
        return;
      }

      const { error } = await supabase.from("holidays").insert(inserts);
      if (error) {
        showToast(error.message || "Failed to approve holidays.", "error");
      } else {
        showToast(`Approved ${inserts.length} holiday(s) for ${scopeLabel}!`, "success");
        setRefreshTick((t) => t + 1);
      }
    } finally {
      setSaving(false);
    }
  };

  // Delete an approved holiday from DB
  const handleDeleteSavedHoliday = async (holiday) => {
    const holidayName = holiday.description ? ` (${holiday.description})` : "";
    const confirm = await Swal.fire({
      title: "Delete Holiday?",
      html: `<p style="color:#6b7280;font-size:0.92rem;margin:0">Are you sure you want to delete the holiday on <strong style="color:#111827">${holiday.date}</strong>${holidayName} [${holiday.type === "regular" ? "Regular Holiday" : "Special Holiday"}]?</p>`,
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Delete",
      cancelButtonText: "Cancel",
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.12)] !px-8 !py-8 !max-w-[380px]",
        title: "!text-gray-800 !text-[1.4rem] !font-bold !mt-3 !mb-1",
        htmlContainer: "!mt-1 !mb-4",
        actions: "!flex !items-center !justify-center !gap-3 !mt-4 !w-full",
        confirmButton:
          "!bg-[#dc2626] !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none !border-none cursor-pointer !m-0 !min-w-[100px]",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    let query = supabase.from("holidays").delete();
    if (holiday.id) {
      query = query.eq("id", holiday.id);
    } else {
      query = query
        .is("department", null)
        .eq("date", holiday.date)
        .eq("type", holiday.type);
    }
    const { error } = await query;
    if (error) {
      showToast(error.message || "Delete failed", "error");
    } else {
      showToast("Holiday deleted successfully!", "success");
      setRefreshTick((t) => t + 1);
    }
  };

  // Full Edit Modal: Date + Type (Regular/Special) + Remarks
  const handleEditSavedHoliday = async (holiday) => {
    const safeDesc = String(holiday.description || "").replace(/"/g, "&quot;");
    const { value: formVal, isConfirmed } = await Swal.fire({
      title: "Edit Holiday",
      html: `
        <div style="text-align:left;display:flex;flex-direction:column;gap:12px;margin-top:8px">
          <div>
            <label style="display:block;font-size:0.8rem;font-weight:600;color:#374151;margin-bottom:4px">Holiday Date</label>
            <input id="swal-hol-date" type="date" value="${holiday.date}" style="width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:0.88rem;box-sizing:border-box" />
          </div>
          <div>
            <label style="display:block;font-size:0.8rem;font-weight:600;color:#374151;margin-bottom:4px">Holiday Type</label>
            <select id="swal-hol-type" style="width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:0.88rem;box-sizing:border-box;background:#fff">
              <option value="regular" ${holiday.type === "regular" ? "selected" : ""}>Regular Holiday (${regularRate}%)</option>
              <option value="special" ${holiday.type === "special" ? "selected" : ""}>Special Holiday (${specialRate}%)</option>
            </select>
          </div>
          <div>
            <label style="display:block;font-size:0.8rem;font-weight:600;color:#374151;margin-bottom:4px">Holiday Name / Remarks</label>
            <input id="swal-hol-desc" type="text" value="${safeDesc}" placeholder="e.g. Christmas Day, Bonifacio Day" style="width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:0.88rem;box-sizing:border-box" />
          </div>
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: "Save Changes",
      cancelButtonText: "Cancel",
      preConfirm: () => {
        const dateEl = document.getElementById("swal-hol-date");
        const typeEl = document.getElementById("swal-hol-type");
        const descEl = document.getElementById("swal-hol-desc");
        const newDate = normalizeHolidayDate(dateEl?.value);
        if (!newDate) {
          Swal.showValidationMessage("Please choose a valid holiday date.");
          return false;
        }
        return {
          date: newDate,
          type: typeEl?.value === "regular" ? "regular" : "special",
          description: (descEl?.value || "").trim() || null,
        };
      },
      customClass: {
        popup: "!rounded-3xl !shadow-[0_24px_60px_rgba(0,0,0,0.12)] !px-8 !py-8 !max-w-[440px]",
        title: "!text-gray-800 !text-[1.3rem] !font-bold !mt-1 !mb-1",
        actions: "!flex !items-center !justify-center !gap-3 !mt-5 !w-full",
        confirmButton:
          "!bg-[#237227] !text-white !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none !border-none cursor-pointer !m-0 !min-w-[120px]",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-6 !py-2.5 !text-sm !shadow-none cursor-pointer !m-0 !min-w-[100px]",
      },
      buttonsStyling: false,
    });
    if (!isConfirmed || !formVal) return;

    const parts = extractYearMonthFromDate(formVal.date);
    if (!parts) {
      showToast("Invalid date selected.", "error");
      return;
    }

    // Check duplicate if date changed
    if (formVal.date !== holiday.date) {
      const { data: dupRows } = await supabase
        .from("holidays")
        .select("id")
        .is("department", null)
        .eq("date", formVal.date);
      const conflict = (dupRows || []).find((r) => String(r.id) !== String(holiday.id));
      if (conflict) {
        showToast(`Another holiday already exists on ${formVal.date}.`, "warning");
        return;
      }
    }

    let query = supabase.from("holidays").update({
      date: formVal.date,
      type: formVal.type,
      description: formVal.description,
      month: parts.month,
      year: parts.year,
    });

    if (holiday.id) {
      query = query.eq("id", holiday.id);
    } else {
      query = query
        .is("department", null)
        .eq("date", holiday.date)
        .eq("type", holiday.type);
    }

    const { error } = await query;
    if (error) {
      showToast(error.message || "Failed to update holiday.", "error");
    } else {
      showToast("Holiday updated successfully!", "success");
      setRefreshTick((t) => t + 1);
    }
  };

  // Manual batch helpers (always derives month/year from actual date & blocks duplicates)
  const addHoliday = (type) => {
    const defaultDate = `${selectedYear}-${String(selectedMonth).padStart(2, "0")}-01`;
    if (type === "regular") {
      setRegularHolidays([...regularHolidays, { date: defaultDate, description: "" }]);
    } else {
      setSpecialHolidays([...specialHolidays, { date: defaultDate, description: "" }]);
    }
  };

  const updateHoliday = (type, idx, field, value) => {
    const setter = type === "regular" ? setRegularHolidays : setSpecialHolidays;
    setter((prev) => {
      const updated = [...prev];
      const cur =
        typeof updated[idx] === "object"
          ? { ...updated[idx] }
          : { date: updated[idx] || "", description: "" };
      cur[field] = value;
      updated[idx] = cur;
      return updated;
    });
  };

  const removeHoliday = (type, idx) => {
    if (type === "regular") {
      setRegularHolidays((prev) => prev.filter((_, i) => i !== idx));
    } else {
      setSpecialHolidays((prev) => prev.filter((_, i) => i !== idx));
    }
  };

  const handleSaveManual = async () => {
    const candidates = [
      ...regularHolidays.map((item) => ({
        date: normalizeHolidayDate(typeof item === "string" ? item : item?.date),
        description: (typeof item === "string" ? "" : item?.description || "").trim() || null,
        type: "regular",
      })),
      ...specialHolidays.map((item) => ({
        date: normalizeHolidayDate(typeof item === "string" ? item : item?.date),
        description: (typeof item === "string" ? "" : item?.description || "").trim() || null,
        type: "special",
      })),
    ].filter((c) => c.date);

    if (!candidates.length) {
      showToast("Please add at least one holiday date.", "info");
      return;
    }

    const seenInBatch = new Set();
    const skippedDuplicates = [];
    const inserts = [];

    for (const item of candidates) {
      const parts = extractYearMonthFromDate(item.date);
      if (!parts) continue;
      if (seenInBatch.has(item.date) || savedByDateMap.has(item.date)) {
        skippedDuplicates.push(item.date);
        continue;
      }
      seenInBatch.add(item.date);
      inserts.push({
        department: null,
        date: item.date,
        description: item.description,
        type: item.type,
        month: parts.month,
        year: parts.year,
      });
    }

    if (!inserts.length) {
      showToast(
        `Skipped duplicate date(s): ${skippedDuplicates.join(", ")}. Edit existing entries instead.`,
        "warning"
      );
      return;
    }

    setSaving(true);
    try {
      // Cross-check DB for any dates outside the currently loaded year
      const datesToCheck = inserts.map((i) => i.date);
      const { data: existingRows } = await supabase
        .from("holidays")
        .select("date")
        .is("department", null)
        .in("date", datesToCheck);
      const dbExistingSet = new Set((existingRows || []).map((r) => normalizeHolidayDate(r.date)));

      const finalInserts = inserts.filter((i) => {
        if (dbExistingSet.has(i.date)) {
          skippedDuplicates.push(i.date);
          return false;
        }
        return true;
      });

      if (!finalInserts.length) {
        showToast(`Holiday date(s) already exist: ${skippedDuplicates.join(", ")}`, "warning");
        return;
      }

      const { error } = await supabase.from("holidays").insert(finalInserts);
      if (error) {
        showToast(error.message || "Failed to save holidays", "error");
      } else {
        const suffix = skippedDuplicates.length
          ? ` (skipped duplicate: ${skippedDuplicates.join(", ")})`
          : "";
        showToast(`Saved ${finalInserts.length} custom holiday(s)!${suffix}`, "success");
        setRegularHolidays([]);
        setSpecialHolidays([]);
        setRefreshTick((t) => t + 1);
      }
    } finally {
      setSaving(false);
    }
  };

  // Selected date details for the interactive click panel below calendar
  const selectedDateInfo = useMemo(() => {
    if (!selectedDate) return null;
    const saved = savedByDateMap.get(selectedDate) || null;
    const pending = pendingByDateMap.get(selectedDate) || null;
    return {
      date: selectedDate,
      dayOfWeek: getDayOfWeekName(selectedDate),
      isRestDay: isRestDay(selectedDate),
      saved,
      pending,
    };
  }, [selectedDate, savedByDateMap, pendingByDateMap]);

  // Group full-year data by month (1..12) for Full-Year view
  const fullYearMonths = useMemo(() => {
    return MONTH_NAMES.map((monthName, idx) => {
      const m = idx + 1;
      const saved = yearSavedHolidays.filter((h) => {
        const parts = extractYearMonthFromDate(h.date);
        return parts && parts.month === m;
      });
      const pending = yearPendingHolidays.filter((h) => h.month === m);
      return { month: m, monthName, saved, pending };
    });
  }, [yearSavedHolidays, yearPendingHolidays]);

  return (
    <div className="holiday-manager-root w-full bg-[#f8fafc] rounded-3xl p-4 sm:p-6 border border-gray-200 font-sans shadow-none">
      <style>{`
        .holiday-manager-root button,
        .holiday-manager-root button:hover,
        .holiday-manager-root button:hover:not(:disabled),
        .holiday-manager-root button:focus,
        .holiday-manager-root button:active,
        .holiday-manager-root input,
        .holiday-manager-root select {
          transform: none !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .holiday-manager-root input:focus,
        .holiday-manager-root select:focus {
          border-color: #237227 !important;
          outline: none !important;
          box-shadow: 0 0 0 1px #237227 !important;
        }
      `}</style>

      {/* Header */}
      <div className="text-center mb-5">
        <h2 className="text-[2rem] sm:text-[2.2rem] font-bold text-gray-800 m-0">
          Manage Holidays
        </h2>
        <div className="h-1 w-16 bg-[#237227] mx-auto mt-2 mb-2.5 rounded-sm" />
        <p className="text-xs sm:text-sm text-gray-500 m-0">
          5-day workweek (Mon–Fri) · Saturday &amp; Sunday marked as Rest Days · Auto-detected
          holidays require approval before affecting payroll
        </p>
      </div>

      {/* Top Toolbar: Month/Year Nav, View Mode, Refresh Online */}
      <div className="bg-white rounded-2xl p-4 mb-5 border border-gray-200 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Month & Year Picker Controls */}
          <div className="flex flex-wrap items-center gap-2">
            {viewMode === "calendar" && (
              <button
                type="button"
                onClick={goToPrevMonth}
                className="p-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 cursor-pointer flex items-center justify-center"
                title="Previous month"
                aria-label="Previous month"
              >
                <FiChevronLeft size={18} />
              </button>
            )}

            {viewMode === "calendar" && (
              <select
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(Number(e.target.value))}
                aria-label="Select month"
                className="py-2 px-3 text-sm font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer"
              >
                {MONTH_NAMES.map((name, i) => (
                  <option key={name} value={i + 1}>
                    {name}
                  </option>
                ))}
              </select>
            )}

            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(Number(e.target.value))}
              aria-label="Select year"
              className="py-2 px-3 text-sm font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer"
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>

            {viewMode === "calendar" && (
              <button
                type="button"
                onClick={goToNextMonth}
                className="p-2 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700 cursor-pointer flex items-center justify-center"
                title="Next month"
                aria-label="Next month"
              >
                <FiChevronRight size={18} />
              </button>
            )}

            <button
              type="button"
              onClick={goToThisMonth}
              className="py-2 px-3 text-xs font-semibold rounded-lg border border-gray-300 bg-gray-50 hover:bg-gray-100 text-gray-700 cursor-pointer"
            >
              This Month
            </button>
          </div>

          {/* Right Controls: View Switcher + Online Refresh */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex p-1 bg-gray-100 rounded-xl border border-gray-200">
              <button
                type="button"
                onClick={() => setViewMode("calendar")}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer border-none ${
                  viewMode === "calendar"
                    ? "bg-[#237227] text-white"
                    : "bg-transparent text-gray-600 hover:text-gray-800"
                }`}
              >
                Calendar View
              </button>
              <button
                type="button"
                onClick={() => setViewMode("year")}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer border-none ${
                  viewMode === "year"
                    ? "bg-[#237227] text-white"
                    : "bg-transparent text-gray-600 hover:text-gray-800"
                }`}
              >
                Full Year ({selectedYear})
              </button>
            </div>

            <button
              type="button"
              onClick={() => handleRefreshOnlineHolidays(false)}
              disabled={detectingRemote}
              className="inline-flex items-center gap-1.5 py-2 px-3 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-[#237227] text-xs font-semibold cursor-pointer disabled:opacity-60"
              title="Check online PH holiday calendar for updates & proclamations"
            >
              <FiRefreshCw size={13} className={detectingRemote ? "animate-spin" : ""} />
              {detectingRemote ? "Checking..." : "Check Online PH Holidays"}
            </button>
          </div>
        </div>

        {/* Summary Chips + Legend */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2.5 border-t border-gray-100 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-red-50 text-[#dc2626] border border-red-200 font-semibold">
              <span className="w-2.5 h-2.5 rounded-full bg-[#dc2626] inline-block" />
              Regular ({regularRate}%):{" "}
              {viewMode === "calendar" ? monthSummary.regularCount : yearSummary.regularCount}
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 border border-amber-200 font-semibold">
              <span className="w-2.5 h-2.5 rounded-full bg-[#f59e42] inline-block" />
              Special ({specialRate}%):{" "}
              {viewMode === "calendar" ? monthSummary.specialCount : yearSummary.specialCount}
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-50 text-sky-700 border border-dashed border-sky-400 font-semibold">
              Pending Approval:{" "}
              {viewMode === "calendar" ? monthSummary.pendingCount : yearSummary.pendingCount}
            </span>
            {viewMode === "calendar" && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 border border-slate-300 font-semibold">
                <span className="w-2.5 h-2.5 rounded-sm bg-slate-400 inline-block" />
                Rest Days (Sat/Sun): {monthSummary.restDayCount}
              </span>
            )}
          </div>
          {detectStatusNote && (
            <span className="text-[11px] text-gray-500">{detectStatusNote}</span>
          )}
        </div>
      </div>

      {/* =========================================================
          CALENDAR VIEW (Mon-Fri Working Days, Sat-Sun Rest Days)
         ========================================================= */}
      {viewMode === "calendar" && (
        <div className="bg-white rounded-2xl p-4 sm:p-5 mb-6 border border-gray-200">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <FiCalendar className="text-[#237227] text-lg" />
              <h3 className="text-base sm:text-lg font-bold text-gray-800 m-0">
                {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
              </h3>
              {loadingHolidays && (
                <span className="text-xs text-gray-400 font-medium">Loading...</span>
              )}
            </div>
            <span className="text-xs text-gray-500">
              Click any date to approve, edit, or add a holiday
            </span>
          </div>

          {/* Weekday Header Row (Mon -> Fri, Sat Rest, Sun Rest) */}
          <div className="grid grid-cols-7 gap-1.5 mb-1.5">
            {WEEKDAY_HEADERS_MON_FIRST.map((day) => (
              <div
                key={day.key}
                className={`py-2 px-1 text-center rounded-lg text-xs font-bold ${
                  day.isRestDay
                    ? "bg-slate-200/80 text-slate-700 border border-slate-300/70"
                    : "bg-gray-100 text-gray-700"
                }`}
              >
                <div>{day.short}</div>
                {day.isRestDay && (
                  <div className="text-[10px] font-semibold text-slate-500 leading-tight">
                    Rest Day
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Calendar Day Cells */}
          <div className="grid grid-cols-7 gap-1.5">
            {calendarCells.map((cell) => {
              if (cell.isPadding) {
                return (
                  <div
                    key={cell.key}
                    className={`min-h-[78px] sm:min-h-[96px] rounded-xl border border-transparent ${
                      cell.isRestDay ? "bg-slate-100/50" : "bg-gray-50/40"
                    }`}
                  />
                );
              }

              const saved = savedByDateMap.get(cell.date) || null;
              const pending = pendingByDateMap.get(cell.date) || null;
              const isToday = cell.date === todayYmd;
              const isSelected = cell.date === selectedDate;

              let cellClasses = cell.isRestDay
                ? "bg-slate-100/90 border-slate-200 hover:border-slate-400"
                : "bg-white border-gray-200 hover:border-[#237227]/60";

              if (saved) {
                cellClasses =
                  saved.type === "regular"
                    ? "bg-red-50/90 border-red-300 hover:border-[#dc2626]"
                    : "bg-amber-50/90 border-amber-300 hover:border-amber-500";
              } else if (pending) {
                cellClasses =
                  pending.type === "regular"
                    ? "bg-red-50/40 border-dashed border-2 border-red-400 hover:bg-red-50/80"
                    : "bg-amber-50/40 border-dashed border-2 border-amber-400 hover:bg-amber-50/80";
              }

              if (isSelected) {
                cellClasses += " ring-2 ring-[#237227]";
              } else if (isToday) {
                cellClasses += " ring-2 ring-[#237227]/45";
              }

              return (
                <button
                  key={cell.key}
                  type="button"
                  onClick={() => {
                    setSelectedDate(cell.date === selectedDate ? null : cell.date);
                    setQuickAddDesc("");
                  }}
                  className={`min-h-[78px] sm:min-h-[96px] rounded-xl border p-1.5 sm:p-2 text-left flex flex-col justify-between cursor-pointer transition-colors ${cellClasses}`}
                >
                  {/* Top row: Day Number + Today / Rest Day tag */}
                  <div className="flex items-start justify-between gap-1 w-full">
                    <span
                      className={`text-xs sm:text-sm font-bold leading-none ${
                        isToday
                          ? "bg-[#237227] text-white px-1.5 py-0.5 rounded-md"
                          : cell.isRestDay
                          ? "text-slate-600"
                          : "text-gray-800"
                      }`}
                    >
                      {cell.dayNumber}
                    </span>

                    {cell.isRestDay && (
                      <span className="text-[9px] sm:text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-200/90 text-slate-600 leading-none truncate">
                        Rest
                      </span>
                    )}
                  </div>

                  {/* Bottom row: Holiday Label */}
                  <div className="w-full mt-1">
                    {saved ? (
                      <div className="flex flex-col gap-0.5">
                        <span
                          className={`inline-block text-[9px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded w-fit leading-tight ${
                            saved.type === "regular"
                              ? "bg-[#dc2626] text-white"
                              : "bg-[#d97706] text-white"
                          }`}
                        >
                          {saved.type === "regular" ? "Regular" : "Special"}
                        </span>
                        <span
                          className={`text-[10px] sm:text-[11px] font-semibold leading-tight line-clamp-2 ${
                            saved.type === "regular" ? "text-red-900" : "text-amber-900"
                          }`}
                          title={saved.description || (saved.type === "regular" ? "Regular Holiday" : "Special Holiday")}
                        >
                          {saved.description ||
                            (saved.type === "regular" ? "Regular Holiday" : "Special Holiday")}
                        </span>
                      </div>
                    ) : pending ? (
                      <div className="flex flex-col gap-0.5">
                        <span
                          className={`inline-block text-[9px] sm:text-[10px] font-bold px-1.5 py-0.5 rounded w-fit leading-tight border ${
                            pending.type === "regular"
                              ? "bg-white text-[#dc2626] border-red-400"
                              : "bg-white text-amber-700 border-amber-400"
                          }`}
                        >
                          Pending · {pending.type === "regular" ? "Reg" : "Spec"}
                        </span>
                        <span
                          className="text-[10px] sm:text-[11px] font-medium text-gray-700 leading-tight line-clamp-2"
                          title={pending.name}
                        >
                          {pending.name}
                        </span>
                      </div>
                    ) : cell.isRestDay ? (
                      <span className="text-[10px] text-slate-400 font-medium hidden sm:inline">
                        Rest Day
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Interactive Selected Date Action Drawer */}
          {selectedDateInfo && (
            <div className="mt-4 p-4 rounded-2xl bg-gray-50 border border-gray-200 flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-gray-800">
                      {selectedDateInfo.date} ({selectedDateInfo.dayOfWeek})
                    </span>
                    {selectedDateInfo.isRestDay && (
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                        Rest Day (Sat/Sun)
                      </span>
                    )}
                    {selectedDateInfo.saved && (
                      <span
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                          selectedDateInfo.saved.type === "regular"
                            ? "bg-[#dc2626] text-white"
                            : "bg-[#d97706] text-white"
                        }`}
                      >
                        Approved ·{" "}
                        {selectedDateInfo.saved.type === "regular"
                          ? `Regular (${regularRate}%)`
                          : `Special (${specialRate}%)`}
                      </span>
                    )}
                    {selectedDateInfo.pending && (
                      <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 border border-sky-300">
                        Auto-Detected · Pending Approval
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedDate(null)}
                  className="p-1 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-600 cursor-pointer border-none"
                  title="Close"
                >
                  <FiX size={14} />
                </button>
              </div>

              {/* Case A: Pending Auto-Detected Holiday -> Approve as Regular / Special / Dismiss */}
              {selectedDateInfo.pending && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-sm text-gray-700">
                    <div className="font-semibold text-gray-900">
                      {selectedDateInfo.pending.name}
                    </div>
                    <div className="text-xs text-gray-500 mt-0.5">
                      Suggested:{" "}
                      <strong>
                        {selectedDateInfo.pending.type === "regular"
                          ? `Regular Holiday (${regularRate}%)`
                          : `Special Holiday (${specialRate}%)`}
                      </strong>
                      {selectedDateInfo.pending.proclamationNote && (
                        <span className="ml-2 text-amber-700 font-medium">
                          · {selectedDateInfo.pending.proclamationNote}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        handleApproveHoliday(
                          selectedDateInfo.date,
                          "regular",
                          selectedDateInfo.pending.name
                        )
                      }
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer ${
                        selectedDateInfo.pending.type === "regular"
                          ? "bg-[#dc2626] text-white border-none"
                          : "bg-white text-[#dc2626] border border-[#dc2626]"
                      }`}
                    >
                      <FiCheck size={14} />
                      Approve Regular ({regularRate}%)
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        handleApproveHoliday(
                          selectedDateInfo.date,
                          "special",
                          selectedDateInfo.pending.name
                        )
                      }
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer ${
                        selectedDateInfo.pending.type === "special"
                          ? "bg-[#d97706] text-white border-none"
                          : "bg-white text-[#b45309] border border-amber-400"
                      }`}
                    >
                      <FiCheck size={14} />
                      Approve Special ({specialRate}%)
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleDismissDetected(selectedDateInfo.date)}
                      className="px-3 py-2 rounded-lg text-xs font-semibold bg-gray-200 hover:bg-gray-300 text-gray-700 border-none cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              {/* Case B: Already Approved Holiday -> Edit or Delete */}
              {selectedDateInfo.saved && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-sm text-gray-700">
                    <span className="font-semibold text-gray-900">
                      {selectedDateInfo.saved.description || "No remarks"}
                    </span>
                    <span className="text-xs text-gray-500 ml-2">(Active in payroll)</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleEditSavedHoliday(selectedDateInfo.saved)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-white border border-gray-300 hover:bg-gray-100 text-gray-700 cursor-pointer"
                    >
                      <FiEdit2 size={13} />
                      Edit Holiday
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteSavedHoliday(selectedDateInfo.saved)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-[#e11d48] hover:bg-[#be123c] text-white border-none cursor-pointer"
                    >
                      <FiTrash2 size={13} />
                      Delete
                    </button>
                  </div>
                </div>
              )}

              {/* Case C: Empty Date -> Quick Add Custom / Local Holiday */}
              {!selectedDateInfo.saved && !selectedDateInfo.pending && (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="text"
                    value={quickAddDesc}
                    onChange={(e) => setQuickAddDesc(e.target.value)}
                    placeholder="Holiday name / remarks (e.g. City Charter Day, Company Holiday)"
                    className="flex-1 py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800"
                  />
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        handleApproveHoliday(
                          selectedDateInfo.date,
                          "regular",
                          quickAddDesc || "Regular Holiday"
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-[#dc2626] text-white border-none cursor-pointer"
                    >
                      <FiPlus size={13} />
                      Add as Regular ({regularRate}%)
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        handleApproveHoliday(
                          selectedDateInfo.date,
                          "special",
                          quickAddDesc || "Special Holiday"
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-[#d97706] text-white border-none cursor-pointer"
                    >
                      <FiPlus size={13} />
                      Add as Special ({specialRate}%)
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* =========================================================
          PENDING AUTO-DETECTED HOLIDAYS (APPROVAL QUEUE)
         ========================================================= */}
      {((viewMode === "calendar" && (monthPendingHolidays.length > 0 || monthDismissedCount > 0)) ||
        (viewMode === "year" && (yearPendingHolidays.length > 0 || yearDismissedCount > 0))) && (
        <div className="bg-white rounded-2xl p-5 mb-6 border border-sky-200">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              <FiAlertTriangle className="text-sky-600 text-lg shrink-0" />
              <div>
                <h3 className="text-sm sm:text-base font-bold text-gray-800 m-0">
                  Auto-Detected PH Holidays — Pending Approval (
                  {viewMode === "calendar"
                    ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`
                    : selectedYear}
                  )
                </h3>
                <p className="text-xs text-gray-500 m-0 mt-0.5">
                  Choose whether to approve each detected date as a Regular ({regularRate}%) or
                  Special ({specialRate}%) holiday, or dismiss if not applicable.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(viewMode === "calendar" ? monthDismissedCount : yearDismissedCount) > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    handleRestoreDismissed(viewMode === "calendar" ? "month" : "year")
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 text-gray-700 border-none cursor-pointer"
                >
                  <FiRotateCcw size={13} />
                  Restore{" "}
                  {viewMode === "calendar" ? monthDismissedCount : yearDismissedCount} Dismissed
                </button>
              )}

              {(viewMode === "calendar" ? monthPendingHolidays : yearPendingHolidays).length >
                0 && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    handleApproveAllSuggested(
                      viewMode === "calendar" ? monthPendingHolidays : yearPendingHolidays,
                      viewMode === "calendar"
                        ? `${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`
                        : String(selectedYear)
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-[#237227] text-white border-none cursor-pointer disabled:opacity-60"
                >
                  <FiCheckCircle size={14} />
                  Approve All as Suggested (
                  {(viewMode === "calendar" ? monthPendingHolidays : yearPendingHolidays).length})
                </button>
              )}
            </div>
          </div>

          {(viewMode === "calendar" ? monthPendingHolidays : yearPendingHolidays).length === 0 ? (
            <p className="text-xs text-gray-500 italic m-0">
              No pending auto-detected holidays right now. Click &ldquo;Restore Dismissed&rdquo; if
              you want to bring back hidden suggestions.
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {(viewMode === "calendar" ? monthPendingHolidays : yearPendingHolidays).map((h) => (
                <div
                  key={h.date}
                  className={`rounded-xl py-3 px-4 border flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
                    h.type === "regular"
                      ? "bg-red-50/40 border-dashed border-red-300"
                      : "bg-amber-50/40 border-dashed border-amber-300"
                  }`}
                >
                  <div className="flex flex-col gap-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-gray-900 text-sm">{h.date}</span>
                      <span className="text-xs text-gray-500 font-medium">{h.dayOfWeek}</span>
                      {h.isRestDay && (
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-700">
                          Rest Day
                        </span>
                      )}
                      <span
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-md ${
                          h.type === "regular"
                            ? "bg-red-100 text-[#dc2626]"
                            : "bg-amber-100 text-amber-800"
                        }`}
                      >
                        Suggested: {h.type === "regular" ? "Regular" : "Special"}
                      </span>
                      {h.isDoubleHoliday && (
                        <span className="text-[11px] font-bold px-2 py-0.5 rounded-md bg-rose-100 text-rose-700">
                          Double Regular Holiday
                        </span>
                      )}
                      {h.needsConfirmation && (
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-sky-100 text-sky-800">
                          Verify Proclamation
                        </span>
                      )}
                    </div>
                    <div className="text-sm font-semibold text-gray-800">{h.name}</div>
                    {h.proclamationNote && (
                      <div className="text-xs text-amber-700">{h.proclamationNote}</div>
                    )}
                  </div>

                  {/* Direct Approval Buttons: Approve Regular | Approve Special | Dismiss */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleApproveHoliday(h.date, "regular", h.name)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-60 ${
                        h.type === "regular"
                          ? "bg-[#dc2626] text-white border-none"
                          : "bg-white text-[#dc2626] border border-[#dc2626]"
                      }`}
                    >
                      <FiCheck size={13} />
                      Approve Regular
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleApproveHoliday(h.date, "special", h.name)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-60 ${
                        h.type === "special"
                          ? "bg-[#d97706] text-white border-none"
                          : "bg-white text-[#b45309] border border-amber-400"
                      }`}
                    >
                      <FiCheck size={13} />
                      Approve Special
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleDismissDetected(h.date)}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-gray-200 hover:bg-gray-300 text-gray-700 border-none cursor-pointer"
                      title="Dismiss this suggestion"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* =========================================================
          FULL-YEAR VIEW (All 12 Months Overview)
         ========================================================= */}
      {viewMode === "year" && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 mb-6">
          {fullYearMonths.map((bucket) => (
            <div
              key={bucket.month}
              className="bg-white rounded-2xl p-4 border border-gray-200 flex flex-col gap-2.5"
            >
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-gray-100">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedMonth(bucket.month);
                    setViewMode("calendar");
                  }}
                  className="text-sm font-bold text-gray-800 hover:text-[#237227] bg-transparent border-none p-0 cursor-pointer flex items-center gap-1.5"
                >
                  <FiCalendar size={14} className="text-[#237227]" />
                  {bucket.monthName} {selectedYear}
                </button>
                <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                  <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-[#237227]">
                    {bucket.saved.length} Approved
                  </span>
                  {bucket.pending.length > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-dashed border-sky-300">
                      {bucket.pending.length} Pending
                    </span>
                  )}
                </div>
              </div>

              {bucket.saved.length === 0 && bucket.pending.length === 0 ? (
                <p className="text-xs text-gray-400 italic m-0">No holidays in this month.</p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {bucket.saved.map((h) => (
                    <div
                      key={h.id || h.date}
                      className="flex items-center justify-between gap-2 text-xs py-1.5 px-2.5 rounded-lg bg-gray-50"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="font-bold text-gray-800 shrink-0">{h.date.slice(5)}</span>
                        <span className="text-gray-700 truncate">
                          {h.description || "Holiday"}
                        </span>
                        {isRestDay(h.date) && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 shrink-0">
                            Rest
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                            h.type === "regular"
                              ? "bg-red-100 text-[#dc2626]"
                              : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          {h.type === "regular" ? "Regular" : "Special"}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleEditSavedHoliday(h)}
                          className="p-1 rounded bg-gray-200 hover:bg-gray-300 text-gray-700 border-none cursor-pointer"
                          title="Edit"
                        >
                          <FiEdit2 size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteSavedHoliday(h)}
                          className="p-1 rounded bg-[#e11d48] text-white border-none cursor-pointer"
                          title="Delete"
                        >
                          <FiTrash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                  {bucket.pending.map((p) => (
                    <div
                      key={p.date}
                      className="flex items-center justify-between gap-2 text-xs py-1.5 px-2.5 rounded-lg border border-dashed border-sky-300 bg-sky-50/40"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="font-bold text-gray-800 shrink-0">{p.date.slice(5)}</span>
                        <span className="text-gray-600 truncate">{p.name}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleApproveHoliday(p.date, "regular", p.name)}
                          className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#dc2626] text-white border-none cursor-pointer"
                          title="Approve as Regular Holiday"
                        >
                          Reg
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => handleApproveHoliday(p.date, "special", p.name)}
                          className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#d97706] text-white border-none cursor-pointer"
                          title="Approve as Special Holiday"
                        >
                          Spec
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* =========================================================
          APPROVED HOLIDAYS LIST (Active in Payroll for Selected Month)
         ========================================================= */}
      {viewMode === "calendar" && (
        <div className="bg-white rounded-2xl p-5 mb-6 border border-gray-200 shadow-none">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2 text-sm font-bold text-gray-800">
              <FiCheckCircle className="text-lg text-[#237227]" />
              <span>
                Approved Global Holidays for {MONTH_NAMES[selectedMonth - 1]} {selectedYear} (
                {monthKey})
              </span>
            </div>
            <span className="text-xs text-gray-500">Active in Payroll</span>
          </div>

          {monthSavedHolidays.length === 0 ? (
            <p className="text-xs text-gray-400 italic m-0">
              No approved holidays saved for {MONTH_NAMES[selectedMonth - 1]} {selectedYear} yet.
              Approve an auto-detected holiday above or click any date on the calendar to add one.
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              {monthSavedHolidays.map((h, idx) => (
                <div
                  key={h.id || idx}
                  className="bg-gray-100/80 rounded-xl py-3 px-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                    <span className="font-semibold text-gray-800 text-sm shrink-0">{h.date}</span>
                    <span className="text-xs text-gray-500 shrink-0">
                      {getDayOfWeekName(h.date)}
                    </span>
                    {isRestDay(h.date) && (
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 font-semibold shrink-0">
                        Rest Day
                      </span>
                    )}
                    {h.description ? (
                      <span className="text-xs px-2.5 py-1 rounded-md bg-emerald-50 text-[#237227] border border-emerald-200 font-medium truncate max-w-[280px]">
                        {h.description}
                      </span>
                    ) : (
                      <span className="text-xs text-gray-400 italic">No remarks</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                    <span
                      className={`text-xs sm:text-sm font-semibold px-2.5 py-1 rounded-md ${
                        h.type === "regular"
                          ? "text-[#dc2626] bg-red-100/80"
                          : "text-[#d97706] bg-amber-100/80"
                      }`}
                    >
                      {h.type === "regular"
                        ? `Regular Holiday (${regularRate}%)`
                        : `Special Holiday (${specialRate}%)`}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleEditSavedHoliday(h)}
                      className="p-1.5 rounded-lg bg-gray-200 hover:bg-gray-300 text-gray-700 cursor-pointer border-none flex items-center justify-center transition-colors"
                      title="Edit date, type, or remarks"
                    >
                      <FiEdit2 size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteSavedHoliday(h)}
                      className="p-1.5 rounded-lg bg-[#e11d48] text-white hover:bg-[#be123c] cursor-pointer border-none flex items-center justify-center transition-colors"
                      title="Delete holiday"
                    >
                      <FiTrash2 size={15} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* =========================================================
          MANUAL CUSTOM / LOCAL HOLIDAYS (Batch Add)
         ========================================================= */}
      <div className="bg-white rounded-2xl p-5 border border-gray-200">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-gray-800 m-0">
              Add Custom / Local Holidays Manually
            </h3>
            <p className="text-xs text-gray-500 m-0 mt-0.5">
              For city fiestas, charter days, or company-declared non-working days
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowManualForm((v) => !v)}
            className="px-3.5 py-2 rounded-lg text-xs font-semibold border border-gray-300 bg-gray-50 hover:bg-gray-100 text-gray-700 cursor-pointer"
          >
            {showManualForm ? "Hide Manual Form" : "+ Open Batch Entry"}
          </button>
        </div>

        {showManualForm && (
          <div className="mt-4 pt-4 border-t border-gray-100">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mb-5">
              {/* Regular Holidays Card */}
              <div className="bg-gray-50/70 rounded-2xl p-4 border border-gray-200 flex flex-col justify-between">
                <div>
                  <h4 className="text-sm font-bold text-gray-800 m-0 mb-3">
                    Regular Holidays{" "}
                    <span className="text-[#dc2626] font-bold">({regularRate}%)</span>
                  </h4>
                  {regularHolidays.length === 0 && (
                    <p className="text-xs text-gray-400 italic mb-3">
                      No pending regular holidays. Click below to add.
                    </p>
                  )}
                  {regularHolidays.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 mb-2.5"
                    >
                      <input
                        type="date"
                        value={item?.date || ""}
                        onChange={(e) => updateHoliday("regular", idx, "date", e.target.value)}
                        className="w-full sm:w-[145px] py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer shrink-0"
                      />
                      <input
                        type="text"
                        placeholder="Remarks (e.g. Local Charter Day)"
                        value={item?.description || ""}
                        onChange={(e) =>
                          updateHoliday("regular", idx, "description", e.target.value)
                        }
                        className="flex-1 min-w-0 py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800"
                      />
                      <button
                        type="button"
                        onClick={() => removeHoliday("regular", idx)}
                        className="p-2 bg-rose-50 text-rose-600 border border-rose-200 rounded-lg hover:bg-rose-100 cursor-pointer flex items-center justify-center shrink-0 self-end sm:self-auto"
                        title="Remove"
                      >
                        <FiX size={15} />
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => addHoliday("regular")}
                  className="w-full py-2 mt-2 rounded-lg bg-[#dc2626] text-white font-semibold text-xs cursor-pointer border-none"
                >
                  + Add Regular Holiday
                </button>
              </div>

              {/* Special Holidays Card */}
              <div className="bg-gray-50/70 rounded-2xl p-4 border border-gray-200 flex flex-col justify-between">
                <div>
                  <h4 className="text-sm font-bold text-gray-800 m-0 mb-3">
                    Special Holidays{" "}
                    <span className="text-[#d97706] font-bold">({specialRate}%)</span>
                  </h4>
                  {specialHolidays.length === 0 && (
                    <p className="text-xs text-gray-400 italic mb-3">
                      No pending special holidays. Click below to add.
                    </p>
                  )}
                  {specialHolidays.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 mb-2.5"
                    >
                      <input
                        type="date"
                        value={item?.date || ""}
                        onChange={(e) => updateHoliday("special", idx, "date", e.target.value)}
                        className="w-full sm:w-[145px] py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer shrink-0"
                      />
                      <input
                        type="text"
                        placeholder="Remarks (e.g. City Fiesta)"
                        value={item?.description || ""}
                        onChange={(e) =>
                          updateHoliday("special", idx, "description", e.target.value)
                        }
                        className="flex-1 min-w-0 py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800"
                      />
                      <button
                        type="button"
                        onClick={() => removeHoliday("special", idx)}
                        className="p-2 bg-rose-50 text-rose-600 border border-rose-200 rounded-lg hover:bg-rose-100 cursor-pointer flex items-center justify-center shrink-0 self-end sm:self-auto"
                        title="Remove"
                      >
                        <FiX size={15} />
                      </button>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => addHoliday("special")}
                  className="w-full py-2 mt-2 rounded-lg bg-[#d97706] text-white font-semibold text-xs cursor-pointer border-none"
                >
                  + Add Special Holiday
                </button>
              </div>
            </div>

            <div className="flex justify-center">
              <button
                type="button"
                onClick={handleSaveManual}
                disabled={saving}
                className="px-8 py-2.5 text-sm font-semibold rounded-lg border-none cursor-pointer bg-[#237227] text-white inline-flex items-center justify-center min-w-[180px] disabled:opacity-70"
              >
                {saving ? "Saving..." : "Save Custom Holidays"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
