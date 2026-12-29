import React, { useEffect, useState, useCallback, useRef, useMemo } from "react";
import * as XLSX from "xlsx";
import {
  FiSearch,
  FiDownload,
  FiCalendar,
  FiChevronDown,
  FiX,
  FiRefreshCw,
  FiArrowLeft,
} from "react-icons/fi";
import { useLoading } from "../LoadingContext";
import {
  fetchAttendanceSummary,
  fetchAttendanceSummaryBreakdown,
} from "../utils/attendanceApi";

const MONTH_OPTIONS = [
  { value: 1, label: "January" },
  { value: 2, label: "February" },
  { value: 3, label: "March" },
  { value: 4, label: "April" },
  { value: 5, label: "May" },
  { value: 6, label: "June" },
  { value: 7, label: "July" },
  { value: 8, label: "August" },
  { value: 9, label: "September" },
  { value: 10, label: "October" },
  { value: 11, label: "November" },
  { value: 12, label: "December" },
];

export function formatMinutesAsHoursMinutes(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function formatMinutesAsClock(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatDayNumber(val) {
  const n = Math.round((Number(val) || 0) * 100) / 100;
  return Number.isInteger(n) ? String(n) : String(n);
}

function getStatusBadgeMeta(status) {
  switch (status) {
    case "present":
      return { label: "Present", cls: "bg-[#237227]/10 text-[#237227] border-[#237227]/25" };
    case "half_day":
      return { label: "Half-Day", cls: "bg-amber-50 text-amber-700 border-amber-200" };
    case "absent":
      return { label: "Absent", cls: "bg-red-50 text-red-600 border-red-200" };
    case "paid_leave":
      return { label: "Paid Leave", cls: "bg-indigo-50 text-indigo-700 border-indigo-200" };
    case "unpaid_leave":
      return { label: "Unpaid Leave", cls: "bg-orange-50 text-orange-700 border-orange-200" };
    case "holiday":
      return { label: "Holiday", cls: "bg-sky-50 text-sky-700 border-sky-200" };
    case "rest_day":
      return { label: "Day Off", cls: "bg-gray-100 text-gray-500 border-gray-200" };
    case "upcoming":
      return { label: "Upcoming", cls: "bg-slate-50 text-slate-400 border-slate-200" };
    default:
      return { label: status || "—", cls: "bg-gray-100 text-gray-600 border-gray-200" };
  }
}

function getOtStatusBadgeMeta(otStatus) {
  if (otStatus === "approved") {
    return { label: "Approved", cls: "bg-[#237227]/10 text-[#237227] border-[#237227]/25" };
  }
  if (otStatus === "denied") {
    return { label: "Denied", cls: "bg-red-50 text-red-600 border-red-200" };
  }
  return { label: "Pending", cls: "bg-amber-50 text-amber-700 border-amber-200" };
}

export default function AttendanceSummary() {
  const { setLoading } = useLoading();
  const setLoadingRef = useRef(setLoading);
  setLoadingRef.current = setLoading;
  const hasLoadedOnceRef = useRef(false);
  const abortControllerRef = useRef(null);
  const requestSeqRef = useRef(0);

  const now = useMemo(() => new Date(), []);
  const [mode, setMode] = useState("monthly");
  const [year, setYear] = useState(() => now.getFullYear());
  const [month, setMonth] = useState(() => now.getMonth() + 1);

  // Filter inputs + applied filters (supports both instant Apply button and Enter key)
  const [searchInput, setSearchInput] = useState("");
  const [departmentInput, setDepartmentInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [appliedDepartment, setAppliedDepartment] = useState("");

  const [rows, setRows] = useState([]);
  const [totals, setTotals] = useState(null);
  const [periodInfo, setPeriodInfo] = useState(null);
  const [departments, setDepartments] = useState([]);
  const [availableYears, setAvailableYears] = useState(() => [now.getFullYear()]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);

  // Selection + Export dropdown
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef(null);

  // Breakdown Modal state
  const [breakdownModal, setBreakdownModal] = useState({
    open: false,
    loading: false,
    error: null,
    employee: null,
    period: null,
    mode: "monthly",
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    cameFromAnnual: false,
  });

  // Close export dropdown on outside click
  useEffect(() => {
    if (!exportMenuOpen) return;
    const handleClickOutside = (e) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [exportMenuOpen]);

  // Close breakdown modal on Escape
  useEffect(() => {
    if (!breakdownModal.open) return;
    const handleKey = (e) => {
      if (e.key === "Escape") {
        setBreakdownModal((prev) => ({ ...prev, open: false }));
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [breakdownModal.open]);

  const loadSummary = useCallback(async () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const reqId = ++requestSeqRef.current;

    setIsLoading(true);
    setError(null);

    try {
      const result = await fetchAttendanceSummary(
        {
          mode,
          year,
          month: mode === "monthly" ? month : undefined,
          search: appliedSearch,
          department: appliedDepartment,
        },
        { signal: controller.signal }
      );

      if (reqId !== requestSeqRef.current) return;

      setRows(Array.isArray(result?.rows) ? result.rows : []);
      setTotals(result?.totals || null);
      setPeriodInfo(result?.period || null);
      if (Array.isArray(result?.departments)) {
        setDepartments(result.departments);
      }
      if (Array.isArray(result?.availableYears) && result.availableYears.length > 0) {
        setAvailableYears(result.availableYears);
      }
      setSelectedIds(new Set());
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (reqId !== requestSeqRef.current) return;
      setError(err.message || "Failed to load attendance summary.");
    } finally {
      if (reqId === requestSeqRef.current) {
        setIsLoading(false);
        if (!hasLoadedOnceRef.current) {
          hasLoadedOnceRef.current = true;
          setLoadingRef.current(false);
        }
      }
    }
  }, [mode, year, month, appliedSearch, appliedDepartment]);

  useEffect(() => {
    loadSummary();
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [loadSummary]);

  const handleApplyFilters = (e) => {
    if (e && typeof e.preventDefault === "function") e.preventDefault();
    setAppliedSearch(searchInput.trim());
    setAppliedDepartment(departmentInput);
  };

  const handleResetFilters = () => {
    setSearchInput("");
    setDepartmentInput("");
    setAppliedSearch("");
    setAppliedDepartment("");
  };

  const allSelected = rows.length > 0 && selectedIds.size === rows.length;

  const handleToggleSelectAll = (e) => {
    if (e.target.checked) {
      setSelectedIds(new Set(rows.map((r) => r.personId)));
    } else {
      setSelectedIds(new Set());
    }
  };

  const handleToggleSelectRow = (personId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(personId)) next.delete(personId);
      else next.add(personId);
      return next;
    });
  };

  const loadEmployeeBreakdown = async ({
    personId,
    targetMode,
    targetYear,
    targetMonth,
    cameFromAnnual = false,
  }) => {
    setBreakdownModal({
      open: true,
      loading: true,
      error: null,
      employee: null,
      period: null,
      mode: targetMode,
      year: targetYear,
      month: targetMonth,
      cameFromAnnual,
    });

    try {
      const res = await fetchAttendanceSummaryBreakdown({
        personId,
        mode: targetMode,
        year: targetYear,
        month: targetMode === "monthly" ? targetMonth : undefined,
      });
      setBreakdownModal((prev) => ({
        ...prev,
        loading: false,
        employee: res?.employee || null,
        period: res?.period || null,
      }));
    } catch (err) {
      setBreakdownModal((prev) => ({
        ...prev,
        loading: false,
        error: err.message || "Failed to load employee breakdown.",
      }));
    }
  };

  const buildExportRows = () => {
    const targetRows =
      selectedIds.size > 0 ? rows.filter((r) => selectedIds.has(r.personId)) : rows;

    const mapped = targetRows.map((r) => ({
      "Person ID": r.personId,
      Employee: r.name,
      Department: r.department || "",
      Present: r.presentDays,
      "Confirmed Absences": r.confirmedAbsences,
      "Paid Leave": r.paidLeaveDays,
      "Unpaid Leave": r.unpaidLeaveDays,
      "Scheduled Workdays": r.scheduledWorkdays,
      "Days Off": r.daysOffCount,
      Holidays: r.holidaysCount,
      "Regular Hours": formatMinutesAsHoursMinutes(r.regularMinutes),
      Late: formatMinutesAsClock(r.lateMinutes),
      "Early Clock-out": formatMinutesAsClock(r.earlyOutMinutes),
      "Approved OT": formatMinutesAsHoursMinutes(r.approvedOtMinutes),
      "Payable OT": formatMinutesAsHoursMinutes(r.payableOtMinutes),
      "Worked Hours": formatMinutesAsHoursMinutes(r.workedMinutes),
    }));

    if (targetRows.length > 0) {
      const agg = targetRows.reduce(
        (acc, r) => {
          acc.presentDays += r.presentDays;
          acc.confirmedAbsences += r.confirmedAbsences;
          acc.paidLeaveDays += r.paidLeaveDays;
          acc.unpaidLeaveDays += r.unpaidLeaveDays;
          acc.scheduledWorkdays += r.scheduledWorkdays;
          acc.daysOffCount += r.daysOffCount;
          acc.holidaysCount += r.holidaysCount;
          acc.regularMinutes += r.regularMinutes;
          acc.lateMinutes += r.lateMinutes;
          acc.earlyOutMinutes += r.earlyOutMinutes;
          acc.approvedOtMinutes += r.approvedOtMinutes;
          acc.payableOtMinutes += r.payableOtMinutes;
          acc.workedMinutes += r.workedMinutes;
          return acc;
        },
        {
          presentDays: 0,
          confirmedAbsences: 0,
          paidLeaveDays: 0,
          unpaidLeaveDays: 0,
          scheduledWorkdays: 0,
          daysOffCount: 0,
          holidaysCount: 0,
          regularMinutes: 0,
          lateMinutes: 0,
          earlyOutMinutes: 0,
          approvedOtMinutes: 0,
          payableOtMinutes: 0,
          workedMinutes: 0,
        }
      );

      mapped.push({
        "Person ID": "",
        Employee: `TOTAL (${targetRows.length} employees)`,
        Department: "",
        Present: Math.round(agg.presentDays * 100) / 100,
        "Confirmed Absences": agg.confirmedAbsences,
        "Paid Leave": Math.round(agg.paidLeaveDays * 100) / 100,
        "Unpaid Leave": Math.round(agg.unpaidLeaveDays * 100) / 100,
        "Scheduled Workdays": agg.scheduledWorkdays,
        "Days Off": agg.daysOffCount,
        Holidays: agg.holidaysCount,
        "Regular Hours": formatMinutesAsHoursMinutes(agg.regularMinutes),
        Late: formatMinutesAsClock(agg.lateMinutes),
        "Early Clock-out": formatMinutesAsClock(agg.earlyOutMinutes),
        "Approved OT": formatMinutesAsHoursMinutes(agg.approvedOtMinutes),
        "Payable OT": formatMinutesAsHoursMinutes(agg.payableOtMinutes),
        "Worked Hours": formatMinutesAsHoursMinutes(agg.workedMinutes),
      });
    }

    return mapped;
  };

  const handleExport = (format) => {
    setExportMenuOpen(false);
    const data = buildExportRows();
    if (data.length === 0) return;

    const periodSlug =
      mode === "annual"
        ? `${year}_Annual`
        : `${year}-${String(month).padStart(2, "0")}_Monthly`;

    if (format === "csv") {
      const headers = Object.keys(data[0]);
      const escapeCsv = (val) => {
        const str = String(val ?? "");
        return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const csvLines = [
        headers.map(escapeCsv).join(","),
        ...data.map((row) => headers.map((h) => escapeCsv(row[h])).join(",")),
      ];
      const blob = new Blob([csvLines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Attendance_Summary_${periodSlug}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return;
    }

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Attendance Summary");
    XLSX.writeFile(wb, `Attendance_Summary_${periodSlug}.xlsx`);
  };

  const handleExportBreakdownExcel = () => {
    const emp = breakdownModal.employee;
    if (!emp) return;

    let sheetData = [];
    if (breakdownModal.mode === "annual" && Array.isArray(emp.monthlyBreakdown)) {
      sheetData = emp.monthlyBreakdown.map((m) => ({
        Month: `${m.monthName} ${breakdownModal.year}`,
        Present: m.presentDays,
        "Confirmed Absences": m.confirmedAbsences,
        "Paid Leave": m.paidLeaveDays,
        "Unpaid Leave": m.unpaidLeaveDays,
        "Scheduled Workdays": m.scheduledWorkdays,
        "Days Off": m.daysOffCount,
        Holidays: m.holidaysCount,
        "Regular Hours": formatMinutesAsHoursMinutes(m.regularMinutes),
        Late: formatMinutesAsClock(m.lateMinutes),
        "Early Clock-out": formatMinutesAsClock(m.earlyOutMinutes),
        "Approved OT": formatMinutesAsHoursMinutes(m.approvedOtMinutes),
        "Payable OT": formatMinutesAsHoursMinutes(m.payableOtMinutes),
        "Worked Hours": formatMinutesAsHoursMinutes(m.workedMinutes),
      }));
    } else if (Array.isArray(emp.dailyBreakdown)) {
      sheetData = emp.dailyBreakdown.map((d) => ({
        Date: d.date,
        Day: d.dayOfWeek,
        Status: getStatusBadgeMeta(d.status).label,
        "Time In": d.timeIn || "—",
        "Time Out": d.timeOut || "—",
        "Day Credit": d.dayCredit,
        Late: formatMinutesAsClock(d.lateMinutes),
        "Early Clock-out": formatMinutesAsClock(d.earlyOutMinutes),
        "Approved OT": formatMinutesAsHoursMinutes(d.approvedOtMinutes),
        "OT Status": d.otStatus || "—",
        "Leave / Holiday": d.leaveLabel || d.holidayName || "",
      }));
    }

    if (sheetData.length === 0) return;
    const ws = XLSX.utils.json_to_sheet(sheetData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Breakdown");
    const safeName = String(emp.name || emp.personId).replace(/[^a-z0-9_-]+/gi, "_");
    const periodSlug =
      breakdownModal.mode === "annual"
        ? `${breakdownModal.year}_Annual`
        : `${breakdownModal.year}-${String(breakdownModal.month).padStart(2, "0")}`;
    XLSX.writeFile(wb, `Attendance_Breakdown_${safeName}_${periodSlug}.xlsx`);
  };

  const monthLabel =
    MONTH_OPTIONS.find((m) => m.value === month)?.label || String(month);
  const cardHeading =
    mode === "annual"
      ? `${periodInfo?.label || year} · Annual Employee Totals`
      : `${periodInfo?.label || `${monthLabel} ${year}`} · Employee Totals`;

  const hasActiveFilters = Boolean(appliedSearch || appliedDepartment);

  return (
    <div className="w-full max-w-full text-left font-sans text-gray-900 min-h-screen bg-white">
      {/* Header Row */}
      <div className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[1.6rem] font-bold text-gray-900 m-0 leading-tight">
              Attendance Summary
            </h1>
            <p className="text-sm text-gray-500 mt-1 mb-0">
              Monthly and annual employee attendance totals, leaves, tardiness, and overtime hours.
            </p>
          </div>
          <button
            type="button"
            onClick={loadSummary}
            disabled={isLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 text-sm font-semibold cursor-pointer disabled:opacity-60"
          >
            <FiRefreshCw className={isLoading ? "animate-spin" : ""} />
            Refresh
          </button>
        </div>
      </div>

      {/* Tabs + Period & Export Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-gray-200 pb-0 mb-4">
        {/* Monthly / Annual Tabs */}
        <div className="flex items-center gap-6" role="tablist" aria-label="Summary Mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "monthly"}
            onClick={() => setMode("monthly")}
            className={[
              "pb-3 text-sm font-semibold bg-transparent border-0 border-b-2 cursor-pointer transition-colors",
              mode === "monthly"
                ? "border-[#237227] text-[#237227]"
                : "border-transparent text-gray-500 hover:text-gray-800",
            ].join(" ")}
          >
            Monthly Summary
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "annual"}
            onClick={() => setMode("annual")}
            className={[
              "pb-3 text-sm font-semibold bg-transparent border-0 border-b-2 cursor-pointer transition-colors",
              mode === "annual"
                ? "border-[#237227] text-[#237227]"
                : "border-transparent text-gray-500 hover:text-gray-800",
            ].join(" ")}
          >
            Annual Summary
          </button>
        </div>

        {/* Year, Month & Export Controls */}
        <div className="flex flex-wrap items-center gap-2.5 pb-2.5">
          <div className="flex items-center gap-1.5">
            <label htmlFor="summary-year" className="text-xs font-semibold text-gray-500">
              Year
            </label>
            <select
              id="summary-year"
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className="px-3 py-1.5 text-sm font-medium text-gray-800 bg-white border border-gray-300 rounded-lg focus:outline-none focus:border-[#237227] cursor-pointer"
            >
              {availableYears.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>

          {mode === "monthly" && (
            <div className="flex items-center gap-1.5">
              <label htmlFor="summary-month" className="text-xs font-semibold text-gray-500">
                Month
              </label>
              <select
                id="summary-month"
                value={month}
                onChange={(e) => setMonth(Number(e.target.value))}
                className="px-3 py-1.5 text-sm font-medium text-gray-800 bg-white border border-gray-300 rounded-lg focus:outline-none focus:border-[#237227] cursor-pointer"
              >
                {MONTH_OPTIONS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Export Dropdown */}
          <div className="relative" ref={exportMenuRef}>
            <button
              type="button"
              disabled={rows.length === 0}
              onClick={() => setExportMenuOpen((prev) => !prev)}
              className="inline-flex items-center gap-2 px-3.5 py-1.5 text-sm font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <FiDownload className="text-sm" />
              <span>
                Export{selectedIds.size > 0 ? ` (${selectedIds.size})` : ""}
              </span>
              <FiChevronDown className="text-sm text-gray-400" />
            </button>

            {exportMenuOpen && (
              <div className="absolute right-0 mt-1.5 w-48 rounded-xl bg-white border border-gray-200 shadow-lg py-1.5 z-30">
                <button
                  type="button"
                  onClick={() => handleExport("xlsx")}
                  className="w-full text-left px-3.5 py-2 text-sm text-gray-700 hover:bg-gray-50 bg-transparent border-none cursor-pointer font-medium"
                >
                  Export Excel (.xlsx)
                </button>
                <button
                  type="button"
                  onClick={() => handleExport("csv")}
                  className="w-full text-left px-3.5 py-2 text-sm text-gray-700 hover:bg-gray-50 bg-transparent border-none cursor-pointer font-medium"
                >
                  Export CSV (.csv)
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <form
        onSubmit={handleApplyFilters}
        className="flex flex-wrap items-end gap-3 mb-5"
      >
        <div className="flex-1 min-w-[220px] max-w-[320px]">
          <label
            htmlFor="summary-search"
            className="block text-xs font-semibold text-gray-600 mb-1"
          >
            Search
          </label>
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm" />
            <input
              id="summary-search"
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search name or ID"
              className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-gray-300 rounded-lg text-gray-800 placeholder-gray-400 focus:outline-none focus:border-[#237227]"
            />
          </div>
        </div>

        <div className="min-w-[200px]">
          <label
            htmlFor="summary-department"
            className="block text-xs font-semibold text-gray-600 mb-1"
          >
            Department
          </label>
          <select
            id="summary-department"
            value={departmentInput}
            onChange={(e) => setDepartmentInput(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-white border border-gray-300 rounded-lg text-gray-800 focus:outline-none focus:border-[#237227] cursor-pointer"
          >
            <option value="">All Departments</option>
            {departments.map((dept) => (
              <option key={dept} value={dept}>
                {dept}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="submit"
            className="px-4 py-2 text-sm font-semibold rounded-lg bg-[#237227] hover:bg-[#1a5a1d] text-white border-none cursor-pointer transition-colors"
          >
            Apply
          </button>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="px-3.5 py-2 text-sm font-semibold rounded-lg bg-white hover:bg-gray-50 text-gray-600 border border-gray-300 cursor-pointer"
            >
              Reset
            </button>
          )}
        </div>
      </form>

      {/* Error Notice */}
      {error && (
        <div className="mb-4 px-4 py-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm font-medium">
          {error}
        </div>
      )}

      {/* Main Summary Card */}
      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4 border-b border-gray-100">
          <h2 className="text-[15.5px] font-bold text-gray-900 m-0">
            {cardHeading}
          </h2>
          {selectedIds.size > 0 && (
            <span className="text-xs font-semibold text-[#237227] bg-[#237227]/10 px-2.5 py-1 rounded-full">
              {selectedIds.size} selected
            </span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px] min-w-[1220px]">
            <thead>
              <tr className="bg-gray-50/80 border-b border-gray-200 text-gray-600">
                <th className="py-3 pl-4 pr-2 text-center w-10">
                  <input
                    type="checkbox"
                    aria-label="Select all employees"
                    checked={allSelected}
                    onChange={handleToggleSelectAll}
                    className="cursor-pointer rounded border-gray-300 text-[#237227] focus:ring-[#237227]"
                  />
                </th>
                <th className="py-3 px-3 text-left font-semibold text-xs whitespace-nowrap">
                  Employee
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs whitespace-nowrap">
                  Present
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Confirmed
                  <br />
                  Absences
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Paid
                  <br />
                  Leave
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Unpaid
                  <br />
                  Leave
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Scheduled
                  <br />
                  Workdays
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Days
                  <br />
                  Off
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs whitespace-nowrap">
                  Holidays
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Regular
                  <br />
                  Hours
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs whitespace-nowrap">
                  Late
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Early
                  <br />
                  Clock-out
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Approved
                  <br />
                  OT
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Payable
                  <br />
                  OT
                </th>
                <th className="py-3 px-2.5 text-right font-semibold text-xs leading-tight">
                  Worked
                  <br />
                  Hours
                </th>
                <th className="py-3 pl-2.5 pr-4 text-center font-semibold text-xs whitespace-nowrap">
                  Breakdown
                </th>
              </tr>
            </thead>

            <tbody>
              {isLoading ? (
                <tr>
                  <td
                    colSpan={16}
                    className="py-16 text-center text-gray-500 text-sm"
                  >
                    Loading attendance summary...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={16}
                    className="py-16 text-center text-gray-500 text-sm"
                  >
                    No employees found for the selected filters.
                  </td>
                </tr>
              ) : (
                rows.map((r) => {
                  const isChecked = selectedIds.has(r.personId);
                  return (
                    <tr
                      key={r.personId}
                      className="border-b border-gray-100 hover:bg-gray-50/70 transition-colors"
                    >
                      <td className="py-3.5 pl-4 pr-2 text-center align-middle">
                        <input
                          type="checkbox"
                          aria-label={`Select ${r.name}`}
                          checked={isChecked}
                          onChange={() => handleToggleSelectRow(r.personId)}
                          className="cursor-pointer rounded border-gray-300 text-[#237227] focus:ring-[#237227]"
                        />
                      </td>
                      <td className="py-3.5 px-3 align-middle">
                        <div className="font-semibold text-gray-900 leading-snug">
                          {r.name}
                        </div>
                        <div className="text-[11px] text-gray-400 leading-tight mt-0.5">
                          ID {r.personId}
                          {r.department ? ` · ${r.department}` : ""}
                        </div>
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-800 font-medium">
                        {formatDayNumber(r.presentDays)}
                      </td>
                      <td
                        className={[
                          "py-3.5 px-2.5 text-right tabular-nums",
                          r.confirmedAbsences > 0
                            ? "text-red-600 font-semibold"
                            : "text-gray-700",
                        ].join(" ")}
                      >
                        {r.confirmedAbsences}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-700">
                        {formatDayNumber(r.paidLeaveDays)}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-700">
                        {formatDayNumber(r.unpaidLeaveDays)}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-700">
                        {r.scheduledWorkdays}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-700">
                        {r.daysOffCount}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-700">
                        {r.holidaysCount}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-800 whitespace-nowrap">
                        {formatMinutesAsHoursMinutes(r.regularMinutes)}
                      </td>
                      <td
                        className={[
                          "py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap",
                          r.lateMinutes > 0
                            ? "text-red-600 font-semibold"
                            : "text-gray-700",
                        ].join(" ")}
                        title={
                          r.lateCount > 0 ? `${r.lateCount} late day(s)` : undefined
                        }
                      >
                        {formatMinutesAsClock(r.lateMinutes)}
                      </td>
                      <td
                        className={[
                          "py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap",
                          r.earlyOutMinutes > 0
                            ? "text-orange-600 font-semibold"
                            : "text-gray-700",
                        ].join(" ")}
                      >
                        {formatMinutesAsClock(r.earlyOutMinutes)}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-800 whitespace-nowrap">
                        {formatMinutesAsHoursMinutes(r.approvedOtMinutes)}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums text-gray-800 whitespace-nowrap">
                        {formatMinutesAsHoursMinutes(r.payableOtMinutes)}
                      </td>
                      <td className="py-3.5 px-2.5 text-right tabular-nums font-bold text-gray-900 whitespace-nowrap">
                        {formatMinutesAsHoursMinutes(r.workedMinutes)}
                      </td>
                      <td className="py-3.5 pl-2.5 pr-4 text-center align-middle">
                        <button
                          type="button"
                          aria-label={`View breakdown for ${r.name}`}
                          title={`View ${mode === "annual" ? "annual" : "daily"} breakdown`}
                          onClick={() =>
                            loadEmployeeBreakdown({
                              personId: r.personId,
                              targetMode: mode,
                              targetYear: year,
                              targetMonth: month,
                              cameFromAnnual: false,
                            })
                          }
                          className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-gray-200 bg-white hover:border-[#237227] hover:text-[#237227] text-gray-600 cursor-pointer transition-colors"
                        >
                          <FiCalendar className="text-[15px]" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>

            {/* Grand Totals Footer Row */}
            {!isLoading && rows.length > 0 && totals && (
              <tfoot>
                <tr className="bg-gray-50 border-t-2 border-gray-900/80 font-bold text-gray-900 text-[13px]">
                  <td className="py-3.5 pl-4 pr-2" />
                  <td className="py-3.5 px-3 whitespace-nowrap">
                    TOTAL ({totals.employeeCount}{" "}
                    {totals.employeeCount === 1 ? "employee" : "employees"})
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {formatDayNumber(totals.presentDays)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {totals.confirmedAbsences}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {formatDayNumber(totals.paidLeaveDays)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {formatDayNumber(totals.unpaidLeaveDays)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {totals.scheduledWorkdays}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {totals.daysOffCount}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums">
                    {totals.holidaysCount}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsHoursMinutes(totals.regularMinutes)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsClock(totals.lateMinutes)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsClock(totals.earlyOutMinutes)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsHoursMinutes(totals.approvedOtMinutes)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsHoursMinutes(totals.payableOtMinutes)}
                  </td>
                  <td className="py-3.5 px-2.5 text-right tabular-nums whitespace-nowrap">
                    {formatMinutesAsHoursMinutes(totals.workedMinutes)}
                  </td>
                  <td className="py-3.5 pl-2.5 pr-4" />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* Employee Breakdown Modal */}
      {breakdownModal.open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Employee Attendance Breakdown"
          onClick={() => setBreakdownModal((prev) => ({ ...prev, open: false }))}
          className="fixed inset-0 bg-black/50 z-[10000] flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-[1040px] max-h-[88vh] flex flex-col overflow-hidden"
          >
            {/* Modal Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-gray-200 bg-gray-50/60">
              <div className="flex items-center gap-3 min-w-0">
                {breakdownModal.cameFromAnnual && breakdownModal.employee && (
                  <button
                    type="button"
                    onClick={() =>
                      loadEmployeeBreakdown({
                        personId: breakdownModal.employee.personId,
                        targetMode: "annual",
                        targetYear: breakdownModal.year,
                        targetMonth: breakdownModal.month,
                        cameFromAnnual: false,
                      })
                    }
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-50 text-xs font-semibold text-gray-700 cursor-pointer"
                  >
                    <FiArrowLeft /> Annual View
                  </button>
                )}
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-gray-900 m-0 truncate">
                    {breakdownModal.employee
                      ? `${breakdownModal.employee.name} — Attendance Breakdown`
                      : "Attendance Breakdown"}
                  </h3>
                  <p className="text-xs text-gray-500 mt-0.5 mb-0">
                    {breakdownModal.employee
                      ? `ID ${breakdownModal.employee.personId}${
                          breakdownModal.employee.department
                            ? ` · ${breakdownModal.employee.department}`
                            : ""
                        } · ${breakdownModal.period?.label || ""}`
                      : "Loading details..."}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {breakdownModal.employee && !breakdownModal.loading && (
                  <button
                    type="button"
                    onClick={handleExportBreakdownExcel}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#237227] hover:bg-[#1a5a1d] text-white text-xs font-semibold border-none cursor-pointer"
                  >
                    <FiDownload /> Export Excel
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close breakdown modal"
                  onClick={() =>
                    setBreakdownModal((prev) => ({ ...prev, open: false }))
                  }
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-gray-500 hover:text-gray-800 hover:bg-gray-200/70 bg-transparent border-none cursor-pointer"
                >
                  <FiX className="text-lg" />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-6">
              {breakdownModal.loading ? (
                <div className="py-16 text-center text-gray-500 text-sm">
                  Loading breakdown...
                </div>
              ) : breakdownModal.error ? (
                <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
                  {breakdownModal.error}
                </div>
              ) : !breakdownModal.employee ? (
                <div className="py-12 text-center text-gray-500 text-sm">
                  No breakdown data available.
                </div>
              ) : (
                <>
                  {/* KPI Summary Pills */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5 mb-5">
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Present</div>
                      <div className="text-base font-bold text-[#237227] mt-0.5">
                        {formatDayNumber(breakdownModal.employee.presentDays)} d
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Absences</div>
                      <div className="text-base font-bold text-red-600 mt-0.5">
                        {breakdownModal.employee.confirmedAbsences}
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Paid / Unpaid Leave</div>
                      <div className="text-base font-bold text-indigo-700 mt-0.5">
                        {formatDayNumber(breakdownModal.employee.paidLeaveDays)} /{" "}
                        {formatDayNumber(breakdownModal.employee.unpaidLeaveDays)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Late</div>
                      <div className="text-base font-bold text-red-600 mt-0.5">
                        {formatMinutesAsClock(breakdownModal.employee.lateMinutes)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Early Out</div>
                      <div className="text-base font-bold text-orange-600 mt-0.5">
                        {formatMinutesAsClock(breakdownModal.employee.earlyOutMinutes)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Approved OT</div>
                      <div className="text-base font-bold text-gray-900 mt-0.5">
                        {formatMinutesAsHoursMinutes(breakdownModal.employee.approvedOtMinutes)}
                      </div>
                    </div>
                    <div className="rounded-xl border border-gray-200 px-3 py-2.5 bg-white">
                      <div className="text-[11px] font-semibold text-gray-500">Worked Hours</div>
                      <div className="text-base font-bold text-gray-900 mt-0.5">
                        {formatMinutesAsHoursMinutes(breakdownModal.employee.workedMinutes)}
                      </div>
                    </div>
                  </div>

                  {/* Annual Mode: 12-Month Breakdown Table */}
                  {breakdownModal.mode === "annual" &&
                  Array.isArray(breakdownModal.employee.monthlyBreakdown) ? (
                    <div className="overflow-x-auto border border-gray-200 rounded-xl">
                      <table className="w-full border-collapse text-xs min-w-[820px]">
                        <thead>
                          <tr className="bg-gray-50 border-b border-gray-200 text-gray-600">
                            <th className="py-2.5 px-3 text-left font-semibold">Month</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Present</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Absences</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Paid Leave</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Unpaid Leave</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Late</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Early Out</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Approved OT</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Worked Hours</th>
                            <th className="py-2.5 px-3 text-center font-semibold">Daily</th>
                          </tr>
                        </thead>
                        <tbody>
                          {breakdownModal.employee.monthlyBreakdown.map((m) => (
                            <tr
                              key={m.month}
                              className="border-b border-gray-100 hover:bg-gray-50/70"
                            >
                              <td className="py-2.5 px-3 font-semibold text-gray-800">
                                {m.monthName} {breakdownModal.year}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatDayNumber(m.presentDays)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {m.confirmedAbsences}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatDayNumber(m.paidLeaveDays)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatDayNumber(m.unpaidLeaveDays)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatMinutesAsClock(m.lateMinutes)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatMinutesAsClock(m.earlyOutMinutes)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums">
                                {formatMinutesAsHoursMinutes(m.approvedOtMinutes)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right tabular-nums font-semibold">
                                {formatMinutesAsHoursMinutes(m.workedMinutes)}
                              </td>
                              <td className="py-2.5 px-3 text-center">
                                <button
                                  type="button"
                                  onClick={() =>
                                    loadEmployeeBreakdown({
                                      personId: breakdownModal.employee.personId,
                                      targetMode: "monthly",
                                      targetYear: breakdownModal.year,
                                      targetMonth: m.month,
                                      cameFromAnnual: true,
                                    })
                                  }
                                  className="px-2.5 py-1 rounded-md border border-gray-200 bg-white hover:border-[#237227] hover:text-[#237227] text-xs font-semibold text-gray-700 cursor-pointer"
                                >
                                  View Days
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    /* Monthly Mode: Day-by-Day Table */
                    <div className="overflow-x-auto border border-gray-200 rounded-xl">
                      <table className="w-full border-collapse text-xs min-w-[780px]">
                        <thead>
                          <tr className="bg-gray-50 border-b border-gray-200 text-gray-600">
                            <th className="py-2.5 px-3 text-left font-semibold">Date</th>
                            <th className="py-2.5 px-2.5 text-left font-semibold">Day</th>
                            <th className="py-2.5 px-2.5 text-left font-semibold">Status</th>
                            <th className="py-2.5 px-2.5 text-left font-semibold">Time In</th>
                            <th className="py-2.5 px-2.5 text-left font-semibold">Time Out</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Credit</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Late</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">Early Out</th>
                            <th className="py-2.5 px-2.5 text-right font-semibold">OT</th>
                            <th className="py-2.5 px-3 text-left font-semibold">Notes</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(breakdownModal.employee.dailyBreakdown || []).map((d) => {
                            const statusBadge = getStatusBadgeMeta(d.status);
                            const otBadge = d.otStatus
                              ? getOtStatusBadgeMeta(d.otStatus)
                              : null;
                            return (
                              <tr
                                key={d.date}
                                className={[
                                  "border-b border-gray-100",
                                  d.status === "rest_day" ? "bg-gray-50/40" : "hover:bg-gray-50/60",
                                ].join(" ")}
                              >
                                <td className="py-2 px-3 font-mono text-gray-800 whitespace-nowrap">
                                  {d.date}
                                </td>
                                <td className="py-2 px-2.5 text-gray-600">{d.dayOfWeek}</td>
                                <td className="py-2 px-2.5">
                                  <span
                                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${statusBadge.cls}`}
                                  >
                                    {statusBadge.label}
                                  </span>
                                </td>
                                <td className="py-2 px-2.5 text-gray-800 whitespace-nowrap">
                                  {d.timeIn || "—"}
                                </td>
                                <td className="py-2 px-2.5 text-gray-800 whitespace-nowrap">
                                  {d.timeOut || "—"}
                                </td>
                                <td className="py-2 px-2.5 text-right tabular-nums font-medium text-gray-800">
                                  {d.dayCredit > 0 ? formatDayNumber(d.dayCredit) : "—"}
                                </td>
                                <td
                                  className={[
                                    "py-2 px-2.5 text-right tabular-nums",
                                    d.lateMinutes > 0
                                      ? "text-red-600 font-semibold"
                                      : "text-gray-400",
                                  ].join(" ")}
                                >
                                  {d.lateMinutes > 0
                                    ? formatMinutesAsClock(d.lateMinutes)
                                    : "—"}
                                </td>
                                <td
                                  className={[
                                    "py-2 px-2.5 text-right tabular-nums",
                                    d.earlyOutMinutes > 0
                                      ? "text-orange-600 font-semibold"
                                      : "text-gray-400",
                                  ].join(" ")}
                                >
                                  {d.earlyOutMinutes > 0
                                    ? formatMinutesAsClock(d.earlyOutMinutes)
                                    : "—"}
                                </td>
                                <td className="py-2 px-2.5 text-right tabular-nums whitespace-nowrap">
                                  {d.otMinutes > 0 ? (
                                    <span className="inline-flex items-center gap-1.5">
                                      <span className="font-semibold text-gray-800">
                                        {formatMinutesAsHoursMinutes(d.otMinutes)}
                                      </span>
                                      {otBadge && (
                                        <span
                                          className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold border ${otBadge.cls}`}
                                        >
                                          {otBadge.label}
                                        </span>
                                      )}
                                    </span>
                                  ) : (
                                    <span className="text-gray-400">—</span>
                                  )}
                                </td>
                                <td className="py-2 px-3 text-gray-600">
                                  {d.leaveLabel || d.holidayName || ""}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
