import React, { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import Swal from "sweetalert2";
import { calculatePayroll, calculateTieredLateDeduction } from "./Payroll";
import PayslipModal from "./PayslipModals/PayslipModal";
import { getDetailedAttendance } from "./attendanceDetails";
import { generateAllPayslipsPdf, isChunkLoadError } from "./PayslipModals/generatePayslipPdf";
import { clearAppCachesAndReload } from "../registerServiceWorker";
import { hasHolidayPayEligibility } from "../utils/holidayPayEligibility";
import { getPhHolidaysForRange, normalizeHolidayDate } from "../utils/phHolidays";
import {
  saveActiveCutoffPeriod,
  getSavedActiveCutoffPeriod,
} from "../utils/cutoffPeriod";
import * as XLSX from "xlsx";
import {
  FiSearch,
  FiEye,
  FiDownload,
  FiPrinter,
  FiDollarSign,
  FiBriefcase,
  FiUsers,
  FiPlus,
  FiTrash2,
  FiShoppingBag,
  FiX,
  FiCalendar,
  FiChevronLeft,
  FiChevronRight,
  FiRefreshCw,
  FiCheckCircle,
  FiSend,
  FiClock,
  FiArrowUp,
  FiArrowDown,
  FiAlertTriangle,
} from "react-icons/fi";

import { supabase } from "../mysqlClient";
import {
  fetchPayrollPeriodData,
  syncPayrollPeriodRows,
} from "../utils/payrollApi";
import {
  summarizeApprovedLeavesForPeriod,
  formatLeaveDaysShort,
} from "../utils/leaveApi";

function hasPayrollRowChanged(dbRow, payload) {
  if (!dbRow || !dbRow.id) return true;
  const numDiff = (a, b) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) > 0.005;
  return (
    numDiff(dbRow.days_present, payload.days_present) ||
    numDiff(dbRow.daily_rate, payload.daily_rate) ||
    numDiff(dbRow.late_penalty, payload.late_penalty) ||
    Number(dbRow.late_count ?? 0) !== Number(payload.late_count ?? 0) ||
    numDiff(dbRow.gross, payload.gross) ||
    numDiff(dbRow.total_late_deduction, payload.total_late_deduction) ||
    numDiff(dbRow.total_deductions, payload.total_deductions) ||
    numDiff(dbRow.net, payload.net)
  );
}

const MONTH_NAMES = [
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

function formatDisplayDate(ymd) {
  if (!ymd) return "mm/dd/yyyy";
  const parts = String(ymd).split("-");
  if (parts.length !== 3) return ymd;
  return `${parts[1]}/${parts[2]}/${parts[0]}`;
}

function InlineCalendarPopup({ value, viewDate, onViewDateChange, onSelectDate, onClear, onToday }) {
  const year = viewDate.getFullYear();
  const month = viewDate.getMonth();
  const pad = (n) => String(n).padStart(2, "0");

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const prevMonthDays = new Date(year, month, 0).getDate();

  const cells = [];
  for (let i = firstDayOfWeek - 1; i >= 0; i--) {
    const d = prevMonthDays - i;
    const prevDate = new Date(year, month - 1, d);
    const dateStr = `${prevDate.getFullYear()}-${pad(prevDate.getMonth() + 1)}-${pad(prevDate.getDate())}`;
    cells.push({ day: d, dateStr, inMonth: false });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${pad(month + 1)}-${pad(d)}`;
    cells.push({ day: d, dateStr, inMonth: true });
  }
  const remaining = 42 - cells.length;
  for (let d = 1; d <= remaining; d++) {
    const nextDate = new Date(year, month + 1, d);
    const dateStr = `${nextDate.getFullYear()}-${pad(nextDate.getMonth() + 1)}-${pad(nextDate.getDate())}`;
    cells.push({ day: d, dateStr, inMonth: false });
  }

  return (
    <div
      className="absolute top-[calc(100%+4px)] left-0 w-[224px] bg-white border border-gray-300 rounded-md shadow-[0_8px_24px_rgba(0,0,0,0.14)] p-3 z-50 select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-2.5 px-1">
        <div className="text-[13px] font-bold text-gray-900 flex items-center gap-1">
          <span>
            {MONTH_NAMES[month]} {year}
          </span>
          <span className="text-[10px] text-gray-600">▾</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onViewDateChange(new Date(year, month - 1, 1))}
            title="Previous month"
            className="p-1 text-gray-700 hover:bg-gray-100 rounded border-none bg-transparent cursor-pointer inline-flex items-center justify-center"
          >
            <FiArrowUp size={14} />
          </button>
          <button
            type="button"
            onClick={() => onViewDateChange(new Date(year, month + 1, 1))}
            title="Next month"
            className="p-1 text-gray-700 hover:bg-gray-100 rounded border-none bg-transparent cursor-pointer inline-flex items-center justify-center"
          >
            <FiArrowDown size={14} />
          </button>
        </div>
      </div>

      {/* Weekdays */}
      <div className="grid grid-cols-7 text-center text-[11px] font-medium text-gray-700 mb-1">
        <div>Su</div>
        <div>Mo</div>
        <div>Tu</div>
        <div>We</div>
        <div>Th</div>
        <div>Fr</div>
        <div>Sa</div>
      </div>

      {/* Days Grid */}
      <div className="grid grid-cols-7 gap-y-0.5 text-center">
        {cells.map((cell) => {
          const isSelected = value === cell.dateStr;
          const isToday = todayStr === cell.dateStr;
          return (
            <button
              key={cell.dateStr}
              type="button"
              onClick={() => onSelectDate(cell.dateStr)}
              className={`h-7 w-7 mx-auto text-[12px] flex items-center justify-center rounded-sm cursor-pointer border transition-colors ${
                isSelected
                  ? "!bg-[#005fb8] !text-white !border-[#005fb8] font-bold"
                  : isToday
                    ? "bg-white text-gray-900 border-gray-700 font-semibold hover:bg-gray-100"
                    : cell.inMonth
                      ? "bg-transparent text-gray-900 border-transparent hover:bg-gray-100"
                      : "bg-transparent text-gray-400 border-transparent hover:bg-gray-50"
              }`}
            >
              {cell.day}
            </button>
          );
        })}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between mt-2.5 pt-1.5 px-1 text-[12px]">
        <button
          type="button"
          onClick={onClear}
          className="text-[#005fb8] hover:underline bg-transparent border-none p-0 cursor-pointer font-medium"
        >
          Clear
        </button>
        <button
          type="button"
          onClick={() => onToday(todayStr, now)}
          className="text-[#005fb8] hover:underline bg-transparent border-none p-0 cursor-pointer font-medium"
        >
          Today
        </button>
      </div>
    </div>
  );
}

export default function PayrollPage() {
  const navigate = useNavigate();
  const [persons, setPersons] = useState([]);
  const [deptRates, setDeptRates] = useState([]);
  const [payrollPeriods, setPayrollPeriods] = useState([]); // [{personId, period, payroll, released}]
  const [, setHolidays] = useState([]);
  const [settings, setSettings] = useState({});
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(null);
  const [showPayslip, setShowPayslip] = useState(false);

  // Cached reference metadata & per-cutoff lazy-loaded datasets
  const [rawAttendance, setRawAttendance] = useState([]);
  const rawAttendanceRef = useRef([]);
  const otCalcSeqRef = useRef(0);
  const periodCacheRef = useRef(new Map());
  const periodAbortRef = useRef(null);
  const periodLoadSeqRef = useRef(0);
  const metaRef = useRef({
    persons: [],
    deptRates: [],
    settings: {},
    holidays: [],
  });
  const [rawPersons, setRawPersons] = useState([]);
  const [rawDeptRates, setRawDeptRates] = useState([]);
  const [rawSettings, setRawSettings] = useState({});
  const [rawHolidays, setRawHolidays] = useState([]);
  const [rawExpenses, setRawExpenses] = useState([]);
  const [rawPayrollDb, setRawPayrollDb] = useState([]);
  const [rawApprovedLeaves, setRawApprovedLeaves] = useState([]);

  // Period state
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isRecalculating, setIsRecalculating] = useState(false);
  const [releasingAll, setReleasingAll] = useState(false);
  const [openPickers, setOpenPickers] = useState({ from: false, to: false });
  const [fromViewDate, setFromViewDate] = useState(() => new Date());
  const [toViewDate, setToViewDate] = useState(() => new Date());
  const datePickerContainerRef = useRef(null);

  // Detect any official PH holidays in the active cutoff period not yet approved in `holidays`
  const unapprovedCutoffHolidays = useMemo(() => {
    if (!startDate || !endDate) return [];
    const detected = getPhHolidaysForRange(startDate, endDate);
    if (!detected.length) return [];

    const savedDateSet = new Set(
      (rawHolidays || [])
        .map((h) => normalizeHolidayDate(h.date || h.holiday_date))
        .filter(Boolean)
    );
    let dismissedSet = new Set();
    try {
      const raw = localStorage.getItem("dismissed_ph_holidays_v1");
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) dismissedSet = new Set(parsed);
    } catch (e) {}

    return detected.filter((h) => !savedDateSet.has(h.date) && !dismissedSet.has(h.date));
  }, [startDate, endDate, rawHolidays]);

  useEffect(() => {
    if (startDate) {
      const [y, m] = startDate.split("-").map(Number);
      if (y && m) setFromViewDate(new Date(y, m - 1, 1));
    }
  }, [startDate]);

  useEffect(() => {
    if (endDate) {
      const [y, m] = endDate.split("-").map(Number);
      if (y && m) setToViewDate(new Date(y, m - 1, 1));
    }
  }, [endDate]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (
        datePickerContainerRef.current &&
        !datePickerContainerRef.current.contains(e.target)
      ) {
        setOpenPickers({ from: false, to: false });
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Expenses Modal State
  const [showExpensesModal, setShowExpensesModal] = useState(false);
  const [selectedExpensesRecord, setSelectedExpensesRecord] = useState(null);
  const [newExpItem, setNewExpItem] = useState("");
  const [newExpAmount, setNewExpAmount] = useState("");
  const [newExpDate, setNewExpDate] = useState("");
  const [newExpNote, setNewExpNote] = useState("");
  const [expActionLoading, setExpActionLoading] = useState(false);

  // Add filter, sort, export, and pagination state
  const [departmentFilter, setDepartmentFilter] = useState("");
  const [sortOrder, setSortOrder] = useState("asc");
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  useEffect(() => {
    setCurrentPage(1);
  }, [search, departmentFilter, sortOrder, startDate, endDate]);

  const Icons = {
    search: <FiSearch />,
    download: <FiDownload />,
    eye: <FiEye />,
  };

  // Compute payroll for all persons for the chosen date range [sDate, eDate]
  const computePayrollForPeriod = useCallback(
    async (
      sDate,
      eDate,
      attData,
      personsData,
      deptData,
      settingsData,
      payrollDb,
      holidaysData,
      expensesData,
      showAll = false,
      approvedLeavesData = [],
    ) => {
      if (!sDate || !eDate || !personsData || !personsData.length) {
        return [];
      }
      const periodStr = `${sDate}_to_${eDate}`;
      const pStart = new Date(`${sDate}T00:00:00`);
      const pEnd = new Date(`${eDate}T23:59:59.999`);

      const payrollDbByKey = new Map(
        (payrollDb || []).map((row) => [`${row.person_id}|${row.period}`, row]),
      );

      const parseTime = (timeStr) => {
        if (!timeStr) return null;
        let match = String(timeStr).match(/(\d{1,2}):(\d{2})(?:\s*([APap][Mm]))?/);
        if (match) {
          let hour = parseInt(match[1], 10);
          let minute = parseInt(match[2], 10);
          const ampm = match[3];
          if (ampm) {
            if (/pm/i.test(ampm) && hour < 12) hour += 12;
            if (/am/i.test(ampm) && hour === 12) hour = 0;
          }
          return hour * 60 + minute;
        }
        return null;
      };

      const schedMorningStart =
        parseTime(settingsData.morning_start || "08:00") || 480;
      const schedAfternoonEnd =
        parseTime(settingsData.afternoon_end || "17:00") || 1020;
      const schedAfternoonGrace = Number.isFinite(
        Number(settingsData.afternoon_grace_minutes),
      )
        ? Number(settingsData.afternoon_grace_minutes)
        : 0;

      const formatYMD = (val) => {
        if (!val) return "";
        if (typeof val === "string") {
          const trimmed = val.trim();
          const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (m) return `${m[1]}-${m[2]}-${m[3]}`;
          const slash = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
          if (slash) {
            return `${slash[3]}-${slash[1].padStart(2, "0")}-${slash[2].padStart(2, "0")}`;
          }
        }
        try {
          const d = val instanceof Date ? val : new Date(val);
          if (!isNaN(d.getTime())) {
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          }
        } catch (e) {}
        return "";
      };

      const todayStr = formatYMD(new Date());

      const results = await Promise.all(
        personsData.map(async (person) => {
          // Attendance for this person inside the selected period (excluding leave-form log entries)
          const personAttendance = (attData || []).filter((a) => {
            if (String(a.person_id) !== String(person.id)) return false;
            const ev = String(a.event || "").trim().toLowerCase();
            const method = String(a.method || "").trim().toLowerCase();
            if (ev === "leave" || method === "leave-form") return false;
            const workDate = formatYMD(a.attendance_work_date);
            if (workDate) {
              return workDate >= sDate && workDate <= eDate;
            }
            const dt = new Date(a.device_time);
            return dt >= pStart && dt <= pEnd;
          });

          // Expenses for this person inside the selected period
          const periodExpenses = (expensesData || []).filter((exp) => {
            if (String(exp.person_id) !== String(person.id)) return false;
            if (exp.period && exp.period === periodStr) return true;
            const eDateVal =
              exp.expense_date ||
              (exp.created_at ? String(exp.created_at).slice(0, 10) : null);
            if (eDateVal && eDateVal >= sDate && eDateVal <= eDate) return true;
            return false;
          });
          const totalExpenses =
            Math.round(
              periodExpenses.reduce(
                (acc, curr) => acc + Number(curr.amount || 0),
                0,
              ) * 100,
            ) / 100;

          const leaveSummary = summarizeApprovedLeavesForPeriod(
            approvedLeavesData,
            person.id,
            sDate,
            eDate,
          );

          // If no attendance, no expenses, and no approved leave, skip unless showAll is toggled
          const hasActivity =
            personAttendance.length > 0 ||
            periodExpenses.length > 0 ||
            leaveSummary.totalLeaveDays > 0;
          if (!showAll && !hasActivity) {
            return null;
          }

          const basePayroll =
            calculatePayroll(
              personAttendance,
              [person],
              deptData,
              settingsData,
            )[0] || {};

          const detailed = getDetailedAttendance(
            personAttendance,
            person.id,
            settingsData,
            deptData,
            person,
          );

          let totalOtHours = 0;
          let totalNsdHours = 0;
          const hasNsdEnabled = person.night_shift_diff !== 0;
          let totalEarlyInMins = 0;
          let totalAfterOtMins = 0;
          const existingPeriodRow = payrollDbByKey.get(`${person.id}|${periodStr}`) || null;
          const isEarlyInWaived = Boolean(existingPeriodRow?.waive_early_in);
          const isOvertimeWaived = Boolean(existingPeriodRow?.waive_overtime);

          const personDept = String(person.department || "").trim().toLowerCase();
          const isUtilityPerson = personDept === "utility";
          const personDeptRate = (deptData || []).find((d) => String(d.department || "").trim().toLowerCase() === personDept);

          const personSchedMorningStart = personDeptRate?.has_custom_workhours && personDeptRate.morning_start
            ? (parseTime(personDeptRate.morning_start) || 420)
            : (isUtilityPerson ? 420 : schedMorningStart);

          const personOnTimeUntil = personDeptRate?.has_custom_workhours && personDeptRate.on_time_until
            ? (parseTime(personDeptRate.on_time_until) || 480)
            : (isUtilityPerson ? 480 : null);

          const personSchedAfternoonEnd = personDeptRate?.has_custom_workhours && personDeptRate.afternoon_end
            ? (parseTime(personDeptRate.afternoon_end) || 1020)
            : (isUtilityPerson ? 1020 : schedAfternoonEnd);

          detailed.forEach((rec) => {
            if (rec.otApprovalStatus !== "approved") return;
            const mIn = parseTime(rec.morningIn || rec.attendanceIn);
            const aOut = parseTime(rec.afternoonOut || rec.attendanceOut);
            let dayOtMins = 0;
            let dayNsdMins = 0;

            // Early-in OT: 03:00 AM - 07:00 AM for standard departments; custom on-time window (e.g. UTILITY 07:00-08:00) has no early-in OT
            if (mIn !== null && mIn >= 3 * 60) {
              let earlyMins = 0;
              if (personOnTimeUntil !== null) {
                if (mIn < personSchedMorningStart - 30) {
                  earlyMins = personSchedMorningStart - mIn;
                }
              } else if (mIn <= 7 * 60 && mIn < personSchedMorningStart) {
                earlyMins = personSchedMorningStart - mIn;
              }
              if (earlyMins > 0) {
                totalEarlyInMins += earlyMins;
                if (!isEarlyInWaived) {
                  dayOtMins += earlyMins;
                }
              }
            }
            if (aOut !== null) {
              const effectiveAOut = aOut < 3 * 60 ? aOut + 24 * 60 : aOut;
              if (effectiveAOut >= 17 * 60 + 31 && effectiveAOut > personSchedAfternoonEnd) {
                const otMins = effectiveAOut - personSchedAfternoonEnd;
                if (otMins > schedAfternoonGrace) {
                  totalAfterOtMins += otMins;
                  dayOtMins += otMins;
                  // Night shift differential (work past 22:00 = 10:00 PM)
                  if (hasNsdEnabled && effectiveAOut > 22 * 60) {
                    dayNsdMins += Math.min(effectiveAOut - 22 * 60, otMins);
                  }
                }
              }
            }
            if (dayOtMins > 0) totalOtHours += dayOtMins / 60;
            if (dayNsdMins > 0) totalNsdHours += dayNsdMins / 60;
          });

          const manualNsd = Number(person.night_shift_diff || 0);
          if (manualNsd > 0 && totalNsdHours === 0) {
            totalNsdHours = manualNsd;
          }

          let attendedDays = 0;
          detailed.forEach((rec) => {
            const hasMorning = Boolean(
              (rec.morningIn &&
                rec.morningIn !== "-" &&
                rec.morningIn !== "Not time-in") ||
                (rec.morningOut && rec.morningOut !== "-"),
            );
            const hasAfternoon = Boolean(
              (rec.afternoonOut &&
                rec.afternoonOut !== "-" &&
                rec.afternoonOut !== "Not time-out" &&
                !String(rec.afternoonOut).includes("Missing")) ||
                (rec.afternoonIn && rec.afternoonIn !== "-"),
            );
            if (hasMorning && hasAfternoon) attendedDays += 1;
            else if (hasMorning || hasAfternoon) attendedDays += 0.5;
          });

          basePayroll.daysPresent = Number(attendedDays) || 0;
          const baseHourlyRate = Number(
            basePayroll.otHourlyRate ||
              Number(basePayroll.dailyRate || 0) / 8,
          );
          // Standard OT is at 1.25x rate under PH labor law when matching Excel, or flat when not
          const otMultiplier = 1;
          const standardOtPay = Math.round(baseHourlyRate * otMultiplier * totalOtHours * 100) / 100;
          const nsdPay = 0;
          basePayroll.otPay = Math.round((standardOtPay + nsdPay) * 100) / 100;
          basePayroll.otHours = Number(Math.round(totalOtHours * 100) / 100) || 0;
          basePayroll.nsdHours = Number(Math.round(totalNsdHours * 100) / 100) || 0;
          basePayroll.nsdPay = nsdPay;
          basePayroll.earlyInHours = Math.round((totalEarlyInMins / 60) * 100) / 100;
          basePayroll.earlyInPay = Math.round(baseHourlyRate * otMultiplier * (totalEarlyInMins / 60) * 100) / 100;
          basePayroll.afterOtHours = Math.round((totalAfterOtMins / 60) * 100) / 100;
          basePayroll.afterOtPay = Math.round(baseHourlyRate * otMultiplier * (totalAfterOtMins / 60) * 100) / 100;
          basePayroll.isEarlyInWaived = isEarlyInWaived;
          basePayroll.waive_early_in = isEarlyInWaived ? 1 : 0;
          basePayroll.isOvertimeWaived = isOvertimeWaived;
          basePayroll.waive_overtime = isOvertimeWaived ? 1 : 0;

          // Compute Holiday Pay for holidays in this period where the employee attended
          const personDeptNorm = String(person.department || "")
            .toLowerCase()
            .trim();
          const deptRateObj =
            (deptData || []).find(
              (d) =>
                String(d.department || "").toLowerCase().trim() ===
                personDeptNorm,
            ) || {};
          const deptHolidayRates = {
            regular:
              Number(deptRateObj.regular_holiday_rate) ||
              Number(deptRateObj.holiday_rate) ||
              100,
            special: Number(deptRateObj.special_holiday_rate) || 30,
          };
          const holidaysForDept = (holidaysData || []).filter((h) => {
            const hDept = String(h.department || "").toLowerCase().trim();
            return !hDept || hDept === personDeptNorm;
          });
          const holidaysInPeriod = holidaysForDept.filter((h) => {
            const hd = formatYMD(h.date || h.holiday_date);
            return hd && hd >= sDate && hd <= eDate;
          });
          const personAllAttendance = (attData || []).filter((a) => {
            if (String(a.person_id) !== String(person.id)) return false;
            const ev = String(a.event || "").trim().toLowerCase();
            const method = String(a.method || "").trim().toLowerCase();
            return ev !== "leave" && method !== "leave-form";
          });
          let totalHolidayPay = 0;
          const holidayPayDetails = holidaysInPeriod
            .map((h) => {
              const hd = formatYMD(h.date || h.holiday_date);
              if (
                !hd ||
                !hasHolidayPayEligibility(
                  detailed,
                  hd,
                  personAllAttendance,
                  holidaysInPeriod,
                )
              ) {
                return null;
              }
              const hType = String(h.type || "regular").toLowerCase().trim();
              let ratePercent = 0;
              if (hType === "regular") {
                ratePercent = deptHolidayRates.regular;
              } else if (hType === "special") {
                ratePercent = deptHolidayRates.special;
              }
              if (!ratePercent) return null;
              const amount =
                Math.round(
                  ((Number(basePayroll.dailyRate || 0) * ratePercent) / 100) *
                    100,
                ) / 100;
              totalHolidayPay =
                Math.round((totalHolidayPay + amount) * 100) / 100;
              return {
                date: hd,
                type: hType,
                description: h.description || h.name || "",
                rate: Number(basePayroll.dailyRate || 0),
                amount,
                ratePercent,
              };
            })
            .filter(Boolean);

          basePayroll.holidayPay = totalHolidayPay;
          basePayroll.holidayPayDetails = holidayPayDetails;
          basePayroll.holidayDays = holidayPayDetails.length;
          basePayroll.gross =
            Math.round(
              (Number(basePayroll.dailyRate || 0) * basePayroll.daysPresent +
                basePayroll.otPay +
                totalHolidayPay) *
                100,
            ) / 100;

          const allPersonLateDetails = detailed
            .map((rec) => rec.lateDetails || [])
            .flat();
          const lateCount = allPersonLateDetails.length;
          const latePenalty = Number(person.late_penalty || 0);
          const lateCountLimit = Number(settingsData.late_count_limit || 5);
          
          // Tiered late deduction: 1-15m (minor), 16-30m (mid), 31-60m (1 hr employee rate), >60m (pro-rated hrs)
          const { totalLateDeduction, lateBreakdown } = calculateTieredLateDeduction(
            allPersonLateDetails,
            basePayroll.dailyRate,
            latePenalty,
            settingsData
          );

          const totalDeductions =
            Number(basePayroll.sss || 0) +
            Number(basePayroll.pag_ibig || 0) +
            Number(basePayroll.philhealth || 0) +
            Number(basePayroll.cashAdvance || 0) +
            totalLateDeduction +
            totalExpenses;

          const net = Math.max(
            0,
            Math.round((basePayroll.gross - totalDeductions) * 100) / 100,
          );

          // Absent count for weekdays in selected range up to today
          let absentCount = 0;
          try {
            const allDates = [];
            for (
              let d = new Date(pStart);
              d <= pEnd;
              d.setDate(d.getDate() + 1)
            ) {
              if (d.getDay() === 0 || d.getDay() === 6) continue;
              const ds = formatYMD(d);
              if (ds) allDates.push(ds);
            }
            const attendedDatesSet = new Set(
              (detailed || [])
                .map((a) => formatYMD(a.date || a.device_time))
                .filter(Boolean),
            );
            const holidaySet = new Set(
              (holidaysForDept || [])
                .map((h) => formatYMD(h.date || h.holiday_date))
                .filter(Boolean),
            );
            const absentDates = allDates.filter(
              (dateStr) =>
                dateStr < todayStr &&
                !attendedDatesSet.has(dateStr) &&
                !holidaySet.has(dateStr) &&
                !(leaveSummary.leaveByDate[dateStr]?.dayFraction >= 1),
            );
            absentCount = absentDates.length;
          } catch (e) {
            absentCount = 0;
          }

          // Check whether payroll_periods row is missing or changed (deferred to single batch sync)
          const dbRow = payrollDbByKey.get(`${person.id}|${periodStr}`) || null;
          const syncPayload = {
            person_id: person.id,
            period: periodStr,
            days_present: basePayroll.daysPresent,
            daily_rate: Number(basePayroll.dailyRate ?? 0),
            late_penalty: Number(person.late_penalty || 0),
            late_count: lateCount,
            gross: basePayroll.gross,
            total_late_deduction: totalLateDeduction,
            total_deductions: totalDeductions,
            net,
          };
          const needsDbSync =
            (!dbRow || (!dbRow.released && hasPayrollRowChanged(dbRow, syncPayload)));

          return {
            personId: person.id,
            person,
            period: periodStr,
            payroll: {
              ...basePayroll,
              expenses: totalExpenses,
              expensesEntries: periodExpenses,
              lateCount,
              lateCountLimit,
              lateBreakdown,
              totalLateDeduction,
              totalDeductions,
              net,
            },
            expenses: totalExpenses,
            expensesEntries: periodExpenses,
            attendance: personAttendance,
            released: !!dbRow?.released,
            dbId: dbRow?.id || null,
            absentCount,
            approvedLeaves: leaveSummary.leaves,
            leaveSummary,
            _syncRow: needsDbSync
              ? { ...(dbRow?.id ? { id: dbRow.id } : {}), ...syncPayload }
              : null,
          };
        }),
      );

      const validResults = results.filter(Boolean);
      const dirtyRows = validResults.map((r) => r._syncRow).filter(Boolean);

      if (dirtyRows.length > 0) {
        try {
          const syncRes = await syncPayrollPeriodRows(periodStr, dirtyRows);
          const syncedList = Array.isArray(syncRes?.payrollPeriods)
            ? syncRes.payrollPeriods
            : [];
          if (syncedList.length > 0) {
            const syncedByPerson = new Map(
              syncedList.map((row) => [String(row.person_id), row]),
            );
            validResults.forEach((entry) => {
              const updated = syncedByPerson.get(String(entry.personId));
              if (updated) {
                entry.dbId = updated.id || entry.dbId;
                entry.released = !!updated.released;
              }
            });
            // Keep period cache in sync with updated payroll_periods rows
            const cached = periodCacheRef.current.get(periodStr);
            if (cached) {
              const mergedByPerson = new Map(
                (cached.payrollPeriodsDb || []).map((row) => [String(row.person_id), row]),
              );
              syncedList.forEach((row) => mergedByPerson.set(String(row.person_id), row));
              const mergedRows = Array.from(mergedByPerson.values());
              periodCacheRef.current.set(periodStr, {
                ...cached,
                payrollPeriodsDb: mergedRows,
              });
              setRawPayrollDb(mergedRows);
            }
          }
        } catch (syncErr) {
          console.error("Batch payroll_periods sync error:", syncErr);
        }
      }

      return validResults.map(({ _syncRow, ...rest }) => rest);
    },
    [],
  );

  // Lazy-load cutoff data (with in-memory period cache) and recalculate
  const triggerRecalculate = useCallback(
    async (sDate, eDate, { forceReload = false } = {}) => {
      if (!sDate || !eDate) return;
      const periodKey = `${sDate}_to_${eDate}`;
      const seq = ++periodLoadSeqRef.current;

      if (periodAbortRef.current) {
        periodAbortRef.current.abort();
      }
      const controller = new AbortController();
      periodAbortRef.current = controller;

      setIsRecalculating(true);
      try {
        let bundle = !forceReload ? periodCacheRef.current.get(periodKey) : null;
        if (!bundle) {
          const res = await fetchPayrollPeriodData(
            { startDate: sDate, endDate: eDate, includeMeta: false },
            { signal: controller.signal },
          );
          if (seq !== periodLoadSeqRef.current) return;
          bundle = {
            attendance: Array.isArray(res.attendance) ? res.attendance : [],
            payrollPeriodsDb: Array.isArray(res.payrollPeriods)
              ? res.payrollPeriods.filter(Boolean)
              : [],
            expenses: Array.isArray(res.expenses) ? res.expenses : [],
            approvedLeaves: Array.isArray(res.approvedLeaves) ? res.approvedLeaves : [],
          };
          periodCacheRef.current.set(periodKey, bundle);
        }

        if (seq !== periodLoadSeqRef.current) return;

        rawAttendanceRef.current = bundle.attendance;
        setRawAttendance(bundle.attendance);
        setRawPayrollDb(bundle.payrollPeriodsDb);
        setRawExpenses(bundle.expenses);
        setRawApprovedLeaves(bundle.approvedLeaves || []);

        const {
          persons: personsData,
          deptRates: deptData,
          settings: settingsData,
          holidays: holidaysData,
        } = metaRef.current;

        const computed = await computePayrollForPeriod(
          sDate,
          eDate,
          bundle.attendance,
          personsData,
          deptData,
          settingsData,
          bundle.payrollPeriodsDb,
          holidaysData,
          bundle.expenses,
          false,
          bundle.approvedLeaves || [],
        );
        if (seq !== periodLoadSeqRef.current) return;
        setPayrollPeriods(computed);
      } catch (err) {
        if (err?.name === "AbortError") return;
        console.error("Failed to lazy-load payroll for period:", err);
      } finally {
        if (seq === periodLoadSeqRef.current) {
          setIsRecalculating(false);
        }
      }
    },
    [computePayrollForPeriod],
  );

  // Initial load — fetches ONLY lightweight metadata + the active cutoff period in 1 request
  useEffect(() => {
    const controller = new AbortController();
    periodAbortRef.current = controller;
    const seq = ++periodLoadSeqRef.current;

    async function fetchInitialPeriod() {
      setIsInitialLoading(true);
      try {
        const savedCutoff = getSavedActiveCutoffPeriod();
        const initialParams = savedCutoff
          ? {
              startDate: savedCutoff.startDate,
              endDate: savedCutoff.endDate,
              includeMeta: true,
            }
          : { includeMeta: true };
        const res = await fetchPayrollPeriodData(
          initialParams,
          { signal: controller.signal },
        );
        if (seq !== periodLoadSeqRef.current) return;

        const meta = res.meta || {};
        const personsData = Array.isArray(meta.persons) ? meta.persons : [];
        const deptData = Array.isArray(meta.departmentRates) ? meta.departmentRates : [];
        const settingsData = meta.settings || {};
        const holidaysData = Array.isArray(meta.holidays) ? meta.holidays : [];

        const attData = Array.isArray(res.attendance) ? res.attendance : [];
        const payrollDb = Array.isArray(res.payrollPeriods)
          ? res.payrollPeriods.filter(Boolean)
          : [];
        const expensesData = Array.isArray(res.expenses) ? res.expenses : [];
        const approvedLeavesData = Array.isArray(res.approvedLeaves) ? res.approvedLeaves : [];

        const resolvedStart = res.period?.startDate || "";
        const resolvedEnd = res.period?.endDate || "";
        const periodKey = `${resolvedStart}_to_${resolvedEnd}`;

        metaRef.current = {
          persons: personsData,
          deptRates: deptData,
          settings: settingsData,
          holidays: holidaysData,
        };

        if (resolvedStart && resolvedEnd) {
          periodCacheRef.current.set(periodKey, {
            attendance: attData,
            payrollPeriodsDb: payrollDb,
            expenses: expensesData,
            approvedLeaves: approvedLeavesData,
          });
        }

        rawAttendanceRef.current = attData;
        setRawAttendance(attData);
        setRawPersons(personsData);
        setRawDeptRates(deptData);
        setRawSettings(settingsData);
        setRawHolidays(holidaysData);
        setRawExpenses(expensesData);
        setRawPayrollDb(payrollDb);
        setRawApprovedLeaves(approvedLeavesData);

        setPersons(personsData);
        setDeptRates(deptData);
        setSettings(settingsData);
        setHolidays(holidaysData);

        setStartDate(resolvedStart);
        setEndDate(resolvedEnd);

        const computed = await computePayrollForPeriod(
          resolvedStart,
          resolvedEnd,
          attData,
          personsData,
          deptData,
          settingsData,
          payrollDb,
          holidaysData,
          expensesData,
          false,
          approvedLeavesData,
        );
        if (seq !== periodLoadSeqRef.current) return;
        setPayrollPeriods(computed);
      } catch (err) {
        if (err?.name === "AbortError") return;
        console.error("Failed to load initial payroll period:", err);
      } finally {
        if (seq === periodLoadSeqRef.current) {
          setIsInitialLoading(false);
        }
      }
    }

    fetchInitialPeriod();
    return () => {
      controller.abort();
    };
  }, [computePayrollForPeriod]);

  // Quick Preset Selection Handlers
  const parseYmdParts = (dateStr) => {
    if (!dateStr) return null;
    const parts = String(dateStr).split("-").map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    return { year: parts[0], month: parts[1] - 1, day: parts[2] };
  };

  const getOrdinalDay = (n) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
  };

  const activeMonthLastDay = (() => {
    const parsed = parseYmdParts(startDate) || parseYmdParts(endDate);
    if (parsed) {
      return new Date(parsed.year, parsed.month + 1, 0).getDate();
    }
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  })();

  const handlePresetCutoff = (type) => {
    const parsed = parseYmdParts(startDate) || parseYmdParts(endDate);
    const now = new Date();
    const year = parsed ? parsed.year : now.getFullYear();
    const month = parsed ? parsed.month : now.getMonth();
    const pad = (n) => String(n).padStart(2, "0");
    const yStr = String(year);
    const mStr = pad(month + 1);
    const lastDay = new Date(year, month + 1, 0).getDate();

    let s = "";
    let e = "";
    if (type === "1-15") {
      s = `${yStr}-${mStr}-01`;
      e = `${yStr}-${mStr}-15`;
    } else if (type === "16-30") {
      const endDay = Math.min(30, lastDay);
      s = `${yStr}-${mStr}-16`;
      e = `${yStr}-${mStr}-${pad(endDay)}`;
    } else if (type === "16-31" || type === "16-end") {
      s = `${yStr}-${mStr}-16`;
      e = `${yStr}-${mStr}-${pad(lastDay)}`;
    } else if (type === "month") {
      s = `${yStr}-${mStr}-01`;
      e = `${yStr}-${mStr}-${pad(lastDay)}`;
    }

    setStartDate(s);
    setEndDate(e);
    saveActiveCutoffPeriod(s, e);
    triggerRecalculate(s, e);
  };

  const handlePrevPeriod = () => {
    const parsed = parseYmdParts(startDate);
    const now = new Date();
    const year = parsed ? parsed.year : now.getFullYear();
    const month = parsed ? parsed.month : now.getMonth();
    const day = parsed ? parsed.day : now.getDate();
    const pad = (n) => String(n).padStart(2, "0");

    let s = "";
    let e = "";
    if (day > 15) {
      s = `${year}-${pad(month + 1)}-01`;
      e = `${year}-${pad(month + 1)}-15`;
    } else {
      const prevDate = new Date(year, month - 1, 1);
      const prevY = prevDate.getFullYear();
      const prevM = pad(prevDate.getMonth() + 1);
      const prevMonthLastDay = new Date(prevY, prevDate.getMonth() + 1, 0).getDate();
      s = `${prevY}-${prevM}-16`;
      e = `${prevY}-${prevM}-${pad(prevMonthLastDay)}`;
    }

    setStartDate(s);
    setEndDate(e);
    saveActiveCutoffPeriod(s, e);
    triggerRecalculate(s, e);
  };

  const handleNextPeriod = () => {
    const parsed = parseYmdParts(startDate);
    const now = new Date();
    const year = parsed ? parsed.year : now.getFullYear();
    const month = parsed ? parsed.month : now.getMonth();
    const day = parsed ? parsed.day : now.getDate();
    const pad = (n) => String(n).padStart(2, "0");

    let s = "";
    let e = "";
    if (day <= 15) {
      const lastDay = new Date(year, month + 1, 0).getDate();
      s = `${year}-${pad(month + 1)}-16`;
      e = `${year}-${pad(month + 1)}-${pad(lastDay)}`;
    } else {
      const nextDate = new Date(year, month + 1, 1);
      const nextY = nextDate.getFullYear();
      const nextM = pad(nextDate.getMonth() + 1);
      s = `${nextY}-${nextM}-01`;
      e = `${nextY}-${nextM}-15`;
    }

    setStartDate(s);
    setEndDate(e);
    saveActiveCutoffPeriod(s, e);
    triggerRecalculate(s, e);
  };

  const isPresetActive = (type) => {
    if (!startDate || !endDate) return false;
    const sParts = startDate.split("-").map(Number);
    const eParts = endDate.split("-").map(Number);
    if (sParts.length < 3 || eParts.length < 3) return false;
    const [sy, sm, sd] = sParts;
    const [ey, em, ed] = eParts;
    if (sy !== ey || sm !== em) return false;
    const lastDay = new Date(sy, sm, 0).getDate();
    if (type === "1-15") return sd === 1 && ed === 15;
    if (type === "16-30") return sd === 16 && ed === 30;
    if (type === "16-31") return sd === 16 && ed === 31;
    if (type === "16-end") return sd === 16 && ed === lastDay;
    if (type === "month") return sd === 1 && ed === lastDay;
    return false;
  };

  const handleApplyPeriod = () => {
    if (!startDate || !endDate) {
      Swal.fire(
        "Incomplete Period",
        "Please select both From and To dates.",
        "warning",
      );
      return;
    }
    if (startDate > endDate) {
      Swal.fire(
        "Invalid Date Range",
        "The 'From' date must be before or equal to the 'To' date.",
        "warning",
      );
      return;
    }
    saveActiveCutoffPeriod(startDate, endDate);
    triggerRecalculate(startDate, endDate, { forceReload: true });
  };

  // Format a period string like '2026-04-07_to_2026-04-21' into
  // 'April 07, 2026 to April 21, 2026'. Falls back to original string.
  function formatPeriod(period) {
    if (!period) return "";
    try {
      const s = String(period).replace(/_/g, " ");
      const matches = Array.from(s.matchAll(/(\d{4}[-/]\d{2}[-/]\d{2})/g)).map(
        (m) => m[1],
      );
      if (matches.length >= 2) {
        const d1 = new Date(matches[0].replace(/\//g, "-"));
        const d2 = new Date(matches[1].replace(/\//g, "-"));
        if (!Number.isNaN(d1.getTime()) && !Number.isNaN(d2.getTime())) {
          const f1 = d1.toLocaleDateString("en-US", {
            month: "long",
            day: "2-digit",
            year: "numeric",
          });
          const f2 = d2.toLocaleDateString("en-US", {
            month: "long",
            day: "2-digit",
            year: "numeric",
          });
          return `${f1} to ${f2}`;
        }
      }
      const single = s.match(/(\d{4}[-/]\d{2}[-/]\d{2})/);
      if (single) {
        const d = new Date(single[1].replace(/\//g, "-"));
        if (!Number.isNaN(d.getTime()))
          return d.toLocaleDateString("en-US", {
            month: "long",
            day: "2-digit",
            year: "numeric",
          });
      }
      const p = new Date(s);
      if (!Number.isNaN(p.getTime()))
        return p.toLocaleDateString("en-US", {
          month: "long",
          day: "2-digit",
          year: "numeric",
        });
    } catch (e) {}
    return String(period);
  }

  const generateUUID = () => {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };

  const handleReleasePayroll = async (record, isAdvance = false) => {
    if (!record) return;
    const personName = record.person?.name || record.personId;
    const periodDisplay = formatPeriod(record.period);
    const netAmount = Number(record.payroll?.net ?? 0).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    const result = await Swal.fire({
      title: "Release Payroll Payslip?",
      html: `
        <div style="text-align: left; font-size: 0.95rem; line-height: 1.6;">
          <p>Are you sure you want to release the payslip for <strong>${personName}</strong>?</p>
          <p style="margin: 6px 0; color: #555;"><strong>Period:</strong> ${periodDisplay}</p>
          <p style="margin: 6px 0; color: #555;"><strong>Net Payout:</strong> ₱${netAmount}</p>
          <p style="font-size: 0.82rem; color: #777; margin-top: 10px;">This will mark the payroll as <strong>Released</strong> and record it in the Released Payroll History.</p>
        </div>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonText: "Yes, Release Payslip",
      cancelButtonText: "Cancel",
      confirmButtonColor: "#237227",
    });

    if (!result.isConfirmed) return;

    try {
      Swal.fire({
        title: "Releasing Payslip...",
        text: "Please wait while the payslip is being finalized...",
        allowOutsideClick: false,
        didOpen: () => Swal.showLoading(),
      });

      let targetId = record.dbId;
      const periodStr = record.period;
      const personId = record.personId || record.person?.id;

      const payload = {
        person_id: personId,
        period: periodStr,
        days_present: record.payroll.daysPresent,
        daily_rate: Number(record.payroll.dailyRate ?? 0),
        late_penalty: Number(record.person?.late_penalty || 0),
        late_count: record.payroll.lateCount,
        gross: record.payroll.gross,
        total_late_deduction: record.payroll.totalLateDeduction,
        total_deductions: record.payroll.totalDeductions,
        net: record.payroll.net,
        released: true,
      };

      if (targetId) {
        const { error: updErr } = await supabase
          .from("payroll_periods")
          .update({ released: true, ...payload })
          .eq("id", targetId);
        if (updErr) throw updErr;
      } else {
        const insertPayload = { id: generateUUID(), ...payload };
        const { data: upserted, error: upsErr } = await supabase
          .from("payroll_periods")
          .upsert([insertPayload], { onConflict: ["person_id", "period"] })
          .select()
          .single();
        if (upsErr) {
          const { data: insRow, error: insErr } = await supabase
            .from("payroll_periods")
            .insert([insertPayload])
            .select()
            .single();
          if (insErr) throw insErr;
          targetId = insRow?.id || insertPayload.id;
        } else {
          targetId = upserted?.id || insertPayload.id;
        }
      }

      let releasedBy = "admin";
      try {
        const sessionStr = localStorage.getItem("sb-session");
        if (sessionStr) {
          const sess = JSON.parse(sessionStr);
          if (sess && sess.user && sess.user.email) releasedBy = sess.user.email;
        }
      } catch (e) {}

      const actionType = isAdvance ? "Advance Release" : "Period Released";
      const nowIso = new Date().toISOString();

      try {
        await supabase.from("payroll_activity_logs").insert([
          {
            id: generateUUID(),
            payroll_period_id: targetId,
            person_id: personId,
            person_name: record.person?.name || null,
            released_by: releasedBy,
            action: actionType,
            timestamp: nowIso,
          },
        ]);
      } catch (logErr) {
        console.warn("Activity log insert notice:", logErr);
      }

      try {
        const historyPayload = {
          id: generateUUID(),
          payroll_period_id: targetId,
          person_id: personId,
          person_name: record.person?.name || null,
          department: record.person?.department || null,
          period: periodStr,
          days_present: record.payroll.daysPresent,
          daily_rate: Number(record.payroll.dailyRate ?? 0),
          late_penalty: Number(record.person?.late_penalty || 0),
          late_count: record.payroll.lateCount,
          gross: record.payroll.gross,
          total_late_deduction: record.payroll.totalLateDeduction,
          total_deductions: record.payroll.totalDeductions,
          net: record.payroll.net,
          waive_early_in: record.payroll.waive_early_in ? 1 : 0,
          waive_overtime: record.payroll.waive_overtime ? 1 : 0,
          detailed_attendance: record.attendance ? JSON.stringify(record.attendance) : "[]",
          released: true,
          action: actionType,
          released_by: releasedBy,
          released_at: nowIso,
        };

        const { data: existingHist } = await supabase
          .from("payroll_released_history")
          .select("id")
          .eq("payroll_period_id", targetId)
          .maybeSingle();

        if (existingHist) {
          const { id: _unusedHistId, ...updateSnapshot } = historyPayload;
          await supabase
            .from("payroll_released_history")
            .update(updateSnapshot)
            .eq("payroll_period_id", targetId);
        } else {
          await supabase
            .from("payroll_released_history")
            .insert([historyPayload]);
        }
      } catch (histErr) {
        console.warn("Release history snapshot notice:", histErr);
      }

      const cachedPeriod = periodCacheRef.current.get(periodStr);
      if (cachedPeriod) {
        const updatedDb = (cachedPeriod.payrollPeriodsDb || []).some(
          (row) => String(row.person_id) === String(personId) && row.period === periodStr
        )
          ? cachedPeriod.payrollPeriodsDb.map((row) =>
              String(row.person_id) === String(personId) && row.period === periodStr
                ? { ...row, id: targetId || row.id, released: true }
                : row
            )
          : [...(cachedPeriod.payrollPeriodsDb || []), { ...payload, id: targetId, released: true }];
        periodCacheRef.current.set(periodStr, { ...cachedPeriod, payrollPeriodsDb: updatedDb });
        setRawPayrollDb(updatedDb);
      }

      setPayrollPeriods((prev) =>
        prev.map((item) =>
          item.personId === personId && item.period === periodStr
            ? { ...item, released: true, dbId: targetId }
            : item
        )
      );

      setSelected((prev) =>
        prev && prev.person?.id === personId && prev.period === periodStr
          ? { ...prev, released: true }
          : prev
      );

      Swal.fire({
        title: "Released Successfully!",
        text: `Payslip for ${personName} has been released.`,
        icon: "success",
        confirmButtonColor: "#237227",
      });
    } catch (err) {
      console.error("Error releasing payroll:", err);
      Swal.fire("Release Failed", err.message || "Could not release payroll.", "error");
    }
  };

  const handleReleaseAllPeriodPayroll = async () => {
    const pendingRecords = payrollPeriods.filter((p) => !p.released);
    if (pendingRecords.length === 0) {
      Swal.fire({
        title: "All Released",
        text: "All employee payslips for this cutoff period are already marked as released.",
        icon: "info",
        confirmButtonColor: "#237227",
      });
      return;
    }

    const periodDisplay = formatPeriod(`${startDate}_to_${endDate}`);
    const result = await Swal.fire({
      title: "Release All Payslips for Period?",
      html: `
        <div style="text-align: left; font-size: 0.95rem; line-height: 1.6;">
          <p>Are you sure you want to release payroll payslips for <strong>all ${pendingRecords.length} pending employee(s)</strong>?</p>
          <p style="margin: 6px 0; color: #555;"><strong>Cutoff Period:</strong> ${periodDisplay}</p>
          <p style="font-size: 0.82rem; color: #777; margin-top: 10px;">This will finalize all pending payslips for this period, update their status to <strong>Released</strong>, and record them in the Released Payroll History.</p>
        </div>
      `,
      icon: "warning",
      showCancelButton: true,
      confirmButtonText: `Yes, Release All (${pendingRecords.length})`,
      cancelButtonText: "Cancel",
      confirmButtonColor: "#237227",
    });

    if (!result.isConfirmed) return;

    setReleasingAll(true);
    Swal.fire({
      title: "Releasing All Payslips...",
      text: `Processing 0 of ${pendingRecords.length}...`,
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading(),
    });

    let releasedBy = "admin";
    try {
      const sessionStr = localStorage.getItem("sb-session");
      if (sessionStr) {
        const sess = JSON.parse(sessionStr);
        if (sess && sess.user && sess.user.email) releasedBy = sess.user.email;
      }
    } catch (e) {}

    let successCount = 0;
    let failCount = 0;
    const periodStr = `${startDate}_to_${endDate}`;
    const nowIso = new Date().toISOString();

    for (let i = 0; i < pendingRecords.length; i++) {
      const record = pendingRecords[i];
      try {
        Swal.update({
          text: `Processing ${i + 1} of ${pendingRecords.length} (${record.person?.name || record.personId})...`,
        });

        let targetId = record.dbId;
        const personId = record.personId || record.person?.id;
        const payload = {
          person_id: personId,
          period: periodStr,
          days_present: record.payroll.daysPresent,
          daily_rate: Number(record.payroll.dailyRate ?? 0),
          late_penalty: Number(record.person?.late_penalty || 0),
          late_count: record.payroll.lateCount,
          gross: record.payroll.gross,
          total_late_deduction: record.payroll.totalLateDeduction,
          total_deductions: record.payroll.totalDeductions,
          net: record.payroll.net,
          released: true,
        };

        if (targetId) {
          await supabase
            .from("payroll_periods")
            .update({ released: true, ...payload })
            .eq("id", targetId);
        } else {
          const insertPayload = { id: generateUUID(), ...payload };
          const { data: upserted } = await supabase
            .from("payroll_periods")
            .upsert([insertPayload], { onConflict: ["person_id", "period"] })
            .select()
            .single();
          targetId = upserted?.id || insertPayload.id;
        }

        try {
          await supabase.from("payroll_activity_logs").insert([
            {
              id: generateUUID(),
              payroll_period_id: targetId,
              person_id: personId,
              person_name: record.person?.name || null,
              released_by: releasedBy,
              action: "Period Released",
              timestamp: nowIso,
            },
          ]);
        } catch (e) {}

        try {
          const historyPayload = {
            id: generateUUID(),
            payroll_period_id: targetId,
            person_id: personId,
            person_name: record.person?.name || null,
            department: record.person?.department || null,
            period: periodStr,
            days_present: record.payroll.daysPresent,
            daily_rate: Number(record.payroll.dailyRate ?? 0),
            late_penalty: Number(record.person?.late_penalty || 0),
            late_count: record.payroll.lateCount,
            gross: record.payroll.gross,
            total_late_deduction: record.payroll.totalLateDeduction,
            total_deductions: record.payroll.totalDeductions,
            net: record.payroll.net,
            waive_early_in: record.payroll.waive_early_in ? 1 : 0,
            waive_overtime: record.payroll.waive_overtime ? 1 : 0,
            detailed_attendance: record.attendance ? JSON.stringify(record.attendance) : "[]",
            released: true,
            action: "Period Released",
            released_by: releasedBy,
            released_at: nowIso,
          };

          const { data: existingHist } = await supabase
            .from("payroll_released_history")
            .select("id")
            .eq("payroll_period_id", targetId)
            .maybeSingle();

          if (existingHist) {
            const { id: _unusedHistId, ...updateSnapshot } = historyPayload;
            await supabase
              .from("payroll_released_history")
              .update(updateSnapshot)
              .eq("payroll_period_id", targetId);
          } else {
            await supabase
              .from("payroll_released_history")
              .insert([historyPayload]);
          }
        } catch (e) {}

        successCount++;
      } catch (err) {
        console.error(`Error batch releasing payroll for ${record.personId}:`, err);
        failCount++;
      }
    }

    setReleasingAll(false);
    const cachedBatchPeriod = periodCacheRef.current.get(periodStr);
    if (cachedBatchPeriod) {
      const updatedBatchDb = (cachedBatchPeriod.payrollPeriodsDb || []).map((row) =>
        row.period === periodStr ? { ...row, released: true } : row
      );
      periodCacheRef.current.set(periodStr, {
        ...cachedBatchPeriod,
        payrollPeriodsDb: updatedBatchDb,
      });
      setRawPayrollDb(updatedBatchDb);
    }
    setPayrollPeriods((prev) =>
      prev.map((item) =>
        item.period === periodStr ? { ...item, released: true } : item
      )
    );

    Swal.fire({
      title: "Batch Release Completed",
      html: `
        <div style="font-size: 0.95rem;">
          <p><strong>${successCount}</strong> payslip(s) successfully released.</p>
          ${failCount > 0 ? `<p style="color: red; margin-top: 8px;">${failCount} payslip(s) could not be released.</p>` : ""}
        </div>
      `,
      icon: failCount > 0 ? "warning" : "success",
      confirmButtonColor: "#237227",
    });
  };



  // Expenses Modal Handlers
  const handleOpenExpensesModal = (record) => {
    setSelectedExpensesRecord(record);
    const [start] = (record.period || "").split("_to_");
    setNewExpDate(start || new Date().toISOString().slice(0, 10));
    setNewExpItem("");
    setNewExpAmount("");
    setNewExpNote("");
    setShowExpensesModal(true);
  };

  const handleCloseExpensesModal = () => {
    setShowExpensesModal(false);
    setSelectedExpensesRecord(null);
    setNewExpItem("");
    setNewExpAmount("");
    setNewExpDate("");
    setNewExpNote("");
  };

  const handleAddExpense = async (e) => {
    if (e) e.preventDefault();
    if (!selectedExpensesRecord) return;
    if (!newExpItem || !newExpItem.trim()) {
      Swal.fire("Required", "Please enter the expense / product name.", "warning");
      return;
    }
    const amt = Number(newExpAmount);
    if (isNaN(amt) || amt <= 0) {
      Swal.fire("Invalid Amount", "Please enter a valid positive expense amount.", "warning");
      return;
    }

    setExpActionLoading(true);
    try {
      const expDate = newExpDate || (selectedExpensesRecord.period ? selectedExpensesRecord.period.split("_to_")[0] : new Date().toISOString().slice(0, 10));
      const payload = {
        person_id: selectedExpensesRecord.person.id,
        period: selectedExpensesRecord.period || null,
        item_name: newExpItem.trim(),
        amount: amt,
        expense_date: expDate,
        note: newExpNote ? newExpNote.trim() : null,
      };

      const { data: inserted, error } = await supabase
        .from("expenses")
        .insert(payload)
        .select()
        .single();
      if (error) throw error;

      // Update local state
      const newEntry = inserted || { ...payload, id: Date.now() };
      const currentEntries = selectedExpensesRecord.expensesEntries || [];
      const updatedEntries = [...currentEntries, newEntry];
      const updatedTotalExpenses = Math.round(updatedEntries.reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100;
      const baseGross = Number(selectedExpensesRecord.payroll?.gross || 0);
      const newTotalDeductions = Math.round(((selectedExpensesRecord.payroll?.totalDeductions || 0) + amt) * 100) / 100;
      const newNet = Math.max(0, Math.round((baseGross - newTotalDeductions) * 100) / 100);

      const updatedRecord = {
        ...selectedExpensesRecord,
        expenses: updatedTotalExpenses,
        expensesEntries: updatedEntries,
        payroll: {
          ...selectedExpensesRecord.payroll,
          expenses: updatedTotalExpenses,
          expensesEntries: updatedEntries,
          totalDeductions: newTotalDeductions,
          net: newNet,
        },
      };
      setSelectedExpensesRecord(updatedRecord);

      // Update in payrollPeriods and period cache
      const expPeriodKey = selectedExpensesRecord.period;
      if (expPeriodKey) {
        const cachedExp = periodCacheRef.current.get(expPeriodKey);
        if (cachedExp) {
          const nextExpenses = [...(cachedExp.expenses || []), newEntry];
          periodCacheRef.current.set(expPeriodKey, { ...cachedExp, expenses: nextExpenses });
          setRawExpenses(nextExpenses);
        }
      }

      setPayrollPeriods((prev) =>
        prev.map((item) => {
          if (
            item.person?.id === selectedExpensesRecord.person?.id &&
            item.period === selectedExpensesRecord.period
          ) {
            return updatedRecord;
          }
          return item;
        })
      );

      // Reset form
      setNewExpItem("");
      setNewExpAmount("");
      setNewExpNote("");

      Swal.fire({
        icon: "success",
        title: "Expense Added",
        text: `₱${amt.toFixed(2)} deducted from ${selectedExpensesRecord.person?.name}'s salary.`,
        timer: 1800,
        showConfirmButton: false,
      });
    } catch (err) {
      console.error("Error adding expense:", err);
      Swal.fire("Error", err.message || "Failed to add expense", "error");
    } finally {
      setExpActionLoading(false);
    }
  };

  const handleDeleteExpense = async (expenseId) => {
    const res = await Swal.fire({
      title: "Delete Expense?",
      text: "This expense deduction will be removed and added back to the employee's salary.",
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#d33",
      cancelButtonColor: "#3085d6",
      confirmButtonText: "Yes, delete",
    });
    if (!res.isConfirmed) return;

    try {
      const { error } = await supabase
        .from("expenses")
        .delete()
        .eq("id", expenseId);
      if (error) throw error;

      const currentEntries = selectedExpensesRecord.expensesEntries || [];
      const targetEntry = currentEntries.find((e) => e.id === expenseId);
      const deductedAmt = Number(targetEntry?.amount || 0);
      const updatedEntries = currentEntries.filter((e) => e.id !== expenseId);
      const updatedTotalExpenses = Math.round(updatedEntries.reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100;
      const baseGross = Number(selectedExpensesRecord.payroll?.gross || 0);
      const newTotalDeductions = Math.max(0, Math.round(((selectedExpensesRecord.payroll?.totalDeductions || 0) - deductedAmt) * 100) / 100);
      const newNet = Math.max(0, Math.round((baseGross - newTotalDeductions) * 100) / 100);

      const updatedRecord = {
        ...selectedExpensesRecord,
        expenses: updatedTotalExpenses,
        expensesEntries: updatedEntries,
        payroll: {
          ...selectedExpensesRecord.payroll,
          expenses: updatedTotalExpenses,
          expensesEntries: updatedEntries,
          totalDeductions: newTotalDeductions,
          net: newNet,
        },
      };
      setSelectedExpensesRecord(updatedRecord);

      const delPeriodKey = selectedExpensesRecord.period;
      if (delPeriodKey) {
        const cachedDel = periodCacheRef.current.get(delPeriodKey);
        if (cachedDel) {
          const nextExpenses = (cachedDel.expenses || []).filter((e) => e.id !== expenseId);
          periodCacheRef.current.set(delPeriodKey, { ...cachedDel, expenses: nextExpenses });
          setRawExpenses(nextExpenses);
        }
      }

      setPayrollPeriods((prev) =>
        prev.map((item) => {
          if (
            item.person?.id === selectedExpensesRecord.person?.id &&
            item.period === selectedExpensesRecord.period
          ) {
            return updatedRecord;
          }
          return item;
        })
      );

      Swal.fire({
        icon: "success",
        title: "Deleted",
        text: "Expense removed successfully.",
        timer: 1500,
        showConfirmButton: false,
      });
    } catch (err) {
      console.error("Error deleting expense:", err);
      Swal.fire("Error", "Failed to delete expense", "error");
    }
  };

  // OPEN PAYSLIP for a period
  const handleShowPayslip = (payrollPeriod) => {
    const { person, payroll, attendance, period } = payrollPeriod;
    const detailedAttendance = getDetailedAttendance(
      attendance,
      person.id,
      settings,
      deptRates,
      person,
    );
    const personAllAttendance = (rawAttendanceRef.current || []).filter(
      (a) => String(a.person_id) === String(person.id),
    );
    setSelected({
      person,
      payslip: payroll,
      detailedAttendance,
      period,
      allAttendance: personAllAttendance,
      approvedLeaves: payrollPeriod.approvedLeaves || [],
      leaveSummary: payrollPeriod.leaveSummary || null,
    });
    setShowPayslip(true);
  };



  const handleOtApprovalChange = async ({ date, status, recordIds, personId }) => {
    const idSet = new Set((recordIds || []).map((id) => String(id)));
    const matchRow = (row) => {
      if (idSet.size > 0 && idSet.has(String(row.id))) return true;
      if (
        personId &&
        String(row.person_id) === String(personId) &&
        date &&
        (String(row.device_time || "").startsWith(String(date)) ||
          String(row.attendance_work_date || "").startsWith(String(date)))
      ) {
        return true;
      }
      return false;
    };
    const baseAtt =
      rawAttendanceRef.current && rawAttendanceRef.current.length > 0
        ? rawAttendanceRef.current
        : rawAttendance || [];
    const updatedAtt = baseAtt.map((row) =>
      matchRow(row) ? { ...row, ot_status: status } : row
    );
    rawAttendanceRef.current = updatedAtt;
    setRawAttendance(updatedAtt);

    if (startDate && endDate) {
      const pKey = `${startDate}_to_${endDate}`;
      const cached = periodCacheRef.current.get(pKey);
      if (cached) {
        periodCacheRef.current.set(pKey, { ...cached, attendance: updatedAtt });
      }
    }

    // Immediately update payrollPeriods.attendance & selected.detailedAttendance so closing/reopening the modal never loses status
    setPayrollPeriods((prev) =>
      (prev || []).map((item) => {
        if (personId && String(item.person?.id) !== String(personId)) return item;
        const itemAtt = (item.attendance || []).map((row) =>
          matchRow(row) ? { ...row, ot_status: status } : row
        );
        return { ...item, attendance: itemAtt };
      })
    );
    setSelected((prev) => {
      if (!prev || (personId && String(prev.person?.id) !== String(personId))) {
        return prev;
      }
      const nextDetailed = (prev.detailedAttendance || []).map((rec) =>
        date && String(rec.date || "").slice(0, 10) === String(date).slice(0, 10)
          ? { ...rec, otApprovalStatus: status }
          : rec
      );
      return { ...prev, detailedAttendance: nextDetailed };
    });

    const seq = ++otCalcSeqRef.current;
    if (startDate && endDate) {
      try {
        const computed = await computePayrollForPeriod(
          startDate,
          endDate,
          updatedAtt,
          rawPersons,
          rawDeptRates,
          rawSettings,
          rawPayrollDb,
          rawHolidays,
          rawExpenses,
          false,
          rawApprovedLeaves,
        );
        if (seq !== otCalcSeqRef.current) return;
        setPayrollPeriods(computed);
        if (personId) {
          const updatedEntry = computed.find(
            (item) => String(item.person?.id) === String(personId),
          );
          if (updatedEntry) {
            const updatedDetailed = getDetailedAttendance(
              updatedEntry.attendance,
              updatedEntry.person.id,
              rawSettings,
              rawDeptRates,
              updatedEntry.person,
            );
            setSelected((prev) =>
              prev && String(prev.person?.id) === String(personId)
                ? {
                    ...prev,
                    payslip: updatedEntry.payroll,
                    detailedAttendance: updatedDetailed,
                  }
                : prev,
            );
          }
        }
      } catch (err) {
        console.error("Error updating payroll after OT approval change:", err);
      }
    }
  };

  // Toggle Waive Early-In (3AM-7AM arrival OT) for an employee in a period
  const handleToggleWaiveEarlyIn = async (payrollPeriod) => {
    if (!payrollPeriod || !payrollPeriod.person) return;
    const { person, period, payroll } = payrollPeriod;
    const currentWaived = Boolean(payroll.isEarlyInWaived || payroll.waive_early_in);
    const newWaived = !currentWaived;
    const earlyInPay = Number(payroll.earlyInPay || 0);
    const earlyInHours = Number(payroll.earlyInHours || 0);
    const sign = newWaived ? -1 : 1;
    const round2 = (n) => Math.round(n * 100) / 100;

    const newGross = Math.max(0, round2(Number(payroll.gross || 0) + sign * earlyInPay));
    const newOtPay = Math.max(0, round2(Number(payroll.otPay || 0) + sign * earlyInPay));
    const newOtHours = Math.max(0, round2(Number(payroll.otHours || 0) + sign * earlyInHours));
    const newNet = Math.max(0, round2(newGross - Number(payroll.totalDeductions || 0)));

    try {
      const match = payrollPeriods.find(
        (p) => p.person?.id === person.id && p.period === period,
      );
      const targetId = match?.dbId;
      if (targetId) {
        await supabase
          .from("payroll_periods")
          .update({ waive_early_in: newWaived ? 1 : 0, gross: newGross, net: newNet })
          .eq("id", targetId);
      } else {
        await supabase.from("payroll_periods").upsert(
          [
            {
              id: generateUUID(),
              person_id: person.id,
              period,
              waive_early_in: newWaived ? 1 : 0,
              gross: newGross,
              net: newNet,
              total_late_deduction: payroll.totalLateDeduction || 0,
              total_deductions: payroll.totalDeductions || 0,
              days_present: payroll.daysPresent || 0,
              daily_rate: Number(payroll.dailyRate || 0),
              late_penalty: Number(person.late_penalty || 0),
              late_count: payroll.lateCount || 0,
              released: false,
            },
          ],
          { onConflict: ["person_id", "period"] },
        );
      }

      setRawPayrollDb((prev) => {
        const next = (prev || []).map((row) =>
          String(row.person_id) === String(person.id) && row.period === period
            ? { ...row, waive_early_in: newWaived ? 1 : 0, gross: newGross, net: newNet }
            : row,
        );
        const cached = periodCacheRef.current.get(period);
        if (cached) {
          periodCacheRef.current.set(period, { ...cached, payrollPeriodsDb: next });
        }
        return next;
      });

      const updatedPayroll = {
        ...payroll,
        isEarlyInWaived: newWaived,
        waive_early_in: newWaived ? 1 : 0,
        otPay: newOtPay,
        otHours: newOtHours,
        gross: newGross,
        net: newNet,
      };

      setPayrollPeriods((prev) =>
        prev.map((item) =>
          item.person?.id === person.id && item.period === period
            ? { ...item, payroll: updatedPayroll }
            : item,
        ),
      );

      setSelected((prev) =>
        prev && prev.person?.id === person.id && prev.period === period
          ? { ...prev, payslip: updatedPayroll }
          : prev,
      );
    } catch (err) {
      console.error("Error toggling waive early-in:", err);
      Swal.fire("Error", "Failed to update early-in overtime policy.", "error");
    }
  };

  // Toggle Waive Overtime (past 5PM OT) for an employee in a period
  const handleToggleWaiveOvertime = async (payrollPeriod) => {
    if (!payrollPeriod || !payrollPeriod.person) return;
    const { person, period, payroll } = payrollPeriod;
    const currentWaived = Boolean(payroll.isOvertimeWaived || payroll.waive_overtime);
    const newWaived = !currentWaived;
    const afterOtPay = Number(payroll.afterOtPay || 0);
    const nsdPay = Number(payroll.nsdPay || 0);
    const totalAfterPay = Math.round((afterOtPay + nsdPay) * 100) / 100;
    const afterOtHours = Number(payroll.afterOtHours || 0);
    const sign = newWaived ? -1 : 1;
    const round2 = (n) => Math.round(n * 100) / 100;

    const newGross = Math.max(0, round2(Number(payroll.gross || 0) + sign * totalAfterPay));
    const newOtPay = Math.max(0, round2(Number(payroll.otPay || 0) + sign * totalAfterPay));
    const newOtHours = Math.max(0, round2(Number(payroll.otHours || 0) + sign * afterOtHours));
    const newNet = Math.max(0, round2(newGross - Number(payroll.totalDeductions || 0)));

    try {
      const match = payrollPeriods.find(
        (p) => p.person?.id === person.id && p.period === period,
      );
      const targetId = match?.dbId;
      if (targetId) {
        await supabase
          .from("payroll_periods")
          .update({ waive_overtime: newWaived ? 1 : 0, gross: newGross, net: newNet })
          .eq("id", targetId);
      } else {
        await supabase.from("payroll_periods").upsert(
          [
            {
              id: generateUUID(),
              person_id: person.id,
              period,
              waive_overtime: newWaived ? 1 : 0,
              gross: newGross,
              net: newNet,
              total_late_deduction: payroll.totalLateDeduction || 0,
              total_deductions: payroll.totalDeductions || 0,
              days_present: payroll.daysPresent || 0,
              daily_rate: Number(payroll.dailyRate || 0),
              late_penalty: Number(person.late_penalty || 0),
              late_count: payroll.lateCount || 0,
              released: false,
            },
          ],
          { onConflict: ["person_id", "period"] },
        );
      }

      setRawPayrollDb((prev) => {
        const next = (prev || []).map((row) =>
          String(row.person_id) === String(person.id) && row.period === period
            ? { ...row, waive_overtime: newWaived ? 1 : 0, gross: newGross, net: newNet }
            : row,
        );
        const cached = periodCacheRef.current.get(period);
        if (cached) {
          periodCacheRef.current.set(period, { ...cached, payrollPeriodsDb: next });
        }
        return next;
      });

      const updatedPayroll = {
        ...payroll,
        isOvertimeWaived: newWaived,
        waive_overtime: newWaived ? 1 : 0,
        otPay: newOtPay,
        otHours: newOtHours,
        gross: newGross,
        net: newNet,
      };

      setPayrollPeriods((prev) =>
        prev.map((item) =>
          item.person?.id === person.id && item.period === period
            ? { ...item, payroll: updatedPayroll }
            : item,
        ),
      );

      setSelected((prev) =>
        prev && prev.person?.id === person.id && prev.period === period
          ? { ...prev, payslip: updatedPayroll }
          : prev,
      );
    } catch (err) {
      console.error("Error toggling waive overtime:", err);
      Swal.fire("Error", "Failed to update overtime policy.", "error");
    }
  };

  const handleClosePayslip = () => {
    setShowPayslip(false);
    setSelected(null);
  };

  const handlePrintPayslip = () => {
    if (!selected) return;

    const printWindow = window.open("", "_blank");

    printWindow.document.write(
      document.querySelector(".payslip-container")?.outerHTML || "",
    );

    printWindow.document.close();
    printWindow.print();
  };

  // Generate one combined PDF containing payslips for all payroll records
  const handleGenerateAllPayslipPdf = async () => {
    if (!payrollPeriods.length) {
      Swal.fire(
        "No payroll records",
        "There are no payroll records to generate.",
        "info",
      );
      return;
    }

    const pdfParamsList = [];
    const activePeriodKey =
      startDate && endDate
        ? `${startDate}_to_${endDate}`
        : (payrollPeriods[0]?.period || "");
    const [activeStart, activeEnd] = activePeriodKey ? activePeriodKey.split("_to_") : ["", ""];

    // Fetch cash advances for the entire cutoff period ONCE (instead of N queries inside loop)
    const cashAdvancesByPerson = new Map();
    if (activeStart && activeEnd) {
      try {
        const { data: periodCaData, error: caErr } = await supabase
          .from("cash_advances")
          .select("id, person_id, amount, created_at, note")
          .gte("created_at", activeStart)
          .lte("created_at", activeEnd)
          .order("created_at", { ascending: true });
        if (!caErr && Array.isArray(periodCaData)) {
          periodCaData.forEach((row) => {
            const key = String(row.person_id);
            if (!cashAdvancesByPerson.has(key)) cashAdvancesByPerson.set(key, []);
            cashAdvancesByPerson.get(key).push(row);
          });
        }
      } catch (err) {
        console.error("Error fetching period cash advances for bulk PDF:", err);
      }
    }

    for (const periodEntry of payrollPeriods) {
      try {
        const { person, payroll, attendance, period } = periodEntry;
        if (!person || !payroll) continue;

        const detailedAttendance = getDetailedAttendance(
          attendance,
          person.id,
          settings,
        );

        const formatYMD = (val) => {
          if (!val) return "";
          if (typeof val === "string") {
            const trimmed = val.trim();
            const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
            if (m) return `${m[1]}-${m[2]}-${m[3]}`;
            const slash = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
            if (slash) {
              return `${slash[3]}-${slash[1].padStart(2, "0")}-${slash[2].padStart(2, "0")}`;
            }
          }
          try {
            const d = val instanceof Date ? val : new Date(val);
            if (!isNaN(d.getTime())) {
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            }
          } catch (e) {}
          return "";
        };

        let absentDates = [];
        if (period) {
          let startDate = null;
          let endDate = null;
          if (typeof period === "string" && period.includes("_to_")) {
            const [start, end] = period.split("_to_");
            startDate = new Date(start);
            endDate = new Date(end);
          } else if (typeof period === "string") {
            const matches = Array.from(period.matchAll(/(\d{4}[-/]\d{2}[-/]\d{2})/g)).map((m) => m[1]);
            if (matches.length >= 2) {
              startDate = new Date(matches[0]);
              endDate = new Date(matches[1]);
            }
          }

          const todayStr = formatYMD(new Date());

          if (startDate && endDate && !isNaN(startDate.getTime()) && !isNaN(endDate.getTime())) {
            const allDates = [];
            for (
              let d = new Date(startDate);
              d <= endDate;
              d.setDate(d.getDate() + 1)
            ) {
              if (d.getDay() !== 0 && d.getDay() !== 6) {
                const ds = formatYMD(d);
                if (ds) allDates.push(ds);
              }
            }

            const attendedDates = detailedAttendance.map((a) => formatYMD(a.date || a.device_time)).filter(Boolean);
            const leaveByDateForPdf = periodEntry.leaveSummary?.leaveByDate || {};

            absentDates = allDates.filter(
              (dateStr) =>
                dateStr < todayStr &&
                !attendedDates.includes(dateStr) &&
                !(leaveByDateForPdf[dateStr]?.dayFraction >= 1),
            );
          }
        }
        const absentCount = absentDates.length;

        let holidayDetails = [];
        try {
          if (person && period) {
            const [start, end] = period.split("_to_");
            const personDept = String(person.department || "").toLowerCase().trim();
            holidayDetails = (rawHolidays || []).filter((h) => {
              const hd = formatYMD(h.date || h.holiday_date);
              if (!hd || hd < start || hd > end) return false;
              const hDept = String(h.department || "").toLowerCase().trim();
              return !hDept || hDept === personDept;
            });
          }
        } catch (err) {
          console.error("Error resolving holidays for bulk PDF:", err);
          holidayDetails = [];
        }

        const deptRate =
          deptRates.find(
            (d) =>
              (d.department || "").toLowerCase().trim() ===
              (person.department || "").toLowerCase().trim(),
          ) || {};

        const deptHolidayRates = {
          regular:
            Number(deptRate.regular_holiday_rate) ||
            Number(deptRate.holiday_rate) ||
            100,
          special: Number(deptRate.special_holiday_rate) || 30,
        };

        let holidayPayDetails = [];
        let totalHolidayPay = 0;
        if (holidayDetails.length > 0) {
          const personAllAttendance = (rawAttendanceRef.current || []).filter(
            (a) => String(a.person_id) === String(person.id),
          );
          holidayPayDetails = holidayDetails
            .map((h) => {
              if (
                !hasHolidayPayEligibility(
                  detailedAttendance || [],
                  h.date || h.holiday_date,
                  personAllAttendance,
                  holidayDetails,
                )
              ) {
                return null;
              }
              let ratePercent = 0;
              const hType = String(h.type || "regular").toLowerCase().trim();
              if (hType === "regular") {
                ratePercent = deptHolidayRates.regular;
              } else if (hType === "special") {
                ratePercent = deptHolidayRates.special;
              }
              if (!ratePercent) return null;
              const amount =
                Math.round(((payroll.dailyRate * ratePercent) / 100) * 100) /
                100;
              totalHolidayPay =
                Math.round((totalHolidayPay + amount) * 100) / 100;
              return {
                date: h.date,
                type: hType,
                description: h.description || h.name || "",
                rate: payroll.dailyRate,
                amount,
                ratePercent,
              };
            })
            .filter(Boolean);
        }

        // Reuse batch-fetched cash advance entries for this person within the period
        const cashAdvanceEntries = cashAdvancesByPerson.get(String(person.id)) || [];
        const cashAdvanceTotalInPeriod = cashAdvanceEntries.reduce(
          (s, r) => s + Number(r.amount || 0),
          0,
        );

        const deductions = [
          { label: "SSS", value: person.sss ? Number(payroll.sss) : 0 },
          {
            label: "Pag-ibig",
            value: person.pag_ibig ? Number(payroll.pag_ibig) : 0,
          },
          {
            label: "PhilHealth",
            value: person.philhealth ? Number(payroll.philhealth) : 0,
          },
          {
            label: "Cash Advance",
            value: Number(cashAdvanceTotalInPeriod || 0),
          },
        ];

        const allLateItemsForPdf = (detailedAttendance || []).flatMap(
          (rec) => (Array.isArray(rec?.lateDetails) ? rec.lateDetails : []),
        );
        const lateDeduction = Number(
          payroll.totalLateDeduction ??
            calculateTieredLateDeduction(
              allLateItemsForPdf,
              Number(payroll.dailyRate || 0),
              Number(person.late_penalty || 0),
              payroll.settings || settings || {},
            ).totalLateDeduction ??
            0,
        );
        const totalDeductions =
          lateDeduction + deductions.reduce((acc, d) => acc + d.value, 0);

        // compute total OT hours (decimal) for this period to include in PDF
        let totalOtMinutes = 0;
        try {
          const sched = payroll && payroll.settings ? payroll.settings : {};
          const isPdfUtility = String(person?.department || "").trim().toLowerCase() === "utility";
          const schedMorningStart = isPdfUtility ? "07:00" : (sched.morning_start || "08:00");
          const schedAfternoonEnd = isPdfUtility ? "17:00" : (sched.afternoon_end || "17:00");
          const schedAfternoonGrace = Number.isFinite(
            Number(sched.afternoon_grace_minutes),
          )
            ? Number(sched.afternoon_grace_minutes)
            : 0;
          (detailedAttendance || []).forEach((rec) => { if (rec.otApprovalStatus !== "approved") return;
            try {
              const mIn =
                (rec.morningIn || rec.attendanceIn) &&
                String(rec.morningIn || rec.attendanceIn).trim();
              const aOut =
                (rec.afternoonOut || rec.attendanceOut) &&
                String(rec.afternoonOut || rec.attendanceOut).trim();
              // parse time HH:MM (including AM/PM) into minutes
              const parseT = (t) => {
                if (!t) return null;
                const mm = String(t)
                  .trim()
                  .match(/^(\d{1,2}):(\d{2})(?:\s*([APap][Mm]))?/);
                if (!mm) return null;
                let hour = Number(mm[1]);
                const minute = Number(mm[2]);
                const ampm = mm[3];
                if (ampm) {
                  if (/pm/i.test(ampm) && hour < 12) hour += 12;
                  if (/am/i.test(ampm) && hour === 12) hour = 0;
                }
                return hour * 60 + minute;
              };
              const mInMin = parseT(mIn);
              const aOutMin = parseT(aOut);
              const mStartMin = parseT(schedMorningStart) || 480;
              const aEndMin = parseT(schedAfternoonEnd);

              // Early-in computation: 03:00 AM - 07:00 AM for standard departments; UTILITY excludes 07:00-08:00 on-time window
              if (
                typeof mInMin === "number" &&
                mInMin >= 3 * 60 &&
                (isPdfUtility ? mInMin < mStartMin - 30 : (mInMin <= 7 * 60 && mInMin < mStartMin))
              ) {
                totalOtMinutes += mStartMin - mInMin;
              }
              if (
                typeof aOutMin === "number" &&
                typeof aEndMin === "number"
              ) {
                const effectiveAOutMin = aOutMin < 3 * 60 ? aOutMin + 24 * 60 : aOutMin;
                if (effectiveAOutMin >= 17 * 60 + 31 && effectiveAOutMin > aEndMin) {
                  const otM = effectiveAOutMin - aEndMin;
                  if (otM > schedAfternoonGrace) totalOtMinutes += otM;
                }
              }
            } catch (e) {}
          });
        } catch (e) {}
        const totalOtHours =
          typeof payroll?.otHours === "number"
            ? payroll.otHours
            : Math.round((totalOtMinutes / 60) * 100) / 100;

        pdfParamsList.push({
          payroll,
          person,
          period,
          holidayPayDetails,
          totalHolidayPay,
          absentCount,
          lateDeduction,
          totalDeductions,
          cashAdvanceEntries,
          cashAdvanceTotalInPeriod,
          expensesEntries: periodEntry.expensesEntries || [],
          expensesTotalInPeriod: periodEntry.expenses || payroll.expenses || 0,
          otHours: totalOtHours,
          approvedLeaveDays: periodEntry.leaveSummary?.paidLeaveDays || 0,
          unpaidLeaveDays: periodEntry.leaveSummary?.unpaidLeaveDays || 0,
        });
      } catch (err) {
        console.error(
          "Failed to prepare payslip PDF data for",
          periodEntry.person?.name,
          err,
        );
      }
    }

    if (!pdfParamsList.length) {
      Swal.fire(
        "No data",
        "Could not prepare any payslip data for PDF.",
        "warning",
      );
      return;
    }

    const currentPeriodStr =
      startDate && endDate
        ? `${startDate}_to_${endDate}`
        : (payrollPeriods[0]?.period || "");
    try {
      await generateAllPayslipsPdf(pdfParamsList, currentPeriodStr);
      Swal.fire(
        "PDF generated",
        `A combined PDF with all payslips for ${formatPeriod(currentPeriodStr) || "the active period"} has been downloaded.`,
        "success",
      );
    } catch (err) {
      console.error("Failed to generate combined payslips PDF:", err);
      const staleChunk =
        Boolean(err?.isChunkLoadError) ||
        (typeof isChunkLoadError === "function" && isChunkLoadError(err));
      if (staleChunk) {
        const res = await Swal.fire({
          icon: "info",
          title: "App Update Required",
          text: "Your browser has cached files from an older deployment. Reload to clear the stale cache and download the PDF.",
          showCancelButton: true,
          confirmButtonText: "Reload & Update",
          confirmButtonColor: "#237227",
        });
        if (res.isConfirmed) {
          await clearAppCachesAndReload();
        }
      } else {
        Swal.fire({
          icon: "error",
          title: "PDF Download Failed",
          text: err?.message || "Unable to generate the combined payslips PDF. Please try again.",
          confirmButtonColor: "#237227",
        });
      }
    }
  };

  const handleExportPayslipExcel = () => {
    const listToExport = filteredPayrollPeriods.length ? filteredPayrollPeriods : payrollPeriods;
    if (!listToExport || !listToExport.length) return;
    const currentPeriodStr =
      startDate && endDate
        ? `${startDate}_to_${endDate}`
        : (listToExport[0]?.period || "");

    const exportData = listToExport.map((p) => {
      const { person, payroll } = p;
      return {
        "Person ID": person.id || "",
        "Employee Name": person.name || "",
        Department: person.department || "",
        "Daily Rate (₱)": person.daily_rate ?? 0,
        "Late Penalty (₱)": person.late_penalty ?? 0,
        "Days Present": payroll.daysPresent ?? 0,
        "Approved Leave (Days)": p.leaveSummary?.totalLeaveDays ?? 0,
        "Absent Count": p.absentCount ?? 0,
        "Late Count": payroll.lateCount ?? 0,
        "Gross Pay (₱)": payroll.gross ?? 0,
        "Late Deduction (₱)": payroll.totalLateDeduction ?? 0,
        "Expenses (₱)": p.expenses ?? payroll.expenses ?? 0,
        "SSS (Employee) (₱)": payroll.sss ?? 0,
        "Pag-ibig (Employee) (₱)": payroll.pag_ibig ?? 0,
        "PhilHealth (Employee) (₱)": payroll.philhealth ?? 0,
        "Total Deductions (₱)": payroll.totalDeductions ?? 0,
        "Net Pay (₱)": payroll.net ?? 0,
        "SSS (Employer) (₱)": payroll.sss_employer ?? 0,
        "Pag-ibig (Employer) (₱)": payroll.pag_ibig_employer ?? 0,
        "PhilHealth (Employer) (₱)": payroll.philhealth_employer ?? 0,
        "Total Employer Share (₱)": payroll.totalEmployerShare ?? 0,
        "Total Company Cost (₱)": (Number(payroll.gross || 0) + Number(payroll.totalEmployerShare || 0)),
      };
    });
    if (exportData.length === 0) return;
    const ws = XLSX.utils.json_to_sheet(exportData);

    const colWidths = Object.keys(exportData[0]).map((key) => {
      let maxLen = key ? String(key).length : 10;
      exportData.forEach((row) => {
        const val = row[key];
        if (val !== undefined && val !== null) {
          const len = String(val).length;
          if (len > maxLen) maxLen = len;
        }
      });
      return { wch: Math.max(maxLen + 4, 14) };
    });
    ws["!cols"] = colWidths;
    if (ws["!ref"]) ws["!autofilter"] = { ref: ws["!ref"] };

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Payroll Summary");
    const filename = currentPeriodStr
      ? `payroll_summary_${String(currentPeriodStr).replace(/[^\w-]/g, "_")}.xlsx`
      : "payroll_summary.xlsx";
    XLSX.writeFile(wb, filename);
  };

  // Compute filtered and sorted payroll periods for display
  const filteredPayrollPeriods = (payrollPeriods || [])
    .filter((entry) => {
      if (!entry) return false;
      const { person } = entry;
      if (!person) return false;
      // Department filter
      if (departmentFilter && (person.department || "") !== departmentFilter)
        return false;
      // Search (by name or id)
      if (search && search.trim()) {
        const q = search.trim().toLowerCase();
        const idMatch = String(person.id || "")
          .toLowerCase()
          .includes(q);
        const nameMatch = (person.name || "").toLowerCase().includes(q);
        return idMatch || nameMatch;
      }
      return true;
    })
    .sort((a, b) => {
      const nameA = (a.person?.name || "").toLowerCase();
      const nameB = (b.person?.name || "").toLowerCase();
      if (nameA < nameB) return sortOrder === "asc" ? -1 : 1;
      if (nameA > nameB) return sortOrder === "asc" ? 1 : -1;
      // fallback to id
      const idA = String(a.person?.id || "");
      const idB = String(b.person?.id || "");
      return sortOrder === "asc"
        ? idA.localeCompare(idB)
        : idB.localeCompare(idA);
    });

  // Summary calculations across current filtered records
  const totalEmployeesCount = filteredPayrollPeriods.length;
  const totalNetPayout = filteredPayrollPeriods.reduce((acc, p) => acc + Number(p.payroll?.net || 0), 0);
  const totalEmployerShare = filteredPayrollPeriods.reduce((acc, p) => acc + Number(p.payroll?.totalEmployerShare || 0), 0);
  const totalGrossPay = filteredPayrollPeriods.reduce((acc, p) => acc + Number(p.payroll?.gross || 0), 0);
  const totalCompanyCost = totalGrossPay + totalEmployerShare;

  // Pagination logic
  const activeRecords = filteredPayrollPeriods;
  const totalRecords = activeRecords.length;
  const totalPages = Math.ceil(totalRecords / itemsPerPage) || 1;
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentRecords = activeRecords.slice(startIndex, startIndex + itemsPerPage);

  return (
    <div className="payroll-page-container mx-auto pt-0 pb-6 px-0 max-w-full bg-white min-h-screen text-gray-800 font-sans">
      <style>{`
        .payroll-page-container button,
        .payroll-page-container button:hover,
        .payroll-page-container button:focus,
        .payroll-page-container button:active,
        .payroll-page-container svg,
        .payroll-page-container span,
        .payroll-page-container * {
          transform: none !important;
        }
        .payroll-page-container button:hover {
          box-shadow: none !important;
        }
        .payroll-page-container input:focus,
        .payroll-page-container select:focus {
          border-color: #dce3dd !important;
          outline: none !important;
          box-shadow: none !important;
        }
        .payroll-page-container button:focus,
        .payroll-page-container button:focus-visible,
        .payroll-page-container *:focus {
          outline: none !important;
          box-shadow: none !important;
        }
      `}</style>
      <div className="mb-6 flex flex-col items-start gap-1.5">
        <h1 className="text-[2.5rem] font-extrabold m-0 tracking-[-0.02em] inline-block">
          <span className="text-[#2c382d]">Payroll </span>
          <span className="text-[#237227]">Summary</span>
        </h1>
      </div>

      {/* Unified Payroll Cutoff Period Selector */}
      <div className="bg-white p-5 rounded-2xl border border-[#edf2ee] shadow-[0_2px_8px_rgba(0,0,0,0.04)] mb-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#237227]/10 flex items-center justify-center text-[#237227] shrink-0">
              <FiCalendar size={20} />
            </div>
            <div>
              <h2 className="text-base font-bold text-gray-800 m-0">Payroll Cutoff Period</h2>
              <p className="text-xs text-gray-500 m-0 mt-0.5">
                Set cutoff period for all employees. Attendance, overtime, and payslips will adjust automatically.
              </p>
            </div>
          </div>
        </div>

        {/* Date Inputs, Recalculate button & Cutoff Preset Dropdown */}
        <div className="mt-4 pt-3.5 border-t border-gray-100 flex flex-col items-start gap-3">
          <div className="flex flex-wrap items-center gap-3" ref={datePickerContainerRef}>
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold uppercase text-gray-600 tracking-wider">From:</label>
              <div className="relative">
                <button
                  type="button"
                  onClick={() =>
                    setOpenPickers((prev) => ({ from: !prev.from, to: false }))
                  }
                  className="w-[170px] py-1.5 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800 outline-none hover:border-[#237227] flex items-center justify-between cursor-pointer font-normal"
                >
                  <span>{formatDisplayDate(startDate)}</span>
                  <FiCalendar className="text-gray-600 shrink-0" size={15} />
                </button>
                {openPickers.from && (
                  <InlineCalendarPopup
                    value={startDate}
                    viewDate={fromViewDate}
                    onViewDateChange={setFromViewDate}
                    onSelectDate={(dateStr) => {
                      setStartDate(dateStr);
                      const parsed = parseYmdParts(dateStr);
                      if (parsed) {
                        const pad = (n) => String(n).padStart(2, "0");
                        const lastDay = new Date(parsed.year, parsed.month + 1, 0).getDate();
                        setToViewDate(new Date(parsed.year, parsed.month, 1));
                        const endParsed = parseYmdParts(endDate);
                        if (parsed.day === 16) {
                          setEndDate(`${parsed.year}-${pad(parsed.month + 1)}-${pad(lastDay)}`);
                        } else if (parsed.day === 1 && endParsed && endParsed.day === 15) {
                          setEndDate(`${parsed.year}-${pad(parsed.month + 1)}-15`);
                        } else if (
                          endParsed &&
                          (endParsed.day >= 28 ||
                            endParsed.month !== parsed.month ||
                            endParsed.year !== parsed.year)
                        ) {
                          const clampedDay =
                            endParsed.day >= 28 ? lastDay : Math.min(endParsed.day, lastDay);
                          setEndDate(`${parsed.year}-${pad(parsed.month + 1)}-${pad(clampedDay)}`);
                        }
                      }
                      setOpenPickers({ from: false, to: true });
                    }}
                    onClear={() => setStartDate("")}
                    onToday={(todayStr, now) => {
                      setStartDate(todayStr);
                      setFromViewDate(new Date(now.getFullYear(), now.getMonth(), 1));
                      setToViewDate(new Date(now.getFullYear(), now.getMonth(), 1));
                      setOpenPickers({ from: false, to: true });
                    }}
                  />
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold uppercase text-gray-600 tracking-wider">To:</label>
              <div className="relative">
                <button
                  type="button"
                  onClick={() =>
                    setOpenPickers((prev) => ({ from: false, to: !prev.to }))
                  }
                  className="w-[170px] py-1.5 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800 outline-none hover:border-[#237227] flex items-center justify-between cursor-pointer font-normal"
                >
                  <span>{formatDisplayDate(endDate)}</span>
                  <FiCalendar className="text-gray-600 shrink-0" size={15} />
                </button>
                {openPickers.to && (
                  <InlineCalendarPopup
                    value={endDate}
                    viewDate={toViewDate}
                    onViewDateChange={setToViewDate}
                    onSelectDate={(dateStr) => {
                      setEndDate(dateStr);
                      setOpenPickers({ from: false, to: false });
                    }}
                    onClear={() => setEndDate("")}
                    onToday={(todayStr, now) => {
                      setEndDate(todayStr);
                      setToViewDate(new Date(now.getFullYear(), now.getMonth(), 1));
                      setOpenPickers({ from: false, to: false });
                    }}
                  />
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={handleApplyPeriod}
              disabled={isRecalculating || !startDate || !endDate}
              className="inline-flex items-center gap-1.5 py-1.5 px-4 rounded-lg text-sm font-semibold bg-[#237227] text-white border-none cursor-pointer hover:bg-[#1e6121] disabled:opacity-50 transition-all shadow-[0_1px_4px_rgba(35,114,39,0.2)]"
            >
              <FiRefreshCw className={isRecalculating ? "animate-spin" : ""} size={14} />
              {isRecalculating ? "Calculating..." : "Apply Period"}
            </button>

            {/* Quick Cutoff Preset Dropdown on the right side of Apply Period */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handlePrevPeriod}
                title="Previous Period"
                className="p-2 rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 cursor-pointer text-xs font-semibold inline-flex items-center transition-colors"
              >
                <FiChevronLeft size={16} />
              </button>
              <select
                value={
                  isPresetActive("1-15")
                    ? "1-15"
                    : isPresetActive("16-30")
                      ? "16-30"
                      : isPresetActive("16-31")
                        ? "16-31"
                        : isPresetActive("month")
                          ? "month"
                          : "custom"
                }
                onChange={(e) => {
                  if (e.target.value !== "custom") {
                    handlePresetCutoff(e.target.value);
                  }
                }}
                aria-label="Select cutoff preset"
                className="py-1.5 px-3 text-sm rounded-lg border border-gray-300 bg-white text-gray-800 font-semibold cursor-pointer outline-none focus:border-[#237227]"
              >
                <option value="1-15">1st – 15th</option>
                <option value="16-30">16th – 30th</option>
                <option value="16-31">16th – 31st</option>
                <option value="month">Full Month (1st – {getOrdinalDay(activeMonthLastDay)})</option>
                {!isPresetActive("1-15") &&
                  !isPresetActive("16-30") &&
                  !isPresetActive("16-31") &&
                  !isPresetActive("month") && (
                    <option value="custom">Custom Range</option>
                  )}
              </select>
              <button
                type="button"
                onClick={handleNextPeriod}
                title="Next Period"
                className="p-2 rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 cursor-pointer text-xs font-semibold inline-flex items-center transition-colors"
              >
                <FiChevronRight size={16} />
              </button>
            </div>
          </div>

          {/* Active Period Display Badge below the controls */}
          <div className="bg-[#237227]/10 text-[#237227] px-3.5 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5">
            <FiCheckCircle size={14} />
            <span>Active Period: {formatPeriod(`${startDate}_to_${endDate}`)}</span>
          </div>
        </div>
      </div>

      {/* Unapproved Auto-Detected PH Holiday Reminder Banner */}
      {unapprovedCutoffHolidays.length > 0 && (
        <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <FiAlertTriangle className="text-amber-600 text-xl shrink-0 mt-0.5" />
            <div>
              <div className="text-sm font-bold text-amber-900">
                {unapprovedCutoffHolidays.length} Auto-Detected PH Holiday
                {unapprovedCutoffHolidays.length > 1 ? "s" : ""} Pending Approval in This Cutoff
              </div>
              <div className="text-xs text-amber-800 mt-1 flex flex-wrap gap-1.5">
                {unapprovedCutoffHolidays.map((h) => (
                  <span
                    key={h.date}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-amber-200 font-semibold"
                  >
                    {h.date}: {h.name} ({h.type === "regular" ? "Regular" : "Special"}
                    {h.isRestDay ? " · Rest Day" : ""})
                  </span>
                ))}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              const firstMonth = unapprovedCutoffHolidays[0]?.date?.slice(0, 7) || "";
              navigate(
                `/admin/settings?tab=holidays${firstMonth ? `&month=${encodeURIComponent(firstMonth)}` : ""}`
              );
            }}
            className="px-4 py-2 rounded-lg bg-[#237227] text-white text-xs font-semibold border-none cursor-pointer shrink-0 self-start sm:self-center"
          >
            Review &amp; Approve in Manage Holidays
          </button>
        </div>
      )}

      {/* Executive Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div className="bg-white p-4 rounded-xl border border-[#edf2ee] shadow-[0_1px_4px_rgba(0,0,0,0.04)] flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-xl bg-green-50 flex items-center justify-center text-[#237227] shrink-0">
            <FiDollarSign className="text-2xl" />
          </div>
          <div>
            <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              Total Employee Net Payout
            </div>
            <div className="text-xl font-bold text-gray-800">
              ₱{totalNetPayout.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div className="text-[0.75rem] text-gray-400">
              {totalEmployeesCount} employee record(s)
            </div>
          </div>
        </div>

        <div className="bg-white p-4 rounded-xl border border-[#edf2ee] shadow-[0_1px_4px_rgba(0,0,0,0.04)] flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-xl bg-blue-50 flex items-center justify-center text-blue-600 shrink-0">
            <FiBriefcase className="text-2xl" />
          </div>
          <div>
            <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              Total Employer Share (Company Paid)
            </div>
            <div className="text-xl font-bold text-blue-700">
              ₱{totalEmployerShare.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div className="text-[0.75rem] text-gray-400">
              SSS, PhilHealth, Pag-IBIG contributions
            </div>
          </div>
        </div>

        <div className="bg-white p-4 rounded-xl border border-[#edf2ee] shadow-[0_1px_4px_rgba(0,0,0,0.04)] flex items-center gap-3.5">
          <div className="w-12 h-12 rounded-xl bg-purple-50 flex items-center justify-center text-purple-600 shrink-0">
            <FiUsers className="text-2xl" />
          </div>
          <div>
            <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              Total Company Payroll Cost
            </div>
            <div className="text-xl font-bold text-purple-800">
              ₱{totalCompanyCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <div className="text-[0.75rem] text-gray-400">
              Gross Salaries + Employer Contributions
            </div>
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-nowrap justify-between items-center gap-3.5 mb-5 py-3 px-4 bg-white rounded-xl border border-[#edf2ee] shadow-[0_1px_4px_rgba(0,0,0,0.04)] overflow-x-auto">
        <div className="flex flex-nowrap gap-2.5 items-center">
          <div className="relative">
            <FiSearch className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm pointer-events-none" />
            <input
              type="text"
              placeholder="Search by name or ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="py-2 pr-3.5 pl-9 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] min-w-[180px] outline-none focus:outline-none focus:border-[#dce3dd] focus:ring-0"
            />
          </div>
          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="py-2 px-3 text-[0.85rem] rounded-md border border-[#dce3dd] bg-white text-[#2c382d] cursor-pointer min-w-[130px] outline-none focus:outline-none focus:border-[#dce3dd] focus:ring-0"
          >
            <option value="">All Departments</option>
            {Array.from(
              new Set(persons.map((p) => p.department).filter(Boolean)),
            ).map((dept) => (
              <option key={dept} value={dept}>
                {dept}
              </option>
            ))}
          </select>
          <button
            aria-label="Toggle sort order"
            onClick={() => setSortOrder((s) => (s === "asc" ? "desc" : "asc"))}
            className="py-2 px-4 rounded-md bg-[#237227] border-none text-white text-[0.85rem] cursor-pointer min-w-[60px] text-center font-semibold outline-none focus:outline-none"
          >
            {sortOrder === "asc" ? "Asc" : "Desc"}
          </button>
        </div>
        <div className="flex gap-2.5 flex-wrap items-center">
          <button
            onClick={handleReleaseAllPeriodPayroll}
            disabled={payrollPeriods.filter((p) => !p.released).length === 0 || releasingAll}
            className="inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold border-none cursor-pointer tracking-[0.01em] whitespace-nowrap bg-[#166534] text-white shadow-[0_1px_4px_rgba(22,101,52,0.2)] hover:bg-[#14532d] disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200"
            title={
              payrollPeriods.filter((p) => !p.released).length > 0
                ? `Release payslips for all ${payrollPeriods.filter((p) => !p.released).length} pending employee(s)`
                : "All payslips for this period are already released"
            }
          >
            <FiSend className="mr-1" />
            {releasingAll
              ? "Releasing..."
              : payrollPeriods.filter((p) => !p.released).length > 0
              ? `Release All (${payrollPeriods.filter((p) => !p.released).length})`
              : "All Released"}
          </button>
          <button
            onClick={handleExportPayslipExcel}
            className="inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold border-none cursor-pointer tracking-[0.01em] whitespace-nowrap bg-[#237227] text-white shadow-[0_1px_4px_rgba(35,114,39,0.2)] transition-all duration-200"
            title="Export Excel"
          >
            {Icons.download} Export Excel
          </button>
          <button
            onClick={handleGenerateAllPayslipPdf}
            className="inline-flex items-center justify-center gap-1.5 py-2 px-4 rounded-md text-[0.85rem] font-semibold border-none cursor-pointer tracking-[0.01em] whitespace-nowrap bg-[#237227] text-white shadow-[0_1px_4px_rgba(35,114,39,0.2)] transition-all duration-200"
            title="Generate All Payslips PDF"
          >
            <FiPrinter className="mr-1" />
            Generate All Payslips PDF
          </button>
        </div>
      </div>

      {/* Table: Payroll for Selected Period */}
      <div className="rounded-2xl overflow-hidden bg-white shadow-[0_2px_14px_rgba(44,56,45,0.06)] border-none">
        <div className="overflow-x-auto max-h-[600px]">
          <table className="w-full border-collapse text-[0.95rem] min-w-[1250px]">
            <thead>
              <tr>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">ID</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Name</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Department</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Period</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Daily Rate (₱)</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Late Penalty (₱)</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Days Present</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Approved Leave</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Late Count</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Absent</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Expenses (₱)</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Status</th>
                <th className="sticky top-0 z-10 bg-white text-black font-bold p-3.5 text-left border-b-2 border-gray-200 tracking-wide uppercase text-xs whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody>
              {isInitialLoading || isRecalculating ? (
                <tr>
                  <td colSpan={13} className="text-center py-16 px-5 text-gray-500 text-base">
                    Loading payroll records...
                  </td>
                </tr>
              ) : currentRecords.length === 0 ? (
                <tr>
                  <td colSpan={13} className="text-center py-16 px-5 text-gray-500 text-base">
                    No payroll records found for this period.
                  </td>
                </tr>
              ) : (
                currentRecords.map((p, idx) => {
                  const { person, period, payroll } = p;
                  const leaveSummary = p.leaveSummary || { totalLeaveDays: 0, summaryBadges: [], leaves: [] };
                  const leaveTooltip = (leaveSummary.leaves || [])
                    .map((lr) =>
                      `${lr.displayType}: ${lr.start_date}${lr.end_date !== lr.start_date ? ` to ${lr.end_date}` : ""} (${formatLeaveDaysShort(lr.daysInPeriod)}d)`
                    )
                    .join("\n");
                  return (
                    <tr key={person.id + period} className="even:bg-[#f9fafb] odd:bg-white">
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800 font-mono">
                        {person.id}
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{person.name}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{person.department}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{formatPeriod(period)}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">
                        {person.daily_rate != null
                          ? `₱${Number(person.daily_rate).toFixed(2)}`
                          : "N/A"}
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">
                        {person.late_penalty != null
                          ? `₱${Number(person.late_penalty).toFixed(2)}`
                          : "N/A"}
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{payroll.daysPresent}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800" title={leaveTooltip || undefined}>
                        {leaveSummary.totalLeaveDays > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {leaveSummary.summaryBadges.map((b, bIdx) => (
                              <span
                                key={`${b.label}-${bIdx}`}
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${
                                  b.isUnpaid
                                    ? "bg-amber-50 text-amber-800 border-amber-200"
                                    : "bg-indigo-50 text-indigo-700 border-indigo-200"
                                }`}
                              >
                                {formatLeaveDaysShort(b.days)}d {b.label}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{payroll.lateCount}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">{p.absentCount ?? 0}</td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800 whitespace-nowrap">
                        <span className={`text-sm ${Number(p.expenses || p.payroll?.expenses || 0) > 0 ? "text-red-600 font-semibold" : "text-gray-500 font-medium"}`}>
                          ₱{Number(p.expenses || p.payroll?.expenses || 0).toFixed(2)}
                        </span>
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800">
                        {p.released ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-green-100 text-green-800">
                            <FiCheckCircle size={13} /> Released
                          </span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                              <FiClock size={13} /> Pending
                            </span>
                            <button
                              onClick={() => handleReleasePayroll(p)}
                              className="py-1 px-2.5 rounded-md border-none text-[0.78rem] font-semibold cursor-pointer transition-all duration-200 inline-flex items-center gap-1 bg-[#237227] text-white hover:bg-[#1b5e20] shadow-sm whitespace-nowrap"
                              title="Release payslip for this employee"
                            >
                              <FiSend size={11} /> Release
                            </button>
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-3 border-b border-gray-200 text-gray-800 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                          <button
                            onClick={() => handleOpenExpensesModal(p)}
                            className="py-1.5 px-2.5 rounded-md border border-[#237227]/30 text-xs font-semibold cursor-pointer transition-all duration-200 inline-flex items-center gap-1 bg-[#237227]/10 text-[#237227] hover:bg-[#237227] hover:text-white whitespace-nowrap"
                            title="Add or manage employee expenses for this period"
                          >
                            <FiPlus size={12} /> Expense
                          </button>
                          <button
                            onClick={() => handleShowPayslip(p)}
                            className="py-1.5 px-3 rounded-md border-none text-xs font-semibold cursor-pointer transition-all duration-200 inline-flex items-center gap-1.5 bg-[#237227] text-white hover:bg-[#1b5e20] whitespace-nowrap shadow-sm"
                          >
                            {Icons.eye} View
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="flex justify-between items-center py-4 px-5 bg-white border-t border-[#edf2ee] rounded-b-xl">
          <div className="text-gray-500 text-sm">
            Showing <strong>{totalRecords === 0 ? 0 : startIndex + 1}</strong> to <strong>{Math.min(startIndex + itemsPerPage, totalRecords)}</strong> of <strong>{totalRecords}</strong> records
          </div>
          <div className="flex gap-1.5 items-center">
            <button 
              className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-gray-300 bg-white text-gray-500 text-[0.85rem] font-semibold cursor-pointer transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
            >
              &lt;
            </button>
            
            {Array.from({ length: totalPages }, (_, i) => i + 1)
              .filter(p => p === 1 || p === totalPages || Math.abs(currentPage - p) <= 1)
              .map((p, idx, arr) => {
                const renderButton = (
                  <button
                    key={p}
                    className={`flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border text-[0.85rem] font-semibold cursor-pointer transition-all duration-200 ${p === currentPage ? '!bg-[#237227] !text-white !border-[#237227]' : 'border-gray-300 bg-white text-gray-500'}`}
                    onClick={() => setCurrentPage(p)}
                  >
                    {p}
                  </button>
                );

                if (idx > 0 && arr[idx] - arr[idx - 1] > 1) {
                  return (
                    <div key={`group-${p}`} className="flex items-center gap-1.5">
                      <span className="text-[#677368] px-0.5">...</span>
                      {renderButton}
                    </div>
                  );
                }
                return renderButton;
              })}
            
            <button 
              className="flex items-center justify-center min-w-[32px] h-8 px-1.5 rounded-lg border border-gray-300 bg-white text-gray-500 text-[0.85rem] font-semibold cursor-pointer transition-all duration-200 disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
            >
              &gt;
            </button>
          </div>
        </div>
      </div>

      {/* Expenses Management Modal */}
      {showExpensesModal && selectedExpensesRecord && (
        <div className="fixed inset-0 w-full h-full bg-black/50 flex justify-center items-center z-[1000] backdrop-blur-[4px]">
          <div className="bg-white text-gray-800 p-6 md:p-8 rounded-[24px] max-w-[650px] w-[95%] overflow-y-auto max-h-[90%] shadow-[0_20px_40px_rgba(0,0,0,0.2)] border border-gray-200 font-sans">
            <div className="flex justify-between items-start mb-4 border-b border-gray-100 pb-3">
              <div>
                <h2 className="text-xl font-bold text-[#237227] m-0 flex items-center gap-2">
                  <FiShoppingBag className="text-[#237227]" />
                  Manage Employee Expenses
                </h2>
                <p className="text-sm text-gray-500 m-0 mt-1">
                  {selectedExpensesRecord.person?.name} • {selectedExpensesRecord.person?.department} (ID: {selectedExpensesRecord.person?.id})
                </p>
                <p className="text-xs font-semibold text-[#237227] m-0 mt-0.5">
                  Period: {formatPeriod(selectedExpensesRecord.period)}
                </p>
              </div>
              <button
                onClick={handleCloseExpensesModal}
                className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 bg-transparent border-none cursor-pointer"
              >
                <FiX size={20} />
              </button>
            </div>

            {/* Total Expenses Badge */}
            <div className="bg-red-50/70 border border-red-200 rounded-xl p-3.5 mb-5 flex justify-between items-center">
              <div>
                <span className="text-xs font-bold text-red-700 uppercase tracking-wide">
                  Total Expenses Deducted from Salary
                </span>
                <div className="text-2xl font-bold text-red-700 mt-0.5">
                  ₱{Number(selectedExpensesRecord.expenses || 0).toFixed(2)}
                </div>
              </div>
              <div className="text-right">
                <span className="text-xs font-medium text-gray-500 block">
                  Current Net Pay:
                </span>
                <span className="text-base font-bold text-[#237227]">
                  ₱{Number(selectedExpensesRecord.payroll?.net || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            </div>

            {/* Add Expense Form */}
            <form onSubmit={handleAddExpense} className="bg-gray-50 border border-gray-200 rounded-xl p-4 mb-6">
              <h3 className="text-xs font-bold uppercase text-gray-700 tracking-wide m-0 mb-3 flex items-center gap-1.5">
                <FiPlus className="text-[#237227]" />
                Add New Expense / Product Purchase
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1">
                    Item / Product Name *
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Uniform, Coffee, Company Goods"
                    value={newExpItem}
                    onChange={(e) => setNewExpItem(e.target.value)}
                    className="w-full py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white outline-none focus:border-[#237227]"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1">
                    Amount (₱) *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={newExpAmount}
                    onChange={(e) => setNewExpAmount(e.target.value)}
                    className="w-full py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white outline-none focus:border-[#237227]"
                    required
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1">
                    Expense Date
                  </label>
                  <input
                    type="date"
                    value={newExpDate}
                    onChange={(e) => setNewExpDate(e.target.value)}
                    className="w-full py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white outline-none focus:border-[#237227]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-600 mb-1">
                    Note / Remarks
                  </label>
                  <input
                    type="text"
                    placeholder="Optional remarks"
                    value={newExpNote}
                    onChange={(e) => setNewExpNote(e.target.value)}
                    className="w-full py-2 px-3 text-sm rounded-lg border border-gray-300 bg-white outline-none focus:border-[#237227]"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={expActionLoading}
                  className="py-2 px-5 rounded-lg text-sm font-semibold bg-[#237227] text-white border-none cursor-pointer inline-flex items-center gap-1.5 shadow-[0_1px_4px_rgba(35,114,39,0.2)] disabled:opacity-50"
                >
                  <FiPlus />
                  {expActionLoading ? "Adding..." : "Add Expense Deduction"}
                </button>
              </div>
            </form>

            {/* List of Existing Expenses for this Period */}
            <div className="mb-4">
              <h3 className="text-sm font-bold text-gray-800 m-0 mb-2.5">
                Recorded Expenses for this Period
              </h3>
              {selectedExpensesRecord.expensesEntries && selectedExpensesRecord.expensesEntries.length > 0 ? (
                <div className="border border-gray-200 rounded-xl overflow-hidden">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-200">
                        <th className="py-2.5 px-3 text-left font-semibold text-gray-600 text-xs uppercase">Item</th>
                        <th className="py-2.5 px-3 text-left font-semibold text-gray-600 text-xs uppercase">Date</th>
                        <th className="py-2.5 px-3 text-left font-semibold text-gray-600 text-xs uppercase">Amount</th>
                        <th className="py-2.5 px-3 text-center font-semibold text-gray-600 text-xs uppercase">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedExpensesRecord.expensesEntries.map((exp, idx) => (
                        <tr
                          key={exp.id || idx}
                          className={idx % 2 === 0 ? "bg-white" : "bg-gray-50/50"}
                        >
                          <td className="py-2.5 px-3 border-b border-gray-100 text-gray-800 font-medium">
                            {exp.item_name}
                            {exp.note && <div className="text-xs text-gray-400 font-normal">{exp.note}</div>}
                          </td>
                          <td className="py-2.5 px-3 border-b border-gray-100 text-gray-600 text-xs">
                            {exp.expense_date || (exp.created_at ? new Date(exp.created_at).toLocaleDateString() : "N/A")}
                          </td>
                          <td className="py-2.5 px-3 border-b border-gray-100 text-red-600 font-bold">
                            ₱{Number(exp.amount || 0).toFixed(2)}
                          </td>
                          <td className="py-2.5 px-3 border-b border-gray-100 text-center">
                            <button
                              type="button"
                              onClick={() => handleDeleteExpense(exp.id)}
                              className="p-1.5 text-red-500 hover:text-red-700 bg-transparent border-none cursor-pointer"
                              title="Delete expense"
                            >
                              <FiTrash2 size={15} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="py-8 text-center text-gray-400 text-sm border border-dashed border-gray-200 rounded-xl">
                  No expenses recorded for this employee in this payroll period.
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="flex justify-end pt-3 border-t border-gray-100">
              <button
                type="button"
                onClick={handleCloseExpensesModal}
                className="py-2 px-5 rounded-lg text-sm font-semibold bg-gray-100 text-gray-700 border border-gray-300 cursor-pointer hover:bg-gray-200"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Payslip Modal */}
      {showPayslip && selected && (
        <PayslipModal
          payroll={selected.payslip}
          person={selected.person}
          daysWorked={selected.daysWorked}
          detailedAttendance={selected.detailedAttendance}
          allAttendance={selected.allAttendance || []}
          approvedLeaves={selected.approvedLeaves || []}
          leaveSummary={selected.leaveSummary || null}
          onClose={handleClosePayslip}
          onPrint={handlePrintPayslip}
          showPrintButton={true}
          period={selected.period}
          settings={settings}
          departmentRates={deptRates}
          released={(() => {
            const match = payrollPeriods.find(
              (p) =>
                p.person.id === selected.person.id &&
                p.period === selected.period,
            );
            return match ? match.released : false;
          })()}
          onRelease={() => {
            const match = payrollPeriods.find(
              (p) =>
                p.person.id === selected.person.id &&
                p.period === selected.period,
            );
            if (match) handleReleasePayroll(match);
          }}
          onToggleWaiveEarlyIn={handleToggleWaiveEarlyIn}
          onToggleWaiveOvertime={handleToggleWaiveOvertime}
          onOtApprovalChange={handleOtApprovalChange}
          onOtIgnore={() => {
          }}
        />
      )}
    </div>
  );
}