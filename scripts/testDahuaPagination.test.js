/**
 * Unit tests for Dahua AccessControlCardRec pagination (beyond the 1,024-record cap)
 * and bulk-prechecked attendance sync in server.js.
 *
 * Run with: node --test scripts/testDahuaPagination.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Mock mysql2/promise before loading server.js so tests run without a live MySQL instance
const recordedQueries = [];
let mockExistingRows = [];
let mockInsertedRows = [];

const mockPool = {
  async query(sql, params = []) {
    const trimmed = String(sql || "").trim();
    const upper = trimmed.toUpperCase();
    if (
      upper.startsWith("CREATE TABLE") ||
      upper.startsWith("ALTER TABLE") ||
      upper.startsWith("SHOW COLUMNS") ||
      upper.startsWith("DROP TRIGGER") ||
      upper.startsWith("CREATE TRIGGER") ||
      upper.startsWith("UPDATE DEPARTMENT_RATES") ||
      upper.startsWith("INSERT IGNORE INTO DAHUA_DEVICE_STATUS") ||
      upper.startsWith("DELETE FROM DAHUA_PENDING_")
    ) {
      return [[], []];
    }

    recordedQueries.push({ sql: trimmed, params });

    if (upper.startsWith("SELECT PERSON_ID, EVENT, DEVICE_TIME")) {
      return [mockExistingRows, []];
    }
    if (upper.startsWith("SELECT OT_STATUS FROM ATTENDANCE")) {
      return [[], []];
    }
    if (upper.startsWith("DELETE FROM ATTENDANCE")) {
      return [{ affectedRows: 0 }, []];
    }
    if (upper.startsWith("INSERT IGNORE INTO PERSONS")) {
      return [{ affectedRows: 1 }, []];
    }
    if (upper.startsWith("INSERT IGNORE INTO ATTENDANCE")) {
      mockInsertedRows.push({
        person_id: params[0],
        name: params[1],
        event: params[2],
        point: params[3],
        method: params[4],
        device_time: params[5],
        status: params[6],
        ot_status: params[7],
      });
      return [{ affectedRows: 1, insertId: mockInsertedRows.length }, []];
    }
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

const {
  fetchDahuaAttendanceRecordsWithFetcher,
  syncDeduplicatedAttendanceToDb,
  dedupeDahuaAttendanceByPersonDay,
  computeAttendanceStatusServer,
} = require("../server");

function serializeDahuaRecords(records) {
  const lines = [`found=${records.length}`];
  records.forEach((rec, i) => {
    for (const [k, v] of Object.entries(rec)) {
      lines.push(`records[${i}].${k}=${v}`);
    }
  });
  return lines.join("\r\n");
}

function makeSyntheticRecords(totalCount, baseEpoch = 1790000000, stepSec = 60) {
  const list = [];
  for (let i = 0; i < totalCount; i++) {
    list.push({
      RecNo: String(i + 1),
      UserID: String((i % 14) + 1),
      CardName: `Emp${(i % 14) + 1}`,
      CreateTime: String(baseEpoch + i * stepSec),
      Method: "15",
      Type: "Entry",
    });
  }
  return list;
}

describe("Dahua AccessControlCardRec pagination", () => {
  it("returns all records in a single call when total is below 1,000", async () => {
    const dataset = makeSyntheticRecords(420);
    const urlsCalled = [];
    const fetcher = {
      async get(url) {
        urlsCalled.push(url);
        return serializeDahuaRecords(dataset);
      },
    };

    const result = await fetchDahuaAttendanceRecordsWithFetcher(fetcher, { pageSize: 1024 });
    assert.equal(result.length, 420);
    assert.equal(urlsCalled.length, 1);
  });

  it("paginates past the 1,024-record cap via StartTime cursor (exact 1,030-record scenario)", async () => {
    // 1,024 earlier records + 6 records beyond cap (Nathan 07:59, Kent 08:10, Paul Bert 08:13, Mac mac 08:13, Nathan 08:33, Beca 09:27)
    const baseRecords = makeSyntheticRecords(1024, 1790000000, 60);
    const lastBaseTime = Number(baseRecords[1023].CreateTime);
    const trailingSix = [
      { RecNo: "1025", UserID: "2", CardName: "Nathan", CreateTime: String(lastBaseTime + 660), Method: "15", Type: "Entry" },
      { RecNo: "1026", UserID: "3", CardName: "Kent", CreateTime: String(lastBaseTime + 1320), Method: "15", Type: "Entry" },
      { RecNo: "1027", UserID: "1", CardName: "Paul Bert", CreateTime: String(lastBaseTime + 1500), Method: "15", Type: "Entry" },
      { RecNo: "1028", UserID: "13", CardName: "Mac mac", CreateTime: String(lastBaseTime + 1500), Method: "15", Type: "Entry" },
      { RecNo: "1029", UserID: "2", CardName: "Nathan", CreateTime: String(lastBaseTime + 2700), Method: "15", Type: "Entry" },
      { RecNo: "1030", UserID: "12", CardName: "Beca", CreateTime: String(lastBaseTime + 5940), Method: "15", Type: "Entry" },
    ];
    const fullDeviceDb = [...baseRecords, ...trailingSix];
    const urlsCalled = [];

    const fetcher = {
      async get(url) {
        urlsCalled.push(url);
        const startMatch = url.match(/StartTime=(\d+)/);
        const startSec = startMatch ? Number(startMatch[1]) : 0;
        const filtered = fullDeviceDb.filter((r) => Number(r.CreateTime) >= startSec);
        // Simulate Dahua's 1,024-record single-response hard cap
        return serializeDahuaRecords(filtered.slice(0, 1024));
      },
    };

    const result = await fetchDahuaAttendanceRecordsWithFetcher(fetcher, { pageSize: 1024 });
    assert.equal(result.length, 1030);
    assert.equal(urlsCalled.length, 2);

    const recNos = new Set(result.map((r) => r.RecNo));
    for (const recNo of ["1025", "1026", "1027", "1028", "1029", "1030"]) {
      assert.ok(recNos.has(recNo), `Expected RecNo ${recNo} to be fetched`);
    }
  });

  it("handles 3+ pages (2,600 records) cleanly without duplicates", async () => {
    const fullDeviceDb = makeSyntheticRecords(2600, 1790000000, 30);
    const urlsCalled = [];
    const fetcher = {
      async get(url) {
        urlsCalled.push(url);
        const startMatch = url.match(/StartTime=(\d+)/);
        const startSec = startMatch ? Number(startMatch[1]) : 0;
        const filtered = fullDeviceDb.filter((r) => Number(r.CreateTime) >= startSec);
        return serializeDahuaRecords(filtered.slice(0, 1024));
      },
    };

    const result = await fetchDahuaAttendanceRecordsWithFetcher(fetcher, { pageSize: 1024 });
    assert.equal(result.length, 2600);
    assert.equal(urlsCalled.length, 3);
  });

  it("falls back to offset pagination when firmware ignores StartTime", async () => {
    const fullDeviceDb = makeSyntheticRecords(1250, 1790000000, 60);
    const fetcher = {
      async get(url) {
        const offsetMatch = url.match(/offset=(\d+)/);
        const offset = offsetMatch ? Number(offsetMatch[1]) : 0;
        // Intentionally ignore StartTime to force Strategy 2 (offset)
        return serializeDahuaRecords(fullDeviceDb.slice(offset, offset + 1024));
      },
    };

    const result = await fetchDahuaAttendanceRecordsWithFetcher(fetcher, { pageSize: 1024 });
    assert.equal(result.length, 1250);
    assert.equal(result[result.length - 1].RecNo, "1250");
  });

  it("falls back to JSON-RPC2 RecordFinder when action=find ignores both StartTime and offset", async () => {
    const fullDeviceDb = makeSyntheticRecords(1120, 1790000000, 60);
    let rpcCursor = 0;

    const fetcher = {
      async get() {
        // Always return only oldest 1,024 rows regardless of StartTime/offset, and reject CGI factory.create
        return serializeDahuaRecords(fullDeviceDb.slice(0, 1024));
      },
      async loginRpc() {
        return "mock-session-1";
      },
      async rpc(_path, payload) {
        if (payload.method === "RecordFinder.factory.create") {
          return { result: 999 };
        }
        if (payload.method === "RecordFinder.startFind") {
          rpcCursor = 0;
          return { result: true };
        }
        if (payload.method === "RecordFinder.doFind") {
          const count = payload.params?.count || 500;
          const chunk = fullDeviceDb.slice(rpcCursor, rpcCursor + count);
          rpcCursor += chunk.length;
          return { params: { found: chunk.length, records: chunk } };
        }
        return { result: true };
      },
    };

    const result = await fetchDahuaAttendanceRecordsWithFetcher(fetcher, { pageSize: 1024 });
    assert.equal(result.length, 1120);
    assert.equal(result[result.length - 1].RecNo, "1120");
  });
});

describe("Bulk-prechecked attendance sync (syncDeduplicatedAttendanceToDb)", () => {
  it("skips unchanged historical rows and admin-entry slots, inserting only genuinely new scans", async () => {
    recordedQueries.length = 0;
    mockInsertedRows = [];
    mockExistingRows = [
      {
        person_id: "5",
        event: "time-in",
        device_time: "2026-11-24 07:48:45",
        attendance_work_date: "2026-11-24",
        method: "face",
        ot_status: "pending",
      },
      {
        person_id: "6",
        event: "time-in",
        device_time: "2026-11-24 08:00:00",
        attendance_work_date: "2026-11-24",
        method: "admin-entry",
        ot_status: "pending",
      },
    ];

    const payload = [
      // Already exists identically -> should be skipped with 0 writes
      { person_id: "5", name: "Dexter", event: "time-in", point: null, method: "face", device_time: "2026-11-24 07:48:45", status: "on-time" },
      // Blocked by existing admin-entry -> should be skipped with 0 writes
      { person_id: "6", name: "mjay", event: "time-in", point: null, method: "face", device_time: "2026-11-24 08:05:10", status: "late" },
      // Brand new scan (Nathan 07:59) -> should be inserted
      { person_id: "2", name: "Nathan", event: "time-in", point: null, method: "face", device_time: "2026-11-24 07:59:00", status: "on-time" },
    ];

    const res = await syncDeduplicatedAttendanceToDb(payload);
    assert.equal(res.insertedCount, 1);
    assert.equal(res.skippedCount, 2);
    assert.equal(mockInsertedRows.length, 1);
    assert.equal(mockInsertedRows[0].person_id, "2");
    assert.equal(mockInsertedRows[0].device_time, "2026-11-24 07:59:00");
  });

  it("preserves manually edited face attendance records during Dahua sync without reverting or duplicating them", async () => {
    recordedQueries.length = 0;
    mockInsertedRows = [];
    mockExistingRows = [
      {
        person_id: "5",
        event: "time-in",
        device_time: "2026-12-29 08:00:00",
        attendance_work_date: "2026-12-29",
        method: "face",
        ot_status: "pending",
        manually_edited: 1,
      },
    ];

    const payload = [
      // Original Dahua time-in scan (08:15:22) must NOT overwrite or duplicate the manually edited 08:00:00 face row
      { person_id: "5", name: "Dexter", event: "time-in", point: null, method: "face", device_time: "2026-12-29 08:15:22", status: "late" },
      // Same employee's unedited afternoon time-out scan should still sync normally
      { person_id: "5", name: "Dexter", event: "time-out", point: null, method: "face", device_time: "2026-12-29 17:02:00", status: "on-time" },
    ];

    const res = await syncDeduplicatedAttendanceToDb(payload);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.insertedCount, 1);
    assert.equal(mockInsertedRows.length, 1);
    assert.equal(mockInsertedRows[0].event, "time-out");
    assert.equal(mockInsertedRows[0].device_time, "2026-12-29 17:02:00");

    // Any DELETE emitted for non-locked slots must guard against deleting manually_edited rows
    const deleteQueries = recordedQueries.filter((q) => q.sql.toUpperCase().startsWith("DELETE FROM ATTENDANCE"));
    assert.ok(deleteQueries.length > 0);
    for (const dq of deleteQueries) {
      assert.match(dq.sql, /COALESCE\(manually_edited,\s*0\)\s*=\s*0/i);
    }
  });
});

describe("Afternoon time-in deduplication and status calculation", () => {
  const settings = {
    morning_start: "08:00:00",
    morning_end: "11:59:00",
    afternoon_start: "13:10:00",
    afternoon_end: "17:00:00",
    morning_grace_minutes: 0,
    afternoon_grace_minutes: 30,
  };

  it("preserves afternoon time-in and afternoon time-out when no morning scan exists (e.g. Beca 2026-12-16)", () => {
    const raw = [
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 13:06:14", attendance_state: "3" },
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 17:30:36", attendance_state: "4" },
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 17:30:40", attendance_state: "4" },
    ];
    const res = dedupeDahuaAttendanceByPersonDay(raw, settings);
    assert.equal(res.length, 2);
    const inRow = res.find((r) => r.event === "time-in");
    const outRow = res.find((r) => r.event === "time-out");
    assert.ok(inRow);
    assert.ok(outRow);
    assert.equal(inRow.device_time, "2026-12-16 13:06:14");
    assert.equal(inRow.status, "on-time");
    assert.equal(outRow.device_time, "2026-12-16 17:30:40");
    assert.equal(outRow.status, "on-time");
  });

  it("preserves a single afternoon scan explicitly marked as Check-In (AttendanceState=3) as time-in", () => {
    const raw = [
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 13:15:00", attendance_state: "3" },
    ];
    const res = dedupeDahuaAttendanceByPersonDay(raw, settings);
    assert.equal(res.length, 1);
    assert.equal(res[0].event, "time-in");
    assert.equal(res[0].status, "late");
  });

  it("keeps duplicate close checkout scans (< 5 min apart) as a single time-out when no morning scan exists", () => {
    const raw = [
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 17:30:36", attendance_state: "4" },
      { person_id: "12", name: "Beca", method: "face", device_time: "2026-12-16 17:30:40", attendance_state: "4" },
    ];
    const res = dedupeDahuaAttendanceByPersonDay(raw, settings);
    assert.equal(res.length, 1);
    assert.equal(res[0].event, "time-out");
    assert.equal(res[0].device_time, "2026-12-16 17:30:40");
  });

  it("computes on-time/late status for explicit afternoon time-in rather than early-out", () => {
    assert.equal(
      computeAttendanceStatusServer({ event: "time-in", device_time: "2026-12-16 13:06:14" }, settings),
      "on-time"
    );
    assert.equal(
      computeAttendanceStatusServer({ event: "time-in", device_time: "2026-12-16 13:15:00" }, settings),
      "late"
    );
    assert.equal(
      computeAttendanceStatusServer({ event: "time-out", device_time: "2026-12-16 13:06:14" }, settings),
      "early-out"
    );
  });
});
