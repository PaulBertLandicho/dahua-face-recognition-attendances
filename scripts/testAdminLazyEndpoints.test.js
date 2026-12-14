/**
 * Backend tests for lazy-loaded Admin endpoints:
 *   - GET /api/dashboard/summary
 *   - GET /api/payroll/released-history
 *   - GET /api/payroll/released-history/:id
 *   - GET /api/payroll/activity-logs
 *   - GET /api/payroll/thirteenth-month-data
 *   - GET /api/persons/list
 *   - GET /api/persons/descriptors
 * Run with: node --test scripts/testAdminLazyEndpoints.test.js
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
  payroll_periods: [],
  payroll_released_history: [],
  payroll_activity_logs: [],
  thirteenth_month_payouts: [],
};

function resetDb() {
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
      registration_photo: null,
      descriptor: null,
      created_at: "2026-01-01 00:00:00",
    },
    ...Array.from({ length: 18 }, (_, i) => ({
      id: String(i + 1),
      name: `Employee ${String(i + 1).padStart(2, "0")}`,
      department: i % 2 === 0 ? "IT-STAFF" : "UTILITY",
      daily_rate: 500,
      late_penalty: 10,
      role: "employee",
      approved: 1,
      archived: 0,
      registration_photo: `data:image/jpeg;base64,PHOTO_${i + 1}`,
      descriptor: JSON.stringify(Array(128).fill(0.1)),
      created_at: `2026-09-${String((i % 28) + 1).padStart(2, "0")} 08:00:00`,
    })),
  ];

  db.settings = [{ id: 1, morning_start: "08:00:00", afternoon_end: "17:00:00" }];
  db.department_rates = [
    { department: "IT-STAFF", daily_rate: 500 },
    { department: "UTILITY", daily_rate: 450 },
  ];

  db.attendance = [
    {
      id: 1,
      person_id: "5",
      name: "Employee 05",
      department: "IT-STAFF",
      event: "time-in",
      method: "face",
      device_time: "2026-12-14 07:55:00",
      status: "on-time",
      archived: 0,
      photo: "data:image/jpeg;base64,TODAY_PHOTO",
    },
    {
      id: 2,
      person_id: "1",
      name: "Employee 01",
      department: "IT-STAFF",
      event: "time-in",
      method: "face",
      device_time: "2026-11-20 08:00:00",
      status: "on-time",
      archived: 0,
      photo: "data:image/jpeg;base64,OLD_PHOTO_MUST_NOT_APPEAR",
    },
  ];

  db.payroll_released_history = Array.from({ length: 14 }, (_, i) => ({
    id: `hist-${i + 1}`,
    payroll_period_id: `pp-${i + 1}`,
    person_id: String((i % 5) + 1),
    person_name: `Employee ${String((i % 5) + 1).padStart(2, "0")}`,
    department: i % 2 === 0 ? "IT-STAFF" : "UTILITY",
    period: i < 7 ? "2026-12-01_to_2026-12-15" : "2026-11-16_to_2026-11-30",
    days_present: 10,
    daily_rate: 500,
    late_penalty: 10,
    late_count: 0,
    gross: 5000,
    total_late_deduction: 0,
    total_deductions: 0,
    net: 5000,
    released: 1,
    action: "Period Released",
    released_by: "admin@test.local",
    released_at: `2026-12-${String(14 - Math.min(i, 13)).padStart(2, "0")} 10:00:00`,
    detailed_attendance: JSON.stringify([{ huge: "blob" }]),
  }));

  db.payroll_activity_logs = Array.from({ length: 15 }, (_, i) => ({
    id: `log-${i + 1}`,
    payroll_period_id: `pp-${i + 1}`,
    person_id: String((i % 5) + 1),
    person_name: `Employee ${String((i % 5) + 1).padStart(2, "0")}`,
    released_by: "admin@test.local",
    action: "Period Released",
    timestamp: `2026-12-${String(15 - Math.min(i, 14)).padStart(2, "0")} 09:00:00`,
  }));

  db.payroll_periods = [
    { id: "p26", person_id: "1", period: "2026-12-01_to_2026-12-15", days_present: 10, daily_rate: 500, released: 1 },
    { id: "p27", person_id: "1", period: "2027-01-01_to_2027-01-15", days_present: 11, daily_rate: 500, released: 1 },
    { id: "p28", person_id: "1", period: "2028-01-01_to_2028-01-15", days_present: 12, daily_rate: 500, released: 1 },
  ];

  db.thirteenth_month_payouts = [
    { id: "tm27", person_id: "1", year: 2027, thirteenth_month_pay: 1000 },
    { id: "tm28", person_id: "1", year: 2028, thirteenth_month_pay: 2000 },
  ];
}

const mockPool = {
  async query(sql, params = []) {
    const q = String(sql || "").replace(/\s+/g, " ").trim();

    if (/^SHOW COLUMNS FROM|^SHOW INDEX FROM|^CREATE TABLE|^ALTER TABLE|^CREATE INDEX/i.test(q)) {
      return [[{ Field: "ok", Key_name: "ok" }]];
    }

    // requireAdmin lookup
    if (/FROM persons WHERE id = \?/i.test(q) && !/daily_rate/i.test(q)) {
      const p = db.persons.find((x) => String(x.id) === String(params[0]));
      return [p ? [p] : []];
    }

    // Dashboard queries
    if (/SELECT LEFT\(device_time, 10\) AS day_key, COUNT\(\*\) AS cnt FROM attendance/i.test(q)) {
      const counts = new Map();
      for (const a of db.attendance) {
        const dk = a.device_time.slice(0, 10);
        counts.set(dk, (counts.get(dk) || 0) + 1);
      }
      return [Array.from(counts.entries()).map(([day_key, cnt]) => ({ day_key, cnt }))];
    }
    if (/SELECT COUNT\(\*\) AS total FROM attendance WHERE device_time >= \?/i.test(q)) {
      return [[{ total: db.attendance.length }]];
    }
    if (/FROM attendance WHERE device_time >= \? AND device_time <= \?/i.test(q)) {
      const [s, e] = params;
      return [db.attendance.filter((a) => a.device_time >= s && a.device_time <= e)];
    }
    if (/SELECT id, name, department, registration_photo FROM persons/i.test(q)) {
      return [db.persons.filter((p) => !p.archived).map(({ id, name, department, registration_photo }) => ({ id, name, department, registration_photo }))];
    }
    if (/^SELECT \* FROM settings/i.test(q)) {
      return [db.settings];
    }
    if (/SELECT COUNT\(\*\) AS total FROM payroll_released_history$/i.test(q)) {
      return [[{ total: db.payroll_released_history.length }]];
    }
    if (/FROM payroll_released_history ORDER BY released_at DESC, id DESC LIMIT 10$/i.test(q)) {
      return [db.payroll_released_history.slice(0, 10).map(({ detailed_attendance, ...rest }) => rest)];
    }

    // Released history detail
    if (/^SELECT \* FROM payroll_released_history WHERE id = \?/i.test(q)) {
      const found = db.payroll_released_history.find((r) => r.id === params[0]);
      return [found ? [found] : []];
    }
    if (/FROM persons WHERE id = \? LIMIT 1/i.test(q)) {
      const found = db.persons.find((p) => String(p.id) === String(params[0]));
      return [found ? [found] : []];
    }
    if (/FROM department_rates/i.test(q)) {
      return [db.department_rates];
    }
    if (/FROM attendance WHERE person_id = \? AND \(archived IS NULL OR archived = 0\) AND device_time >= \? AND device_time <= \?/i.test(q)) {
      const [pid, fromDt, toDt] = params;
      return [
        db.attendance
          .filter((a) => String(a.person_id) === String(pid) && a.device_time >= fromDt && a.device_time <= toDt)
          .map(({ photo, ...rest }) => rest),
      ];
    }

    // Released history list + summary + distincts
    if (/SELECT DISTINCT department FROM payroll_released_history/i.test(q)) {
      return [[{ department: "IT-STAFF" }, { department: "UTILITY" }]];
    }
    if (/SELECT DISTINCT period FROM payroll_released_history/i.test(q)) {
      return [[{ period: "2026-12-01_to_2026-12-15" }, { period: "2026-11-16_to_2026-11-30" }]];
    }
    if (/SELECT COUNT\(\*\) AS total, COALESCE\(SUM\(net\), 0\) AS total_net/i.test(q)) {
      return [[{
        total: db.payroll_released_history.length,
        total_net: db.payroll_released_history.reduce((s, r) => s + r.net, 0),
        unique_periods: 2,
      }]];
    }
    if (/FROM payroll_released_history .* LIMIT \? OFFSET \?/i.test(q)) {
      const limit = params[params.length - 2];
      const offset = params[params.length - 1];
      return [
        db.payroll_released_history
          .slice(offset, offset + limit)
          .map(({ detailed_attendance, ...rest }) => rest),
      ];
    }

    // Activity logs
    if (/SELECT COUNT\(\*\) AS total FROM payroll_activity_logs/i.test(q)) {
      return [[{ total: db.payroll_activity_logs.length }]];
    }
    if (/FROM payroll_activity_logs .* LIMIT \? OFFSET \?/i.test(q)) {
      const limit = params[params.length - 2];
      const offset = params[params.length - 1];
      return [db.payroll_activity_logs.slice(offset, offset + limit)];
    }

    // 13th month
    if (/FROM payroll_periods WHERE period LIKE \? OR period LIKE \?/i.test(q)) {
      const prefix = String(params[0] || "").replace("%", "");
      return [db.payroll_periods.filter((p) => p.period.startsWith(prefix))];
    }
    if (/SELECT \* FROM thirteenth_month_payouts WHERE year = \?/i.test(q)) {
      return [db.thirteenth_month_payouts.filter((r) => Number(r.year) === Number(params[0]))];
    }
    if (/SELECT id, name, department, daily_rate, role, archived FROM persons$/i.test(q)) {
      return [db.persons.map(({ id, name, department, daily_rate, role, archived }) => ({ id, name, department, daily_rate, role, archived }))];
    }

    // Persons list & descriptors
    if (/SELECT id, name, descriptor FROM persons WHERE descriptor IS NOT NULL/i.test(q)) {
      return [db.persons.filter((p) => p.descriptor).map(({ id, name, descriptor }) => ({ id, name, descriptor }))];
    }
    if (/^SELECT id FROM persons$/i.test(q)) {
      return [db.persons.map(({ id }) => ({ id }))];
    }
    if (/SELECT id, registration_photo FROM persons WHERE id IN/i.test(q)) {
      const idSet = new Set(params.map(String));
      return [db.persons.filter((p) => idSet.has(String(p.id))).map(({ id, registration_photo }) => ({ id, registration_photo }))];
    }
    if (/FROM persons WHERE \(archived IS NULL OR archived = 0\)/i.test(q)) {
      return [
        db.persons
          .filter((p) => !p.archived)
          .map(({ registration_photo, descriptor, ...rest }) => rest),
      ];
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

function reqJson(baseUrl, pathStr, token = "") {
  return new Promise((resolve, reject) => {
    const url = new URL(pathStr, baseUrl);
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(url, { method: "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data || "{}") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Admin lazy-loading endpoints (Dashboard, Released History, Logs, 13th Month, Persons)", () => {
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

  beforeEach(() => resetDb());

  it("GET /api/dashboard/summary returns pre-aggregated charts, today-only attendance, and 10 released feed items without detailed_attendance", async () => {
    const unauth = await reqJson(baseUrl, "/api/dashboard/summary");
    assert.equal(unauth.status, 401);

    const res = await reqJson(baseUrl, "/api/dashboard/summary?today=2026-12-14", adminToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.charts.day.length, 30);
    assert.equal(res.body.charts.week.length, 12);
    assert.equal(res.body.charts.month.length, 12);
    assert.equal(res.body.todayAttendance.length, 1);
    assert.equal(res.body.todayAttendance[0].person_id, "5");
    assert.equal(res.body.releasedHistory.length, 10);
    assert.equal(res.body.releasedHistoryTotal, 14);
    assert.equal(res.body.releasedHistory.every((r) => !("detailed_attendance" in r)), true);
  });

  it("GET /api/payroll/released-history paginates 10/page without detailed_attendance, and /:id lazily loads cutoff-scoped attendance without photo", async () => {
    const listRes = await reqJson(baseUrl, "/api/payroll/released-history?page=1&pageSize=10", adminToken);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.data.length, 10);
    assert.equal(listRes.body.total, 14);
    assert.equal(listRes.body.totalPages, 2);
    assert.equal(listRes.body.data.every((r) => !("detailed_attendance" in r)), true);

    const detailRes = await reqJson(baseUrl, "/api/payroll/released-history/hist-10", adminToken);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.record.id, "hist-10");
    assert.equal(detailRes.body.attendance.every((a) => !("photo" in a)), true);
  });

  it("GET /api/payroll/activity-logs paginates 10 rows per page", async () => {
    const res = await reqJson(baseUrl, "/api/payroll/activity-logs?page=2&pageSize=10", adminToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 5);
    assert.equal(res.body.total, 15);
    assert.equal(res.body.totalPages, 2);
  });

  it("GET /api/payroll/thirteenth-month-data scopes payroll_periods and payouts strictly to the requested year", async () => {
    const res = await reqJson(baseUrl, "/api/payroll/thirteenth-month-data?year=2027&includeMeta=1", adminToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.year, 2027);
    assert.equal(res.body.payrollPeriods.length, 1);
    assert.equal(res.body.payrollPeriods[0].id, "p27");
    assert.equal(res.body.releasedPayouts.length, 1);
    assert.equal(res.body.releasedPayouts[0].id, "tm27");
    assert.ok(res.body.meta.persons.length > 0);
  });

  it("GET /api/persons/list paginates 15/page, puts Present-today first, omits descriptor, and /descriptors returns vectors on demand", async () => {
    const res = await reqJson(baseUrl, "/api/persons/list?page=1&pageSize=15&today=2026-12-14", adminToken);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 15);
    assert.equal(res.body.total, 19);
    assert.equal(res.body.totalPages, 2);
    assert.equal(res.body.nextAvailableId, "19");
    // Employee 5 clocked in today -> MUST be sorted first!
    assert.equal(res.body.data[0].id, "5");
    assert.equal(res.body.presenceMap["5"].present, true);
    assert.equal(res.body.data.every((p) => !("descriptor" in p)), true);

    const descRes = await reqJson(baseUrl, "/api/persons/descriptors", adminToken);
    assert.equal(descRes.status, 200);
    assert.equal(descRes.body.data.length, 18);
  });
});
