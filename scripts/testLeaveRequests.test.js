/**
 * Backend tests for Employee Absence / Leave Request Forms:
 *   - Face-token verification on POST /api/leave-requests/submit & GET /api/leave-requests/my-recent
 *   - Logging "submitted a leave form." in attendance for every date covered by the leave request
 *   - Overlap rejection (HTTP 409)
 *   - Missing Time-In & Missing Time-Out email notification suppression for active leave requests
 *   - Admin review (Approve / Reject) syncing attendance archived status & re-enabling alerts on Reject
 *   - Admin GET /api/leave-requests & GET /api/leave-requests/:id auth & filtering
 *
 * Run with: node --test scripts/testLeaveRequests.test.js
 */
process.env.SKIP_SERVER_LISTEN = "1";
process.env.AUTH_TOKEN_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.FACE_TOKEN_SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
process.env.SYNC_SERVICE_TOKEN = "test-sync-token-1234567890abcdef";
process.env.RESEND_API_KEY = "re_test_mock_key_123";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");

const db = {
  persons: [],
  attendance: [],
  leave_requests: [],
  holidays: [],
  email_notification_logs: [],
  nextLeaveId: 1,
  nextAttId: 500,
};

function resetDb() {
  db.nextLeaveId = 1;
  db.nextAttId = 500;
  db.email_notification_logs = [];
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
      phone_number: "09171234567",
      role: "employee",
      approved: 1,
      archived: 0,
    },
    {
      id: "11",
      name: "Roy",
      department: "UTILITY",
      email: "roy@gmail.com",
      phone_number: "09179876543",
      role: "employee",
      approved: 1,
      archived: 0,
    },
  ];
  db.holidays = [];
  db.leave_requests = [];
  db.attendance = [
    // Roy timed in on 2026-12-22 morning and forgot to time out (used to test missing_out suppression on half-day leave)
    {
      id: 101,
      person_id: "11",
      name: "Roy",
      department: "UTILITY",
      event: "time-in",
      method: "face",
      device_time: "2026-12-22 07:10:00",
      attendance_work_date: "2026-12-22",
      attendance_slot: "morning_time_in",
      status: "on-time",
      archived: 0,
      leave_request_id: null,
    },
  ];
}

const mockPool = {
  async query(sql, params = []) {
    const q = String(sql).replace(/\s+/g, " ").trim();
    const ql = q.toLowerCase();

    if (
      ql.startsWith("create table") ||
      ql.startsWith("alter table") ||
      ql.startsWith("create index") ||
      ql.startsWith("drop trigger") ||
      ql.startsWith("create trigger") ||
      ql.startsWith("show ")
    ) {
      return [[]];
    }

    if (ql.includes("from persons where id = ?")) {
      const p = db.persons.find((r) => String(r.id) === String(params[0]));
      return [p ? [p] : []];
    }

    if (ql.startsWith("select distinct name from persons")) {
      const mgrs = db.persons
        .filter(
          (p) =>
            !p.archived &&
            p.name &&
            (["admin", "manager", "secretary"].includes(String(p.role || "").toLowerCase()) ||
              String(p.department || "").toLowerCase().includes("manager") ||
              String(p.department || "").toLowerCase().includes("admin"))
        )
        .map((p) => ({ name: p.name }));
      return [mgrs];
    }

    if (ql.startsWith("select distinct manager_name from leave_requests")) {
      const seen = new Set();
      const mgrs = [];
      for (const lr of db.leave_requests) {
        const m = String(lr.manager_name || "").trim();
        if (m && !seen.has(m)) {
          seen.add(m);
          mgrs.push({ manager_name: m });
        }
      }
      return [mgrs];
    }

    if (ql.includes("from holidays where date = ?")) {
      return [db.holidays.filter((h) => h.date === params[0])];
    }

    if (ql.includes("from holidays where date >= ? and date <= ?")) {
      const [s, e] = params;
      return [db.holidays.filter((h) => h.date >= s && h.date <= e)];
    }

    if (ql.includes("from email_notification_settings where id = 1")) {
      return [[{ id: 1, enabled: 1, admin_emails: "multifactorssales@gmail.com" }]];
    }

    if (ql.includes("select count(*) as pending from leave_requests")) {
      const pending = db.leave_requests.filter(
        (lr) => !lr.archived && String(lr.status || "submitted").toLowerCase() === "submitted"
      ).length;
      return [[{ pending }]];
    }

    if (ql.includes("from persons where (archived = 0 or archived is null)")) {
      return [
        db.persons.filter(
          (p) => !p.archived && String(p.role || "employee").toLowerCase() === "employee"
        ),
      ];
    }

    // Active leave overlap check on submit
    if (
      ql.includes("from leave_requests") &&
      ql.includes("where person_id = ?") &&
      ql.includes("start_date <= ? and end_date >= ?")
    ) {
      const [pid, endDate, startDate] = params;
      const found = db.leave_requests.filter(
        (lr) =>
          String(lr.person_id) === String(pid) &&
          !lr.archived &&
          ["submitted", "approved"].includes(String(lr.status || "submitted").toLowerCase()) &&
          lr.start_date <= endDate &&
          lr.end_date >= startDate
      );
      return [found];
    }

    // Notification check for active leaves on workDate
    if (
      (ql.includes("select person_id, duration_type from leave_requests") ||
        ql.includes("select distinct person_id from leave_requests")) &&
      ql.includes("start_date <= ? and end_date >= ?")
    ) {
      const [workDate1, workDate2] = params;
      const found = db.leave_requests
        .filter(
          (lr) =>
            !lr.archived &&
            ["submitted", "approved"].includes(String(lr.status || "submitted").toLowerCase()) &&
            lr.start_date <= workDate1 &&
            lr.end_date >= workDate2
        )
        .map((lr) => ({
          person_id: lr.person_id,
          duration_type: lr.duration_type || "full_day",
        }));
      return [found];
    }

    // INSERT INTO leave_requests
    if (ql.startsWith("insert into leave_requests")) {
      const id = db.nextLeaveId++;
      const row = {
        id,
        person_id: String(params[0]),
        employee_name: params[1],
        department: params[2],
        manager_name: params[3],
        leave_type: params[4],
        other_leave_type: params[5],
        start_date: params[6],
        end_date: params[7],
        duration_type: params[8],
        total_days: params[9],
        reason: params[10],
        contact_number: params[11],
        employee_signature: params[12],
        attachment_data: params[13] || null,
        attachment_name: params[14] || null,
        attachment_mime: params[15] || null,
        status: "submitted",
        admin_remarks: null,
        manager_signature: null,
        reviewed_by: null,
        reviewed_at: null,
        submitted_at: params[16],
        archived: 0,
      };
      db.leave_requests.push(row);
      return [{ insertId: id, affectedRows: 1 }];
    }

    // Employee recent leaves
    if (ql.includes("from leave_requests where person_id = ?") && ql.includes("order by submitted_at desc")) {
      const pid = String(params[0]);
      const rows = db.leave_requests
        .filter((lr) => String(lr.person_id) === pid && !lr.archived)
        .map(({ attachment_data, ...rest }) => ({
          ...rest,
          has_attachment: Boolean(attachment_data),
        }))
        .slice()
        .reverse();
      return [rows];
    }

    // Single leave lookup (admin GET /:id or PATCH lookup)
    if (ql.includes("from leave_requests") && (ql.includes("where lr.id = ?") || ql.includes("where id = ?"))) {
      const id = Number(params[0]);
      const lr = db.leave_requests.find((r) => Number(r.id) === id);
      if (!lr) return [[]];
      const p = db.persons.find((per) => String(per.id) === String(lr.person_id)) || {};
      return [[{ ...lr, employee_email: p.email || null, employee_phone: p.phone_number || null }]];
    }

    // Admin leave status summary counts
    if (ql.includes("group by lower(coalesce(status, 'submitted'))")) {
      const map = new Map();
      for (const lr of db.leave_requests.filter((r) => !r.archived)) {
        const st = String(lr.status || "submitted").toLowerCase();
        map.set(st, (map.get(st) || 0) + 1);
      }
      return [Array.from(map.entries()).map(([status, cnt]) => ({ status, cnt }))];
    }

    // Admin leave COUNT(*)
    if (ql.includes("select count(*) as total from leave_requests")) {
      const archivedOnly = ql.includes("lr.archived = 1");
      const filtered = db.leave_requests.filter((r) => (archivedOnly ? Boolean(r.archived) : !r.archived));
      return [[{ total: filtered.length }]];
    }

    // Admin leave paginated list (omits heavy attachment & signature blobs)
    if (ql.includes("from leave_requests lr left join persons p")) {
      const archivedOnly = ql.includes("lr.archived = 1");
      const filtered = db.leave_requests
        .filter((r) => (archivedOnly ? Boolean(r.archived) : !r.archived))
        .map(({ attachment_data, employee_signature, manager_signature, ...rest }) => ({
          ...rest,
          has_employee_signature: Boolean(employee_signature),
          has_manager_signature: Boolean(manager_signature),
          has_attachment: Boolean(attachment_data),
        }))
        .slice()
        .reverse();
      return [filtered];
    }

    // UPDATE leave_requests withdraw
    if (ql === "update leave_requests set status = 'withdrawn' where id = ?") {
      const lr = db.leave_requests.find((r) => Number(r.id) === Number(params[0]));
      if (lr) lr.status = "withdrawn";
      return [{ affectedRows: lr ? 1 : 0 }];
    }

    // UPDATE leave_requests status
    if (ql.startsWith("update leave_requests set status = ?")) {
      const [status, admin_remarks, manager_signature, reviewed_by, reviewed_at, id] = params;
      const lr = db.leave_requests.find((r) => Number(r.id) === Number(id));
      if (lr) {
        lr.status = status;
        lr.admin_remarks = admin_remarks;
        lr.manager_signature = manager_signature;
        lr.reviewed_by = reviewed_by;
        lr.reviewed_at = reviewed_at;
      }
      return [{ affectedRows: lr ? 1 : 0 }];
    }

    // UPDATE leave_requests archive
    if (ql.startsWith("update leave_requests set archived = ?")) {
      const [archived, id] = params;
      const lr = db.leave_requests.find((r) => Number(r.id) === Number(id));
      if (lr) lr.archived = archived;
      return [{ affectedRows: lr ? 1 : 0 }];
    }

    // Attendance queries & updates for leave sync
    if (ql.startsWith("update attendance set archived = 1 where leave_request_id = ?")) {
      const leaveId = Number(params[0]);
      let changed = 0;
      for (const a of db.attendance) {
        if (Number(a.leave_request_id) === leaveId) {
          a.archived = 1;
          changed++;
        }
      }
      return [{ affectedRows: changed }];
    }

    if (ql.startsWith("update attendance set archived = 0, event = 'leave'")) {
      const [status, notes, leaveId] = params;
      let changed = 0;
      for (const a of db.attendance) {
        if (Number(a.leave_request_id) === Number(leaveId)) {
          a.archived = 0;
          a.event = "leave";
          a.method = "leave-form";
          a.attendance_slot = "leave";
          a.status = status;
          a.notes = notes;
          changed++;
        }
      }
      return [{ affectedRows: changed }];
    }

    if (ql.includes("from attendance where leave_request_id = ?")) {
      const leaveId = Number(params[0]);
      return [db.attendance.filter((a) => Number(a.leave_request_id) === leaveId)];
    }

    if (ql.startsWith("insert into attendance")) {
      const id = db.nextAttId++;
      db.attendance.push({
        id,
        person_id: String(params[0]),
        name: params[1],
        department: params[2],
        event: "leave",
        point: null,
        method: "leave-form",
        device_time: params[3],
        attendance_work_date: params[4],
        attendance_slot: "leave",
        status: params[5],
        archived: 0,
        photo: null,
        notes: params[6],
        leave_request_id: Number(params[7]),
      });
      return [{ insertId: id, affectedRows: 1 }];
    }

    if (ql.startsWith("insert into email_notification_logs")) {
      const isSkipped = ql.includes("'skipped'");
      const isSent = ql.includes("'sent'");
      db.email_notification_logs.push({
        id: db.email_notification_logs.length + 1,
        work_date: params[0],
        notification_type: params[1],
        target_person_id: params[2],
        target_person_name: params[3],
        recipient_email: isSkipped ? "(none)" : params[4],
        subject: isSkipped ? params[4] : params[5],
        status: isSkipped ? "skipped" : isSent ? "sent" : "failed",
        provider_message_id: isSent ? params[6] : null,
        error_message: isSkipped ? params[5] : isSent ? null : params[6],
        trigger_source: isSkipped ? params[6] : params[7],
      });
      return [{ affectedRows: 1 }];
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

    return [[]];
  },
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === "mysql2/promise") {
    return { createPool: () => mockPool };
  }
  return origLoad.apply(this, arguments);
};

const {
  app,
  signStaffJwt,
  signFaceToken,
  computeAttendanceStatusServer,
  detectMissingPunchesForDateServer,
  LEAVE_ATTENDANCE_STATUS_LABEL,
  buildLeaveStatusEmailTemplate,
  sendLeaveDecisionEmailServer,
  withDbTransactionServer,
} = require("../server.js");

let server;
let baseUrl;
let adminToken;
let richardFaceToken;
let royFaceToken;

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

describe("Employee Leave Form Submission, Attendance Logging & Notification Suppression", () => {
  before(async () => {
    resetDb();
    adminToken = signStaffJwt(db.persons[0]);
    const now = Date.now();
    richardFaceToken = signFaceToken({
      typ: "face-scan",
      pid: "9",
      name: "Richard",
      department: "II-TECHNICAL PERSONNEL",
      iat: now,
      exp: now + 5 * 60 * 1000,
      jti: "jti-richard-1",
    });
    royFaceToken = signFaceToken({
      typ: "face-scan",
      pid: "11",
      name: "Roy",
      department: "UTILITY",
      iat: now,
      exp: now + 5 * 60 * 1000,
      jti: "jti-roy-1",
    });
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

  const sentAdminEmails = [];

  beforeEach(() => {
    resetDb();
    sentAdminEmails.length = 0;
    app.locals.emailSender = async (msg) => {
      sentAdminEmails.push(msg);
      return { ok: true, id: `re_mock_${sentAdminEmails.length}` };
    };
  });

  it("rejects unauthenticated leave submission without a valid face verification token", async () => {
    const res = await requestJson("POST", "/api/leave-requests/submit", {
      body: {
        leave_type: "Sick",
        start_date: "2026-12-22",
        end_date: "2026-12-22",
        reason: "Fever",
      },
    });
    assert.equal(res.status, 401);
  });

  it("logs 'submitted a leave form.' in attendance for every leave date and blocks overlaps", async () => {
    const submitRes = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        manager_name: "Engr. Santos",
        leave_type: "Vacation",
        start_date: "2026-12-22",
        end_date: "2026-12-23",
        duration_type: "full_day",
        reason: "Family trip out of town",
        contact_number: "09171234567",
      },
    });

    assert.equal(submitRes.status, 201);
    assert.equal(submitRes.body.success, true);
    assert.equal(submitRes.body.attendanceStatusLabel, "submitted a leave form.");
    assert.deepEqual(submitRes.body.attendanceDatesLogged, ["2026-12-22", "2026-12-23"]);
    assert.equal(submitRes.body.leaveRequest.manager_name, "Engr. Santos");
    assert.equal(submitRes.body.leaveRequest.total_days, 2);

    const leaveAttRows = db.attendance.filter((a) => a.event === "leave" && a.person_id === "9");
    assert.equal(leaveAttRows.length, 2);
    for (const row of leaveAttRows) {
      assert.equal(row.status, LEAVE_ATTENDANCE_STATUS_LABEL);
      assert.equal(row.method, "leave-form");
      assert.equal(row.leave_request_id, submitRes.body.leaveRequest.id);
      assert.equal(computeAttendanceStatusServer(row, { morning_start: "08:00" }), "submitted a leave form.");
    }

    // Submitting overlapping leave dates must return 409
    const overlapRes = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-23",
        end_date: "2026-12-24",
        reason: "Overlap check",
      },
    });
    assert.equal(overlapRes.status, 409);
  });

  it("suppresses BOTH Missing Time-In and Missing Time-Out notifications once leave is submitted", async () => {
    const settings = { skip_weekends: true, skip_holidays: true, exclude_departments: [] };

    // Before leave submission on 2026-12-22 (Tuesday):
    // Richard has no time-in -> flagged for missing_in
    // Roy timed in at 07:10 AM with no time-out -> flagged for missing_out
    const beforeIn = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-22",
      settings,
    });
    assert.deepEqual(beforeIn.flagged.map((f) => f.personId), ["9"]);

    const beforeOut = await detectMissingPunchesForDateServer({
      checkType: "missing_out",
      workDate: "2026-12-22",
      settings,
    });
    assert.deepEqual(beforeOut.flagged.map((f) => f.personId), ["11"]);

    // 1) Richard submits full-day Sick leave for 2026-12-22
    const richardLeave = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-22",
        end_date: "2026-12-22",
        reason: "Not feeling well",
      },
    });
    assert.equal(richardLeave.status, 201);

    // 2) Roy submits Half Day (PM) Sick leave for 2026-12-22 after timing in earlier
    const royLeave = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": royFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-22",
        end_date: "2026-12-22",
        duration_type: "half_day_pm",
        reason: "Went home sick in afternoon",
      },
    });
    assert.equal(royLeave.status, 201);

    // After leave submission:
    // - Richard (full_day) is skipped for BOTH missing_in and missing_out
    // - Roy (half_day_pm) already timed in at 07:10 AM (so not flagged for missing_in) and is skipped for missing_out!
    const afterIn = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-22",
      settings,
    });
    assert.equal(afterIn.flagged.length, 0);
    assert.equal(afterIn.skippedOnLeaveCount, 1);

    const afterOut = await detectMissingPunchesForDateServer({
      checkType: "missing_out",
      workDate: "2026-12-22",
      settings,
    });
    assert.equal(afterOut.flagged.length, 0);
    assert.equal(afterOut.skippedOnLeaveCount, 2);

    // 3) Admin rejects Richard's leave -> linked attendance row archived & missing_in alert re-enabled!
    const rejectRes = await requestJson("PATCH", `/api/leave-requests/${richardLeave.body.leaveRequest.id}/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { status: "rejected", admin_remarks: "No prior notice", send_email: false },
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.data.status, "rejected");

    const richardAtt = db.attendance.find((a) => a.leave_request_id === richardLeave.body.leaveRequest.id);
    assert.equal(richardAtt.archived, 1);

    const afterRejectIn = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-22",
      settings,
    });
    assert.deepEqual(afterRejectIn.flagged.map((f) => f.personId), ["9"]);

    // 4) Admin approves Richard's leave -> attendance row restored & alert suppressed again!
    const approveRes = await requestJson("PATCH", `/api/leave-requests/${richardLeave.body.leaveRequest.id}/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { status: "approved", admin_remarks: "Medical note received", send_email: false },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(richardAtt.archived, 0);

    const afterApproveIn = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-22",
      settings,
    });
    assert.equal(afterApproveIn.flagged.length, 0);
  });

  it("protects admin /api/leave-requests routes and returns submitted forms for PDF viewing", async () => {
    const unauth = await requestJson("GET", "/api/leave-requests");
    assert.equal(unauth.status, 401);

    const sub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        manager_name: "Manager Cruz",
        leave_type: "Other",
        other_leave_type: "Dental Checkup",
        start_date: "2026-12-23",
        end_date: "2026-12-23",
        reason: "Scheduled dentist visit",
      },
    });
    assert.equal(sub.status, 201);

    const listRes = await requestJson("GET", "/api/leave-requests", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.total, 1);
    assert.equal(listRes.body.counts.submitted, 1);

    const detailRes = await requestJson("GET", `/api/leave-requests/${sub.body.leaveRequest.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.other_leave_type, "Dental Checkup");
    assert.equal(detailRes.body.data.employee_email, "richard@gmail.com");
  });

  it("persists employee_signature on submit and manager_signature on approval, rejecting invalid image data", async () => {
    const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

    const badSig = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-23",
        end_date: "2026-12-23",
        reason: "Migraine",
        employee_signature: "not-a-valid-image",
      },
    });
    assert.equal(badSig.status, 400);

    const okSub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-23",
        end_date: "2026-12-23",
        reason: "Migraine",
        employee_signature: samplePng,
      },
    });
    assert.equal(okSub.status, 201);
    assert.equal(okSub.body.leaveRequest.employee_signature, samplePng);

    const approveWithSig = await requestJson(
      "PATCH",
      `/api/leave-requests/${okSub.body.leaveRequest.id}/status`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: {
          status: "approved",
          admin_remarks: "Approved with electronic signature",
          manager_signature: samplePng,
          send_email: false,
        },
      }
    );
    assert.equal(approveWithSig.status, 200);
    assert.equal(approveWithSig.body.data.manager_signature, samplePng);
  });

  it("builds branded Gmail templates and sends/logs automated leave approval & rejection emails", async () => {
    const sampleLeave = {
      id: 7,
      person_id: "9",
      employee_name: "Richard",
      department: "II-TECHNICAL PERSONNEL",
      leave_type: "Vacation",
      start_date: "2026-12-24",
      end_date: "2026-12-25",
      duration_type: "full_day",
      total_days: 2,
      admin_remarks: "Enjoy your holiday!",
      reviewed_by: "Multifactors Admin",
      reviewed_at: "2026-12-23 16:00:00",
    };

    const approvedTpl = buildLeaveStatusEmailTemplate({
      leaveRequest: sampleLeave,
      person: db.persons[1],
      status: "approved",
    });
    assert.match(approvedTpl.subject, /Leave Request Approved — Vacation .* \[AR-000007\]/);
    assert.match(approvedTpl.html, /APPROVED/);
    assert.match(approvedTpl.html, /Enjoy your holiday!/);
    assert.match(approvedTpl.html, /submitted a leave form\./);

    const rejectedTpl = buildLeaveStatusEmailTemplate({
      leaveRequest: { ...sampleLeave, admin_remarks: "Insufficient coverage" },
      person: db.persons[1],
      status: "rejected",
    });
    assert.match(rejectedTpl.subject, /Leave Request Rejected — Vacation .* \[AR-000007\]/);
    assert.match(rejectedTpl.html, /REJECTED/);
    assert.match(rejectedTpl.html, /Insufficient coverage/);
    assert.match(rejectedTpl.html, /removed from Attendance Records/);

    // 1) Successful Gmail send -> logged as 'sent' with notification_type = 'leave_approved'
    const sentMessages = [];
    const okSender = async (msg) => {
      sentMessages.push(msg);
      return { ok: true, id: "re_leave_ok_1" };
    };
    const sentRes = await sendLeaveDecisionEmailServer({
      leaveRequest: sampleLeave,
      nextStatus: "approved",
      emailSender: okSender,
    });
    assert.equal(sentRes.status, "sent");
    assert.equal(sentRes.recipientEmail, "richard@gmail.com");
    assert.equal(sentRes.providerMessageId, "re_leave_ok_1");
    assert.equal(sentMessages.length, 1);
    assert.equal(db.email_notification_logs.length, 1);
    assert.equal(db.email_notification_logs[0].notification_type, "leave_approved");
    assert.equal(db.email_notification_logs[0].status, "sent");

    // 2) Resend API failure -> non-throwing, logged as 'failed' with 'leave_rejected'
    const failRes = await sendLeaveDecisionEmailServer({
      leaveRequest: sampleLeave,
      nextStatus: "rejected",
      emailSender: async () => ({ ok: false, error: "Resend quota exceeded" }),
    });
    assert.equal(failRes.status, "failed");
    assert.match(failRes.error, /Resend quota exceeded/);
    assert.equal(db.email_notification_logs[1].notification_type, "leave_rejected");
    assert.equal(db.email_notification_logs[1].status, "failed");

    // 3) Employee with no Gmail saved in Persons -> skipped cleanly without error
    db.persons.find((p) => p.id === "11").email = null;
    const subNoEmail = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": royFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-23",
        end_date: "2026-12-23",
        reason: "Rest",
      },
    });
    assert.equal(subNoEmail.status, 201);

    const approveNoEmail = await requestJson(
      "PATCH",
      `/api/leave-requests/${subNoEmail.body.leaveRequest.id}/status`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "approved", admin_remarks: "Get well soon" },
      }
    );
    assert.equal(approveNoEmail.status, 200);
    assert.equal(approveNoEmail.body.emailNotification.status, "skipped");
    assert.match(approveNoEmail.body.emailNotification.error, /No valid email/i);

    // 4) Resetting back to 'submitted' does not send an email
    const resetRes = await requestJson(
      "PATCH",
      `/api/leave-requests/${subNoEmail.body.leaveRequest.id}/status`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "submitted" },
      }
    );
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.emailNotification.status, "not_applicable");
  });

  it("supports optional supporting document / medical certificate attachments on submit and admin detail", async () => {
    const samplePdf = "data:application/pdf;base64,JVBERi0xLjQKJeLjz9MK";
    const sampleJpg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a";

    // Reject unsupported attachment MIME type
    const badAtt = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-28",
        end_date: "2026-12-28",
        reason: "Flu",
        attachment_data: "data:text/plain;base64,SGVsbG8=",
        attachment_name: "notes.txt",
      },
    });
    assert.equal(badAtt.status, 400);

    // Accept PDF supporting document
    const okPdf = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-28",
        end_date: "2026-12-28",
        reason: "Medical checkup",
        attachment_data: samplePdf,
        attachment_name: "medical_cert.pdf",
      },
    });
    assert.equal(okPdf.status, 201);
    assert.equal(okPdf.body.leaveRequest.has_attachment, true);
    assert.equal(okPdf.body.leaveRequest.attachment_mime, "application/pdf");
    assert.equal(okPdf.body.leaveRequest.attachment_name, "medical_cert.pdf");

    // Accept compressed image supporting document
    const okImg = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": royFaceToken },
      body: {
        leave_type: "Bereavement",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        reason: "Family bereavement",
        attachment_data: sampleJpg,
        attachment_name: "notice.jpg",
      },
    });
    assert.equal(okImg.status, 201);
    assert.equal(okImg.body.leaveRequest.has_attachment, true);
    assert.equal(okImg.body.leaveRequest.attachment_mime, "image/jpeg");

    // Admin list exposes has_attachment without shipping heavy blob; detail returns full attachment_data
    const listRes = await requestJson("GET", "/api/leave-requests", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    const listedPdf = listRes.body.data.find((r) => r.id === okPdf.body.leaveRequest.id);
    assert.equal(listedPdf.has_attachment, true);
    assert.equal(listedPdf.attachment_data, undefined);

    const detailRes = await requestJson("GET", `/api/leave-requests/${okPdf.body.leaveRequest.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.attachment_data, samplePdf);
  });

  it("allows face-verified employee to withdraw pending leave, blocks other users & approved leaves, and unblocks re-submission", async () => {
    const sub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Vacation",
        start_date: "2026-12-30",
        end_date: "2026-12-30",
        reason: "Wrong date entered",
      },
    });
    assert.equal(sub.status, 201);
    const leaveId = sub.body.leaveRequest.id;

    // Another employee cannot withdraw Richard's request
    const wrongUser = await requestJson("PATCH", `/api/leave-requests/${leaveId}/withdraw`, {
      headers: { "X-Face-Token": royFaceToken },
    });
    assert.equal(wrongUser.status, 403);

    // Richard withdraws his pending request
    const withdrawRes = await requestJson("PATCH", `/api/leave-requests/${leaveId}/withdraw`, {
      headers: { "X-Face-Token": richardFaceToken },
    });
    assert.equal(withdrawRes.status, 200);
    assert.equal(withdrawRes.body.data.status, "withdrawn");

    // Linked attendance entry is archived
    const linkedAtt = db.attendance.filter((a) => Number(a.leave_request_id) === Number(leaveId));
    assert.equal(linkedAtt.length, 1);
    assert.equal(linkedAtt[0].archived, 1);

    // Re-submitting for the same date now succeeds (overlap check unblocked!)
    const resub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Vacation",
        start_date: "2026-12-30",
        end_date: "2026-12-30",
        reason: "Corrected vacation request",
      },
    });
    assert.equal(resub.status, 201);

    // Approve the new request, then confirm withdrawing an approved request is blocked (409)
    const approveRes = await requestJson(
      "PATCH",
      `/api/leave-requests/${resub.body.leaveRequest.id}/status`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "approved", send_email: false },
      }
    );
    assert.equal(approveRes.status, 200);

    const withdrawApproved = await requestJson(
      "PATCH",
      `/api/leave-requests/${resub.body.leaveRequest.id}/status`,
      { headers: { Authorization: `Bearer ${adminToken}` }, body: { status: "approved", send_email: false } }
    );
    assert.equal(withdrawApproved.status, 200);

    const blockedWithdraw = await requestJson(
      "PATCH",
      `/api/leave-requests/${resub.body.leaveRequest.id}/withdraw`,
      { headers: { "X-Face-Token": richardFaceToken } }
    );
    assert.equal(blockedWithdraw.status, 409);
  });

  it("issues 30-minute face verification tokens for purpose='leave' while keeping scan tokens at 5 minutes", async () => {
    const unitDesc = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));
    db.persons[1].descriptor = JSON.stringify(unitDesc);
    const origQuery = mockPool.query.bind(mockPool);
    mockPool.query = async (sql, params) => {
      if (String(sql).toLowerCase().includes("descriptor is not null")) {
        return [[{ ...db.persons[1], descriptor: JSON.stringify(unitDesc) }]];
      }
      return origQuery(sql, params);
    };

    try {
      const leaveVerify = await requestJson("POST", "/api/face/verify", {
        body: { descriptor: unitDesc, purpose: "leave" },
      });
      assert.equal(leaveVerify.status, 200);
      assert.equal(leaveVerify.body.matched, true);
      assert.equal(leaveVerify.body.ttlSeconds, 1800);
      assert.ok(leaveVerify.body.expiresAt >= Date.now() + 29 * 60 * 1000);

      const scanVerify = await requestJson("POST", "/api/face/verify", {
        body: { descriptor: unitDesc, purpose: "scan" },
      });
      assert.equal(scanVerify.status, 200);
      assert.equal(scanVerify.body.matched, true);
      assert.equal(scanVerify.body.ttlSeconds, 300);
      assert.ok(scanVerify.body.expiresAt <= Date.now() + 6 * 60 * 1000);
    } finally {
      mockPool.query = origQuery;
    }
  });

  it("emails company Gmail (multifactorssales@gmail.com) with attachment on submit and exposes /pending-count", async () => {
    const samplePdf = "data:application/pdf;base64,JVBERi0xLjQKJeLjz9MK";
    const sub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        manager_name: "Sir Noel",
        leave_type: "Sick",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        reason: "High fever",
        attachment_data: samplePdf,
        attachment_name: "med_cert.pdf",
      },
    });
    assert.equal(sub.status, 201);
    assert.equal(sub.body.adminEmailNotification.status, "sent");
    assert.equal(sub.body.adminEmailNotification.attachmentIncluded, true);
    assert.equal(sentAdminEmails.length, 1);
    assert.equal(sentAdminEmails[0].to, "multifactorssales@gmail.com");
    assert.match(sentAdminEmails[0].subject, /New Leave Request — Richard \(Sick/);
    assert.equal(sentAdminEmails[0].attachments.length, 1);
    assert.equal(sentAdminEmails[0].attachments[0].filename, "med_cert.pdf");
    assert.equal(sentAdminEmails[0].attachments[0].content, "JVBERi0xLjQKJeLjz9MK");

    // Logged in email_notification_logs as 'leave_submitted'
    const logRow = db.email_notification_logs.find((l) => l.notification_type === "leave_submitted");
    assert.ok(logRow);
    assert.equal(logRow.recipient_email, "multifactorssales@gmail.com");
    assert.equal(logRow.status, "sent");

    // Pending count endpoint returns 1
    const pendingRes = await requestJson("GET", "/api/leave-requests/pending-count", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(pendingRes.status, 200);
    assert.equal(pendingRes.body.pending, 1);
  });

  it("excludes weekends and holidays on multi-day leaves and rejects weekend/holiday-only ranges", async () => {
    // Christmas Day (Friday 2026-12-25) is a holiday; Dec 26-27 is Sat-Sun; Dec 28 is Monday
    db.holidays = [
      { id: 1, date: "2026-12-25", type: "regular", department: "", description: "Christmas Day" },
    ];

    // Fri Dec 25 -> Mon Dec 28 => only 1 working day (Dec 28)!
    const res = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Vacation",
        start_date: "2026-12-25",
        end_date: "2026-12-28",
        reason: "Holiday trip",
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.leaveRequest.total_days, 1);
    assert.deepEqual(res.body.attendanceDatesLogged, ["2026-12-28"]);
    assert.deepEqual(res.body.skippedWeekends, ["2026-12-26", "2026-12-27"]);
    assert.equal(res.body.skippedHolidays.length, 1);
    assert.equal(res.body.skippedHolidays[0].date, "2026-12-25");

    // Weekend-only multi-day range (Sat Dec 26 -> Sun Dec 27) rejected with 400
    const weekendOnly = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": royFaceToken },
      body: {
        leave_type: "Vacation",
        start_date: "2026-12-26",
        end_date: "2026-12-27",
        reason: "Weekend only",
      },
    });
    assert.equal(weekendOnly.status, 400);
  });

  it("enforces half-day accuracy in missing-punch alerts (half_day_am vs half_day_pm)", async () => {
    const settings = { skip_weekends: true, skip_holidays: true, exclude_departments: [] };
    db.attendance = [
      // Richard (half_day_am) arrives for afternoon shift at 13:05 and forgets to time out!
      {
        id: 201,
        person_id: "9",
        name: "Richard",
        department: "II-TECHNICAL PERSONNEL",
        event: "time-in",
        method: "face",
        device_time: "2026-12-29 13:05:00",
        attendance_work_date: "2026-12-29",
        status: "on-time",
        archived: 0,
        leave_request_id: null,
      },
    ];

    // Richard submits half_day_am; Roy submits half_day_pm (without punching in for morning!)
    const rSub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        duration_type: "half_day_am",
        reason: "Morning clinic visit",
      },
    });
    assert.equal(rSub.status, 201);

    const roySub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": royFaceToken },
      body: {
        leave_type: "Sick",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        duration_type: "half_day_pm",
        reason: "Afternoon appointment",
      },
    });
    assert.equal(roySub.status, 201);

    // Missing Time-In: Richard (half_day_am) is SKIPPED, but Roy (half_day_pm, no morning punch) IS FLAGGED!
    const inCheck = await detectMissingPunchesForDateServer({
      checkType: "missing_in",
      workDate: "2026-12-29",
      settings,
    });
    assert.deepEqual(inCheck.flagged.map((f) => f.personId), ["11"]);
    assert.equal(inCheck.skippedOnLeaveCount, 1);

    // Missing Time-Out: Roy (half_day_pm) is SKIPPED, but Richard (half_day_am, timed in 13:05, no out) IS FLAGGED!
    const outCheck = await detectMissingPunchesForDateServer({
      checkType: "missing_out",
      workDate: "2026-12-29",
      settings,
    });
    assert.deepEqual(outCheck.flagged.map((f) => f.personId), ["9"]);
    assert.equal(outCheck.skippedOnLeaveCount, 1);
  });

  it("omits heavy employee_signature & manager_signature blobs from admin list while returning them on detail", async () => {
    const samplePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const sub = await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        manager_name: "Engr. Reyes",
        leave_type: "Sick",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        reason: "Cold",
        employee_signature: samplePng,
      },
    });
    assert.equal(sub.status, 201);

    const approve = await requestJson(
      "PATCH",
      `/api/leave-requests/${sub.body.leaveRequest.id}/status`,
      {
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { status: "approved", manager_signature: samplePng, send_email: false },
      }
    );
    assert.equal(approve.status, 200);

    // List endpoint omits heavy signature Base64 blobs, exposes lightweight booleans
    const listRes = await requestJson("GET", "/api/leave-requests", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(listRes.status, 200);
    const listed = listRes.body.data.find((r) => r.id === sub.body.leaveRequest.id);
    assert.equal(listed.has_employee_signature, true);
    assert.equal(listed.has_manager_signature, true);
    assert.equal(listed.employee_signature, undefined);
    assert.equal(listed.manager_signature, undefined);

    // Detail endpoint includes full signature blobs for LeavePdfModal
    const detailRes = await requestJson("GET", `/api/leave-requests/${sub.body.leaveRequest.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.data.employee_signature, samplePng);
    assert.equal(detailRes.body.data.manager_signature, samplePng);
  });

  it("returns deduplicated manager/supervisor autocomplete suggestions on GET /api/leave-requests/my-recent", async () => {
    await requestJson("POST", "/api/leave-requests/submit", {
      headers: { "X-Face-Token": richardFaceToken },
      body: {
        manager_name: "Engr. Villanueva",
        leave_type: "Vacation",
        start_date: "2026-12-29",
        end_date: "2026-12-29",
        reason: "Family errand",
      },
    });

    const recentRes = await requestJson("GET", "/api/leave-requests/my-recent", {
      headers: { "X-Face-Token": richardFaceToken },
    });
    assert.equal(recentRes.status, 200);
    assert.ok(Array.isArray(recentRes.body.managers));
    assert.ok(recentRes.body.managers.includes("Engr. Villanueva"));
    assert.ok(recentRes.body.managers.includes("Multifactors Admin"));
  });

  it("wraps leave mutations in MySQL transactions (commit on success, rollback on error, always release)", async () => {
    const events = [];
    const fakeConn = {
      query: (...args) => mockPool.query(...args),
      async beginTransaction() {
        events.push("begin");
      },
      async commit() {
        events.push("commit");
      },
      async rollback() {
        events.push("rollback");
      },
      release() {
        events.push("release");
      },
    };
    mockPool.getConnection = async () => fakeConn;

    try {
      // 1) Success path via endpoint (POST /submit)
      const subRes = await requestJson("POST", "/api/leave-requests/submit", {
        headers: { "X-Face-Token": richardFaceToken },
        body: {
          leave_type: "Sick",
          start_date: "2026-12-29",
          end_date: "2026-12-29",
          reason: "Transactional submit test",
        },
      });
      assert.equal(subRes.status, 201);
      assert.deepEqual(events, ["begin", "commit", "release"]);

      // 2) Error path rolls back and still releases connection
      events.length = 0;
      await assert.rejects(
        () =>
          withDbTransactionServer(async () => {
            throw new Error("Simulated attendance insert failure");
          }),
        /Simulated attendance insert failure/
      );
      assert.deepEqual(events, ["begin", "rollback", "release"]);
    } finally {
      delete mockPool.getConnection;
    }
  });
});
