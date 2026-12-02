// Utility to generate detailed attendance for PayslipModal
// Returns [{ date, morningIn, morningOut, afternoonIn, afternoonOut, lateCount, lateDetails }]
const OT_APPROVAL_STORAGE_KEY = "dahua_ot_approvals_v2";

export function getSavedOtStatus(personId, dateStr) {
  if (!personId || !dateStr || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(OT_APPROVAL_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw);
    const key = `${String(personId)}|${String(dateStr).slice(0, 10)}`;
    return map[key] || null;
  } catch (e) {
    return null;
  }
}

export function saveOtStatusLocal(personId, dateStr, status) {
  if (!personId || !dateStr || typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(OT_APPROVAL_STORAGE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const key = `${String(personId)}|${String(dateStr).slice(0, 10)}`;
    map[key] = status;
    localStorage.setItem(OT_APPROVAL_STORAGE_KEY, JSON.stringify(map));
  } catch (e) {}
}

export function getDetailedAttendance(attendance, personId, settings = {}, departmentRates = null, person = null) {
  // Group attendance by date
  const byDate = {};
  attendance
    .filter((r) => String(r.person_id) === String(personId))
    .forEach((r) => {
      const dt = new Date(r.device_time);
      if (isNaN(dt.getTime())) return;
      let dateStr;
      if (r.attendance_work_date) {
        dateStr = String(r.attendance_work_date).slice(0, 10);
      } else {
        // Fallback: scans before 3:00 AM always belong to previous shift day
        if (dt.getHours() < 3) {
          const prev = new Date(dt);
          prev.setDate(prev.getDate() - 1);
          const y = prev.getFullYear();
          const m = String(prev.getMonth() + 1).padStart(2, "0");
          const d = String(prev.getDate()).padStart(2, "0");
          dateStr = `${y}-${m}-${d}`;
        } else {
          const y = dt.getFullYear();
          const m = String(dt.getMonth() + 1).padStart(2, "0");
          const d = String(dt.getDate()).padStart(2, "0");
          dateStr = `${y}-${m}-${d}`;
        }
      }
      if (!byDate[dateStr]) byDate[dateStr] = [];
      byDate[dateStr].push({ ...r, dt });
    });

  // Resolve department-specific workhours if applicable
  const empDept = String(
    person?.department ||
    (Array.isArray(attendance) ? attendance.find((r) => r && r.department)?.department : "") ||
    attendance?.[0]?.department ||
    ""
  ).trim().toLowerCase();
  const isUtility = empDept === "utility";
  const deptRate = Array.isArray(departmentRates)
    ? departmentRates.find((d) => String(d.department || "").trim().toLowerCase() === empDept)
    : null;

  const morningStart = deptRate?.has_custom_workhours && deptRate.morning_start
    ? String(deptRate.morning_start).slice(0, 5)
    : (isUtility ? "07:00" : (settings.morning_start || "08:00"));

  const onTimeUntil = deptRate?.has_custom_workhours && deptRate.on_time_until
    ? String(deptRate.on_time_until).slice(0, 5)
    : (isUtility ? "08:00" : null);

  const morningLateMinutes = Number(
    settings.morning_late_minutes ?? settings.morning_grace_minutes ?? 0
  );
  const afternoonStart = deptRate?.has_custom_workhours && deptRate.afternoon_start
    ? String(deptRate.afternoon_start).slice(0, 5)
    : (settings.afternoon_start || "13:00");
  const afternoonLateMinutes = Number(
    settings.afternoon_late_minutes ?? settings.afternoon_grace_minutes ?? 0
  );

  function isEarlyIn(dt) {
    const mins = dt.getHours() * 60 + dt.getMinutes();
    const [h, m] = morningStart.split(":").map(Number);
    const startMins = h * 60 + m;
    if (onTimeUntil) {
      return mins >= 3 * 60 && mins < startMins;
    }
    return mins >= 3 * 60 && mins <= 7 * 60 && mins < startMins;
  }

  function isLate(dt, session) {
    const mins = dt.getHours() * 60 + dt.getMinutes();
    if (session === "morning") {
      if (onTimeUntil) {
        const [uh, um] = onTimeUntil.split(":").map(Number);
        const untilMins = uh * 60 + um;
        return mins > untilMins + morningLateMinutes;
      }
      const [h, m] = morningStart.split(":").map(Number);
      const startMins = h * 60 + m;
      return mins > startMins + morningLateMinutes;
    } else {
      const [h, m] = afternoonStart.split(":").map(Number);
      const startMins = h * 60 + m;
      return mins > startMins + afternoonLateMinutes;
    }
  }

  function getMinutesLate(dt, session) {
    const mins = dt.getHours() * 60 + dt.getMinutes();
    if (session === "morning") {
      if (onTimeUntil) {
        const [uh, um] = onTimeUntil.split(":").map(Number);
        const untilMins = uh * 60 + um;
        return Math.max(1, mins - untilMins);
      }
      const [h, m] = morningStart.split(":").map(Number);
      const startMins = h * 60 + m;
      return Math.max(1, mins - startMins);
    } else {
      const [h, m] = afternoonStart.split(":").map(Number);
      const startMins = h * 60 + m;
      return Math.max(1, mins - startMins);
    }
  }

  return Object.entries(byDate)
    .sort(([dateA], [dateB]) => dateA.localeCompare(dateB))
    .map(([date, recs]) => {
    // Sort by time
    recs.sort((a, b) => a.dt - b.dt);
    // Find morning/afternoon in/out
    let morningIn = null,
      morningOut = null,
      afternoonOut = null;
    let morningInStatus = null;
    let lateCount = 0;
    let lateDetails = [];
    // Separate morning and afternoon punches (scans < 3:00 AM are overnight afternoon time-outs)
    recs.forEach((r) => {
      const hour = r.dt.getHours();
      const timeStr = r.dt.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      const isExplicitTimeOut = String(r.event || "").toLowerCase() === "time-out";
      if (hour < 3) {
        // Overnight punch past midnight (< 3:00 AM) is always afternoon out
        afternoonOut = timeStr;
      } else if (hour < 12) {
        // Morning punch (3:00 AM to 11:59 AM)
        if (!morningIn && !isExplicitTimeOut) {
          morningIn = timeStr;
          if (isLate(r.dt, "morning")) {
            morningInStatus = "late";
            lateCount++;
            const minutesLate = getMinutesLate(r.dt, "morning");
            lateDetails.push({
              session: "Time In",
              time: timeStr,
              status: "late",
              minutesLate,
            });
          } else if (isEarlyIn(r.dt)) {
            morningInStatus = "early-in";
          } else {
            morningInStatus = "on-time";
          }
        } else {
          // Second morning punch or explicit morning time-out (e.g. 10:00 AM early out)
          morningOut = timeStr;
        }
      } else {
        // Afternoon punch (>= 12:00 PM)
        afternoonOut = timeStr;
      }
    });

    // Attendance In = 1st attempt of attendance on that day
    // Attendance Out = 2nd / last attempt of attendance on that day
    let attendanceIn = null;
    let attendanceOut = null;
    if (recs.length >= 2) {
      attendanceIn = recs[0].dt.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      attendanceOut = recs[recs.length - 1].dt.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
    } else if (recs.length === 1) {
      const singleTime = recs[0].dt.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      const singleHour = recs[0].dt.getHours();
      const isExplicitOut = String(recs[0].event || "").toLowerCase() === "time-out";
      if (singleHour >= 3 && !isExplicitOut && (recs[0].event === "time-in" || singleHour < 12)) {
        attendanceIn = singleTime;
        attendanceOut = null;
      } else {
        attendanceIn = null;
        attendanceOut = singleTime;
      }
    }

    // Overtime calculation (03:00-07:00 AM Early-In OT + Afternoon Out OT after 17:00)
    let status = "on-time";
    let otHours = 0;
    const checkoutTime = attendanceOut || afternoonOut || morningOut;
    const checkinTime = attendanceIn || morningIn;

    function parseTimeToMinutes(timeStr) {
      if (!timeStr) return 0;
      let hour = 0,
        minute = 0;
      let match = String(timeStr).match(/(\d{1,2}):(\d{2})(?:\s*([APap][Mm]))?/);
      if (match) {
        hour = parseInt(match[1], 10);
        minute = parseInt(match[2], 10);
        const ampm = match[3];
        if (ampm) {
          if (/pm/i.test(ampm) && hour < 12) hour += 12;
          if (/am/i.test(ampm) && hour === 12) hour = 0;
        }
      }
      return hour * 60 + minute;
    }

    const schedMorningStart = (settings && settings.morning_start) || "08:00";
    const schedAfternoonEnd = (settings && settings.afternoon_end) || "17:00";
    const afternoonGrace = Number.isFinite(Number(settings && settings.afternoon_grace_minutes))
      ? Number(settings.afternoon_grace_minutes)
      : 0;
    const startTotal = parseTimeToMinutes(schedMorningStart) || 480;
    const endTotal = parseTimeToMinutes(schedAfternoonEnd) || 1020;

    let dayOtMinutes = 0;

    if (checkinTime) {
      const inTotal = parseTimeToMinutes(checkinTime);
      // Early in OT: 03:00 AM to 07:00 AM only (custom on-time windows like UTILITY 07:00-08:00 excluded)
      if (onTimeUntil) {
        const deptStart = parseTimeToMinutes(morningStart) || 420;
        if (inTotal >= 3 * 60 && inTotal < deptStart - 30) {
          dayOtMinutes += deptStart - inTotal;
        }
      } else if (inTotal >= 3 * 60 && inTotal <= 7 * 60 && inTotal < startTotal) {
        dayOtMinutes += startTotal - inTotal;
      }
    }

    if (checkoutTime) {
      let outTotal = parseTimeToMinutes(checkoutTime);
      // If checkout is past midnight (< 3:00 AM), add 24 hours (1440 mins)
      if (outTotal < 3 * 60) {
        outTotal += 24 * 60;
      }
      if (outTotal >= 17 * 60 + 31 && outTotal > endTotal) {
        const afterMins = outTotal - endTotal;
        if (afterMins > afternoonGrace) {
          dayOtMinutes += afterMins;
        }
      }
    }

    if (dayOtMinutes > 0) {
      status = "overtime";
      otHours = Math.round((dayOtMinutes / 60) * 100) / 100;
    }

    const recordIds = recs.map((r) => r.id).filter(Boolean);
    const localSavedStatus = getSavedOtStatus(personId, date);
    let otApprovalStatus = "pending";
    if (localSavedStatus === "approved" || localSavedStatus === "denied" || localSavedStatus === "pending") {
      otApprovalStatus = localSavedStatus;
    } else
    if (recs.some((r) => String(r.ot_status || "").toLowerCase() === "approved")) {
      otApprovalStatus = "approved";
    } else if (recs.some((r) => String(r.ot_status || "").toLowerCase() === "denied")) {
      otApprovalStatus = "denied";
    }

    return {
      date,
      recordIds,
      attendanceIn,
      attendanceOut,
      morningIn,
      morningOut,
      afternoonOut,
      morningInStatus,
      lateCount,
      lateDetails,
      status,
      otHours,
      otApprovalStatus,
    };
  });
}
