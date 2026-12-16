const https = require("https");
const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");
require("dotenv").config();
require("dotenv").config({ path: ".env.local", override: true });

const REMOTE_BASE_URL = String(
  process.env.CPANEL_API_URL ||
    process.env.REMOTE_API_URL ||
    "https://attendance.multifactors-sales.com"
).replace(/\/+$/, "");
const REMOTE_QUERY_URL = `${REMOTE_BASE_URL}/api/db/query`;
const REMOTE_LOGIN_URL = `${REMOTE_BASE_URL}/api/auth/login`;

const LOCAL_DB_CONFIG = {
  host: process.env.LOCAL_DB_HOST || process.env.DB_HOST || "localhost",
  port: Number(process.env.LOCAL_DB_PORT || process.env.DB_PORT || 3306),
  user: process.env.LOCAL_DB_USER || process.env.DB_USER || "root",
  password: process.env.LOCAL_DB_PASSWORD ?? (process.env.DB_PASSWORD ?? ""),
  database: process.env.LOCAL_DB_NAME || process.env.DB_NAME || "multifac_attendance",
};

function parseCliArgs() {
  const args = process.argv.slice(2);
  const opts = {
    noDb: false,
    includePhotos: false,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--email" && args[i + 1]) opts.email = args[++i];
    else if (args[i] === "--password" && args[i + 1]) opts.password = args[++i];
    else if (args[i] === "--token" && args[i + 1]) opts.token = args[++i];
    else if (args[i] === "--from" && args[i + 1]) opts.from = args[++i];
    else if (args[i] === "--to" && args[i + 1]) opts.to = args[++i];
    else if (args[i] === "--period" && args[i + 1]) opts.period = args[++i];
    else if (args[i] === "--no-db") opts.noDb = true;
    else if (args[i] === "--include-photos") opts.includePhotos = true;
  }
  return opts;
}

function postJson(url, payload, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(payload);
    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
          ...extraHeaders,
        },
        rejectUnauthorized: false,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Remote HTTP error ${res.statusCode} on POST ${url}: ${raw}`));
          }
          try {
            const parsed = JSON.parse(raw);
            if (parsed.error) {
              return reject(new Error(`Remote DB query error: ${JSON.stringify(parsed.error)}`));
            }
            resolve(parsed);
          } catch (e) {
            reject(new Error(`Failed to parse JSON from ${url}: ${e.message}`));
          }
        });
      }
    );
    req.on("error", (err) => reject(new Error(`Network error on POST ${url}: ${err.message}`)));
    req.write(postData);
    req.end();
  });
}

function formatMysqlDatetime(val) {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  if (str.includes("T")) {
    return str.replace("T", " ").replace(/\..+$/, "").replace(/Z$/, "").slice(0, 19);
  }
  return str.slice(0, 19);
}

function formatMysqlDate(val) {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  return str.slice(0, 10);
}

function serializeJsonField(val, fallback = "[]") {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "string") return val.trim() || fallback;
  return JSON.stringify(val);
}

async function obtainAdminToken(cliOpts) {
  const explicitToken = cliOpts.token || process.env.CPANEL_ADMIN_TOKEN || "";
  if (explicitToken) {
    return explicitToken.trim();
  }
  const email = cliOpts.email || process.env.CPANEL_ADMIN_EMAIL || "multifactors-sales@gmail.com";
  const password = cliOpts.password || process.env.CPANEL_ADMIN_PASSWORD || "";
  if (!password) {
    throw new Error(
      "Admin authentication required. Pass --email and --password (or --token), or set CPANEL_ADMIN_EMAIL / CPANEL_ADMIN_PASSWORD in .env.local."
    );
  }
  const loginRes = await postJson(REMOTE_LOGIN_URL, { email, password });
  const token = loginRes?.data?.session?.access_token;
  if (!token) {
    throw new Error("Admin login succeeded but did not return an access_token.");
  }
  return token;
}

async function safeSelectRemote(table, select, authHeaders, extra = {}) {
  try {
    const res = await postJson(
      REMOTE_QUERY_URL,
      { table, action: "select", select, ...extra },
      authHeaders
    );
    return { ok: true, data: res.data || [] };
  } catch (err) {
    console.warn(`Warning: Failed to fetch remote table '${table}': ${err.message}`);
    return { ok: false, data: [], error: err.message };
  }
}

async function fetchAllRemoteAttendance(authHeaders, cliOpts) {
  const selectCols = cliOpts.includePhotos
    ? "*"
    : "id,person_id,name,department,event,point,method,device_time,attendance_work_date,attendance_slot,created_at,status,ot_status,archived,notes";
  const filters = [];
  if (cliOpts.from) {
    filters.push({ column: "device_time", op: "gte", value: `${cliOpts.from} 00:00:00` });
  }
  if (cliOpts.to) {
    filters.push({ column: "device_time", op: "lte", value: `${cliOpts.to} 23:59:59` });
  }

  const pageSize = 5000;
  let offset = 0;
  const map = new Map();

  while (true) {
    const res = await postJson(
      REMOTE_QUERY_URL,
      {
        table: "attendance",
        action: "select",
        select: selectCols,
        filters,
        orders: [{ column: "id", ascending: true }],
        limit: pageSize,
        offset,
      },
      authHeaders
    );
    const batch = res.data || [];
    for (const row of batch) {
      map.set(Number(row.id), row);
    }
    if (batch.length < pageSize) break;
    offset += batch.length;
  }

  return Array.from(map.values()).sort((a, b) =>
    String(a.device_time || "").localeCompare(String(b.device_time || ""))
  );
}

async function getLocalTables(conn) {
  const [rows] = await conn.query("SHOW TABLES");
  return new Set(rows.map((r) => String(Object.values(r)[0])));
}

async function getLocalTableColumns(conn, tableName) {
  const [rows] = await conn.query(`SHOW COLUMNS FROM \`${tableName}\``);
  return new Set(rows.map((r) => r.Field));
}

async function upsertGenericRows(conn, tableName, rows, keyCol = "id", transformRow = (r) => r) {
  const localCols = await getLocalTableColumns(conn, tableName);
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  for (const raw of rows) {
    const row = transformRow(raw);
    const cols = Object.keys(row).filter((c) => localCols.has(c) && row[c] !== undefined);
    if (cols.length === 0) continue;

    const colList = cols.map((c) => `\`${c}\``).join(", ");
    const placeholders = cols.map(() => "?").join(", ");
    const updateCols = cols.filter((c) => c !== keyCol);
    const updates =
      updateCols.length > 0
        ? updateCols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(", ")
        : `\`${keyCol}\` = VALUES(\`${keyCol}\`)`;

    const [res] = await conn.execute(
      `INSERT INTO \`${tableName}\` (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`,
      cols.map((c) => row[c])
    );
    if (res.affectedRows === 1) inserted++;
    else if (res.affectedRows === 2) updated++;
    else unchanged++;
  }

  return { inserted, updated, unchanged };
}

async function run() {
  const cliOpts = parseCliArgs();
  console.log("=== Fetching Latest Updated Payroll + Approved & Denied OT from cPanel ===");
  console.log(`Remote cPanel server: ${REMOTE_BASE_URL}`);

  const adminToken = await obtainAdminToken(cliOpts);
  const authHeaders = {
    Authorization: `Bearer ${adminToken}`,
    "X-Auth-Token": adminToken,
  };

  const periodFilters = cliOpts.period
    ? [{ column: "period", op: "eq", value: cliOpts.period }]
    : [];

  const [
    periodsRes,
    historyRes,
    logsRes,
    personsRes,
    deptRatesRes,
    holidaysRes,
    settingsRes,
    expensesRes,
    cashAdvancesRes,
    thirteenthRes,
    remoteAttendance,
  ] = await Promise.all([
    safeSelectRemote("payroll_periods", "*", authHeaders, {
      filters: periodFilters,
      orders: [{ column: "updated_at", ascending: false }],
    }),
    safeSelectRemote("payroll_released_history", "*", authHeaders, {
      filters: periodFilters,
      orders: [{ column: "released_at", ascending: false }],
    }),
    safeSelectRemote("payroll_activity_logs", "*", authHeaders, {
      orders: [{ column: "timestamp", ascending: false }],
    }),
    safeSelectRemote(
      "persons",
      "id,name,department,daily_rate,late_penalty,sss,pag_ibig,philhealth,cash_advance,approved,archived,role,updated_at",
      authHeaders
    ),
    safeSelectRemote("department_rates", "*", authHeaders),
    safeSelectRemote("holidays", "*", authHeaders),
    safeSelectRemote("settings", "*", authHeaders),
    safeSelectRemote("expenses", "*", authHeaders),
    safeSelectRemote("cash_advances", "*", authHeaders),
    safeSelectRemote("thirteenth_month_payouts", "*", authHeaders),
    fetchAllRemoteAttendance(authHeaders, cliOpts),
  ]);

  const remotePeriods = periodsRes.data;
  const remoteHistory = historyRes.data;
  const remoteLogs = logsRes.data;
  const remotePersons = personsRes.data;
  const remoteDeptRates = deptRatesRes.data;
  const remoteHolidays = holidaysRes.data;
  const remoteSettings = settingsRes.data;
  const remoteExpenses = expensesRes.data;
  const remoteCashAdvances = cashAdvancesRes.data;
  const remoteThirteenth = thirteenthRes.data;

  const personNameMap = new Map(remotePersons.map((p) => [String(p.id), p]));

  const approvedOtRows = remoteAttendance.filter(
    (r) => String(r.ot_status || "").toLowerCase() === "approved"
  );
  const deniedOtRows = remoteAttendance.filter(
    (r) => String(r.ot_status || "").toLowerCase() === "denied"
  );
  const pendingOtRows = remoteAttendance.filter(
    (r) => String(r.ot_status || "").toLowerCase() === "pending"
  );

  console.log("\nFetched from cPanel:");
  console.log(`  payroll_periods:          ${remotePeriods.length}`);
  console.log(`  payroll_released_history: ${remoteHistory.length}`);
  console.log(`  payroll_activity_logs:    ${remoteLogs.length}`);
  console.log(`  attendance (total):       ${remoteAttendance.length}`);
  console.log(`    - approved OT rows:     ${approvedOtRows.length}`);
  console.log(`    - denied OT rows:       ${deniedOtRows.length}`);
  console.log(`    - pending OT rows:      ${pendingOtRows.length}`);
  console.log(`  expenses:                 ${remoteExpenses.length}`);
  console.log(`  cash_advances:            ${remoteCashAdvances.length}`);
  console.log(`  department_rates:         ${remoteDeptRates.length}`);
  console.log(`  holidays:                 ${remoteHolidays.length}`);
  console.log(`  thirteenth_month_payouts: ${remoteThirteenth.length}`);
  console.log(`  persons:                  ${remotePersons.length}`);

  // Save JSON backup to data/
  const backupDir = path.join(__dirname, "..", "data");
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `cpanel_payroll_full_${timestamp}.json`);
  fs.writeFileSync(
    backupPath,
    JSON.stringify(
      {
        fetched_at: new Date().toISOString(),
        source: REMOTE_BASE_URL,
        summary: {
          payroll_periods: remotePeriods.length,
          payroll_released_history: remoteHistory.length,
          payroll_activity_logs: remoteLogs.length,
          attendance_total: remoteAttendance.length,
          approved_ot_rows: approvedOtRows.length,
          denied_ot_rows: deniedOtRows.length,
          expenses: remoteExpenses.length,
          cash_advances: remoteCashAdvances.length,
          department_rates: remoteDeptRates.length,
          holidays: remoteHolidays.length,
          thirteenth_month_payouts: remoteThirteenth.length,
        },
        payroll_periods: remotePeriods,
        payroll_released_history: remoteHistory,
        payroll_activity_logs: remoteLogs,
        approved_ot_records: approvedOtRows,
        denied_ot_records: deniedOtRows,
        expenses: remoteExpenses,
        cash_advances: remoteCashAdvances,
        department_rates: remoteDeptRates,
        holidays: remoteHolidays,
        settings: remoteSettings,
        thirteenth_month_payouts: remoteThirteenth,
        persons: remotePersons,
      },
      null,
      2
    ),
    "utf8"
  );
  console.log(`\nSaved JSON backup to: ${backupPath}`);

  // Print Approved & Denied OT summary grouped by person + work date
  const summarizeOtByDay = (rows) => {
    const grouped = new Map();
    for (const r of rows) {
      const pid = String(r.person_id);
      const wDate = formatMysqlDate(r.attendance_work_date) || formatMysqlDate(r.device_time) || "unknown";
      const key = `${pid}|${wDate}`;
      if (!grouped.has(key)) {
        const pInfo = personNameMap.get(pid) || {};
        grouped.set(key, {
          person_id: pid,
          name: r.name || pInfo.name || `Employee #${pid}`,
          department: r.department || pInfo.department || "",
          work_date: wDate,
          ot_status: r.ot_status,
          punches: [],
        });
      }
      grouped.get(key).punches.push(`${r.event || "?"}@${String(r.device_time || "").slice(11, 16)}`);
    }
    return Array.from(grouped.values())
      .map((g) => ({
        person_id: g.person_id,
        name: g.name,
        department: g.department,
        work_date: g.work_date,
        ot_status: g.ot_status,
        records: g.punches.length,
        punches: g.punches.join(", "),
      }))
      .sort((a, b) => b.work_date.localeCompare(a.work_date) || a.name.localeCompare(b.name));
  };

  const approvedByDay = summarizeOtByDay(approvedOtRows);
  const deniedByDay = summarizeOtByDay(deniedOtRows);

  console.log(`\nApproved OT Days (${approvedByDay.length} person-days, ${approvedOtRows.length} attendance rows):`);
  if (approvedByDay.length > 0) console.table(approvedByDay);
  else console.log("  (none)");

  console.log(`\nDenied OT Days (${deniedByDay.length} person-days, ${deniedOtRows.length} attendance rows):`);
  if (deniedByDay.length > 0) console.table(deniedByDay);
  else console.log("  (none)");

  // Print Payroll Periods grouped summary
  const periodSummaryMap = new Map();
  for (const pp of remotePeriods) {
    const key = String(pp.period || "");
    if (!periodSummaryMap.has(key)) {
      periodSummaryMap.set(key, {
        period: key,
        employees: 0,
        released: 0,
        unreleased: 0,
        waive_ot: 0,
        waive_early_in: 0,
        total_gross: 0,
        total_net: 0,
        latest_updated: "",
      });
    }
    const entry = periodSummaryMap.get(key);
    entry.employees++;
    if (Number(pp.released) === 1) entry.released++;
    else entry.unreleased++;
    if (Number(pp.waive_overtime) === 1) entry.waive_ot++;
    if (Number(pp.waive_early_in) === 1) entry.waive_early_in++;
    entry.total_gross += Number(pp.gross || 0);
    entry.total_net += Number(pp.net || 0);
    const upd = formatMysqlDatetime(pp.updated_at) || "";
    if (upd > entry.latest_updated) entry.latest_updated = upd;
  }
  const periodSummary = Array.from(periodSummaryMap.values())
    .map((p) => ({
      ...p,
      total_gross: Number(p.total_gross.toFixed(2)),
      total_net: Number(p.total_net.toFixed(2)),
    }))
    .sort((a, b) => b.period.localeCompare(a.period));

  console.log("\ncPanel Payroll Periods Summary:");
  if (periodSummary.length > 0) console.table(periodSummary);
  else console.log("  (none)");

  if (cliOpts.noDb) {
    console.log("\n--no-db specified: skipped local XAMPP MySQL sync.");
    return;
  }

  console.log(
    `\nConnecting to local XAMPP MySQL at ${LOCAL_DB_CONFIG.host}:${LOCAL_DB_CONFIG.port}/${LOCAL_DB_CONFIG.database}...`
  );
  const conn = await mysql.createConnection(LOCAL_DB_CONFIG);

  try {
    const localTables = await getLocalTables(conn);

    // 1. Sync persons (preserve local passwords, descriptors, photos)
    if (localTables.has("persons") && remotePersons.length > 0) {
      const personCols = await getLocalTableColumns(conn, "persons");
      let pIns = 0;
      let pUpd = 0;
      let pUnch = 0;
      for (const p of remotePersons) {
        const candidate = {
          id: String(p.id),
          name: p.name ?? null,
          department: p.department ?? null,
          daily_rate: p.daily_rate ?? 500,
          late_penalty: p.late_penalty ?? 50,
          sss: p.sss ?? null,
          pag_ibig: p.pag_ibig ?? null,
          philhealth: p.philhealth ?? null,
          cash_advance: p.cash_advance ?? 0,
          night_shift_diff: p.night_shift_diff ?? 0,
          approved: p.approved ?? 1,
          archived: p.archived ?? 0,
          role: p.role || "employee",
          updated_at: formatMysqlDatetime(p.updated_at),
        };
        const cols = Object.keys(candidate).filter((c) => personCols.has(c) && candidate[c] !== undefined);
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        const placeholders = cols.map(() => "?").join(", ");
        const updates = cols
          .filter((c) => c !== "id")
          .map((c) => `\`${c}\` = VALUES(\`${c}\`)`)
          .join(", ");
        const [res] = await conn.execute(
          `INSERT INTO persons (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`,
          cols.map((c) => candidate[c])
        );
        if (res.affectedRows === 1) pIns++;
        else if (res.affectedRows === 2) pUpd++;
        else pUnch++;
      }
      console.log(`Synced persons -> Inserted: ${pIns}, Updated: ${pUpd}, Unchanged: ${pUnch}`);
    }

    // 2. Sync department_rates
    if (localTables.has("department_rates") && remoteDeptRates.length > 0) {
      const stats = await upsertGenericRows(conn, "department_rates", remoteDeptRates, "department", (r) => ({
        ...r,
        updated_at: formatMysqlDatetime(r.updated_at),
      }));
      console.log(`Synced department_rates -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`);
    }

    // 3. Sync holidays
    if (localTables.has("holidays") && remoteHolidays.length > 0) {
      const stats = await upsertGenericRows(conn, "holidays", remoteHolidays, "id", (r) => ({
        ...r,
        date: formatMysqlDate(r.date),
        created_at: formatMysqlDatetime(r.created_at),
      }));
      console.log(`Synced holidays -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`);
    }

    // 4. Sync settings (single-row table with insert trigger)
    if (localTables.has("settings") && remoteSettings.length > 0) {
      const s = remoteSettings[0];
      const settingsCols = await getLocalTableColumns(conn, "settings");
      const candidate = { ...s, updated_at: formatMysqlDatetime(s.updated_at) };
      const cols = Object.keys(candidate).filter((c) => c !== "id" && settingsCols.has(c) && candidate[c] !== undefined);
      const [[existingSettings]] = await conn.query("SELECT id FROM settings LIMIT 1");
      if (existingSettings && cols.length > 0) {
        const setClause = cols.map((c) => `\`${c}\` = ?`).join(", ");
        await conn.execute(`UPDATE settings SET ${setClause} WHERE id = ?`, [
          ...cols.map((c) => candidate[c]),
          existingSettings.id,
        ]);
        console.log("Synced settings -> Updated row id=" + existingSettings.id);
      }
    }

    // 5. Sync expenses & cash_advances
    if (localTables.has("expenses") && remoteExpenses.length > 0) {
      const stats = await upsertGenericRows(conn, "expenses", remoteExpenses, "id", (r) => ({
        ...r,
        person_id: String(r.person_id),
        expense_date: formatMysqlDate(r.expense_date),
        created_at: formatMysqlDatetime(r.created_at),
      }));
      console.log(`Synced expenses -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`);
    }

    if (localTables.has("cash_advances") && remoteCashAdvances.length > 0) {
      const stats = await upsertGenericRows(conn, "cash_advances", remoteCashAdvances, "id", (r) => ({
        ...r,
        person_id: String(r.person_id),
        created_at: formatMysqlDatetime(r.created_at),
      }));
      console.log(`Synced cash_advances -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`);
    }

    // 6. Sync ALL payroll_periods (both unreleased & released, preserving cPanel IDs)
    if (localTables.has("payroll_periods") && remotePeriods.length > 0) {
      const periodCols = await getLocalTableColumns(conn, "payroll_periods");
      let ppIns = 0;
      let ppUpd = 0;
      let ppUnch = 0;

      for (const rp of remotePeriods) {
        if (!rp.id || !rp.person_id || !rp.period) continue;
        const candidate = {
          id: String(rp.id),
          person_id: String(rp.person_id),
          period: String(rp.period),
          days_present: rp.days_present ?? 0,
          daily_rate: rp.daily_rate ?? 0,
          late_penalty: rp.late_penalty ?? 0,
          late_count: rp.late_count ?? 0,
          gross: rp.gross ?? 0,
          total_late_deduction: rp.total_late_deduction ?? 0,
          total_deductions: rp.total_deductions ?? 0,
          net: rp.net ?? 0,
          waive_early_in: rp.waive_early_in ?? 0,
          waive_overtime: rp.waive_overtime ?? 0,
          waive_late: rp.waive_late ?? 0,
          released: rp.released ?? 0,
          created_at: formatMysqlDatetime(rp.created_at),
          updated_at: formatMysqlDatetime(rp.updated_at),
        };
        const cols = Object.keys(candidate).filter((c) => periodCols.has(c) && candidate[c] !== undefined);
        const colList = cols.map((c) => `\`${c}\``).join(", ");
        const placeholders = cols.map(() => "?").join(", ");
        const updates = cols.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(", ");

        const [res] = await conn.execute(
          `INSERT INTO payroll_periods (${colList}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`,
          cols.map((c) => candidate[c])
        );
        if (res.affectedRows === 1) ppIns++;
        else if (res.affectedRows === 2) ppUpd++;
        else ppUnch++;
      }
      console.log(`Synced payroll_periods -> Inserted: ${ppIns}, Updated: ${ppUpd}, Unchanged: ${ppUnch}`);
    }

    // 7. Sync payroll_released_history
    if (localTables.has("payroll_released_history") && remoteHistory.length > 0) {
      const stats = await upsertGenericRows(
        conn,
        "payroll_released_history",
        remoteHistory,
        "id",
        (h) => ({
          id: String(h.id),
          payroll_period_id: String(h.payroll_period_id),
          person_id: String(h.person_id),
          person_name: h.person_name ?? null,
          department: h.department ?? null,
          period: String(h.period),
          days_present: h.days_present ?? 0,
          daily_rate: h.daily_rate ?? 0,
          late_penalty: h.late_penalty ?? 0,
          late_count: h.late_count ?? 0,
          gross: h.gross ?? 0,
          total_late_deduction: h.total_late_deduction ?? 0,
          total_deductions: h.total_deductions ?? 0,
          net: h.net ?? 0,
          waive_late: h.waive_late ?? 0,
          waive_early_in: h.waive_early_in ?? 0,
          waive_overtime: h.waive_overtime ?? 0,
          detailed_attendance: serializeJsonField(h.detailed_attendance, "[]"),
          released: h.released ?? 1,
          action: h.action || "Period Released",
          released_by: h.released_by ?? null,
          released_at: formatMysqlDatetime(h.released_at),
          created_at: formatMysqlDatetime(h.created_at),
          updated_at: formatMysqlDatetime(h.updated_at),
        })
      );
      console.log(
        `Synced payroll_released_history -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`
      );
    }

    // 8. Sync payroll_activity_logs
    if (localTables.has("payroll_activity_logs") && remoteLogs.length > 0) {
      const stats = await upsertGenericRows(conn, "payroll_activity_logs", remoteLogs, "id", (l) => ({
        id: String(l.id),
        person_name: l.person_name ?? null,
        released_by: l.released_by || "Admin",
        action: l.action || "Period Released",
        timestamp: formatMysqlDatetime(l.timestamp),
        payroll_period_id: String(l.payroll_period_id),
        person_id: l.person_id != null ? String(l.person_id) : null,
      }));
      console.log(
        `Synced payroll_activity_logs -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`
      );
    }

    // 9. Sync thirteenth_month_payouts
    if (localTables.has("thirteenth_month_payouts") && remoteThirteenth.length > 0) {
      const stats = await upsertGenericRows(
        conn,
        "thirteenth_month_payouts",
        remoteThirteenth,
        "id",
        (t) => ({
          ...t,
          id: String(t.id),
          person_id: String(t.person_id),
          monthly_breakdown: serializeJsonField(t.monthly_breakdown, "[]"),
          released_at: formatMysqlDatetime(t.released_at),
          created_at: formatMysqlDatetime(t.created_at),
          updated_at: formatMysqlDatetime(t.updated_at),
        })
      );
      console.log(
        `Synced thirteenth_month_payouts -> Inserted: ${stats.inserted}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}`
      );
    }

    // 10. Sync attendance records + FORCE-SYNC approved/denied/pending ot_status from cPanel
    if (localTables.has("attendance") && remoteAttendance.length > 0) {
      const attCols = await getLocalTableColumns(conn, "attendance");
      if (!attCols.has("ot_status")) {
        await conn.query(
          "ALTER TABLE attendance ADD COLUMN ot_status VARCHAR(20) NOT NULL DEFAULT 'pending' AFTER status"
        );
      }

      const upsertAttSql = `
        INSERT INTO attendance (
          \`person_id\`, \`name\`, \`department\`, \`event\`, \`point\`, \`method\`,
          \`device_time\`, \`attendance_work_date\`, \`attendance_slot\`,
          \`status\`, \`ot_status\`, \`archived\`, \`notes\`
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          \`name\` = COALESCE(VALUES(\`name\`), \`name\`),
          \`department\` = COALESCE(VALUES(\`department\`), \`department\`),
          \`event\` = VALUES(\`event\`),
          \`point\` = COALESCE(VALUES(\`point\`), \`point\`),
          \`method\` = VALUES(\`method\`),
          \`device_time\` = VALUES(\`device_time\`),
          \`attendance_work_date\` = VALUES(\`attendance_work_date\`),
          \`attendance_slot\` = VALUES(\`attendance_slot\`),
          \`status\` = VALUES(\`status\`),
          \`ot_status\` = VALUES(\`ot_status\`),
          \`archived\` = VALUES(\`archived\`),
          \`notes\` = COALESCE(VALUES(\`notes\`), \`notes\`)
      `;

      let attIns = 0;
      let attUpd = 0;
      let attUnch = 0;

      for (const r of remoteAttendance) {
        const pid = String(r.person_id);
        const pInfo = personNameMap.get(pid) || {};
        const workDate = formatMysqlDate(r.attendance_work_date) || formatMysqlDate(r.device_time);
        const deviceTime = formatMysqlDatetime(r.device_time);
        const otStatus = r.ot_status || "pending";
        const archived = r.archived !== undefined && r.archived !== null ? Number(r.archived) : 0;

        if (!r.attendance_slot) {
          const [existingNullSlot] = await conn.execute(
            "SELECT id FROM attendance WHERE person_id = ? AND device_time = ? AND event <=> ? AND method <=> ? LIMIT 1",
            [pid, deviceTime, r.event || null, r.method || null]
          );
          if (existingNullSlot.length > 0) {
            const [upd] = await conn.execute(
              `UPDATE attendance
               SET name = COALESCE(?, name),
                   department = COALESCE(?, department),
                   point = COALESCE(?, point),
                   attendance_work_date = COALESCE(?, attendance_work_date),
                   status = ?,
                   ot_status = ?,
                   archived = ?,
                   notes = COALESCE(?, notes)
               WHERE id = ?`,
              [
                r.name || pInfo.name || null,
                r.department || pInfo.department || null,
                r.point ?? null,
                workDate,
                r.status ?? null,
                otStatus,
                archived,
                r.notes ?? null,
                existingNullSlot[0].id,
              ]
            );
            if (upd.changedRows > 0) attUpd++;
            else attUnch++;
            continue;
          }
        }

        const [res] = await conn.execute(upsertAttSql, [
          pid,
          r.name || pInfo.name || null,
          r.department || pInfo.department || null,
          r.event || null,
          r.point ?? null,
          r.method || null,
          deviceTime,
          workDate,
          r.attendance_slot || null,
          r.status ?? null,
          otStatus,
          archived,
          r.notes ?? null,
        ]);
        if (res.affectedRows === 1) attIns++;
        else if (res.affectedRows === 2) attUpd++;
        else attUnch++;
      }

      console.log(`Synced attendance (with ot_status) -> Inserted: ${attIns}, Updated: ${attUpd}, Unchanged: ${attUnch}`);
    }

    const [localOtCounts] = await conn.query(
      "SELECT ot_status, COUNT(*) AS count FROM attendance GROUP BY ot_status ORDER BY ot_status ASC"
    );
    const [[localPeriodCount]] = await conn.query("SELECT COUNT(*) AS total FROM payroll_periods");
    const [[localHistoryCount]] = await conn.query("SELECT COUNT(*) AS total FROM payroll_released_history");

    console.log("\n=== Local XAMPP MySQL State AFTER Sync ===");
    console.log(`  payroll_periods total:          ${localPeriodCount.total}`);
    console.log(`  payroll_released_history total: ${localHistoryCount.total}`);
    console.log("  attendance ot_status breakdown:");
    console.table(localOtCounts);
    console.log("\nFull cPanel -> local XAMPP payroll & OT sync completed successfully.");
  } finally {
    await conn.end();
  }
}

run().catch((err) => {
  console.error("Payroll sync failed:", err.message || err);
  process.exit(1);
});
