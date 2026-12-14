/**
 * Backend tests for server-side paginated Attendance & Field Attendance endpoints.
 * Run with: node --test scripts/testAttendancePagination.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";
process.env.AUTH_TOKEN_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.FACE_TOKEN_SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const Module = require("node:module");

const db = {
  persons: [],
  attendance: [],
  settings: [],
  department_rates: [],
};

const queryLog = [];

function md5(str) {
  return crypto.createHash("md5").update(String(str || "")).digest("hex");
}

function methodPriority(m) {
  const norm = String(m || "").trim().toLowerCase().replace(/\s+/g, "-");
  if (norm === "face") return 1;
  if (norm === "field-site") return 2;
  if (norm === "admin-entry") return 3;
  return 4;
}

function dateKey(dt) {
  return String(dt || "").slice(0, 10);
}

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
    },
    {
      id: "1",
      name: "Alice Reyes",
      department: "IT-STAFF",
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "2",
      name: "Bob Santos",
      department: "UTILITY",
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "3",
      name: "Carla Cruz",
      department: "SALES",
      role: "employee",
      approved: 1,
      archived: 0,
    },
  ];

  db.settings = [
    {
      id: 1,
      morning_start: "08:00:00",
      morning_end: "11:59:00",
      afternoon_start: "13:00:00",
      afternoon_end: "17:00:00",
      morning_grace_minutes: 15,
      afternoon_grace_minutes: 0,
    },
  ];

  db.department_rates = [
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

  db.attendance = [];
}

function joinAttendanceWithPersons() {
  const personMap = new Map(db.persons.map((p) => [String(p.id), p]));
  return db.attendance.map((a) => {
    const p = personMap.get(String(a.person_id)) || {};
    return {
      ...a,
      person_name: p.name || null,
      person_department: p.department || null,
      joined_name: (p.name && String(p.name).trim()) ? p.name : a.name,
      joined_dept: (p.department && String(p.department).trim()) ? p.department : a.department,
      field_name: (a.name && String(a.name).trim()) ? a.name : p.name,
      field_dept: (a.department && String(a.department).trim()) ? a.department : p.department,
    };
  });
}

function applyWhereForAttendanceJoin(sql, params) {
  let rows = joinAttendanceWithPersons();
  let pIdx = 0;

  // Base person_id check
  if (sql.includes("a.person_id IS NOT NULL")) {
    rows = rows.filter((r) => r.person_id !== null && r.person_id !== undefined && String(r.person_id) !== "");
  }

  // Archived check
  if (sql.includes("a.archived = 1")) {
    rows = rows.filter((r) => Boolean(r.archived));
  } else if (sql.includes("a.archived IS NULL OR a.archived = 0")) {
    rows = rows.filter((r) => !r.archived);
  }

  // Field attendance photo & method!=face checks
  if (sql.includes("a.photo IS NOT NULL") || sql.includes("a.photo > ''")) {
    rows = rows.filter((r) => Boolean(r.photo));
  }
  if (sql.includes("LOWER(TRIM(COALESCE(a.method, ''))) != 'face'") || sql.includes("a.method != 'face'")) {
    rows = rows.filter((r) => String(r.method || "").trim().toLowerCase() !== "face");
  }

  // Indexed device_time range predicates (may appear before or after other filters)
  if (sql.includes("a.device_time >= ? AND a.device_time <= ?")) {
    const startDt = String(params[pIdx++]);
    const endDt = String(params[pIdx++]);
    rows = rows.filter((r) => {
      const dt = String(r.device_time || "");
      return dt >= startDt && dt <= endDt;
    });
  } else if (sql.includes("a.device_time >= ?")) {
    const startDt = String(params[pIdx++]);
    rows = rows.filter((r) => String(r.device_time || "") >= startDt);
  }

  // Attendance search (2 LIKE params) vs Field search (5 LIKE params)
  if (sql.includes("LOWER(COALESCE(p.name, a.name, '')) LIKE LOWER(?)")) {
    const q = String(params[pIdx]).replace(/^%|%$/g, "").toLowerCase();
    pIdx += 2;
    rows = rows.filter(
      (r) =>
        String(r.joined_name || "").toLowerCase().includes(q) ||
        String(r.person_id || "").toLowerCase().includes(q)
    );
  } else if (sql.includes("LOWER(COALESCE(a.name, '')) LIKE LOWER(?)")) {
    const q = String(params[pIdx]).replace(/^%|%$/g, "").toLowerCase();
    pIdx += 5;
    rows = rows.filter(
      (r) =>
        String(r.field_name || "").toLowerCase().includes(q) ||
        String(r.person_id || "").toLowerCase().includes(q) ||
        String(r.field_dept || "").toLowerCase().includes(q)
    );
  }

  if (sql.includes("a.event = ?")) {
    const ev = params[pIdx++];
    rows = rows.filter((r) => r.event === ev);
  }

  if (sql.includes("COALESCE(NULLIF(p.department, ''), a.department) = ?")) {
    const dept = params[pIdx++];
    rows = rows.filter((r) => r.joined_dept === dept);
  } else if (sql.includes("COALESCE(NULLIF(a.department, ''), p.department) = ?")) {
    const dept = params[pIdx++];
    rows = rows.filter((r) => r.field_dept === dept);
  }

  if (sql.includes("LOWER(REPLACE(TRIM(COALESCE(a.method, '')), ' ', '-')) = ?")) {
    const m = params[pIdx++];
    rows = rows.filter(
      (r) => String(r.method || "").trim().toLowerCase().replace(/\s+/g, "-") === m
    );
  }

  if (sql.includes("DATE(a.device_time) = ?")) {
    const d = params[pIdx++];
    rows = rows.filter((r) => dateKey(r.device_time) === d);
  } else if (sql.includes("DATE(a.device_time) >= ?")) {
    const d = params[pIdx++];
    rows = rows.filter((r) => dateKey(r.device_time) >= d);
  }

  const dateInMatch = sql.match(/DATE_FORMAT\(a\.device_time, '%Y-%m-%d'\) IN \(([^)]+)\)/);
  if (dateInMatch) {
    const count = dateInMatch[1].split(",").length;
    const allowedDates = new Set(params.slice(pIdx, pIdx + count));
    pIdx += count;
    rows = rows.filter((r) => allowedDates.has(dateKey(r.device_time)));
  }

  return { rows, nextParamIdx: pIdx };
}

const mockPool = {
  async query(sql, params = []) {
    const trimmed = String(sql || "").trim();
    queryLog.push({ sql: trimmed, params });

    if (/^(CREATE|ALTER|DROP|SHOW|OPTIMIZE|DELETE)/i.test(trimmed)) {
      return [[], []];
    }

    // Auth lookup for requireAdmin
    if (/FROM\s+`?persons`?\s+WHERE\s+`?id`?\s*=\s*\?/i.test(trimmed)) {
      const id = String(params[0]);
      return [db.persons.filter((p) => String(p.id) === id), []];
    }

    if (/FROM\s+settings/i.test(trimmed)) {
      return [db.settings.slice(0, 1), []];
    }

    if (/FROM\s+department_rates/i.test(trimmed)) {
      return [db.department_rates.slice(), []];
    }

    // Phase 2 photo lookup by IDs
    if (/^SELECT id, photo FROM attendance WHERE id IN/i.test(trimmed)) {
      const idSet = new Set(params.map(String));
      return [
        db.attendance
          .filter((a) => idSet.has(String(a.id)))
          .map((a) => ({ id: a.id, photo: a.photo ?? null })),
        [],
      ];
    }

    // Attendance queries (with or without LEFT JOIN persons)
    if (/FROM\s+attendance\s+a\b/i.test(trimmed)) {
      const { rows, nextParamIdx } = applyWhereForAttendanceJoin(trimmed, params);

      // Summary count for field days
      if (/COUNT\(DISTINCT DATE_FORMAT/i.test(trimmed)) {
        const distinctDays = new Set(rows.map((r) => dateKey(r.device_time)));
        return [[{ total_days: distinctDays.size, total_records: rows.length }], []];
      }

      // Simple COUNT(*)
      if (/^SELECT COUNT\(\*\) AS total/i.test(trimmed)) {
        return [[{ total: rows.length }], []];
      }

      // Single-pass GROUP BY date_key with COUNT(*) AS cnt
      if (/GROUP BY date_key/i.test(trimmed)) {
        const asc = /ORDER BY date_key ASC/i.test(trimmed);
        const counts = new Map();
        for (const r of rows) {
          const dk = dateKey(r.device_time);
          counts.set(dk, (counts.get(dk) || 0) + 1);
        }
        const entries = Array.from(counts.entries()).sort((a, b) =>
          asc ? a[0].localeCompare(b[0]) : b[0].localeCompare(a[0])
        );
        return [entries.map(([date_key, cnt]) => ({ date_key, cnt })), []];
      }

      // Sorting
      const isMethodPriorityOrder = /CASE LOWER\(REPLACE/i.test(trimmed);
      const isAsc = /a\.device_time ASC/i.test(trimmed);
      rows.sort((a, b) => {
        if (isMethodPriorityOrder) {
          const md = methodPriority(a.method) - methodPriority(b.method);
          if (md !== 0) return md;
        }
        const tCmp = String(a.device_time || "").localeCompare(String(b.device_time || ""));
        if (tCmp !== 0) return isAsc ? tCmp : -tCmp;
        return isAsc ? Number(a.id) - Number(b.id) : Number(b.id) - Number(a.id);
      });

      // Limit / Offset
      let sliced = rows;
      if (/LIMIT \? OFFSET \?/i.test(trimmed)) {
        const limit = Number(params[nextParamIdx]);
        const offset = Number(params[nextParamIdx + 1] || 0);
        sliced = rows.slice(offset, offset + limit);
      } else if (/LIMIT \?/i.test(trimmed)) {
        const limit = Number(params[nextParamIdx]);
        sliced = rows.slice(0, limit);
      }

      const includePhoto = /,\s*a\.photo\b/i.test(trimmed);
      const includePhotoHash = /AS photo_hash/i.test(trimmed);
      const includeHasPhoto = /1 AS has_photo/i.test(trimmed);
      const isFieldQuery = /COALESCE\(NULLIF\(a\.name, ''\), p\.name\)/i.test(trimmed);

      const projected = sliced.map((r) => {
        const out = {
          id: r.id,
          person_id: r.person_id,
          name: isFieldQuery ? r.field_name : r.joined_name,
          person_name: r.person_name,
          department: isFieldQuery ? r.field_dept : r.joined_dept,
          person_department: r.person_department,
          event: r.event,
          method: r.method,
          point: r.point ?? null,
          device_time: r.device_time,
          status: r.status,
          archived: r.archived ?? 0,
          notes: r.notes ?? null,
        };
        if (includePhoto) out.photo = r.photo ?? null;
        if (includePhotoHash) out.photo_hash = r.photo ? md5(r.photo) : null;
        if (includeHasPhoto) out.has_photo = 1;
        return out;
      });

      return [projected, []];
    }

    return [[], []];
  },
  async getConnection() {
    return { query: mockPool.query, release() {} };
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "mysql2/promise") {
    return { createPool: () => mockPool };
  }
  return originalLoad.apply(this, arguments);
};

delete require.cache[require.resolve("../server.js")];
const origSetInterval = global.setInterval;
const timers = [];
global.setInterval = (...args) => {
  const handle = origSetInterval(...args);
  if (handle && typeof handle.unref === "function") handle.unref();
  timers.push(handle);
  return handle;
};

const {
  app,
  signStaffJwt,
  clearAuthUserCache,
  computeAttendanceStatusServer,
  groupFieldAttendanceCards,
} = require("../server.js");

let server;
let baseUrl;
let adminToken;

function requestJson(path, { token = adminToken } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(`${baseUrl}${path}`, { method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body || "{}") });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("Server-side lazy pagination for Attendance & Field Attendance", () => {
  before(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    timers.forEach((t) => clearInterval(t));
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    resetDb();
    clearAuthUserCache();
    adminToken = signStaffJwt(db.persons[0]);
  });

  it("rejects unauthenticated requests with 401", async () => {
    const r1 = await requestJson("/api/attendance/records?page=1&pageSize=10", { token: null });
    const r2 = await requestJson("/api/field-attendance/days?page=1&pageSize=10", { token: null });
    const r3 = await requestJson("/api/field-attendance/records?page=1&pageSize=10", { token: null });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 401);
  });

  it("GET /api/attendance/records returns only 10 records per page with method-priority sorting", async () => {
    // Seed 25 active records across face, field-site, admin-entry + 2 archived records
    for (let i = 1; i <= 15; i++) {
      const day = String(i).padStart(2, "0");
      db.attendance.push({
        id: i,
        person_id: "1",
        name: "Alice Reyes",
        department: "IT-STAFF",
        event: "time-in",
        method: "face",
        device_time: `2026-12-${day} 08:05:00`,
        status: "on-time",
        archived: 0,
        photo: `data:image/jpeg;base64,FACE_${i}`,
      });
    }
    for (let i = 16; i <= 25; i++) {
      const day = String(i - 10).padStart(2, "0");
      db.attendance.push({
        id: i,
        person_id: "2",
        name: "Bob Santos",
        department: "UTILITY",
        event: "time-in",
        method: "field-site",
        device_time: `2026-12-${day} 07:30:00`,
        status: "on-time",
        archived: 0,
        photo: `data:image/jpeg;base64,FIELD_${i}`,
      });
    }
    db.attendance.push({
      id: 99,
      person_id: "3",
      name: "Carla Cruz",
      department: "SALES",
      event: "time-in",
      method: "face",
      device_time: "2026-12-01 09:00:00",
      status: "late",
      archived: 1,
      photo: null,
    });

    const page1 = await requestJson("/api/attendance/records?page=1&pageSize=10");
    assert.equal(page1.status, 200);
    assert.equal(page1.body.total, 25);
    assert.equal(page1.body.totalPages, 3);
    assert.equal(page1.body.page, 1);
    assert.equal(page1.body.data.length, 10);
    // Method priority: face comes before field-site, newest first
    assert.equal(page1.body.data[0].id, 15);
    assert.equal(page1.body.data[9].id, 6);

    const page2 = await requestJson("/api/attendance/records?page=2&pageSize=10");
    assert.equal(page2.status, 200);
    assert.equal(page2.body.data.length, 10);
    assert.equal(page2.body.data[0].id, 5); // remaining 5 face records, then 5 field-site records
    assert.equal(page2.body.data[5].method, "field-site");

    const archivedRes = await requestJson("/api/attendance/records?page=1&pageSize=10&archived=1");
    assert.equal(archivedRes.status, 200);
    assert.equal(archivedRes.body.total, 1);
    assert.equal(archivedRes.body.data[0].id, 99);
  });

  it("GET /api/attendance/records filters by dynamic status and omits photo on export=1", async () => {
    db.attendance.push(
      {
        id: 1,
        person_id: "1",
        name: "Alice Reyes",
        department: "IT-STAFF",
        event: "time-in",
        method: "face",
        device_time: "2026-12-10 08:30:00", // late (> 08:15)
        status: "on-time", // intentionally stale DB status to verify dynamic evaluation
        archived: 0,
        photo: "data:image/jpeg;base64,HEAVY_PHOTO_1",
      },
      {
        id: 2,
        person_id: "2",
        name: "Bob Santos",
        department: "UTILITY",
        event: "time-in",
        method: "face",
        device_time: "2026-12-10 07:45:00", // on-time for UTILITY (07:00-08:00)
        status: "on-time",
        archived: 0,
        photo: "data:image/jpeg;base64,HEAVY_PHOTO_2",
      }
    );

    const lateRes = await requestJson("/api/attendance/records?page=1&pageSize=10&status=late");
    assert.equal(lateRes.status, 200);
    assert.equal(lateRes.body.total, 1);
    assert.equal(lateRes.body.data[0].id, 1);
    assert.equal(lateRes.body.data[0].photo, "data:image/jpeg;base64,HEAVY_PHOTO_1");

    const exportRes = await requestJson("/api/attendance/records?export=1");
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.body.data.length, 2);
    assert.equal(exportRes.body.data[0].photo, undefined);
  });

  it("GET /api/field-attendance/days paginates 10 days/page without sending Base64 photos and preserves group cards", async () => {
    // Seed 12 distinct field days; day 12 has a 2-person group punch sharing one photo
    for (let d = 1; d <= 12; d++) {
      const day = String(d).padStart(2, "0");
      const sharedPhoto = `data:image/jpeg;base64,STORE_PHOTO_DAY_${day}`;
      db.attendance.push({
        id: d * 10 + 1,
        person_id: "1",
        name: "Alice Reyes",
        department: "IT-STAFF",
        event: "time-in",
        method: "field-site",
        point: "8.4734, 124.6377",
        device_time: `2026-12-${day} 08:00:00`,
        status: "on-time",
        archived: 0,
        photo: sharedPhoto,
      });
      if (d === 12) {
        db.attendance.push({
          id: d * 10 + 2,
          person_id: "3",
          name: "Carla Cruz",
          department: "SALES",
          event: "time-in",
          method: "field-site",
          point: "8.4734, 124.6377",
          device_time: `2026-12-${day} 08:01:00`,
          status: "on-time",
          archived: 0,
          photo: sharedPhoto,
        });
      }
    }
    // Terminal face scan (must be excluded from field attendance)
    db.attendance.push({
      id: 999,
      person_id: "1",
      name: "Alice Reyes",
      department: "IT-STAFF",
      event: "time-in",
      method: "face",
      device_time: "2026-12-13 08:00:00",
      status: "on-time",
      archived: 0,
      photo: "data:image/jpeg;base64,SHOULD_EXCLUDE",
    });

    const daysPage1 = await requestJson("/api/field-attendance/days?page=1&pageSize=10");
    assert.equal(daysPage1.status, 200);
    assert.equal(daysPage1.body.totalDays, 12);
    assert.equal(daysPage1.body.totalRecords, 13);
    assert.equal(daysPage1.body.totalPages, 2);
    assert.equal(daysPage1.body.days.length, 10);
    assert.equal(daysPage1.body.days[0].dateKey, "2026-12-12");
    // Shared group punch counts as 1 card with 2 unique members
    assert.equal(daysPage1.body.days[0].cardCount, 1);
    assert.equal(daysPage1.body.days[0].uniqueMembers.length, 2);
    // Ensure NO Base64 photo leaked into the day summary response
    assert.equal(JSON.stringify(daysPage1.body).includes("STORE_PHOTO_DAY_"), false);

    // Lazily load cards ONLY for 2026-12-12
    const dayCards = await requestJson("/api/field-attendance/day-cards?dates=2026-12-12");
    assert.equal(dayCards.status, 200);
    assert.equal(dayCards.body.cardsByDate["2026-12-12"].length, 1);
    assert.equal(dayCards.body.cardsByDate["2026-12-12"][0].members.length, 2);
    assert.equal(
      dayCards.body.cardsByDate["2026-12-12"][0].photo,
      "data:image/jpeg;base64,STORE_PHOTO_DAY_12"
    );
  });

  it("GET /api/field-attendance/records paginates 10 rows per page for Table view and omits photos on export", async () => {
    for (let i = 1; i <= 14; i++) {
      const day = String(i).padStart(2, "0");
      db.attendance.push({
        id: i,
        person_id: "1",
        name: "Alice Reyes",
        department: "IT-STAFF",
        event: "time-in",
        method: "field-site",
        point: "8.4734, 124.6377",
        device_time: `2026-12-${day} 08:00:00`,
        status: "on-time",
        archived: 0,
        photo: `data:image/jpeg;base64,P_${i}`,
      });
    }

    const p1 = await requestJson("/api/field-attendance/records?page=1&pageSize=10");
    assert.equal(p1.status, 200);
    assert.equal(p1.body.total, 14);
    assert.equal(p1.body.totalPages, 2);
    assert.equal(p1.body.data.length, 10);
    assert.equal(p1.body.data[0].photo, "data:image/jpeg;base64,P_14");

    const p2 = await requestJson("/api/field-attendance/records?page=2&pageSize=10");
    assert.equal(p2.status, 200);
    assert.equal(p2.body.data.length, 4);

    const exp = await requestJson("/api/field-attendance/records?export=1");
    assert.equal(exp.status, 200);
    assert.equal(exp.body.data.length, 14);
    assert.equal(exp.body.data[0].photo, undefined);
    assert.equal(exp.body.data[0].has_photo, 1);
  });

  it("pure helpers computeAttendanceStatusServer & groupFieldAttendanceCards work accurately", () => {
    const status = computeAttendanceStatusServer(
      { device_time: "2026-12-10 07:45:00", event: "time-in", department: "UTILITY" },
      db.settings[0],
      db.department_rates
    );
    assert.equal(status, "on-time");

    const cards = groupFieldAttendanceCards(
      [
        { id: 1, person_id: "1", event: "time-in", device_time: "2026-12-10 08:00:00", photo: "IMG_A" },
        { id: 2, person_id: "2", event: "time-in", device_time: "2026-12-10 08:02:00", photo: "IMG_A" },
        { id: 3, person_id: "3", event: "time-in", device_time: "2026-12-10 08:20:00", photo: "IMG_A" },
      ],
      { usePhotoHash: false }
    );
    assert.equal(cards.length, 2);
    assert.equal(cards[0].members.length, 2);
    assert.equal(cards[1].members.length, 1);
  });
});
