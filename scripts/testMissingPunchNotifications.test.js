/**
 * Backend tests for Automated Missing Time-In & Time-Out Email Notifications (Resend API -> Gmail):
 *   - Template wording verification (8:00 AM Missing Time-In & next-morning Missing Time-Out)
 *   - Missing Time-In detection (skips archived, admin, weekends, holidays, excluded depts)
 *   - Missing Time-Out detection (honors overnight < 3:00 AM checkouts, skips absent employees)
 *   - Runner sending + DB deduplication + "No email on file" handling
 *   - Protected API routes (/api/notifications/settings, /preview, /run, /logs)
 *
 * Run with: node --test scripts/testMissingPunchNotifications.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";
process.env.AUTH_TOKEN_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.FACE_TOKEN_SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
process.env.SYNC_SERVICE_TOKEN = "test-sync-token-1234567890abcdef";
process.env.RESEND_API_KEY = "re_test_mock_key_123";
process.env.RESEND_FROM_EMAIL = "Multifactors Attendance <noreply@attendance.multifactors-sales.com>";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");

const db = {
  persons: [],
  attendance: [],
  holidays: [],
  department_rates: [],
  email_notification_settings: null,
  email_notification_logs: [],
};

function resetDb() {
  db.persons = [
    {
      id: "ADMIN-001",
      name: "Multifactors Admin",
      department: "MANAGER",
      email: "multifactors-sales@gmail.com",
      role: "admin",
      approved: 1,
      archived: 0,
      token_version: 1,
    },
    {
      id: "9",
      name: "Richard",
      department: "II-TECHNICAL PERSONNEL",
      email: "richard@gmail.com",
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "11",
      name: "Roy",
      department: "UTILITY",
      email: null,
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "18",
      name: "Rodel",
      department: "ON CALL- TECHNICAL PERSONNEL I",
      email: "rodel@gmail.com",
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "4",
      name: "Archived User",
      department: "IT-STAFF",
      email: "archived@gmail.com",
      role: "employee",
      approved: 1,
      archived: 1,
    },
  ];

  db.department_rates = [
    { department: "II-TECHNICAL PERSONNEL" },
    { department: "UTILITY" },
    { department: "ON CALL- TECHNICAL PERSONNEL I" },
  ];

  db.holidays = [
    { id: 1, department: null, date: "2026-12-25", type: "regular", description: "Christmas Day" },
  ];

  db.attendance = [
    // 2026-12-15 (Tuesday):
    // Richard timed in at 07:45 AM, forgot to time out -> Missing Time-Out!
    { id: 101, person_id: "9", event: "time-in", device_time: "2026-12-15 07:45:00", attendance_work_date: "2026-12-15", archived: 0 },
    // Roy timed in & timed out normally -> OK
    { id: 102, person_id: "11", event: "time-in", device_time: "2026-12-15 07:05:00", attendance_work_date: "2026-12-15", archived: 0 },
    { id: 103, person_id: "11", event: "time-out", device_time: "2026-12-15 17:10:00", attendance_work_date: "2026-12-15", archived: 0 },
    // Rodel timed in at 08:00 AM and timed out overnight at 01:00 AM Dec 16 -> OK (NOT missing!)
    { id: 104, person_id: "18", event: "time-in", device_time: "2026-12-15 08:00:00", attendance_work_date: "2026-12-15", archived: 0 },
    { id: 105, person_id: "18", event: "time-out", device_time: "2026-12-16 01:00:00", attendance_work_date: "2026-12-15", archived: 0 },

    // 2026-12-16 (Wednesday):
    // Roy timed in at 07:02 AM -> OK; Richard & Rodel have NOT timed in yet
    { id: 106, person_id: "11", event: "time-in", device_time: "2026-12-16 07:02:00", attendance_work_date: "2026-12-16", archived: 0 },
  ];

  db.email_notification_settings = {
    id: 1,
    enabled: 1,
    send_to_admin: 1,
    send_to_employee: 1,
    admin_emails: "multifactors-sales@gmail.com",
    missing_in_enabled: 1,
    missing_in_time: "08:00",
    missing_in_end_time: "11:00",
    missing_out_enabled: 1,
    missing_out_time: "08:00",
    missing_out_end_time: "23:59",
    missing_out_scope: "previous_day",
    skip_weekends: 1,
    skip_holidays: 1,
    exclude_departments: JSON.stringify(["ON CALL- TECHNICAL PERSONNEL I"]),
    updated_at: "2026-12-16 07:00:00",
  };

  db.email_notification_logs = [];
}

const mockPool = {
  async query(sql, params = []) {
    const q = String(sql).replace(/\s+/g, " ").trim();
    const ql = q.toLowerCase();

    if (ql.startsWith("create table") || ql.startsWith("alter table") || ql.startsWith("create index") || ql.startsWith("show ")) {
      return [[]];
    }
    if (ql.startsWith("insert ignore into email_notification_settings")) {
      return [{ affectedRows: 0 }];
    }
    if (ql.includes("from persons where id = ?")) {
      const p = db.persons.find((r) => String(r.id) === String(params[0]));
      return [p ? [p] : []];
    }
    if (ql.includes("from email_notification_settings where id = 1")) {
      return [db.email_notification_settings ? [{ ...db.email_notification_settings }] : []];
    }
    if (ql.startsWith("update email_notification_settings")) {
      db.email_notification_settings = {
        ...db.email_notification_settings,
        enabled: params[0],
        send_to_admin: params[1],
        send_to_employee: params[2],
        admin_emails: params[3],
        missing_in_enabled: params[4],
        missing_in_time: params[5],
        missing_in_end_time: params[6],
        missing_out_enabled: params[7],
        missing_out_time: params[8],
        missing_out_end_time: params[9],
        missing_out_scope: params[10],
        skip_weekends: params[11],
        skip_holidays: params[12],
        exclude_departments: params[13],
      };
      return [{ affectedRows: 1 }];
    }
    if (ql.includes("select distinct department from department_rates")) {
      return [db.department_rates];
    }
    if (ql.includes("select distinct department from persons")) {
      return [db.persons.filter((p) => !p.archived && p.department).map((p) => ({ department: p.department }))];
    }
    if (ql.includes("from holidays where date = ?")) {
      return [db.holidays.filter((h) => h.date === params[0])];
    }
    if (ql.includes("from persons where (archived = 0 or archived is null)")) {
      return [
        db.persons.filter(
          (p) => !p.archived && String(p.role || "employee").toLowerCase() === "employee"
        ),
      ];
    }
    if (ql.includes("from attendance where (archived = 0 or archived is null)")) {
      const [workDate, startDt, endDt] = params;
      return [
        db.attendance.filter(
          (a) =>
            !a.archived &&
            (a.attendance_work_date === workDate ||
              (a.device_time >= startDt && a.device_time <= endDt))
        ),
      ];
    }
    if (ql.includes("from email_notification_logs where dedupe_key = ?")) {
      const match = db.email_notification_logs.find((l) => l.dedupe_key === params[0]);
      return [match ? [match] : []];
    }
    if (ql.startsWith("insert ignore into email_notification_logs")) {
      const dedupeKey = params[7];
      if (!dedupeKey || !db.email_notification_logs.some((l) => l.dedupe_key === dedupeKey)) {
        db.email_notification_logs.push({
          id: db.email_notification_logs.length + 1,
          work_date: params[0],
          notification_type: params[1],
          target_person_id: params[2],
          target_person_name: params[3],
          recipient_email: params[4],
          subject: params[5],
          status: "skipped",
          provider_message_id: null,
          error_message: params[6],
          dedupe_key: dedupeKey,
          trigger_source: params[8],
          sent_at: "2026-12-16 08:00:00",
        });
      }
      return [{ affectedRows: 1 }];
    }
    if (ql.startsWith("insert into email_notification_logs")) {
      let row;
      if (ql.includes("values (?, 'test'")) {
        row = {
          id: db.email_notification_logs.length + 1,
          work_date: params[0],
          notification_type: "test",
          target_person_id: null,
          target_person_name: "Test Email",
          recipient_email: params[1],
          subject: params[2],
          status: params[3],
          provider_message_id: params[4],
          error_message: params[5],
          dedupe_key: null,
          trigger_source: "test",
          sent_at: "2026-12-16 08:00:00",
        };
      } else if (ql.includes("values (?, ?, null,")) {
        const isSent = ql.includes("'sent'");
        row = {
          id: db.email_notification_logs.length + 1,
          work_date: params[0],
          notification_type: params[1],
          target_person_id: null,
          target_person_name: params[2],
          recipient_email: params[3],
          subject: params[4],
          status: isSent ? "sent" : "failed",
          provider_message_id: isSent ? params[5] : null,
          error_message: isSent ? null : params[5],
          dedupe_key: params[6],
          trigger_source: params[7],
          sent_at: "2026-12-16 08:00:00",
        };
      } else {
        const isSent = ql.includes("'sent'");
        row = {
          id: db.email_notification_logs.length + 1,
          work_date: params[0],
          notification_type: params[1],
          target_person_id: params[2],
          target_person_name: params[3],
          recipient_email: params[4],
          subject: params[5],
          status: isSent ? "sent" : "failed",
          provider_message_id: isSent ? params[6] : null,
          error_message: isSent ? null : params[6],
          dedupe_key: params[7],
          trigger_source: params[8],
          sent_at: "2026-12-16 08:00:00",
        };
      }
      const existingIdx = row.dedupe_key
        ? db.email_notification_logs.findIndex((l) => l.dedupe_key === row.dedupe_key)
        : -1;
      if (existingIdx >= 0) db.email_notification_logs[existingIdx] = { ...db.email_notification_logs[existingIdx], ...row };
      else db.email_notification_logs.push(row);
      return [{ affectedRows: 1 }];
    }
    if (ql.startsWith("select status, count(*) as cnt from email_notification_logs")) {
      let rows = [...db.email_notification_logs];
      let pIdx = 0;
      const inStatusMatch = ql.match(/status in \(([^)]+)\)/);
      if (inStatusMatch) {
        const count = inStatusMatch[1].split("?").length - 1;
        const vals = params.slice(pIdx, pIdx + count).map((s) => String(s).toLowerCase());
        pIdx += count;
        rows = rows.filter((l) => vals.includes(String(l.status || "").toLowerCase()));
      }
      const inTypeMatch = ql.match(/notification_type in \(([^)]+)\)/);
      if (inTypeMatch) {
        const count = inTypeMatch[1].split("?").length - 1;
        const vals = params.slice(pIdx, pIdx + count).map((t) => String(t).toLowerCase());
        pIdx += count;
        rows = rows.filter((l) => vals.includes(String(l.notification_type || "").toLowerCase()));
      }
      if (ql.includes("sent_at < date_sub")) {
        pIdx += 1;
      }
      if (ql.includes("work_date >= ?")) {
        const df = String(params[pIdx++]);
        rows = rows.filter((l) => String(l.work_date).slice(0, 10) >= df);
      }
      if (ql.includes("work_date <= ?")) {
        const dt = String(params[pIdx++]);
        rows = rows.filter((l) => String(l.work_date).slice(0, 10) <= dt);
      }
      const counts = new Map();
      for (const r of rows) {
        const st = String(r.status || "").toLowerCase();
        counts.set(st, (counts.get(st) || 0) + 1);
      }
      return [Array.from(counts.entries()).map(([status, cnt]) => ({ status, cnt }))];
    }
    if (ql.startsWith("delete from email_notification_logs where id = ?")) {
      const targetId = Number(params[0]);
      const before = db.email_notification_logs.length;
      db.email_notification_logs = db.email_notification_logs.filter((l) => Number(l.id) !== targetId);
      return [{ affectedRows: before - db.email_notification_logs.length }];
    }
    if (ql.startsWith("delete from email_notification_logs")) {
      let pIdx = 0;
      const inStatusMatch = ql.match(/status in \(([^)]+)\)/);
      let statusVals = null;
      if (inStatusMatch) {
        const count = inStatusMatch[1].split("?").length - 1;
        statusVals = params.slice(pIdx, pIdx + count).map((s) => String(s).toLowerCase());
        pIdx += count;
      }
      const inTypeMatch = ql.match(/notification_type in \(([^)]+)\)/);
      let typeVals = null;
      if (inTypeMatch) {
        const count = inTypeMatch[1].split("?").length - 1;
        typeVals = params.slice(pIdx, pIdx + count).map((t) => String(t).toLowerCase());
        pIdx += count;
      }
      if (ql.includes("sent_at < date_sub")) {
        pIdx += 1;
      }
      const dateFrom = ql.includes("work_date >= ?") ? String(params[pIdx++]) : null;
      const dateTo = ql.includes("work_date <= ?") ? String(params[pIdx++]) : null;

      const before = db.email_notification_logs.length;
      db.email_notification_logs = db.email_notification_logs.filter((l) => {
        const matchStatus = !statusVals || statusVals.includes(String(l.status || "").toLowerCase());
        const matchType = !typeVals || typeVals.includes(String(l.notification_type || "").toLowerCase());
        const wd = String(l.work_date || "").slice(0, 10);
        const matchFrom = !dateFrom || wd >= dateFrom;
        const matchTo = !dateTo || wd <= dateTo;
        return !(matchStatus && matchType && matchFrom && matchTo);
      });
      return [{ affectedRows: before - db.email_notification_logs.length }];
    }
    if (ql.includes("select count(*) as total from email_notification_logs")) {
      return [[{ total: db.email_notification_logs.length }]];
    }
    if (ql.includes("from email_notification_logs")) {
      return [[...db.email_notification_logs].reverse()];
    }
    return [[]];
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "mysql2/promise") {
    return { createPool: () => mockPool };
  }
  return origLoad.apply(this, arguments);
};

const {
  app,
  signStaffJwt,
  buildMissingTimeInEmailTemplate,
  buildMissingTimeOutEmailTemplate,
  detectMissingPunchesForDateServer,
  runMissingPunchNotificationCheckServer,
} = require("../server.js");

let server;
let baseUrl;
let adminToken;

function requestJson(method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${urlPath}`,
      {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("Automated Missing Punch Email Notifications (Resend API)", () => {
  before(async () => {
    resetDb();
    adminToken = signStaffJwt(db.persons[0]);
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
    if (server) server.close();
  });

  beforeEach(() => {
    resetDb();
  });

  it("renders exact approved wording for Missing Time-In and Missing Time-Out templates", () => {
    const inTpl = buildMissingTimeInEmailTemplate({
      person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
      workDate: "2026-12-16",
      checkTimeHm: "08:00",
    });
    assert.equal(inTpl.subject, "Attendance Reminder Missing Time-In — Dec 16, 2026");
    assert.match(inTpl.html, /Missing Time-In \(as of 8:00 AM\)/);
    assert.match(inTpl.html, /Multifactors Sales — Attendance System/);
    assert.match(inTpl.html, /What to do:/);
    assert.match(inTpl.text, /Wednesday, December 16, 2026/);

    const outTpl = buildMissingTimeOutEmailTemplate({
      person: { id: "9", name: "Richard", department: "II-TECHNICAL PERSONNEL" },
      workDate: "2026-12-15",
      recordedTimeIn: "7:45 AM",
    });
    assert.equal(outTpl.subject, "Attendance Reminder Missing Time-Out — Dec 15, 2026");
    assert.match(outTpl.html, /Recorded Time-In:/);
    assert.match(outTpl.html, /7:45 AM/);
    assert.match(outTpl.html, /Recorded Time-Out:/);
    assert.match(outTpl.html, /half-day \(0\.5 day\)/);
  });

  it("detects Missing Time-In while skipping archived, admin, excluded depts, weekends, and holidays", async () => {
    const settings = {
      skip_weekends: true,
      skip_holidays: true,
      exclude_departments: ["ON CALL- TECHNICAL PERSONNEL I"],
    };

    const wed = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-16",
      settings,
    });
    assert.equal(wed.skippedReason, null);
    // Roy timed in; Rodel is in excluded ON CALL dept; Archived & Admin excluded -> ONLY Richard flagged
    assert.deepEqual(
      wed.flagged.map((f) => f.personId),
      ["9"]
    );

    const sun = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-20",
      settings,
    });
    assert.equal(sun.skippedReason, "weekend");
    assert.equal(sun.flagged.length, 0);

    const xmas = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-25",
      settings,
    });
    assert.match(xmas.skippedReason, /holiday/i);
    assert.equal(xmas.flagged.length, 0);
  });

  it("detects Missing Time-Out and properly honors overnight (<3:00 AM) checkouts", async () => {
    const settings = {
      skip_weekends: true,
      skip_holidays: true,
      exclude_departments: ["ON CALL- TECHNICAL PERSONNEL I"],
    };

    const tue = await detectMissingPunchesForDateServer({
      checkType: "missing_out",
      workDate: "2026-12-15",
      settings,
    });
    // Richard missed time-out; Roy timed out at 17:10; Rodel timed out overnight at 01:00 AM -> ONLY Richard flagged
    assert.deepEqual(
      tue.flagged.map((f) => f.personId),
      ["9"]
    );
    assert.equal(tue.flagged[0].recordedTimeIn, "7:45 AM");
  });

  it("sends employee reminder + admin digest via Resend and deduplicates repeat runs", async () => {
    // Also remove Roy's Dec 16 punch so we test both "has email" (Richard) and "no email" (Roy)
    db.attendance = db.attendance.filter((a) => a.id !== 106);

    const sentCalls = [];
    const mockSender = async (msg) => {
      sentCalls.push(msg);
      return { ok: true, id: `re_msg_${sentCalls.length}` };
    };

    // 2026-12-16 08:05 Asia/Manila (UTC 00:05)
    const nowManila805 = new Date("2026-12-16T00:05:00Z");

    const firstRun = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: false,
      triggerSource: "cron",
      nowDate: nowManila805,
      emailSender: mockSender,
      paceMs: 0,
    });

    // Dec 16 Missing Time-In: Richard (sent) + Roy (skipped no email) + Admin Digest (sent) = 2 emails
    // Dec 15 Missing Time-Out: Richard (sent) + Admin Digest (sent) = 2 emails
    // Total = 4 emails sent, 1 skipped
    assert.equal(firstRun.totals.sent, 4);
    assert.equal(firstRun.totals.skipped, 1);
    assert.equal(firstRun.totals.failed, 0);
    assert.equal(sentCalls.length, 4);
    assert.equal(sentCalls[0].to, "richard@gmail.com");
    assert.equal(sentCalls[1].to, "multifactors-sales@gmail.com");
    assert.match(sentCalls[1].html, /No email on file/);

    // Re-running the same check must send ZERO duplicate emails
    const secondRun = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: false,
      triggerSource: "cron",
      nowDate: nowManila805,
      emailSender: mockSender,
      paceMs: 0,
    });
    assert.equal(secondRun.totals.sent, 0);
    assert.equal(secondRun.totals.alreadySent, 4);
    assert.equal(sentCalls.length, 4);
  });

  it("protects /api/notifications/* routes and supports settings + dry-run preview", async () => {
    const unauth = await requestJson("GET", "/api/notifications/settings");
    assert.equal(unauth.status, 401);

    const getRes = await requestJson("GET", "/api/notifications/settings", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.resendConfigured, true);
    assert.match(getRes.body.fromEmail, /noreply@attendance\.multifactors-sales\.com/);
    assert.equal(getRes.body.settings.missing_in_time, "08:00");
    assert.equal(getRes.body.settings.missing_out_time, "08:00");

    const badTime = await requestJson("PUT", "/api/notifications/settings", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { missing_in_time: "25:99", missing_out_time: "08:00" },
    });
    assert.equal(badTime.status, 400);

    const previewRes = await requestJson("POST", "/api/notifications/missing-punch/preview", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { mode: "both", workDate: "2026-12-16" },
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.dryRun, true);
    assert.equal(previewRes.body.checks.length, 2);

    // Unauthenticated cron run rejected
    const cronUnauth = await requestJson("POST", "/api/notifications/missing-punch/run", {
      body: { mode: "auto" },
    });
    assert.equal(cronUnauth.status, 401);
  });

  it("supports same-day Missing Time-Out scope and respects enabled checkboxes in configured mode", async () => {
    db.email_notification_settings.missing_in_enabled = 0;
    db.email_notification_settings.missing_out_enabled = 1;
    db.email_notification_settings.missing_out_scope = "same_day";
    db.email_notification_settings.missing_out_time = "17:30";
    // On 2026-12-16, Roy timed in at 07:02 AM and has no time-out yet; give Roy an email to verify same-day copy
    db.persons.find((p) => p.id === "11").email = "roy@gmail.com";

    const sentCalls = [];
    const mockSender = async (msg) => {
      sentCalls.push(msg);
      return { ok: true, id: `re_same_${sentCalls.length}` };
    };

    const res = await runMissingPunchNotificationCheckServer({
      mode: "configured",
      dryRun: false,
      triggerSource: "manual",
      nowDate: new Date("2026-12-16T09:35:00Z"), // 17:35 Manila
      emailSender: mockSender,
      paceMs: 0,
    });

    // Only missing_out should run (missing_in is disabled!), and workDate must be TODAY (2026-12-16)
    assert.equal(res.checks.length, 1);
    assert.equal(res.checks[0].checkType, "missing_out");
    assert.equal(res.checks[0].workDate, "2026-12-16");
    assert.deepEqual(res.checks[0].flagged.map((f) => f.personId), ["11"]);
    assert.equal(sentCalls.length, 2); // Roy reminder + Admin digest
    assert.equal(sentCalls[0].to, "roy@gmail.com");
    assert.match(sentCalls[0].html, /You timed in today, but we have <strong>no Time-Out recorded yet<\/strong>/);
  });

  it("enforces strict Asia/Manila Start-End windows in auto mode and validates end >= start", async () => {
    // Save 10:00-11:00 Missing Time-In and 22:00-23:59 Missing Time-Out (same_day)
    const invalidWindow = await requestJson("PUT", "/api/notifications/settings", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        enabled: true,
        missing_in_time: "11:00",
        missing_in_end_time: "10:00",
        missing_out_time: "22:00",
        missing_out_end_time: "23:59",
      },
    });
    assert.equal(invalidWindow.status, 400);

    const saveRes = await requestJson("PUT", "/api/notifications/settings", {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        enabled: true,
        send_to_admin: false,
        send_to_employee: true,
        missing_in_enabled: true,
        missing_in_time: "10:00",
        missing_in_end_time: "11:00",
        missing_out_enabled: true,
        missing_out_time: "22:00",
        missing_out_end_time: "23:59",
        missing_out_scope: "same_day",
        skip_weekends: true,
        skip_holidays: true,
        exclude_departments: ["ON CALL- TECHNICAL PERSONNEL I"],
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.settings.missing_in_end_time, "11:00");
    assert.equal(saveRes.body.settings.missing_out_end_time, "23:59");

    // 09:59 Manila (UTC 01:59) -> before both windows -> 0 checks
    const beforeIn = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: true,
      triggerSource: "cron",
      nowDate: new Date("2026-12-16T01:59:00Z"),
    });
    assert.equal(beforeIn.checks.length, 0);

    // 10:30 Manila (UTC 02:30) -> inside Missing Time-In window (10:00-11:00) -> ONLY missing_in
    const insideIn = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: true,
      triggerSource: "cron",
      nowDate: new Date("2026-12-16T02:30:00Z"),
    });
    assert.deepEqual(insideIn.checks.map((c) => c.checkType), ["missing_in"]);

    // 11:01 Manila (UTC 03:01) -> strictly past 11:00 AM cutoff -> 0 checks
    const afterIn = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: true,
      triggerSource: "cron",
      nowDate: new Date("2026-12-16T03:01:00Z"),
    });
    assert.equal(afterIn.checks.length, 0);

    // 22:30 Manila (UTC 14:30) -> inside Missing Time-Out window (22:00-23:59) -> ONLY missing_out
    const insideOut = await runMissingPunchNotificationCheckServer({
      mode: "auto",
      dryRun: true,
      triggerSource: "cron",
      nowDate: new Date("2026-12-16T14:30:00Z"),
    });
    assert.deepEqual(insideOut.checks.map((c) => c.checkType), ["missing_out"]);
    assert.equal(insideOut.checks[0].workDate, "2026-12-16");
  });

  it("supports deleting individual and bulk notification delivery history logs", async () => {
    db.email_notification_logs = [
      { id: 10, work_date: "2026-12-16", notification_type: "missing_time_in", target_person_name: "Richard", recipient_email: "richard@gmail.com", status: "sent", sent_at: "2026-12-16 08:00:00" },
      { id: 11, work_date: "2026-12-16", notification_type: "missing_time_in", target_person_name: "Roy", recipient_email: "(none)", status: "skipped", sent_at: "2026-12-16 08:00:01" },
      { id: 12, work_date: "2026-12-16", notification_type: "missing_time_out", target_person_name: "Rodel", recipient_email: "(none)", status: "skipped", sent_at: "2026-12-16 08:00:02" },
    ];

    // Unauthenticated delete is rejected
    const unauth = await requestJson("DELETE", "/api/notifications/logs/10");
    assert.equal(unauth.status, 401);

    // Invalid ID returns 400
    const badId = await requestJson("DELETE", "/api/notifications/logs/abc", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(badId.status, 400);

    // Delete single entry
    const delOne = await requestJson("DELETE", "/api/notifications/logs/10", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delOne.status, 200);
    assert.equal(delOne.body.deletedId, 10);
    assert.equal(delOne.body.deletedCount, 1);
    assert.equal(db.email_notification_logs.length, 2);

    // Deleting already-removed entry returns 404
    const notFound = await requestJson("DELETE", "/api/notifications/logs/10", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(notFound.status, 404);

    // Invalid status filter returns 400
    const badStatus = await requestJson("DELETE", "/api/notifications/logs?status=bogus", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(badStatus.status, 400);

    // Invalid date range returns 400
    const badRange = await requestJson(
      "GET",
      "/api/notifications/logs/delete-preview?dateFrom=2026-12-20&dateTo=2026-12-10",
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(badRange.status, 400);

    // Delete preview returns accurate total + breakdown for customized filters
    const previewRes = await requestJson(
      "GET",
      "/api/notifications/logs/delete-preview?statuses=skipped&types=missing_time_in",
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.total, 1);
    assert.equal(previewRes.body.breakdown.skipped, 1);
    assert.equal(previewRes.body.breakdown.sent, 0);

    // Bulk delete by customized status + type
    const delFiltered = await requestJson(
      "DELETE",
      "/api/notifications/logs?statuses=skipped&types=missing_time_in",
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    assert.equal(delFiltered.status, 200);
    assert.equal(delFiltered.body.deletedCount, 1);
    assert.equal(db.email_notification_logs.length, 1);
    assert.equal(db.email_notification_logs[0].id, 12);

    // Bulk delete remaining skipped logs
    const delSkipped = await requestJson("DELETE", "/api/notifications/logs?status=skipped", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delSkipped.status, 200);
    assert.equal(delSkipped.body.deletedCount, 1);
    assert.equal(delSkipped.body.status, "skipped");
    assert.equal(db.email_notification_logs.length, 0);
  });
});
