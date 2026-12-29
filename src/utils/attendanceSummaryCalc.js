// src/utils/attendanceSummaryCalc.js
// Pure Attendance Summary aggregation helper used as a fallback in attendanceApi.js
// when a running backend server has not yet restarted with /api/attendance/summary.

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
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function parseClockMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== "string") return 0;
  const parts = hhmm.split(":").map(Number);
  return (parts[0] || 0) * 60 + (parts[1] || 0);
}

function extractDateKey(val) {
  if (!val) return "";
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())}`;
  }
  const str = String(val).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return "";
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const parts = String(dateKey || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "";
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getDayOfWeek(ymd) {
  const parts = String(ymd || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return -1;
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
}

function enumerateDates(startDate, endDate) {
  const out = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return out;
  let cursor = startDate;
  let guard = 0;
  while (cursor <= endDate && guard < 370) {
    guard += 1;
    out.push(cursor);
    cursor = shiftDateKey(cursor, 1);
  }
  return out;
}

function extractWallClockParts(deviceTime) {
  const str = String(deviceTime || "").trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/);
  if (m) {
    return { dateYmd: m[1], hour: Number(m[2]), minute: Number(m[3]) };
  }
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return null;
  return {
    dateYmd: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
    hour: dt.getHours(),
    minute: dt.getMinutes(),
  };
}

function resolveWorkDate(row) {
  if (row?.attendance_work_date) {
    const dk = extractDateKey(row.attendance_work_date);
    if (dk) return dk;
  }
  const parts = extractWallClockParts(row?.device_time);
  if (!parts) return "";
  return parts.hour < 3 ? shiftDateKey(parts.dateYmd, -1) : parts.dateYmd;
}

function formatClock12h(totalMins) {
  if (totalMins === null || totalMins === undefined || !Number.isFinite(totalMins)) return null;
  const wrapped = ((Math.round(totalMins) % 1440) + 1440) % 1440;
  const h24 = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${pad2(h12)}:${pad2(m)} ${suffix}`;
}

function parsePeriodRange(periodStr) {
  const match = String(periodStr || "").match(/^(\d{4}-\d{2}-\d{2})_to_(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  return { start: match[1], end: match[2] };
}

function getLocalTodayYmd() {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function resolveSummaryPeriodRange({ mode = "monthly", year, month } = {}) {
  const today = getLocalTodayYmd();
  const normalizedMode = String(mode || "monthly").toLowerCase() === "annual" ? "annual" : "monthly";
  const resolvedYear = Math.min(2100, Math.max(2000, parseInt(year, 10) || Number(today.slice(0, 4))));
  const resolvedMonth = Math.min(12, Math.max(1, parseInt(month, 10) || Number(today.slice(5, 7))));

  if (normalizedMode === "annual") {
    return {
      mode: "annual",
      year: resolvedYear,
      month: null,
      startDate: `${resolvedYear}-01-01`,
      endDate: `${resolvedYear}-12-31`,
      nextDayAfterEnd: `${resolvedYear + 1}-01-01`,
      label: String(resolvedYear),
      todayYmd: today,
    };
  }

  const lastDay = new Date(Date.UTC(resolvedYear, resolvedMonth, 0)).getUTCDate();
  const startDate = `${resolvedYear}-${pad2(resolvedMonth)}-01`;
  const endDate = `${resolvedYear}-${pad2(resolvedMonth)}-${pad2(lastDay)}`;
  return {
    mode: "monthly",
    year: resolvedYear,
    month: resolvedMonth,
    startDate,
    endDate,
    nextDayAfterEnd: shiftDateKey(endDate, 1),
    label: `${MONTH_NAMES[resolvedMonth - 1]} ${resolvedYear}`,
    todayYmd: today,
  };
}

export function computeAttendanceSummaryClient({
  mode = "monthly",
  year,
  month,
  todayYmd = null,
  persons = [],
  attendanceRows = [],
  approvedLeaves = [],
  holidays = [],
  departmentRates = [],
  settings = {},
  payrollPeriods = [],
  search = "",
  department = "",
  personId = null,
  includeBreakdown = false,
} = {}) {
  const range = resolveSummaryPeriodRange({ mode, year, month });
  const effectiveToday = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : range.todayYmd;
  const { startDate, endDate } = range;
  const allPeriodDates = enumerateDates(startDate, endDate);

  const deptRateMap = new Map();
  for (const dr of departmentRates || []) {
    const key = String(dr?.department || "").trim().toLowerCase();
    if (key) deptRateMap.set(key, dr);
  }

  const globalMorningStart = parseClockMinutes(String(settings?.morning_start || "08:00").slice(0, 5)) || 480;
  const globalAfternoonStart = parseClockMinutes(String(settings?.afternoon_start || "13:00").slice(0, 5)) || 780;
  const globalAfternoonEnd = parseClockMinutes(String(settings?.afternoon_end || "17:00").slice(0, 5)) || 1020;
  const morningGrace = Math.max(
    0,
    Number(settings?.morning_late_minutes ?? settings?.morning_grace_minutes ?? 0) || 0
  );
  const afternoonGrace = Math.max(
    0,
    Number.isFinite(Number(settings?.afternoon_grace_minutes))
      ? Number(settings.afternoon_grace_minutes)
      : 0
  );

  const waiversByPerson = new Map();
  for (const pp of payrollPeriods || []) {
    const pid = String(pp?.person_id ?? "").trim();
    const pr = parsePeriodRange(pp?.period);
    if (!pid || !pr || pr.end < startDate || pr.start > endDate) continue;
    if (!waiversByPerson.has(pid)) waiversByPerson.set(pid, []);
    waiversByPerson.get(pid).push({
      start: pr.start,
      end: pr.end,
      waiveEarlyIn: Number(pp?.waive_early_in || 0) === 1,
      waiveOvertime: Number(pp?.waive_overtime || 0) === 1,
    });
  }

  const attByPersonDate = new Map();
  for (const row of attendanceRows || []) {
    if (!row || Number(row.archived || 0) === 1) continue;
    const ev = String(row.event || "").trim().toLowerCase();
    const method = String(row.method || "").trim().toLowerCase();
    if (ev === "leave" || method === "leave-form") continue;

    const pid = String(row.person_id ?? "").trim();
    if (!pid) continue;
    const workDate = resolveWorkDate(row);
    if (!workDate || workDate < startDate || workDate > endDate) continue;

    const clock = extractWallClockParts(row.device_time);
    if (!clock) continue;
    const rawMins = clock.hour * 60 + clock.minute;
    const sortMins = clock.hour < 3 ? rawMins + 1440 : rawMins;

    if (!attByPersonDate.has(pid)) attByPersonDate.set(pid, new Map());
    const dayMap = attByPersonDate.get(pid);
    if (!dayMap.has(workDate)) dayMap.set(workDate, []);
    dayMap.get(workDate).push({
      ...row,
      workDate,
      rawMins,
      sortMins,
      clockHour: clock.hour,
      clockMinute: clock.minute,
    });
  }

  const leavesByPerson = new Map();
  for (const lr of approvedLeaves || []) {
    if (!lr || Number(lr.archived || 0) === 1) continue;
    if (String(lr.status || "").trim().toLowerCase() !== "approved") continue;
    const pid = String(lr.person_id ?? "").trim();
    if (!pid) continue;
    if (!leavesByPerson.has(pid)) leavesByPerson.set(pid, []);
    leavesByPerson.get(pid).push(lr);
  }

  const searchLower = String(search || "").trim().toLowerCase();
  const deptFilterLower = String(department || "").trim().toLowerCase();
  const targetPid =
    personId !== null && personId !== undefined && String(personId).trim() !== ""
      ? String(personId).trim()
      : null;

  const departmentSet = new Set();
  const filteredPersons = [];

  for (const p of persons || []) {
    if (!p || p.id === undefined || p.id === null) continue;
    if (Number(p.archived || 0) === 1) continue;
    const roleVal = String(p.role || "employee").trim().toLowerCase();
    if (roleVal !== "employee") continue;

    const pid = String(p.id).trim();
    const dept = String(p.department || "").trim();
    if (dept) departmentSet.add(dept);

    if (targetPid && pid !== targetPid) continue;
    if (deptFilterLower && dept.toLowerCase() !== deptFilterLower) continue;
    if (searchLower) {
      const nameStr = String(p.name || "").toLowerCase();
      if (!nameStr.includes(searchLower) && !pid.toLowerCase().includes(searchLower)) continue;
    }
    filteredPersons.push(p);
  }

  filteredPersons.sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
  );

  const rows = [];

  for (const person of filteredPersons) {
    const pid = String(person.id).trim();
    const empDept = String(person.department || "").trim();
    const empDeptLower = empDept.toLowerCase();
    const isUtility = empDeptLower === "utility";
    const deptRate = deptRateMap.get(empDeptLower) || null;

    const morningStartMins =
      deptRate?.has_custom_workhours && deptRate.morning_start
        ? parseClockMinutes(String(deptRate.morning_start).slice(0, 5))
        : isUtility
        ? 420
        : globalMorningStart;

    const onTimeUntilMins =
      deptRate?.has_custom_workhours && deptRate.on_time_until
        ? parseClockMinutes(String(deptRate.on_time_until).slice(0, 5))
        : isUtility
        ? 480
        : null;

    const afternoonStartMins =
      deptRate?.has_custom_workhours && deptRate.afternoon_start
        ? parseClockMinutes(String(deptRate.afternoon_start).slice(0, 5))
        : globalAfternoonStart;

    const afternoonEndMins =
      deptRate?.has_custom_workhours && deptRate.afternoon_end
        ? parseClockMinutes(String(deptRate.afternoon_end).slice(0, 5))
        : isUtility
        ? 1020
        : globalAfternoonEnd;

    const holidayByDate = new Map();
    for (const h of holidays || []) {
      const hDate = extractDateKey(h?.date || h?.holiday_date);
      if (!hDate || hDate < startDate || hDate > endDate) continue;
      const hDept = String(h?.department || "").trim().toLowerCase();
      if (hDept && hDept !== empDeptLower) continue;
      holidayByDate.set(hDate, {
        date: hDate,
        type: h?.type || "Holiday",
        description: h?.description || h?.type || "Holiday",
      });
    }

    const leaveByDate = new Map();
    for (const lr of leavesByPerson.get(pid) || []) {
      const lStart = extractDateKey(lr.start_date);
      const lEnd = extractDateKey(lr.end_date || lr.start_date);
      if (!lStart || !lEnd || lStart > endDate || lEnd < startDate) continue;
      const overlapStart = lStart > startDate ? lStart : startDate;
      const overlapEnd = lEnd < endDate ? lEnd : endDate;
      if (overlapStart > overlapEnd) continue;

      const leaveTypeRaw = String(lr.leave_type || "Leave").trim();
      const isUnpaid = leaveTypeRaw.toLowerCase() === "time off without pay";
      const displayType =
        leaveTypeRaw === "Other" && lr.other_leave_type
          ? `Other (${lr.other_leave_type})`
          : leaveTypeRaw;
      const durationType = String(lr.duration_type || "full_day").toLowerCase();
      const isSingleDay = lStart === lEnd;
      const isHalfDay = isSingleDay && durationType !== "full_day";
      const dayFraction = isHalfDay ? 0.5 : 1;

      for (const dStr of enumerateDates(overlapStart, overlapEnd)) {
        const dow = getDayOfWeek(dStr);
        if ((dow !== 0 && dow !== 6) || isSingleDay) {
          leaveByDate.set(dStr, {
            id: lr.id,
            leaveType: displayType,
            isUnpaid,
            durationType,
            dayFraction,
            label: isUnpaid
              ? isHalfDay
                ? `Unpaid Leave (${durationType === "half_day_am" ? "AM" : "PM"})`
                : "Unpaid Leave"
              : isHalfDay
              ? `${displayType} (${durationType === "half_day_am" ? "AM" : "PM"})`
              : displayType,
          });
        }
      }
    }

    const personDayMap = attByPersonDate.get(pid) || new Map();
    const personWaivers = waiversByPerson.get(pid) || [];
    const getWaiverForDate = (dateYmd) => {
      for (const w of personWaivers) {
        if (dateYmd >= w.start && dateYmd <= w.end) return w;
      }
      return { waiveEarlyIn: false, waiveOvertime: false };
    };

    let presentDays = 0;
    let confirmedAbsences = 0;
    let paidLeaveDays = 0;
    let unpaidLeaveDays = 0;
    let scheduledWorkdays = 0;
    let daysOffCount = 0;
    let holidaysCount = 0;
    let lateMinutes = 0;
    let lateCount = 0;
    let earlyOutMinutes = 0;
    let earlyOutCount = 0;
    let approvedOtMinutes = 0;
    let pendingOtMinutes = 0;
    let payableOtMinutes = 0;

    const dailyBreakdown = [];
    const monthlyBuckets =
      range.mode === "annual" && includeBreakdown
        ? Array.from({ length: 12 }, (_, idx) => ({
            month: idx + 1,
            monthName: MONTH_NAMES[idx],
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
          }))
        : null;

    for (const dateYmd of allPeriodDates) {
      const dow = getDayOfWeek(dateYmd);
      const isWeekend = dow === 0 || dow === 6;
      const holidayInfo = holidayByDate.get(dateYmd) || null;
      const leaveInfo = leaveByDate.get(dateYmd) || null;
      const dayPunches = personDayMap.get(dateYmd) || null;
      const mBucket = monthlyBuckets ? monthlyBuckets[Number(dateYmd.slice(5, 7)) - 1] : null;

      if (leaveInfo) {
        if (leaveInfo.isUnpaid) {
          unpaidLeaveDays += leaveInfo.dayFraction;
          if (mBucket) mBucket.unpaidLeaveDays += leaveInfo.dayFraction;
        } else {
          paidLeaveDays += leaveInfo.dayFraction;
          if (mBucket) mBucket.paidLeaveDays += leaveInfo.dayFraction;
        }
      }

      if (isWeekend) {
        daysOffCount += 1;
        if (mBucket) mBucket.daysOffCount += 1;
      } else if (holidayInfo) {
        holidaysCount += 1;
        if (mBucket) mBucket.holidaysCount += 1;
      } else {
        scheduledWorkdays += 1;
        if (mBucket) mBucket.scheduledWorkdays += 1;
      }

      let dayCredit = 0;
      let dayLateMins = 0;
      let dayEarlyOutMins = 0;
      let dayRawOtMins = 0;
      let dayApprovedOtMins = 0;
      let dayPayableOtMins = 0;
      let dayOtStatus = null;
      let displayTimeIn = null;
      let displayTimeOut = null;
      let dayStatus = "rest_day";

      if (dayPunches && dayPunches.length > 0) {
        dayPunches.sort((a, b) => a.sortMins - b.sortMins);

        let morningInMins = null;
        let morningOutMins = null;
        let afternoonInMins = null;
        let afternoonOutMins = null;

        for (const r of dayPunches) {
          const isExplicitTimeOut = String(r.event || "").trim().toLowerCase() === "time-out";
          const isExplicitTimeIn = String(r.event || "").trim().toLowerCase() === "time-in";

          if (r.clockHour < 3) {
            afternoonOutMins = r.rawMins;
          } else if (r.clockHour < 12) {
            if (morningInMins === null && !isExplicitTimeOut) morningInMins = r.rawMins;
            else morningOutMins = r.rawMins;
          } else if (isExplicitTimeIn && morningInMins === null && afternoonInMins === null) {
            afternoonInMins = r.rawMins;
          } else {
            afternoonOutMins = r.rawMins;
          }
        }

        const hasMorning = morningInMins !== null || morningOutMins !== null;
        const hasAfternoon = afternoonOutMins !== null || afternoonInMins !== null;
        if (hasMorning && hasAfternoon) dayCredit = 1;
        else if (hasMorning || hasAfternoon) dayCredit = 0.5;

        presentDays += dayCredit;
        if (mBucket) mBucket.presentDays += dayCredit;

        if (dayPunches.length >= 2) {
          displayTimeIn = formatClock12h(dayPunches[0].rawMins);
          displayTimeOut = formatClock12h(dayPunches[dayPunches.length - 1].rawMins);
        } else {
          const only = dayPunches[0];
          const isExplicitOut = String(only.event || "").trim().toLowerCase() === "time-out";
          if (only.clockHour >= 3 && !isExplicitOut && (String(only.event || "").toLowerCase() === "time-in" || only.clockHour < 12)) {
            displayTimeIn = formatClock12h(only.rawMins);
          } else {
            displayTimeOut = formatClock12h(only.rawMins);
          }
        }

        if (morningInMins !== null) {
          const lateCutoff = onTimeUntilMins !== null ? onTimeUntilMins : morningStartMins;
          if (morningInMins > lateCutoff + morningGrace) {
            dayLateMins = Math.max(1, morningInMins - lateCutoff);
          }
        } else if (afternoonInMins !== null) {
          if (afternoonInMins > afternoonStartMins + morningGrace) {
            dayLateMins = Math.max(1, afternoonInMins - afternoonStartMins);
          }
        }

        if (dayLateMins > 0) {
          lateMinutes += dayLateMins;
          lateCount += 1;
          if (mBucket) mBucket.lateMinutes += dayLateMins;
        }

        const checkoutMins = afternoonOutMins !== null ? afternoonOutMins : morningOutMins;
        if (checkoutMins !== null && checkoutMins >= 3 * 60 && checkoutMins < afternoonEndMins) {
          dayEarlyOutMins = afternoonEndMins - checkoutMins;
          earlyOutMinutes += dayEarlyOutMins;
          earlyOutCount += 1;
          if (mBucket) mBucket.earlyOutMinutes += dayEarlyOutMins;
        }

        let earlyInOtMins = 0;
        if (morningInMins !== null && morningInMins >= 3 * 60) {
          if (onTimeUntilMins !== null) {
            if (morningInMins < morningStartMins - 30) {
              earlyInOtMins = morningStartMins - morningInMins;
            }
          } else if (morningInMins <= 7 * 60 && morningInMins < morningStartMins) {
            earlyInOtMins = morningStartMins - morningInMins;
          }
        }

        let afterOtMins = 0;
        if (afternoonOutMins !== null) {
          const effectiveOut = afternoonOutMins < 3 * 60 ? afternoonOutMins + 1440 : afternoonOutMins;
          if (effectiveOut >= 17 * 60 + 31 && effectiveOut > afternoonEndMins) {
            const diff = effectiveOut - afternoonEndMins;
            if (diff > afternoonGrace) afterOtMins = diff;
          }
        }

        dayRawOtMins = earlyInOtMins + afterOtMins;
        if (dayPunches.some((r) => String(r.ot_status || "").toLowerCase() === "approved")) {
          dayOtStatus = "approved";
        } else if (dayPunches.some((r) => String(r.ot_status || "").toLowerCase() === "denied")) {
          dayOtStatus = "denied";
        } else {
          dayOtStatus = "pending";
        }

        if (dayRawOtMins > 0) {
          if (dayOtStatus === "approved") {
            dayApprovedOtMins = dayRawOtMins;
            approvedOtMinutes += dayApprovedOtMins;

            const waiver = getWaiverForDate(dateYmd);
            if (waiver.waiveOvertime) dayPayableOtMins = 0;
            else if (waiver.waiveEarlyIn) dayPayableOtMins = afterOtMins;
            else dayPayableOtMins = dayRawOtMins;
            payableOtMinutes += dayPayableOtMins;

            if (mBucket) {
              mBucket.approvedOtMinutes += dayApprovedOtMins;
              mBucket.payableOtMinutes += dayPayableOtMins;
            }
          } else if (dayOtStatus === "pending") {
            pendingOtMinutes += dayRawOtMins;
          }
        }

        dayStatus = dayCredit >= 1 ? "present" : "half_day";
      } else if (leaveInfo && leaveInfo.dayFraction >= 1) {
        dayStatus = leaveInfo.isUnpaid ? "unpaid_leave" : "paid_leave";
      } else if (holidayInfo) {
        dayStatus = "holiday";
      } else if (isWeekend) {
        dayStatus = "rest_day";
      } else if (dateYmd < effectiveToday) {
        confirmedAbsences += 1;
        if (mBucket) mBucket.confirmedAbsences += 1;
        dayStatus = "absent";
      } else {
        dayStatus = "upcoming";
      }

      if (includeBreakdown) {
        dailyBreakdown.push({
          date: dateYmd,
          dayOfWeek: DAY_NAMES[dow] || "",
          status: dayStatus,
          timeIn: displayTimeIn,
          timeOut: displayTimeOut,
          dayCredit,
          lateMinutes: dayLateMins,
          earlyOutMinutes: dayEarlyOutMins,
          otMinutes: dayRawOtMins,
          approvedOtMinutes: dayApprovedOtMins,
          payableOtMinutes: dayPayableOtMins,
          otStatus: dayRawOtMins > 0 ? dayOtStatus : null,
          leaveLabel: leaveInfo ? leaveInfo.label : null,
          holidayName: holidayInfo ? holidayInfo.description : null,
        });
      }
    }

    presentDays = Math.round(presentDays * 100) / 100;
    paidLeaveDays = Math.round(paidLeaveDays * 100) / 100;
    unpaidLeaveDays = Math.round(unpaidLeaveDays * 100) / 100;
    const regularMinutes = Math.round(presentDays * 8 * 60);
    const workedMinutes = regularMinutes + approvedOtMinutes;

    if (monthlyBuckets) {
      for (const mb of monthlyBuckets) {
        mb.presentDays = Math.round(mb.presentDays * 100) / 100;
        mb.paidLeaveDays = Math.round(mb.paidLeaveDays * 100) / 100;
        mb.unpaidLeaveDays = Math.round(mb.unpaidLeaveDays * 100) / 100;
        mb.regularMinutes = Math.round(mb.presentDays * 8 * 60);
        mb.workedMinutes = mb.regularMinutes + mb.approvedOtMinutes;
      }
    }

    const rowObj = {
      personId: pid,
      name: person.name || `Employee #${pid}`,
      department: empDept || "",
      presentDays,
      confirmedAbsences,
      paidLeaveDays,
      unpaidLeaveDays,
      scheduledWorkdays,
      daysOffCount,
      holidaysCount,
      regularMinutes,
      lateMinutes,
      lateCount,
      earlyOutMinutes,
      earlyOutCount,
      approvedOtMinutes,
      pendingOtMinutes,
      payableOtMinutes,
      workedMinutes,
    };

    if (includeBreakdown) {
      rowObj.dailyBreakdown = dailyBreakdown;
      if (monthlyBuckets) rowObj.monthlyBreakdown = monthlyBuckets;
    }

    rows.push(rowObj);
  }

  const totals = rows.reduce(
    (acc, r) => {
      acc.employeeCount += 1;
      acc.presentDays = Math.round((acc.presentDays + r.presentDays) * 100) / 100;
      acc.confirmedAbsences += r.confirmedAbsences;
      acc.paidLeaveDays = Math.round((acc.paidLeaveDays + r.paidLeaveDays) * 100) / 100;
      acc.unpaidLeaveDays = Math.round((acc.unpaidLeaveDays + r.unpaidLeaveDays) * 100) / 100;
      acc.scheduledWorkdays += r.scheduledWorkdays;
      acc.daysOffCount += r.daysOffCount;
      acc.holidaysCount += r.holidaysCount;
      acc.regularMinutes += r.regularMinutes;
      acc.lateMinutes += r.lateMinutes;
      acc.lateCount += r.lateCount;
      acc.earlyOutMinutes += r.earlyOutMinutes;
      acc.earlyOutCount += r.earlyOutCount;
      acc.approvedOtMinutes += r.approvedOtMinutes;
      acc.pendingOtMinutes += r.pendingOtMinutes;
      acc.payableOtMinutes += r.payableOtMinutes;
      acc.workedMinutes += r.workedMinutes;
      return acc;
    },
    {
      employeeCount: 0,
      presentDays: 0,
      confirmedAbsences: 0,
      paidLeaveDays: 0,
      unpaidLeaveDays: 0,
      scheduledWorkdays: 0,
      daysOffCount: 0,
      holidaysCount: 0,
      regularMinutes: 0,
      lateMinutes: 0,
      lateCount: 0,
      earlyOutMinutes: 0,
      earlyOutCount: 0,
      approvedOtMinutes: 0,
      pendingOtMinutes: 0,
      payableOtMinutes: 0,
      workedMinutes: 0,
    }
  );

  return {
    period: {
      mode: range.mode,
      year: range.year,
      month: range.month,
      startDate,
      endDate,
      label: range.label,
      todayYmd: effectiveToday,
    },
    departments: Array.from(departmentSet).sort((a, b) => a.localeCompare(b)),
    rows,
    totals,
  };
}
