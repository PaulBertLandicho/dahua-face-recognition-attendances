/**
 * Backend tests for cutoff-scoped lazy-loaded Payroll endpoints:
 *   - GET  /api/payroll/period-data
 *   - POST /api/payroll/period-sync
 * Run with: node --test scripts/testPayrollLazyLoading.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";
process.env.AUTH_TOKEN_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.FACE_TOKEN_SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");

const db = {
  persons: [],
  attendance: [],
  department_rates: [],
  settings: [],
  holidays: [],
  payroll_periods: [],
  expenses: [],
  leave_requests: [],
};

const queryLog = [];

function resetDb() {
  queryLog.length = 0;
  db.persons = [
    {
      id: "admin-1",
      name: "Admin User",
      department: "ADMIN",
      email: "admin@test.local",
      role: "admin",
      approved: 1,
      archived: 0,
      token_version: 1,
      daily_rate: 0,
      late_penalty: 0,
      registration_photo: "data:image/jpeg;base64,HUGE_ADMIN_PHOTO",
    },
    {
      id: "1",
      name: "Alice Reyes",
      department: "IT-STAFF",
      role: "employee",
      approved: 1,
      archived: 0,
      daily_rate: 500,
      late_penalty: 10,
      sss: "123",
      pag_ibig: "456",
      philhealth: "789",
      cash_advance: 0,
      registration_photo: "data:image/jpeg;base64,HUGE_ALICE_PHOTO",
    },
    {
      id: "2",
      name: "Bob Santos",
      department: "UTILITY",
      role: "employee",
      approved: 1,
      archived: 0,
      daily_rate: 450,
      late_penalty: 10,
      sss: "",
      pag_ibig: "",
      philhealth: "",
      cash_advance: 0,
      registration_photo: "data:image/jpeg;base64,HUGE_BOB_PHOTO",
    },
  ];

  db.department_rates = [
    { department: "IT-STAFF", daily_rate: 500, sss: 100, pag_ibig: 50, philhealth: 75 },
    { department: "UTILITY", daily_rate: 450, sss: 0, pag_ibig: 0, philhealth: 0 },
  ];

  db.settings = [
    {
      id: 1,
      morning_start: "08:00:00",
      afternoon_end: "17:00:00",
      morning_grace_minutes: 15,
      afternoon_grace_minutes: 0,
    },
  ];

  db.holidays = [
    { id: 1, date: "2026-11-30", type: "regular", department: "", description: "Bonifacio Day" },
  ];

  db.attendance = [
    // Old October record (must NOT be returned for Dec 1-15!)
    {
      id: 1,
      person_id: "1",
      name: "Alice Reyes",
      event: "time-in",
      method: "face",
      device_time: "2026-10-10 08:00:00",
      status: "on-time",
      ot_status: "pending",
      archived: 0,
      photo: "data:image/jpeg;base64,SHOULD_NEVER_BE_SELECTED",
    },
    // Nov 27 record (inside ±14d lookback for Nov 30 holiday, outside Dec 1-15)
    {
      id: 2,
      person_id: "1",
      name: "Alice Reyes",
      event: "time-in",
      method: "face",
      device_time: "2026-11-27 08:00:00",
      status: "on-time",
      ot_status: "pending",
      archived: 0,
      photo: "data:image/jpeg;base64,SHOULD_NEVER_BE_SELECTED",
    },
    // Dec 10 records (active cutoff Dec 1-15)
    {
      id: 3,
      person_id: "1",
      name: "Alice Reyes",
      event: "time-in",
      method: "face",
      device_time: "2026-12-10 08:00:00",
      status: "on-time",
      ot_status: "pending",
      archived: 0,
      photo: "data:image/jpeg;base64,SHOULD_NEVER_BE_SELECTED",
    },
    {
      id: 4,
      person_id: "1",
      name: "Alice Reyes",
      event: "time-out",
      method: "face",
      device_time: "2026-12-10 17:00:00",
      status: "on-time",
      ot_status: "pending",
      archived: 0,
      photo: "data:image/jpeg;base64,SHOULD_NEVER_BE_SELECTED",
    },
  ];

  db.payroll_periods = [
    {
      id: "pp-dec-1",
      person_id: "1",
      period: "2026-12-01_to_2026-12-15",
      days_present: 1,
      daily_rate: 500,
      late_penalty: 10,
      late_count: 0,
      gross: 500,
      total_late_deduction: 0,
      total_deductions: 225,
      net: 275,
      released: 0,
    },
    {
      id: "pp-nov-1",
      person_id: "1",
      period: "2026-11-16_to_2026-11-30",
      days_present: 10,
      daily_rate: 500,
      late_penalty: 10,
      late_count: 0,
      gross: 5000,
      total_late_deduction: 0,
      total_deductions: 225,
      net: 4775,
      released: 1,
    },
  ];

  db.expenses = [
    { id: 1, person_id: "1", period: "2026-12-01_to_2026-12-15", item_name: "Coffee", amount: 50, expense_date: "2026-12-05" },
    { id: 2, person_id: "1", period: "2026-11-16_to_2026-11-30", item_name: "Uniform", amount: 250, expense_date: "2026-11-20" },
  ];

  db.leave_requests = [
    {
      id: 101,
      person_id: "1",
      employee_name: "Alice Reyes",
      department: "IT-STAFF",
      leave_type: "Sick",
      other_leave_type: null,
      start_date: "2026-12-11",
      end_date: "2026-12-11",
      duration_type: "full_day",
      total_days: 1,
      status: "approved",
      archived: 0,
    },
    {
      id: 102,
      person_id: "2",
      employee_name: "Bob Santos",
      department: "UTILITY",
      leave_type: "Vacation",
      other_leave_type: null,
      start_date: "2026-12-12",
      end_date: "2026-12-12",
      duration_type: "full_day",
      total_days: 1,
      status: "submitted", // NOT approved -> must not appear in payroll approvedLeaves
      archived: 0,
    },
  ];
}

const mockPool = {
  async query(sql, params = []) {
    const normalized = String(sql || "").replace(/\s+/g, " ").trim();
    queryLog.push({ sql: normalized, params: [...(params || [])] });

    if (/^SHOW COLUMNS FROM/i.test(normalized)) {
      if (/FROM payroll_periods/i.test(normalized)) {
        return [[{ Field: "waive_early_in" }, { Field: "waive_overtime" }]];
      }
      return [[{ Field: "ot_status" }, { Field: "notes" }, { Field: "token_version" }, { Field: "card_no" }, { Field: "updated_at" }]];
    }
    if (/^SHOW INDEX FROM/i.test(normalized)) {
      return [[{ Key_name: "idx_ok" }]];
    }
    if (/^CREATE TABLE|^ALTER TABLE|^CREATE INDEX/i.test(normalized)) {
      return [[{ affectedRows: 0 }]];
    }

    // requireAdmin lookup
    if (/FROM persons WHERE id = \?/i.test(normalized)) {
      const p = db.persons.find((x) => String(x.id) === String(params[0]));
      return [p ? [p] : []];
    }

    // SELECT MAX(device_time) AS latest_time FROM attendance
    if (/SELECT MAX\(device_time\) AS latest_time FROM attendance/i.test(normalized)) {
      const latest = db.attendance.reduce(
        (max, r) => (r.device_time > max ? r.device_time : max),
        ""
      );
      return [[{ latest_time: latest || null }]];
    }

    // SELECT persons (without registration_photo)
    if (/^SELECT id, name, department, daily_rate/i.test(normalized) && /FROM persons$/i.test(normalized)) {
      return [
        db.persons.map(({ id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance }) => ({
          id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance,
        })),
      ];
    }

    if (/^SELECT \* FROM department_rates/i.test(normalized)) {
      return [db.department_rates];
    }

    if (/^SELECT \* FROM settings/i.test(normalized)) {
      return [db.settings];
    }

    if (/FROM holidays WHERE date >= \? AND date <= \?/i.test(normalized)) {
      const [s, e] = params;
      return [db.holidays.filter((h) => h.date >= s && h.date <= e)];
    }

    if (/FROM leave_requests/i.test(normalized) && /start_date <= \? AND end_date >= \?/i.test(normalized)) {
      const [endDate, startDate] = params;
      const rows = (db.leave_requests || []).filter(
        (lr) =>
          !lr.archived &&
          String(lr.status || "").toLowerCase() === "approved" &&
          lr.start_date <= endDate &&
          lr.end_date >= startDate
      );
      return [rows];
    }

    if (/^SELECT \* FROM holidays/i.test(normalized)) {
      return [db.holidays];
    }

    // Scoped attendance query for payroll
    if (/FROM attendance WHERE device_time >= \? AND device_time <= \?/i.test(normalized)) {
      const [fromDt, toDt] = params;
      const rows = db.attendance
        .filter((a) => a.device_time >= fromDt && a.device_time <= toDt)
        .map(({ photo, ...rest }) => rest);
      return [rows];
    }

    // Scoped payroll_periods query
    if (/^SELECT \* FROM payroll_periods WHERE period = \?/i.test(normalized)) {
      return [db.payroll_periods.filter((r) => r.period === params[0])];
    }

    // Scoped expenses query
    if (/FROM expenses WHERE period = \?/i.test(normalized)) {
      const [periodKey, sDate, eDate] = params;
      return [
        db.expenses.filter(
          (e) =>
            e.period === periodKey ||
            (e.expense_date && e.expense_date >= sDate && e.expense_date <= eDate)
        ),
      ];
    }

    // UPDATE payroll_periods in period-sync
    if (/^UPDATE payroll_periods SET/i.test(normalized)) {
      const [days_present, daily_rate, late_penalty, late_count, gross, total_late_deduction, total_deductions, net, id] = params;
      const target = db.payroll_periods.find((r) => String(r.id) === String(id));
      if (target && !target.released) {
        Object.assign(target, {
          days_present,
          daily_rate,
          late_penalty,
          late_count,
          gross,
          total_late_deduction,
          total_deductions,
          net,
        });
      }
      return [{ affectedRows: target && !target.released ? 1 : 0 }];
    }

    // INSERT INTO payroll_periods in period-sync
    if (/^INSERT INTO payroll_periods/i.test(normalized)) {
      const [person_id, period, days_present, daily_rate, late_penalty, late_count, gross, total_late_deduction, total_deductions, net] = params;
      const existing = db.payroll_periods.find(
        (r) => String(r.person_id) === String(person_id) && r.period === period
      );
      if (existing) {
        if (!existing.released) {
          Object.assign(existing, {
            days_present,
            daily_rate,
            late_penalty,
            late_count,
            gross,
            total_late_deduction,
            total_deductions,
            net,
          });
        }
      } else {
        db.payroll_periods.push({
          id: `pp-new-${db.payroll_periods.length + 1}`,
          person_id,
          period,
          days_present,
          daily_rate,
          late_penalty,
          late_count,
          gross,
          total_late_deduction,
          total_deductions,
          net,
          released: 0,
        });
      }
      return [{ affectedRows: 1 }];
    }

    return [[]];
  },
  async getConnection() {
    return { release() {} };
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "mysql2/promise") {
    return { createPool: () => mockPool };
  }
  return origLoad.apply(this, arguments);
};

const serverMod = require("../server");
Module._load = origLoad;

function requestJson(baseUrl, path, { method = "GET", token = "", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payloadStr = null;
    if (body !== null) {
      payloadStr = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payloadStr);
    }
    const req = http.request(url, { method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data || "{}") });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    if (payloadStr) req.write(payloadStr);
    req.end();
  });
}

describe("Payroll lazy loading endpoints", () => {
  let srv;
  let baseUrl;
  let adminToken;

  before(async () => {
    resetDb();
    srv = http.createServer(serverMod.app);
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
    adminToken = serverMod.signStaffJwt({
      id: "admin-1",
      email: "admin@test.local",
      role: "admin",
      token_version: 1,
    });
  });

  after(async () => {
    await new Promise((resolve) => srv.close(resolve));
  });

  beforeEach(() => {
    resetDb();
  });

  it("rejects unauthenticated requests to /api/payroll/period-data with 401", async () => {
    const res = await requestJson(baseUrl, "/api/payroll/period-data");
    assert.equal(res.status, 401);
  });

  it("initial load resolves latest cutoff via MAX(device_time), omits photos, and returns ONLY active cutoff data", async () => {
    const res = await requestJson(baseUrl, "/api/payroll/period-data?includeMeta=1", {
      token: adminToken,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.period, {
      startDate: "2026-12-01",
      endDate: "2026-12-15",
      key: "2026-12-01_to_2026-12-15",
    });
    assert.equal(res.body.attendanceWindow.hasHolidayLookback, false);
    // Only the 2 Dec 10 attendance rows (NOT Oct 10 or Nov 27!)
    assert.equal(res.body.attendance.length, 2);
    assert.equal(res.body.attendance.every((r) => !("photo" in r)), true);
    // Only the Dec 1-15 payroll_period and expense (NOT Nov 16-30!)
    assert.equal(res.body.payrollPeriods.length, 1);
    assert.equal(res.body.payrollPeriods[0].period, "2026-12-01_to_2026-12-15");
    assert.equal(res.body.expenses.length, 1);
    assert.equal(res.body.expenses[0].item_name, "Coffee");
    // Only approved leave inside Dec 1-15 is returned (pending/submitted leaves excluded!)
    assert.equal(res.body.approvedLeaves.length, 1);
    assert.equal(res.body.approvedLeaves[0].id, 101);
    assert.equal(res.body.approvedLeaves[0].leave_type, "Sick");
    // Meta persons omit registration_photo
    assert.ok(res.body.meta);
    assert.equal(res.body.meta.persons.length, 3);
    assert.equal(res.body.meta.persons.every((p) => !("registration_photo" in p)), true);
  });

  it("expands attendance window by ±14 days ONLY when a holiday falls inside the requested cutoff", async () => {
    const res = await requestJson(
      baseUrl,
      "/api/payroll/period-data?startDate=2026-11-16&endDate=2026-11-30&includeMeta=0",
      { token: adminToken }
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.meta, undefined);
    assert.equal(res.body.attendanceWindow.hasHolidayLookback, true);
    assert.equal(res.body.attendanceWindow.from, "2026-11-02 00:00:00");
    assert.equal(res.body.attendanceWindow.to, "2026-12-14 23:59:59");
    // Includes Nov 27 + Dec 10 (for post-holiday check), excludes Oct 10!
    assert.equal(res.body.attendance.length, 3);
    assert.equal(res.body.expenses.length, 1);
    assert.equal(res.body.expenses[0].item_name, "Uniform");
  });

  it("POST /api/payroll/period-sync updates non-released rows, inserts new ones, and never overwrites released rows", async () => {
    const res = await requestJson(baseUrl, "/api/payroll/period-sync", {
      method: "POST",
      token: adminToken,
      body: {
        period: "2026-12-01_to_2026-12-15",
        rows: [
          {
            id: "pp-dec-1",
            person_id: "1",
            days_present: 2,
            daily_rate: 500,
            late_penalty: 10,
            late_count: 0,
            gross: 1000,
            total_late_deduction: 0,
            total_deductions: 225,
            net: 775,
          },
          {
            person_id: "2",
            days_present: 1,
            daily_rate: 450,
            late_penalty: 10,
            late_count: 0,
            gross: 450,
            total_late_deduction: 0,
            total_deductions: 0,
            net: 450,
          },
        ],
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.synced, 2);
    assert.equal(res.body.payrollPeriods.length, 2);
    const alice = res.body.payrollPeriods.find((r) => String(r.person_id) === "1");
    const bob = res.body.payrollPeriods.find((r) => String(r.person_id) === "2");
    assert.equal(alice.gross, 1000);
    assert.equal(bob.net, 450);

    // Attempt to overwrite released Nov row must not modify it
    const resReleased = await requestJson(baseUrl, "/api/payroll/period-sync", {
      method: "POST",
      token: adminToken,
      body: {
        period: "2026-11-16_to_2026-11-30",
        rows: [{ id: "pp-nov-1", person_id: "1", days_present: 99, gross: 99999, net: 99999 }],
      },
    });
    assert.equal(resReleased.status, 200);
    assert.equal(resReleased.body.payrollPeriods[0].gross, 5000);
  });
});
