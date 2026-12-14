// src/AdminPage/ThirteenthMonthPage.js
// Dedicated 13th Month Pay management page (strictly 2027+; excludes 2026).
// Pure basic salary computation (days_present * daily_rate / 12, NO late deductions),
// department inclusion/exclusion controls, 12-month breakdown modal, release locking,
// PDF payslips, and Excel export.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Swal from "sweetalert2";
import * as XLSX from "xlsx";
import {
  FiCalendar,
  FiCheckCircle,
  FiDownload,
  FiEye,
  FiFilter,
  FiInfo,
  FiLock,
  FiPrinter,
  FiRefreshCw,
  FiSearch,
  FiSend,
  FiSliders,
  FiUsers,
  FiX,
} from "react-icons/fi";
import { MdAccountBalanceWallet } from "react-icons/md";
import { supabase } from "../mysqlClient";
import { getStoredSession } from "../utils/authSession";
import { fetchThirteenthMonthYearData } from "../utils/adminLazyApi";
import {
  MIN_THIRTEENTH_MONTH_YEAR,
  computeThirteenthMonthRecords,
  getAvailableThirteenthMonthYears,
  getDefaultThirteenthMonthYear,
  getThirteenthMonthCutoffBounds,
  normalizeDepartmentKey,
  round2,
} from "../utils/thirteenthMonthPay";
import {
  generateBulkThirteenthMonthPdf,
  generateSingleThirteenthMonthPdf,
} from "./PayslipModals/generateThirteenthMonthPdf";

const EXCLUDED_DEPTS_STORAGE_KEY = "thirteenth_month_excluded_depts_v1";

function loadExcludedDepartments() {
  try {
    const raw = localStorage.getItem(EXCLUDED_DEPTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveExcludedDepartments(list) {
  try {
    localStorage.setItem(EXCLUDED_DEPTS_STORAGE_KEY, JSON.stringify(list));
  } catch (e) {}
}

function formatPhp(n) {
  const num = Number(n || 0);
  const sign = num < 0 ? "-" : "";
  return `${sign}₱${Math.abs(num).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export default function ThirteenthMonthPage() {
  const currentSystemYear = new Date().getFullYear();
  const [selectedYear, setSelectedYear] = useState(() =>
    getDefaultThirteenthMonthYear(currentSystemYear)
  );
  const [cutoffMode, setCutoffMode] = useState("full-year"); // "full-year" | "dec-15"
  const [includeUnreleased, setIncludeUnreleased] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);

  const [search, setSearch] = useState("");
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [excludedDepartments, setExcludedDepartments] = useState(() =>
    loadExcludedDepartments()
  );
  const [showDeptExclusions, setShowDeptExclusions] = useState(false);

  const [persons, setPersons] = useState([]);
  const [deptRates, setDeptRates] = useState([]);
  const [payrollPeriods, setPayrollPeriods] = useState([]);
  const [releasedPayouts, setReleasedPayouts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [releasing, setReleasing] = useState(false);

  // Draft manual adjustments keyed by personId: { amount: number, note: string }
  const [adjustmentsByPersonId, setAdjustmentsByPersonId] = useState({});

  // Breakdown modal state
  const [selectedPersonId, setSelectedPersonId] = useState(null);
  const [modalAdjAmount, setModalAdjAmount] = useState("");
  const [modalAdjNote, setModalAdjNote] = useState("");

  const availableYears = useMemo(
    () => getAvailableThirteenthMonthYears(currentSystemYear),
    [currentSystemYear]
  );

  const cutoffBounds = useMemo(
    () => getThirteenthMonthCutoffBounds(selectedYear, cutoffMode),
    [selectedYear, cutoffMode]
  );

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

  const yearCacheRef = useRef(new Map());
  const metaLoadedRef = useRef(false);
  const abortRef = useRef(null);

  const fetchData = useCallback(
    async ({ forceReload = true } = {}) => {
      const targetYear = selectedYear;
      if (!forceReload && metaLoadedRef.current && yearCacheRef.current.has(targetYear)) {
        const cached = yearCacheRef.current.get(targetYear);
        setPayrollPeriods(cached.payrollPeriods);
        setReleasedPayouts(cached.releasedPayouts);
        setLoading(false);
        return;
      }

      if (abortRef.current) abortRef.current.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setLoading(true);
      try {
        const needMeta = !metaLoadedRef.current || forceReload;
        const res = await fetchThirteenthMonthYearData(
          { year: targetYear, includeMeta: needMeta },
          { signal: controller.signal }
        );
        if (res.meta) {
          setPersons(Array.isArray(res.meta.persons) ? res.meta.persons : []);
          setDeptRates(Array.isArray(res.meta.departmentRates) ? res.meta.departmentRates : []);
          metaLoadedRef.current = true;
        }
        const pp = Array.isArray(res.payrollPeriods) ? res.payrollPeriods : [];
        const payouts = Array.isArray(res.releasedPayouts) ? res.releasedPayouts : [];
        yearCacheRef.current.set(targetYear, { payrollPeriods: pp, releasedPayouts: payouts });
        setPayrollPeriods(pp);
        setReleasedPayouts(payouts);
      } catch (err) {
        if (err?.name === "AbortError") return;
        console.error("Error loading 13th month pay data:", err);
        showToast(err.message || "Failed to load 13th month pay data.", "error");
      } finally {
        setLoading(false);
      }
    },
    [selectedYear, showToast]
  );

  useEffect(() => {
    fetchData({ forceReload: false });
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, [fetchData]);

  // All distinct department names from department_rates + persons
  const allDepartments = useMemo(() => {
    const map = new Map();
    for (const d of deptRates) {
      const name = String(d?.department || "").trim();
      if (name) map.set(normalizeDepartmentKey(name), name);
    }
    for (const p of persons) {
      const role = String(p?.role || "").trim().toLowerCase();
      if (role === "admin" || role === "secretary") continue;
      const name = String(p?.department || "").trim();
      if (name && !map.has(normalizeDepartmentKey(name))) {
        map.set(normalizeDepartmentKey(name), name);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [deptRates, persons]);

  const toggleDepartmentExclusion = (deptName) => {
    const key = normalizeDepartmentKey(deptName);
    setExcludedDepartments((prev) => {
      const normalizedPrev = prev.map(normalizeDepartmentKey);
      const exists = normalizedPrev.includes(key);
      const next = exists
        ? prev.filter((d) => normalizeDepartmentKey(d) !== key)
        : [...prev, deptName];
      saveExcludedDepartments(next);
      return next;
    });
  };

  // Compute all employee 13th month records for selectedYear (>= 2027)
  const allRecords = useMemo(() => {
    return computeThirteenthMonthRecords({
      persons,
      payrollPeriods,
      releasedPayouts,
      year: selectedYear,
      cutoffMode,
      includeUnreleased,
      includeArchived,
      excludedDepartments,
      adjustmentsByPersonId,
    });
  }, [
    persons,
    payrollPeriods,
    releasedPayouts,
    selectedYear,
    cutoffMode,
    includeUnreleased,
    includeArchived,
    excludedDepartments,
    adjustmentsByPersonId,
  ]);

  // Filtered records for display
  const filteredRecords = useMemo(() => {
    const q = search.trim().toLowerCase();
    const deptFilterNorm = normalizeDepartmentKey(departmentFilter);
    return allRecords.filter((r) => {
      if (deptFilterNorm && normalizeDepartmentKey(r.department) !== deptFilterNorm) {
        return false;
      }
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        String(r.personId).toLowerCase().includes(q) ||
        String(r.department || "").toLowerCase().includes(q)
      );
    });
  }, [allRecords, search, departmentFilter]);

  // KPI Totals (exclude excluded departments from payout totals)
  const summary = useMemo(() => {
    const activeRows = filteredRecords.filter((r) => !r.isDepartmentExcluded);
    const eligibleRows = activeRows.filter((r) => r.isEligible || r.released);
    const releasedRows = activeRows.filter((r) => r.released);
    const excludedCount = filteredRecords.filter((r) => r.isDepartmentExcluded).length;

    const totalBasic = round2(activeRows.reduce((s, r) => s + Number(r.totalBasicSalary || 0), 0));
    const totalThirteenth = round2(
      activeRows.reduce((s, r) => s + Number(r.thirteenthMonthPay || 0), 0)
    );
    const maxMonthsRecorded = activeRows.reduce(
      (max, r) => Math.max(max, Number(r.monthsWorked || 0)),
      0
    );

    return {
      totalEmployees: filteredRecords.length,
      eligibleCount: eligibleRows.length,
      releasedCount: releasedRows.length,
      pendingReleaseCount: eligibleRows.filter((r) => !r.released).length,
      excludedCount,
      totalBasic,
      totalThirteenth,
      maxMonthsRecorded,
    };
  }, [filteredRecords]);

  // Selected record for 12-month breakdown modal
  const selectedRecord = useMemo(
    () => allRecords.find((r) => r.personId === selectedPersonId) || null,
    [allRecords, selectedPersonId]
  );

  const openBreakdownModal = (record) => {
    setSelectedPersonId(record.personId);
    setModalAdjAmount(record.adjustment ? String(record.adjustment) : "");
    setModalAdjNote(record.adjustmentNote || "");
  };

  const handleApplyModalAdjustment = () => {
    if (!selectedRecord || selectedRecord.released) return;
    const amt = modalAdjAmount === "" ? 0 : round2(Number(modalAdjAmount));
    if (!Number.isFinite(amt)) {
      showToast("Please enter a valid adjustment amount.", "warning");
      return;
    }
    setAdjustmentsByPersonId((prev) => ({
      ...prev,
      [selectedRecord.personId]: {
        amount: amt,
        note: modalAdjNote.trim(),
      },
    }));
    showToast(`Adjustment updated for ${selectedRecord.name}.`, "success");
  };

  // Release a single employee's 13th month pay
  const handleReleaseSingle = async (record) => {
    if (!record || record.year < MIN_THIRTEENTH_MONTH_YEAR) return;
    if (record.isDepartmentExcluded) {
      showToast(`${record.department} is currently excluded from 13th Month Pay.`, "warning");
      return;
    }
    if (!record.isEligible && record.thirteenthMonthPay <= 0) {
      showToast(`${record.name} has no eligible basic salary recorded for ${record.year} yet.`, "info");
      return;
    }

    const confirm = await Swal.fire({
      title: `Release ${record.year} 13th Month Pay?`,
      html: `
        <div style="text-align:left;font-size:0.9rem;color:#374151">
          <p style="margin:0 0 6px"><strong>Employee:</strong> ${record.name} (${record.department})</p>
          <p style="margin:0 0 6px"><strong>Coverage:</strong> ${record.cutoffLabel}</p>
          <p style="margin:0 0 6px"><strong>Total Basic Salary:</strong> ${formatPhp(record.totalBasicSalary)}</p>
          <p style="margin:0 0 6px"><strong>13th Month Pay (÷ 12):</strong> <strong style="color:#237227">${formatPhp(record.thirteenthMonthPay)}</strong></p>
          <p style="margin:8px 0 0;font-size:0.78rem;color:#6b7280">This locks the ${record.year} 13th Month Pay record for audit & payslip generation.</p>
        </div>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Release Payout",
      cancelButtonText: "Cancel",
      customClass: {
        popup: "!rounded-3xl !px-8 !py-7 !max-w-[440px]",
        confirmButton:
          "!bg-[#237227] !text-white !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm !border-none cursor-pointer",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm cursor-pointer",
        actions: "!flex !gap-3 !mt-5",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    const session = getStoredSession();
    const releasedBy = session?.user?.name || session?.user?.email || "Admin";

    setReleasing(true);
    try {
      const payload = {
        person_id: record.personId,
        person_name: record.name,
        department: record.department,
        year: record.year,
        cutoff_mode: record.cutoffMode,
        months_worked: record.monthsWorked,
        total_days_present: record.totalDaysPresent,
        total_basic_salary: record.totalBasicSalary,
        adjustment: record.adjustment || 0,
        adjustment_note: record.adjustmentNote || null,
        thirteenth_month_pay: record.thirteenthMonthPay,
        monthly_breakdown: record.monthlyBreakdown,
        released: 1,
        released_by: releasedBy,
        released_at: new Date().toISOString().slice(0, 19).replace("T", " "),
      };

      const { error } = await supabase.from("thirteenth_month_payouts").upsert([payload]);
      if (error) {
        showToast(error.message || "Failed to release 13th month pay.", "error");
      } else {
        showToast(`Released ${record.year} 13th Month Pay for ${record.name}!`, "success");
        await fetchData();
      }
    } finally {
      setReleasing(false);
    }
  };

  // Release all eligible, non-excluded, unreleased employees for selectedYear
  const handleReleaseAllEligible = async () => {
    const targets = filteredRecords.filter(
      (r) => !r.isDepartmentExcluded && !r.released && r.isEligible && r.thirteenthMonthPay > 0
    );
    if (!targets.length) {
      showToast(`No eligible unreleased employees found for ${selectedYear}.`, "info");
      return;
    }

    const totalOut = round2(targets.reduce((s, r) => s + r.thirteenthMonthPay, 0));
    const confirm = await Swal.fire({
      title: `Release ${targets.length} Employee Payout(s)?`,
      html: `
        <div style="text-align:left;font-size:0.9rem;color:#374151">
          <p style="margin:0 0 6px"><strong>Year / Cutoff:</strong> ${cutoffBounds?.label}</p>
          <p style="margin:0 0 6px"><strong>Eligible Employees:</strong> ${targets.length}</p>
          <p style="margin:0 0 6px"><strong>Total 13th Month Payout:</strong> <strong style="color:#237227">${formatPhp(totalOut)}</strong></p>
          <p style="margin:8px 0 0;font-size:0.78rem;color:#6b7280">Excluded departments and employees under 1 month worked are skipped automatically.</p>
        </div>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: `Release All (${targets.length})`,
      cancelButtonText: "Cancel",
      customClass: {
        popup: "!rounded-3xl !px-8 !py-7 !max-w-[450px]",
        confirmButton:
          "!bg-[#237227] !text-white !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm !border-none cursor-pointer",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm cursor-pointer",
        actions: "!flex !gap-3 !mt-5",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    const session = getStoredSession();
    const releasedBy = session?.user?.name || session?.user?.email || "Admin";
    const nowSql = new Date().toISOString().slice(0, 19).replace("T", " ");

    setReleasing(true);
    try {
      const payloads = targets.map((r) => ({
        person_id: r.personId,
        person_name: r.name,
        department: r.department,
        year: r.year,
        cutoff_mode: r.cutoffMode,
        months_worked: r.monthsWorked,
        total_days_present: r.totalDaysPresent,
        total_basic_salary: r.totalBasicSalary,
        adjustment: r.adjustment || 0,
        adjustment_note: r.adjustmentNote || null,
        thirteenth_month_pay: r.thirteenthMonthPay,
        monthly_breakdown: r.monthlyBreakdown,
        released: 1,
        released_by: releasedBy,
        released_at: nowSql,
      }));

      const { error } = await supabase.from("thirteenth_month_payouts").upsert(payloads);
      if (error) {
        showToast(error.message || "Bulk release failed.", "error");
      } else {
        showToast(`Released ${selectedYear} 13th Month Pay for ${targets.length} employee(s)!`, "success");
        await fetchData();
      }
    } finally {
      setReleasing(false);
    }
  };

  // Unlock / revert a released payout if admin needs to recalculate
  const handleRevertRelease = async (record) => {
    if (!record?.payoutId) return;
    const confirm = await Swal.fire({
      title: "Revert Released Payout?",
      text: `Unlock ${record.name}'s ${record.year} 13th Month Pay so it can be recalculated or adjusted?`,
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: "Revert Release",
      cancelButtonText: "Cancel",
      customClass: {
        popup: "!rounded-3xl !px-8 !py-7 !max-w-[420px]",
        confirmButton:
          "!bg-[#dc2626] !text-white !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm !border-none cursor-pointer",
        cancelButton:
          "!bg-white !border !border-gray-300 !text-gray-700 !font-semibold !rounded-lg !px-5 !py-2.5 !text-sm cursor-pointer",
        actions: "!flex !gap-3 !mt-5",
      },
      buttonsStyling: false,
    });
    if (!confirm.isConfirmed) return;

    const { error } = await supabase
      .from("thirteenth_month_payouts")
      .delete()
      .eq("id", record.payoutId);
    if (error) {
      showToast(error.message || "Failed to revert release.", "error");
    } else {
      showToast(`Reverted release for ${record.name}.`, "info");
      await fetchData();
    }
  };

  // Excel Export
  const handleExportExcel = () => {
    const exportRows = filteredRecords
      .filter((r) => !r.isDepartmentExcluded)
      .map((r) => {
        const base = {
          "Employee ID": r.personId,
          "Employee Name": r.name,
          Department: r.department,
          Year: r.year,
          Coverage: r.cutoffLabel,
          "Months Worked": r.monthsWorked,
          "Total Days Present": r.totalDaysPresent,
        };
        for (const m of r.monthlyBreakdown || []) {
          base[`${m.shortName} Basic`] = m.basicPay || 0;
        }
        base["Total Basic Salary"] = r.totalBasicSalary;
        base["Adjustment"] = r.adjustment || 0;
        base["13th Month Pay (÷ 12)"] = r.thirteenthMonthPay;
        base["Status"] = r.released
          ? `Released (${r.releasedBy || "Admin"})`
          : r.isEligible
          ? "Eligible"
          : "Not Yet Eligible";
        return base;
      });

    if (!exportRows.length) {
      showToast("No included employees to export.", "info");
      return;
    }

    const ws = XLSX.utils.json_to_sheet(exportRows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, `13th_Month_${selectedYear}`);
    XLSX.writeFile(wb, `13th_Month_Pay_${selectedYear}.xlsx`);
    showToast(`Exported 13th_Month_Pay_${selectedYear}.xlsx`, "success");
  };

  const handleBulkPdf = async () => {
    const eligible = filteredRecords.filter(
      (r) => !r.isDepartmentExcluded && (r.isEligible || r.released)
    );
    if (!eligible.length) {
      showToast(`No eligible or released employees for ${selectedYear} to print.`, "info");
      return;
    }
    await generateBulkThirteenthMonthPdf(eligible, selectedYear);
  };

  const isPreLaunch = currentSystemYear < MIN_THIRTEENTH_MONTH_YEAR;

  return (
    <div className="thirteenth-month-page w-full font-sans text-gray-800">
      <style>{`
        .thirteenth-month-page button,
        .thirteenth-month-page button:hover,
        .thirteenth-month-page button:focus,
        .thirteenth-month-page button:active {
          transform: none !important;
          outline: none !important;
          box-shadow: none !important;
        }
      `}</style>

      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 m-0 flex items-center gap-2.5">
            <MdAccountBalanceWallet className="text-[#237227]" />
            <span>13th Month Pay</span>
            <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-emerald-50 text-[#237227] border border-emerald-200">
              {selectedYear} · PD 851
            </span>
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 m-0 mt-1">
            Pure basic salary earned (Days Present × Daily Rate ÷ 12) · No late deductions · Starts
            January {MIN_THIRTEENTH_MONTH_YEAR} · {cutoffBounds?.label}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={fetchData}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 text-xs font-semibold cursor-pointer"
          >
            <FiRefreshCw size={14} className={loading ? "animate-spin" : ""} />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleExportExcel}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-[#237227] text-xs font-semibold cursor-pointer"
          >
            <FiDownload size={14} />
            Export Excel
          </button>
          <button
            type="button"
            onClick={handleBulkPdf}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-800 text-xs font-semibold cursor-pointer"
          >
            <FiPrinter size={14} />
            All Payslips PDF
          </button>
          <button
            type="button"
            onClick={handleReleaseAllEligible}
            disabled={releasing || summary.pendingReleaseCount === 0}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer disabled:opacity-50"
          >
            <FiSend size={14} />
            Release All Eligible ({summary.pendingReleaseCount})
          </button>
        </div>
      </div>

      {/* Live Accrual Progress Banner (shown once 2027 starts; hidden during 2026) */}
      {!isPreLaunch && (
        <div className="rounded-2xl p-4 mb-6 border bg-emerald-50/70 border-emerald-200 text-emerald-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FiInfo className="text-lg shrink-0 mt-0.5 text-[#237227]" />
            <div className="text-xs sm:text-sm">
              <div className="font-bold">
                {selectedYear} 13th Month Accrual ({cutoffBounds?.label})
              </div>
              <div className="text-emerald-800 mt-0.5">
                Currently recorded up to <strong>{summary.maxMonthsRecorded} of 12 months</strong>{" "}
                from{" "}
                {includeUnreleased
                  ? `all ${selectedYear} cutoffs (including unreleased)`
                  : "released payroll cutoffs"}
                . Late fees, OT, holiday pay, and gov&apos;t deductions are excluded per PD 851.
              </div>
            </div>
          </div>
          <div className="text-xs font-bold px-3 py-1.5 rounded-lg bg-white/80 border border-emerald-200 shrink-0 self-start sm:self-center">
            DOLE Deadline: Dec 24, {selectedYear}
          </div>
        </div>
      )}

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 mb-6">
        <div className="bg-white rounded-2xl p-4 border border-gray-200 flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-emerald-50 text-[#237227] flex items-center justify-center shrink-0">
            <FiUsers size={20} />
          </div>
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wide text-gray-500">
              Eligible Employees
            </div>
            <div className="text-xl font-bold text-gray-900">
              {summary.eligibleCount}{" "}
              <span className="text-xs font-medium text-gray-400">
                / {summary.totalEmployees - summary.excludedCount}
              </span>
            </div>
            <div className="text-[11px] text-gray-500">
              {summary.excludedCount > 0
                ? `${summary.excludedCount} excluded by department`
                : "≥ 1 month worked required"}
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-gray-200 flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
            <FiCalendar size={20} />
          </div>
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wide text-gray-500">
              Total Basic Salary ({selectedYear})
            </div>
            <div className="text-xl font-bold text-gray-900">{formatPhp(summary.totalBasic)}</div>
            <div className="text-[11px] text-gray-500">Pure basic pay (no late deductions)</div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-emerald-200 bg-emerald-50/30 flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-[#237227] text-white flex items-center justify-center shrink-0">
            <MdAccountBalanceWallet size={20} />
          </div>
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wide text-[#237227]">
              Total Accrued 13th Month
            </div>
            <div className="text-xl font-bold text-[#237227]">
              {formatPhp(summary.totalThirteenth)}
            </div>
            <div className="text-[11px] text-gray-500">Total Basic Salary ÷ 12</div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-4 border border-gray-200 flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-amber-50 text-amber-700 flex items-center justify-center shrink-0">
            <FiCheckCircle size={20} />
          </div>
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wide text-gray-500">
              Payout Status
            </div>
            <div className="text-xl font-bold text-gray-900">
              {summary.releasedCount} Released
            </div>
            <div className="text-[11px] text-gray-500">
              {summary.pendingReleaseCount} eligible pending release
            </div>
          </div>
        </div>
      </div>

      {/* Filters, Year/Cutoff Controls & Department Exclusions */}
      <div className="bg-white rounded-2xl p-4 mb-6 border border-gray-200 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Left: Year, Cutoff Mode, Source Toggle */}
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-600">
              <span>Year:</span>
              <select
                value={selectedYear}
                onChange={(e) => setSelectedYear(Math.max(MIN_THIRTEENTH_MONTH_YEAR, Number(e.target.value)))}
                aria-label="Select 13th month year"
                className="py-2 px-3 text-sm font-bold rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer"
              >
                {availableYears.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-600">
              <span>Cutoff:</span>
              <select
                value={cutoffMode}
                onChange={(e) => setCutoffMode(e.target.value)}
                aria-label="Select cutoff window"
                className="py-2 px-3 text-xs font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer"
              >
                <option value="full-year">Full Year (Jan 1 – Dec 31)</option>
                <option value="dec-15">Early Payout (Jan 1 – Dec 15)</option>
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-200 bg-gray-50 text-xs font-semibold text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={includeUnreleased}
                onChange={(e) => setIncludeUnreleased(e.target.checked)}
                className="accent-[#237227] cursor-pointer"
              />
              <span>Include Unreleased Cutoffs</span>
            </label>

            <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-200 bg-gray-50 text-xs font-semibold text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => setIncludeArchived(e.target.checked)}
                className="accent-[#237227] cursor-pointer"
              />
              <span>Show Resigned / Archived</span>
            </label>
          </div>

          {/* Right: Search, Dept Filter, Exclusion Drawer Button */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search employee..."
                className="pl-8 pr-3 py-2 text-xs rounded-lg border border-gray-300 bg-white text-gray-800 w-44 sm:w-52"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <FiFilter className="text-gray-400" size={14} />
              <select
                value={departmentFilter}
                onChange={(e) => setDepartmentFilter(e.target.value)}
                aria-label="Filter by department"
                className="py-2 px-2.5 text-xs font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 cursor-pointer"
              >
                <option value="">All Departments</option>
                {allDepartments.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setShowDeptExclusions((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border cursor-pointer ${
                excludedDepartments.length > 0
                  ? "bg-amber-50 border-amber-300 text-amber-800"
                  : "bg-gray-50 border-gray-300 text-gray-700"
              }`}
            >
              <FiSliders size={13} />
              Department Eligibility
              {excludedDepartments.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-amber-600 text-white text-[10px]">
                  {excludedDepartments.length} excl.
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Expandable Department Inclusion/Exclusion Toggles */}
        {showDeptExclusions && (
          <div className="pt-3 border-t border-gray-100">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <span className="text-xs font-bold text-gray-700">
                Click any department to exclude or include it from 13th Month Pay (e.g., On-Call
                departments):
              </span>
              {excludedDepartments.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setExcludedDepartments([]);
                    saveExcludedDepartments([]);
                  }}
                  className="text-xs font-semibold text-[#237227] hover:underline bg-transparent border-none cursor-pointer"
                >
                  Include All Departments
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {allDepartments.map((dept) => {
                const isExcl = excludedDepartments.some(
                  (d) => normalizeDepartmentKey(d) === normalizeDepartmentKey(dept)
                );
                return (
                  <button
                    key={dept}
                    type="button"
                    onClick={() => toggleDepartmentExclusion(dept)}
                    className={`px-3 py-1.5 rounded-full text-xs font-semibold border cursor-pointer transition-colors ${
                      isExcl
                        ? "bg-red-50 text-red-700 border-red-300 line-through"
                        : "bg-emerald-50 text-[#237227] border-emerald-200"
                    }`}
                  >
                    {isExcl ? "Excluded: " : "✓ "}
                    {dept}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Main Employee 13th Month Pay Table */}
      <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200 text-[11px] font-bold uppercase tracking-wider text-gray-600">
                <th className="py-3.5 px-4">Employee</th>
                <th className="py-3.5 px-4">Department</th>
                <th className="py-3.5 px-4 text-center">Months Worked</th>
                <th className="py-3.5 px-4 text-right">Days Present</th>
                <th className="py-3.5 px-4 text-right">Total Basic Salary</th>
                <th className="py-3.5 px-4 text-right">13th Month Pay (÷ 12)</th>
                <th className="py-3.5 px-4 text-center">Status</th>
                <th className="py-3.5 px-4 text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-sm">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-gray-400 text-sm">
                    Loading {selectedYear} 13th Month Pay records...
                  </td>
                </tr>
              ) : filteredRecords.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-gray-400 text-sm">
                    No matching employees found.
                  </td>
                </tr>
              ) : (
                filteredRecords.map((rec) => (
                  <tr
                    key={rec.personId}
                    className={`hover:bg-gray-50/70 ${
                      rec.isDepartmentExcluded ? "opacity-60 bg-gray-50/40" : ""
                    }`}
                  >
                    <td className="py-3 px-4">
                      <div className="font-semibold text-gray-900 flex items-center gap-1.5">
                        <span>{rec.name}</span>
                        {rec.archived && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-200 text-gray-600">
                            Resigned
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-400">ID: {rec.personId}</div>
                    </td>

                    <td className="py-3 px-4">
                      <span className="text-xs font-semibold text-gray-700">{rec.department}</span>
                    </td>

                    <td className="py-3 px-4 text-center">
                      <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-gray-100 text-gray-700">
                        {rec.monthsWorked} / 12
                      </span>
                    </td>

                    <td className="py-3 px-4 text-right font-medium text-gray-700">
                      {Number(rec.totalDaysPresent || 0).toFixed(1)}
                    </td>

                    <td className="py-3 px-4 text-right">
                      <div className="font-semibold text-gray-800">
                        {formatPhp(rec.totalBasicSalary)}
                      </div>
                      {Number(rec.adjustment || 0) !== 0 && (
                        <div className="text-[11px] text-amber-700 font-medium">
                          Adj: {formatPhp(rec.adjustment)}
                        </div>
                      )}
                    </td>

                    <td className="py-3 px-4 text-right">
                      <span className="font-bold text-[#237227] text-base">
                        {rec.isDepartmentExcluded ? "—" : formatPhp(rec.thirteenthMonthPay)}
                      </span>
                    </td>

                    <td className="py-3 px-4 text-center">
                      {rec.status === "released" && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-[#237227]">
                          <FiLock size={11} />
                          Released
                        </span>
                      )}
                      {rec.status === "eligible" && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                          Eligible
                        </span>
                      )}
                      {rec.status === "excluded" && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-red-50 text-red-700 border border-red-200">
                          Excluded
                        </span>
                      )}
                      {rec.status === "scheduled" && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-gray-100 text-gray-500">
                          {isPreLaunch ? `Starts Jan ${MIN_THIRTEENTH_MONTH_YEAR}` : `No ${selectedYear} Pay Yet`}
                        </span>
                      )}
                      {rec.status === "accruing" && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700">
                          &lt; 1 Mo Worked
                        </span>
                      )}
                    </td>

                    <td className="py-3 px-4">
                      <div className="flex items-center justify-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openBreakdownModal(rec)}
                          className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 border-none cursor-pointer"
                          title="View 12-month breakdown & adjustments"
                        >
                          <FiEye size={15} />
                        </button>
                        <button
                          type="button"
                          disabled={rec.isDepartmentExcluded}
                          onClick={() => generateSingleThirteenthMonthPdf(rec)}
                          className="p-2 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-[#237227] border-none cursor-pointer disabled:opacity-40"
                          title="Download 13th Month Payslip PDF"
                        >
                          <FiPrinter size={15} />
                        </button>
                        {rec.released ? (
                          <button
                            type="button"
                            onClick={() => handleRevertRelease(rec)}
                            className="px-2.5 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold border border-red-200 cursor-pointer"
                            title="Revert released payout"
                          >
                            Revert
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={releasing || !rec.isEligible || rec.thirteenthMonthPay <= 0}
                            onClick={() => handleReleaseSingle(rec)}
                            className="px-2.5 py-1.5 rounded-lg bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer disabled:opacity-40"
                            title="Release 13th Month Pay"
                          >
                            Release
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* =========================================================
          12-MONTH BREAKDOWN & ADJUSTMENT MODAL
         ========================================================= */}
      {selectedRecord && (
        <div className="fixed inset-0 z-[200] bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl w-full max-w-[780px] max-h-[90vh] flex flex-col overflow-hidden border border-gray-200">
            {/* Modal Header */}
            <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between gap-3 bg-gray-50/70">
              <div>
                <h2 className="text-lg font-bold text-gray-900 m-0">
                  {selectedRecord.name} — {selectedRecord.year} 13th Month Breakdown
                </h2>
                <p className="text-xs text-gray-500 m-0 mt-0.5">
                  {selectedRecord.department} · {selectedRecord.cutoffLabel} · Pure Basic Pay (No
                  Late Deductions)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPersonId(null)}
                className="p-2 rounded-xl bg-gray-200 hover:bg-gray-300 text-gray-700 border-none cursor-pointer"
              >
                <FiX size={16} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto flex flex-col gap-5">
              {/* 12-Month Table */}
              <div className="border border-gray-200 rounded-2xl overflow-hidden">
                <table className="w-full border-collapse text-left text-xs sm:text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200 text-[11px] font-bold uppercase text-gray-600">
                      <th className="py-2.5 px-3">Month</th>
                      <th className="py-2.5 px-3 text-center">Cutoffs</th>
                      <th className="py-2.5 px-3 text-right">Days Present</th>
                      <th className="py-2.5 px-3 text-right">Avg Daily Rate</th>
                      <th className="py-2.5 px-3 text-right">Basic Salary Earned</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {(selectedRecord.monthlyBreakdown || []).map((m) => (
                      <tr key={m.month} className={m.basicPay > 0 ? "bg-white" : "bg-gray-50/40 text-gray-400"}>
                        <td className="py-2 px-3 font-semibold">{m.monthName}</td>
                        <td className="py-2 px-3 text-center">{m.periodsCount || "-"}</td>
                        <td className="py-2 px-3 text-right">
                          {m.daysPresent ? Number(m.daysPresent).toFixed(1) : "-"}
                        </td>
                        <td className="py-2 px-3 text-right">
                          {m.averageDailyRate ? formatPhp(m.averageDailyRate) : "-"}
                        </td>
                        <td className="py-2 px-3 text-right font-semibold">
                          {m.basicPay ? formatPhp(m.basicPay) : "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Manual Adjustment Editor (before release) */}
              {!selectedRecord.released && !selectedRecord.isDepartmentExcluded && (
                <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200 flex flex-col gap-2.5">
                  <div className="text-xs font-bold text-gray-700">
                    Optional HR Adjustment (Added to Basic Salary before ÷ 12)
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="number"
                      step="0.01"
                      value={modalAdjAmount}
                      onChange={(e) => setModalAdjAmount(e.target.value)}
                      placeholder="Amount (e.g. 500 or -200)"
                      className="sm:w-44 py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800"
                    />
                    <input
                      type="text"
                      value={modalAdjNote}
                      onChange={(e) => setModalAdjNote(e.target.value)}
                      placeholder="Reason / remarks (optional)"
                      className="flex-1 py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800"
                    />
                    <button
                      type="button"
                      onClick={handleApplyModalAdjustment}
                      className="px-4 py-2 rounded-lg bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer shrink-0"
                    >
                      Apply Adjustment
                    </button>
                  </div>
                </div>
              )}

              {/* Totals Box */}
              <div className="bg-emerald-50/70 rounded-2xl p-4 border border-emerald-200 flex flex-col gap-1.5 text-sm">
                <div className="flex justify-between text-gray-700">
                  <span>Total Basic Salary Earned ({selectedRecord.monthsWorked} month(s)):</span>
                  <strong>{formatPhp(selectedRecord.totalBasicSalary)}</strong>
                </div>
                {Number(selectedRecord.adjustment || 0) !== 0 && (
                  <div className="flex justify-between text-amber-800">
                    <span>
                      Adjustment
                      {selectedRecord.adjustmentNote ? ` (${selectedRecord.adjustmentNote})` : ""}:
                    </span>
                    <strong>{formatPhp(selectedRecord.adjustment)}</strong>
                  </div>
                )}
                <div className="flex justify-between items-center pt-2 mt-1 border-t border-emerald-200 text-base font-bold text-[#237227]">
                  <span>Net 13th Month Pay (÷ 12):</span>
                  <span className="text-lg">{formatPhp(selectedRecord.thirteenthMonthPay)}</span>
                </div>
                {selectedRecord.released && (
                  <div className="text-xs text-emerald-700 mt-1">
                    Released by <strong>{selectedRecord.releasedBy || "Admin"}</strong> on{" "}
                    {selectedRecord.releasedAt || "-"}
                  </div>
                )}
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-6 py-4 border-t border-gray-200 bg-gray-50/60 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => generateSingleThirteenthMonthPdf(selectedRecord)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-gray-300 bg-white hover:bg-gray-100 text-gray-800 text-xs font-semibold cursor-pointer"
              >
                <FiPrinter size={14} />
                Download PDF Payslip
              </button>
              {!selectedRecord.released &&
                !selectedRecord.isDepartmentExcluded &&
                selectedRecord.isEligible && (
                  <button
                    type="button"
                    disabled={releasing}
                    onClick={() => handleReleaseSingle(selectedRecord)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer disabled:opacity-50"
                  >
                    <FiSend size={14} />
                    Release 13th Month Pay
                  </button>
                )}
              <button
                type="button"
                onClick={() => setSelectedPersonId(null)}
                className="px-4 py-2 rounded-xl bg-gray-200 hover:bg-gray-300 text-gray-700 text-xs font-semibold border-none cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
