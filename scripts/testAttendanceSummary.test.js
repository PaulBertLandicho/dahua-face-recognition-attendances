/**
 * Unit & route tests for Attendance Summary (Monthly & Annual)
 * Run with: node --test scripts/testAttendanceSummary.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";
process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || "test-auth-secret-attendance-summary-0123456789abcdef";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");

const mockPool = {
  async query() {
    return [[], []];
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "mysql2/promise") {
    return { createPool: () => mockPool };
  }
  return originalLoad.apply(this, arguments);
};

const { app, computeAttendanceSummaryServer } = require("../server");

describe("computeAttendanceSummaryServer", () => {
  const settings = {
    morning_start: "08:00:00",
    morning_end: "11:59:00",
    afternoon_start: "13:00:00",
    afternoon_end: "17:00:00",
    morning_grace_minutes: 0,
    afternoon_grace_minutes: 30,
  };

  const departmentRates = [
    {
      department: "UTILITY",
      has_custom_workhours: 1,
      morning_start: "07:00:00",
      morning_end: "11:59:00",
      afternoon_start: "13:00:00",
      afternoon_end: "17:00:00",
      on_time_until: "08:00:00",
    },
  ];

  const persons = [
    { id: "1", name: "Aquino, Carlo", department: "IT-STAFF", role: "employee", archived: 0 },
    { id: "2", name: "Bautista, Ana", department: "UTILITY", role: "employee", archived: 0 },
  ];

  it("computes monthly employee totals, leaves, holidays, absences, late, early clock-out, and OT accurately", () => {
    // December 2026: 31 days -> 8 weekend days (5,6,12,13,19,20,26,27), 23 weekdays
    // With 2 holidays (Dec 25 Fri, Dec 30 Wed) -> 21 scheduled workdays
    const holidays = [
      { date: "2026-12-25", type: "Regular Holiday", department: null, description: "Christmas Day" },
      { date: "2026-12-30", type: "Regular Holiday", department: null, description: "Rizal Day" },
    ];

    const attendanceRows = [
      // Carlo Dec 1: On-time 08:00, Approved OT out 19:00 (2h OT) -> 1 day, 8h reg, 2h approved OT
      { id: 1, person_id: "1", event: "time-in", method: "face", device_time: "2026-12-01 08:00:00", attendance_work_date: "2026-12-01", ot_status: "approved", archived: 0 },
      { id: 2, person_id: "1", event: "time-out", method: "face", device_time: "2026-12-01 19:00:00", attendance_work_date: "2026-12-01", ot_status: "approved", archived: 0 },
      // Carlo Dec 2: Late 08:15 (15m late), Early Clock-out 16:30 (30m early) -> 1 day
      { id: 3, person_id: "1", event: "time-in", method: "face", device_time: "2026-12-02 08:15:00", attendance_work_date: "2026-12-02", ot_status: "pending", archived: 0 },
      { id: 4, person_id: "1", event: "time-out", method: "face", device_time: "2026-12-02 16:30:00", attendance_work_date: "2026-12-02", ot_status: "pending", archived: 0 },
      // Carlo Dec 3: Half-day morning only -> 0.5 day
      { id: 5, person_id: "1", event: "time-in", method: "face", device_time: "2026-12-03 08:00:00", attendance_work_date: "2026-12-03", ot_status: "pending", archived: 0 },
      // Carlo Dec 4: Pending OT 18:00 (1h pending, should NOT add to approvedOtMinutes) -> 1 day
      { id: 6, person_id: "1", event: "time-in", method: "face", device_time: "2026-12-04 08:00:00", attendance_work_date: "2026-12-04", ot_status: "pending", archived: 0 },
      { id: 7, person_id: "1", event: "time-out", method: "face", device_time: "2026-12-04 18:00:00", attendance_work_date: "2026-12-04", ot_status: "pending", archived: 0 },
      // Ana (UTILITY 7:00-8:00 on-time window) Dec 1: 07:30 -> NOT early-in OT, NOT late! Overnight out Dec 2 01:00 (8h approved OT)
      { id: 8, person_id: "2", event: "time-in", method: "face", device_time: "2026-12-01 07:30:00", attendance_work_date: "2026-12-01", ot_status: "approved", archived: 0 },
      { id: 9, person_id: "2", event: "time-out", method: "face", device_time: "2026-12-02 01:00:00", attendance_work_date: "2026-12-01", ot_status: "approved", archived: 0 },
    ];

    const approvedLeaves = [
      // Carlo: 1 paid Sick leave (Dec 7 Mon) + 1 unpaid Time Off Without Pay (Dec 8 Tue)
      { id: 10, person_id: "1", leave_type: "Sick", start_date: "2026-12-07", end_date: "2026-12-07", duration_type: "full_day", status: "approved", archived: 0 },
      { id: 11, person_id: "1", leave_type: "Time Off Without Pay", start_date: "2026-12-08", end_date: "2026-12-08", duration_type: "full_day", status: "approved", archived: 0 },
    ];

    // Evaluate with todayYmd = 2026-12-10 (elapsed weekdays: Dec 1,2,3,4,7,8,9 = 7 weekdays)
    const res = computeAttendanceSummaryServer({
      mode: "monthly",
      year: 2026,
      month: 12,
      todayYmd: "2026-12-10",
      persons,
      attendanceRows,
      approvedLeaves,
      holidays,
      departmentRates,
      settings,
      includeBreakdown: true,
    });

    assert.equal(res.period.label, "December 2026");
    assert.equal(res.rows.length, 2);

    const carlo = res.rows.find((r) => r.personId === "1");
    assert.equal(carlo.presentDays, 3.5);
    assert.equal(carlo.paidLeaveDays, 1);
    assert.equal(carlo.unpaidLeaveDays, 1);
    assert.equal(carlo.scheduledWorkdays, 21);
    assert.equal(carlo.daysOffCount, 8);
    assert.equal(carlo.holidaysCount, 2);
    // Elapsed weekdays before Dec 10: Dec 1-4 (attended), Dec 7 (paid leave), Dec 8 (unpaid leave), Dec 9 (absent!) -> 1 confirmed absence
    assert.equal(carlo.confirmedAbsences, 1);
    assert.equal(carlo.regularMinutes, 3.5 * 8 * 60); // 1680m (28h 00m)
    assert.equal(carlo.lateMinutes, 15);
    assert.equal(carlo.earlyOutMinutes, 30);
    assert.equal(carlo.approvedOtMinutes, 120); // 2h on Dec 1
    assert.equal(carlo.payableOtMinutes, 120);
    assert.equal(carlo.pendingOtMinutes, 60); // 1h pending on Dec 4
    assert.equal(carlo.workedMinutes, 1680 + 120); // 30h 00m
    assert.equal(carlo.dailyBreakdown.length, 31);

    const ana = res.rows.find((r) => r.personId === "2");
    assert.equal(ana.presentDays, 1);
    assert.equal(ana.lateMinutes, 0);
    assert.equal(ana.earlyOutMinutes, 0);
    assert.equal(ana.approvedOtMinutes, 480); // 17:00 -> 01:00 = 8h OT, NO early-in OT for UTILITY 07:30
    assert.equal(ana.workedMinutes, 480 + 480);

    // Totals row sums both employees
    assert.equal(res.totals.employeeCount, 2);
    assert.equal(res.totals.presentDays, 4.5);
    assert.equal(res.totals.approvedOtMinutes, 600);
  });

  it("supports Annual Summary mode with 12-month breakdown and respects waived OT", () => {
    const attendanceRows = [
      { id: 1, person_id: "1", event: "time-in", method: "face", device_time: "2026-01-05 06:00:00", attendance_work_date: "2026-01-05", ot_status: "approved", archived: 0 },
      { id: 2, person_id: "1", event: "time-out", method: "face", device_time: "2026-01-05 19:00:00", attendance_work_date: "2026-01-05", ot_status: "approved", archived: 0 },
    ];
    const payrollPeriods = [
      { person_id: "1", period: "2026-01-01_to_2026-01-15", waive_early_in: 1, waive_overtime: 0 },
    ];

    const res = computeAttendanceSummaryServer({
      mode: "annual",
      year: 2026,
      todayYmd: "2026-01-06",
      persons: [persons[0]],
      attendanceRows,
      payrollPeriods,
      settings,
      includeBreakdown: true,
    });

    assert.equal(res.period.mode, "annual");
    assert.equal(res.period.startDate, "2026-01-01");
    assert.equal(res.period.endDate, "2026-12-31");

    const carlo = res.rows[0];
    // 2h early-in OT (06:00->08:00) + 2h afternoon OT (17:00->19:00) = 4h approved OT
    // Because waive_early_in = 1, payable OT = 2h (120m)
    assert.equal(carlo.approvedOtMinutes, 240);
    assert.equal(carlo.payableOtMinutes, 120);
    assert.equal(carlo.monthlyBreakdown.length, 12);
    assert.equal(carlo.monthlyBreakdown[0].monthName, "January");
    assert.equal(carlo.monthlyBreakdown[0].presentDays, 1);
  });

  it("rejects unauthenticated requests to /api/attendance/summary and /api/attendance/summary/breakdown with 401", async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      const getStatus = (reqPath) =>
        new Promise((resolve, reject) => {
          http
            .get(`http://127.0.0.1:${port}${reqPath}`, (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode));
            })
            .on("error", reject);
        });

      assert.equal(await getStatus("/api/attendance/summary?mode=monthly&year=2026&month=12"), 401);
      assert.equal(await getStatus("/api/attendance/summary/breakdown?personId=1&mode=monthly&year=2026&month=12"), 401);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
