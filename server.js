require("dotenv").config();
require("dotenv").config({ path: ".env.local", override: true });
const express = require("express");
const cors = require("cors");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const bcrypt = require("bcryptjs");
const mysql = require("mysql2/promise");

let ffmpeg = null;
try {
  ffmpeg = require("fluent-ffmpeg");
} catch (e) {
  console.warn("fluent-ffmpeg not loaded:", e.message);
}

const app = express();
// Respect X-Forwarded-For behind cPanel / LiteSpeed / Passenger reverse proxy
app.set("trust proxy", 1);

// High-efficiency Gzip/Brotli response compression to minimize cPanel bandwidth
let compression = null;
try {
  compression = require("compression");
  app.use(compression({
    level: 6,
    threshold: 1024,
  }));
  console.log("[Bandwidth Optimization] Compression middleware enabled.");
} catch (e) {
  console.warn("compression package not loaded:", e.message);
}

app.use(cors({
  origin: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Auth-Token",
    "X-Face-Token",
    "X-Attendance-Import-Token",
    "X-Sync-Token",
  ],
}));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

const PORT = Number(process.env.PORT || 4000);
const STREAM_STALE_MS = 5000;

// Password Hashing Configuration (bcrypt via pure-JS bcryptjs for cPanel compatibility)
const BCRYPT_SALT_ROUNDS = Math.min(
  14,
  Math.max(10, Number(process.env.BCRYPT_SALT_ROUNDS || 12) || 12)
);
const BCRYPT_HASH_REGEX = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const ALLOW_LEGACY_PLAINTEXT_UPGRADE =
  String(process.env.ALLOW_LEGACY_PLAINTEXT_UPGRADE ?? "true").toLowerCase() !== "false";
const MIN_PASSWORD_LENGTH = Math.max(4, Number(process.env.MIN_PASSWORD_LENGTH || 8) || 8);

// Dahua Configuration
const RTSP_URL = process.env.DAHUA_RTSP_URL;
const DAHUA_DEVICE_IP = process.env.DAHUA_DEVICE_IP || "192.168.111.222";
const DAHUA_DEVICE_PORT = Number(process.env.DAHUA_DEVICE_PORT || 80);
const DAHUA_USERNAME = process.env.DAHUA_USERNAME || "admin";
const DAHUA_PASSWORD = process.env.DAHUA_PASSWORD || "";
const DAHUA_REQUEST_TIMEOUT_MS = Number(process.env.DAHUA_REQUEST_TIMEOUT_MS || 30000);
const AUTO_SYNC_ATTENDANCE_MINUTES = Number(process.env.AUTO_SYNC_ATTENDANCE_MINUTES || 0);

// Dahua Local Connector Configuration (optional, for network isolation fix)
const DAHUA_CONNECTOR_URL = process.env.DAHUA_CONNECTOR_URL || null;
const USE_LOCAL_CONNECTOR = !!DAHUA_CONNECTOR_URL;
if (USE_LOCAL_CONNECTOR) {
  console.log(`[Dahua] Using local connector at: ${DAHUA_CONNECTOR_URL}`);
} else {
  console.log(`[Dahua] Using direct connection to ${DAHUA_DEVICE_IP}:${DAHUA_DEVICE_PORT}`);
}

const hlsDir = path.join(__dirname, "hls");
if (!fs.existsSync(hlsDir)) {
  try { fs.mkdirSync(hlsDir, { recursive: true }); } catch (e) {}
}

let ffmpegCommand = null;
const streamState = {
  status: "idle",
  lastError: null,
  lastStartAt: null,
  pid: null,
};

// MySQL Database Connection Pool
const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: "+08:00",
  dateStrings: true,
});

pool.query(`
  CREATE TABLE IF NOT EXISTS dahua_pending_deletions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    type VARCHAR(50) NOT NULL DEFAULT 'attendance',
    person_id VARCHAR(191) NOT NULL,
    device_time VARCHAR(100) NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).then(() => {
  // Automatically remove any completed or stale records so the table does not accumulate clutter
  return pool.query("DELETE FROM dahua_pending_deletions WHERE status = 'completed' OR created_at < NOW() - INTERVAL 2 DAY");
}).catch((err) => console.warn("dahua_pending_deletions table init warning:", err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS dahua_pending_enrollments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    person_id VARCHAR(191) NOT NULL,
    name VARCHAR(255) NULL,
    department VARCHAR(191) NULL,
    registration_photo LONGTEXT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_pending_enrollment_person (person_id)
  )
`).then(() => {
  return pool.query("DELETE FROM dahua_pending_enrollments WHERE status = 'completed' OR created_at < NOW() - INTERVAL 7 DAY");
}).catch((err) => console.warn("dahua_pending_enrollments table init warning:", err.message));

// Initialize Dahua Device Monitoring and Sync Tracking table
pool.query(`
  CREATE TABLE IF NOT EXISTS dahua_device_status (
    id INT PRIMARY KEY DEFAULT 1,
    device_name VARCHAR(191) NOT NULL DEFAULT 'Multifactors Biometric Station',
    model VARCHAR(191) NOT NULL DEFAULT 'DHI-ASA3213GL-MW',
    ip_address VARCHAR(100) NOT NULL DEFAULT '192.168.111.222',
    port INT NOT NULL DEFAULT 80,
    connection_status VARCHAR(50) NOT NULL DEFAULT 'Unknown',
    last_successful_sync DATETIME NULL,
    last_failed_sync DATETIME NULL,
    last_failed_reason TEXT NULL,
    last_attendance_sync DATETIME NULL,
    last_person_sync DATETIME NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )
`).then(async () => {
  await pool.query(
    `INSERT IGNORE INTO dahua_device_status (id, device_name, model, ip_address, port, connection_status)
     VALUES (1, 'Multifactors Biometric Station', 'DHI-ASA3213GL-MW', ?, ?, 'Unknown')`,
    [DAHUA_DEVICE_IP, DAHUA_DEVICE_PORT]
  );
}).catch((err) => console.warn("dahua_device_status table init warning:", err.message));

// Initialize Expenses table for payroll deductions
pool.query(`
  CREATE TABLE IF NOT EXISTS expenses (
    id INT AUTO_INCREMENT PRIMARY KEY,
    person_id VARCHAR(191) NOT NULL,
    period VARCHAR(100) NULL,
    item_name VARCHAR(255) NOT NULL,
    amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    expense_date DATE NULL,
    note TEXT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_expenses_person (person_id),
    INDEX idx_expenses_period (period)
  )
`).catch((err) => console.warn("expenses table init warning:", err.message));

async function recordDeviceSyncStatus({ type, success, error = null }) {
  try {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    if (success) {
      if (type === 'person') {
        await pool.query(
          "UPDATE dahua_device_status SET last_successful_sync = ?, last_person_sync = ?, connection_status = 'Online', last_failed_reason = NULL WHERE id = 1",
          [now, now]
        );
      } else if (type === 'attendance') {
        await pool.query(
          "UPDATE dahua_device_status SET last_successful_sync = ?, last_attendance_sync = ?, connection_status = 'Online', last_failed_reason = NULL WHERE id = 1",
          [now, now]
        );
      } else {
        await pool.query(
          "UPDATE dahua_device_status SET last_successful_sync = ?, connection_status = 'Online', last_failed_reason = NULL WHERE id = 1",
          [now]
        );
      }
    } else {
      await pool.query(
        "UPDATE dahua_device_status SET last_failed_sync = ?, last_failed_reason = ?, connection_status = 'Error' WHERE id = 1",
        [now, String(error || 'Sync operation failed')]
      );
    }
  } catch (e) {
    console.warn("recordDeviceSyncStatus warning:", e.message);
  }
}

// Ensure employer share and custom attendance workhour columns exist in department_rates
(async () => {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM department_rates");
    const colNames = (cols || []).map((c) => c.Field);
    if (!colNames.includes("sss_employer")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN sss_employer DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER philhealth");
    }
    if (!colNames.includes("pag_ibig_employer")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN pag_ibig_employer DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER sss_employer");
    }
    if (!colNames.includes("philhealth_employer")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN philhealth_employer DECIMAL(10,2) NOT NULL DEFAULT 0.00 AFTER pag_ibig_employer");
    }
    if (!colNames.includes("has_custom_workhours")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN has_custom_workhours TINYINT(1) NOT NULL DEFAULT 0 AFTER special_holiday_rate");
    }
    if (!colNames.includes("morning_start")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN morning_start TIME NULL DEFAULT NULL AFTER has_custom_workhours");
    }
    if (!colNames.includes("morning_end")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN morning_end TIME NULL DEFAULT NULL AFTER morning_start");
    }
    if (!colNames.includes("afternoon_start")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN afternoon_start TIME NULL DEFAULT NULL AFTER morning_end");
    }
    if (!colNames.includes("afternoon_end")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN afternoon_end TIME NULL DEFAULT NULL AFTER afternoon_start");
    }
    if (!colNames.includes("on_time_until")) {
      await pool.query("ALTER TABLE department_rates ADD COLUMN on_time_until TIME NULL DEFAULT NULL AFTER afternoon_end");
    }

    // Initialize UTILITY department with specific attendance work hours (Time-in 7:00 AM, 7:00-8:00 on-time badge, Time-out 5:00 PM)
    await pool.query(`
      UPDATE department_rates
         SET has_custom_workhours = 1,
             morning_start = COALESCE(morning_start, '07:00:00'),
             morning_end = COALESCE(morning_end, '11:59:00'),
             afternoon_start = COALESCE(afternoon_start, '13:00:00'),
             afternoon_end = COALESCE(afternoon_end, '17:00:00'),
             on_time_until = COALESCE(on_time_until, '08:00:00')
       WHERE department = 'UTILITY'
    `);
  } catch (e) {
    console.warn("Department rates workhour columns check warning:", e.message);
  }
})();

// Ensure description/note column exists in holidays table
(async () => {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM holidays");
    const colNames = (cols || []).map((c) => c.Field);
    if (!colNames.includes("description")) {
      await pool.query("ALTER TABLE holidays ADD COLUMN description VARCHAR(255) NULL AFTER type");
    }
  } catch (e) {
    console.warn("Holidays description column check warning:", e.message);
  }
})();

// Ensure thirteenth_month_payouts table exists (official tracking starts January 2027)
const MIN_THIRTEENTH_MONTH_YEAR = 2027;
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`thirteenth_month_payouts\` (
        \`id\` VARCHAR(36) NOT NULL,
        \`person_id\` VARCHAR(191) NOT NULL,
        \`person_name\` VARCHAR(255) NULL,
        \`department\` VARCHAR(255) NULL,
        \`year\` INT NOT NULL,
        \`cutoff_mode\` VARCHAR(30) NOT NULL DEFAULT 'full-year',
        \`months_worked\` INT NOT NULL DEFAULT 0,
        \`total_days_present\` DECIMAL(10, 3) NOT NULL DEFAULT 0.000,
        \`total_basic_salary\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        \`adjustment\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        \`adjustment_note\` VARCHAR(255) NULL,
        \`thirteenth_month_pay\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        \`monthly_breakdown\` JSON NULL,
        \`released\` TINYINT(1) NOT NULL DEFAULT 1,
        \`released_by\` VARCHAR(255) NULL,
        \`released_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`unique_thirteenth_month_person_year\` (\`person_id\`, \`year\`),
        KEY \`idx_thirteenth_month_year\` (\`year\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } catch (e) {
    console.warn("thirteenth_month_payouts table check warning:", e.message);
  }
})();

// Ensure late tier deduction columns exist in settings table
(async () => {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM settings");
    const colNames = (cols || []).map((c) => c.Field);
    if (!colNames.includes("late_base_fee")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_base_fee DECIMAL(10,2) NOT NULL DEFAULT 40.00");
    }
    if (!colNames.includes("late_per_minute_fee")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_per_minute_fee DECIMAL(10,2) NOT NULL DEFAULT 1.00");
    }
    if (!colNames.includes("late_tier_minor_fee")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_tier_minor_fee DECIMAL(10,2) NOT NULL DEFAULT 10.00");
    }
    if (!colNames.includes("late_tier_mid_fee")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_tier_mid_fee DECIMAL(10,2) NOT NULL DEFAULT 25.00");
    }
    if (!colNames.includes("late_tier_major_mode")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_tier_major_mode VARCHAR(50) NOT NULL DEFAULT 'employee_hourly'");
    }
    if (!colNames.includes("late_tier_major_fee")) {
      await pool.query("ALTER TABLE settings ADD COLUMN late_tier_major_fee DECIMAL(10,2) NOT NULL DEFAULT 50.00");
    }
  } catch (e) {
    console.warn("Settings late tier columns check warning:", e.message);
  }
})();

// Ensure ot_status and notes columns exist in attendance table
(async () => {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM attendance");
    const colNames = (cols || []).map((c) => c.Field);
    if (!colNames.includes("ot_status")) {
      await pool.query("ALTER TABLE attendance ADD COLUMN ot_status VARCHAR(20) NOT NULL DEFAULT 'pending' AFTER status");
    }
    if (!colNames.includes("notes")) {
      await pool.query("ALTER TABLE attendance ADD COLUMN notes TEXT NULL AFTER photo");
    }
    if (!colNames.includes("leave_request_id")) {
      await pool.query("ALTER TABLE attendance ADD COLUMN leave_request_id BIGINT NULL AFTER notes");
    }
    if (!colNames.includes("manually_edited")) {
      await pool.query("ALTER TABLE attendance ADD COLUMN manually_edited TINYINT(1) NOT NULL DEFAULT 0 AFTER archived");
    }
    const [leaveIdxRows] = await pool.query("SHOW INDEX FROM attendance WHERE Key_name = 'idx_attendance_leave_request'");
    if (!leaveIdxRows || leaveIdxRows.length === 0) {
      await pool.query("CREATE INDEX idx_attendance_leave_request ON attendance (leave_request_id)");
    }
    const [idxRows] = await pool.query("SHOW INDEX FROM attendance WHERE Key_name = 'idx_attendance_photo_prefix'");
    if (!idxRows || idxRows.length === 0) {
      await pool.query("CREATE INDEX idx_attendance_photo_prefix ON attendance (photo(1), archived, device_time)");
    }
  } catch (e) {
    console.warn("Attendance columns check warning:", e.message);
  }
  try {
    const [pCols] = await pool.query("SHOW COLUMNS FROM payroll_periods");
    const pColNames = (pCols || []).map((c) => c.Field);
    if (!pColNames.includes("waive_early_in")) {
      await pool.query("ALTER TABLE payroll_periods ADD COLUMN waive_early_in TINYINT(1) NOT NULL DEFAULT 0 AFTER net");
    }
    if (!pColNames.includes("waive_overtime")) {
      await pool.query("ALTER TABLE payroll_periods ADD COLUMN waive_overtime TINYINT(1) NOT NULL DEFAULT 0 AFTER waive_early_in");
    }
    const [ppIdxRows] = await pool.query("SHOW INDEX FROM payroll_periods WHERE Key_name = 'idx_payroll_periods_period'");
    if (!ppIdxRows || ppIdxRows.length === 0) {
      await pool.query("CREATE INDEX idx_payroll_periods_period ON payroll_periods (period)");
    }
    try {
      const [rhIdx] = await pool.query("SHOW INDEX FROM payroll_released_history WHERE Key_name = 'idx_payroll_released_history_released_at'");
      if (!rhIdx || rhIdx.length === 0) {
        await pool.query("CREATE INDEX idx_payroll_released_history_released_at ON payroll_released_history (released_at)");
      }
    } catch (_) {}
    try {
      const [alIdx] = await pool.query("SHOW INDEX FROM payroll_activity_logs WHERE Key_name = 'idx_payroll_activity_logs_timestamp'");
      if (!alIdx || alIdx.length === 0) {
        await pool.query("CREATE INDEX idx_payroll_activity_logs_timestamp ON payroll_activity_logs (timestamp)");
      }
    } catch (_) {}
  } catch (e) {
    console.warn("payroll_periods waive columns check warning:", e.message);
  }
  try {
    const [personCols] = await pool.query("SHOW COLUMNS FROM persons");
    const personColNames = (personCols || []).map((c) => c.Field);
    if (!personColNames.includes("token_version")) {
      await pool.query("ALTER TABLE persons ADD COLUMN token_version INT NOT NULL DEFAULT 1");
    }
    if (!personColNames.includes("card_no")) {
      await pool.query("ALTER TABLE persons ADD COLUMN card_no VARCHAR(100) NULL DEFAULT NULL AFTER registration_photo");
    }
    if (!personColNames.includes("updated_at")) {
      await pool.query("ALTER TABLE persons ADD COLUMN updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER created_at");
    }
  } catch (e) {
    console.warn("persons columns check warning:", e.message);
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS face_token_uses (
        jti VARCHAR(64) NOT NULL,
        verifier_pid VARCHAR(191) NOT NULL,
        target_person_id VARCHAR(191) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (jti, target_person_id),
        INDEX idx_face_token_uses_created (created_at)
      )
    `);
  } catch (e) {
    console.warn("face_token_uses table init warning:", e.message);
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS leave_requests (
        id BIGINT NOT NULL AUTO_INCREMENT,
        person_id VARCHAR(191) NOT NULL,
        employee_name VARCHAR(255) NOT NULL,
        department VARCHAR(255) NULL,
        manager_name VARCHAR(255) NULL,
        leave_type VARCHAR(64) NOT NULL,
        other_leave_type VARCHAR(120) NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        duration_type VARCHAR(32) NOT NULL DEFAULT 'full_day',
        total_days DECIMAL(5,2) NOT NULL DEFAULT 1.00,
        reason TEXT NOT NULL,
        contact_number VARCHAR(64) NULL,
        employee_signature LONGTEXT NULL,
        attachment_data LONGTEXT NULL,
        attachment_name VARCHAR(255) NULL,
        attachment_mime VARCHAR(64) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'submitted',
        admin_remarks TEXT NULL,
        manager_signature LONGTEXT NULL,
        reviewed_by VARCHAR(255) NULL,
        reviewed_at DATETIME NULL,
        submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        archived TINYINT(1) NOT NULL DEFAULT 0,
        PRIMARY KEY (id),
        KEY idx_leave_person_dates (person_id, start_date, end_date),
        KEY idx_leave_status_submitted (status, submitted_at),
        KEY idx_leave_dates (start_date, end_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    const [leaveCols] = await pool.query("SHOW COLUMNS FROM leave_requests");
    const leaveColNames = (leaveCols || []).map((c) => c.Field);
    if (!leaveColNames.includes("employee_signature")) {
      await pool.query("ALTER TABLE leave_requests ADD COLUMN employee_signature LONGTEXT NULL AFTER contact_number");
    }
    if (!leaveColNames.includes("attachment_data")) {
      await pool.query("ALTER TABLE leave_requests ADD COLUMN attachment_data LONGTEXT NULL AFTER employee_signature");
    }
    if (!leaveColNames.includes("attachment_name")) {
      await pool.query("ALTER TABLE leave_requests ADD COLUMN attachment_name VARCHAR(255) NULL AFTER attachment_data");
    }
    if (!leaveColNames.includes("attachment_mime")) {
      await pool.query("ALTER TABLE leave_requests ADD COLUMN attachment_mime VARCHAR(64) NULL AFTER attachment_name");
    }
    if (!leaveColNames.includes("manager_signature")) {
      await pool.query("ALTER TABLE leave_requests ADD COLUMN manager_signature LONGTEXT NULL AFTER admin_remarks");
    }
  } catch (e) {
    console.warn("leave_requests table init warning:", e.message);
  }
})();

// Ensure attendance slot triggers allow early-in scans before morning_start and auto-calculate status with department-specific workhour support
(async () => {
  try {
    await pool.query("DROP TRIGGER IF EXISTS attendance_before_insert_slot");
    await pool.query(`
      CREATE TRIGGER attendance_before_insert_slot
      BEFORE INSERT ON attendance
      FOR EACH ROW
      BEGIN
        DECLARE configured_morning_start TIME DEFAULT '08:00:00';
        DECLARE configured_morning_end TIME DEFAULT '11:59:00';
        DECLARE configured_afternoon_start TIME DEFAULT '13:00:00';
        DECLARE configured_afternoon_end TIME DEFAULT '17:00:00';
        DECLARE configured_morning_grace INT DEFAULT 0;
        DECLARE configured_afternoon_grace INT DEFAULT 0;
        DECLARE configured_on_time_until TIME DEFAULT NULL;

        DECLARE emp_dept VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NEW.department;
        DECLARE dept_m_start TIME DEFAULT NULL;
        DECLARE dept_m_end TIME DEFAULT NULL;
        DECLARE dept_a_start TIME DEFAULT NULL;
        DECLARE dept_a_end TIME DEFAULT NULL;
        DECLARE dept_on_time_until TIME DEFAULT NULL;
        DECLARE dept_has_custom INT DEFAULT 0;

        -- 1. Load global settings
        SELECT COALESCE(morning_start, '08:00:00'),
               COALESCE(morning_end, '11:59:00'),
               COALESCE(afternoon_start, '13:00:00'),
               COALESCE(afternoon_end, '17:00:00'),
               COALESCE(morning_grace_minutes, 0),
               COALESCE(afternoon_grace_minutes, 0)
          INTO configured_morning_start, configured_morning_end, configured_afternoon_start, configured_afternoon_end, configured_morning_grace, configured_afternoon_grace
          FROM settings ORDER BY id LIMIT 1;

        -- 2. Resolve department if not specified on the record
        IF (emp_dept IS NULL OR emp_dept = '') AND NEW.person_id IS NOT NULL THEN
          SELECT department INTO emp_dept FROM persons WHERE id = NEW.person_id LIMIT 1;
          IF emp_dept IS NOT NULL AND (NEW.department IS NULL OR NEW.department = '') THEN
            SET NEW.department = emp_dept;
          END IF;
        END IF;

        -- 3. Check for department-specific attendance workhours (e.g. UTILITY: 7:00 AM start, 7:00-8:00 AM on-time)
        IF emp_dept IS NOT NULL AND emp_dept != '' THEN
          SELECT morning_start, morning_end, afternoon_start, afternoon_end, on_time_until, COALESCE(has_custom_workhours, 0)
            INTO dept_m_start, dept_m_end, dept_a_start, dept_a_end, dept_on_time_until, dept_has_custom
            FROM department_rates
           WHERE department = emp_dept LIMIT 1;

          IF dept_has_custom = 1 OR dept_m_start IS NOT NULL THEN
            IF dept_m_start IS NOT NULL THEN
              SET configured_morning_start = dept_m_start;
            END IF;
            IF dept_m_end IS NOT NULL THEN
              SET configured_morning_end = dept_m_end;
            END IF;
            IF dept_a_start IS NOT NULL THEN
              SET configured_afternoon_start = dept_a_start;
            END IF;
            IF dept_a_end IS NOT NULL THEN
              SET configured_afternoon_end = dept_a_end;
            END IF;
            IF dept_on_time_until IS NOT NULL THEN
              SET configured_on_time_until = dept_on_time_until;
            END IF;
          END IF;
        END IF;

        IF NEW.event = 'leave' OR LOWER(COALESCE(NEW.method, '')) = 'leave-form' THEN
          SET NEW.event = 'leave';
          SET NEW.attendance_slot = 'leave';
          IF NEW.attendance_work_date IS NULL AND NEW.device_time IS NOT NULL THEN
            SET NEW.attendance_work_date = DATE(NEW.device_time);
          END IF;
          IF NEW.status IS NULL OR NEW.status = '' THEN
            SET NEW.status = 'submitted a leave form.';
          END IF;
        ELSEIF TIME(NEW.device_time) < '03:00:00' THEN
          SET NEW.event = 'time-out';
          SET NEW.attendance_slot = 'afternoon_time_out';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time - INTERVAL 1 DAY));
          SET NEW.status = 'overtime';
        ELSEIF NEW.event = 'time-in' AND TIME(NEW.device_time) > configured_morning_end THEN
          SET NEW.event = 'time-in';
          SET NEW.attendance_slot = 'morning_time_in';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF TIME(NEW.device_time) < ADDTIME(configured_afternoon_start, SEC_TO_TIME((configured_morning_grace + 1) * 60)) THEN
              SET NEW.status = 'on-time';
            ELSE
              SET NEW.status = 'late';
            END IF;
          END IF;
        ELSEIF NEW.event = 'time-out' OR TIME(NEW.device_time) > configured_morning_end THEN
          SET NEW.event = 'time-out';
          SET NEW.attendance_slot = 'afternoon_time_out';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF TIME(NEW.device_time) < configured_afternoon_end THEN
              SET NEW.status = 'early-out';
            ELSEIF TIME(NEW.device_time) >= ADDTIME(configured_afternoon_end, SEC_TO_TIME((configured_afternoon_grace + 1) * 60)) THEN
              SET NEW.status = 'overtime';
            ELSE
              SET NEW.status = 'on-time';
            END IF;
          END IF;
        ELSEIF TIME(NEW.device_time) <= configured_morning_end THEN
          SET NEW.event = 'time-in';
          SET NEW.attendance_slot = 'morning_time_in';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF configured_on_time_until IS NOT NULL THEN
              -- Department-specific on-time window (e.g. UTILITY: 7:00 - 8:00 AM)
              IF TIME(NEW.device_time) < configured_morning_start THEN
                SET NEW.status = 'early-in';
              ELSEIF TIME(NEW.device_time) <= ADDTIME(configured_on_time_until, SEC_TO_TIME((configured_morning_grace + 1) * 60 - 1)) THEN
                SET NEW.status = 'on-time';
              ELSE
                SET NEW.status = 'late';
              END IF;
            ELSE
              -- Global settings
              IF TIME(NEW.device_time) <= '07:00:59' AND TIME(NEW.device_time) < configured_morning_start THEN
                SET NEW.status = 'early-in';
              ELSEIF TIME(NEW.device_time) < ADDTIME(configured_morning_start, SEC_TO_TIME((configured_morning_grace + 1) * 60)) THEN
                SET NEW.status = 'on-time';
              ELSE
                SET NEW.status = 'late';
              END IF;
            END IF;
          END IF;
        ELSE
          SET NEW.attendance_slot = NULL;
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
        END IF;
      END
    `);

    await pool.query("DROP TRIGGER IF EXISTS attendance_before_update_slot");
    await pool.query(`
      CREATE TRIGGER attendance_before_update_slot
      BEFORE UPDATE ON attendance
      FOR EACH ROW
      BEGIN
        DECLARE configured_morning_start TIME DEFAULT '08:00:00';
        DECLARE configured_morning_end TIME DEFAULT '11:59:00';
        DECLARE configured_afternoon_start TIME DEFAULT '13:00:00';
        DECLARE configured_afternoon_end TIME DEFAULT '17:00:00';
        DECLARE configured_morning_grace INT DEFAULT 0;
        DECLARE configured_afternoon_grace INT DEFAULT 0;
        DECLARE configured_on_time_until TIME DEFAULT NULL;

        DECLARE emp_dept VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NEW.department;
        DECLARE dept_m_start TIME DEFAULT NULL;
        DECLARE dept_m_end TIME DEFAULT NULL;
        DECLARE dept_a_start TIME DEFAULT NULL;
        DECLARE dept_a_end TIME DEFAULT NULL;
        DECLARE dept_on_time_until TIME DEFAULT NULL;
        DECLARE dept_has_custom INT DEFAULT 0;

        -- 1. Load global settings
        SELECT COALESCE(morning_start, '08:00:00'),
               COALESCE(morning_end, '11:59:00'),
               COALESCE(afternoon_start, '13:00:00'),
               COALESCE(afternoon_end, '17:00:00'),
               COALESCE(morning_grace_minutes, 0),
               COALESCE(afternoon_grace_minutes, 0)
          INTO configured_morning_start, configured_morning_end, configured_afternoon_start, configured_afternoon_end, configured_morning_grace, configured_afternoon_grace
          FROM settings ORDER BY id LIMIT 1;

        -- 2. Resolve department if not specified on the record
        IF (emp_dept IS NULL OR emp_dept = '') AND NEW.person_id IS NOT NULL THEN
          SELECT department INTO emp_dept FROM persons WHERE id = NEW.person_id LIMIT 1;
          IF emp_dept IS NOT NULL AND (NEW.department IS NULL OR NEW.department = '') THEN
            SET NEW.department = emp_dept;
          END IF;
        END IF;

        -- 3. Check for department-specific attendance workhours (e.g. UTILITY: 7:00 AM start, 7:00-8:00 AM on-time)
        IF emp_dept IS NOT NULL AND emp_dept != '' THEN
          SELECT morning_start, morning_end, afternoon_start, afternoon_end, on_time_until, COALESCE(has_custom_workhours, 0)
            INTO dept_m_start, dept_m_end, dept_a_start, dept_a_end, dept_on_time_until, dept_has_custom
            FROM department_rates
           WHERE department = emp_dept LIMIT 1;

          IF dept_has_custom = 1 OR dept_m_start IS NOT NULL THEN
            IF dept_m_start IS NOT NULL THEN
              SET configured_morning_start = dept_m_start;
            END IF;
            IF dept_m_end IS NOT NULL THEN
              SET configured_morning_end = dept_m_end;
            END IF;
            IF dept_a_start IS NOT NULL THEN
              SET configured_afternoon_start = dept_a_start;
            END IF;
            IF dept_a_end IS NOT NULL THEN
              SET configured_afternoon_end = dept_a_end;
            END IF;
            IF dept_on_time_until IS NOT NULL THEN
              SET configured_on_time_until = dept_on_time_until;
            END IF;
          END IF;
        END IF;

        IF NEW.event = 'leave' OR LOWER(COALESCE(NEW.method, '')) = 'leave-form' THEN
          SET NEW.event = 'leave';
          SET NEW.attendance_slot = 'leave';
          IF NEW.attendance_work_date IS NULL AND NEW.device_time IS NOT NULL THEN
            SET NEW.attendance_work_date = DATE(NEW.device_time);
          END IF;
          IF NEW.status IS NULL OR NEW.status = '' THEN
            SET NEW.status = 'submitted a leave form.';
          END IF;
        ELSEIF TIME(NEW.device_time) < '03:00:00' THEN
          SET NEW.event = 'time-out';
          SET NEW.attendance_slot = 'afternoon_time_out';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time - INTERVAL 1 DAY));
          SET NEW.status = 'overtime';
        ELSEIF NEW.event = 'time-in' AND TIME(NEW.device_time) > configured_morning_end THEN
          SET NEW.event = 'time-in';
          SET NEW.attendance_slot = 'morning_time_in';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = OLD.status OR OLD.event != 'time-in' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF TIME(NEW.device_time) < ADDTIME(configured_afternoon_start, SEC_TO_TIME((configured_morning_grace + 1) * 60)) THEN
              SET NEW.status = 'on-time';
            ELSE
              SET NEW.status = 'late';
            END IF;
          END IF;
        ELSEIF NEW.event = 'time-out' OR TIME(NEW.device_time) > configured_morning_end THEN
          SET NEW.event = 'time-out';
          SET NEW.attendance_slot = 'afternoon_time_out';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = OLD.status OR OLD.event != 'time-out' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF TIME(NEW.device_time) < configured_afternoon_end THEN
              SET NEW.status = 'early-out';
            ELSEIF TIME(NEW.device_time) >= ADDTIME(configured_afternoon_end, SEC_TO_TIME((configured_afternoon_grace + 1) * 60)) THEN
              SET NEW.status = 'overtime';
            ELSE
              SET NEW.status = 'on-time';
            END IF;
          END IF;
        ELSEIF TIME(NEW.device_time) <= configured_morning_end THEN
          SET NEW.event = 'time-in';
          SET NEW.attendance_slot = 'morning_time_in';
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
          IF NEW.status IS NULL OR NEW.status = '' OR NEW.status = OLD.status OR OLD.event != 'time-in' OR NEW.status = 'present' OR NEW.status = 'on-time' THEN
            IF configured_on_time_until IS NOT NULL THEN
              -- Department-specific on-time window (e.g. UTILITY: 7:00 - 8:00 AM)
              IF TIME(NEW.device_time) < configured_morning_start THEN
                SET NEW.status = 'early-in';
              ELSEIF TIME(NEW.device_time) <= ADDTIME(configured_on_time_until, SEC_TO_TIME((configured_morning_grace + 1) * 60 - 1)) THEN
                SET NEW.status = 'on-time';
              ELSE
                SET NEW.status = 'late';
              END IF;
            ELSE
              -- Global settings
              IF TIME(NEW.device_time) <= '07:00:59' AND TIME(NEW.device_time) < configured_morning_start THEN
                SET NEW.status = 'early-in';
              ELSEIF TIME(NEW.device_time) < ADDTIME(configured_morning_start, SEC_TO_TIME((configured_morning_grace + 1) * 60)) THEN
                SET NEW.status = 'on-time';
              ELSE
                SET NEW.status = 'late';
              END IF;
            END IF;
          END IF;
        ELSE
          SET NEW.attendance_slot = NULL;
          SET NEW.attendance_work_date = IF(NEW.device_time IS NULL, NULL, DATE(NEW.device_time));
        END IF;
      END
    `);
  } catch (e) {
    console.warn("Attendance trigger update warning:", e.message);
  }
})();

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err.message);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

// ==========================================
// DAHUA HELPER FUNCTIONS
// ==========================================
function parseDigestChallenge(header) {
  return Object.fromEntries(
    [...header.matchAll(/([a-z]+)=(?:"([^"]*)"|([^,]+))/gi)].map((match) => [
      match[1].toLowerCase(),
      match[2] || match[3].trim(),
    ])
  );
}

function digestResponse(method, requestPath, challenge) {
  const ha1 = crypto.createHash("md5").update(`${DAHUA_USERNAME}:${challenge.realm}:${DAHUA_PASSWORD}`).digest("hex");
  const ha2 = crypto.createHash("md5").update(`${method}:${requestPath}`).digest("hex");
  const qop = challenge.qop && challenge.qop.split(",")[0].trim();
  const cnonce = crypto.randomBytes(16).toString("hex");
  const nonceCount = "00000001";
  if (qop) {
    const response = crypto.createHash("md5").update(`${ha1}:${challenge.nonce}:${nonceCount}:${cnonce}:${qop}:${ha2}`).digest("hex");
    return { response, cnonce, nonceCount, qop };
  }
  return crypto.createHash("md5").update(`${ha1}:${challenge.nonce}:${ha2}`).digest("hex");
}

function requestDahua(requestPath, method = "GET", authorization = null, body = null) {
  const transport = DAHUA_DEVICE_PORT === 443 ? https : http;
  return new Promise((resolve, reject) => {
    const requestBody = body == null ? null : JSON.stringify(body);
    const request = transport.request(
      {
        hostname: DAHUA_DEVICE_IP,
        port: DAHUA_DEVICE_PORT,
        path: requestPath,
        method,
        timeout: DAHUA_REQUEST_TIMEOUT_MS,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(requestBody ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(requestBody) } : {}),
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ response, body }));
      }
    );
    request.on("timeout", () => {
      const target = `${DAHUA_DEVICE_IP}:${DAHUA_DEVICE_PORT}`;
      const isPrivateLanAddress = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(DAHUA_DEVICE_IP);
      const networkHint = isPrivateLanAddress
        ? " This is a private LAN address; a cPanel server cannot reach it unless cPanel is connected to the same LAN or VPN. Run the local connector on the Dahua network, or configure a publicly reachable/VPN endpoint."
        : " Check that the Dahua endpoint is reachable from this server and that the port is open.";
      request.destroy(new Error(`Dahua request timed out connecting to ${target}.${networkHint}`));
    });
    request.on("error", reject);
    request.end(requestBody);
  });
}

function md5(value) {
  return crypto.createHash("md5").update(value).digest("hex");
}

async function requestDahuaJsonWithDigest(requestPath, method, payload) {
  const first = await requestDahua(requestPath, method, null, payload);
  if (first.response.statusCode !== 401) {
    if (first.response.statusCode < 200 || first.response.statusCode >= 300) throw new Error(`Dahua RPC request failed with HTTP ${first.response.statusCode}.`);
    return first;
  }
  const challengeHeader = first.response.headers["www-authenticate"];
  if (!challengeHeader) throw new Error("Dahua device did not provide authentication details.");
  const challenge = parseDigestChallenge(challengeHeader);
  const digest = digestResponse(method, requestPath, challenge);
  const fields = [
    `username="${DAHUA_USERNAME}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${requestPath}"`,
    `response="${digest.response || digest}"`,
  ];
  if (digest.qop) fields.push(`qop=${digest.qop}`, `nc=${digest.nonceCount}`, `cnonce="${digest.cnonce}"`);
  if (challenge.opaque) fields.push(`opaque="${challenge.opaque}"`);
  if (challenge.algorithm) fields.push(`algorithm=${challenge.algorithm}`);

  const authenticated = await requestDahua(requestPath, method, `Digest ${fields.join(", ")}`, payload);
  if (authenticated.response.statusCode < 200 || authenticated.response.statusCode >= 300) {
    const details = authenticated.body && authenticated.body.trim();
    throw new Error(`Dahua RPC request failed with HTTP ${authenticated.response.statusCode}${details ? `: ${details}` : "."}`);
  }
  return authenticated;
}

async function getDahuaUsers(requestedUserIds = null) {
  // Use connector if available
  if (USE_LOCAL_CONNECTOR) {
    return await getDahuaUsersViaConnector(requestedUserIds);
  }

  const firstLogin = await requestDahuaJsonWithDigest("/RPC2_Login", "POST", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: "", clientType: "Web3.0" },
    id: 1,
  });
  const firstData = JSON.parse(firstLogin.body || "{}");
  const loginParams = firstData.params || {};
  const passwordHash = md5(`${DAHUA_USERNAME}:${loginParams.realm}:${DAHUA_PASSWORD}`);
  const loginPassword = passwordHash.toUpperCase();
  const session = firstData.session || 0;
  const secondLogin = await requestDahuaJsonWithDigest("/RPC2_Login", "POST", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: loginPassword, clientType: "Web3.0", authorityType: "Default" },
    id: 2,
    session,
  });
  const secondData = JSON.parse(secondLogin.body || "{}");
  const activeSession = secondData.session || session;
  const users = [];
  const batches = requestedUserIds
    ? Array.from({ length: Math.ceil(requestedUserIds.length / 10) }, (_, index) => requestedUserIds.slice(index * 10, index * 10 + 10))
    : Array.from({ length: 100 }, (_, index) => Array.from({ length: 10 }, (_, offset) => String(index * 10 + offset + 1)));
  for (const userIds of batches) {
    const usersResponse = await requestDahuaJsonWithDigest("/RPC2", "POST", {
      method: "AccessUser.list",
      params: { UserIDList: userIds },
      id: users.length + 3,
      session: activeSession,
    });
    const usersData = JSON.parse(usersResponse.body || "{}");
    const batch = usersData?.params?.Users || usersData?.error?.detail?.Users || [];
    users.push(...batch.filter(Boolean));
  }

  // Also fetch enrolled face photos from Dahua AccessFace.list
  if (users.length > 0) {
    const allUserIds = users.map((u) => String(u.UserID || u.id)).filter(Boolean);
    const photoMap = {};
    for (let i = 0; i < allUserIds.length; i += 10) {
      const chunk = allUserIds.slice(i, i + 10);
      try {
        const faceRes = await requestDahuaJsonWithDigest("/RPC2", "POST", {
          method: "AccessFace.list",
          params: { UserIDList: chunk },
          id: users.length + 100 + i,
          session: activeSession,
        });
        const parsed = JSON.parse(faceRes.body || "{}");
        const faceList = parsed?.params?.FaceDataList || parsed?.error?.detail?.FaceDataList || [];
        for (const item of faceList) {
          if (item && item.UserID && Array.isArray(item.PhotoData) && item.PhotoData.length > 0) {
            const b64 = item.PhotoData[0];
            if (b64 && typeof b64 === "string" && b64.length > 50) {
              photoMap[String(item.UserID)] = b64.startsWith("data:") ? b64 : `data:image/jpeg;base64,${b64}`;
            }
          }
        }
      } catch (e) {}
    }
    for (const u of users) {
      const uid = String(u.UserID || u.id);
      if (photoMap[uid]) {
        u.registration_photo = photoMap[uid];
      }
    }
  }

  return users;
}

async function requestDahuaWithDigest(requestPath) {
  const first = await requestDahua(requestPath);
  if (first.response.statusCode !== 401) return first.body;
  const challengeHeader = first.response.headers["www-authenticate"];
  const challenge = parseDigestChallenge(challengeHeader);
  const digest = digestResponse("GET", requestPath, challenge);
  const fields = [
    `username="${DAHUA_USERNAME}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${requestPath}"`,
    `response="${digest.response || digest}"`,
  ];
  if (digest.qop) fields.push(`qop=${digest.qop}`, `nc=${digest.nonceCount}`, `cnonce="${digest.cnonce}"`);
  if (challenge.opaque) fields.push(`opaque="${challenge.opaque}"`);
  if (challenge.algorithm) fields.push(`algorithm=${challenge.algorithm}`);
  const authorization = `Digest ${fields.join(", ")}`;
  const authenticated = await requestDahua(requestPath, "GET", authorization);
  return authenticated.body;
}

function parseDahuaRows(body) {
  const rows = [];
  for (const line of String(body || "").split(/\r?\n/)) {
    const match = line.match(/^(?:records|users)\[(\d+)\]\.([^=]+)=(.*)$/);
    if (!match) continue;
    const [, index, field, value] = match;
    rows[index] = rows[index] || {};
    rows[index][field] = value.trim();
  }
  return rows.filter(Boolean);
}

function firstValue(row, names) {
  return names.map((name) => row[name]).find((value) => value !== undefined && value !== "") || null;
}

function errorMessage(error, fallback = "Unknown error") {
  if (error instanceof Error && error.message) return error.message;
  const connectionError = error?.code === "ECONNREFUSED" ? error : error?.errors?.find((item) => item?.code === "ECONNREFUSED");
  if (connectionError?.code === "ECONNREFUSED") {
    const target = connectionError.address && connectionError.port ? ` ${connectionError.address}:${connectionError.port}` : "";
    return `Database connection was refused${target}. Check DB_HOST, DB_PORT, and that the Database service is running.`;
  }
  if (typeof error === "string" && error.trim()) return error;
  try {
    const serialized = JSON.stringify(error);
    return serialized && serialized !== "{}" ? serialized : fallback;
  } catch (serializationError) {
    return fallback;
  }
}

function normalizeDahuaDeviceTime(value, targetTimezone = process.env.DAHUA_TIMEZONE || "Asia/Manila") {
  if (!value) return null;
  const text = String(value).trim();
  const pad = (n) => String(n).padStart(2, "0");

  const numeric = Number(text);
  if (/^\d{10,13}$/.test(text)) {
    const ms = text.length === 10 ? numeric * 1000 : numeric;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;

    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: targetTimezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });

      const parts = Object.fromEntries(
        formatter.formatToParts(d).map((p) => [p.type, p.value])
      );
      const hourStr = parts.hour === "24" ? "00" : parts.hour;
      return `${parts.year}-${parts.month}-${parts.day} ${hourStr}:${parts.minute}:${parts.second}`;
    } catch (e) {
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
  }

  const normalizedText = text.replace(/[\/]/g, "-");
  const match = normalizedText.match(/(\d{4})-(\d{1,2})-(\d{1,2})[T\s](\d{1,2}):(\d{2}):(\d{2})/);
  if (match) {
    return `${match[1]}-${pad(match[2])}-${pad(match[3])} ${pad(match[4])}:${match[5]}:${match[6]}`;
  }

  const parsed = new Date(normalizedText);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: targetTimezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });

    const parts = Object.fromEntries(
      formatter.formatToParts(parsed).map((p) => [p.type, p.value])
    );
    const hourStr = parts.hour === "24" ? "00" : parts.hour;
    return `${parts.year}-${parts.month}-${parts.day} ${hourStr}:${parts.minute}:${parts.second}`;
  } catch (e) {
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
  }
}

function mapDahuaAttendanceEvent(record) {
  const type = String(firstValue(record, ["Type", "type"]) || "").toLowerCase();
  if (type.includes("exit") || type.includes("out") || type.includes("leave")) return "time-out";
  return "time-in";
}

function mapDahuaAttendanceMethod(value) {
  const method = String(value || "").toLowerCase();
  const methods = { "15": "face", "21": "fingerprint", "3": "card", "4": "password" };
  return methods[method] || (method || "device");
}

function parseHHMMToMinutes(value, fallback = 0) {
  if (!value || typeof value !== "string") return fallback;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return fallback;
  return hours * 60 + minutes;
}

function getPreviousDateStr(dateStr) {
  if (!dateStr) return dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  const prev = new Date(y, m - 1, d - 1);
  const py = prev.getFullYear();
  const pm = String(prev.getMonth() + 1).padStart(2, "0");
  const pd = String(prev.getDate()).padStart(2, "0");
  return `${py}-${pm}-${pd}`;
}

function getWorkDateFromDeviceTime(deviceTime, event = null) {
  const match = String(deviceTime).match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})/);
  if (!match) return String(deviceTime).slice(0, 10);
  const dateStr = match[1];
  const hour = Number(match[2]);
  if (hour < 3) {
    return getPreviousDateStr(dateStr);
  }
  return dateStr;
}

function dedupeDahuaAttendanceByPersonDay(records, settings = null) {
  const safeRecords = (records || []).filter((record) => record && record.person_id && record.device_time);
  if (!safeRecords.length) return [];

  const morningStart = parseHHMMToMinutes(settings?.morning_start || "08:00", 8 * 60);
  const morningEnd = parseHHMMToMinutes(settings?.morning_end || "11:59", 11 * 60 + 59);
  const afternoonStart = parseHHMMToMinutes(settings?.afternoon_start || "13:00", 13 * 60);
  const afternoonEnd = parseHHMMToMinutes(settings?.afternoon_end || "17:00", 17 * 60);
  const morningGrace = Number.isFinite(Number(settings?.morning_grace_minutes))
    ? Number(settings.morning_grace_minutes)
    : 0;
  const afternoonGrace = Number.isFinite(Number(settings?.afternoon_grace_minutes))
    ? Number(settings.afternoon_grace_minutes)
    : 0;

  // Helper: extract HH:MM minutes from a local time string "YYYY-MM-DD HH:MM:SS"
  function minutesFromLocalTime(deviceTime) {
    const match = String(deviceTime).match(/(\d{2}):(\d{2}):(\d{2})$/);
    if (match) return Number(match[1]) * 60 + Number(match[2]);
    // Fallback for unexpected formats
    const d = new Date(deviceTime);
    return Number.isNaN(d.getTime()) ? -1 : d.getHours() * 60 + d.getMinutes();
  }

  // Helper: extract date portion "YYYY-MM-DD" from a local time string
  function dateFromLocalTime(deviceTime) {
    const match = String(deviceTime).match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
  }

  const byPersonDay = new Map();
  for (const record of safeRecords) {
    const dateStr = dateFromLocalTime(record.device_time);
    if (!dateStr) continue;
    const mins = minutesFromLocalTime(record.device_time);
    if (mins < 0) continue;

    // Assign event and status by time window
    let event;
    let status;
    let targetDateStr = dateStr;
    let effectiveMins = mins;

    // Overnight checkout past midnight (< 03:00 AM) always applies to PREVIOUS day's afternoon out overtime
    if (mins < 3 * 60) {
      event = "time-out";
      status = "overtime";
      targetDateStr = getPreviousDateStr(dateStr);
      effectiveMins = 24 * 60 + mins;
    } else if (mins <= morningEnd) {
      // 03:00 AM to morningEnd: Morning shift time-in (Early-in starting at 3:00 AM to 7:00 AM)
      event = "time-in";
      if (mins >= 3 * 60 && mins <= 7 * 60 && mins < morningStart) {
        status = "early-in";
      } else if (mins <= morningStart + morningGrace) {
        status = "on-time";
      } else {
        status = "late";
      }
    } else {
      // Any scan after morningEnd (> 11:59 AM) is a time-out
      event = "time-out";
      if (mins < afternoonEnd) {
        status = "early-out";
      } else if (mins > afternoonEnd + afternoonGrace) {
        status = "overtime";
      } else {
        status = "on-time";
      }
    }

    const dateKey = `${record.person_id}|${targetDateStr}`;
    const bucket = byPersonDay.get(dateKey) || [];
    bucket.push({
      ...record,
      _dateStr: targetDateStr,
      _minutes: effectiveMins,
      event,
      status,
    });
    byPersonDay.set(dateKey, bucket);
  }

  const finalRecords = [];
  for (const bucket of byPersonDay.values()) {
    // Morning In: FIRST scan in the morning window (earliest time)
    const morningInCandidates = bucket
      .filter((record) => record.event === "time-in")
      .sort((a, b) => a._minutes - b._minutes);

    // Afternoon Out: LAST scan in the afternoon window (latest time)
    const afternoonOutCandidates = bucket
      .filter((record) => record.event === "time-out")
      .sort((a, b) => a._minutes - b._minutes);

    let morningIn = morningInCandidates[0] || null;
    let afternoonOut = afternoonOutCandidates.length ? afternoonOutCandidates[afternoonOutCandidates.length - 1] : null;

    // If the employee has 2+ morning scans (e.g. 05:54 AM in and 10:00 AM out) and no afternoon out scan,
    // treat the last morning scan as their Time Out (Early Out) so it isn't lost or overwritten.
    if (!afternoonOut && morningInCandidates.length >= 2) {
      const lastMorningScan = morningInCandidates[morningInCandidates.length - 1];
      if (lastMorningScan._minutes - morningIn._minutes >= 5) {
        afternoonOut = {
          ...lastMorningScan,
          event: "time-out",
          status: "early-out",
        };
      }
    }

    // Symmetric case: if the employee has NO morning scan and scanned in during the afternoon
    // (either 2+ same-day afternoon scans >= 5 minutes apart, e.g. 13:06 in & 17:30 out,
    // or a single afternoon scan explicitly marked as Check-In with AttendanceState 1 or 3),
    // preserve the first afternoon scan as their Time In so it isn't dropped by the later Time Out.
    if (!morningIn && afternoonOutCandidates.length > 0) {
      const sameDayAfternoon = afternoonOutCandidates.filter((r) => r._minutes < 24 * 60);
      if (sameDayAfternoon.length > 0) {
        const firstAfternoonScan = sameDayAfternoon[0];
        const rawState = String(
          firstAfternoonScan.attendance_state ?? firstAfternoonScan.AttendanceState ?? ""
        ).trim();
        const isExplicitCheckInState = rawState === "1" || rawState === "3";
        const hasLaterOut =
          afternoonOut && afternoonOut._minutes - firstAfternoonScan._minutes >= 5;

        if (hasLaterOut) {
          morningIn = {
            ...firstAfternoonScan,
            event: "time-in",
            status: firstAfternoonScan._minutes <= afternoonStart + morningGrace ? "on-time" : "late",
          };
        } else if (sameDayAfternoon.length === 1 && isExplicitCheckInState) {
          morningIn = {
            ...firstAfternoonScan,
            event: "time-in",
            status: firstAfternoonScan._minutes <= afternoonStart + morningGrace ? "on-time" : "late",
          };
          afternoonOut = null;
        }
      }
    }

    if (morningIn) finalRecords.push(morningIn);
    if (afternoonOut) finalRecords.push(afternoonOut);
  }

  return finalRecords;
}

function getNextDateStr(dateStr) {
  if (!dateStr) return dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  const next = new Date(y, m - 1, d + 1);
  const ny = next.getFullYear();
  const nm = String(next.getMonth() + 1).padStart(2, "0");
  const nd = String(next.getDate()).padStart(2, "0");
  return `${ny}-${nm}-${nd}`;
}

function parseDahuaCreateTimeSec(record) {
  const raw = firstValue(record || {}, ["CreateTime", "Time", "time"]);
  if (raw == null) return null;
  const text = String(raw).trim();
  if (/^\d{10}$/.test(text)) return Number(text);
  if (/^\d{13}$/.test(text)) return Math.floor(Number(text) / 1000);
  const normalized = normalizeDahuaDeviceTime(text);
  if (!normalized) return null;
  const ms = parseAttendanceTimestampMs(normalized);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function getDahuaRecordDedupKey(record) {
  if (!record || typeof record !== "object") return "";
  if (record.RecNo !== undefined && record.RecNo !== null && String(record.RecNo).trim() !== "") {
    return `rec:${String(record.RecNo).trim()}`;
  }
  const uid = firstValue(record, ["UserID", "userID", "CardNo"]) || "";
  const t = firstValue(record, ["CreateTime", "Time", "time"]) || "";
  const m = firstValue(record, ["Method", "method"]) || "";
  const type = firstValue(record, ["Type", "type"]) || "";
  return `row:${uid}|${t}|${m}|${type}`;
}

function buildDahuaRecordFinderUrl({
  name = "AccessControlCardRec",
  count = 1024,
  startTime = null,
  endTime = null,
  offset = null,
} = {}) {
  const params = [`action=find`, `name=${encodeURIComponent(name)}`];
  if (startTime !== null && startTime !== undefined && String(startTime).trim() !== "") {
    params.push(`StartTime=${encodeURIComponent(String(startTime))}`);
  }
  if (endTime !== null && endTime !== undefined && String(endTime).trim() !== "") {
    params.push(`EndTime=${encodeURIComponent(String(endTime))}`);
  }
  if (offset !== null && offset !== undefined && Number.isFinite(Number(offset)) && Number(offset) > 0) {
    params.push(`offset=${Math.floor(Number(offset))}`);
  }
  if (count !== null && count !== undefined && Number.isFinite(Number(count)) && Number(count) > 0) {
    params.push(`count=${Math.floor(Number(count))}`);
  }
  return `/cgi-bin/recordFinder.cgi?${params.join("&")}`;
}

function formatDahuaStartTimeForQuery(sec, useStringFormat = false) {
  if (!Number.isFinite(Number(sec))) return null;
  if (!useStringFormat) return String(Math.floor(Number(sec)));
  return normalizeDahuaDeviceTime(String(Math.floor(Number(sec))));
}

/**
 * Fetch all AccessControlCardRec records from a Dahua device across the 1,024-record single-response cap.
 * Automatically paginates using:
 *   1) StartTime sliding-window cursor (Unix epoch, then formatted datetime fallback)
 *   2) offset pagination fallback
 *   3) Stateful CGI factory.create/doFind and JSON-RPC2 RecordFinder fallbacks
 */
async function fetchDahuaAttendanceRecordsWithFetcher(fetcher, options = {}) {
  const name = options.name || "AccessControlCardRec";
  const pageSize = Math.min(1024, Math.max(100, Number(options.pageSize || 1024) || 1024));
  const maxRecords = Math.max(pageSize, Number(options.maxRecords || 50000) || 50000);
  const maxPages = Math.max(2, Number(options.maxPages || 100) || 100);
  const initialStartTimeSec =
    options.startTimeSec !== undefined && options.startTimeSec !== null && Number.isFinite(Number(options.startTimeSec))
      ? Math.floor(Number(options.startTimeSec))
      : null;
  const endTimeSec =
    options.endTimeSec !== undefined && options.endTimeSec !== null && Number.isFinite(Number(options.endTimeSec))
      ? Math.floor(Number(options.endTimeSec))
      : null;

  // Dahua single-shot `action=find` caps at 1000 or 1024 depending on firmware
  const fullPageThreshold = Math.min(pageSize, 1000);
  const allRecordsMap = new Map();

  function ingestBatch(batch) {
    let added = 0;
    let maxSec = null;
    for (const row of batch) {
      const key = getDahuaRecordDedupKey(row);
      if (!key) continue;
      if (!allRecordsMap.has(key)) {
        allRecordsMap.set(key, row);
        added += 1;
      }
      const sec = parseDahuaCreateTimeSec(row);
      if (sec !== null && (maxSec === null || sec > maxSec)) {
        maxSec = sec;
      }
    }
    return { added, maxSec };
  }

  // Page 1: initial fetch
  const firstUrl = buildDahuaRecordFinderUrl({
    name,
    count: pageSize,
    startTime: initialStartTimeSec,
    endTime: endTimeSec,
  });
  const firstBody = await fetcher.get(firstUrl);
  const firstBatch = parseDahuaRows(firstBody);
  const firstStats = ingestBatch(firstBatch);

  if (firstBatch.length < fullPageThreshold || allRecordsMap.size >= maxRecords) {
    return Array.from(allRecordsMap.values());
  }

  // Strategy 1: StartTime sliding-window pagination (try epoch seconds first, then datetime string)
  let startTimeExhausted = false;
  if (firstStats.maxSec !== null) {
    for (const useStringFormat of [false, true]) {
      let cursorSec = firstStats.maxSec;
      let bumpedSameSecond = false;
      let pagesFetched = 0;
      let strategyHonored = false;

      while (pagesFetched < maxPages && allRecordsMap.size < maxRecords) {
        if (endTimeSec !== null && cursorSec > endTimeSec) {
          startTimeExhausted = true;
          break;
        }
        const url = buildDahuaRecordFinderUrl({
          name,
          count: pageSize,
          startTime: formatDahuaStartTimeForQuery(cursorSec, useStringFormat),
          endTime: endTimeSec !== null ? formatDahuaStartTimeForQuery(endTimeSec, useStringFormat) : null,
        });
        const body = await fetcher.get(url);
        const batch = parseDahuaRows(body);
        pagesFetched += 1;

        const { added, maxSec } = ingestBatch(batch);

        if (batch.length < fullPageThreshold) {
          // Device filtered down below a full page -> StartTime was honored and we reached the end
          strategyHonored = true;
          startTimeExhausted = true;
          break;
        }

        if (added > 0) {
          strategyHonored = true;
          bumpedSameSecond = false;
          if (maxSec !== null && maxSec > cursorSec) {
            cursorSec = maxSec;
          } else {
            cursorSec += 1;
          }
          continue;
        }

        // Full page returned with 0 new records: try cursorSec + 1 once to handle >1024 records in same second
        if (!bumpedSameSecond) {
          bumpedSameSecond = true;
          cursorSec += 1;
          continue;
        }

        // Firmware returned a full page of already-seen records even after advancing StartTime -> ignored
        break;
      }

      if (startTimeExhausted || strategyHonored) {
        if (startTimeExhausted) {
          return Array.from(allRecordsMap.values());
        }
        break;
      }
    }
  }

  // Strategy 2: offset pagination fallback
  {
    let offset = allRecordsMap.size;
    let pagesFetched = 0;
    let offsetExhausted = false;

    while (pagesFetched < maxPages && allRecordsMap.size < maxRecords) {
      const url = buildDahuaRecordFinderUrl({
        name,
        count: pageSize,
        startTime: initialStartTimeSec,
        endTime: endTimeSec,
        offset,
      });
      const body = await fetcher.get(url);
      const batch = parseDahuaRows(body);
      pagesFetched += 1;

      const { added } = ingestBatch(batch);

      if (batch.length < fullPageThreshold) {
        offsetExhausted = true;
        break;
      }
      if (added === 0) {
        // Firmware ignored offset and returned already-seen rows
        break;
      }
      offset += batch.length;
    }

    if (offsetExhausted) {
      return Array.from(allRecordsMap.values());
    }
  }

  // Strategy 3a: Stateful CGI RecordFinder (factory.create -> startFind -> doFind -> destroy)
  try {
    const createRes = await fetcher.get(
      `/cgi-bin/recordFinder.cgi?action=factory.create&name=${encodeURIComponent(name)}`
    );
    const objMatch = String(createRes || "").match(/(?:result|object|token)=(\d+)/i);
    if (objMatch && objMatch[1]) {
      const objectId = objMatch[1];
      try {
        await fetcher.get(
          `/cgi-bin/recordFinder.cgi?action=startFind&object=${encodeURIComponent(objectId)}`
        );
        const doFindChunk = 500;
        let pagesFetched = 0;
        while (pagesFetched < maxPages * 2 && allRecordsMap.size < maxRecords) {
          const findBody = await fetcher.get(
            `/cgi-bin/recordFinder.cgi?action=doFind&object=${encodeURIComponent(objectId)}&count=${doFindChunk}`
          );
          const batch = parseDahuaRows(findBody);
          pagesFetched += 1;
          ingestBatch(batch);
          if (batch.length < doFindChunk) break;
        }
      } finally {
        await fetcher
          .get(`/cgi-bin/recordFinder.cgi?action=destroy&object=${encodeURIComponent(objectId)}`)
          .catch(() => {});
      }
      if (allRecordsMap.size > firstBatch.length) {
        return Array.from(allRecordsMap.values());
      }
    }
  } catch (cgiStateErr) {
    // Fall through to JSON-RPC2 RecordFinder fallback
  }

  // Strategy 3b: JSON-RPC2 RecordFinder (RecordFinder.factory.create -> startFind -> doFind -> stopFind/destroy)
  if (typeof fetcher.loginRpc === "function" && typeof fetcher.rpc === "function") {
    try {
      const session = await fetcher.loginRpc();
      const createData = await fetcher.rpc("/RPC2", {
        method: "RecordFinder.factory.create",
        params: { name },
        id: 201,
        session,
      });
      const objectId = createData?.result;
      if (objectId) {
        try {
          const condition = {};
          if (initialStartTimeSec !== null || endTimeSec !== null) {
            condition.CreateTime = [
              initialStartTimeSec !== null ? initialStartTimeSec : 0,
              endTimeSec !== null ? endTimeSec : Math.floor(Date.now() / 1000) + 86400,
            ];
          }
          await fetcher.rpc("/RPC2", {
            method: "RecordFinder.startFind",
            params: { condition },
            object: objectId,
            id: 202,
            session,
          });
          const doFindChunk = 500;
          let pagesFetched = 0;
          while (pagesFetched < maxPages * 2 && allRecordsMap.size < maxRecords) {
            const doFindData = await fetcher.rpc("/RPC2", {
              method: "RecordFinder.doFind",
              params: { count: doFindChunk },
              object: objectId,
              id: 203 + pagesFetched,
              session,
            });
            const records = doFindData?.params?.records || [];
            pagesFetched += 1;
            if (!Array.isArray(records) || records.length === 0) break;
            ingestBatch(records);
            if (records.length < doFindChunk) break;
          }
        } finally {
          await fetcher
            .rpc("/RPC2", { method: "RecordFinder.stopFind", params: null, object: objectId, id: 901, session })
            .catch(() => {});
          await fetcher
            .rpc("/RPC2", { method: "RecordFinder.destroy", params: null, object: objectId, id: 902, session })
            .catch(() => {});
        }
      }
    } catch (rpcErr) {
      // Return whatever records were already collected from earlier pages
    }
  }

  return Array.from(allRecordsMap.values());
}

async function fetchDahuaAttendanceRecords(options = {}) {
  const fetcher = {
    get: (requestPath) =>
      USE_LOCAL_CONNECTOR
        ? requestDahuaGetViaConnector(requestPath)
        : requestDahuaWithDigest(requestPath),
    rpc: (requestPath, payload) => sendDahuaRpcRequest(requestPath, payload),
    loginRpc: () => loginDahuaRpcSession(),
  };
  return fetchDahuaAttendanceRecordsWithFetcher(fetcher, options);
}

/**
 * Bulk-prechecked upsert for deduplicated Dahua attendance records.
 * Skips unchanged historical rows in memory so repeated syncs do not burn AUTO_INCREMENT IDs
 * or trigger thousands of redundant SQL queries on cPanel.
 */
async function syncDeduplicatedAttendanceToDb(payload, { logPrefix = "Attendance sync" } = {}) {
  if (!Array.isArray(payload) || !payload.length) {
    return { insertedCount: 0, skippedCount: 0, insertedAttendance: [] };
  }

  const existingExactSet = new Set();
  const protectedSlotSet = new Set();
  const protectedTimeSet = new Set();
  const preservedOtMap = new Map();
  let bulkPrecheckLoaded = false;

  try {
    const rawDates = payload
      .map((r) => (r && r.device_time ? String(r.device_time).slice(0, 10) : null))
      .filter((d) => d && /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort();

    if (rawDates.length > 0) {
      const minDate = getPreviousDateStr(rawDates[0]);
      const maxDate = getNextDateStr(rawDates[rawDates.length - 1]);
      let existingRows = [];
      try {
        [existingRows] = await pool.query(
          "SELECT person_id, event, device_time, attendance_work_date, method, ot_status, manually_edited FROM attendance WHERE device_time >= ? AND device_time <= ?",
          [`${minDate} 00:00:00`, `${maxDate} 23:59:59`]
        );
      } catch (colErr) {
        if (colErr.code === "ER_BAD_FIELD_ERROR" || String(colErr.message || "").includes("manually_edited")) {
          await pool.query("ALTER TABLE attendance ADD COLUMN manually_edited TINYINT(1) NOT NULL DEFAULT 0 AFTER archived").catch(() => {});
          [existingRows] = await pool.query(
            "SELECT person_id, event, device_time, attendance_work_date, method, ot_status, manually_edited FROM attendance WHERE device_time >= ? AND device_time <= ?",
            [`${minDate} 00:00:00`, `${maxDate} 23:59:59`]
          );
        } else {
          throw colErr;
        }
      }

      for (const row of existingRows || []) {
        const pid = String(row.person_id || "").trim();
        const evt = String(row.event || "").trim();
        const dTime =
          row.device_time instanceof Date
            ? normalizeDahuaDeviceTime(row.device_time)
            : String(row.device_time || "").slice(0, 19);
        if (pid && evt && dTime) {
          existingExactSet.add(`${pid}|${evt}|${dTime}`);
        }
        const wDate = row.attendance_work_date
          ? String(row.attendance_work_date).slice(0, 10)
          : getWorkDateFromDeviceTime(dTime, evt);
        const isAdminEntry = String(row.method || "").trim().toLowerCase() === "admin-entry";
        const isManuallyEdited = Number(row.manually_edited || 0) === 1;
        if (pid && (isAdminEntry || isManuallyEdited)) {
          if (wDate && evt) {
            protectedSlotSet.add(`${pid}|${wDate}|${evt}`);
          }
          if (dTime) {
            protectedTimeSet.add(`${pid}|${dTime}`);
          }
        }
        if (pid && wDate) {
          if (row.ot_status === "approved" || row.ot_status === "denied") {
            preservedOtMap.set(`${pid}|${wDate}`, row.ot_status);
          }
        }
      }
      bulkPrecheckLoaded = true;
    }
  } catch (precheckErr) {
    console.warn(`[${logPrefix}] Bulk pre-check warning (falling back to per-row checks):`, precheckErr.message);
  }

  let insertedCount = 0;
  let skippedCount = 0;
  const insertedAttendance = [];

  for (const record of payload) {
    try {
      const pId = String(record.person_id || "").trim();
      const formattedTime = record.device_time;
      if (!pId || !formattedTime) continue;

      const workDate = getWorkDateFromDeviceTime(formattedTime, record.event);
      const rawDate = formattedTime.slice(0, 10);

      // Fast-path: skip rows already stored verbatim or locked by an existing admin-entry / manually edited row
      if (existingExactSet.has(`${pId}|${record.event}|${formattedTime}`)) {
        skippedCount += 1;
        continue;
      }
      if (protectedSlotSet.has(`${pId}|${workDate}|${record.event}`) || protectedTimeSet.has(`${pId}|${formattedTime}`)) {
        skippedCount += 1;
        continue;
      }

      if (!bulkPrecheckLoaded) {
        try {
          const [lockedRows] = await pool.query(
            "SELECT id FROM attendance WHERE person_id = ? AND ((event = ? AND (attendance_work_date = ? OR (attendance_work_date IS NULL AND device_time LIKE ?))) OR device_time = ?) AND (LOWER(COALESCE(method, '')) = 'admin-entry' OR COALESCE(manually_edited, 0) = 1) LIMIT 1",
            [pId, record.event, workDate, `${rawDate}%`, formattedTime]
          );
          if (lockedRows && lockedRows.length > 0) {
            skippedCount += 1;
            continue;
          }
        } catch (_) {}
      }

      // Preserve existing ot_status if any record for this person/workDate was already approved or denied
      let preservedOtStatus = preservedOtMap.get(`${pId}|${workDate}`) || "pending";
      if (!bulkPrecheckLoaded && preservedOtStatus === "pending") {
        try {
          const [existingOtRows] = await pool.query(
            "SELECT ot_status FROM attendance WHERE person_id = ? AND (attendance_work_date = ? OR (attendance_work_date IS NULL AND device_time LIKE ?)) AND ot_status IN ('approved', 'denied') LIMIT 1",
            [pId, workDate, `${rawDate}%`]
          );
          if (existingOtRows && existingOtRows[0]?.ot_status) {
            preservedOtStatus = existingOtRows[0].ot_status;
          }
        } catch (e) {}
      }

      // Delete any previously inserted shifted timestamp for the same person and event on this work shift (never delete admin-entry or manually edited rows)
      await pool.query(
        "DELETE FROM attendance WHERE person_id = ? AND ((event = ? AND (attendance_work_date = ? OR (attendance_work_date IS NULL AND device_time LIKE ?)) AND device_time != ?) OR (device_time = ? AND event != ?)) AND (method IS NULL OR method != 'admin-entry') AND COALESCE(manually_edited, 0) = 0",
        [pId, record.event, workDate, `${rawDate}%`, formattedTime, formattedTime, record.event]
      ).catch(() => {});

      await pool.query(
        "INSERT IGNORE INTO persons (id, name) VALUES (?, ?)",
        [pId, record.name || `User ${pId}`]
      ).catch(() => {});

      const [result] = await pool.query(
        "INSERT IGNORE INTO attendance (person_id, name, event, point, method, device_time, status, ot_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [pId, record.name, record.event, record.point, record.method, formattedTime, record.status || null, preservedOtStatus]
      );
      if (result && result.affectedRows > 0) {
        insertedCount += 1;
        existingExactSet.add(`${pId}|${record.event}|${formattedTime}`);
        insertedAttendance.push({
          person_id: pId,
          name: record.name,
          event: record.event,
          method: record.method,
          device_time: formattedTime,
        });
      }
    } catch (err) {
      if (err.code !== "ER_DUP_ENTRY") console.error(`${logPrefix} insert error:`, err.message);
    }
  }

  return { insertedCount, skippedCount, insertedAttendance };
}

async function getSettingsRow() {
  const [rows] = await pool.query("SELECT * FROM settings ORDER BY id LIMIT 1");
  return rows[0] || null;
}

async function generatePayrollPeriodsFromAttendance(attendanceRows = []) {
  const payrollAttendanceCols = "id, person_id, device_time, attendance_work_date, event, status, ot_status";
  if (!Array.isArray(attendanceRows) || !attendanceRows.length) {
    const [allAttendance] = await pool.query(
      `SELECT ${payrollAttendanceCols} FROM attendance WHERE archived = 0 AND (event IS NULL OR event != 'leave') ORDER BY device_time ASC`
    );
    attendanceRows = allAttendance;
  }

  if (!attendanceRows.length) return { created: 0, updated: 0 };

  const settings = await getSettingsRow();
  const periodDays = Math.max(1, Number(settings?.payroll_period_days || 15) || 15);
  const uniquePersonIds = [...new Set(attendanceRows.map((row) => row.person_id).filter(Boolean))];
  if (!uniquePersonIds.length) return { created: 0, updated: 0 };

  const [personsRows] = await pool.query(
    "SELECT id, name, department, daily_rate, late_penalty, cash_advance FROM persons WHERE id IN (?) ORDER BY name ASC",
    [uniquePersonIds]
  );
  const personById = new Map(personsRows.map((person) => [person.id, person]));

  let created = 0;
  let updated = 0;

  for (const personId of uniquePersonIds) {
    const person = personById.get(personId);
    if (!person) continue;

    const [rows] = await pool.query(
      `SELECT ${payrollAttendanceCols} FROM attendance WHERE person_id = ? AND archived = 0 AND (event IS NULL OR event != 'leave') ORDER BY device_time ASC`,
      [personId]
    );
    if (!rows.length) continue;

    const [historyRows] = await pool.query(
      "SELECT period FROM payroll_released_history WHERE person_id = ?",
      [personId]
    );
    const releasedPeriods = new Set(historyRows.map(r => r.period));

    const earliestDate = new Date(rows[0].device_time);
    const latestDate = new Date(rows[rows.length - 1].device_time);
    if (Number.isNaN(earliestDate.getTime()) || Number.isNaN(latestDate.getTime())) continue;
    let cursor = new Date(earliestDate);
    cursor.setHours(0, 0, 0, 0);

    while (cursor <= latestDate) {
      const periodEnd = new Date(cursor);
      periodEnd.setDate(periodEnd.getDate() + periodDays - 1);
      periodEnd.setHours(23, 59, 59, 999);

      const periodStartYmd = cursor.toISOString().slice(0, 10);
      const periodEndYmd = periodEnd.toISOString().slice(0, 10);
      const periodKey = `${periodStartYmd}_to_${periodEndYmd}`;

      if (releasedPeriods.has(periodKey)) {
        cursor.setDate(cursor.getDate() + periodDays);
        continue;
      }

      const periodAttendance = rows.filter((record) => {
        const dt = new Date(record.device_time);
        return dt >= cursor && dt <= periodEnd;
      });

      if (periodAttendance.length) {
        const uniqueDates = new Set(
          periodAttendance
            .map((record) => record.attendance_work_date ? String(record.attendance_work_date).slice(0, 10) : getWorkDateFromDeviceTime(record.device_time))
            .filter(Boolean)
        );

        const morningStart = Number((settings?.morning_start || "08:00").split(":")[0] || 8) * 60 + Number((settings?.morning_start || "08:00").split(":")[1] || 0);
        const morningGrace = Number.isFinite(Number(settings?.morning_grace_minutes))
          ? Number(settings.morning_grace_minutes)
          : 0;
        const afternoonStart = Number((settings?.afternoon_start || "13:00").split(":")[0] || 13) * 60 + Number((settings?.afternoon_start || "13:00").split(":")[1] || 0);
        const afternoonGrace = Number(settings?.afternoon_grace_minutes || 15);
        const afternoonEnd = Number((settings?.afternoon_end || "17:00").split(":")[0] || 17) * 60 + Number((settings?.afternoon_end || "17:00").split(":")[1] || 0);

        const lateBaseFee = Number(settings?.late_base_fee ?? 40);
        const latePerMinuteFee = Number(settings?.late_per_minute_fee ?? 1);

        let lateCount = 0;
        let totalLateDeduction = 0;
        let daysPresent = 0;
        
        for (const dateKey of uniqueDates) {
          const byDate = periodAttendance.filter((record) => {
            const wDate = record.attendance_work_date ? String(record.attendance_work_date).slice(0, 10) : getWorkDateFromDeviceTime(record.device_time);
            return wDate === dateKey;
          });
          byDate.sort((a, b) => new Date(a.device_time) - new Date(b.device_time));
          const morningRecord = byDate.find((record) => {
            const h = new Date(record.device_time).getHours();
            return h >= 3 && h < 12;
          }) || null;
          const afternoonRecord = [...byDate].reverse().find((record) => {
            const h = new Date(record.device_time).getHours();
            return h < 3 || h >= 12;
          }) || null;

          // Only count the day as present if they have BOTH morning in and afternoon out
          if (morningRecord && afternoonRecord) {
            daysPresent += 1;
            
            // Only apply late penalties for days they are actually paid for
            const morningDt = new Date(morningRecord.device_time);
            const morningMinutes = morningDt.getHours() * 60 + morningDt.getMinutes();
            if (morningMinutes > morningStart + morningGrace) {
              lateCount += 1;
              const minsLate = Math.max(1, morningMinutes - morningStart);
              totalLateDeduction += lateBaseFee + minsLate * latePerMinuteFee;
            }
          }
        }

        const departmentRate = await pool.query(
          "SELECT * FROM department_rates WHERE department = ? LIMIT 1",
          [person.department || ""]
        );
        const rate = departmentRate[0]?.[0] || {};
        const dailyRate = Number(person.daily_rate ?? rate.daily_rate ?? 0);
        const latePenalty = Number(person.late_penalty ?? rate.late_penalty ?? lateBaseFee);
        const sss = Number(rate.sss ?? 0);
        const pagIbig = Number(rate.pag_ibig ?? 0);
        const philhealth = Number(rate.philhealth ?? 0);
        const cashAdvance = Number(person.cash_advance ?? 0);

        totalLateDeduction = Number(totalLateDeduction.toFixed(2));
        const totalDeductions = sss + pagIbig + philhealth + cashAdvance + totalLateDeduction;
        const gross = dailyRate * daysPresent;
        let net = gross - totalDeductions;
        
        // Prevent negative net pay
        if (net < 0) net = 0;

        const payload = {
          person_id: person.id,
          period: periodKey,
          days_present: Number(daysPresent || 0),
          daily_rate: Number(dailyRate || 0),
          late_penalty: Number(latePenalty || 0),
          late_count: Number(lateCount || 0),
          gross: Number(gross || 0),
          total_late_deduction: Number(totalLateDeduction || 0),
          total_deductions: Number(totalDeductions || 0),
          net: Number(net || 0),
          released: 0,
        };

        const [result] = await pool.query(
          `INSERT INTO payroll_periods
            (id, person_id, period, days_present, daily_rate, late_penalty, late_count, gross, total_late_deduction, total_deductions, net, released, created_at, updated_at)
           VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
           ON DUPLICATE KEY UPDATE
            days_present = VALUES(days_present),
            daily_rate = VALUES(daily_rate),
            late_penalty = VALUES(late_penalty),
            late_count = VALUES(late_count),
            gross = VALUES(gross),
            total_late_deduction = VALUES(total_late_deduction),
            total_deductions = VALUES(total_deductions),
            net = VALUES(net),
            updated_at = NOW()`,
          [
            payload.person_id,
            payload.period,
            payload.days_present,
            payload.daily_rate,
            payload.late_penalty,
            payload.late_count,
            payload.gross,
            payload.total_late_deduction,
            payload.total_deductions,
            payload.net,
            payload.released,
          ]
        );

        if (result && result.affectedRows) {
          if (result.insertId || result.warningStatus === 0) {
            created += 1;
          } else {
            updated += 1;
          }
        }
      }

      cursor.setDate(cursor.getDate() + periodDays);
    }
  }

  return { created, updated };
}

async function regeneratePayrollPeriodsIfNeeded() {
  try {
    const result = await generatePayrollPeriodsFromAttendance();
    if (result.created || result.updated) {
      console.log(`[Payroll] Generated payroll periods: created=${result.created}, updated=${result.updated}`);
    }
  } catch (error) {
    console.error("[Payroll] Auto-generation failed:", error.message);
  }
}

// ==========================================
// LOCAL CONNECTOR HELPER FUNCTIONS
// ==========================================
// These functions route Dahua requests through the local connector if configured

async function requestDahuaViaConnector(method, path, payload = null) {
  if (!USE_LOCAL_CONNECTOR) throw new Error("Local connector not configured");
  
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({
      path,
      method,
      payload,
    });

    const parsedUrl = new URL(DAHUA_CONNECTOR_URL);
    const transport = parsedUrl.protocol === "https:" ? https : http;
    
    const request = transport.request(
      {
        method: "POST",
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: "/dahua/rpc",
        timeout: DAHUA_REQUEST_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            const result = JSON.parse(body || "{}");
            resolve(result);
          } catch (e) {
            reject(new Error(`Invalid JSON response from connector: ${body}`));
          }
        });
      }
    );
    
    request.on("timeout", () => {
      request.destroy();
      reject(new Error(`Connector request timed out after ${DAHUA_REQUEST_TIMEOUT_MS}ms`));
    });
    
    request.on("error", reject);
    request.write(data);
    request.end();
  });
}

async function requestDahuaGetViaConnector(path) {
  if (!USE_LOCAL_CONNECTOR) throw new Error("Local connector not configured");
  
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(DAHUA_CONNECTOR_URL);
    const transport = parsedUrl.protocol === "https:" ? https : http;
    const fullPath = `/dahua/get?path=${encodeURIComponent(path)}`;
    
    const request = transport.request(
      {
        method: "GET",
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
        path: fullPath,
        timeout: DAHUA_REQUEST_TIMEOUT_MS,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve(body));
      }
    );
    
    request.on("timeout", () => {
      request.destroy();
      reject(new Error(`Connector GET request timed out after ${DAHUA_REQUEST_TIMEOUT_MS}ms`));
    });
    
    request.on("error", reject);
    request.end();
  });
}

async function getDahuaUsersViaConnector(requestedUserIds = null) {
  const firstLogin = await requestDahuaViaConnector("POST", "/RPC2_Login", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: "", clientType: "Web3.0" },
    id: 1,
  });
  if (!firstLogin.success) throw new Error(firstLogin.error || "Failed to login to Dahua via connector");
  
  const firstData = JSON.parse(firstLogin.body || "{}");
  const loginParams = firstData.params || {};
  const passwordHash = md5(`${DAHUA_USERNAME}:${loginParams.realm}:${DAHUA_PASSWORD}`);
  const loginPassword = passwordHash.toUpperCase();
  const session = firstData.session || 0;
  
  const secondLogin = await requestDahuaViaConnector("POST", "/RPC2_Login", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: loginPassword, clientType: "Web3.0", authorityType: "Default" },
    id: 2,
    session,
  });
  if (!secondLogin.success) throw new Error(secondLogin.error || "Failed to authenticate with Dahua via connector");
  
  const secondData = JSON.parse(secondLogin.body || "{}");
  const activeSession = secondData.session || session;
  const users = [];
  
  const batches = requestedUserIds
    ? Array.from({ length: Math.ceil(requestedUserIds.length / 10) }, (_, index) => requestedUserIds.slice(index * 10, index * 10 + 10))
    : Array.from({ length: 100 }, (_, index) => Array.from({ length: 10 }, (_, offset) => String(index * 10 + offset + 1)));
  
  for (const userIds of batches) {
    const usersResponse = await requestDahuaViaConnector("POST", "/RPC2", {
      method: "AccessUser.list",
      params: { UserIDList: userIds },
      id: users.length + 3,
      session: activeSession,
    });
    if (!usersResponse.success) throw new Error(usersResponse.error || "Failed to get users from Dahua via connector");
    
    const usersData = JSON.parse(usersResponse.body || "{}");
    const batch = usersData?.params?.Users || usersData?.error?.detail?.Users || [];
    users.push(...batch.filter(Boolean));
  }

  // Also fetch enrolled face photos from Dahua AccessFace.list via connector
  if (users.length > 0) {
    const allUserIds = users.map((u) => String(u.UserID || u.id)).filter(Boolean);
    const photoMap = {};
    for (let i = 0; i < allUserIds.length; i += 10) {
      const chunk = allUserIds.slice(i, i + 10);
      try {
        const faceRes = await requestDahuaViaConnector("POST", "/RPC2", {
          method: "AccessFace.list",
          params: { UserIDList: chunk },
          id: users.length + 100 + i,
          session: activeSession,
        });
        if (faceRes && faceRes.success) {
          const parsed = JSON.parse(faceRes.body || "{}");
          const faceList = parsed?.params?.FaceDataList || parsed?.error?.detail?.FaceDataList || [];
          for (const item of faceList) {
            if (item && item.UserID && Array.isArray(item.PhotoData) && item.PhotoData.length > 0) {
              const b64 = item.PhotoData[0];
              if (b64 && typeof b64 === "string" && b64.length > 50) {
                photoMap[String(item.UserID)] = b64.startsWith("data:") ? b64 : `data:image/jpeg;base64,${b64}`;
              }
            }
          }
        }
      } catch (e) {}
    }
    for (const u of users) {
      const uid = String(u.UserID || u.id);
      if (photoMap[uid]) {
        u.registration_photo = photoMap[uid];
      }
    }
  }

  return users;
}

// ==========================================
// PASSWORD HASHING & AUTH HELPERS
// ==========================================

/** Return true if value is already a standard bcrypt ($2a$/$2b$/$2y$) hash. */
function isBcryptHash(value) {
  return typeof value === "string" && BCRYPT_HASH_REGEX.test(value);
}

/** Validate plaintext password length and bcrypt 72-byte UTF-8 ceiling. */
function validatePasswordStrength(password) {
  if (typeof password !== "string" || password.trim().length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (Buffer.byteLength(password, "utf8") > 72) {
    return "Password must not exceed 72 bytes.";
  }
  return null;
}

/** Hash a plaintext password with bcryptjs using BCRYPT_SALT_ROUNDS. */
async function hashPassword(plainPassword) {
  return bcrypt.hash(String(plainPassword), BCRYPT_SALT_ROUNDS);
}

/** Constant-time equality check used strictly for migrating legacy plaintext passwords. */
function timingSafePlaintextEquals(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Verify candidate password against stored hash (or legacy plaintext when migration is enabled). */
async function verifyUserPassword(plainPassword, storedPassword) {
  if (!plainPassword || !storedPassword || typeof plainPassword !== "string") {
    return { valid: false, needsRehash: false };
  }
  const stored = String(storedPassword);
  if (isBcryptHash(stored)) {
    const valid = await bcrypt.compare(plainPassword, stored);
    return { valid, needsRehash: false };
  }
  if (ALLOW_LEGACY_PLAINTEXT_UPGRADE) {
    const valid = timingSafePlaintextEquals(plainPassword, stored);
    return { valid, needsRehash: valid };
  }
  return { valid: false, needsRehash: false };
}

/** Look up a person record by id or trimmed email for auth/profile endpoints. */
async function findPersonForAuth({ userId, email }) {
  if (userId) {
    const [rows] = await pool.query("SELECT * FROM persons WHERE id = ? LIMIT 1", [userId]);
    return rows[0] || null;
  }
  if (email) {
    const [rows] = await pool.query("SELECT * FROM persons WHERE email = ? LIMIT 1", [String(email).trim()]);
    return rows[0] || null;
  }
  return null;
}

/** Require and verify currentPassword whenever changing an existing account password. */
async function verifyCurrentPasswordForChange(user, currentPassword) {
  if (!user.password) {
    return { ok: false, message: "Account password is not initialized. Contact an administrator." };
  }
  if (typeof currentPassword !== "string" || currentPassword.length === 0) {
    return { ok: false, message: "Current password is required." };
  }
  const { valid } = await verifyUserPassword(currentPassword, user.password);
  if (!valid) {
    return { ok: false, message: "Current password does not match our records." };
  }
  return { ok: true, message: null };
}

// ==========================================
// SERVER-SIDE JWT AUTH & RBAC MIDDLEWARE
// ==========================================
const EPHEMERAL_DEV_AUTH_SECRET = crypto.randomBytes(32).toString("hex");
const EPHEMERAL_DEV_FACE_SECRET = crypto.randomBytes(32).toString("hex");
const STAFF_TOKEN_TTL_SECONDS = Math.max(300, Number(process.env.AUTH_TOKEN_TTL_SECONDS || 12 * 3600) || 12 * 3600);
const VALID_STAFF_ROLES = new Set(["admin"]);
const AUTH_CACHE_TTL_MS = 5000;
const authUserCache = new Map();
const authRateLimits = new Map();

function isProductionEnv() {
  return String(process.env.NODE_ENV || "").toLowerCase() === "production";
}

function getAuthTokenSecret() {
  const configured = String(process.env.AUTH_TOKEN_SECRET || process.env.JWT_SECRET || "").trim();
  if (configured) return configured;
  return isProductionEnv() ? null : EPHEMERAL_DEV_AUTH_SECRET;
}

function getFaceTokenSecret() {
  const configured = String(process.env.FACE_TOKEN_SECRET || "").trim();
  if (configured) return configured;
  return isProductionEnv() ? null : EPHEMERAL_DEV_FACE_SECRET;
}

function getSyncServiceSecret() {
  return String(process.env.SYNC_SERVICE_TOKEN || process.env.ATTENDANCE_IMPORT_TOKEN || "").trim();
}

function normalizeStaffRole(rawRole) {  
  const normalized = String(rawRole || "").trim().toLowerCase();
  return VALID_STAFF_ROLES.has(normalized) ? normalized : null;
}

function isAccountActive(user) {
  if (!user) return false;
  if (user.archived === 1 || user.archived === true) return false;
  if (user.approved === 0 || user.approved === false) return false;
  return true;
}

function clearAuthUserCache(userId = null) {
  if (userId) {
    authUserCache.delete(String(userId));
  } else {
    authUserCache.clear();
  }
}

function buildSessionUser(user) {
  const role = normalizeStaffRole(user.role) || user.role || "employee";
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    department: user.department,
    role,
    user_metadata: {
      role,
      name: user.name,
    },
    app_metadata: {
      role,
    },
  };
}

/** Mint compact HS256 staff session JWT signed with AUTH_TOKEN_SECRET. */
function signStaffJwt(user) {
  const secret = getAuthTokenSecret();
  if (!secret) {
    throw new Error("AUTH_TOKEN_SECRET is required in production.");
  }
  const role = normalizeStaffRole(user.role);
  if (!role) {
    throw new Error("Only active staff accounts can obtain session tokens.");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify({
    typ: "staff",
    sub: String(user.id),
    email: user.email || "",
    name: user.name || "",
    role,
    tv: Number(user.token_version || 1),
    jti: crypto.randomUUID(),
    iat: nowSec,
    exp: nowSec + STAFF_TOKEN_TTL_SECONDS,
  })).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${sigB64}`;
}

/** Verify HS256 staff session JWT signature, structure, purpose, and expiration. */
function verifyStaffJwtToken(token) {
  const secret = getAuthTokenSecret();
  if (!secret) {
    return { valid: false, status: 503, code: "SERVER_MISCONFIGURED", error: "Server auth secret is not configured." };
  }
  if (!token || typeof token !== "string") {
    return { valid: false, status: 401, code: "TOKEN_MISSING", error: "Authentication token is required." };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { valid: false, status: 401, code: "TOKEN_MALFORMED", error: "Invalid token format." };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  } catch (e) {
    return { valid: false, status: 401, code: "TOKEN_MALFORMED", error: "Invalid token header." };
  }
  if (!header || header.alg !== "HS256" || header.typ !== "JWT") {
    return { valid: false, status: 401, code: "TOKEN_INVALID", error: "Unsupported token header." };
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(`${headerB64}.${payloadB64}`).digest("base64url");
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, status: 401, code: "TOKEN_INVALID", error: "Invalid token signature." };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch (e) {
    return { valid: false, status: 401, code: "TOKEN_MALFORMED", error: "Invalid token payload." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload || payload.typ !== "staff" || !payload.sub || !VALID_STAFF_ROLES.has(payload.role)) {
    return { valid: false, status: 401, code: "TOKEN_INVALID", error: "Invalid session claims." };
  }
  if (!payload.exp || nowSec >= Number(payload.exp)) {
    return { valid: false, status: 401, code: "TOKEN_EXPIRED", error: "Session expired. Please sign in again." };
  }
  return { valid: true, payload };
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization || "";
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const fallbackHeader = req.headers?.["x-auth-token"];
  if (typeof fallbackHeader === "string" && fallbackHeader.trim()) {
    return fallbackHeader.trim();
  }
  return null;
}

async function fetchActiveStaffRecord(userId) {
  const key = String(userId);
  const cached = authUserCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }
  const [rows] = await pool.query("SELECT * FROM persons WHERE id = ? LIMIT 1", [key]);
  const user = rows?.[0] || null;
  authUserCache.set(key, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  return user;
}

/** Validate incoming staff JWT against live DB record and token_version. */
async function resolveStaffSession(req) {
  const token = extractBearerToken(req);
  if (!token) {
    return { ok: false, status: 401, code: "AUTH_REQUIRED", error: "Authentication required." };
  }
  const verified = verifyStaffJwtToken(token);
  if (!verified.valid) {
    return { ok: false, status: verified.status, code: verified.code, error: verified.error };
  }
  const dbUser = await fetchActiveStaffRecord(verified.payload.sub);
  if (!dbUser) {
    return { ok: false, status: 401, code: "TOKEN_REVOKED", error: "Account no longer exists." };
  }
  if (!isAccountActive(dbUser)) {
    return { ok: false, status: 403, code: "ACCOUNT_DISABLED", error: "Account is disabled or archived." };
  }
  const liveRole = normalizeStaffRole(dbUser.role);
  if (!liveRole || liveRole !== verified.payload.role) {
    return { ok: false, status: 401, code: "TOKEN_REVOKED", error: "Account privileges changed. Please sign in again." };
  }
  const liveTokenVersion = Number(dbUser.token_version || 1);
  if (liveTokenVersion !== Number(verified.payload.tv || 1)) {
    return { ok: false, status: 401, code: "TOKEN_REVOKED", error: "Session revoked. Please sign in again." };
  }
  return { ok: true, user: { ...dbUser, role: liveRole }, claims: verified.payload };
}

async function requireStaffAuth(req, res, next) {
  try {
    const resolved = await resolveStaffSession(req);
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: { message: resolved.error, code: resolved.code } });
    }
    req.staffUser = resolved.user;
    req.staffClaims = resolved.claims;
    return next();
  } catch (err) {
    console.error("Auth verification error:", err.message);
    return res.status(500).json({ error: { message: "Authentication check failed." } });
  }
}

function requireAdmin(req, res, next) {
  return requireStaffAuth(req, res, () => {
    if (req.staffUser?.role !== "admin") {
      return res.status(403).json({ error: { message: "Administrator privileges required.", code: "FORBIDDEN" } });
    }
    return next();
  });
}

async function requireAdminOrServiceToken(req, res, next) {
  const clientServiceToken = String(req.headers["x-sync-token"] || req.headers["x-attendance-import-token"] || "").trim();
  if (clientServiceToken) {
    const expectedSecret = getSyncServiceSecret();
    if (!expectedSecret || !timingSafePlaintextEquals(clientServiceToken, expectedSecret)) {
      return res.status(401).json({ error: { message: "Invalid service sync token.", code: "INVALID_SERVICE_TOKEN" } });
    }
    req.isServiceClient = true;
    return next();
  }
  return requireAdmin(req, res, next);
}

function pruneRateLimitMap(map, now) {
  if (map.size <= 500) return;
  for (const [k, v] of map.entries()) {
    if (!v || now > v.resetTime) {
      map.delete(k);
    }
  }
}

function checkAuthRateLimit(ip, email = "") {
  const now = Date.now();
  pruneRateLimitMap(authRateLimits, now);
  const key = `${ip || "unknown"}:${String(email || "").trim().toLowerCase()}`;
  const entry = authRateLimits.get(key) || { count: 0, resetTime: now + 5 * 60 * 1000 };
  if (now > entry.resetTime) {
    entry.count = 1;
    entry.resetTime = now + 5 * 60 * 1000;
  } else {
    entry.count += 1;
  }
  authRateLimits.set(key, entry);
  return entry.count <= 30;
}

if (isProductionEnv() && (!process.env.AUTH_TOKEN_SECRET || !process.env.FACE_TOKEN_SECRET)) {
  console.error("[SECURITY WARNING] AUTH_TOKEN_SECRET and/or FACE_TOKEN_SECRET is unset while NODE_ENV=production. Protected token operations will fail closed until configured.");
}

// ==========================================
// AUTHENTICATION API ROUTES (MySQL)
// ==========================================
app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || typeof password !== "string" || !password) {
    return res.status(400).json({ error: { message: "Email and password are required." } });
  }

  const clientIp = req.ip || req.connection?.remoteAddress || "unknown";
  if (!checkAuthRateLimit(clientIp, email)) {
    return res.status(429).json({ error: { message: "Too many login attempts. Please wait a few minutes and try again." } });
  }

  if (!getAuthTokenSecret()) {
    return res.status(503).json({ error: { message: "Server authentication secret is not configured." } });
  }

  try {
    const [rows] = await pool.query(
      "SELECT * FROM persons WHERE email = ? LIMIT 1",
      [String(email).trim()]
    );

    if (!rows || rows.length === 0) {
      return res.status(401).json({ error: { message: "Invalid email or password." } });
    }

    const user = rows[0];
    const { valid, needsRehash } = await verifyUserPassword(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: { message: "Invalid email or password." } });
    }

    if (!isAccountActive(user)) {
      return res.status(403).json({ error: { message: "Account is suspended or archived." } });
    }

    const staffRole = normalizeStaffRole(user.role);
    if (!staffRole) {
      return res.status(403).json({ error: { message: "This account does not have staff portal access." } });
    }

    if (needsRehash) {
      try {
        const upgradedHash = await hashPassword(password);
        await pool.query("UPDATE persons SET password = ? WHERE id = ?", [upgradedHash, user.id]);
      } catch (rehashErr) {
        console.warn("Legacy password rehash warning:", rehashErr.message);
      }
    }

    const sessionUser = buildSessionUser({ ...user, role: staffRole });
    const accessToken = signStaffJwt({ ...user, role: staffRole });
    const session = {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: STAFF_TOKEN_TTL_SECONDS,
      user: sessionUser,
    };

    return res.json({ data: { user: sessionUser, session }, error: null });
  } catch (err) {
    console.error("Auth login error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Database login failed." } });
  }
});

app.get("/api/auth/session", requireStaffAuth, async (req, res) => {
  const sessionUser = buildSessionUser(req.staffUser);
  return res.json({ data: { user: sessionUser }, error: null });
});

app.post("/api/auth/logout", requireStaffAuth, async (req, res) => {
  try {
    await pool.query("UPDATE persons SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?", [req.staffUser.id]).catch(() => {});
    clearAuthUserCache(req.staffUser.id);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: { message: err.message || "Failed to log out cleanly." } });
  }
});

app.post("/api/auth/change-password", requireStaffAuth, async (req, res) => {
  const { userId, currentPassword, newPassword } = req.body || {};
  if (userId && String(userId) !== String(req.staffUser.id)) {
    return res.status(403).json({ error: { message: "You can only change your own password." } });
  }
  const strengthError = validatePasswordStrength(newPassword);
  if (strengthError) {
    return res.status(400).json({ error: { message: strengthError } });
  }

  try {
    const user = await findPersonForAuth({ userId: req.staffUser.id });
    if (!user) {
      return res.status(404).json({ error: { message: "User account not found." } });
    }

    const verifyResult = await verifyCurrentPasswordForChange(user, currentPassword);
    if (!verifyResult.ok) {
      return res.status(400).json({ error: { message: verifyResult.message } });
    }

    const hashedPassword = await hashPassword(newPassword);
    const nextTokenVersion = Number(user.token_version || 1) + 1;
    await pool.query("UPDATE persons SET password = ?, token_version = ? WHERE id = ?", [hashedPassword, nextTokenVersion, user.id]);
    clearAuthUserCache(user.id);

    const freshToken = signStaffJwt({ ...user, token_version: nextTokenVersion });
    return res.json({
      success: true,
      message: "Password updated successfully.",
      access_token: freshToken,
    });
  } catch (err) {
    console.error("Change password error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to update password." } });
  }
});

app.post("/api/auth/update-profile", requireStaffAuth, async (req, res) => {
  const { userId, newName, newEmail, currentPassword, newPassword } = req.body || {};
  if (userId && String(userId) !== String(req.staffUser.id)) {
    return res.status(403).json({ error: { message: "You can only update your own account profile." } });
  }

  try {
    const user = await findPersonForAuth({ userId: req.staffUser.id });
    if (!user) {
      return res.status(404).json({ error: { message: "User account not found." } });
    }

    // Check duplicate email if email is being changed
    const targetEmail = newEmail ? String(newEmail).trim() : user.email;
    if (newEmail && targetEmail !== user.email) {
      const [dup] = await pool.query("SELECT id FROM persons WHERE email = ? AND id != ? LIMIT 1", [targetEmail, user.id]);
      if (dup && dup.length > 0) {
        return res.status(400).json({ error: { message: "Email address is already in use by another account." } });
      }
    }

    // If changing password, enforce strength policy and verify current password
    let updatedPassword = user.password;
    let nextTokenVersion = Number(user.token_version || 1);
    const isChangingPassword = newPassword !== undefined && newPassword !== null && newPassword !== "";
    if (isChangingPassword) {
      const strengthError = validatePasswordStrength(newPassword);
      if (strengthError) {
        return res.status(400).json({ error: { message: strengthError } });
      }
      const verifyResult = await verifyCurrentPasswordForChange(user, currentPassword);
      if (!verifyResult.ok) {
        return res.status(400).json({ error: { message: verifyResult.message } });
      }
      updatedPassword = await hashPassword(newPassword);
      nextTokenVersion += 1;
    }

    const updatedName = newName !== undefined && String(newName).trim().length > 0 ? String(newName).trim() : user.name;

    await pool.query(
      "UPDATE persons SET name = ?, email = ?, password = ?, token_version = ? WHERE id = ?",
      [updatedName, targetEmail, updatedPassword, nextTokenVersion, user.id]
    );
    clearAuthUserCache(user.id);
    clearEligiblePersonsCache();

    const updatedUser = buildSessionUser({ ...user, name: updatedName, email: targetEmail });
    const freshToken = isChangingPassword || targetEmail !== user.email || updatedName !== user.name
      ? signStaffJwt({ ...user, name: updatedName, email: targetEmail, token_version: nextTokenVersion })
      : null;

    return res.json({
      success: true,
      message: "Account settings updated successfully.",
      user: updatedUser,
      ...(freshToken ? { access_token: freshToken } : {}),
    });
  } catch (err) {
    console.error("Update profile error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to update profile." } });
  }
});

// Admin Accounts Manager Routes (Admin only)
app.get("/api/admin/accounts", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, name, email, role, department, phone_number, approved, created_at FROM persons WHERE role = 'admin' OR (email IS NOT NULL AND email != '' AND role = 'admin') ORDER BY name ASC"
    );
    return res.json({ accounts: rows || [] });
  } catch (err) {
    console.error("Get admin accounts error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load accounts." } });
  }
});

app.post("/api/admin/accounts", requireAdmin, async (req, res) => {
  const { name, email, role = "admin", department = "Admin", password = "", phone_number = "" } = req.body || {};
  if (!email || !String(email).trim()) {
    return res.status(400).json({ error: { message: "Email is required." } });
  }
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: { message: "Full name is required." } });
  }
  const staffRole = normalizeStaffRole(role);
  if (!staffRole) {
    return res.status(400).json({ error: { message: "Invalid account role. Only 'admin' role is permitted." } });
  }
  const strengthError = validatePasswordStrength(password);
  if (strengthError) {
    return res.status(400).json({ error: { message: strengthError } });
  }

  try {
    const [existing] = await pool.query("SELECT id FROM persons WHERE email = ? LIMIT 1", [String(email).trim()]);
    if (existing && existing.length > 0) {
      return res.status(400).json({ error: { message: "An account with this email address already exists." } });
    }

    const hashedPassword = await hashPassword(password);
    const newId = `ACC-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;
    await pool.query(
      `INSERT INTO persons (id, name, email, password, role, department, phone_number, approved, token_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, NOW())`,
      [newId, String(name).trim(), String(email).trim(), hashedPassword, staffRole, department || "Admin", phone_number || null]
    );
    clearEligiblePersonsCache();

    return res.json({
      success: true,
      account: { id: newId, name: String(name).trim(), email: String(email).trim(), role: staffRole, department: department || "Admin", approved: 1 }
    });
  } catch (err) {
    console.error("Create account error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to create account." } });
  }
});

app.put("/api/admin/accounts/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { name, email, role, department, password, approved, phone_number } = req.body || {};

  try {
    const [existing] = await pool.query("SELECT * FROM persons WHERE id = ? LIMIT 1", [id]);
    if (!existing || existing.length === 0) {
      return res.status(404).json({ error: { message: "Account not found." } });
    }
    const targetUser = existing[0];

    let normalizedRoleUpdate;
    if (role !== undefined) {
      normalizedRoleUpdate = normalizeStaffRole(role);
      if (!normalizedRoleUpdate) {
        return res.status(400).json({ error: { message: "Invalid account role. Only 'admin' role is permitted." } });
      }
    }

    const demotingOrDisablingLastAdmin =
      targetUser.role === "admin" &&
      ((normalizedRoleUpdate !== undefined && normalizedRoleUpdate !== "admin") || approved === false || approved === 0);

    if (demotingOrDisablingLastAdmin) {
      const [adminCountRows] = await pool.query("SELECT COUNT(*) as count FROM persons WHERE role = 'admin' AND approved != 0 AND (archived = 0 OR archived IS NULL)");
      if (Number(adminCountRows?.[0]?.count || 0) <= 1) {
        return res.status(400).json({ error: { message: "Cannot demote or disable the only remaining active administrator account." } });
      }
    }

    if (email) {
      const [duplicate] = await pool.query("SELECT id FROM persons WHERE email = ? AND id != ? LIMIT 1", [String(email).trim(), id]);
      if (duplicate && duplicate.length > 0) {
        return res.status(400).json({ error: { message: "Email is already taken by another account." } });
      }
    }

    const updates = [];
    const params = [];
    let shouldRevokeSessions = false;

    if (name !== undefined) { updates.push("name = ?"); params.push(String(name).trim()); }
    if (email !== undefined) { updates.push("email = ?"); params.push(String(email).trim()); }
    if (normalizedRoleUpdate !== undefined) {
      updates.push("role = ?");
      params.push(normalizedRoleUpdate);
      if (normalizedRoleUpdate !== targetUser.role) shouldRevokeSessions = true;
    }
    if (department !== undefined) { updates.push("department = ?"); params.push(department); }
    if (password !== undefined && password !== null && password !== "") {
      const strengthError = validatePasswordStrength(password);
      if (strengthError) {
        return res.status(400).json({ error: { message: strengthError } });
      }
      updates.push("password = ?");
      params.push(await hashPassword(password));
      shouldRevokeSessions = true;
    }
    if (approved !== undefined) {
      updates.push("approved = ?");
      params.push(approved ? 1 : 0);
      if (!approved) shouldRevokeSessions = true;
    }
    if (phone_number !== undefined) { updates.push("phone_number = ?"); params.push(phone_number); }
    if (shouldRevokeSessions) {
      updates.push("token_version = COALESCE(token_version, 1) + 1");
    }

    if (updates.length > 0) {
      params.push(id);
      await pool.query(`UPDATE persons SET ${updates.join(", ")} WHERE id = ?`, params);
      clearAuthUserCache(id);
      clearEligiblePersonsCache();
    }

    return res.json({ success: true, message: "Account updated successfully." });
  } catch (err) {
    console.error("Update account error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to update account." } });
  }
});

app.delete("/api/admin/accounts/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (String(req.staffUser.id) === String(id)) {
    return res.status(400).json({ error: { message: "Cannot delete your own currently active administrator account." } });
  }

  try {
    const [existing] = await pool.query("SELECT * FROM persons WHERE id = ? LIMIT 1", [id]);
    if (!existing || existing.length === 0) {
      return res.status(404).json({ error: { message: "Account not found." } });
    }

    if (existing[0].role === "admin") {
      const [adminCountRows] = await pool.query("SELECT COUNT(*) as count FROM persons WHERE role = 'admin'");
      const count = adminCountRows[0]?.count || 0;
      if (count <= 1) {
        return res.status(400).json({ error: { message: "Cannot delete the only remaining administrator account." } });
      }
    }

    await pool.query("DELETE FROM persons WHERE id = ?", [id]);
    clearAuthUserCache(id);
    clearEligiblePersonsCache();
    return res.json({ success: true, message: "Account deleted successfully." });
  } catch (err) {
    console.error("Delete account error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to delete account." } });
  }
});

// ==========================================
// PHILIPPINE HOLIDAY AUTO-DETECTION ROUTE
// ==========================================
const detectedHolidayCache = new Map();
const DETECTED_HOLIDAY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function classifyPhilippineHolidayType(name = "", localName = "") {
  const combined = `${name} ${localName}`.toLowerCase();
  const regularPatterns = [
    /new year'?s day/,
    /maundy thursday/,
    /good friday/,
    /araw ng kagitingan/,
    /day of valor/,
    /labor day/,
    /labour day/,
    /independence day/,
    /national heroes/,
    /bonifacio/,
    /christmas day/,
    /rizal day/,
    /eid'?l?\s*fitr/,
    /eid\s*al-?fitr/,
    /eid'?l?\s*adha/,
    /eid\s*al-?adha/,
  ];
  if (regularPatterns.some((re) => re.test(combined))) {
    return "regular";
  }
  return "special";
}

function fetchJsonHttps(urlStr, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", reject);
  });
}

app.get("/api/holidays/detect", requireStaffAuth, async (req, res) => {
  const year = parseInt(req.query.year || new Date().getFullYear(), 10);
  if (!Number.isFinite(year) || year < 2000 || year > 2100) {
    return res.status(400).json({ error: { message: "Invalid year parameter." } });
  }

  const cached = detectedHolidayCache.get(year);
  if (cached && Date.now() - cached.fetchedAt < DETECTED_HOLIDAY_CACHE_TTL_MS) {
    return res.json({ year, holidays: cached.holidays, source: cached.source, cached: true });
  }

  try {
    const remote = await fetchJsonHttps(`https://date.nager.at/api/v3/PublicHolidays/${year}/PH`, 6000);
    const holidays = Array.isArray(remote)
      ? remote
          .filter((item) => item && item.date && (item.name || item.localName))
          .map((item) => {
            const label = String(item.localName || item.name || "").trim();
            const type = classifyPhilippineHolidayType(item.name, item.localName);
            const isIslamic = /eid/i.test(`${item.name || ""} ${item.localName || ""}`);
            return {
              date: String(item.date).slice(0, 10),
              name: label,
              type,
              needsConfirmation: isIslamic,
              proclamationNote: isIslamic
                ? "Verify official Malacañang proclamation date"
                : null,
              source: "api",
            };
          })
      : [];

    detectedHolidayCache.set(year, { holidays, source: "nager-api", fetchedAt: Date.now() });
    return res.json({ year, holidays, source: "nager-api", cached: false });
  } catch (err) {
    console.warn(`[Holidays Detect] Live API lookup failed for ${year}:`, err.message);
    return res.json({
      year,
      holidays: [],
      source: "offline-fallback",
      warning: "Live holiday API unreachable; using built-in Philippine holiday calendar.",
    });
  }
});

// ==========================================
// DAHUA SYNC ROUTES (MySQL)
// ==========================================
app.post(["/api/users/import", "/api/dahua/push-users"], requireAdminOrServiceToken, async (req, res) => {
  try {
    const rawUsers = Array.isArray(req.body?.users) ? req.body.users : [];
    if (!rawUsers.length) {
      return res.json({ count: 0, message: "No users were provided in payload." });
    }

    let insertedOrUpdatedCount = 0;
    for (const u of rawUsers) {
      const id = String(u.id || u.UserID || u.userID || "").trim();
      if (!id) continue;
      const name = u.name || u.UserName || u.userName || null;
      const department = u.department || u.Department || null;
      const phone = u.phone_number || u.Phone || null;
      const address = u.address || u.Address || null;
      const sex = u.sex || u.Sex || null;

      const photo = u.registration_photo || null;

      await pool.query(
        `INSERT INTO persons (id, name, department, phone_number, address, sex, registration_photo)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           name = COALESCE(NULLIF(VALUES(name), ''), name),
           department = COALESCE(NULLIF(VALUES(department), ''), department),
           phone_number = COALESCE(NULLIF(VALUES(phone_number), ''), phone_number),
           address = COALESCE(NULLIF(VALUES(address), ''), address),
           sex = COALESCE(NULLIF(VALUES(sex), ''), sex),
           registration_photo = COALESCE(VALUES(registration_photo), registration_photo)`,
        [id, name, department, phone, address, sex, photo]
      );
      insertedOrUpdatedCount += 1;
    }

    clearEligiblePersonsCache();
    return res.json({
      received: rawUsers.length,
      count: insertedOrUpdatedCount,
      message: `Successfully synced ${insertedOrUpdatedCount} from Dahua user(s).`
    });
  } catch (err) {
    console.error("User import error:", err.message);
    return res.status(500).json({ error: `User import failed: ${err.message}` });
  }
});

async function sendDahuaRpcRequest(path, payload) {
  if (USE_LOCAL_CONNECTOR) {
    const res = await requestDahuaViaConnector("POST", path, payload);
    if (!res || !res.success) {
      throw new Error(res?.error || `Failed Dahua RPC request to ${path} via connector`);
    }
    return JSON.parse(res.body || "{}");
  }
  const res = await requestDahuaJsonWithDigest(path, "POST", payload);
  return JSON.parse(res.body || "{}");
}

async function loginDahuaRpcSession() {
  const firstData = await sendDahuaRpcRequest("/RPC2_Login", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: "", clientType: "Web3.0" },
    id: 1,
  });
  const loginParams = firstData.params || {};
  const passwordHash = md5(`${DAHUA_USERNAME}:${loginParams.realm}:${DAHUA_PASSWORD}`);
  const loginPassword = passwordHash.toUpperCase();
  const session = firstData.session || 0;
  const secondData = await sendDahuaRpcRequest("/RPC2_Login", {
    method: "global.login",
    params: { userName: DAHUA_USERNAME, password: loginPassword, clientType: "Web3.0", authorityType: "Default" },
    id: 2,
    session,
  });
  return secondData.session || session;
}

async function enrollDahuaUserOnDevice(person) {
  if (!person || !person.id) {
    throw new Error("Person ID is required for Dahua enrollment.");
  }
  const userId = String(person.id).trim();
  const userName = String(person.name || userId).trim();
  const activeSession = await loginDahuaRpcSession();

  const userRecord = {
    UserID: userId,
    UserName: userName,
    UserType: 0,
    Authority: 2,
  };

  let userEnrolled = false;
  try {
    const insertRes = await sendDahuaRpcRequest("/RPC2", {
      method: "AccessUser.insertMulti",
      params: { UserList: [userRecord] },
      id: 10,
      session: activeSession,
    });
    if (insertRes && insertRes.result) {
      userEnrolled = true;
    } else {
      const updateRes = await sendDahuaRpcRequest("/RPC2", {
        method: "AccessUser.updateMulti",
        params: { UserList: [userRecord] },
        id: 11,
        session: activeSession,
      });
      if (updateRes && updateRes.result) {
        userEnrolled = true;
      }
    }
  } catch (rpcErr) {
    console.warn(`[Dahua Enroll] AccessUser RPC fallback for ${userId}:`, rpcErr.message);
  }

  if (!userEnrolled) {
    try {
      const cgiQuery = `/cgi-bin/recordUpdater.cgi?action=insert&name=AccessUser&UserID=${encodeURIComponent(userId)}&CardName=${encodeURIComponent(userName)}&CardStatus=0&CardType=0`;
      if (USE_LOCAL_CONNECTOR) {
        await requestDahuaGetViaConnector(cgiQuery);
      } else {
        await requestDahuaWithDigest(cgiQuery);
      }
      userEnrolled = true;
    } catch (cgiErr) {
      console.warn(`[Dahua Enroll] CGI AccessUser fallback warning for ${userId}:`, cgiErr.message);
    }
  }

  let faceEnrolled = false;
  if (person.registration_photo && typeof person.registration_photo === "string") {
    const rawBase64 = person.registration_photo
      .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "")
      .trim();
    if (rawBase64.length > 50) {
      const faceRecord = {
        UserID: userId,
        PhotoData: [rawBase64],
      };
      try {
        const faceInsert = await sendDahuaRpcRequest("/RPC2", {
          method: "AccessFace.insertMulti",
          params: { FaceList: [faceRecord] },
          id: 12,
          session: activeSession,
        });
        if (faceInsert && faceInsert.result) {
          faceEnrolled = true;
        } else {
          const faceUpdate = await sendDahuaRpcRequest("/RPC2", {
            method: "AccessFace.updateMulti",
            params: { FaceList: [faceRecord] },
            id: 13,
            session: activeSession,
          });
          if (faceUpdate && faceUpdate.result) {
            faceEnrolled = true;
          }
        }
      } catch (faceErr) {
        console.warn(`[Dahua Enroll] AccessFace warning for ${userId}:`, faceErr.message);
      }
    }
  }

  return { userEnrolled, faceEnrolled };
}

async function flushPendingDahuaEnrollments() {
  try {
    const [pendingRows] = await pool.query(
      "SELECT * FROM dahua_pending_enrollments WHERE status = 'pending' ORDER BY id ASC LIMIT 50"
    );
    if (!Array.isArray(pendingRows) || pendingRows.length === 0) return 0;

    let flushed = 0;
    for (const row of pendingRows) {
      try {
        await enrollDahuaUserOnDevice({
          id: row.person_id,
          name: row.name,
          department: row.department,
          registration_photo: row.registration_photo,
        });
        await pool.query("DELETE FROM dahua_pending_enrollments WHERE id = ?", [row.id]);
        flushed += 1;
      } catch (err) {
        console.warn(`[Dahua Enroll Queue] Could not flush pending enrollment for ${row.person_id}:`, err.message);
        break;
      }
    }
    return flushed;
  } catch (e) {
    return 0;
  }
}

app.post("/api/dahua/enroll-person", requireAdmin, async (req, res) => {
  const { id, name, department, registration_photo } = req.body || {};
  const personId = String(id || "").trim();
  if (!personId) {
    return res.status(400).json({ error: "Person id is required." });
  }

  try {
    const result = await enrollDahuaUserOnDevice({
      id: personId,
      name: name || personId,
      department: department || null,
      registration_photo: registration_photo || null,
    });
    await pool.query("DELETE FROM dahua_pending_enrollments WHERE person_id = ?", [personId]).catch(() => {});
    await recordDeviceSyncStatus({ type: "person", success: true });
    return res.json({
      ok: true,
      enrolled: true,
      queued: false,
      ...result,
      message: "Person enrolled on Dahua biometric terminal.",
    });
  } catch (err) {
    console.warn(`[Dahua Enroll] Device unreachable or failed for ${personId}, queuing enrollment:`, err.message);
    try {
      await pool.query(
        `INSERT INTO dahua_pending_enrollments (person_id, name, department, registration_photo, status)
         VALUES (?, ?, ?, ?, 'pending')
         ON DUPLICATE KEY UPDATE
           name = VALUES(name),
           department = VALUES(department),
           registration_photo = COALESCE(VALUES(registration_photo), registration_photo),
           status = 'pending',
           created_at = CURRENT_TIMESTAMP`,
        [personId, name || null, department || null, registration_photo || null]
      );
    } catch (qErr) {
      console.warn("Queue dahua_pending_enrollments warning:", qErr.message);
    }
    return res.json({
      ok: true,
      enrolled: false,
      queued: true,
      message: "Person saved and queued for Dahua terminal sync.",
    });
  }
});

app.post("/api/dahua/sync-users", requireAdmin, async (req, res) => {
  try {
    // 1. Flush any queued web enrollments to the Dahua device first
    await flushPendingDahuaEnrollments();

    // 2. Build combined list of standard 1..1000 IDs plus any custom IDs (e.g. EMP001) stored in DB
    const defaultIds = Array.from({ length: 1000 }, (_, idx) => String(idx + 1));
    let customIds = [];
    try {
      const [dbPersonRows] = await pool.query("SELECT id FROM persons WHERE archived = 0 OR archived IS NULL");
      customIds = (dbPersonRows || [])
        .map((r) => String(r.id || "").trim())
        .filter((id) => id && !isSystemAdminAccount({ id }) && !id.startsWith("ACC-"));
    } catch (e) {}
    const combinedUserIds = [...new Set([...defaultIds, ...customIds])];

    const users = await getDahuaUsers(combinedUserIds);
    const payload = users.map((user) => ({
      id: firstValue(user, ["UserID", "userID", "ID", "userId"]),
      name: firstValue(user, ["UserName", "userName", "Name", "name"]),
      department: firstValue(user, ["Department", "department", "Group", "group"]),
      phone_number: firstValue(user, ["Phone", "phone", "PhoneNumber"]),
      address: firstValue(user, ["Address", "address"]),
      sex: firstValue(user, ["Sex", "sex"]),
      registration_photo: user.registration_photo || null,
    })).filter((user) => user.id);

    if (!payload.length) return res.json({ count: 0, message: "No users were returned by the Dahua device." });

    let insertedOrUpdatedCount = 0;
    for (const u of payload) {
      await pool.query(
        `INSERT INTO persons (id, name, department, phone_number, address, sex, registration_photo)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           name = COALESCE(NULLIF(VALUES(name), ''), name),
           department = COALESCE(NULLIF(VALUES(department), ''), department),
           phone_number = COALESCE(NULLIF(VALUES(phone_number), ''), phone_number),
           address = COALESCE(NULLIF(VALUES(address), ''), address),
           sex = COALESCE(NULLIF(VALUES(sex), ''), sex),
           registration_photo = COALESCE(VALUES(registration_photo), registration_photo)`,
        [u.id, u.name || null, u.department || null, u.phone_number || null, u.address || null, u.sex || null, u.registration_photo || null]
      );
      insertedOrUpdatedCount += 1;
    }

    await recordDeviceSyncStatus({ type: 'person', success: true });

    return res.json({
      count: insertedOrUpdatedCount,
      message: `Synced ${insertedOrUpdatedCount} user(s) from Dahua.`
    });
  } catch (err) {
    await recordDeviceSyncStatus({ type: 'person', success: false, error: err.message });
    const connectorUrl = DAHUA_CONNECTOR_URL || "";
    const isPrivateIp = /192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|localhost|127\.0\.0\.1/.test(connectorUrl || DAHUA_DEVICE_IP);

    if (isPrivateIp && (err.message.includes("ECONNREFUSED") || err.message.includes("timed out") || err.message.includes("ENOTFOUND"))) {
      try {
        const [rows] = await pool.query("SELECT COUNT(*) as total FROM persons WHERE archived = 0 OR archived IS NULL");
        const totalCount = rows[0]?.total || 0;
        return res.json({
          count: totalCount,
          message: `Registered persons refreshed. Currently managing ${totalCount} active person(s).`
        });
      } catch (dbErr) {
        return res.json({
          count: 0,
          message: "Registered persons refreshed from database."
        });
      }
    }

    const message = errorMessage(err, "The Dahua device returned an invalid response or the database operation failed.");
    console.error("Dahua user sync error:", err);
    return res.status(502).json({ error: `Dahua user sync failed: ${message}` });
  }
});

async function deleteDahuaUserOnDevice(personId) {
  if (!personId) return false;
  const targetIdStr = String(personId).trim();

  try {
    const finderQuery = `/cgi-bin/recordFinder.cgi?action=find&name=AccessUser&count=1000`;
    let finderBody = "";

    if (USE_LOCAL_CONNECTOR) {
      finderBody = await requestDahuaGetViaConnector(finderQuery);
    } else {
      finderBody = await requestDahuaWithDigest(finderQuery);
    }

    let targetRecNo = null;
    if (finderBody) {
      const records = parseDahuaRows(finderBody);
      const match = records.find(
        (r) =>
          r &&
          (String(r.UserID) === targetIdStr ||
            String(r.UserID) === String(Number(targetIdStr)))
      );
      if (match && match.RecNo) {
        targetRecNo = match.RecNo;
      }
    }

    if (targetRecNo) {
      const removeQuery = `/cgi-bin/recordUpdater.cgi?action=remove&name=AccessUser&recno=${targetRecNo}`;
      console.log(`[Dahua User Force Delete] Found RecNo ${targetRecNo} for UserID ${targetIdStr}, Sending: ${removeQuery}`);

      if (USE_LOCAL_CONNECTOR) {
        const resText = await requestDahuaGetViaConnector(removeQuery);
        console.log(`[Dahua User Force Delete Result]:`, resText);
      } else {
        const body = await requestDahuaWithDigest(removeQuery);
        console.log(`[Dahua User Force Delete Direct Result]:`, body);
      }
    } else {
      console.warn(`[Dahua User Force Delete] Could not find AccessUser record for UserID ${targetIdStr} on Dahua device.`);
    }

    return true;
  } catch (err) {
    console.warn(`[Dahua User Force Delete Error]:`, err.message);
    return false;
  }
}

app.delete("/api/dahua/person", requireAdmin, async (req, res) => {
  const { personId, hardDelete } = req.body || {};
  if (!personId) {
    return res.status(400).json({ error: "personId is required." });
  }
  try {
    // 1. Force delete user from Dahua physical device
    try {
      console.log(`[Dahua Person Force Delete] Requesting authenticated deletion of user ${personId} from physical Dahua device...`);
      await deleteDahuaUserOnDevice(personId);
      console.log(`[Dahua Person Force Delete] Successfully requested deletion of user ${personId} on physical Dahua device.`);
    } catch (dahuaErr) {
      console.warn(`[Dahua Person Force Delete] Physical device deletion warning for user ${personId}:`, dahuaErr.message);
    }

    // 2. Perform DB deletion (or archive if hardDelete is false)
    if (hardDelete) {
      await pool.query("DELETE FROM persons WHERE id = ?", [personId]);
    } else {
      await pool.query("UPDATE persons SET archived = 1, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?", [personId]);
    }
    clearAuthUserCache(personId);
    clearEligiblePersonsCache();

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(["/api/attendance/import", "/attendance/import", "/api/dahua/import", "/dahua/import"], requireAdminOrServiceToken, async (req, res) => {
  try {
    const rawRecords = Array.isArray(req.body?.records) ? req.body.records : [];
    if (!rawRecords.length) {
      return res.json({ count: 0, received: 0, message: "No attendance records were provided in payload." });
    }

    const settingsRow = await pool.query("SELECT * FROM settings ORDER BY id LIMIT 1");
    const settings = settingsRow[0]?.[0] || null;

    const formattedRecords = rawRecords.map((r) => ({
      person_id: String(r.person_id || r.UserID || r.userID || r.CardNo || "").trim(),
      name: r.name || r.CardName || r.Name || null,
      event: mapDahuaAttendanceEvent(r),
      attendance_state: firstValue(r, ["AttendanceState", "attendance_state", "attendanceState"]),
      point: r.point || r.AttendancePoint || r.Point || null,
      method: mapDahuaAttendanceMethod(r.method || r.Method),
      device_time: normalizeDahuaDeviceTime(r.device_time || r.CreateTime || r.Time),
    })).filter((r) => r.person_id && r.device_time);

    const payload = dedupeDahuaAttendanceByPersonDay(formattedRecords, settings);

    if (!payload.length) {
      return res.json({ count: 0, received: rawRecords.length, message: "No new attendance records were found after deduplication." });
    }

    const { insertedCount, insertedAttendance } = await syncDeduplicatedAttendanceToDb(payload, {
      logPrefix: "Import attendance",
    });

    if (insertedAttendance.length) {
      const payrollResult = await generatePayrollPeriodsFromAttendance(insertedAttendance);
      console.log(`[Payroll] Auto-generated after attendance import: created=${payrollResult.created}, updated=${payrollResult.updated}`);
    }

    return res.json({
      received: rawRecords.length,
      count: insertedCount,
      message: insertedCount ? `Successfully imported ${insertedCount} attendance scan(s).` : "No new attendance records were inserted (all existing)."
    });
  } catch (err) {
    console.error("Attendance import error:", err.message);
    return res.status(500).json({ error: `Attendance import failed: ${err.message}` });
  }
});

app.post("/api/dahua/sync-attendance", requireStaffAuth, async (req, res) => {
  try {
    const maxRecords = Math.max(Number(req.body?.limit || 50000), 5000);
    const lookbackDays = Number(req.body?.lookbackDays || process.env.DAHUA_SYNC_LOOKBACK_DAYS || 0);
    const startTimeSec =
      Number.isFinite(lookbackDays) && lookbackDays > 0
        ? Math.floor(Date.now() / 1000) - Math.floor(lookbackDays * 86400)
        : null;

    const records = await fetchDahuaAttendanceRecords({
      pageSize: 1024,
      maxRecords,
      startTimeSec,
    });

    const settingsRow = await pool.query("SELECT * FROM settings ORDER BY id LIMIT 1");
    const settings = settingsRow[0]?.[0] || null;

    const payload = dedupeDahuaAttendanceByPersonDay(
      records.map((record) => ({
        person_id: firstValue(record, ["UserID", "userID", "CardNo"]),
        name: firstValue(record, ["CardName", "Name", "name"]) || null,
        event: mapDahuaAttendanceEvent(record),
        attendance_state: firstValue(record, ["AttendanceState", "attendance_state", "attendanceState"]),
        point: firstValue(record, ["AttendancePoint", "Point", "point"]),
        method: mapDahuaAttendanceMethod(firstValue(record, ["Method", "method"])),
        device_time: normalizeDahuaDeviceTime(firstValue(record, ["CreateTime", "Time", "time"])),
      })),
      settings
    ).filter((record) => record.device_time && record.person_id);

    if (!payload.length) return res.json({ count: 0, message: "No attendance records were returned after deduplication." });

    const { insertedCount, insertedAttendance } = await syncDeduplicatedAttendanceToDb(payload, {
      logPrefix: "Dahua sync",
    });

    if (insertedAttendance.length) {
      const payrollResult = await generatePayrollPeriodsFromAttendance(insertedAttendance);
      console.log(`[Payroll] Auto-generated after Dahua sync: created=${payrollResult.created}, updated=${payrollResult.updated}`);
    }

    await recordDeviceSyncStatus({ type: 'attendance', success: true });

    return res.json({ count: insertedCount, fetched: records.length, message: insertedCount ? `Inserted ${insertedCount} deduplicated attendance scan(s).` : "No new attendance records were found after deduplication." });
  } catch (err) {
    console.error("Dahua attendance sync error:", err.message);
    await recordDeviceSyncStatus({ type: 'attendance', success: false, error: err.message });
    const connectorUrl = DAHUA_CONNECTOR_URL || "";
    const isPrivateIp = /192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|localhost|127\.0\.0\.1/.test(connectorUrl || DAHUA_DEVICE_IP);

    if (isPrivateIp && (err.message.includes("ECONNREFUSED") || err.message.includes("timed out") || err.message.includes("ENOTFOUND"))) {
      try {
        const [rows] = await pool.query("SELECT COUNT(*) as total FROM attendance");
        const totalCount = rows[0]?.total || 0;
        return res.json({
          count: 0,
          message: `Attendance is synced in the background via local sync agent. Currently storing ${totalCount} attendance records.`
        });
      } catch (dbErr) {
        return res.json({
          count: 0,
          message: "Attendance records refreshed. Local sync agent is active."
        });
      }
    }

    return res.status(502).json({ error: `Dahua attendance sync failed: ${err.message}` });
  }
});

// ==========================================
// DAHUA BIOMETRIC DEVICE MONITORING ROUTES
// ==========================================
app.get("/api/device/monitoring", requireAdmin, async (req, res) => {
  try {
    const [statusRows] = await pool.query("SELECT * FROM dahua_device_status WHERE id = 1 LIMIT 1");
    const statusData = statusRows?.[0] || {};

    const [personCountRows] = await pool.query("SELECT COUNT(*) as total FROM persons WHERE archived = 0 OR archived IS NULL");
    const personCount = personCountRows?.[0]?.total || 0;

    const [attendanceCountRows] = await pool.query("SELECT COUNT(*) as total FROM attendance WHERE archived = 0 OR archived IS NULL");
    const attendanceCount = attendanceCountRows?.[0]?.total || 0;

    const deviceName = statusData.device_name || process.env.DAHUA_DEVICE_NAME || "Multifactors Biometric Station";
    const model = statusData.model || "DHI-ASA3213GL-MW";
    const ipAddress = statusData.ip_address || DAHUA_DEVICE_IP;
    const port = Number(statusData.port || DAHUA_DEVICE_PORT || 80);

    const devices = [
      {
        id: "dahua-primary",
        name: deviceName,
        model: model,
        ipAddress: ipAddress,
        port: port,
        connectionStatus: statusData.connection_status || "Unknown",
        lastSuccessfulSync: statusData.last_successful_sync || null,
        lastFailedSync: statusData.last_failed_sync || null,
        lastFailedReason: statusData.last_failed_reason || null,
        lastAttendanceSync: statusData.last_attendance_sync || null,
        lastPersonSync: statusData.last_person_sync || null,
        numberOfPersons: Number(personCount),
        numberOfAttendanceRecords: Number(attendanceCount),
        streamOnline: streamState.status === "running",
        useLocalConnector: USE_LOCAL_CONNECTOR,
        updatedAt: statusData.updated_at || null,
      }
    ];

    return res.json({
      devices,
      summary: {
        totalDevices: devices.length,
        onlineDevices: devices.filter(d => d.connectionStatus === "Online").length,
        totalPersons: Number(personCount),
        totalAttendance: Number(attendanceCount),
      }
    });
  } catch (err) {
    console.error("Device monitoring query error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load device monitoring data." } });
  }
});

app.post("/api/device/test-connection", requireAdmin, async (req, res) => {
  const startTime = Date.now();
  try {
    let resultData = null;
    if (USE_LOCAL_CONNECTOR) {
      const resp = await requestDahuaViaConnector("GET", "/cgi-bin/magicBox.cgi?action=getSystemInfo");
      resultData = resp?.body || resp;
    } else {
      resultData = await requestDahuaWithDigest("/cgi-bin/magicBox.cgi?action=getSystemInfo");
    }

    const latencyMs = Date.now() - startTime;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

    let detectedModel = "DHI-ASA3213GL-MW";
    let detectedVersion = null;
    if (typeof resultData === "string") {
      const modelMatch = resultData.match(/appType=([^\r\n]+)/i) || resultData.match(/deviceType=([^\r\n]+)/i);
      if (modelMatch) detectedModel = modelMatch[1].trim();
      const verMatch = resultData.match(/version=([^\r\n]+)/i);
      if (verMatch) detectedVersion = verMatch[1].trim();
    }

    await pool.query(
      "UPDATE dahua_device_status SET connection_status = 'Online', model = ?, last_successful_sync = COALESCE(last_successful_sync, ?), last_failed_reason = NULL WHERE id = 1",
      [detectedModel, now]
    );

    return res.json({
      success: true,
      status: "Online",
      latencyMs,
      model: detectedModel,
      firmware: detectedVersion,
      message: `Connection established! Dahua terminal responded in ${latencyMs}ms.`
    });
  } catch (err) {
    const latencyMs = Date.now() - startTime;
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const isConnRefused = err.message.includes("ECONNREFUSED") || err.message.includes("timed out") || err.message.includes("ENOTFOUND");
    const status = isConnRefused ? "Offline" : "Error";

    await pool.query(
      "UPDATE dahua_device_status SET connection_status = ?, last_failed_sync = ?, last_failed_reason = ? WHERE id = 1",
      [status, now, err.message]
    ).catch(() => {});

    return res.json({
      success: false,
      status: status,
      latencyMs,
      message: `Connection test failed: ${err.message}`
    });
  }
});

app.get("/api/device/status", requireAdmin, async (req, res) => {
  try {
    const raw = await requestDahuaWithDigest("/cgi-bin/magicBox.cgi?action=getSystemInfo");
    return res.json({
      status: "online",
      online: true,
      deviceIp: DAHUA_DEVICE_IP,
      devicePort: DAHUA_DEVICE_PORT,
      systemInfo: raw,
    });
  } catch (err) {
    return res.json({
      status: "offline",
      online: false,
      deviceIp: DAHUA_DEVICE_IP,
      devicePort: DAHUA_DEVICE_PORT,
      error: err.message,
    });
  }
});

app.post("/api/payroll/rebuild", requireAdmin, async (req, res) => {
  try {
    const reset = Boolean(req.body?.reset);
    if (reset) {
      await pool.query("DELETE FROM payroll_periods");
    }

    const result = await generatePayrollPeriodsFromAttendance();
    return res.json({
      ok: true,
      reset,
      created: Number(result.created || 0),
      updated: Number(result.updated || 0),
      message: reset
        ? "Payroll periods were reset and rebuilt from attendance data."
        : "Payroll periods were rebuilt from attendance data.",
    });
  } catch (error) {
    console.error("[Payroll] Rebuild failed:", error.message);
    return res.status(500).json({
      ok: false,
      error: error.message || "Payroll rebuild failed.",
    });
  }
});

app.delete("/api/dahua/attendance", requireStaffAuth, async (req, res) => {
  const { personId, deviceTime, dbId } = req.body || {};
  if (!personId || !deviceTime) {
    return res.status(400).json({ error: "personId and deviceTime are required." });
  }
  try {
    const formattedLocalTime = normalizeDahuaDeviceTime(deviceTime);
    const targetTimestampSec = Math.floor(new Date(deviceTime).getTime() / 1000);
    
    // 1. Force delete from Dahua physical device
    try {
      const findMatchingRecord = (list) =>
        (list || []).find((r) => {
          const rRecNo = r.RecNo;
          if (!rRecNo) return false;

          const rPerson = firstValue(r, ["UserID", "userID", "CardNo"]);
          const rTimeRaw = firstValue(r, ["CreateTime", "Time", "time"]);
          if (!rTimeRaw) return false;

          // Check person match (if person ID is populated on record)
          if (rPerson && String(rPerson) !== String(personId)) {
            return false;
          }

          // Epoch timestamp comparison (robust against timezone/string formatting differences)
          const rSec = Number(rTimeRaw);
          if (!isNaN(rSec) && rSec > 1000000000) {
            if (Math.abs(rSec - targetTimestampSec) <= 3) return true;
          }

          // String local time comparison fallback
          const rNormalized = normalizeDahuaDeviceTime(rTimeRaw);
          if (rNormalized && formattedLocalTime && rNormalized === formattedLocalTime) {
            return true;
          }

          return false;
        });

      let records = [];
      if (Number.isFinite(targetTimestampSec) && targetTimestampSec > 1000000000) {
        records = await fetchDahuaAttendanceRecords({
          pageSize: 1024,
          startTimeSec: targetTimestampSec - 3600,
          endTimeSec: targetTimestampSec + 3600,
        });
      }
      let match = findMatchingRecord(records);
      if (!match) {
        records = await fetchDahuaAttendanceRecords({ pageSize: 1024 });
        match = findMatchingRecord(records);
      }

      if (match && match.RecNo) {
        console.log(`[Dahua Force Delete] Found matching record on physical device (RecNo: ${match.RecNo})`);
        const removeQuery = `/cgi-bin/recordUpdater.cgi?action=remove&name=AccessControlCardRec&recno=${match.RecNo}`;
        if (USE_LOCAL_CONNECTOR) {
          await requestDahuaGetViaConnector(removeQuery);
        } else {
          await requestDahuaWithDigest(removeQuery);
        }
        console.log(`[Dahua Force Delete] Successfully removed RecNo ${match.RecNo} from physical device.`);
      } else {
        console.warn(`[Dahua Force Delete] Could not find matching physical record on device for user=${personId}, time=${deviceTime}`);
      }
    } catch (dahuaErr) {
      console.warn("[Dahua Force Delete] Device deletion warning:", dahuaErr.message);
      // Do not throw here so local database delete still succeeds
    }

    // 2. Delete from local database (by dbId if provided, or by person_id & device_time)
    if (dbId) {
      await pool.query("DELETE FROM attendance WHERE id = ?", [dbId]);
    } else {
      await pool.query(
        "DELETE FROM attendance WHERE person_id = ? AND device_time = ?",
        [personId, formattedLocalTime || deviceTime]
      );
    }

    // Queue physical deletion for local-sync-agent
    try {
      await pool.query(
        "INSERT INTO dahua_pending_deletions (type, person_id, device_time) VALUES ('attendance', ?, ?)",
        [personId, formattedLocalTime || deviceTime]
      );
    } catch (e) {}
    
    res.json({ ok: true, message: "Attendance record deleted and queued for physical device removal." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/dahua/pending-deletions", requireAdminOrServiceToken, async (req, res) => {
  try {
    // Automatically purge any completed or old stale rows so the table stays clean
    await pool.query(
      "DELETE FROM dahua_pending_deletions WHERE status = 'completed' OR created_at < NOW() - INTERVAL 2 DAY"
    ).catch(() => {});
    
    const [rows] = await pool.query("SELECT * FROM dahua_pending_deletions WHERE status = 'pending' ORDER BY id ASC LIMIT 50");
    return res.json({ deletions: rows });
  } catch (err) {
    return res.json({ deletions: [] });
  }
});

app.post("/api/dahua/complete-deletion", requireAdminOrServiceToken, async (req, res) => {
  try {
    const { id } = req.body || {};
    if (id) {
      // Automatically delete the pending record once physical device removal is complete
      await pool.query("DELETE FROM dahua_pending_deletions WHERE id = ?", [id]);
    }
    // Also remove any other completed or old records
    await pool.query(
      "DELETE FROM dahua_pending_deletions WHERE status = 'completed' OR created_at < NOW() - INTERVAL 2 DAY"
    ).catch(() => {});

    return res.json({ ok: true, deleted: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Route to manually clear/truncate the dahua_pending_deletions queue if desired
app.delete("/api/dahua/pending-deletions/clear", requireAdminOrServiceToken, async (req, res) => {
  try {
    await pool.query("DELETE FROM dahua_pending_deletions");
    return res.json({ ok: true, message: "dahua_pending_deletions table cleared successfully." });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// ==========================================
// PAYROLL REGENERATION API ROUTE
// ==========================================
app.post("/api/payroll/regenerate", requireAdmin, async (req, res) => {
  try {
    const result = await generatePayrollPeriodsFromAttendance();
    res.json({ message: "Payroll regenerated successfully", ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Remove sensitive auth/session fields from persons responses before serializing JSON. */
function stripPasswordFromResponse(table, value) {
  if (table !== "persons" || !value) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripPasswordFromResponse(table, item));
  }
  if (typeof value === "object") {
    const copy = { ...value };
    delete copy.password;
    delete copy.token_version;
    return copy;
  }
  return value;
}

/** Ensure any password/token_version written to `persons` via /api/db/query is validated and bcrypt-hashed. */
async function sanitizePersonWritePayload(table, itemObj) {
  if (table !== "persons" || !itemObj) {
    return null;
  }
  delete itemObj.token_version;
  if (Object.prototype.hasOwnProperty.call(itemObj, "role") && itemObj.role !== undefined && itemObj.role !== null) {
    const cleanRole = String(itemObj.role).trim().toLowerCase();
    if (!["admin", "employee"].includes(cleanRole)) {
      return "Invalid person role. Allowed roles: admin, employee.";
    }
    itemObj.role = cleanRole;
  }
  if (!Object.prototype.hasOwnProperty.call(itemObj, "password")) {
    return null;
  }
  const raw = itemObj.password;
  if (raw === undefined || raw === "") {
    delete itemObj.password;
    return null;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    return "Password must be a string.";
  }
  if (!isBcryptHash(raw)) {
    const strengthError = validatePasswordStrength(raw);
    if (strengthError) return strengthError;
    itemObj.password = await hashPassword(raw);
  }
  return null;
}

// ==========================================
// GENERIC DATABASE QUERY API ROUTE (MySQL + RBAC)
// ==========================================
const TABLE_SCHEMA_COLUMNS = {
  persons: new Set([
    "id", "name", "department", "created_at", "descriptor", "daily_rate", "late_penalty",
    "phone_number", "address", "sex", "approved", "archived", "registration_photo",
    "sss", "pag_ibig", "philhealth", "cash_advance", "email", "password", "role",
    "night_shift_diff", "token_version", "card_no", "updated_at",
  ]),
  attendance: new Set([
    "id", "person_id", "name", "department", "event", "point", "method", "device_time",
    "attendance_work_date", "attendance_slot", "created_at", "status", "ot_status",
    "archived", "manually_edited", "photo", "notes",
  ]),
  department_rates: new Set([
    "department", "daily_rate", "late_penalty", "updated_at", "sss", "pag_ibig",
    "philhealth", "sss_employer", "pag_ibig_employer", "philhealth_employer",
    "cash_advance", "holiday_rate", "ot_rate", "regular_holiday_rate", "special_holiday_rate",
    "has_custom_workhours", "morning_start", "morning_end", "afternoon_start", "afternoon_end", "on_time_until",
  ]),
  settings: new Set([
    "id", "morning_start", "morning_end", "afternoon_start", "afternoon_end",
    "updated_at", "morning_grace_minutes", "afternoon_grace_minutes", "late_count_limit",
    "late_penalty", "payroll_period_days", "late_base_fee", "late_per_minute_fee",
    "late_tier_minor_fee", "late_tier_mid_fee", "late_tier_major_mode", "late_tier_major_fee",
  ]),
  holidays: new Set(["id", "department", "date", "type", "description", "month", "year", "created_at"]),
  cash_advances: new Set(["id", "person_id", "amount", "note", "created_at"]),
  payroll_periods: new Set([
    "id", "person_id", "period", "days_present", "daily_rate", "late_penalty", "late_count",
    "gross", "total_late_deduction", "total_deductions", "net", "waive_early_in",
    "waive_overtime", "released", "created_at", "updated_at",
  ]),
  payroll_activity_logs: new Set(["id", "person_name", "released_by", "action", "timestamp", "payroll_period_id", "person_id"]),
  payroll_released_history: new Set([
    "id", "payroll_period_id", "person_id", "person_name", "department", "period",
    "days_present", "daily_rate", "late_penalty", "late_count", "gross",
    "total_late_deduction", "total_deductions", "net", "waive_early_in", "waive_overtime",
    "detailed_attendance", "released", "action", "released_by", "released_at", "created_at", "updated_at",
  ]),
  expenses: new Set(["id", "person_id", "period", "item_name", "amount", "expense_date", "note", "created_at"]),
  thirteenth_month_payouts: new Set([
    "id", "person_id", "person_name", "department", "year", "cutoff_mode",
    "months_worked", "total_days_present", "total_basic_salary", "adjustment",
    "adjustment_note", "thirteenth_month_pay", "monthly_breakdown", "released",
    "released_by", "released_at", "created_at", "updated_at",
  ]),
};

const NEVER_READ_PERSON_COLUMNS = new Set(["password", "token_version"]);
const FACE_SCAN_ATTENDANCE_READ_COLUMNS = ["id", "person_id", "event", "device_time", "attendance_work_date", "attendance_slot", "status", "method"];
const FACE_SCAN_ATTENDANCE_READ_SET = new Set(FACE_SCAN_ATTENDANCE_READ_COLUMNS);
const FACE_SCAN_ALLOWED_METHODS = new Set(["field-site", "face-scan"]);
const MAX_PARTNER_PUNCHES_PER_TOKEN = 20;
const LIVE_FACE_SCAN_MAX_CLOCK_DRIFT_MS = 15 * 60 * 1000;
const SAFE_FILTER_OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in"]);

const faceTokenUsesMemory = new Map();

function stripForgedVerificationTags(rawNotes) {
  if (!rawNotes || typeof rawNotes !== "string") return "";
  return rawNotes
    .split("|")
    .map((part) =>
      part
        .replace(/(?:^|\s)verified by:\s*[^|\r\n]*/gi, " ")
        .replace(/\[offline-unverified[^\]]*\]/gi, " ")
        .replace(/\[face-verified[^\]]*\]/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean)
    .join(" | ");
}

function parseAttendanceTimestampMs(rawValue) {
  if (rawValue instanceof Date) return rawValue.getTime();
  const str = String(rawValue || "").trim();
  if (!str) return NaN;
  // Treat bare MySQL wall-clock datetime strings as Asia/Manila (+08:00)
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(str)) {
    return Date.parse(`${str.replace(" ", "T")}+08:00`);
  }
  return Date.parse(str);
}

/** Claim single use per (jti, targetPersonId) up to MAX_PARTNER_PUNCHES_PER_TOKEN. */
async function claimFaceTokenUse(tokenPayload, targetPersonId) {
  const jti = String(tokenPayload?.jti || "").trim();
  const verifierPid = String(tokenPayload?.pid || "").trim();
  const targetPid = String(targetPersonId || "").trim();
  if (!jti || !verifierPid || !targetPid) {
    return { ok: false, status: 400, message: "Invalid verification token claims or target person_id." };
  }

  // Prune expired in-memory entries opportunistically
  const now = Date.now();
  for (const [k, entry] of faceTokenUsesMemory.entries()) {
    if (entry.exp && now > entry.exp + 60 * 1000) {
      faceTokenUsesMemory.delete(k);
    }
  }

  const memEntry = faceTokenUsesMemory.get(jti) || { targets: new Set(), exp: Number(tokenPayload.exp || now + 5 * 60 * 1000) };
  if (memEntry.targets.has(targetPid)) {
    return { ok: false, status: 409, message: "Verification token already used for this employee. Please scan face again." };
  }
  if (memEntry.targets.size >= MAX_PARTNER_PUNCHES_PER_TOKEN) {
    return { ok: false, status: 429, message: "Verification token reached maximum team punch limit. Please scan face again." };
  }

  try {
    const [countRows] = await pool.query("SELECT COUNT(*) as total FROM face_token_uses WHERE jti = ?", [jti]);
    if (Number(countRows?.[0]?.total || 0) >= MAX_PARTNER_PUNCHES_PER_TOKEN) {
      return { ok: false, status: 429, message: "Verification token reached maximum team punch limit. Please scan face again." };
    }
    await pool.query(
      "INSERT INTO face_token_uses (jti, verifier_pid, target_person_id) VALUES (?, ?, ?)",
      [jti, verifierPid, targetPid]
    );
  } catch (dbErr) {
    if (dbErr && (dbErr.code === "ER_DUP_ENTRY" || dbErr.errno === 1062)) {
      return { ok: false, status: 409, message: "Verification token already used for this employee. Please scan face again." };
    }
    // If table doesn't exist yet (e.g. unit test mock pool without DDL), continue relying on in-memory replay map
    if (dbErr && dbErr.code !== "ER_NO_SUCH_TABLE" && !String(dbErr.message || "").includes("face_token_uses")) {
      throw dbErr;
    }
  }

  memEntry.targets.add(targetPid);
  faceTokenUsesMemory.set(jti, memEntry);
  return { ok: true };
}

/** Release a claimed face token use when the corresponding attendance INSERT fails. */
async function releaseFaceTokenUse(tokenPayload, targetPersonId) {
  const jti = String(tokenPayload?.jti || "").trim();
  const targetPid = String(targetPersonId || "").trim();
  if (!jti || !targetPid) return;

  const memEntry = faceTokenUsesMemory.get(jti);
  if (memEntry) {
    memEntry.targets.delete(targetPid);
    if (memEntry.targets.size === 0) {
      faceTokenUsesMemory.delete(jti);
    }
  }
  await pool.query(
    "DELETE FROM face_token_uses WHERE jti = ? AND target_person_id = ?",
    [jti, targetPid]
  ).catch(() => {});
}

function validateColumnList(table, rawCols, { readableOnly = false, allowedSet = null } = {}) {
  const schemaSet = TABLE_SCHEMA_COLUMNS[table];
  const validSet = allowedSet || schemaSet;
  const cols = rawCols.map((c) => String(c || "").trim()).filter(Boolean);
  for (const col of cols) {
    if (!schemaSet.has(col)) {
      return { ok: false, status: 400, message: `Column '${col}' does not exist on table '${table}'.` };
    }
    if (table === "persons" && readableOnly && NEVER_READ_PERSON_COLUMNS.has(col)) {
      return { ok: false, status: 403, message: `Column '${col}' cannot be queried.` };
    }
    if (allowedSet && !validSet.has(col)) {
      return { ok: false, status: 403, message: `Access denied for column '${col}' on table '${table}'.` };
    }
  }
  return { ok: true, cols };
}

function buildValidatedWhereClause(table, filters, params, allowedFilterSet = null) {
  if (!Array.isArray(filters) || filters.length === 0) return "";
  const schemaSet = TABLE_SCHEMA_COLUMNS[table];
  const clauses = [];

  for (const f of filters) {
    if (!f || typeof f !== "object" || !f.column || !f.op) {
      const err = new Error("Malformed filter entry.");
      err.statusCode = 400;
      throw err;
    }
    const colName = String(f.column).trim();
    const op = String(f.op).trim();
    if (!schemaSet.has(colName)) {
      const err = new Error(`Invalid filter column '${colName}' on table '${table}'.`);
      err.statusCode = 400;
      throw err;
    }
    if (table === "persons" && NEVER_READ_PERSON_COLUMNS.has(colName)) {
      const err = new Error(`Filtering on column '${colName}' is not permitted.`);
      err.statusCode = 403;
      throw err;
    }
    if (allowedFilterSet && !allowedFilterSet.has(colName)) {
      const err = new Error(`Filtering on column '${colName}' is not permitted for your role.`);
      err.statusCode = 403;
      throw err;
    }
    if (!SAFE_FILTER_OPS.has(op)) {
      const err = new Error(`Unsupported filter operator '${op}'.`);
      err.statusCode = 400;
      throw err;
    }

    const quotedCol = `\`${colName}\``;
    if (op === "eq") {
      clauses.push(`${quotedCol} = ?`);
      params.push(f.value);
    } else if (op === "neq") {
      clauses.push(`${quotedCol} != ?`);
      params.push(f.value);
    } else if (op === "gt") {
      clauses.push(`${quotedCol} > ?`);
      params.push(f.value);
    } else if (op === "gte") {
      clauses.push(`${quotedCol} >= ?`);
      params.push(f.value);
    } else if (op === "lt") {
      clauses.push(`${quotedCol} < ?`);
      params.push(f.value);
    } else if (op === "lte") {
      clauses.push(`${quotedCol} <= ?`);
      params.push(f.value);
    } else if (op === "like" || op === "ilike") {
      clauses.push(`${quotedCol} LIKE ?`);
      params.push(f.value);
    } else if (op === "is") {
      if (f.value === null) clauses.push(`${quotedCol} IS NULL`);
      else if (f.value === true) clauses.push(`${quotedCol} IS TRUE`);
      else if (f.value === false) clauses.push(`${quotedCol} IS FALSE`);
      else {
        clauses.push(`${quotedCol} = ?`);
        params.push(f.value);
      }
    } else if (op === "in") {
      if (!Array.isArray(f.value)) {
        const err = new Error(`Filter operator 'in' requires an array for '${colName}'.`);
        err.statusCode = 400;
        throw err;
      }
      if (f.value.length > 0) {
        clauses.push(`${quotedCol} IN (${f.value.map(() => "?").join(", ")})`);
        params.push(...f.value);
      } else {
        clauses.push("1=0");
      }
    }
  }

  return clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
}

app.post("/api/db/query", async (req, res) => {
  const { table, action, select, columns, filters = [], orders = [], limit, offset, data, payload, single, maybeSingle, count } = req.body || {};
  const selectArg = select !== undefined ? select : columns;
  const payloadData = payload !== undefined ? payload : data;

  const allowedTables = Object.keys(TABLE_SCHEMA_COLUMNS);
  if (!allowedTables.includes(table)) {
    return res.status(400).json({ error: { message: `Table '${table}' is not accessible.` } });
  }
  if (!["select", "insert", "update", "upsert", "delete"].includes(action)) {
    return res.status(400).json({ error: { message: `Unknown action: ${action}` } });
  }

  // Authenticate caller: Staff JWT takes precedence; otherwise allow strictly scoped /scan faceToken on attendance select/insert
  let principal = null;
  const bearerToken = extractBearerToken(req);
  if (bearerToken) {
    const resolved = await resolveStaffSession(req).catch((e) => ({ ok: false, status: 500, code: "AUTH_ERROR", error: e.message }));
    if (!resolved.ok) {
      return res.status(resolved.status).json({ error: { message: resolved.error, code: resolved.code } });
    }
    principal = { kind: "staff", user: resolved.user, role: resolved.user.role };
  } else {
    const faceHeaderToken = String(req.headers["x-face-token"] || req.body?.face_token || "").trim();
    const isScanAttendanceCandidate = table === "attendance" && (action === "select" || action === "insert");
    if (!isScanAttendanceCandidate) {
      return res.status(401).json({ error: { message: "Authentication required for this database operation.", code: "AUTH_REQUIRED" } });
    }
    if (action === "select") {
      if (!faceHeaderToken) {
        return res.status(401).json({ error: { message: "Face verification token or staff sign-in is required.", code: "AUTH_REQUIRED" } });
      }
      const verifiedFace = verifyFaceToken(faceHeaderToken);
      if (!verifiedFace.valid) {
        return res.status(401).json({ error: { message: `Invalid or expired face verification token: ${verifiedFace.error}`, code: "FACE_TOKEN_INVALID" } });
      }
      principal = { kind: "face", facePayload: verifiedFace.payload };
    } else {
      // action === "insert" on attendance without staff JWT: enforce per-item verification_token (or header fallback) inside INSERT block
      principal = { kind: "face", faceHeaderToken: faceHeaderToken || null };
    }
  }

  // Enforce role-based table & action authorization
  if (principal.kind === "staff" && principal.role !== "admin") {
    return res.status(403).json({ error: { message: "Administrator privileges required for database operations.", code: "FORBIDDEN" } });
  }

  try {
    if (table === "persons" && action !== "select") {
      clearEligiblePersonsCache();
      clearAuthUserCache();
    }

    // 1. SELECT
    if (action === "select") {
      let allowedSelectSet = null;
      let allowedFilterSet = null;
      let defaultSafeColumns = "*";

      if (principal.kind === "face") {
        allowedSelectSet = FACE_SCAN_ATTENDANCE_READ_SET;
        allowedFilterSet = FACE_SCAN_ATTENDANCE_READ_SET;
        defaultSafeColumns = FACE_SCAN_ATTENDANCE_READ_COLUMNS.map((c) => `\`${c}\``).join(", ");

        const hasPersonIdFilter = Array.isArray(filters) && filters.some((f) => {
          if (!f || f.column !== "person_id") return false;
          if (f.op === "eq" && f.value !== undefined && f.value !== null && String(f.value).trim() !== "") return true;
          if (f.op === "in" && Array.isArray(f.value) && f.value.length > 0 && f.value.length <= 25) return true;
          return false;
        });
        if (!hasPersonIdFilter) {
          return res.status(403).json({ error: { message: "Scanner reads require a scoped person_id filter.", code: "FORBIDDEN" } });
        }
      }

      let selectCols = defaultSafeColumns;
      if (selectArg && typeof selectArg === "string" && selectArg.trim() !== "*") {
        const rawCols = selectArg.split(",").map((c) => c.trim()).filter(Boolean);
        const colCheck = validateColumnList(table, rawCols, { readableOnly: true, allowedSet: allowedSelectSet });
        if (!colCheck.ok) {
          return res.status(colCheck.status).json({ error: { message: colCheck.message } });
        }
        selectCols = colCheck.cols.map((c) => `\`${c}\``).join(", ");
      }

      const params = [];
      const whereSql = buildValidatedWhereClause(table, filters, params, allowedFilterSet);
      let sql = `SELECT ${selectCols} FROM \`${table}\`${whereSql}`;

      if (Array.isArray(orders) && orders.length > 0) {
        const orderCols = orders.map((o) => String(o?.column || "").trim());
        const orderCheck = validateColumnList(table, orderCols, { readableOnly: true, allowedSet: allowedSelectSet });
        if (!orderCheck.ok) {
          return res.status(orderCheck.status).json({ error: { message: orderCheck.message } });
        }
        const orderClauses = orders.map((o) => `\`${String(o.column).trim()}\` ${o.ascending === false ? "DESC" : "ASC"}`);
        sql += ` ORDER BY ${orderClauses.join(", ")}`;
      }

      if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
        const safeLimit = Math.min(10000, Math.floor(limit));
        sql += ` LIMIT ${safeLimit}`;
        if (typeof offset === "number" && Number.isFinite(offset) && offset >= 0) {
          sql += ` OFFSET ${Math.floor(offset)}`;
        }
      }

      const [rows] = await pool.query(sql, params);

      const sanitizedRows = (rows || []).map((r) => {
        const copy = stripPasswordFromResponse(table, r);
        if (copy.descriptor && typeof copy.descriptor === "string") {
          try { copy.descriptor = JSON.parse(copy.descriptor); } catch (e) {}
        }
        if (copy.detailed_attendance && typeof copy.detailed_attendance === "string") {
          try { copy.detailed_attendance = JSON.parse(copy.detailed_attendance); } catch (e) {}
        }
        if (copy.monthly_breakdown && typeof copy.monthly_breakdown === "string") {
          try { copy.monthly_breakdown = JSON.parse(copy.monthly_breakdown); } catch (e) {}
        }
        return copy;
      });

      let totalCount = null;
      if (count === "exact") {
        const [cRows] = await pool.query(`SELECT COUNT(*) as total FROM \`${table}\`${whereSql}`, params);
        totalCount = cRows[0]?.total || 0;
      }

      if (single || maybeSingle) {
        return res.json({ data: sanitizedRows[0] || null, error: null, count: totalCount });
      }

      return res.json({ data: sanitizedRows, error: null, count: totalCount });
    }

    // 2. INSERT
    if (action === "insert") {
      const items = Array.isArray(payloadData) ? payloadData : [payloadData];
      if (items.length === 0) return res.json({ data: [], error: null });

      const preparedItems = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const itemObj = { ...item };

        // Auto-generate UUID if missing for tables using string UUIDs (like persons / thirteenth_month_payouts)
        if (!itemObj.id && (table === "persons" || table === "thirteenth_month_payouts")) {
          itemObj.id = crypto.randomUUID();
        }
        if (table === "thirteenth_month_payouts") {
          const yr = Number(itemObj.year);
          if (!Number.isInteger(yr) || yr < MIN_THIRTEENTH_MONTH_YEAR) {
            return res.status(400).json({
              error: {
                message: `13th month pay tracking starts in ${MIN_THIRTEENTH_MONTH_YEAR}. Year ${itemObj.year} is not allowed.`,
              },
            });
          }
          itemObj.year = yr;
        }

        const passwordError = await sanitizePersonWritePayload(table, itemObj);
        if (passwordError) {
          return res.status(400).json({ error: { message: passwordError } });
        }

        const candidateToken = itemObj.verification_token || principal.faceHeaderToken || null;
        if (principal.kind === "face") {
          // Strict enforcement for unauthenticated /scan attendance submissions
          if (!candidateToken) {
            return res.status(401).json({ error: { message: "Verification token is required to record field attendance." } });
          }
          const tokenRes = verifyFaceToken(candidateToken);
          if (!tokenRes.valid) {
            return res.status(401).json({ error: { message: "Invalid or expired verification token: " + tokenRes.error } });
          }
          if (!itemObj.person_id) {
            return res.status(400).json({ error: { message: "person_id is required." } });
          }
          const methodVal = String(itemObj.method || "field-site").trim().toLowerCase();
          if (!FACE_SCAN_ALLOWED_METHODS.has(methodVal)) {
            return res.status(403).json({ error: { message: `Attendance method '${itemObj.method}' is not permitted from scanner.` } });
          }
          itemObj.method = methodVal;
          itemObj.ot_status = "pending";
          itemObj.archived = 0;

          if (itemObj.device_time) {
            const tsMs = parseAttendanceTimestampMs(itemObj.device_time);
            if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > LIVE_FACE_SCAN_MAX_CLOCK_DRIFT_MS) {
              return res.status(400).json({ error: { message: "Attendance timestamp outside permitted clock drift window." } });
            }
          }

          delete itemObj.verification_token;
          const cleanUserNotes = stripForgedVerificationTags(itemObj.notes);
          const signerTag = String(itemObj.person_id) === String(tokenRes.payload.pid)
            ? `Verified by: ${tokenRes.payload.name} (ID ${tokenRes.payload.pid})`
            : `Verified by: ${tokenRes.payload.name} (ID ${tokenRes.payload.pid}) | Team punch`;
          itemObj.notes = cleanUserNotes ? `${signerTag} | ${cleanUserNotes}` : signerTag;
          itemObj.__faceTokenPayload = tokenRes.payload;
        } else if (table === "attendance" && candidateToken) {
          // Staff session with attached face verification token
          const tokenRes = verifyFaceToken(candidateToken);
          if (!tokenRes.valid) {
            return res.status(400).json({ error: { message: "Invalid or expired verification token: " + tokenRes.error } });
          }
          delete itemObj.verification_token;
          const verifiedTag = `Verified by: ${tokenRes.payload.name} (ID ${tokenRes.payload.pid})`;
          const cleanNotes = stripForgedVerificationTags(itemObj.notes);
          itemObj.notes = cleanNotes ? `${verifiedTag} | ${cleanNotes}` : verifiedTag;
        } else {
          delete itemObj.verification_token;
        }

        if (itemObj.descriptor && typeof itemObj.descriptor === "object") {
          itemObj.descriptor = JSON.stringify(itemObj.descriptor);
        }
        if (itemObj.detailed_attendance && typeof itemObj.detailed_attendance === "object") {
          itemObj.detailed_attendance = JSON.stringify(itemObj.detailed_attendance);
        }
        if (itemObj.monthly_breakdown && typeof itemObj.monthly_breakdown === "object") {
          itemObj.monthly_breakdown = JSON.stringify(itemObj.monthly_breakdown);
        }
        for (const k in itemObj) {
          if (k === "__faceTokenPayload") continue;
          if (itemObj[k] instanceof Date) {
            itemObj[k] = normalizeDahuaDeviceTime(itemObj[k]);
          }
        }
        if (table === "attendance" && itemObj.device_time) {
          itemObj.device_time = normalizeDahuaDeviceTime(itemObj.device_time);
        }

        const writeKeys = Object.keys(itemObj).filter((k) => k !== "__faceTokenPayload");
        const keyCheck = validateColumnList(table, writeKeys);
        if (!keyCheck.ok) {
          return res.status(keyCheck.status).json({ error: { message: keyCheck.message } });
        }

        preparedItems.push({ rawItem: item, itemObj });
      }

      const inserted = [];
      for (const { rawItem, itemObj } of preparedItems) {
        const faceTokenPayload = itemObj.__faceTokenPayload || null;
        delete itemObj.__faceTokenPayload;

        if (faceTokenPayload) {
          const claimRes = await claimFaceTokenUse(faceTokenPayload, itemObj.person_id);
          if (!claimRes.ok) {
            return res.status(claimRes.status).json({ error: { message: claimRes.message } });
          }
        }

        const keys = Object.keys(itemObj);
        const cols = keys.map((k) => `\`${k}\``).join(", ");
        const placeholders = keys.map(() => "?").join(", ");
        const values = keys.map((k) => itemObj[k]);

        let sql = `INSERT INTO \`${table}\` (${cols}) VALUES (${placeholders})`;
        if (table === "attendance" && principal.kind === "staff") {
          sql += ` ON DUPLICATE KEY UPDATE
            \`device_time\` = VALUES(\`device_time\`),
            \`event\` = VALUES(\`event\`),
            \`status\` = VALUES(\`status\`),
            \`ot_status\` = COALESCE(VALUES(\`ot_status\`), \`ot_status\`),
            \`method\` = COALESCE(VALUES(\`method\`), \`method\`),
            \`photo\` = COALESCE(VALUES(\`photo\`), \`photo\`),
            \`notes\` = COALESCE(VALUES(\`notes\`), \`notes\`),
            \`name\` = COALESCE(VALUES(\`name\`), \`name\`),
            \`department\` = COALESCE(VALUES(\`department\`), \`department\`)`;
        }

        let result;
        try {
          [result] = await pool.query(sql, values);
        } catch (insertErr) {
          if (faceTokenPayload) {
            await releaseFaceTokenUse(faceTokenPayload, itemObj.person_id);
          }
          throw insertErr;
        }
        inserted.push(stripPasswordFromResponse(table, { ...rawItem, id: result.insertId || itemObj.id }));
      }

      return res.json({ data: single ? inserted[0] : inserted, error: null });
    }

    // 3. UPDATE
    if (action === "update") {
      if (!Array.isArray(filters) || filters.length === 0) {
        return res.status(400).json({ error: { message: "Update requires at least one filter condition." } });
      }
      if (!payloadData || typeof payloadData !== "object") {
        return res.status(400).json({ error: { message: "Update payload object is required." } });
      }

      const itemObj = { ...payloadData };
      delete itemObj.id;

      if (table === "thirteenth_month_payouts" && itemObj.year !== undefined) {
        const yr = Number(itemObj.year);
        if (!Number.isInteger(yr) || yr < MIN_THIRTEENTH_MONTH_YEAR) {
          return res.status(400).json({
            error: {
              message: `13th month pay tracking starts in ${MIN_THIRTEENTH_MONTH_YEAR}. Year ${itemObj.year} is not allowed.`,
            },
          });
        }
        itemObj.year = yr;
      }

      const passwordError = await sanitizePersonWritePayload(table, itemObj);
      if (passwordError) {
        return res.status(400).json({ error: { message: passwordError } });
      }

      if (itemObj.descriptor && typeof itemObj.descriptor === "object") {
        itemObj.descriptor = JSON.stringify(itemObj.descriptor);
      }
      if (itemObj.detailed_attendance && typeof itemObj.detailed_attendance === "object") {
        itemObj.detailed_attendance = JSON.stringify(itemObj.detailed_attendance);
      }
      if (table === "attendance" && itemObj.device_time) {
        itemObj.device_time = normalizeDahuaDeviceTime(itemObj.device_time);
      }
      if (table === "attendance") {
        if (itemObj.manually_edited !== undefined) {
          itemObj.manually_edited = itemObj.manually_edited ? 1 : 0;
        } else if (principal.kind === "staff" && (itemObj.device_time !== undefined || itemObj.event !== undefined)) {
          itemObj.manually_edited = 1;
        }
      }

      const keys = Object.keys(itemObj).filter((k) => itemObj[k] !== undefined);
      if (keys.length === 0) {
        return res.json({ data: stripPasswordFromResponse(table, payloadData), error: null });
      }

      const keyCheck = validateColumnList(table, keys);
      if (!keyCheck.ok) {
        return res.status(keyCheck.status).json({ error: { message: keyCheck.message } });
      }

      const setClauses = keys.map((k) => `\`${k}\` = ?`).join(", ");
      const params = keys.map((k) => itemObj[k]);
      const whereSql = buildValidatedWhereClause(table, filters, params);
      if (!whereSql) {
        return res.status(400).json({ error: { message: "Update requires at least one valid filter." } });
      }

      const sql = `UPDATE \`${table}\` SET ${setClauses}${whereSql}`;

      try {
        await pool.query(sql, params);
      } catch (err) {
        if (table === "attendance" && (err.code === "ER_BAD_FIELD_ERROR" || String(err.message || "").includes("ot_status") || String(err.message || "").includes("manually_edited"))) {
          const msg = String(err.message || "");
          if (msg.includes("manually_edited")) {
            await pool.query("ALTER TABLE `attendance` ADD COLUMN `manually_edited` TINYINT(1) NOT NULL DEFAULT 0 AFTER `archived`").catch(() => {});
          }
          if (msg.includes("ot_status") || !msg.includes("manually_edited")) {
            await pool.query("ALTER TABLE `attendance` ADD COLUMN `ot_status` VARCHAR(20) NOT NULL DEFAULT 'pending' AFTER `status`").catch(() => {});
          }
          await pool.query(sql, params);
          return res.json({ data: stripPasswordFromResponse(table, payloadData), error: null });
        }
        if (table === "attendance" && (err.code === "ER_DUP_ENTRY" || err.errno === 1062)) {
          const idFilter = filters.find((f) => f && f.column === "id" && f.op === "eq");
          const idVal = idFilter ? idFilter.value : null;
          if (idVal) {
            const [rows] = await pool.query("SELECT * FROM `attendance` WHERE `id` = ?", [idVal]);
            if (rows.length > 0) {
              const combined = { ...rows[0], ...itemObj };
              const tStr = combined.device_time;
              if (tStr) {
                const workDate = getWorkDateFromDeviceTime(tStr, combined.event);
                const d = new Date(tStr);
                const mins = !isNaN(d.getTime()) ? d.getHours() * 60 + d.getMinutes() : -1;
                let slot = null;
                if (mins >= 0) {
                  if (mins < 3 * 60) {
                    slot = "afternoon_time_out";
                  } else if (combined.event === "time-in") slot = "morning_time_in";
                  else if (combined.event === "time-out") slot = "afternoon_time_out";
                }
                if (combined.person_id && workDate && slot) {
                  await pool.query(
                    "DELETE FROM `attendance` WHERE `person_id` = ? AND `attendance_work_date` = ? AND `attendance_slot` = ? AND `id` != ?",
                    [combined.person_id, workDate, slot, idVal]
                  );
                  await pool.query(sql, params);
                  return res.json({ data: stripPasswordFromResponse(table, payloadData), error: null });
                }
              }
            }
          }
        }
        throw err;
      }
      return res.json({ data: stripPasswordFromResponse(table, payloadData), error: null });
    }

    // 4. UPSERT
    if (action === "upsert") {
      const items = Array.isArray(payloadData) ? payloadData : [payloadData];
      const preparedUpserts = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const itemObj = { ...item };

        if (!itemObj.id && table === "thirteenth_month_payouts") {
          itemObj.id = crypto.randomUUID();
        }
        if (table === "thirteenth_month_payouts") {
          const yr = Number(itemObj.year);
          if (!Number.isInteger(yr) || yr < MIN_THIRTEENTH_MONTH_YEAR) {
            return res.status(400).json({
              error: {
                message: `13th month pay tracking starts in ${MIN_THIRTEENTH_MONTH_YEAR}. Year ${itemObj.year} is not allowed.`,
              },
            });
          }
          itemObj.year = yr;
        }

        const passwordError = await sanitizePersonWritePayload(table, itemObj);
        if (passwordError) {
          return res.status(400).json({ error: { message: passwordError } });
        }

        if (itemObj.descriptor && typeof itemObj.descriptor === "object") {
          itemObj.descriptor = JSON.stringify(itemObj.descriptor);
        }
        if (itemObj.detailed_attendance && typeof itemObj.detailed_attendance === "object") {
          itemObj.detailed_attendance = JSON.stringify(itemObj.detailed_attendance);
        }
        if (itemObj.monthly_breakdown && typeof itemObj.monthly_breakdown === "object") {
          itemObj.monthly_breakdown = JSON.stringify(itemObj.monthly_breakdown);
        }

        const upsertKeys = Object.keys(itemObj);
        const keyCheck = validateColumnList(table, upsertKeys);
        if (!keyCheck.ok) {
          return res.status(keyCheck.status).json({ error: { message: keyCheck.message } });
        }

        preparedUpserts.push(itemObj);
      }

      for (const itemObj of preparedUpserts) {
        const keys = Object.keys(itemObj);
        const cols = keys.map((k) => `\`${k}\``).join(", ");
        const placeholders = keys.map(() => "?").join(", ");
        const updateClauses = keys.map((colName) => {
          if (table === "persons" && (colName === "department" || colName === "daily_rate" || colName === "late_penalty")) {
            return `\`${colName}\` = COALESCE(NULLIF(VALUES(\`${colName}\`), ''), \`${colName}\`)`;
          }
          return `\`${colName}\` = VALUES(\`${colName}\`)`;
        }).join(", ");
        const values = keys.map((k) => itemObj[k]);

        await pool.query(
          `INSERT INTO \`${table}\` (${cols}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updateClauses}`,
          values
        );
      }
      return res.json({ data: stripPasswordFromResponse(table, payloadData), error: null });
    }

    // 5. DELETE
    if (action === "delete") {
      if (!Array.isArray(filters) || filters.length === 0) {
        return res.status(400).json({ error: { message: "Delete requires at least one filter condition." } });
      }
      const params = [];
      const whereSql = buildValidatedWhereClause(table, filters, params);
      if (!whereSql) {
        return res.status(400).json({ error: { message: "Delete requires at least one valid filter." } });
      }

      const sql = `DELETE FROM \`${table}\`${whereSql}`;
      await pool.query(sql, params);
      return res.json({ data: null, error: null });
    }

    return res.status(400).json({ error: { message: `Unknown action: ${action}` } });
  } catch (err) {
    if (err && err.statusCode) {
      return res.status(err.statusCode).json({ error: { message: err.message } });
    }
    console.error("DB Query error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Database query failed" } });
  }
});

// ==========================================
// STREAMING SETTINGS
// ==========================================
function clearHlsArtifacts() {
  try {
    for (const fileName of fs.readdirSync(hlsDir)) {
      if (fileName.endsWith(".m3u8") || fileName.endsWith(".ts")) fs.rmSync(path.join(hlsDir, fileName), { force: true });
    }
  } catch (e) {}
}

function startFfmpeg() {
  if (!ffmpeg || !RTSP_URL) return null;
  if (ffmpegCommand) return ffmpegCommand;
  try {
    clearHlsArtifacts();
    streamState.status = "starting";
    const command = ffmpeg(RTSP_URL)
      .inputOptions(["-rtsp_transport", "tcp", "-fflags", "nobuffer", "-analyzeduration", "0", "-probesize", "32", "-flags", "low_delay"])
      .addOptions(["-an", "-preset", "ultrafast", "-tune", "zerolatency", "-g", "10", "-keyint_min", "10", "-sc_threshold", "0", "-f", "hls", "-hls_time", "0.5", "-hls_list_size", "2", "-hls_flags", "delete_segments+omit_endlist+independent_segments+program_date_time", "-muxdelay", "0", "-muxpreload", "0"])
      .output(path.join(hlsDir, "index.m3u8"))
      .on("start", () => {
        ffmpegCommand = command;
        streamState.status = "running";
      })
      .on("error", (err) => {
        ffmpegCommand = null;
        streamState.status = "error";
        streamState.lastError = err.message;
      })
      .on("end", () => {
        ffmpegCommand = null;
        streamState.status = "ended";
      })
      .run();
    ffmpegCommand = command;
    return command;
  } catch (e) {
    console.error("Cannot start ffmpeg:", e.message);
    streamState.status = "error";
    streamState.lastError = e.message;
  }
}

// Disabled 24/7 background RTSP camera video streaming by default to prevent cPanel bandwidth exhaustion (5GB+).
// Physical Dahua device operates standalone and syncs attendance data via lightweight API calls.
try {
  clearHlsArtifacts();
  if (RTSP_URL && process.env.ENABLE_LIVE_STREAM === "true") {
    startFfmpeg();
  }
} catch (e) {
  console.warn("Skipping ffmpeg on startup:", e.message);
}

function isPrivateLanTarget(rawTarget) {
  const val = String(rawTarget || "").trim();
  if (!val) return false;
  let host = val;
  try {
    if (/^https?:\/\//i.test(val)) {
      host = new URL(val).hostname;
    }
  } catch (e) {}
  return /^(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/i.test(host);
}

// Background auto sync for attendance if configured (skip unreachable private LAN targets in production)
if (AUTO_SYNC_ATTENDANCE_MINUTES > 0 && process.env.SKIP_SERVER_LISTEN !== "1") {
  const autoSyncTarget = USE_LOCAL_CONNECTOR ? DAHUA_CONNECTOR_URL : DAHUA_DEVICE_IP;
  const skipPrivateAutoSyncInProd =
    isProductionEnv() &&
    String(process.env.ALLOW_PRIVATE_AUTO_SYNC || "").toLowerCase() !== "true" &&
    isPrivateLanTarget(autoSyncTarget);

  if (skipPrivateAutoSyncInProd) {
    console.log(`[Dahua Auto-Sync] Skipped server-side polling in production for private LAN target (${autoSyncTarget}); local sync agent pushes records instead.`);
  } else {
    setInterval(async () => {
      try {
        const lookbackDays = Number(process.env.DAHUA_SYNC_LOOKBACK_DAYS || 0);
        const startTimeSec =
          Number.isFinite(lookbackDays) && lookbackDays > 0
            ? Math.floor(Date.now() / 1000) - Math.floor(lookbackDays * 86400)
            : null;
        const records = await fetchDahuaAttendanceRecords({
          pageSize: 1024,
          maxRecords: 50000,
          startTimeSec,
        });

        const settingsRow = await pool.query("SELECT * FROM settings ORDER BY id LIMIT 1");
        const settings = settingsRow[0]?.[0] || null;
        const deduplicated = dedupeDahuaAttendanceByPersonDay(
          records.map((record) => ({
            person_id: firstValue(record, ["UserID", "userID", "CardNo"]),
            name: firstValue(record, ["CardName", "Name", "name"]) || null,
            event: mapDahuaAttendanceEvent(record),
            attendance_state: firstValue(record, ["AttendanceState", "attendance_state", "attendanceState"]),
            point: firstValue(record, ["AttendancePoint", "Point", "point"]),
            method: mapDahuaAttendanceMethod(firstValue(record, ["Method", "method"])),
            device_time: normalizeDahuaDeviceTime(firstValue(record, ["CreateTime", "Time", "time"])),
          })),
          settings
        );

        await syncDeduplicatedAttendanceToDb(deduplicated, {
          logPrefix: "Dahua Auto-Sync",
        });
      } catch (e) {}
    }, AUTO_SYNC_ATTENDANCE_MINUTES * 60 * 1000);
  }
}

app.use("/hls", express.static(hlsDir, {
  setHeaders: (res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  },
}));

app.get("/health/stream", (req, res) => res.json({ ...streamState }));
app.get("/health", (req, res) => res.json({ status: "ok" }));


// ==========================================
// FACE VERIFICATION & SECURITY TOKEN SERVICE
// ==========================================
const FACE_VERIFY_THRESHOLD = Number(process.env.FACE_VERIFY_THRESHOLD || 0.38);
const FACE_MARGIN_THRESHOLD = 0.012;

function signFaceToken(payload) {
  const secret = getFaceTokenSecret();
  if (!secret) {
    throw new Error("FACE_TOKEN_SECRET is required in production.");
  }
  const normalizedPayload = { typ: "face-scan", ...payload };
  const body = Buffer.from(JSON.stringify(normalizedPayload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyFaceToken(token) {
  const secret = getFaceTokenSecret();
  if (!secret) {
    return { valid: false, error: "Server face verification secret is not configured." };
  }
  if (!token || typeof token !== "string" || !token.includes(".")) {
    return { valid: false, error: "Malformed token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) return { valid: false, error: "Invalid token format" };
  const [bodyB64, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", secret).update(bodyB64).digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, error: "Invalid signature" };
  }

  try {
    const payload = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf-8"));
    if (!payload || (payload.typ && payload.typ !== "face-scan") || !payload.pid || !payload.jti) {
      return { valid: false, error: "Invalid face token claims" };
    }
    const now = Date.now();
    if (!payload.exp || now > Number(payload.exp)) {
      return { valid: false, error: "Token expired" };
    }
    return { valid: true, payload };
  } catch (e) {
    return { valid: false, error: "Corrupted payload" };
  }
}

// In-memory cache for eligible persons
let eligiblePersonsCache = null;
let eligiblePersonsCacheTime = 0;
const CACHE_TTL_MS = 60 * 1000;

function clearEligiblePersonsCache() {
  eligiblePersonsCache = null;
  eligiblePersonsCacheTime = 0;
}

function isSystemAdminAccount(person) {
  if (!person) return false;
  const id = String(person.id || "").trim().toUpperCase();
  const name = String(person.name || "").trim().toLowerCase();
  return id === "ADMIN-001" || name === "multifactors admin";
}

async function getEligiblePersons() {
  const now = Date.now();
  if (eligiblePersonsCache && (now - eligiblePersonsCacheTime < CACHE_TTL_MS)) {
    return eligiblePersonsCache;
  }
  const [rows] = await pool.query(
    "SELECT id, name, department, descriptor FROM persons WHERE (archived = 0 OR archived IS NULL) AND descriptor IS NOT NULL"
  );
  const persons = [];
  for (const r of rows) {
    if (isSystemAdminAccount(r)) continue;
    try {
      let desc = r.descriptor;
      if (typeof desc === "string") desc = JSON.parse(desc);
      if (Array.isArray(desc) && desc.length === 128) {
        let sum = 0;
        for (let i = 0; i < 128; i++) sum += desc[i] * desc[i];
        const norm = Math.sqrt(sum) || 1.0;
        const normDesc = new Float32Array(128);
        for (let i = 0; i < 128; i++) normDesc[i] = desc[i] / norm;

        persons.push({
          id: String(r.id),
          name: r.name,
          department: r.department,
          descriptor: normDesc,
        });
      }
    } catch (e) {}
  }
  eligiblePersonsCache = persons;
  eligiblePersonsCacheTime = now;
  return persons;
}

const verifyRateLimits = new Map();
function checkVerifyRateLimit(ip) {
  const now = Date.now();
  pruneRateLimitMap(verifyRateLimits, now);
  const entry = verifyRateLimits.get(ip) || { count: 0, resetTime: now + 60000 };
  if (now > entry.resetTime) {
    entry.count = 1;
    entry.resetTime = now + 60000;
  } else {
    entry.count += 1;
  }
  verifyRateLimits.set(ip, entry);
  return entry.count <= 60;
}

function calcEuclideanDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < 128; i++) {
    const diff = a[i] - b[i];
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

// GET /api/face/scan-context
// Minimal non-PII bootstrap for the passwordless /scan attendance page (no emails, phones, salaries, or passwords).
app.get("/api/face/scan-context", async (req, res) => {
  try {
    const [personRows] = await pool.query(
      "SELECT id, name, department FROM persons WHERE archived = 0 OR archived IS NULL ORDER BY name ASC"
    );
    const visiblePersons = (personRows || []).filter((p) => !isSystemAdminAccount(p));
    const [settingsRows] = await pool.query(
      "SELECT id, morning_start, morning_end, afternoon_start, afternoon_end, morning_grace_minutes, afternoon_grace_minutes, late_count_limit, payroll_period_days FROM settings ORDER BY id ASC LIMIT 1"
    );
    return res.json({
      success: true,
      persons: visiblePersons,
      settings: settingsRows?.[0] || null,
    });
  } catch (err) {
    console.error("[Scan Context Error]:", err.message);
    return res.status(500).json({ success: false, error: err.message || "Failed to load scanner context." });
  }
});

// GET /api/face/persons-offline
// Returns all active Dahua persons with pre-normalized 128-d face descriptors for offline PWA caching
app.get("/api/face/persons-offline", async (req, res) => {
  try {
    const persons = await getEligiblePersons();
    const data = persons.map((p) => ({
      id: String(p.id),
      name: p.name,
      department: p.department,
      descriptor: Array.from(p.descriptor),
    }));
    return res.json({ success: true, count: data.length, persons: data });
  } catch (err) {
    console.error("[Persons Offline Cache Error]:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/face/verify
app.post("/api/face/verify", async (req, res) => {
  try {
    const clientIp = req.ip || req.connection?.remoteAddress || "unknown";
    if (!checkVerifyRateLimit(clientIp)) {
      return res.status(429).json({ matched: false, error: "Too many verification attempts. Please wait a minute." });
    }

    if (!getFaceTokenSecret()) {
      return res.status(503).json({ matched: false, error: "Server face verification secret is not configured." });
    }

    const { descriptor, purpose } = req.body || {};
    if (!Array.isArray(descriptor) || descriptor.length !== 128 || !descriptor.every(n => typeof n === "number" && isFinite(n))) {
      return res.status(400).json({ matched: false, error: "Invalid face descriptor: must be array of 128 numbers" });
    }
    const normalizedPurpose = String(purpose || "scan").trim().toLowerCase() === "leave" ? "leave" : "scan";

    let sum = 0;
    for (let i = 0; i < 128; i++) sum += descriptor[i] * descriptor[i];
    const norm = Math.sqrt(sum) || 1.0;
    const inputDesc = new Float32Array(128);
    for (let i = 0; i < 128; i++) inputDesc[i] = descriptor[i] / norm;

    const persons = await getEligiblePersons();
    if (persons.length === 0) {
      return res.json({ matched: false, error: "No registered persons with face data found. Contact admin." });
    }

    let bestDist = Infinity;
    let secondBestDist = Infinity;
    let bestPerson = null;

    for (const p of persons) {
      const dist = calcEuclideanDistance(inputDesc, p.descriptor);
      if (dist < bestDist) {
        secondBestDist = bestDist;
        bestDist = dist;
        bestPerson = p;
      } else if (dist < secondBestDist) {
        secondBestDist = dist;
      }
    }

    console.log(`[Face Verify] IP: ${clientIp}, Candidate: ${bestPerson?.name} (${bestPerson?.id}), Dist: ${bestDist.toFixed(4)}, 2nd: ${secondBestDist.toFixed(4)}, Threshold: ${FACE_VERIFY_THRESHOLD}`);

    // Direct high-confidence match if bestDist <= 0.32 (natural selfie variance from Dahua photo).
    // If bestDist is between 0.32 and FACE_VERIFY_THRESHOLD (0.38), require a distinct gap (>= FACE_MARGIN_THRESHOLD) from the second best candidate.
    const isMatched = bestPerson && (
      (bestDist <= 0.32) ||
      (bestDist <= FACE_VERIFY_THRESHOLD && (secondBestDist - bestDist >= FACE_MARGIN_THRESHOLD))
    );

    if (isMatched) {
      const iat = Date.now();
      const scanTtlSec = Math.max(60, Number(process.env.FACE_TOKEN_TTL_SECONDS || 300) || 300);
      const leaveTtlSec = Math.max(60, Number(process.env.LEAVE_FACE_TOKEN_TTL_SECONDS || 1800) || 1800);
      const ttlSeconds = normalizedPurpose === "leave" ? leaveTtlSec : scanTtlSec;
      const exp = iat + ttlSeconds * 1000;
      const tokenPayload = {
        typ: "face-scan",
        purpose: normalizedPurpose,
        pid: bestPerson.id,
        name: bestPerson.name,
        department: bestPerson.department,
        iat,
        exp,
        jti: crypto.randomUUID(),
      };
      const token = signFaceToken(tokenPayload);

      return res.json({
        matched: true,
        person: {
          id: bestPerson.id,
          name: bestPerson.name,
          department: bestPerson.department,
        },
        token,
        expiresAt: exp,
        ttlSeconds,
        distance: Number(bestDist.toFixed(4)),
      });
    }

    return res.json({
      matched: false,
      error: "Face not recognized. Please retry.",
      distance: Number(bestDist.toFixed(4)),
    });
  } catch (err) {
    console.error("[Face Verify Error]:", err);
    return res.status(500).json({ matched: false, error: "Internal server error: " + err.message });
  }
});

// POST /api/face/offline-sync
// Quarantine-tagged ingestion path for IndexedDB offline queue punches when the field user has no active staff JWT or unexpired faceToken.
app.post("/api/face/offline-sync", async (req, res) => {
  try {
    const clientIp = req.ip || req.connection?.remoteAddress || "unknown";
    if (!checkVerifyRateLimit(clientIp)) {
      return res.status(429).json({ error: { message: "Too many offline sync requests. Please wait a minute." } });
    }

    let staffUser = null;
    if (extractBearerToken(req)) {
      const resolved = await resolveStaffSession(req);
      if (!resolved.ok) {
        return res.status(resolved.status).json({ error: { message: resolved.error, code: resolved.code } });
      }
      staffUser = resolved.user;
    }

    const rawItems = Array.isArray(req.body?.items)
      ? req.body.items
      : (req.body && typeof req.body === "object" && req.body.person_id ? [req.body] : []);
    if (rawItems.length === 0) {
      return res.json({ synced: 0, results: [] });
    }
    if (rawItems.length > 50) {
      return res.status(400).json({ error: { message: "Offline sync batch exceeds maximum of 50 items per request." } });
    }

    const OFFLINE_UNVERIFIED_TAG = "[OFFLINE-UNVERIFIED - Pending Review]";
    const results = [];
    let syncedCount = 0;

    for (const item of rawItems) {
      const personId = String(item?.person_id || "").trim();
      const event = String(item?.event || "").trim();
      const photo = typeof item?.photo === "string" ? item.photo.trim() : "";

      if (!personId || !["time-in", "time-out"].includes(event)) {
        results.push({ id: item?.id || null, status: "rejected", reason: "invalid_person_or_event" });
        continue;
      }
      if (!staffUser && (!photo || !photo.startsWith("data:image/"))) {
        results.push({ id: item?.id || null, status: "rejected", reason: "photo_proof_required" });
        continue;
      }

      const rawTs = parseAttendanceTimestampMs(item?.device_time);
      const nowMs = Date.now();
      const MAX_OFFLINE_AGE_MS = 60 * 24 * 60 * 60 * 1000;
      if (!Number.isFinite(rawTs) || rawTs > nowMs + 15 * 60 * 1000 || rawTs < nowMs - MAX_OFFLINE_AGE_MS) {
        results.push({ id: item?.id || null, status: "rejected", reason: "invalid_device_time" });
        continue;
      }

      const [personRows] = await pool.query(
        "SELECT id, name, department, archived FROM persons WHERE id = ? LIMIT 1",
        [personId]
      );
      const personRow = personRows?.[0];
      if (!personRow || personRow.archived === 1 || personRow.archived === true) {
        results.push({ id: item?.id || null, status: "rejected", reason: "person_not_active" });
        continue;
      }

      const formattedTime = normalizeDahuaDeviceTime(item.device_time);
      const workDate = getWorkDateFromDeviceTime(formattedTime, event);
      const [existingRows] = await pool.query(
        "SELECT id, event, device_time FROM attendance WHERE person_id = ? AND (attendance_work_date = ? OR device_time LIKE ?)",
        [personId, workDate, `${workDate}%`]
      );
      const isDup = (existingRows || []).some((r) => {
        if (r.event !== event) return false;
        const rTs = parseAttendanceTimestampMs(r.device_time);
        return Number.isFinite(rTs) && Math.abs(rTs - rawTs) < 30 * 1000;
      }) || (existingRows || []).some((r) => r.event === event);

      if (isDup) {
        results.push({ id: item?.id || null, status: "dropped_duplicate", reason: "server_existing_event" });
        continue;
      }

      const cleanUserNotes = stripForgedVerificationTags(item?.notes);
      const tag = staffUser
        ? `Offline Synced by Staff: ${staffUser.name} (${staffUser.role})`
        : OFFLINE_UNVERIFIED_TAG;
      const finalNotes = cleanUserNotes ? `${tag} | ${cleanUserNotes}` : tag;

      try {
        await pool.query(
          "INSERT INTO attendance (person_id, name, department, event, point, method, device_time, status, ot_status, archived, photo, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)",
          [
            personRow.id,
            personRow.name,
            personRow.department,
            event,
            item?.point || null,
            "field-site",
            formattedTime,
            item?.status || null,
            photo || null,
            finalNotes,
          ]
        );
        syncedCount += 1;
        results.push({ id: item?.id || null, status: "synced", unverified: !staffUser });
      } catch (insErr) {
        if (insErr && (insErr.code === "ER_DUP_ENTRY" || insErr.errno === 1062)) {
          results.push({ id: item?.id || null, status: "dropped_duplicate", reason: "server_slot_conflict" });
        } else {
          results.push({ id: item?.id || null, status: "error", reason: insErr.message });
        }
      }
    }

    return res.json({ success: true, synced: syncedCount, results });
  } catch (err) {
    console.error("[Offline Sync Error]:", err.message);
    return res.status(500).json({ error: { message: err.message || "Offline sync failed." } });
  }
});

// ==========================================
// AUTOMATED STORAGE MAINTENANCE & PHOTO PRUNING
// ==========================================
const PHOTO_RETENTION_DAYS = Number(process.env.PHOTO_RETENTION_DAYS || 60);

async function pruneOldAttendancePhotos(days = PHOTO_RETENTION_DAYS) {
  try {
    const daysNum = Math.max(1, Number(days) || 60);
    const sql = `
      UPDATE attendance 
      SET photo = NULL 
      WHERE photo IS NOT NULL 
        AND device_time < DATE_SUB(NOW(), INTERVAL ? DAY)
    `;
    const [result] = await pool.query(sql, [daysNum]);
    if (result && result.affectedRows > 0) {
      console.log(`[Storage Optimization] Pruned photos from ${result.affectedRows} attendance records older than ${daysNum} days.`);
    }
    return { success: true, prunedCount: result.affectedRows, days: daysNum };
  } catch (err) {
    console.error("[Storage Optimization] Failed to prune old attendance photos:", err.message);
    return { success: false, error: err.message };
  }
}

// Storage stats endpoint for dashboard monitoring (Admin only)
app.get("/api/maintenance/storage-stats", requireAdmin, async (req, res) => {
  try {
    const [[totalRecords]] = await pool.query("SELECT COUNT(*) AS total FROM attendance");
    const [[recordsWithPhoto]] = await pool.query("SELECT COUNT(*) AS with_photo FROM attendance WHERE photo IS NOT NULL");
    const [[oldPhotosCount]] = await pool.query(
      "SELECT COUNT(*) AS old_photos FROM attendance WHERE photo IS NOT NULL AND device_time < DATE_SUB(NOW(), INTERVAL ? DAY)",
      [PHOTO_RETENTION_DAYS]
    );

    return res.json({
      totalAttendanceRecords: totalRecords?.total || 0,
      recordsWithPhotos: recordsWithPhoto?.with_photo || 0,
      photosOlderThanRetention: oldPhotosCount?.old_photos || 0,
      retentionDaysConfigured: PHOTO_RETENTION_DAYS,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Maintenance endpoint: Prune attendance photos older than N days (Admin only)
app.post("/api/maintenance/prune-photos", requireAdmin, async (req, res) => {
  try {
    const days = req.body?.days || req.query?.days || PHOTO_RETENTION_DAYS;
    const result = await pruneOldAttendancePhotos(days);
    if (!result.success) {
      return res.status(500).json({ error: result.error });
    }
    return res.json({
      message: `Pruned photos from ${result.prunedCount} attendance records older than ${result.days} days.`,
      prunedCount: result.prunedCount,
      days: result.days,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Maintenance endpoint: Optimize MySQL tables to reclaim freed disk space (Admin only)
app.post("/api/maintenance/optimize-tables", requireAdmin, async (req, res) => {
  try {
    const [attResult] = await pool.query("OPTIMIZE TABLE attendance");
    const [perResult] = await pool.query("OPTIMIZE TABLE persons");
    return res.json({
      message: "Tables optimized successfully.",
      attendance: attResult,
      persons: perResult,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// PAGINATED ATTENDANCE & FIELD ATTENDANCE API (Lazy Loading)
// ==========================================
const ATTENDANCE_EXPORT_MAX_ROWS = 50000;
const FIELD_DAY_CARDS_MAX_DATES = 10;

function parseClockMinutesServer(hhmm) {
  if (!hhmm || typeof hhmm !== "string") return 0;
  const parts = hhmm.split(":").map(Number);
  return ((parts[0] || 0) * 60) + (parts[1] || 0);
}

function extractWallClockHHMMServer(deviceTime) {
  if (!deviceTime) return null;
  const str = String(deviceTime).trim();
  const match = str.match(/^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/);
  if (match) {
    return `${match[1]}:${match[2]}`;
  }
  const dt = new Date(deviceTime);
  if (Number.isNaN(dt.getTime())) return null;
  return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
}

function extractDateKeyServer(deviceTime) {
  if (!deviceTime) return "unknown";
  const str = String(deviceTime).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const dt = new Date(deviceTime);
  if (Number.isNaN(dt.getTime())) return "unknown";
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function shiftDateKeyServer(dateKey, deltaDays) {
  const parts = String(dateKey || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return "";
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getServerTodayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function computeAttendanceStatusServer(record, settings = {}, departmentRates = []) {
  if (
    String(record?.event || "").trim().toLowerCase() === "leave" ||
    String(record?.method || "").trim().toLowerCase() === "leave-form" ||
    String(record?.status || "").trim().toLowerCase() === "submitted a leave form."
  ) {
    return "submitted a leave form.";
  }

  const hhmm = extractWallClockHHMMServer(record?.device_time);
  if (!hhmm) return record?.status || "present";

  const deptNorm = String(record?.department || "").trim().toLowerCase();
  const deptRate = Array.isArray(departmentRates)
    ? departmentRates.find((d) => String(d.department || "").trim().toLowerCase() === deptNorm)
    : null;
  const isUtility = deptNorm === "utility";

  const effectiveMorningStart = deptRate?.has_custom_workhours && deptRate.morning_start
    ? String(deptRate.morning_start).slice(0, 5)
    : (isUtility ? "07:00" : String(settings?.morning_start || "08:00").slice(0, 5));

  const effectiveOnTimeUntil = deptRate?.has_custom_workhours && deptRate.on_time_until
    ? String(deptRate.on_time_until).slice(0, 5)
    : (isUtility ? "08:00" : (settings?.on_time_until ? String(settings.on_time_until).slice(0, 5) : null));

  const effectiveAfternoonEnd = deptRate?.has_custom_workhours && deptRate.afternoon_end
    ? String(deptRate.afternoon_end).slice(0, 5)
    : (isUtility ? "17:00" : String(settings?.afternoon_end || "17:00").slice(0, 5));

  if (!settings || Object.keys(settings).length === 0) {
    if (record?.status && record.status !== "on-time" && record.status !== "present") {
      return record.status;
    }
    return record?.status || "present";
  }

  const nowMinutes = parseClockMinutesServer(hhmm);
  const morningStart = parseClockMinutesServer(effectiveMorningStart);
  const morningEnd = parseClockMinutesServer(String(settings.morning_end || "11:59").slice(0, 5));
  const afternoonEnd = parseClockMinutesServer(effectiveAfternoonEnd);
  const morningGrace = Number.isFinite(Number(settings.morning_grace_minutes))
    ? Number(settings.morning_grace_minutes)
    : 0;
  const afternoonGrace = Number.isFinite(Number(settings.afternoon_grace_minutes))
    ? Number(settings.afternoon_grace_minutes)
    : 0;
  const onTimeUntil = effectiveOnTimeUntil ? parseClockMinutesServer(effectiveOnTimeUntil) : null;

  if (nowMinutes < 3 * 60) {
    return "overtime";
  }

  if (String(record?.event || "").toLowerCase() === "time-in" && nowMinutes > morningEnd) {
    const effectiveAfternoonStart = deptRate?.has_custom_workhours && deptRate.afternoon_start
      ? String(deptRate.afternoon_start).slice(0, 5)
      : String(settings?.afternoon_start || "13:00").slice(0, 5);
    const afternoonStart = parseClockMinutesServer(effectiveAfternoonStart);
    return nowMinutes <= afternoonStart + morningGrace ? "on-time" : "late";
  }

  if (nowMinutes > morningEnd || String(record?.event || "").toLowerCase() === "time-out") {
    if (nowMinutes < afternoonEnd) return "early-out";
    if (nowMinutes > afternoonEnd + afternoonGrace) return "overtime";
    return "on-time";
  }

  if (onTimeUntil !== null) {
    if (nowMinutes < morningStart) return "early-in";
    if (nowMinutes <= onTimeUntil + morningGrace) return "on-time";
    return "late";
  }

  if (nowMinutes >= 3 * 60 && nowMinutes <= 7 * 60 && nowMinutes < morningStart) {
    return "early-in";
  }
  if (nowMinutes <= morningStart + morningGrace) {
    return "on-time";
  }
  return "late";
}

function buildAttendanceOrderSql(sortOrder) {
  const dir = String(sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  return `ORDER BY CASE LOWER(REPLACE(TRIM(COALESCE(a.method, '')), ' ', '-')) WHEN 'face' THEN 1 WHEN 'field-site' THEN 2 WHEN 'admin-entry' THEN 3 ELSE 4 END ASC, a.device_time ${dir}, a.id ${dir}`;
}

function groupFieldAttendanceCards(rows, { usePhotoHash = false } = {}) {
  const groups = [];
  for (const row of rows || []) {
    const keyVal = usePhotoHash ? row.photo_hash : row.photo;
    if (!keyVal) continue;
    const rowTime = row.device_time ? parseAttendanceTimestampMs(row.device_time) : 0;

    const matched = groups.find((grp) => {
      const grpKeyVal = usePhotoHash ? grp.photo_hash : grp.photo;
      if (grpKeyVal !== keyVal) return false;
      if (grp.event !== row.event) return false;
      const grpTime = grp.device_time ? parseAttendanceTimestampMs(grp.device_time) : 0;
      return Math.abs(grpTime - rowTime) <= 300000;
    });

    if (matched) {
      const alreadyHasPerson = matched.members.some(
        (m) => String(m.person_id) === String(row.person_id)
      );
      if (!alreadyHasPerson) {
        matched.members.push(row);
      }
      if (!matched.point && row.point) {
        matched.point = row.point;
      }
      if (!matched.notes && (row.notes || row.remarks)) {
        matched.notes = row.notes || row.remarks;
      }
    } else {
      groups.push({
        id: row.id,
        photo: usePhotoHash ? undefined : row.photo,
        photo_hash: usePhotoHash ? row.photo_hash : undefined,
        event: row.event,
        device_time: row.device_time,
        point: row.point,
        notes: row.notes || row.remarks || null,
        method: row.method || "field-site",
        members: [row],
      });
    }
  }
  return groups;
}

function filterFieldAttendanceCardGroups(groups, { search = "", event = "", department = "" } = {}) {
  const q = String(search || "").trim().toLowerCase();
  const ev = String(event || "").trim();
  const dept = String(department || "").trim();

  return (groups || []).filter((card) => {
    if (q) {
      const matchesMember = (card.members || []).some((m) => {
        const empName = String(m.name || m.person_name || "").toLowerCase();
        const empId = String(m.person_id || "").toLowerCase();
        const empDept = String(m.department || m.person_department || "").toLowerCase();
        return empName.includes(q) || empId.includes(q) || empDept.includes(q);
      });
      if (!matchesMember) return false;
    }
    if (ev && card.event !== ev) return false;
    if (dept) {
      const matchesDept = (card.members || []).some(
        (m) => String(m.department || m.person_department || "") === dept
      );
      if (!matchesDept) return false;
    }
    return true;
  });
}

function buildFieldAttendanceWhereClauses({ search = "", event = "", department = "", date = "", datePreset = "all", today = "" }, params) {
  const clauses = [
    "a.person_id IS NOT NULL",
    "a.person_id != ''",
    "(a.archived IS NULL OR a.archived = 0)",
    "a.method != 'face'",
    "a.photo > ''",
  ];

  const q = String(search || "").trim();
  if (q) {
    const likeVal = `%${q}%`;
    clauses.push("(LOWER(COALESCE(a.name, '')) LIKE LOWER(?) OR LOWER(COALESCE(p.name, '')) LIKE LOWER(?) OR LOWER(CAST(a.person_id AS CHAR)) LIKE LOWER(?) OR LOWER(COALESCE(a.department, '')) LIKE LOWER(?) OR LOWER(COALESCE(p.department, '')) LIKE LOWER(?))");
    params.push(likeVal, likeVal, likeVal, likeVal, likeVal);
  }

  const ev = String(event || "").trim();
  if (ev) {
    clauses.push("a.event = ?");
    params.push(ev);
  }

  const dept = String(department || "").trim();
  if (dept) {
    clauses.push("COALESCE(NULLIF(a.department, ''), p.department) = ?");
    params.push(dept);
  }

  const dateStr = String(date || "").trim();
  const presetStr = String(datePreset || "all").trim().toLowerCase();
  const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "").trim())
    ? String(today).trim()
    : getServerTodayKey();

  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    clauses.push("a.device_time >= ? AND a.device_time <= ?");
    params.push(`${dateStr} 00:00:00`, `${dateStr} 23:59:59`);
  } else if (presetStr === "today") {
    clauses.push("a.device_time >= ? AND a.device_time <= ?");
    params.push(`${todayKey} 00:00:00`, `${todayKey} 23:59:59`);
  } else if (presetStr === "3d") {
    clauses.push("a.device_time >= ?");
    params.push(`${shiftDateKeyServer(todayKey, -2)} 00:00:00`);
  } else if (presetStr === "7d") {
    clauses.push("a.device_time >= ?");
    params.push(`${shiftDateKeyServer(todayKey, -6)} 00:00:00`);
  }

  return clauses;
}

// GET /api/attendance/records — Server-side paginated Attendance Records (lazy loading)
app.get("/api/attendance/records", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const search = String(req.query.search || "").trim();
    const statusFilter = String(req.query.status || "").trim();
    const departmentFilter = String(req.query.department || "").trim();
    const methodFilter = String(req.query.method || "").trim().toLowerCase().replace(/\s+/g, "-");
    const dateFilter = String(req.query.date || "").trim();
    const archivedFlag = String(req.query.archived || "0").toLowerCase();
    const showArchived = archivedFlag === "1" || archivedFlag === "true";
    const sortOrder = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "asc" : "desc";
    const isExport = String(req.query.export || "0").toLowerCase() === "1" || String(req.query.export || "").toLowerCase() === "true";

    const clauses = [
      "a.person_id IS NOT NULL",
      "a.person_id != ''",
      showArchived ? "a.archived = 1" : "(a.archived IS NULL OR a.archived = 0)",
    ];
    const params = [];

    if (!showArchived && search) {
      const likeVal = `%${search}%`;
      clauses.push("(LOWER(COALESCE(p.name, a.name, '')) LIKE LOWER(?) OR LOWER(CAST(a.person_id AS CHAR)) LIKE LOWER(?))");
      params.push(likeVal, likeVal);
    }

    if (!showArchived && departmentFilter) {
      clauses.push("COALESCE(NULLIF(p.department, ''), a.department) = ?");
      params.push(departmentFilter);
    }

    if (methodFilter) {
      clauses.push("LOWER(REPLACE(TRIM(COALESCE(a.method, '')), ' ', '-')) = ?");
      params.push(methodFilter);
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
      clauses.push("a.device_time >= ? AND a.device_time <= ?");
      params.push(`${dateFilter} 00:00:00`, `${dateFilter} 23:59:59`);
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;
    const orderSql = buildAttendanceOrderSql(sortOrder);
    const baseSelectCols = `a.id, a.person_id, COALESCE(NULLIF(p.name, ''), a.name) AS name, COALESCE(NULLIF(p.department, ''), a.department) AS department, a.event, a.method, a.point, a.device_time, a.status, a.archived, a.notes, a.leave_request_id`;
    const fullSelectCols = isExport ? baseSelectCols : `${baseSelectCols}, a.photo`;

    // When filtering by dynamically computed status (on active view), evaluate status on lightweight scalar rows first
    if (!showArchived && statusFilter) {
      const [[settingsRows], [deptRateRows], [candidateRows]] = await Promise.all([
        pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
        pool.query("SELECT department, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until FROM department_rates"),
        pool.query(
          `SELECT ${baseSelectCols} FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql} ${orderSql}`,
          params
        ),
      ]);

      const activeSettings = settingsRows?.[0] || {};
      const matchedCandidates = (candidateRows || []).filter(
        (row) => computeAttendanceStatusServer(row, activeSettings, deptRateRows || []) === statusFilter
      );

      const total = matchedCandidates.length;
      if (isExport) {
        return res.json({
          data: matchedCandidates.slice(0, ATTENDANCE_EXPORT_MAX_ROWS),
          total,
          page: 1,
          pageSize: matchedCandidates.length,
          totalPages: 1,
        });
      }

      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(page, totalPages);
      const startIndex = (safePage - 1) * pageSize;
      const pageSlice = matchedCandidates.slice(startIndex, startIndex + pageSize);

      if (pageSlice.length === 0) {
        return res.json({ data: [], total, page: safePage, pageSize, totalPages });
      }

      const ids = pageSlice.map((r) => r.id);
      const placeholders = ids.map(() => "?").join(", ");
      const [photoRows] = await pool.query(
        `SELECT id, photo FROM attendance WHERE id IN (${placeholders})`,
        ids
      );
      const photoById = new Map((photoRows || []).map((r) => [String(r.id), r.photo]));
      const pageData = pageSlice.map((r) => ({
        ...r,
        photo: photoById.get(String(r.id)) ?? null,
      }));

      return res.json({
        data: pageData,
        total,
        page: safePage,
        pageSize,
        totalPages,
      });
    }

    if (isExport) {
      const [rows] = await pool.query(
        `SELECT ${baseSelectCols} FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql} ${orderSql} LIMIT ?`,
        [...params, ATTENDANCE_EXPORT_MAX_ROWS]
      );
      return res.json({
        data: rows || [],
        total: (rows || []).length,
        page: 1,
        pageSize: (rows || []).length,
        totalPages: 1,
      });
    }

    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql}`,
      params
    );
    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const [rows] = await pool.query(
      `SELECT ${fullSelectCols} FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    return res.json({
      data: rows || [],
      total,
      page: safePage,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error("[GET /api/attendance/records] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load attendance records." } });
  }
});

// ==========================================
// ATTENDANCE SUMMARY (MONTHLY & ANNUAL) HELPERS & ROUTES
// ==========================================
const SUMMARY_MONTH_NAMES = [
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
const SUMMARY_DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function pad2Summary(n) {
  return String(n).padStart(2, "0");
}

function enumeratePeriodDatesServer(startDate, endDate) {
  const dates = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return dates;
  }
  let cursor = startDate;
  let guard = 0;
  while (cursor <= endDate && guard < 370) {
    guard += 1;
    dates.push(cursor);
    cursor = shiftDateKeyServer(cursor, 1);
  }
  return dates;
}

function formatSummaryClock12h(totalMins) {
  if (totalMins === null || totalMins === undefined || !Number.isFinite(totalMins)) return null;
  const wrapped = ((Math.round(totalMins) % 1440) + 1440) % 1440;
  const h24 = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  const suffix = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${pad2Summary(h12)}:${pad2Summary(m)} ${suffix}`;
}

function parseSummaryPeriodRange(periodStr) {
  const match = String(periodStr || "").match(/^(\d{4}-\d{2}-\d{2})_to_(\d{4}-\d{2}-\d{2})$/);
  if (!match) return null;
  return { start: match[1], end: match[2] };
}

function computeAttendanceSummaryServer({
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
  const nowManila = getManilaNowParts(new Date());
  const effectiveToday = /^\d{4}-\d{2}-\d{2}$/.test(String(todayYmd || ""))
    ? String(todayYmd)
    : nowManila.dateYmd;

  const normalizedMode = String(mode || "monthly").toLowerCase() === "annual" ? "annual" : "monthly";
  const resolvedYear = Math.min(2100, Math.max(2000, parseInt(year, 10) || Number(effectiveToday.slice(0, 4))));
  const resolvedMonth = Math.min(12, Math.max(1, parseInt(month, 10) || Number(effectiveToday.slice(5, 7))));

  let startDate;
  let endDate;
  let periodLabel;
  if (normalizedMode === "annual") {
    startDate = `${resolvedYear}-01-01`;
    endDate = `${resolvedYear}-12-31`;
    periodLabel = `${resolvedYear}`;
  } else {
    const lastDay = new Date(Date.UTC(resolvedYear, resolvedMonth, 0)).getUTCDate();
    startDate = `${resolvedYear}-${pad2Summary(resolvedMonth)}-01`;
    endDate = `${resolvedYear}-${pad2Summary(resolvedMonth)}-${pad2Summary(lastDay)}`;
    periodLabel = `${SUMMARY_MONTH_NAMES[resolvedMonth - 1]} ${resolvedYear}`;
  }

  const allPeriodDates = enumeratePeriodDatesServer(startDate, endDate);

  // Build department rates map
  const deptRateMap = new Map();
  for (const dr of departmentRates || []) {
    const key = String(dr?.department || "").trim().toLowerCase();
    if (key) deptRateMap.set(key, dr);
  }

  const globalMorningStart = parseClockMinutesServer(String(settings?.morning_start || "08:00").slice(0, 5)) || 480;
  const globalAfternoonStart = parseClockMinutesServer(String(settings?.afternoon_start || "13:00").slice(0, 5)) || 780;
  const globalAfternoonEnd = parseClockMinutesServer(String(settings?.afternoon_end || "17:00").slice(0, 5)) || 1020;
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

  // Group payroll period waiver flags by person_id
  const waiversByPerson = new Map();
  for (const pp of payrollPeriods || []) {
    const pid = String(pp?.person_id ?? "").trim();
    const range = parseSummaryPeriodRange(pp?.period);
    if (!pid || !range) continue;
    if (range.end < startDate || range.start > endDate) continue;
    if (!waiversByPerson.has(pid)) waiversByPerson.set(pid, []);
    waiversByPerson.get(pid).push({
      start: range.start,
      end: range.end,
      waiveEarlyIn: Number(pp?.waive_early_in || 0) === 1,
      waiveOvertime: Number(pp?.waive_overtime || 0) === 1,
    });
  }

  // Group valid attendance rows by person_id -> workDate
  const attByPersonDate = new Map();
  for (const row of attendanceRows || []) {
    if (!row || Number(row.archived || 0) === 1) continue;
    const ev = String(row.event || "").trim().toLowerCase();
    const method = String(row.method || "").trim().toLowerCase();
    if (ev === "leave" || method === "leave-form") continue;

    const pid = String(row.person_id ?? "").trim();
    if (!pid) continue;
    const workDate = resolveAttendanceWorkDateServer(row);
    if (!workDate || workDate < startDate || workDate > endDate) continue;

    const clock = extractWallClockPartsServer(row.device_time);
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

  // Group approved leaves by person_id
  const leavesByPerson = new Map();
  for (const lr of approvedLeaves || []) {
    if (!lr || Number(lr.archived || 0) === 1) continue;
    if (String(lr.status || "").trim().toLowerCase() !== "approved") continue;
    const pid = String(lr.person_id ?? "").trim();
    if (!pid) continue;
    if (!leavesByPerson.has(pid)) leavesByPerson.set(pid, []);
    leavesByPerson.get(pid).push(lr);
  }

  // Filter target persons
  const searchLower = String(search || "").trim().toLowerCase();
  const deptFilterLower = String(department || "").trim().toLowerCase();
  const targetPid = personId !== null && personId !== undefined && String(personId).trim() !== ""
    ? String(personId).trim()
    : null;

  const departmentSet = new Set();
  const filteredPersons = [];

  for (const p of persons || []) {
    if (!p || p.id === undefined || p.id === null) continue;
    const pid = String(p.id).trim();
    const dept = String(p.department || "").trim();
    if (dept) departmentSet.add(dept);

    if (targetPid && pid !== targetPid) continue;
    if (deptFilterLower && dept.toLowerCase() !== deptFilterLower) continue;
    if (searchLower) {
      const nameStr = String(p.name || "").toLowerCase();
      if (!nameStr.includes(searchLower) && !pid.toLowerCase().includes(searchLower)) {
        continue;
      }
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
        ? parseClockMinutesServer(String(deptRate.morning_start).slice(0, 5))
        : isUtility
        ? 420
        : globalMorningStart;

    const onTimeUntilMins =
      deptRate?.has_custom_workhours && deptRate.on_time_until
        ? parseClockMinutesServer(String(deptRate.on_time_until).slice(0, 5))
        : isUtility
        ? 480
        : null;

    const afternoonStartMins =
      deptRate?.has_custom_workhours && deptRate.afternoon_start
        ? parseClockMinutesServer(String(deptRate.afternoon_start).slice(0, 5))
        : globalAfternoonStart;

    const afternoonEndMins =
      deptRate?.has_custom_workhours && deptRate.afternoon_end
        ? parseClockMinutesServer(String(deptRate.afternoon_end).slice(0, 5))
        : isUtility
        ? 1020
        : globalAfternoonEnd;

    // Build applicable holiday map for this employee
    const holidayByDate = new Map();
    for (const h of holidays || []) {
      const hDate = extractDateKeyServer(h?.date || h?.holiday_date);
      if (!hDate || hDate < startDate || hDate > endDate) continue;
      const hDept = String(h?.department || "").trim().toLowerCase();
      if (hDept && hDept !== empDeptLower) continue;
      holidayByDate.set(hDate, {
        date: hDate,
        type: h?.type || "Holiday",
        description: h?.description || h?.type || "Holiday",
      });
    }

    // Build approved leave map by date for this employee
    const leaveByDate = new Map();
    for (const lr of leavesByPerson.get(pid) || []) {
      const lStart = extractDateKeyServer(lr.start_date);
      const lEnd = extractDateKeyServer(lr.end_date || lr.start_date);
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

      const leaveDates = enumeratePeriodDatesServer(overlapStart, overlapEnd);
      for (const dStr of leaveDates) {
        const dow = getYmdDayOfWeekServer(dStr);
        const isWknd = dow === 0 || dow === 6;
        if (!isWknd || isSingleDay) {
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
    const monthlyBuckets = normalizedMode === "annual" && includeBreakdown
      ? Array.from({ length: 12 }, (_, idx) => ({
          month: idx + 1,
          monthName: SUMMARY_MONTH_NAMES[idx],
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
      const dow = getYmdDayOfWeekServer(dateYmd);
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
            if (morningInMins === null && !isExplicitTimeOut) {
              morningInMins = r.rawMins;
            } else {
              morningOutMins = r.rawMins;
            }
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

        // Display Time In / Time Out (mirrors attendanceDetails.js)
        if (dayPunches.length >= 2) {
          displayTimeIn = formatSummaryClock12h(dayPunches[0].rawMins);
          displayTimeOut = formatSummaryClock12h(dayPunches[dayPunches.length - 1].rawMins);
        } else {
          const only = dayPunches[0];
          const isExplicitOut = String(only.event || "").trim().toLowerCase() === "time-out";
          if (only.clockHour >= 3 && !isExplicitOut && (String(only.event || "").toLowerCase() === "time-in" || only.clockHour < 12)) {
            displayTimeIn = formatSummaryClock12h(only.rawMins);
          } else {
            displayTimeOut = formatSummaryClock12h(only.rawMins);
          }
        }

        // Late calculation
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

        // Early Clock-out calculation (non-overnight checkout before afternoon_end)
        const checkoutMins = afternoonOutMins !== null ? afternoonOutMins : morningOutMins;
        if (checkoutMins !== null && checkoutMins >= 3 * 60 && checkoutMins < afternoonEndMins) {
          dayEarlyOutMins = afternoonEndMins - checkoutMins;
          earlyOutMinutes += dayEarlyOutMins;
          earlyOutCount += 1;
          if (mBucket) mBucket.earlyOutMinutes += dayEarlyOutMins;
        }

        // Overtime calculation (Early-In OT + Afternoon Out OT)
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
            if (diff > afternoonGrace) {
              afterOtMins = diff;
            }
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
            if (waiver.waiveOvertime) {
              dayPayableOtMins = 0;
            } else if (waiver.waiveEarlyIn) {
              dayPayableOtMins = afterOtMins;
            } else {
              dayPayableOtMins = dayRawOtMins;
            }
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
          dayOfWeek: SUMMARY_DAY_NAMES[dow] || "",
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
      mode: normalizedMode,
      year: resolvedYear,
      month: normalizedMode === "monthly" ? resolvedMonth : null,
      startDate,
      endDate,
      label: periodLabel,
      todayYmd: effectiveToday,
    },
    departments: Array.from(departmentSet).sort((a, b) => a.localeCompare(b)),
    rows,
    totals,
  };
}

// GET /api/attendance/summary — Monthly & Annual Attendance Summary (zero photo blobs)
app.get("/api/attendance/summary", requireAdmin, async (req, res) => {
  try {
    const nowManila = getManilaNowParts(new Date());
    const mode = String(req.query.mode || "monthly").toLowerCase() === "annual" ? "annual" : "monthly";
    const year = Math.min(2100, Math.max(2000, parseInt(req.query.year, 10) || Number(nowManila.dateYmd.slice(0, 4))));
    const month = Math.min(12, Math.max(1, parseInt(req.query.month, 10) || Number(nowManila.dateYmd.slice(5, 7))));
    const search = String(req.query.search || "").trim();
    const department = String(req.query.department || "").trim();

    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const startDate = mode === "annual" ? `${year}-01-01` : `${year}-${pad2Summary(month)}-01`;
    const endDate = mode === "annual" ? `${year}-12-31` : `${year}-${pad2Summary(month)}-${pad2Summary(lastDay)}`;
    const nextDayAfterEnd = shiftDateKeyServer(endDate, 1);

    const [
      [personRows],
      [attendanceRows],
      [deptRateRows],
      [settingsRows],
      [holidayRows],
      approvedLeaveRows,
      payrollPeriodRows,
      yearRangeRows,
    ] = await Promise.all([
      pool.query(
        `SELECT id, name, department, role, archived
         FROM persons
         WHERE (archived = 0 OR archived IS NULL)
           AND LOWER(COALESCE(role, 'employee')) = 'employee'
         ORDER BY name ASC`
      ),
      pool.query(
        `SELECT id, person_id, name, department, event, method, device_time, attendance_work_date, status, ot_status, archived
         FROM attendance
         WHERE (archived IS NULL OR archived = 0)
           AND (event IS NULL OR event != 'leave')
           AND (method IS NULL OR LOWER(method) != 'leave-form')
           AND device_time >= ?
           AND device_time <= ?
         ORDER BY device_time ASC, id ASC`,
        [`${startDate} 00:00:00`, `${nextDayAfterEnd} 03:00:00`]
      ),
      pool.query(
        "SELECT department, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until FROM department_rates"
      ),
      pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
      pool.query(
        "SELECT date, type, department, description FROM holidays WHERE date >= ? AND date <= ?",
        [startDate, endDate]
      ),
      pool
        .query(
          `SELECT id, person_id, leave_type, other_leave_type, start_date, end_date, duration_type, total_days, status, archived
           FROM leave_requests
           WHERE status = 'approved'
             AND (archived IS NULL OR archived = 0)
             AND start_date <= ?
             AND end_date >= ?`,
          [endDate, startDate]
        )
        .then(([rows]) => rows || [])
        .catch(() => []),
      pool
        .query(
          `SELECT person_id, period, waive_early_in, waive_overtime
           FROM payroll_periods
           WHERE period LIKE ? OR period LIKE ?`,
          [`${year}-%`, `%_to_${year}-%`]
        )
        .then(([rows]) => rows || [])
        .catch(() => []),
      pool
        .query(
          "SELECT MIN(YEAR(device_time)) AS min_year, MAX(YEAR(device_time)) AS max_year FROM attendance WHERE device_time IS NOT NULL"
        )
        .then(([rows]) => rows || [])
        .catch(() => []),
    ]);

    const currentYear = Number(nowManila.dateYmd.slice(0, 4));
    const minY = Math.min(currentYear, Number(yearRangeRows?.[0]?.min_year) || currentYear);
    const maxY = Math.max(currentYear, year, Number(yearRangeRows?.[0]?.max_year) || currentYear);
    const availableYears = [];
    for (let y = maxY; y >= minY; y -= 1) {
      availableYears.push(y);
    }

    const summary = computeAttendanceSummaryServer({
      mode,
      year,
      month,
      todayYmd: nowManila.dateYmd,
      persons: personRows || [],
      attendanceRows: attendanceRows || [],
      approvedLeaves: approvedLeaveRows,
      holidays: holidayRows || [],
      departmentRates: deptRateRows || [],
      settings: (settingsRows && settingsRows[0]) || {},
      payrollPeriods: payrollPeriodRows,
      search,
      department,
      includeBreakdown: false,
    });

    return res.json({
      ...summary,
      availableYears,
    });
  } catch (err) {
    console.error("[GET /api/attendance/summary] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to compute attendance summary." } });
  }
});

// GET /api/attendance/summary/breakdown — Per-employee daily (or monthly+daily) breakdown
app.get("/api/attendance/summary/breakdown", requireAdmin, async (req, res) => {
  try {
    const personId = String(req.query.personId || "").trim();
    if (!personId) {
      return res.status(400).json({ error: { message: "personId is required." } });
    }

    const nowManila = getManilaNowParts(new Date());
    const mode = String(req.query.mode || "monthly").toLowerCase() === "annual" ? "annual" : "monthly";
    const year = Math.min(2100, Math.max(2000, parseInt(req.query.year, 10) || Number(nowManila.dateYmd.slice(0, 4))));
    const month = Math.min(12, Math.max(1, parseInt(req.query.month, 10) || Number(nowManila.dateYmd.slice(5, 7))));

    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const startDate = mode === "annual" ? `${year}-01-01` : `${year}-${pad2Summary(month)}-01`;
    const endDate = mode === "annual" ? `${year}-12-31` : `${year}-${pad2Summary(month)}-${pad2Summary(lastDay)}`;
    const nextDayAfterEnd = shiftDateKeyServer(endDate, 1);

    const [
      [personRows],
      [attendanceRows],
      [deptRateRows],
      [settingsRows],
      [holidayRows],
      approvedLeaveRows,
      payrollPeriodRows,
    ] = await Promise.all([
      pool.query("SELECT id, name, department, role, archived FROM persons WHERE id = ? LIMIT 1", [personId]),
      pool.query(
        `SELECT id, person_id, name, department, event, method, device_time, attendance_work_date, status, ot_status, archived
         FROM attendance
         WHERE person_id = ?
           AND (archived IS NULL OR archived = 0)
           AND (event IS NULL OR event != 'leave')
           AND (method IS NULL OR LOWER(method) != 'leave-form')
           AND device_time >= ?
           AND device_time <= ?
         ORDER BY device_time ASC, id ASC`,
        [personId, `${startDate} 00:00:00`, `${nextDayAfterEnd} 03:00:00`]
      ),
      pool.query(
        "SELECT department, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until FROM department_rates"
      ),
      pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
      pool.query(
        "SELECT date, type, department, description FROM holidays WHERE date >= ? AND date <= ?",
        [startDate, endDate]
      ),
      pool
        .query(
          `SELECT id, person_id, leave_type, other_leave_type, start_date, end_date, duration_type, total_days, status, archived
           FROM leave_requests
           WHERE person_id = ?
             AND status = 'approved'
             AND (archived IS NULL OR archived = 0)
             AND start_date <= ?
             AND end_date >= ?`,
          [personId, endDate, startDate]
        )
        .then(([rows]) => rows || [])
        .catch(() => []),
      pool
        .query(
          `SELECT person_id, period, waive_early_in, waive_overtime
           FROM payroll_periods
           WHERE person_id = ? AND (period LIKE ? OR period LIKE ?)`,
          [personId, `${year}-%`, `%_to_${year}-%`]
        )
        .then(([rows]) => rows || [])
        .catch(() => []),
    ]);

    if (!personRows || personRows.length === 0) {
      return res.status(404).json({ error: { message: "Employee not found." } });
    }

    const result = computeAttendanceSummaryServer({
      mode,
      year,
      month,
      todayYmd: nowManila.dateYmd,
      persons: personRows,
      attendanceRows: attendanceRows || [],
      approvedLeaves: approvedLeaveRows,
      holidays: holidayRows || [],
      departmentRates: deptRateRows || [],
      settings: (settingsRows && settingsRows[0]) || {},
      payrollPeriods: payrollPeriodRows,
      personId,
      includeBreakdown: true,
    });

    return res.json({
      period: result.period,
      employee: result.rows[0] || null,
    });
  } catch (err) {
    console.error("[GET /api/attendance/summary/breakdown] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load employee attendance breakdown." } });
  }
});

// GET /api/field-attendance/records — Paginated Field Site Records (Table View + Export)
app.get("/api/field-attendance/records", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const sortDir = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const isExport = String(req.query.export || "0").toLowerCase() === "1" || String(req.query.export || "").toLowerCase() === "true";

    const params = [];
    const clauses = buildFieldAttendanceWhereClauses(
      {
        search: req.query.search,
        event: req.query.event,
        department: req.query.department,
        date: req.query.date,
        datePreset: req.query.datePreset,
        today: req.query.today,
      },
      params
    );
    const whereSql = `WHERE ${clauses.join(" AND ")}`;

    const runSelect = async (includeNotes) => {
      const notesCol = includeNotes ? ", a.notes" : "";
      const photoCol = isExport ? ", 1 AS has_photo" : ", a.photo";
      const selectSql = `a.id, a.person_id, COALESCE(NULLIF(a.name, ''), p.name) AS name, COALESCE(NULLIF(a.department, ''), p.department) AS department, a.event, a.method, a.point, a.device_time, a.status, a.archived${notesCol}${photoCol}`;

      if (isExport) {
        const [rows] = await pool.query(
          `SELECT ${selectSql} FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql} ORDER BY a.device_time ${sortDir}, a.id ${sortDir} LIMIT ?`,
          [...params, ATTENDANCE_EXPORT_MAX_ROWS]
        );
        return {
          data: rows || [],
          total: (rows || []).length,
          page: 1,
          pageSize: (rows || []).length,
          totalPages: 1,
        };
      }

      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS total FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql}`,
        params
      );
      const total = Number(countRows?.[0]?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * pageSize;

      const [rows] = await pool.query(
        `SELECT ${selectSql} FROM attendance a LEFT JOIN persons p ON p.id = a.person_id ${whereSql} ORDER BY a.device_time ${sortDir}, a.id ${sortDir} LIMIT ? OFFSET ?`,
        [...params, pageSize, offset]
      );

      return {
        data: rows || [],
        total,
        page: safePage,
        pageSize,
        totalPages,
      };
    };

    try {
      const result = await runSelect(true);
      return res.json(result);
    } catch (colErr) {
      if (colErr && (colErr.code === "ER_BAD_FIELD_ERROR" || String(colErr.message || "").includes("notes"))) {
        const result = await runSelect(false);
        return res.json(result);
      }
      throw colErr;
    }
  } catch (err) {
    console.error("[GET /api/field-attendance/records] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load field attendance records." } });
  }
});

// GET /api/field-attendance/days — Paginated Day Summaries for Cards View (no Base64 photos transferred)
app.get("/api/field-attendance/days", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(31, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const sortDir = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const search = String(req.query.search || "").trim();
    const eventFilter = String(req.query.event || "").trim();
    const departmentFilter = String(req.query.department || "").trim();

    const params = [];
    const clauses = buildFieldAttendanceWhereClauses(
      {
        search,
        event: eventFilter,
        department: departmentFilter,
        date: req.query.date,
        datePreset: req.query.datePreset,
        today: req.query.today,
      },
      params
    );
    const whereSql = `WHERE ${clauses.join(" AND ")}`;

    // Single-pass GROUP BY gives totalDays, totalRecords, and ordered date_keys without scanning twice
    const needsPersonJoin = Boolean(search || departmentFilter);
    const fromSql = needsPersonJoin
      ? "FROM attendance a LEFT JOIN persons p ON p.id = a.person_id"
      : "FROM attendance a";
    const [groupedDayRows] = await pool.query(
      `SELECT DATE_FORMAT(a.device_time, '%Y-%m-%d') AS date_key, COUNT(*) AS cnt ${fromSql} ${whereSql} GROUP BY date_key ORDER BY date_key ${sortDir}`,
      params
    );

    const allDayRows = (groupedDayRows || []).filter((r) => r.date_key);
    const totalDays = allDayRows.length;
    const totalRecords = allDayRows.reduce((sum, r) => sum + Number(r.cnt || 0), 0);
    const totalPages = Math.max(1, Math.ceil(totalDays / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const pageDateKeys = allDayRows.slice(startIdx, startIdx + pageSize).map((r) => r.date_key);

    if (pageDateKeys.length === 0) {
      return res.json({
        days: [],
        totalDays,
        totalRecords,
        page: safePage,
        pageSize,
        totalPages,
      });
    }

    // Use indexed device_time range (minDate..maxDate) and lightweight length+prefix signature instead of full-BLOB MD5(photo)
    const sortedPageDates = [...pageDateKeys].sort();
    const minDate = sortedPageDates[0];
    const maxDate = sortedPageDates[sortedPageDates.length - 1];
    const pageDateSet = new Set(pageDateKeys);

    const fetchDayMetadata = async (includeNotes) => {
      const notesCol = includeNotes ? ", a.notes" : "";
      const [metaRows] = await pool.query(
        `SELECT a.id, a.person_id, COALESCE(NULLIF(a.name, ''), p.name) AS name, p.name AS person_name, COALESCE(NULLIF(a.department, ''), p.department) AS department, p.department AS person_department, a.event, a.method, a.point, a.device_time, a.status, CONCAT(OCTET_LENGTH(a.photo), ':', LEFT(a.photo, 96)) AS photo_hash${notesCol}
         FROM attendance a
         LEFT JOIN persons p ON p.id = a.person_id
         WHERE a.device_time >= ? AND a.device_time <= ? AND a.person_id IS NOT NULL AND a.person_id != '' AND (a.archived IS NULL OR a.archived = 0) AND a.method != 'face' AND a.photo > ''
         ORDER BY a.device_time ${sortDir}, a.id ${sortDir}`,
        [`${minDate} 00:00:00`, `${maxDate} 23:59:59`]
      );
      return (metaRows || []).filter((r) => pageDateSet.has(extractDateKeyServer(r.device_time)));
    };

    let metaRows = [];
    try {
      metaRows = await fetchDayMetadata(true);
    } catch (colErr) {
      if (colErr && (colErr.code === "ER_BAD_FIELD_ERROR" || String(colErr.message || "").includes("notes"))) {
        metaRows = await fetchDayMetadata(false);
      } else {
        throw colErr;
      }
    }

    const groupedCards = groupFieldAttendanceCards(metaRows, { usePhotoHash: true });
    const filteredCards = filterFieldAttendanceCardGroups(groupedCards, {
      search,
      event: eventFilter,
      department: departmentFilter,
    });

    const summaryByDate = new Map();
    for (const dateKey of pageDateKeys) {
      summaryByDate.set(dateKey, {
        dateKey,
        cardCount: 0,
        recordCount: 0,
        timeInCount: 0,
        timeOutCount: 0,
        uniqueMembers: new Map(),
      });
    }

    for (const card of filteredCards) {
      const dateKey = extractDateKeyServer(card.device_time);
      const bucket = summaryByDate.get(dateKey);
      if (!bucket) continue;
      bucket.cardCount += 1;
      bucket.recordCount += (card.members || []).length;
      if (card.event === "time-in") bucket.timeInCount += 1;
      else bucket.timeOutCount += 1;

      for (const m of card.members || []) {
        const pid = String(m.person_id);
        if (!bucket.uniqueMembers.has(pid)) {
          bucket.uniqueMembers.set(pid, {
            id: pid,
            name: m.name || m.person_name || `Employee #${pid}`,
          });
        }
      }
    }

    const days = pageDateKeys
      .map((dateKey) => {
        const b = summaryByDate.get(dateKey);
        return {
          dateKey: b.dateKey,
          cardCount: b.cardCount,
          recordCount: b.recordCount,
          timeInCount: b.timeInCount,
          timeOutCount: b.timeOutCount,
          uniqueMembers: Array.from(b.uniqueMembers.values()),
        };
      })
      .filter((d) => d.cardCount > 0);

    return res.json({
      days,
      totalDays,
      totalRecords,
      page: safePage,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error("[GET /api/field-attendance/days] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load field attendance days." } });
  }
});

// GET /api/field-attendance/day-cards — Lazily fetch full store photos for expanded day(s) only
app.get("/api/field-attendance/day-cards", requireAdmin, async (req, res) => {
  try {
    const rawDates = String(req.query.dates || req.query.date || "")
      .split(",")
      .map((d) => d.trim())
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    const uniqueDates = Array.from(new Set(rawDates)).slice(0, FIELD_DAY_CARDS_MAX_DATES);

    if (uniqueDates.length === 0) {
      return res.status(400).json({ error: { message: "At least one valid YYYY-MM-DD date is required." } });
    }

    const sortDir = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const search = String(req.query.search || "").trim();
    const eventFilter = String(req.query.event || "").trim();
    const departmentFilter = String(req.query.department || "").trim();

    const sortedDates = [...uniqueDates].sort();
    const minDate = sortedDates[0];
    const maxDate = sortedDates[sortedDates.length - 1];
    const dateSet = new Set(uniqueDates);

    const fetchDayRows = async (includeNotes) => {
      const notesCol = includeNotes ? ", a.notes" : "";
      const [rows] = await pool.query(
        `SELECT a.id, a.person_id, COALESCE(NULLIF(a.name, ''), p.name) AS name, p.name AS person_name, COALESCE(NULLIF(a.department, ''), p.department) AS department, p.department AS person_department, a.event, a.method, a.point, a.device_time, a.status, a.archived, a.photo${notesCol}
         FROM attendance a
         LEFT JOIN persons p ON p.id = a.person_id
         WHERE a.device_time >= ? AND a.device_time <= ? AND a.person_id IS NOT NULL AND a.person_id != '' AND (a.archived IS NULL OR a.archived = 0) AND a.method != 'face' AND a.photo > ''
         ORDER BY a.device_time ${sortDir}, a.id ${sortDir}`,
        [`${minDate} 00:00:00`, `${maxDate} 23:59:59`]
      );
      return (rows || []).filter((r) => dateSet.has(extractDateKeyServer(r.device_time)));
    };

    let dayRows = [];
    try {
      dayRows = await fetchDayRows(true);
    } catch (colErr) {
      if (colErr && (colErr.code === "ER_BAD_FIELD_ERROR" || String(colErr.message || "").includes("notes"))) {
        dayRows = await fetchDayRows(false);
      } else {
        throw colErr;
      }
    }

    const groupedCards = groupFieldAttendanceCards(dayRows, { usePhotoHash: false });
    const filteredCards = filterFieldAttendanceCardGroups(groupedCards, {
      search,
      event: eventFilter,
      department: departmentFilter,
    });

    filteredCards.sort((a, b) => {
      const timeA = a.device_time ? parseAttendanceTimestampMs(a.device_time) : 0;
      const timeB = b.device_time ? parseAttendanceTimestampMs(b.device_time) : 0;
      return sortDir === "ASC" ? timeA - timeB : timeB - timeA;
    });

    const cardsByDate = {};
    for (const d of uniqueDates) {
      cardsByDate[d] = [];
    }
    for (const card of filteredCards) {
      const key = extractDateKeyServer(card.device_time);
      if (!cardsByDate[key]) cardsByDate[key] = [];
      cardsByDate[key].push(card);
    }

    return res.json({ cardsByDate });
  } catch (err) {
    console.error("[GET /api/field-attendance/day-cards] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load day cards." } });
  }
});

// --- Payroll Lazy Loading Helpers & Endpoints ---
function resolvePayrollDefaultCutoffServer(latestDeviceTime = null) {
  let ymd = latestDeviceTime ? extractDateKeyServer(latestDeviceTime) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    ymd = getServerTodayKey();
  }
  const [year, month, day] = ymd.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const yStr = String(year);
  const mStr = pad(month);
  if (day <= 15) {
    return { startDate: `${yStr}-${mStr}-01`, endDate: `${yStr}-${mStr}-15` };
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { startDate: `${yStr}-${mStr}-16`, endDate: `${yStr}-${mStr}-${pad(lastDay)}` };
}

function computePayrollAttendanceWindowServer(startDate, endDate, holidays = []) {
  const hasHolidayInPeriod = (holidays || []).some((h) => {
    const hd = extractDateKeyServer(h?.date || h?.holiday_date);
    return /^\d{4}-\d{2}-\d{2}$/.test(hd) && hd >= startDate && hd <= endDate;
  });

  if (hasHolidayInPeriod) {
    return {
      from: `${shiftDateKeyServer(startDate, -14)} 00:00:00`,
      to: `${shiftDateKeyServer(endDate, 14)} 23:59:59`,
      hasHolidayLookback: true,
    };
  }

  return {
    from: `${startDate} 00:00:00`,
    to: `${shiftDateKeyServer(endDate, 1)} 03:00:00`,
    hasHolidayLookback: false,
  };
}

// GET /api/payroll/period-data — Cutoff-scoped lazy loader for View Payroll
app.get("/api/payroll/period-data", requireAdmin, async (req, res) => {
  try {
    let startDate = String(req.query.startDate || "").trim();
    let endDate = String(req.query.endDate || "").trim();
    const includeMeta =
      String(req.query.includeMeta || "0").toLowerCase() === "1" ||
      String(req.query.includeMeta || "").toLowerCase() === "true";

    const hasValidDates = /^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate);
    if (!hasValidDates) {
      const [[latestRow]] = await pool.query("SELECT MAX(device_time) AS latest_time FROM attendance");
      const resolved = resolvePayrollDefaultCutoffServer(latestRow?.latest_time || null);
      startDate = resolved.startDate;
      endDate = resolved.endDate;
    }

    if (startDate > endDate) {
      return res.status(400).json({ error: { message: "startDate must be on or before endDate." } });
    }

    const periodKey = `${startDate}_to_${endDate}`;

    // Load holidays (all if includeMeta, or scoped to cutoff) so we know whether ±14d holiday lookback is needed
    let holidays = [];
    let meta = null;

    if (includeMeta) {
      const [[personsRows], [deptRateRows], [settingsRows], [holidayRows]] = await Promise.all([
        pool.query(
          "SELECT id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance FROM persons"
        ),
        pool.query("SELECT * FROM department_rates"),
        pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
        pool.query("SELECT * FROM holidays"),
      ]);
      holidays = holidayRows || [];
      meta = {
        persons: personsRows || [],
        departmentRates: deptRateRows || [],
        settings: (settingsRows && settingsRows[0]) || {},
        holidays,
      };
    } else {
      const [holidayRows] = await pool.query(
        "SELECT date, type, department, description FROM holidays WHERE date >= ? AND date <= ?",
        [startDate, endDate]
      );
      holidays = holidayRows || [];
    }

    const attendanceWindow = computePayrollAttendanceWindowServer(startDate, endDate, holidays);

    const [[attendanceRows], [payrollPeriodRows], [expenseRows], approvedLeaveRows] = await Promise.all([
      pool.query(
        `SELECT id, person_id, name, event, method, device_time, attendance_work_date, status, ot_status, archived
         FROM attendance
         WHERE device_time >= ? AND device_time <= ?
           AND (event IS NULL OR event != 'leave')
         ORDER BY device_time ASC, id ASC`,
        [attendanceWindow.from, attendanceWindow.to]
      ),
      pool.query(
        "SELECT * FROM payroll_periods WHERE period = ?",
        [periodKey]
      ),
      pool.query(
        `SELECT * FROM expenses
         WHERE period = ?
            OR (expense_date >= ? AND expense_date <= ?)
            OR (expense_date IS NULL AND created_at >= ? AND created_at <= ?)`,
        [periodKey, startDate, endDate, `${startDate} 00:00:00`, `${endDate} 23:59:59`]
      ),
      pool
        .query(
          `SELECT id, person_id, employee_name, department, leave_type, other_leave_type,
                  start_date, end_date, duration_type, total_days, status
           FROM leave_requests
           WHERE (archived = 0 OR archived IS NULL)
             AND LOWER(COALESCE(status, 'submitted')) = 'approved'
             AND start_date <= ? AND end_date >= ?
           ORDER BY start_date ASC, id ASC`,
          [endDate, startDate]
        )
        .then(([rows]) => (Array.isArray(rows) ? rows.map(normalizeLeaveRowServer) : []))
        .catch((leaveErr) => {
          if (leaveErr?.code !== "ER_NO_SUCH_TABLE") {
            console.warn("[GET /api/payroll/period-data] leave_requests query warning:", leaveErr.message);
          }
          return [];
        }),
    ]);

    const responsePayload = {
      period: { startDate, endDate, key: periodKey },
      attendanceWindow,
      attendance: attendanceRows || [],
      payrollPeriods: payrollPeriodRows || [],
      expenses: expenseRows || [],
      approvedLeaves: approvedLeaveRows || [],
    };
    if (meta) {
      responsePayload.meta = meta;
    }

    return res.json(responsePayload);
  } catch (err) {
    console.error("[GET /api/payroll/period-data] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load payroll period data." } });
  }
});

// POST /api/payroll/period-sync — Batch-sync only missing or changed non-released payroll_periods rows
app.post("/api/payroll/period-sync", requireAdmin, async (req, res) => {
  try {
    const period = String(req.body?.period || "").trim();
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!period) {
      return res.status(400).json({ error: { message: "period is required." } });
    }
    if (rows.length === 0) {
      const [existing] = await pool.query("SELECT * FROM payroll_periods WHERE period = ?", [period]);
      return res.json({ payrollPeriods: existing || [], synced: 0 });
    }

    let synced = 0;
    for (const r of rows) {
      const personId = String(r?.person_id || "").trim();
      if (!personId) continue;

      const daysPresent = Number(r.days_present || 0);
      const dailyRate = Number(r.daily_rate || 0);
      const latePenalty = Number(r.late_penalty || 0);
      const lateCount = Number(r.late_count || 0);
      const gross = Number(r.gross || 0);
      const totalLateDeduction = Number(r.total_late_deduction || 0);
      const totalDeductions = Number(r.total_deductions || 0);
      const net = Number(r.net || 0);

      if (r.id) {
        await pool.query(
          `UPDATE payroll_periods
           SET days_present = ?, daily_rate = ?, late_penalty = ?, late_count = ?,
               gross = ?, total_late_deduction = ?, total_deductions = ?, net = ?,
               updated_at = NOW()
           WHERE id = ? AND (released = 0 OR released IS NULL)`,
          [daysPresent, dailyRate, latePenalty, lateCount, gross, totalLateDeduction, totalDeductions, net, r.id]
        );
        synced += 1;
      } else {
        await pool.query(
          `INSERT INTO payroll_periods
            (id, person_id, period, days_present, daily_rate, late_penalty, late_count,
             gross, total_late_deduction, total_deductions, net, released, created_at, updated_at)
           VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW(), NOW())
           ON DUPLICATE KEY UPDATE
            days_present = IF(released = 1, days_present, VALUES(days_present)),
            daily_rate = IF(released = 1, daily_rate, VALUES(daily_rate)),
            late_penalty = IF(released = 1, late_penalty, VALUES(late_penalty)),
            late_count = IF(released = 1, late_count, VALUES(late_count)),
            gross = IF(released = 1, gross, VALUES(gross)),
            total_late_deduction = IF(released = 1, total_late_deduction, VALUES(total_late_deduction)),
            total_deductions = IF(released = 1, total_deductions, VALUES(total_deductions)),
            net = IF(released = 1, net, VALUES(net)),
            updated_at = IF(released = 1, updated_at, NOW())`,
          [personId, period, daysPresent, dailyRate, latePenalty, lateCount, gross, totalLateDeduction, totalDeductions, net]
        );
        synced += 1;
      }
    }

    const [updatedRows] = await pool.query("SELECT * FROM payroll_periods WHERE period = ?", [period]);
    return res.json({ payrollPeriods: updatedRows || [], synced });
  } catch (err) {
    console.error("[POST /api/payroll/period-sync] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to sync payroll period." } });
  }
});

// --- Dashboard, Released History, Activity Logs, 13th Month & Persons Lazy Endpoints ---

function buildDashboardChartBucketsServer(dailyCountRows = [], todayKey = getServerTodayKey()) {
  const [ty, tm, td] = todayKey.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const dayMap = new Map();
  for (const r of dailyCountRows || []) {
    const dk = extractDateKeyServer(r.day_key);
    if (dk) dayMap.set(dk, (dayMap.get(dk) || 0) + Number(r.cnt || 0));
  }

  // Last 30 days
  const dayBuckets = [];
  for (let i = 29; i >= 0; i--) {
    const dt = new Date(Date.UTC(ty, tm - 1, td - i));
    const key = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
    const label = `${monthNames[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
    dayBuckets.push({ key, label, value: dayMap.get(key) || 0 });
  }

  // Last 12 weeks (Monday-based buckets)
  const weekTotals = new Map();
  for (const [dk, cnt] of dayMap.entries()) {
    const parts = dk.split("-").map(Number);
    if (parts.length !== 3) continue;
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    const mondayOffset = (d.getUTCDay() + 6) % 7;
    const monday = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] - mondayOffset));
    const wk = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
    weekTotals.set(wk, (weekTotals.get(wk) || 0) + cnt);
  }
  const weekBuckets = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(ty, tm - 1, td - i * 7));
    const mondayOffset = (d.getUTCDay() + 6) % 7;
    const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - mondayOffset));
    const key = `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
    const label = `${monthNames[monday.getUTCMonth()]} ${monday.getUTCDate()}`;
    weekBuckets.push({ key, label, value: weekTotals.get(key) || 0 });
  }

  // Last 12 months
  const monthTotals = new Map();
  for (const [dk, cnt] of dayMap.entries()) {
    const mk = dk.slice(0, 7);
    monthTotals.set(mk, (monthTotals.get(mk) || 0) + cnt);
  }
  const monthBuckets = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(ty, tm - 1 - i, 1));
    const key = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
    const label = `${monthNames[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    monthBuckets.push({ key, label, value: monthTotals.get(key) || 0 });
  }

  return { day: dayBuckets, week: weekBuckets, month: monthBuckets };
}

// GET /api/dashboard/summary — Pre-aggregated charts + today's attendance + paginated released feed (no 6m raw dump!)
app.get("/api/dashboard/summary", requireAdmin, async (req, res) => {
  try {
    const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.today || "").trim())
      ? String(req.query.today).trim()
      : getServerTodayKey();
    const [ty, tm, td] = todayKey.split("-").map(Number);
    const pad = (n) => String(n).padStart(2, "0");
    const sixMonthsStart = new Date(Date.UTC(ty, tm - 7, td));
    const sixMonthsKey = `${sixMonthsStart.getUTCFullYear()}-${pad(sixMonthsStart.getUTCMonth() + 1)}-${pad(sixMonthsStart.getUTCDate())} 00:00:00`;
    const twelveMonthsStart = new Date(Date.UTC(ty, tm - 12, 1));
    const twelveMonthsKey = `${twelveMonthsStart.getUTCFullYear()}-${pad(twelveMonthsStart.getUTCMonth() + 1)}-01 00:00:00`;
    const todayStart = `${todayKey} 00:00:00`;
    const todayEnd = `${todayKey} 23:59:59`;

    const [[dailyCounts], [total6mRows], [todayRows], [personsRows], [settingsRows], [releasedFeedRows], [releasedCountRows]] =
      await Promise.all([
        pool.query(
          `SELECT LEFT(device_time, 10) AS day_key, COUNT(*) AS cnt
           FROM attendance
           WHERE device_time >= ? AND (archived IS NULL OR archived = 0) AND (event IS NULL OR event != 'leave')
           GROUP BY LEFT(device_time, 10)`,
          [twelveMonthsKey]
        ),
        pool.query(
          `SELECT COUNT(*) AS total
           FROM attendance
           WHERE device_time >= ? AND (archived IS NULL OR archived = 0) AND (event IS NULL OR event != 'leave')`,
          [sixMonthsKey]
        ),
        pool.query(
          `SELECT id, device_time, person_id, name, department, event, status, method, point, photo, notes, leave_request_id
           FROM attendance
           WHERE device_time >= ? AND device_time <= ? AND (archived IS NULL OR archived = 0)
           ORDER BY device_time DESC, id DESC`,
          [todayStart, todayEnd]
        ),
        pool.query(
          `SELECT id, name, department, registration_photo
           FROM persons
           WHERE (archived IS NULL OR archived = 0)`
        ),
        pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
        pool.query(
          `SELECT id, payroll_period_id, person_id, person_name, department, period, net, released_at, released_by, action
           FROM payroll_released_history
           ORDER BY released_at DESC, id DESC
           LIMIT 10`
        ),
        pool.query("SELECT COUNT(*) AS total FROM payroll_released_history"),
      ]);

    const charts = buildDashboardChartBucketsServer(dailyCounts || [], todayKey);
    const totalAttendance = Number(total6mRows?.[0]?.total || 0);
    const totalReleasedCount = Number(releasedCountRows?.[0]?.total || 0);

    return res.json({
      today: todayKey,
      charts,
      totalAttendance,
      todayAttendance: todayRows || [],
      persons: personsRows || [],
      totalEmployees: (personsRows || []).length,
      settings: settingsRows?.[0] || null,
      releasedHistory: releasedFeedRows || [],
      releasedHistoryTotal: totalReleasedCount,
    });
  } catch (err) {
    console.error("[GET /api/dashboard/summary] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load dashboard summary." } });
  }
});

// GET /api/payroll/released-history — Server-side paginated Released Payroll History (omits detailed_attendance!)
app.get("/api/payroll/released-history", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const search = String(req.query.search || "").trim();
    const department = String(req.query.department || "").trim();
    const period = String(req.query.period || "").trim();
    const sortKeyRaw = String(req.query.sortKey || "released_at").trim();
    const sortDir = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const isExport =
      String(req.query.export || "0").toLowerCase() === "1" ||
      String(req.query.export || "").toLowerCase() === "true";

    const clauses = [];
    const params = [];

    if (search) {
      const likeVal = `%${search}%`;
      clauses.push(
        "(LOWER(COALESCE(person_id, '')) LIKE LOWER(?) OR LOWER(COALESCE(person_name, '')) LIKE LOWER(?) OR LOWER(COALESCE(department, '')) LIKE LOWER(?) OR LOWER(COALESCE(period, '')) LIKE LOWER(?) OR LOWER(COALESCE(released_by, '')) LIKE LOWER(?))"
      );
      params.push(likeVal, likeVal, likeVal, likeVal, likeVal);
    }
    if (department) {
      clauses.push("department = ?");
      params.push(department);
    }
    if (period) {
      clauses.push("period = ?");
      params.push(period);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sortMap = {
      period: `period ${sortDir}, released_at DESC`,
      released_at: `released_at ${sortDir}, id ${sortDir}`,
      person_id: `person_id ${sortDir}, released_at DESC`,
      name: `person_name ${sortDir}, released_at DESC`,
      person_name: `person_name ${sortDir}, released_at DESC`,
      department: `department ${sortDir}, released_at DESC`,
      net: `net ${sortDir}, released_at DESC`,
      gross: `gross ${sortDir}, released_at DESC`,
    };
    const orderSql = `ORDER BY ${sortMap[sortKeyRaw] || `released_at ${sortDir}, id ${sortDir}`}`;

    const selectCols =
      "id, payroll_period_id, person_id, person_name, department, period, days_present, daily_rate, late_penalty, late_count, gross, total_late_deduction, total_deductions, net, released, action, released_by, released_at";

    if (isExport) {
      const [rows] = await pool.query(
        `SELECT ${selectCols} FROM payroll_released_history ${whereSql} ${orderSql} LIMIT 10000`,
        params
      );
      return res.json({ data: rows || [], total: (rows || []).length });
    }

    const [[summaryRows], [deptRows], [periodRows]] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS total, COALESCE(SUM(net), 0) AS total_net, COUNT(DISTINCT period) AS unique_periods
         FROM payroll_released_history ${whereSql}`,
        params
      ),
      pool.query(
        "SELECT DISTINCT department FROM payroll_released_history WHERE department IS NOT NULL AND department != '' ORDER BY department ASC"
      ),
      pool.query(
        "SELECT DISTINCT period FROM payroll_released_history WHERE period IS NOT NULL AND period != '' ORDER BY period DESC"
      ),
    ]);

    const total = Number(summaryRows?.[0]?.total || 0);
    const totalNet = Number(summaryRows?.[0]?.total_net || 0);
    const uniquePeriodsCount = Number(summaryRows?.[0]?.unique_periods || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const [rows] = await pool.query(
      `SELECT ${selectCols} FROM payroll_released_history ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    return res.json({
      data: rows || [],
      total,
      totalNet,
      uniquePeriodsCount,
      page: safePage,
      pageSize,
      totalPages,
      departments: (deptRows || []).map((r) => r.department).filter(Boolean),
      periods: (periodRows || []).map((r) => r.period).filter(Boolean),
    });
  } catch (err) {
    console.error("[GET /api/payroll/released-history] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load released payroll history." } });
  }
});

// GET /api/payroll/released-history/:id — Lazily fetch full payslip context for a single released record
app.get("/api/payroll/released-history/:id", requireAdmin, async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) {
      return res.status(400).json({ error: { message: "History record id is required." } });
    }
    const [histRows] = await pool.query(
      "SELECT * FROM payroll_released_history WHERE id = ? LIMIT 1",
      [id]
    );
    const record = histRows?.[0];
    if (!record) {
      return res.status(404).json({ error: { message: "Released payroll record not found." } });
    }

    const [[personRows], [settingsRows], [deptRateRows]] = await Promise.all([
      pool.query(
        "SELECT id, name, department, daily_rate, late_penalty, sss, pag_ibig, philhealth, cash_advance FROM persons WHERE id = ? LIMIT 1",
        [record.person_id]
      ),
      pool.query("SELECT * FROM settings WHERE id = 1 LIMIT 1"),
      pool.query(
        "SELECT department, daily_rate, late_penalty, sss, pag_ibig, philhealth, sss_employer, pag_ibig_employer, philhealth_employer, ot_rate, regular_holiday_rate, special_holiday_rate, has_custom_workhours, morning_start, morning_end, afternoon_start, afternoon_end, on_time_until FROM department_rates"
      ),
    ]);

    // Fetch ONLY cutoff-scoped attendance (±14 days for holiday pay eligibility), WITHOUT photo
    let attendanceRows = [];
    let periodAttendanceRows = [];
    const periodStr = String(record.period || "");
    if (periodStr.includes("_to_")) {
      const [startStr, endStr] = periodStr.split("_to_");
      if (/^\d{4}-\d{2}-\d{2}$/.test(startStr) && /^\d{4}-\d{2}-\d{2}$/.test(endStr)) {
        const fromDt = `${shiftDateKeyServer(startStr, -14)} 00:00:00`;
        const toDt = `${shiftDateKeyServer(endStr, 14)} 23:59:59`;
        const [aRows] = await pool.query(
          `SELECT id, person_id, event, device_time, attendance_work_date, status, ot_status, method, archived
           FROM attendance
           WHERE person_id = ? AND (archived IS NULL OR archived = 0) AND device_time >= ? AND device_time <= ?
           ORDER BY device_time ASC, id ASC`,
          [record.person_id, fromDt, toDt]
        );
        attendanceRows = aRows || [];
        periodAttendanceRows = attendanceRows.filter((row) => {
          let workDate = "";
          if (row.attendance_work_date) {
            workDate =
              row.attendance_work_date instanceof Date
                ? `${row.attendance_work_date.getFullYear()}-${String(row.attendance_work_date.getMonth() + 1).padStart(2, "0")}-${String(row.attendance_work_date.getDate()).padStart(2, "0")}`
                : String(row.attendance_work_date).slice(0, 10);
          } else if (row.device_time) {
            const rawDt = String(row.device_time).trim();
            const dt = new Date(rawDt.includes("T") ? rawDt : rawDt.replace(" ", "T"));
            if (!Number.isNaN(dt.getTime())) {
              const adj = new Date(dt.getTime());
              if (adj.getHours() < 3) adj.setDate(adj.getDate() - 1);
              workDate = `${adj.getFullYear()}-${String(adj.getMonth() + 1).padStart(2, "0")}-${String(adj.getDate()).padStart(2, "0")}`;
            } else {
              workDate = rawDt.slice(0, 10);
            }
          }
          return Boolean(workDate && workDate >= startStr && workDate <= endStr);
        });
      }
    }

    return res.json({
      record,
      person: personRows?.[0] || {
        id: record.person_id,
        name: record.person_name,
        department: record.department,
        daily_rate: record.daily_rate,
        late_penalty: record.late_penalty,
      },
      settings: settingsRows?.[0] || {},
      departmentRates: deptRateRows || [],
      attendance: attendanceRows,
      periodAttendance: periodAttendanceRows,
    });
  } catch (err) {
    console.error("[GET /api/payroll/released-history/:id] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load payslip details." } });
  }
});

// GET /api/payroll/activity-logs — Server-side paginated Payroll Activity Logs (10/page)
app.get("/api/payroll/activity-logs", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const search = String(req.query.search || "").trim();
    const sortKeyRaw = String(req.query.sortKey || "timestamp").trim();
    const sortDir = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const isExport =
      String(req.query.export || "0").toLowerCase() === "1" ||
      String(req.query.export || "").toLowerCase() === "true";

    const clauses = [];
    const params = [];
    if (search) {
      const likeVal = `%${search}%`;
      clauses.push(
        "(LOWER(COALESCE(person_id, '')) LIKE LOWER(?) OR LOWER(COALESCE(payroll_period_id, '')) LIKE LOWER(?) OR LOWER(COALESCE(person_name, '')) LIKE LOWER(?) OR LOWER(COALESCE(released_by, '')) LIKE LOWER(?) OR LOWER(COALESCE(action, '')) LIKE LOWER(?))"
      );
      params.push(likeVal, likeVal, likeVal, likeVal, likeVal);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sortMap = {
      timestamp: `timestamp ${sortDir}, id ${sortDir}`,
      person_name: `person_name ${sortDir}, timestamp DESC`,
      released_by: `released_by ${sortDir}, timestamp DESC`,
      action: `action ${sortDir}, timestamp DESC`,
    };
    const orderSql = `ORDER BY ${sortMap[sortKeyRaw] || `timestamp ${sortDir}, id ${sortDir}`}`;
    const selectCols = "id, payroll_period_id, person_id, person_name, released_by, action, timestamp";

    if (isExport) {
      const [rows] = await pool.query(
        `SELECT ${selectCols} FROM payroll_activity_logs ${whereSql} ${orderSql} LIMIT 10000`,
        params
      );
      return res.json({ data: rows || [], total: (rows || []).length });
    }

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM payroll_activity_logs ${whereSql}`,
      params
    );
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const [rows] = await pool.query(
      `SELECT ${selectCols} FROM payroll_activity_logs ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    return res.json({
      data: rows || [],
      total,
      page: safePage,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error("[GET /api/payroll/activity-logs] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load activity logs." } });
  }
});

// GET /api/payroll/thirteenth-month-data — Year-scoped lazy loader for 13th Month Pay
app.get("/api/payroll/thirteenth-month-data", requireAdmin, async (req, res) => {
  try {
    const year = Math.max(2027, parseInt(req.query.year, 10) || 2027);
    const includeMeta =
      String(req.query.includeMeta || "0").toLowerCase() === "1" ||
      String(req.query.includeMeta || "").toLowerCase() === "true";

    const yearPrefix = `${year}-%`;
    const yearEndPattern = `%_to_${year}-%`;

    const queries = [
      pool.query(
        `SELECT id, person_id, period, days_present, daily_rate, released
         FROM payroll_periods
         WHERE period LIKE ? OR period LIKE ?`,
        [yearPrefix, yearEndPattern]
      ),
      pool.query(
        "SELECT * FROM thirteenth_month_payouts WHERE year = ?",
        [year]
      ),
    ];

    if (includeMeta) {
      queries.push(
        pool.query("SELECT id, name, department, daily_rate, role, archived FROM persons"),
        pool.query("SELECT department, daily_rate FROM department_rates")
      );
    }

    const results = await Promise.all(queries);
    const response = {
      year,
      payrollPeriods: results[0]?.[0] || [],
      releasedPayouts: results[1]?.[0] || [],
    };
    if (includeMeta) {
      response.meta = {
        persons: results[2]?.[0] || [],
        departmentRates: results[3]?.[0] || [],
      };
    }

    return res.json(response);
  } catch (err) {
    console.error("[GET /api/payroll/thirteenth-month-data] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load 13th month data." } });
  }
});

// GET /api/persons/list — Server-side paginated Persons list (omits descriptor & password; Present-today first)
app.get("/api/persons/list", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 15));
    const search = String(req.query.search || "").trim();
    const department = String(req.query.department || "").trim();
    const showArchived =
      String(req.query.showArchived || "0").toLowerCase() === "1" ||
      String(req.query.showArchived || "").toLowerCase() === "true";
    const sortKey = String(req.query.sortKey || "created_at").trim();
    const sortOrder = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "asc" : "desc";
    const isExport =
      String(req.query.export || "0").toLowerCase() === "1" ||
      String(req.query.export || "").toLowerCase() === "true";
    const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.today || "").trim())
      ? String(req.query.today).trim()
      : getServerTodayKey();

    const clauses = [showArchived ? "archived = 1" : "(archived IS NULL OR archived = 0)"];
    const params = [];

    if (search) {
      const likeVal = `%${search}%`;
      clauses.push("(LOWER(COALESCE(name, '')) LIKE LOWER(?) OR LOWER(CAST(id AS CHAR)) LIKE LOWER(?))");
      params.push(likeVal, likeVal);
    }
    if (department) {
      clauses.push("department = ?");
      params.push(department);
    }
    const whereSql = `WHERE ${clauses.join(" AND ")}`;

    const lightCols =
      "id, name, department, daily_rate, late_penalty, phone_number, email, address, sex, sss, pag_ibig, philhealth, cash_advance, approved, archived, role, card_no, created_at, updated_at";

    const [[personRows], [todayAttRows], [allIdRows]] = await Promise.all([
      pool.query(`SELECT ${lightCols} FROM persons ${whereSql}`, params),
      pool.query(
        `SELECT person_id, event, device_time
         FROM attendance
         WHERE device_time >= ? AND device_time <= ? AND (archived IS NULL OR archived = 0) AND (event IS NULL OR event != 'leave')`,
        [`${todayKey} 00:00:00`, `${todayKey} 23:59:59`]
      ),
      pool.query("SELECT id FROM persons"),
    ]);

    // Build today's presenceMap
    const presenceMap = {};
    for (const r of todayAttRows || []) {
      const pid = String(r.person_id || "");
      if (!pid) continue;
      if (!presenceMap[pid]) {
        presenceMap[pid] = { morning: false, afternoon: false, firstScan: null, hasAttendance: false, present: false };
      }
      const dtMs = parseAttendanceTimestampMs(r.device_time);
      const timeMatch = String(r.device_time || "").match(/(\d{2}):(\d{2})/);
      const hour = timeMatch ? Number(timeMatch[1]) : 0;
      const evt = String(r.event || "").toLowerCase();
      if (evt === "time-in" || evt === "time-out") {
        if (hour < 12) presenceMap[pid].morning = true;
        else presenceMap[pid].afternoon = true;
      }
      presenceMap[pid].hasAttendance = true;
      if (!presenceMap[pid].firstScan || (dtMs > 0 && dtMs < parseAttendanceTimestampMs(presenceMap[pid].firstScan))) {
        presenceMap[pid].firstScan = r.device_time;
      }
      presenceMap[pid].present = true;
    }

    // Sort: Present-today first (earliest firstScan ascending), then sortKey/sortOrder
    const sorted = [...(personRows || [])].sort((a, b) => {
      const aPres = Boolean(presenceMap[String(a.id)]?.present);
      const bPres = Boolean(presenceMap[String(b.id)]?.present);
      if (aPres !== bPres) return aPres ? -1 : 1;
      if (aPres && bPres) {
        const aTime = parseAttendanceTimestampMs(presenceMap[String(a.id)]?.firstScan) || Infinity;
        const bTime = parseAttendanceTimestampMs(presenceMap[String(b.id)]?.firstScan) || Infinity;
        if (aTime !== bTime) return aTime - bTime;
      }
      let aVal;
      let bVal;
      if (sortKey === "created_at") {
        aVal = parseAttendanceTimestampMs(a.created_at) || 0;
        bVal = parseAttendanceTimestampMs(b.created_at) || 0;
      } else {
        aVal = String(a[sortKey] || "").toLowerCase();
        bVal = String(b[sortKey] || "").toLowerCase();
      }
      if (aVal < bVal) return sortOrder === "asc" ? -1 : 1;
      if (aVal > bVal) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });

    // Compute nextAvailableId across ALL persons (active + archived)
    const numericIds = (allIdRows || [])
      .map((r) => (/^\d+$/.test(String(r.id || "").trim()) ? parseInt(String(r.id).trim(), 10) : null))
      .filter((n) => n !== null && Number.isFinite(n));
    const nextAvailableId = numericIds.length > 0 ? String(Math.max(...numericIds) + 1) : "EMP001";

    const total = sorted.length;
    if (isExport) {
      return res.json({ data: sorted, total, nextAvailableId });
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const pageSlice = sorted.slice(startIdx, startIdx + pageSize);

    // Fetch registration_photo ONLY for the current page's IDs!
    let pageData = pageSlice;
    if (pageSlice.length > 0) {
      const ids = pageSlice.map((p) => p.id);
      const ph = ids.map(() => "?").join(", ");
      const [photoRows] = await pool.query(
        `SELECT id, registration_photo FROM persons WHERE id IN (${ph})`,
        ids
      );
      const photoById = new Map((photoRows || []).map((r) => [String(r.id), r.registration_photo || null]));
      pageData = pageSlice.map((p) => ({
        ...p,
        registration_photo: photoById.get(String(p.id)) || null,
      }));
    }

    // Scope presenceMap to current page IDs
    const pagePresence = {};
    for (const p of pageData) {
      const key = String(p.id);
      if (presenceMap[key]) pagePresence[key] = presenceMap[key];
    }

    return res.json({
      data: pageData,
      presenceMap: pagePresence,
      total,
      page: safePage,
      pageSize,
      totalPages,
      nextAvailableId,
    });
  } catch (err) {
    console.error("[GET /api/persons/list] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load persons." } });
  }
});

// GET /api/persons/descriptors — Lazily fetch face descriptors ONLY when uploading/editing a face photo
app.get("/api/persons/descriptors", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, name, descriptor FROM persons WHERE descriptor IS NOT NULL"
    );
    return res.json({ data: rows || [] });
  } catch (err) {
    console.error("[GET /api/persons/descriptors] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load face descriptors." } });
  }
});

// ==========================================
// AUTOMATED MISSING PUNCH EMAIL NOTIFICATIONS (RESEND API -> GMAIL)
// ==========================================
const DEFAULT_RESEND_FROM_EMAIL =
  "Multifactors Attendance <noreply@attendance.multifactors-sales.com>";
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

let emailNotificationTablesReadyPromise = null;
function ensureEmailNotificationTables() {
  if (!emailNotificationTablesReadyPromise) {
    emailNotificationTablesReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS email_notification_settings (
          id INT PRIMARY KEY DEFAULT 1,
          enabled TINYINT(1) NOT NULL DEFAULT 0,
          send_to_admin TINYINT(1) NOT NULL DEFAULT 1,
          send_to_employee TINYINT(1) NOT NULL DEFAULT 1,
          admin_emails TEXT NULL,
          missing_in_enabled TINYINT(1) NOT NULL DEFAULT 1,
          missing_in_time VARCHAR(5) NOT NULL DEFAULT '10:00',
          missing_in_end_time VARCHAR(5) NOT NULL DEFAULT '11:00',
          missing_out_enabled TINYINT(1) NOT NULL DEFAULT 1,
          missing_out_time VARCHAR(5) NOT NULL DEFAULT '22:00',
          missing_out_end_time VARCHAR(5) NOT NULL DEFAULT '23:59',
          missing_out_scope VARCHAR(20) NOT NULL DEFAULT 'same_day',
          skip_weekends TINYINT(1) NOT NULL DEFAULT 1,
          skip_holidays TINYINT(1) NOT NULL DEFAULT 1,
          exclude_departments TEXT NULL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
      try {
        const [nsCols] = await pool.query("SHOW COLUMNS FROM email_notification_settings");
        const nsColNames = (nsCols || []).map((c) => c.Field);
        if (nsColNames.length > 0 && !nsColNames.includes("missing_out_scope")) {
          await pool.query(
            "ALTER TABLE email_notification_settings ADD COLUMN missing_out_scope VARCHAR(20) NOT NULL DEFAULT 'same_day' AFTER missing_out_time"
          );
        }
        if (nsColNames.length > 0 && !nsColNames.includes("missing_in_end_time")) {
          await pool.query(
            "ALTER TABLE email_notification_settings ADD COLUMN missing_in_end_time VARCHAR(5) NOT NULL DEFAULT '11:00' AFTER missing_in_time"
          );
        }
        if (nsColNames.length > 0 && !nsColNames.includes("missing_out_end_time")) {
          await pool.query(
            "ALTER TABLE email_notification_settings ADD COLUMN missing_out_end_time VARCHAR(5) NOT NULL DEFAULT '23:59' AFTER missing_out_time"
          );
        }
      } catch (e) {}
      await pool.query(
        `INSERT IGNORE INTO email_notification_settings (id, admin_emails) VALUES (1, 'multifactors-sales@gmail.com')`
      );
      await pool.query(`
        CREATE TABLE IF NOT EXISTS email_notification_logs (
          id BIGINT AUTO_INCREMENT PRIMARY KEY,
          work_date DATE NOT NULL,
          notification_type VARCHAR(32) NOT NULL,
          target_person_id VARCHAR(64) NULL,
          target_person_name VARCHAR(191) NULL,
          recipient_email VARCHAR(191) NOT NULL,
          subject VARCHAR(255) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'sent',
          provider_message_id VARCHAR(191) NULL,
          error_message TEXT NULL,
          dedupe_key VARCHAR(255) NULL,
          trigger_source VARCHAR(32) NOT NULL DEFAULT 'scheduler',
          sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_email_notif_dedupe (dedupe_key),
          INDEX idx_email_notif_sent_at (sent_at),
          INDEX idx_email_notif_work_date (work_date, notification_type)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    })().catch((err) => {
      emailNotificationTablesReadyPromise = null;
      console.warn("email notification tables init warning:", err.message);
    });
  }
  return emailNotificationTablesReadyPromise;
}

if (process.env.SKIP_SERVER_LISTEN !== "1") {
  ensureEmailNotificationTables();
}

function getManilaNowParts(nowDate = new Date()) {
  const dateObj = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(dateObj);
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hour = map.hour === "24" ? "00" : String(map.hour || "00").padStart(2, "0");
  const minute = String(map.minute || "00").padStart(2, "0");
  const dateYmd = `${map.year}-${map.month}-${map.day}`;
  return {
    dateYmd,
    timeHm: `${hour}:${minute}`,
    dayOfWeek: getYmdDayOfWeekServer(dateYmd),
  };
}

function shiftYmdDaysServer(ymd, deltaDays) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + Number(deltaDays || 0));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

function getYmdDayOfWeekServer(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return -1;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
}

function formatHumanDateLongServer(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(ymd || "");
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return dt.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatHumanDateShortServer(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(ymd || "");
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return dt.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function formatHhmmTo12hServer(hhmm) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return String(hhmm || "8:00 AM");
  let h = Number(m[1]);
  const min = m[2];
  const suffix = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${min} ${suffix}`;
}

function escapeHtmlServer(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseEmailListServer(raw) {
  if (!raw) return [];
  return Array.from(
    new Set(
      String(raw)
        .split(/[,;\n]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => EMAIL_REGEX.test(s))
    )
  );
}

function parseExcludedDepartmentsServer(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((d) => String(d || "").trim()).filter(Boolean);
  }
  const str = String(raw).trim();
  if (!str) return [];
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) {
      return parsed.map((d) => String(d || "").trim()).filter(Boolean);
    }
  } catch (e) {}
  return str
    .split(/[,;\n]+/)
    .map((d) => d.trim())
    .filter(Boolean);
}

function normalizeEmailNotificationSettingsRow(row) {
  const r = row || {};
  const missingInTime = HHMM_REGEX.test(String(r.missing_in_time || "")) ? String(r.missing_in_time) : "10:00";
  const rawMissingInEnd = HHMM_REGEX.test(String(r.missing_in_end_time || "")) ? String(r.missing_in_end_time) : "11:00";
  const missingInEndTime = rawMissingInEnd >= missingInTime ? rawMissingInEnd : "23:59";
  const missingOutTime = HHMM_REGEX.test(String(r.missing_out_time || "")) ? String(r.missing_out_time) : "22:00";
  const rawMissingOutEnd = HHMM_REGEX.test(String(r.missing_out_end_time || "")) ? String(r.missing_out_end_time) : "23:59";
  const missingOutEndTime = rawMissingOutEnd >= missingOutTime ? rawMissingOutEnd : "23:59";

  return {
    id: 1,
    enabled: Boolean(Number(r.enabled ?? 0)),
    send_to_admin: r.send_to_admin === undefined ? true : Boolean(Number(r.send_to_admin)),
    send_to_employee: r.send_to_employee === undefined ? true : Boolean(Number(r.send_to_employee)),
    admin_emails: String(r.admin_emails ?? "multifactors-sales@gmail.com").trim(),
    missing_in_enabled: r.missing_in_enabled === undefined ? true : Boolean(Number(r.missing_in_enabled)),
    missing_in_time: missingInTime,
    missing_in_end_time: missingInEndTime,
    missing_out_enabled: r.missing_out_enabled === undefined ? true : Boolean(Number(r.missing_out_enabled)),
    missing_out_time: missingOutTime,
    missing_out_end_time: missingOutEndTime,
    missing_out_scope: r.missing_out_scope === "previous_day" ? "previous_day" : "same_day",
    skip_weekends: r.skip_weekends === undefined ? true : Boolean(Number(r.skip_weekends)),
    skip_holidays: r.skip_holidays === undefined ? true : Boolean(Number(r.skip_holidays)),
    exclude_departments: parseExcludedDepartmentsServer(r.exclude_departments),
    updated_at: r.updated_at || null,
  };
}

async function getEmailNotificationSettingsRow() {
  await ensureEmailNotificationTables();
  const [rows] = await pool.query("SELECT * FROM email_notification_settings WHERE id = 1 LIMIT 1");
  return normalizeEmailNotificationSettingsRow(rows && rows[0]);
}

function getResendFromEmailServer() {
  const raw = String(process.env.RESEND_FROM_EMAIL || "").trim().replace(/^"(.*)"$/, "$1");
  return raw || DEFAULT_RESEND_FROM_EMAIL;
}

function sendResendEmailServer({ to, subject, html, text, from, attachments }) {
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  if (!apiKey) {
    return Promise.resolve({
      ok: false,
      statusCode: 503,
      error: "RESEND_API_KEY is not configured on the server (.env.local).",
    });
  }

  const fromHeader = from || getResendFromEmailServer();
  const recipients = Array.isArray(to) ? to : [to];
  const payloadObj = {
    from: fromHeader,
    to: recipients,
    subject,
    html,
    text,
  };
  if (Array.isArray(attachments) && attachments.length > 0) {
    payloadObj.attachments = attachments;
  }
  const bodyStr = JSON.stringify(payloadObj);

  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: "api.resend.com",
        port: 443,
        path: "/emails",
        method: "POST",
        timeout: 15000,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(bodyStr),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch (e) {
            parsed = { message: raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({
              ok: true,
              statusCode: res.statusCode,
              id: parsed.id || null,
            });
          } else {
            resolve({
              ok: false,
              statusCode: res.statusCode || 500,
              error: parsed.message || parsed.error || `Resend HTTP ${res.statusCode}`,
            });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, statusCode: 504, error: "Resend API request timed out." });
    });
    req.on("error", (err) => {
      resolve({ ok: false, statusCode: 502, error: err.message || "Network error contacting Resend API." });
    });
    req.write(bodyStr);
    req.end();
  });
}

function buildMissingTimeInEmailTemplate({ person, workDate, checkTimeHm = "08:00" }) {
  const shortDate = formatHumanDateShortServer(workDate);
  const longDate = formatHumanDateLongServer(workDate);
  const asOfLabel = formatHhmmTo12hServer(checkTimeHm);
  const name = person?.name || "Employee";
  const empId = String(person?.id || "-");
  const dept = person?.department || "Unassigned";

  const subject = `Attendance Reminder Missing Time-In — ${shortDate}`;
  const text = [
    `Multifactors Sales — Attendance System`,
    ``,
    `Hi ${name},`,
    ``,
    `Our attendance system noticed that you have no Time-In recorded for today:`,
    ``,
    `Date: ${longDate}`,
    `Employee ID: ${empId}`,
    `Department: ${dept}`,
    `Status: Missing Time-In (as of ${asOfLabel})`,
    ``,
    `What to do:`,
    `- If you are at the office or field site, please scan your attendance right away.`,
    `- If you already reported for work or are on approved leave/field assignment, please inform HR / Admin so your attendance record can be updated.`,
    ``,
    `This is an automated reminder from Multifactors Sales Attendance System.`,
  ].join("\n");

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#237227;color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Multifactors Sales — Attendance System</h2>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin-top:0;">Hi <strong>${escapeHtmlServer(name)}</strong>,</p>
      <p>Our attendance system noticed that you have <strong>no Time-In recorded</strong> for today:</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;">
        <tr><td style="padding:8px 12px;font-weight:700;width:140px;border-bottom:1px solid #e5e7eb;">Date:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(longDate)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Employee ID:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(empId)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Department:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(dept)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;">Status:</td><td style="padding:8px 12px;color:#b45309;font-weight:700;">Missing Time-In (as of ${escapeHtmlServer(asOfLabel)})</td></tr>
      </table>
      <p style="margin-bottom:6px;"><strong>What to do:</strong></p>
      <ul style="margin-top:0;padding-left:20px;">
        <li>If you are at the office or field site, please scan your attendance right away.</li>
        <li>If you already reported for work or are on approved leave/field assignment, please inform <strong>HR / Admin</strong> so your attendance record can be updated.</li>
      </ul>
      <p style="margin-top:24px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
        <em>This is an automated reminder from Multifactors Sales Attendance System.</em>
      </p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

function buildMissingTimeOutEmailTemplate({ person, workDate, recordedTimeIn, isSameDay = false }) {
  const shortDate = formatHumanDateShortServer(workDate);
  const longDate = formatHumanDateLongServer(workDate);
  const name = person?.name || "Employee";
  const empId = String(person?.id || "-");
  const dept = person?.department || "Unassigned";
  const inDisplay = recordedTimeIn || "Recorded";
  const leadText = isSameDay
    ? "You timed in today, but we have no Time-Out recorded yet for your shift:"
    : "You timed in yesterday, but we have no Time-Out recorded for your shift:";
  const leadHtml = isSameDay
    ? "You timed in today, but we have <strong>no Time-Out recorded yet</strong> for your shift:"
    : "You timed in yesterday, but we have <strong>no Time-Out recorded</strong> for your shift:";

  const subject = `Attendance Reminder Missing Time-Out — ${shortDate}`;
  const text = [
    `Multifactors Sales — Attendance System`,
    ``,
    `Hi ${name},`,
    ``,
    leadText,
    ``,
    `Date: ${longDate}`,
    `Employee ID: ${empId}`,
    `Department: ${dept}`,
    `Recorded Time-In: ${inDisplay}`,
    `Recorded Time-Out: Missing`,
    ``,
    `Important: Unresolved missing time-outs are counted as a half-day (0.5 day) in payroll. Please coordinate with HR / Admin to verify and update your time-out.`,
    ``,
    `This is an automated reminder from Multifactors Sales Attendance System.`,
  ].join("\n");

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#237227;color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Multifactors Sales — Attendance System</h2>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin-top:0;">Hi <strong>${escapeHtmlServer(name)}</strong>,</p>
      <p>${leadHtml}</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;">
        <tr><td style="padding:8px 12px;font-weight:700;width:160px;border-bottom:1px solid #e5e7eb;">Date:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(longDate)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Employee ID:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(empId)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Department:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(dept)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Recorded Time-In:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(inDisplay)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;">Recorded Time-Out:</td><td style="padding:8px 12px;color:#dc2626;font-weight:700;">Missing</td></tr>
      </table>
      <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 14px;color:#92400e;">
        <strong>Important:</strong> Unresolved missing time-outs are counted as a <strong>half-day (0.5 day)</strong> in payroll. Please coordinate with <strong>HR / Admin</strong> to verify and update your time-out.
      </div>
      <p style="margin-top:24px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
        <em>This is an automated reminder from Multifactors Sales Attendance System.</em>
      </p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

function buildAdminDigestEmailTemplate({ checkType, workDate, flaggedRows, checkTimeHm = "08:00" }) {
  const shortDate = formatHumanDateShortServer(workDate);
  const longDate = formatHumanDateLongServer(workDate);
  const issueLabel = checkType === "missing_in" ? "Missing Time-In" : "Missing Time-Out";
  const count = flaggedRows.length;
  const subject = `[Attendance Alert] ${count} Employee(s) ${issueLabel} — ${shortDate}`;

  const rowsHtml = flaggedRows
    .map(
      (r) => `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(r.personId)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-weight:600;">${escapeHtmlServer(r.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(r.department || "Unassigned")}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(r.recordedTimeIn || "—")}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;color:#b45309;font-weight:600;">${escapeHtmlServer(issueLabel)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:12px;">${escapeHtmlServer(r.employeeEmailStatus || (r.email ? r.email : "No email on file"))}</td>
      </tr>`
    )
    .join("");

  const textLines = [
    `Multifactors Sales — Daily Missing Punch Summary`,
    `Check Type: ${issueLabel}${checkType === "missing_in" ? ` (as of ${formatHhmmTo12hServer(checkTimeHm)})` : ""}`,
    `Work Date: ${longDate}`,
    `Total Flagged: ${count} employee(s)`,
    ``,
    ...flaggedRows.map(
      (r) =>
        `- [ID ${r.personId}] ${r.name} (${r.department || "Unassigned"}) | Time-In: ${r.recordedTimeIn || "None"} | ${r.employeeEmailStatus || r.email || "No email on file"}`
    ),
    ``,
    `Open Attendance Records: https://attendance.multifactors-sales.com/admin/attendance`,
  ];

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:720px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#237227;color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Multifactors Sales — Daily Missing Punch Summary</h2>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin:0 0 6px;"><strong>Check Type:</strong> ${escapeHtmlServer(issueLabel)}${checkType === "missing_in" ? ` (as of ${escapeHtmlServer(formatHhmmTo12hServer(checkTimeHm))})` : ""}</p>
      <p style="margin:0 0 6px;"><strong>Work Date:</strong> ${escapeHtmlServer(longDate)}</p>
      <p style="margin:0 0 16px;"><strong>Total Flagged:</strong> ${count} employee(s)</p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e5e7eb;">
        <thead>
          <tr style="background:#f3f4f6;text-align:left;">
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">ID</th>
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">Employee Name</th>
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">Department</th>
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">Recorded Time-In</th>
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">Issue</th>
            <th style="padding:9px 10px;border-bottom:2px solid #d1d5db;">Employee Reminder</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div style="margin-top:20px;">
        <a href="https://attendance.multifactors-sales.com/admin/attendance" style="display:inline-block;background:#237227;color:#ffffff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:8px;">Open Attendance Records &rarr;</a>
      </div>
      <p style="margin-top:24px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
        <em>Automated attendance alert — Multifactors Sales Attendance System.</em>
      </p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text: textLines.join("\n") };
}

function buildTestEmailTemplate({ recipientEmail, triggeredBy }) {
  const nowManila = getManilaNowParts(new Date());
  const subject = `[Test] Multifactors Attendance Email Notifications Ready`;
  const text = `This is a test email from Multifactors Sales Attendance System confirming Resend API delivery to ${recipientEmail} (sent ${nowManila.dateYmd} ${nowManila.timeHm} Asia/Manila by ${triggeredBy || "Admin"}).`;
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#237227;color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Multifactors Sales — Attendance System</h2>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin-top:0;"><strong>Email Notifications Connected!</strong></p>
      <p>This test email confirms your Resend domain (<code>attendance.multifactors-sales.com</code>) is properly configured and delivering to <strong>${escapeHtmlServer(recipientEmail)}</strong>.</p>
      <p style="font-size:12px;color:#6b7280;">Sent on ${escapeHtmlServer(nowManila.dateYmd)} at ${escapeHtmlServer(formatHhmmTo12hServer(nowManila.timeHm))} (Asia/Manila) by ${escapeHtmlServer(triggeredBy || "Admin")}.</p>
    </div>
  </div>
</body>
</html>`;
  return { subject, html, text };
}

function extractWallClockPartsServer(deviceTime) {
  const str = String(deviceTime || "").trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/);
  if (m) {
    return { dateYmd: m[1], hour: Number(m[2]), minute: Number(m[3]) };
  }
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime())) return null;
  const parts = getManilaNowParts(dt);
  const [h, mi] = parts.timeHm.split(":").map(Number);
  return { dateYmd: parts.dateYmd, hour: h, minute: mi };
}

function resolveAttendanceWorkDateServer(row) {
  if (row?.attendance_work_date) {
    return String(row.attendance_work_date).slice(0, 10);
  }
  const parts = extractWallClockPartsServer(row?.device_time);
  if (!parts) return "";
  return parts.hour < 3 ? shiftYmdDaysServer(parts.dateYmd, -1) : parts.dateYmd;
}

async function detectMissingPunchesForDateServer({ checkType, workDate, settings }) {
  const dow = getYmdDayOfWeekServer(workDate);
  if (settings.skip_weekends && (dow === 0 || dow === 6)) {
    return {
      checkType,
      workDate,
      skippedReason: "weekend",
      flagged: [],
      totalChecked: 0,
    };
  }

  const [holidayRows] = await pool.query(
    "SELECT id, department, date, type, description FROM holidays WHERE date = ?",
    [workDate]
  );
  const globalHoliday = (holidayRows || []).find((h) => !String(h.department || "").trim());
  if (settings.skip_holidays && globalHoliday) {
    return {
      checkType,
      workDate,
      skippedReason: `holiday (${globalHoliday.description || globalHoliday.type || "Holiday"})`,
      flagged: [],
      totalChecked: 0,
    };
  }
  const deptHolidaySet = new Set(
    settings.skip_holidays
      ? (holidayRows || [])
          .map((h) => String(h.department || "").trim().toLowerCase())
          .filter(Boolean)
      : []
  );

  const [personRows] = await pool.query(
    `SELECT id, name, department, email, role, archived
     FROM persons
     WHERE (archived = 0 OR archived IS NULL)
       AND LOWER(COALESCE(role, 'employee')) = 'employee'
     ORDER BY CAST(id AS UNSIGNED) ASC, name ASC`
  );

  const excludedDeptSet = new Set(
    (settings.exclude_departments || []).map((d) => String(d).trim().toLowerCase()).filter(Boolean)
  );

  const eligiblePersons = (personRows || []).filter((p) => {
    const deptNorm = String(p.department || "").trim().toLowerCase();
    if (deptNorm && deptHolidaySet.has(deptNorm)) return false;
    if (checkType === "missing_in" && deptNorm && excludedDeptSet.has(deptNorm)) return false;
    return true;
  });

  const nextDay = shiftYmdDaysServer(workDate, 1);
  const [attRows] = await pool.query(
    `SELECT id, person_id, event, method, device_time, attendance_work_date, status, archived
     FROM attendance
     WHERE (archived = 0 OR archived IS NULL)
       AND (
         attendance_work_date = ?
         OR (device_time >= ? AND device_time <= ?)
       )
     ORDER BY device_time ASC`,
    [workDate, `${workDate} 03:00:00`, `${nextDay} 02:59:59`]
  );

  // Suppress missing time-in / time-out notifications for employees with an active leave form on workDate:
  // - full_day: suppresses BOTH missing_in and missing_out
  // - half_day_am: suppresses missing_in ONLY (still checks missing_out if employee punches in for afternoon)
  // - half_day_pm: suppresses missing_out ONLY (still checks missing_in for morning shift)
  const leaveDurationByPerson = new Map();
  try {
    const [leaveRows] = await pool.query(
      `SELECT person_id, duration_type
       FROM leave_requests
       WHERE (archived = 0 OR archived IS NULL)
         AND LOWER(COALESCE(status, 'submitted')) IN ('submitted', 'approved')
         AND start_date <= ? AND end_date >= ?`,
      [workDate, workDate]
    );
    for (const lr of leaveRows || []) {
      if (lr && lr.person_id != null && String(lr.person_id).trim() !== "") {
        const pid = String(lr.person_id);
        const dur = String(lr.duration_type || "full_day").trim().toLowerCase();
        const prev = leaveDurationByPerson.get(pid);
        if (!prev || dur === "full_day") {
          leaveDurationByPerson.set(pid, VALID_LEAVE_DURATIONS.includes(dur) ? dur : "full_day");
        }
      }
    }
  } catch (leaveErr) {
    if (leaveErr?.code !== "ER_NO_SUCH_TABLE") {
      console.warn("[detectMissingPunchesForDateServer] leave_requests query warning:", leaveErr.message);
    }
  }

  const byPerson = new Map();
  for (const row of attRows || []) {
    const rowWorkDate = resolveAttendanceWorkDateServer(row);
    if (rowWorkDate !== workDate) continue;
    const pid = String(row.person_id);
    const evLower = String(row.event || "").trim().toLowerCase();
    const methodLower = String(row.method || "").trim().toLowerCase();
    const statusLower = String(row.status || "").trim().toLowerCase();
    if (evLower === "leave" || methodLower === "leave-form" || statusLower === "submitted a leave form.") {
      // Only default to full_day suppression if no explicit leave_requests duration was found
      if (!leaveDurationByPerson.has(pid)) {
        leaveDurationByPerson.set(pid, "full_day");
      }
      continue;
    }
    if (!byPerson.has(pid)) byPerson.set(pid, []);
    byPerson.get(pid).push(row);
  }

  const flagged = [];
  let skippedOnLeaveCount = 0;
  for (const person of eligiblePersons) {
    const pid = String(person.id);
    const leaveDur = leaveDurationByPerson.get(pid) || null;
    const isSuppressedForCheck =
      leaveDur === "full_day" ||
      (leaveDur === "half_day_am" && checkType === "missing_in") ||
      (leaveDur === "half_day_pm" && checkType === "missing_out");
    if (isSuppressedForCheck) {
      skippedOnLeaveCount++;
      continue;
    }
    const recs = byPerson.get(pid) || [];

    let hasTimeIn = false;
    let earliestInDisplay = null;
    let hasTimeOut = false;

    for (const r of recs) {
      const clock = extractWallClockPartsServer(r.device_time);
      if (!clock) continue;
      const ev = String(r.event || "").toLowerCase();
      const isExplicitIn = ev === "time-in";
      const isExplicitOut = ev === "time-out";
      const hhmm = `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}`;

      if (clock.hour < 3) {
        hasTimeOut = true;
      } else if (clock.hour < 12) {
        if (!isExplicitOut && !hasTimeIn) {
          hasTimeIn = true;
          earliestInDisplay = formatHhmmTo12hServer(hhmm);
        } else if (isExplicitOut) {
          hasTimeOut = true;
        }
      } else if (leaveDur === "half_day_am" && isExplicitIn && !hasTimeIn) {
        // Half-day AM leave: employee starts their shift in the afternoon
        hasTimeIn = true;
        earliestInDisplay = formatHhmmTo12hServer(hhmm);
      } else {
        hasTimeOut = true;
      }
    }

    const cleanEmail = String(person.email || "").trim().toLowerCase();
    const validEmail = EMAIL_REGEX.test(cleanEmail) ? cleanEmail : null;

    if (checkType === "missing_in" && !hasTimeIn) {
      flagged.push({
        personId: pid,
        name: person.name || `Employee ${pid}`,
        department: person.department || "",
        email: validEmail,
        recordedTimeIn: null,
        issue: "Missing Time-In",
      });
    } else if (checkType === "missing_out" && hasTimeIn && !hasTimeOut) {
      flagged.push({
        personId: pid,
        name: person.name || `Employee ${pid}`,
        department: person.department || "",
        email: validEmail,
        recordedTimeIn: earliestInDisplay,
        issue: "Missing Time-Out",
      });
    }
  }

  return {
    checkType,
    workDate,
    skippedReason: null,
    flagged,
    skippedOnLeaveCount,
    totalChecked: eligiblePersons.length,
  };
}

let missingPunchRunInFlight = false;

async function runMissingPunchNotificationCheckServer({
  mode = "auto",
  workDate = null,
  dryRun = false,
  triggerSource = "manual",
  nowDate = new Date(),
  emailSender = null,
  paceMs = 600,
} = {}) {
  if (!dryRun && missingPunchRunInFlight) {
    return { busy: true, message: "A notification check is already in progress.", checks: [] };
  }
  if (!dryRun) missingPunchRunInFlight = true;

  try {
    const settings = await getEmailNotificationSettingsRow();
    const nowManila = getManilaNowParts(nowDate);
    const todayYmd = nowManila.dateYmd;
    const yesterdayYmd = shiftYmdDaysServer(todayYmd, -1);

    if (!dryRun && mode === "auto" && triggerSource !== "manual" && !settings.enabled) {
      return {
        disabled: true,
        manilaNow: nowManila,
        message: "Automated missing-punch email notifications are disabled in settings.",
        checks: [],
        totals: { sent: 0, skipped: 0, failed: 0, alreadySent: 0 },
      };
    }

    const missingOutDefaultDate =
      settings.missing_out_scope === "previous_day" ? yesterdayYmd : todayYmd;

    const plannedChecks = [];
    if (mode === "missing_in") {
      plannedChecks.push({ checkType: "missing_in", workDate: workDate || todayYmd });
    } else if (mode === "missing_out") {
      plannedChecks.push({ checkType: "missing_out", workDate: workDate || missingOutDefaultDate });
    } else if (mode === "configured") {
      if (settings.missing_in_enabled) {
        plannedChecks.push({ checkType: "missing_in", workDate: workDate || todayYmd });
      }
      if (settings.missing_out_enabled) {
        plannedChecks.push({
          checkType: "missing_out",
          workDate:
            workDate ||
            (settings.missing_out_scope === "previous_day" ? yesterdayYmd : todayYmd),
        });
      }
    } else if (mode === "both") {
      plannedChecks.push({ checkType: "missing_in", workDate: workDate || todayYmd });
      plannedChecks.push({
        checkType: "missing_out",
        workDate:
          settings.missing_out_scope === "previous_day"
            ? (workDate ? shiftYmdDaysServer(workDate, -1) : yesterdayYmd)
            : (workDate || todayYmd),
      });
    } else {
      // mode === "auto" — enforce strict Asia/Manila Start–End windows
      if (
        settings.missing_in_enabled &&
        nowManila.timeHm >= settings.missing_in_time &&
        nowManila.timeHm <= settings.missing_in_end_time
      ) {
        plannedChecks.push({ checkType: "missing_in", workDate: workDate || todayYmd });
      }
      if (
        settings.missing_out_enabled &&
        nowManila.timeHm >= settings.missing_out_time &&
        nowManila.timeHm <= settings.missing_out_end_time
      ) {
        plannedChecks.push({ checkType: "missing_out", workDate: workDate || missingOutDefaultDate });
      }
    }

    const senderFn = typeof emailSender === "function" ? emailSender : sendResendEmailServer;
    const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
    const adminEmails = parseEmailListServer(settings.admin_emails);

    const totals = { sent: 0, skipped: 0, failed: 0, alreadySent: 0 };
    const checksOutput = [];

    for (const check of plannedChecks) {
      const detection = await detectMissingPunchesForDateServer({
        checkType: check.checkType,
        workDate: check.workDate,
        settings,
      });

      if (dryRun || detection.skippedReason || detection.flagged.length === 0) {
        checksOutput.push({
          ...detection,
          sent: 0,
          skipped: 0,
          failed: 0,
          alreadySent: 0,
        });
        continue;
      }

      const empNotifType = check.checkType === "missing_in" ? "missing_time_in" : "missing_time_out";
      const digestNotifType = check.checkType === "missing_in" ? "admin_digest_in" : "admin_digest_out";
      let checkSent = 0;
      let checkSkipped = 0;
      let checkFailed = 0;
      let checkAlreadySent = 0;
      let sentCallsInBatch = 0;

      // 1. Individual employee reminders
      for (const emp of detection.flagged) {
        if (!settings.send_to_employee) {
          emp.employeeEmailStatus = "Employee alerts disabled";
          continue;
        }
        if (!emp.email) {
          emp.employeeEmailStatus = "No email on file";
          const skipKey = `${check.workDate}|${empNotifType}|NO_EMAIL|${emp.personId}`;
          const [existingSkip] = await pool.query(
            "SELECT id FROM email_notification_logs WHERE dedupe_key = ? LIMIT 1",
            [skipKey]
          );
          if (!existingSkip || existingSkip.length === 0) {
            await pool
              .query(
                `INSERT IGNORE INTO email_notification_logs
                  (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, error_message, dedupe_key, trigger_source)
                 VALUES (?, ?, ?, ?, ?, ?, 'skipped', ?, ?, ?)`,
                [
                  check.workDate,
                  empNotifType,
                  emp.personId,
                  emp.name,
                  "(none)",
                  `Skipped: ${emp.issue}`,
                  "No valid email on file in Persons",
                  skipKey,
                  triggerSource,
                ]
              )
              .catch(() => {});
          }
          checkSkipped++;
          totals.skipped++;
          continue;
        }

        const dedupeKey = `${check.workDate}|${empNotifType}|${emp.email}|${emp.personId}`;
        const [existingSent] = await pool.query(
          "SELECT id, status FROM email_notification_logs WHERE dedupe_key = ? LIMIT 1",
          [dedupeKey]
        );
        if (existingSent && existingSent[0] && existingSent[0].status === "sent") {
          emp.employeeEmailStatus = `Already sent (${emp.email})`;
          checkAlreadySent++;
          totals.alreadySent++;
          continue;
        }

        const tpl =
          check.checkType === "missing_in"
            ? buildMissingTimeInEmailTemplate({
                person: { id: emp.personId, name: emp.name, department: emp.department },
                workDate: check.workDate,
                checkTimeHm: settings.missing_in_time,
              })
            : buildMissingTimeOutEmailTemplate({
                person: { id: emp.personId, name: emp.name, department: emp.department },
                workDate: check.workDate,
                recordedTimeIn: emp.recordedTimeIn,
                isSameDay: check.workDate === todayYmd,
              });

        if (sentCallsInBatch > 0) await sleep(paceMs);
        sentCallsInBatch++;

        const res = await senderFn({
          to: emp.email,
          subject: tpl.subject,
          html: tpl.html,
          text: tpl.text,
        });

        if (res.ok) {
          emp.employeeEmailStatus = `Sent (${emp.email})`;
          checkSent++;
          totals.sent++;
          await pool
            .query(
              `INSERT INTO email_notification_logs
                (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
               VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, NULL, ?, ?)
               ON DUPLICATE KEY UPDATE status = 'sent', provider_message_id = VALUES(provider_message_id), error_message = NULL, sent_at = NOW()`,
              [
                check.workDate,
                empNotifType,
                emp.personId,
                emp.name,
                emp.email,
                tpl.subject,
                res.id || null,
                dedupeKey,
                triggerSource,
              ]
            )
            .catch(() => {});
        } else {
          emp.employeeEmailStatus = `Failed (${emp.email})`;
          checkFailed++;
          totals.failed++;
          await pool
            .query(
              `INSERT INTO email_notification_logs
                (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
               VALUES (?, ?, ?, ?, ?, ?, 'failed', NULL, ?, ?, ?)
               ON DUPLICATE KEY UPDATE status = 'failed', error_message = VALUES(error_message), sent_at = NOW()`,
              [
                check.workDate,
                empNotifType,
                emp.personId,
                emp.name,
                emp.email,
                tpl.subject,
                String(res.error || "Send failed"),
                dedupeKey,
                triggerSource,
              ]
            )
            .catch(() => {});
        }
      }

      // 2. Admin / HR Summary Digest
      if (settings.send_to_admin && adminEmails.length > 0) {
        const digestTpl = buildAdminDigestEmailTemplate({
          checkType: check.checkType,
          workDate: check.workDate,
          flaggedRows: detection.flagged,
          checkTimeHm: settings.missing_in_time,
        });

        for (const adminEmail of adminEmails) {
          const digestKey = `${check.workDate}|${digestNotifType}|${adminEmail}|DIGEST`;
          const [existingDigest] = await pool.query(
            "SELECT id, status FROM email_notification_logs WHERE dedupe_key = ? LIMIT 1",
            [digestKey]
          );
          if (existingDigest && existingDigest[0] && existingDigest[0].status === "sent") {
            checkAlreadySent++;
            totals.alreadySent++;
            continue;
          }

          if (sentCallsInBatch > 0) await sleep(paceMs);
          sentCallsInBatch++;

          const res = await senderFn({
            to: adminEmail,
            subject: digestTpl.subject,
            html: digestTpl.html,
            text: digestTpl.text,
          });

          if (res.ok) {
            checkSent++;
            totals.sent++;
            await pool
              .query(
                `INSERT INTO email_notification_logs
                  (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
                 VALUES (?, ?, NULL, ?, ?, ?, 'sent', ?, NULL, ?, ?)
                 ON DUPLICATE KEY UPDATE status = 'sent', provider_message_id = VALUES(provider_message_id), error_message = NULL, sent_at = NOW()`,
                [
                  check.workDate,
                  digestNotifType,
                  `Admin Digest (${detection.flagged.length} employee${detection.flagged.length === 1 ? "" : "s"})`,
                  adminEmail,
                  digestTpl.subject,
                  res.id || null,
                  digestKey,
                  triggerSource,
                ]
              )
              .catch(() => {});
          } else {
            checkFailed++;
            totals.failed++;
            await pool
              .query(
                `INSERT INTO email_notification_logs
                  (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
                 VALUES (?, ?, NULL, ?, ?, ?, 'failed', NULL, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE status = 'failed', error_message = VALUES(error_message), sent_at = NOW()`,
                [
                  check.workDate,
                  digestNotifType,
                  `Admin Digest (${detection.flagged.length} employee${detection.flagged.length === 1 ? "" : "s"})`,
                  adminEmail,
                  digestTpl.subject,
                  String(res.error || "Send failed"),
                  digestKey,
                  triggerSource,
                ]
              )
              .catch(() => {});
          }
        }
      }

      checksOutput.push({
        ...detection,
        sent: checkSent,
        skipped: checkSkipped,
        failed: checkFailed,
        alreadySent: checkAlreadySent,
      });
    }

    return {
      dryRun,
      mode,
      manilaNow: nowManila,
      checks: checksOutput,
      totals,
    };
  } finally {
    if (!dryRun) missingPunchRunInFlight = false;
  }
}

// GET /api/notifications/settings — Fetch missing-punch email notification settings + Resend config status
app.get("/api/notifications/settings", requireAdmin, async (req, res) => {
  try {
    const settings = await getEmailNotificationSettingsRow();
    const [deptRows] = await pool.query(
      "SELECT DISTINCT department FROM department_rates WHERE department IS NOT NULL AND department != '' ORDER BY department ASC"
    );
    const [personDeptRows] = await pool.query(
      "SELECT DISTINCT department FROM persons WHERE (archived = 0 OR archived IS NULL) AND department IS NOT NULL AND department != '' ORDER BY department ASC"
    );
    const availableDepartments = Array.from(
      new Set([
        ...(deptRows || []).map((r) => String(r.department).trim()),
        ...(personDeptRows || []).map((r) => String(r.department).trim()),
      ].filter(Boolean))
    ).sort();

    return res.json({
      settings,
      resendConfigured: Boolean(String(process.env.RESEND_API_KEY || "").trim()),
      fromEmail: getResendFromEmailServer(),
      availableDepartments,
      manilaNow: getManilaNowParts(new Date()),
      cronEndpoint: "https://attendance.multifactors-sales.com/api/notifications/missing-punch/run",
    });
  } catch (err) {
    console.error("[GET /api/notifications/settings] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load notification settings." } });
  }
});

// PUT /api/notifications/settings — Save missing-punch email notification settings
app.put("/api/notifications/settings", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const body = req.body || {};
    const missingInTime = String(body.missing_in_time || "10:00").trim();
    const defaultInEnd = missingInTime <= "11:00" ? "11:00" : "23:59";
    const missingInEndTime = String(body.missing_in_end_time || defaultInEnd).trim();
    const missingOutTime = String(body.missing_out_time || "22:00").trim();
    const missingOutEndTime = String(body.missing_out_end_time || "23:59").trim();
    if (
      !HHMM_REGEX.test(missingInTime) ||
      !HHMM_REGEX.test(missingInEndTime) ||
      !HHMM_REGEX.test(missingOutTime) ||
      !HHMM_REGEX.test(missingOutEndTime)
    ) {
      return res.status(400).json({ error: { message: "Check times must use HH:MM (24-hour) format." } });
    }
    if (missingInEndTime < missingInTime) {
      return res.status(400).json({
        error: { message: "Missing Time-In end time must be on or after its start time." },
      });
    }
    if (missingOutEndTime < missingOutTime) {
      return res.status(400).json({
        error: { message: "Missing Time-Out end time must be on or after its start time." },
      });
    }

    const rawAdminEmails = String(body.admin_emails || "").trim();
    if (rawAdminEmails) {
      const tokens = rawAdminEmails.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
      const invalid = tokens.filter((t) => !EMAIL_REGEX.test(t));
      if (invalid.length > 0) {
        return res.status(400).json({
          error: { message: `Invalid admin email address(es): ${invalid.join(", ")}` },
        });
      }
    }

    const excludeDepts = parseExcludedDepartmentsServer(body.exclude_departments);
    const missingOutScope = body.missing_out_scope === "previous_day" ? "previous_day" : "same_day";

    await pool.query(
      `UPDATE email_notification_settings
       SET enabled = ?,
           send_to_admin = ?,
           send_to_employee = ?,
           admin_emails = ?,
           missing_in_enabled = ?,
           missing_in_time = ?,
           missing_in_end_time = ?,
           missing_out_enabled = ?,
           missing_out_time = ?,
           missing_out_end_time = ?,
           missing_out_scope = ?,
           skip_weekends = ?,
           skip_holidays = ?,
           exclude_departments = ?
       WHERE id = 1`,
      [
        body.enabled ? 1 : 0,
        body.send_to_admin !== false ? 1 : 0,
        body.send_to_employee !== false ? 1 : 0,
        rawAdminEmails,
        body.missing_in_enabled !== false ? 1 : 0,
        missingInTime,
        missingInEndTime,
        body.missing_out_enabled !== false ? 1 : 0,
        missingOutTime,
        missingOutEndTime,
        missingOutScope,
        body.skip_weekends !== false ? 1 : 0,
        body.skip_holidays !== false ? 1 : 0,
        JSON.stringify(excludeDepts),
      ]
    );

    const updated = await getEmailNotificationSettingsRow();
    return res.json({ success: true, settings: updated });
  } catch (err) {
    console.error("[PUT /api/notifications/settings] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to save notification settings." } });
  }
});

// GET /api/notifications/logs — Paginated email notification delivery history
app.get("/api/notifications/logs", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 15));
    const status = String(req.query.status || "").trim().toLowerCase();
    const type = String(req.query.type || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim();

    const clauses = [];
    const params = [];
    if (status && ["sent", "failed", "skipped"].includes(status)) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (type) {
      clauses.push("notification_type = ?");
      params.push(type);
    }
    if (search) {
      const like = `%${search}%`;
      clauses.push(
        "(target_person_name LIKE ? OR recipient_email LIKE ? OR subject LIKE ? OR provider_message_id LIKE ?)"
      );
      params.push(like, like, like, like);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total FROM email_notification_logs ${whereSql}`,
      params
    );
    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const [rows] = await pool.query(
      `SELECT id, work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, trigger_source, sent_at
       FROM email_notification_logs
       ${whereSql}
       ORDER BY sent_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    return res.json({
      data: rows || [],
      total,
      page: safePage,
      pageSize,
      totalPages,
    });
  } catch (err) {
    console.error("[GET /api/notifications/logs] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load notification logs." } });
  }
});

const VALID_NOTIFICATION_LOG_STATUSES = ["sent", "failed", "skipped"];
const VALID_NOTIFICATION_LOG_TYPES = [
  "missing_time_in",
  "missing_time_out",
  "admin_digest_in",
  "admin_digest_out",
  "leave_submitted",
  "leave_approved",
  "leave_rejected",
  "test",
];

function parseStringListParamServer(raw) {
  if (Array.isArray(raw)) {
    return raw
      .flatMap((v) => String(v || "").split(","))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  if (raw === undefined || raw === null || String(raw).trim() === "") return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function buildNotificationLogDeleteFilterServer(req) {
  const src = {
    ...(req.body && typeof req.body === "object" ? req.body : {}),
    ...(req.query && typeof req.query === "object" ? req.query : {}),
  };

  const rawStatuses = src.statuses !== undefined && src.statuses !== "" ? src.statuses : src.status;
  const statuses = Array.from(new Set(parseStringListParamServer(rawStatuses)));
  const invalidStatuses = statuses.filter((s) => !VALID_NOTIFICATION_LOG_STATUSES.includes(s));
  if (invalidStatuses.length > 0) {
    return {
      error: `Invalid status filter: ${invalidStatuses.join(", ")}. Allowed values: sent, failed, skipped.`,
    };
  }

  const rawTypes = src.types !== undefined && src.types !== "" ? src.types : src.type;
  const types = Array.from(new Set(parseStringListParamServer(rawTypes)));
  const invalidTypes = types.filter((t) => !VALID_NOTIFICATION_LOG_TYPES.includes(t));
  if (invalidTypes.length > 0) {
    return {
      error: `Invalid notification type filter: ${invalidTypes.join(", ")}.`,
    };
  }

  const rawOlderThan = src.olderThanDays;
  let olderThanDays = null;
  if (rawOlderThan !== undefined && rawOlderThan !== null && String(rawOlderThan).trim() !== "") {
    const parsedDays = Number.parseInt(rawOlderThan, 10);
    if (!Number.isInteger(parsedDays) || parsedDays <= 0 || parsedDays > 3650) {
      return { error: "olderThanDays must be a positive integer between 1 and 3650." };
    }
    olderThanDays = parsedDays;
  }

  const dateFrom = src.dateFrom ? String(src.dateFrom).trim() : "";
  const dateTo = src.dateTo ? String(src.dateTo).trim() : "";
  if (dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
    return { error: "dateFrom must use YYYY-MM-DD format." };
  }
  if (dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    return { error: "dateTo must use YYYY-MM-DD format." };
  }
  if (dateFrom && dateTo && dateTo < dateFrom) {
    return { error: "End date must be on or after start date." };
  }

  const clauses = [];
  const params = [];

  if (statuses.length > 0 && statuses.length < VALID_NOTIFICATION_LOG_STATUSES.length) {
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    params.push(...statuses);
  }
  if (types.length > 0 && types.length < VALID_NOTIFICATION_LOG_TYPES.length) {
    clauses.push(`notification_type IN (${types.map(() => "?").join(", ")})`);
    params.push(...types);
  }
  if (olderThanDays !== null) {
    clauses.push("sent_at < DATE_SUB(NOW(), INTERVAL ? DAY)");
    params.push(olderThanDays);
  }
  if (dateFrom) {
    clauses.push("work_date >= ?");
    params.push(dateFrom);
  }
  if (dateTo) {
    clauses.push("work_date <= ?");
    params.push(dateTo);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
    filters: {
      statuses,
      types,
      olderThanDays,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
    },
  };
}

// GET /api/notifications/logs/delete-preview — Count matching logs before bulk delete
app.get("/api/notifications/logs/delete-preview", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const built = buildNotificationLogDeleteFilterServer(req);
    if (built.error) {
      return res.status(400).json({ error: { message: built.error } });
    }

    const [rows] = await pool.query(
      `SELECT status, COUNT(*) AS cnt FROM email_notification_logs ${built.whereSql} GROUP BY status`,
      built.params
    );

    const breakdown = { sent: 0, failed: 0, skipped: 0 };
    let total = 0;
    for (const row of rows || []) {
      const st = String(row.status || "").toLowerCase();
      const cnt = Number(row.cnt || 0);
      total += cnt;
      if (Object.prototype.hasOwnProperty.call(breakdown, st)) {
        breakdown[st] += cnt;
      }
    }

    return res.json({
      total,
      breakdown,
      filters: built.filters,
    });
  } catch (err) {
    console.error("[GET /api/notifications/logs/delete-preview] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to preview matching notification logs." } });
  }
});

// DELETE /api/notifications/logs/:id — Delete a single notification delivery history entry
app.delete("/api/notifications/logs/:id", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const logId = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(logId) || logId <= 0 || String(logId) !== String(req.params.id).trim()) {
      return res.status(400).json({ error: { message: "Invalid notification log ID." } });
    }

    const [result] = await pool.query("DELETE FROM email_notification_logs WHERE id = ?", [logId]);
    const deletedCount = Number(result?.affectedRows || 0);
    if (deletedCount === 0) {
      return res.status(404).json({ error: { message: "Notification log entry not found." } });
    }

    return res.json({
      success: true,
      deletedId: logId,
      deletedCount,
    });
  } catch (err) {
    console.error("[DELETE /api/notifications/logs/:id] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to delete notification log." } });
  }
});

// DELETE /api/notifications/logs — Clear all or customized filtered notification delivery history entries
app.delete("/api/notifications/logs", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const built = buildNotificationLogDeleteFilterServer(req);
    if (built.error) {
      return res.status(400).json({ error: { message: built.error } });
    }

    const [result] = await pool.query(
      `DELETE FROM email_notification_logs ${built.whereSql}`,
      built.params
    );

    return res.json({
      success: true,
      deletedCount: Number(result?.affectedRows || 0),
      status: built.filters.statuses.length === 1 ? built.filters.statuses[0] : null,
      filters: built.filters,
    });
  } catch (err) {
    console.error("[DELETE /api/notifications/logs] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to clear notification logs." } });
  }
});

// POST /api/notifications/test — Send a live Resend test email to verify Gmail delivery
app.post("/api/notifications/test", requireAdmin, async (req, res) => {
  try {
    await ensureEmailNotificationTables();
    const recipientEmail = String(req.body?.recipientEmail || "").trim().toLowerCase();
    if (!EMAIL_REGEX.test(recipientEmail)) {
      return res.status(400).json({ error: { message: "Please provide a valid recipient email address." } });
    }
    const nowManila = getManilaNowParts(new Date());
    const tpl = buildTestEmailTemplate({
      recipientEmail,
      triggeredBy: req.staffUser?.email || req.staffUser?.name || "Admin",
    });

    const result = await sendResendEmailServer({
      to: recipientEmail,
      subject: tpl.subject,
      html: tpl.html,
      text: tpl.text,
    });

    await pool
      .query(
        `INSERT INTO email_notification_logs
          (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
         VALUES (?, 'test', NULL, 'Test Email', ?, ?, ?, ?, ?, NULL, 'test')`,
        [
          nowManila.dateYmd,
          recipientEmail,
          tpl.subject,
          result.ok ? "sent" : "failed",
          result.id || null,
          result.ok ? null : String(result.error || "Failed to send test email"),
        ]
      )
      .catch(() => {});

    if (!result.ok) {
      return res.status(result.statusCode >= 400 ? result.statusCode : 502).json({
        success: false,
        error: { message: result.error || "Failed to send test email via Resend." },
      });
    }

    return res.json({
      success: true,
      id: result.id,
      recipientEmail,
      fromEmail: getResendFromEmailServer(),
      message: `Test email sent to ${recipientEmail} (Resend ID: ${result.id || "ok"}).`,
    });
  } catch (err) {
    console.error("[POST /api/notifications/test] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to send test email." } });
  }
});

// POST /api/notifications/missing-punch/preview — Dry-run preview without sending any emails
app.post("/api/notifications/missing-punch/preview", requireAdmin, async (req, res) => {
  try {
    const mode = ["missing_in", "missing_out", "both", "configured", "auto"].includes(req.body?.mode)
      ? req.body.mode
      : "configured";
    const workDate =
      req.body?.workDate && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.workDate))
        ? String(req.body.workDate)
        : null;

    const preview = await runMissingPunchNotificationCheckServer({
      mode,
      workDate,
      dryRun: true,
      triggerSource: "preview",
    });
    return res.json(preview);
  } catch (err) {
    console.error("[POST /api/notifications/missing-punch/preview] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to preview missing punches." } });
  }
});

// POST /api/notifications/missing-punch/run — Execute missing-punch email check (Admin UI or cPanel Cron)
app.post("/api/notifications/missing-punch/run", requireAdminOrServiceToken, async (req, res) => {
  try {
    const isCronToken = !req.staffUser;
    const rawMode = req.body?.mode || req.query?.mode || (isCronToken ? "auto" : "configured");
    const mode = ["missing_in", "missing_out", "both", "configured", "auto"].includes(rawMode) ? rawMode : "auto";
    const rawDate = req.body?.workDate || req.query?.workDate || null;
    const workDate = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(String(rawDate)) ? String(rawDate) : null;

    const result = await runMissingPunchNotificationCheckServer({
      mode,
      workDate,
      dryRun: false,
      triggerSource: isCronToken ? "cron" : "manual",
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error("[POST /api/notifications/missing-punch/run] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to run missing-punch notifications." } });
  }
});

// ==========================================
// EMPLOYEE ABSENCE / LEAVE REQUEST API ROUTES
// ==========================================
const LEAVE_ATTENDANCE_STATUS_LABEL = "submitted a leave form.";
const OFFICIAL_LEAVE_TYPES = [
  "Sick",
  "Vacation",
  "Bereavement",
  "Time Off Without Pay",
  "Military",
  "Jury Duty",
  "Maternity/Paternity",
  "Other",
];
const VALID_LEAVE_DURATIONS = ["full_day", "half_day_am", "half_day_pm"];
const MAX_LEAVE_RANGE_DAYS = 60;
const MAX_SIGNATURE_DATA_URL_LENGTH = 2 * 1024 * 1024; // 2 MB cap for base64 signature images
const MAX_LEAVE_ATTACHMENT_DATA_URL_LENGTH = 3 * 1024 * 1024; // ~2.2 MB binary cap for medical certificates / PDFs

function sanitizeSignatureDataUrlServer(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null || String(raw).trim() === "") return { provided: true, value: null };
  const str = String(raw).trim();
  if (str.length > MAX_SIGNATURE_DATA_URL_LENGTH) {
    return { provided: true, error: "Signature image is too large (max 2 MB)." };
  }
  if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
    return { provided: true, error: "Signature must be a valid PNG, JPG, or WEBP image." };
  }
  return { provided: true, value: str };
}

function sanitizeLeaveAttachmentServer({ attachment_data, attachment_name } = {}) {
  if (attachment_data === undefined || attachment_data === null || String(attachment_data).trim() === "") {
    return { provided: false, data: null, name: null, mime: null };
  }
  const str = String(attachment_data).trim();
  if (str.length > MAX_LEAVE_ATTACHMENT_DATA_URL_LENGTH) {
    return {
      provided: true,
      error: "Supporting document is too large (max 2 MB). Please upload a smaller PDF or image.",
    };
  }
  const match = str.match(/^data:(image\/(?:png|jpeg|jpg|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/i);
  if (!match) {
    return {
      provided: true,
      error: "Supporting document must be a valid PNG, JPG, WEBP image, or PDF file.",
    };
  }
  const rawMime = match[1].toLowerCase();
  const mime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  const fallbackExt =
    mime === "application/pdf"
      ? "pdf"
      : mime === "image/png"
      ? "png"
      : mime === "image/webp"
      ? "webp"
      : "jpg";
  const cleanedName = String(attachment_name || "")
    .replace(/^.*[\\/]/, "")
    .replace(/[^\w.\- ()]/g, "_")
    .trim()
    .slice(0, 180);
  return {
    provided: true,
    data: str,
    name: cleanedName || `supporting-document.${fallbackExt}`,
    mime,
  };
}

function formatDurationLabelServer(durationType) {
  if (durationType === "half_day_am") return "Half Day (AM)";
  if (durationType === "half_day_pm") return "Half Day (PM)";
  return "Full Day";
}

function enumerateLeaveDatesServer(startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    return null;
  }
  if (startDate > endDate) return null;
  const dates = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    dates.push(cursor);
    if (dates.length > MAX_LEAVE_RANGE_DAYS) {
      return null;
    }
    cursor = shiftYmdDaysServer(cursor, 1);
  }
  return dates;
}

function isWeekendYmdServer(ymd) {
  const parts = String(ymd || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return false;
  const dow = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
  return dow === 0 || dow === 6;
}

async function fetchHolidaysForLeaveRangeServer(startDate, endDate, department = null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate || ""))) {
    return [];
  }
  try {
    const [rows] = await pool.query(
      "SELECT date, type, department, description FROM holidays WHERE date >= ? AND date <= ? ORDER BY date ASC",
      [startDate, endDate]
    );
    const deptNorm = String(department || "").trim().toLowerCase();
    return (rows || [])
      .map((h) => {
        const dStr =
          h.date instanceof Date
            ? `${h.date.getFullYear()}-${String(h.date.getMonth() + 1).padStart(2, "0")}-${String(h.date.getDate()).padStart(2, "0")}`
            : String(h.date || "").slice(0, 10);
        return {
          date: dStr,
          type: h.type || "regular",
          department: h.department ? String(h.department).trim() : "",
          description: h.description || "Holiday",
        };
      })
      .filter((h) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date)) return false;
        const hDept = h.department.toLowerCase();
        return !hDept || (deptNorm && hDept === deptNorm);
      });
  } catch (err) {
    if (err?.code !== "ER_NO_SUCH_TABLE") {
      console.warn("[fetchHolidaysForLeaveRangeServer] warning:", err.message);
    }
    return [];
  }
}

function enumerateWorkingLeaveDatesServer(startDate, endDate, { holidays = [] } = {}) {
  const allDates = enumerateLeaveDatesServer(startDate, endDate);
  if (!allDates || allDates.length === 0) return null;

  // Single-day requests always keep that date (e.g., on-call/weekend shift)
  if (allDates.length === 1) {
    return {
      allDates,
      workingDates: allDates,
      skippedWeekends: [],
      skippedHolidays: [],
    };
  }

  const holidayByDate = new Map();
  for (const h of holidays || []) {
    const dStr = String(h?.date || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dStr)) {
      holidayByDate.set(dStr, h.description || "Holiday");
    }
  }

  const workingDates = [];
  const skippedWeekends = [];
  const skippedHolidays = [];

  for (const d of allDates) {
    if (isWeekendYmdServer(d)) {
      skippedWeekends.push(d);
    } else if (holidayByDate.has(d)) {
      skippedHolidays.push({ date: d, description: holidayByDate.get(d) });
    } else {
      workingDates.push(d);
    }
  }

  return {
    allDates,
    workingDates,
    skippedWeekends,
    skippedHolidays,
  };
}

function buildLeaveAttendanceNoteServer({ leaveType, otherLeaveType, durationType, reason, managerName }) {
  const typeLabel =
    leaveType === "Other" && otherLeaveType
      ? `Other (${otherLeaveType})`
      : leaveType;
  const durLabel = formatDurationLabelServer(durationType);
  const parts = [`${typeLabel} — ${durLabel}`];
  if (managerName) parts.push(`Manager: ${managerName}`);
  if (reason) parts.push(`Reason: ${String(reason).trim().slice(0, 300)}`);
  return parts.join(" | ");
}

function normalizeLeaveRowServer(row) {
  if (!row) return null;
  const toYmd = (v) => {
    if (!v) return "";
    if (v instanceof Date) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
    }
    return String(v).slice(0, 10);
  };
  return {
    ...row,
    id: Number(row.id),
    person_id: String(row.person_id || ""),
    start_date: toYmd(row.start_date),
    end_date: toYmd(row.end_date),
    total_days: Number(row.total_days || 1),
    archived: Number(row.archived || 0),
    has_employee_signature: Boolean(
      Number(row.has_employee_signature || 0) === 1 ||
        (row.employee_signature && String(row.employee_signature).trim() !== "")
    ),
    has_manager_signature: Boolean(
      Number(row.has_manager_signature || 0) === 1 ||
        (row.manager_signature && String(row.manager_signature).trim() !== "")
    ),
    has_attachment: Boolean(
      Number(row.has_attachment || 0) === 1 ||
        (row.attachment_data && String(row.attachment_data).trim() !== "")
    ),
    attachment_name: row.attachment_name || null,
    attachment_mime: row.attachment_mime || null,
  };
}

async function withDbTransactionServer(fn) {
  if (typeof pool?.getConnection !== "function") {
    return fn(pool);
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {}
    throw err;
  } finally {
    try {
      conn.release();
    } catch (_) {}
  }
}

async function syncLeaveAttendanceRowsServer(leaveRequest, { active, workingDates = null, dbConn = pool }) {
  const leaveId = Number(leaveRequest?.id);
  if (!leaveId) return [];
  const executor = dbConn || pool;

  if (!active) {
    await executor.query(
      "UPDATE attendance SET archived = 1 WHERE leave_request_id = ?",
      [leaveId]
    );
    return [];
  }

  let dates = Array.isArray(workingDates) ? workingDates : null;
  if (!dates) {
    const holidays =
      leaveRequest.start_date !== leaveRequest.end_date
        ? await fetchHolidaysForLeaveRangeServer(
            leaveRequest.start_date,
            leaveRequest.end_date,
            leaveRequest.department
          )
        : [];
    const breakdown = enumerateWorkingLeaveDatesServer(
      leaveRequest.start_date,
      leaveRequest.end_date,
      { holidays }
    );
    dates = breakdown?.workingDates || [];
  }
  if (dates.length === 0) return [];

  const noteText = buildLeaveAttendanceNoteServer({
    leaveType: leaveRequest.leave_type,
    otherLeaveType: leaveRequest.other_leave_type,
    durationType: leaveRequest.duration_type,
    reason: leaveRequest.reason,
    managerName: leaveRequest.manager_name,
  });

  await executor.query(
    `UPDATE attendance
     SET archived = 0,
         event = 'leave',
         method = 'leave-form',
         attendance_slot = 'leave',
         status = ?,
         notes = ?
     WHERE leave_request_id = ?`,
    [LEAVE_ATTENDANCE_STATUS_LABEL, noteText, leaveId]
  );

  const [existingRows] = await executor.query(
    "SELECT attendance_work_date, device_time FROM attendance WHERE leave_request_id = ?",
    [leaveId]
  );
  const existingDates = new Set(
    (existingRows || [])
      .map((r) => {
        if (r.attendance_work_date) {
          if (r.attendance_work_date instanceof Date) {
            return `${r.attendance_work_date.getFullYear()}-${String(r.attendance_work_date.getMonth() + 1).padStart(2, "0")}-${String(r.attendance_work_date.getDate()).padStart(2, "0")}`;
          }
          return String(r.attendance_work_date).slice(0, 10);
        }
        return String(r.device_time || "").slice(0, 10);
      })
      .filter(Boolean)
  );

  const nowManila = getManilaNowParts(new Date());
  const todayManila = nowManila.dateYmd;
  const nowSec = String(new Date().getSeconds()).padStart(2, "0");
  const nowTimeHms = `${nowManila.timeHm}:${nowSec}`;

  for (const d of dates) {
    if (existingDates.has(d)) continue;
    const deviceTime = d === todayManila ? `${d} ${nowTimeHms}` : `${d} 08:00:00`;
    await executor.query(
      `INSERT INTO attendance
        (person_id, name, department, event, point, method, device_time, attendance_work_date, attendance_slot, status, archived, photo, notes, leave_request_id)
       VALUES (?, ?, ?, 'leave', NULL, 'leave-form', ?, ?, 'leave', ?, 0, NULL, ?, ?)`,
      [
        String(leaveRequest.person_id),
        leaveRequest.employee_name || null,
        leaveRequest.department || null,
        deviceTime,
        d,
        LEAVE_ATTENDANCE_STATUS_LABEL,
        noteText,
        leaveId,
      ]
    );
  }

  return dates;
}

function extractFaceTokenFromRequest(req) {
  return String(
    req.headers["x-face-token"] ||
      req.body?.verification_token ||
      req.body?.face_token ||
      req.query?.face_token ||
      ""
  ).trim();
}

// POST /api/leave-requests/submit — Employee submits an Absence / Leave Request after Face Verification
app.post("/api/leave-requests/submit", async (req, res) => {
  try {
    const faceToken = extractFaceTokenFromRequest(req);
    if (!faceToken) {
      return res.status(401).json({
        error: { message: "Face verification is required before submitting a leave form.", code: "FACE_TOKEN_REQUIRED" },
      });
    }
    const verified = verifyFaceToken(faceToken);
    if (!verified.valid || !verified.payload?.pid) {
      return res.status(401).json({
        error: { message: `Face verification expired or invalid (${verified.error || "invalid"}). Please verify your face again.`, code: "FACE_TOKEN_INVALID" },
      });
    }

    const personId = String(verified.payload.pid).trim();
    const [personRows] = await pool.query(
      "SELECT id, name, department, phone_number, email, archived FROM persons WHERE id = ? LIMIT 1",
      [personId]
    );
    const person = personRows?.[0];
    if (!person || Number(person.archived || 0) === 1) {
      return res.status(404).json({
        error: { message: "Employee record not found or archived." },
      });
    }

    const leaveTypeRaw = String(req.body?.leave_type || "").trim();
    const matchedLeaveType = OFFICIAL_LEAVE_TYPES.find(
      (t) => t.toLowerCase() === leaveTypeRaw.toLowerCase()
    );
    if (!matchedLeaveType) {
      return res.status(400).json({
        error: { message: `Please select a valid Type of Absence (${OFFICIAL_LEAVE_TYPES.join(", ")}).` },
      });
    }

    const otherLeaveType =
      matchedLeaveType === "Other"
        ? String(req.body?.other_leave_type || "").trim().slice(0, 120)
        : null;
    if (matchedLeaveType === "Other" && !otherLeaveType) {
      return res.status(400).json({
        error: { message: "Please specify the absence type when selecting Other." },
      });
    }

    const startDate = String(req.body?.start_date || "").trim();
    const endDate = String(req.body?.end_date || startDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return res.status(400).json({
        error: { message: "Valid From and To dates (YYYY-MM-DD) are required." },
      });
    }
    if (endDate < startDate) {
      return res.status(400).json({
        error: { message: "End date (To) must be on or after Start date (From)." },
      });
    }

    const rangeHolidays =
      startDate !== endDate
        ? await fetchHolidaysForLeaveRangeServer(startDate, endDate, person.department)
        : [];
    const dateBreakdown = enumerateWorkingLeaveDatesServer(startDate, endDate, {
      holidays: rangeHolidays,
    });
    if (!dateBreakdown) {
      return res.status(400).json({
        error: { message: `Leave date range cannot exceed ${MAX_LEAVE_RANGE_DAYS} days.` },
      });
    }
    const dates = dateBreakdown.workingDates;
    if (!dates || dates.length === 0) {
      return res.status(400).json({
        error: {
          message:
            "The selected date range contains only weekends or holidays (0 working days). Please select valid working date(s).",
        },
      });
    }

    let durationType = String(req.body?.duration_type || "full_day").trim().toLowerCase();
    if (!VALID_LEAVE_DURATIONS.includes(durationType)) {
      durationType = "full_day";
    }
    if (startDate !== endDate && durationType !== "full_day") {
      durationType = "full_day";
    }
    const totalDays = durationType === "full_day" ? dates.length : 0.5;

    const reason = String(req.body?.reason || "").trim();
    if (!reason) {
      return res.status(400).json({
        error: { message: "Reason for absence is required." },
      });
    }
    if (reason.length > 1000) {
      return res.status(400).json({
        error: { message: "Reason for absence must be 1,000 characters or fewer." },
      });
    }

    const managerName = String(req.body?.manager_name || "").trim().slice(0, 255) || null;
    const contactNumber =
      String(req.body?.contact_number || person.phone_number || "").trim().slice(0, 64) || null;
    const empSigCheck = sanitizeSignatureDataUrlServer(req.body?.employee_signature);
    if (empSigCheck.error) {
      return res.status(400).json({ error: { message: empSigCheck.error } });
    }
    const employeeSignature = empSigCheck.provided ? empSigCheck.value : null;

    const attachmentCheck = sanitizeLeaveAttachmentServer({
      attachment_data: req.body?.attachment_data,
      attachment_name: req.body?.attachment_name,
    });
    if (attachmentCheck.error) {
      return res.status(400).json({ error: { message: attachmentCheck.error } });
    }

    const nowManila = getManilaNowParts(new Date());
    const submittedAt = `${nowManila.dateYmd} ${nowManila.timeHm}:${String(new Date().getSeconds()).padStart(2, "0")}`;

    const txResult = await withDbTransactionServer(async (conn) => {
      // Prevent overlapping active (submitted / approved) leave forms for the same employee
      const [overlaps] = await conn.query(
        `SELECT id, start_date, end_date, status
         FROM leave_requests
         WHERE person_id = ?
           AND (archived = 0 OR archived IS NULL)
           AND LOWER(COALESCE(status, 'submitted')) IN ('submitted', 'approved')
           AND start_date <= ? AND end_date >= ?
         LIMIT 1`,
        [personId, endDate, startDate]
      );
      if (overlaps && overlaps.length > 0) {
        return { overlap: normalizeLeaveRowServer(overlaps[0]) };
      }

      const [insertResult] = await conn.query(
        `INSERT INTO leave_requests
          (person_id, employee_name, department, manager_name, leave_type, other_leave_type, start_date, end_date, duration_type, total_days, reason, contact_number, employee_signature, attachment_data, attachment_name, attachment_mime, status, submitted_at, archived)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, 0)`,
        [
          personId,
          person.name || verified.payload.name || `Employee ${personId}`,
          person.department || verified.payload.department || null,
          managerName,
          matchedLeaveType,
          otherLeaveType,
          startDate,
          endDate,
          durationType,
          totalDays,
          reason,
          contactNumber,
          employeeSignature,
          attachmentCheck.data,
          attachmentCheck.name,
          attachmentCheck.mime,
          submittedAt,
        ]
      );

      const leaveId = Number(insertResult?.insertId || 0);
      const savedLeave = normalizeLeaveRowServer({
        id: leaveId,
        person_id: personId,
        employee_name: person.name || verified.payload.name || `Employee ${personId}`,
        department: person.department || verified.payload.department || null,
        manager_name: managerName,
        leave_type: matchedLeaveType,
        other_leave_type: otherLeaveType,
        start_date: startDate,
        end_date: endDate,
        duration_type: durationType,
        total_days: totalDays,
        reason,
        contact_number: contactNumber,
        employee_signature: employeeSignature,
        attachment_data: attachmentCheck.data,
        attachment_name: attachmentCheck.name,
        attachment_mime: attachmentCheck.mime,
        has_attachment: Boolean(attachmentCheck.data),
        status: "submitted",
        admin_remarks: null,
        manager_signature: null,
        reviewed_by: null,
        reviewed_at: null,
        submitted_at: submittedAt,
        archived: 0,
      });

      const loggedDates = await syncLeaveAttendanceRowsServer(savedLeave, {
        active: true,
        workingDates: dates,
        dbConn: conn,
      });

      return { leaveRequest: savedLeave, attendanceDatesLogged: loggedDates };
    });

    if (txResult.overlap) {
      return res.status(409).json({
        error: {
          message: `You already have an active leave request (${txResult.overlap.start_date} to ${txResult.overlap.end_date}) overlapping these dates.`,
          code: "LEAVE_OVERLAP",
        },
      });
    }

    const { leaveRequest, attendanceDatesLogged } = txResult;

    // Notify company Admin / HR Gmail(s) via Resend (non-blocking; includes uploaded supporting document if present)
    let adminEmailNotification = {
      status: "skipped",
      recipients: [],
      sent: 0,
      failed: 0,
    };
    if (req.body?.send_admin_email !== false) {
      try {
        adminEmailNotification = await sendLeaveSubmittedAdminEmailServer({
          leaveRequest,
          person,
          triggerSource: "leave_submit",
        });
      } catch (emailErr) {
        console.warn("[POST /api/leave-requests/submit] Admin email notification warning:", emailErr.message);
      }
    }

    return res.status(201).json({
      success: true,
      leaveRequest,
      attendanceDatesLogged,
      skippedWeekends: dateBreakdown.skippedWeekends,
      skippedHolidays: dateBreakdown.skippedHolidays,
      attendanceStatusLabel: LEAVE_ATTENDANCE_STATUS_LABEL,
      adminEmailNotification,
    });
  } catch (err) {
    console.error("[POST /api/leave-requests/submit] Error:", err.message);
    return res.status(500).json({
      error: { message: err.message || "Failed to submit leave request." },
    });
  }
});

// GET /api/leave-requests/holidays — Face-verified employee fetches holidays in a date range for working-day preview
app.get("/api/leave-requests/holidays", async (req, res) => {
  try {
    const faceToken = extractFaceTokenFromRequest(req);
    if (!faceToken) {
      return res.status(401).json({
        error: { message: "Face verification token is required.", code: "FACE_TOKEN_REQUIRED" },
      });
    }
    const verified = verifyFaceToken(faceToken);
    if (!verified.valid || !verified.payload?.pid) {
      return res.status(401).json({
        error: { message: "Face verification expired or invalid.", code: "FACE_TOKEN_INVALID" },
      });
    }
    const startDate = String(req.query.startDate || "").trim();
    const endDate = String(req.query.endDate || startDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
      return res.status(400).json({ error: { message: "Valid startDate and endDate (YYYY-MM-DD) are required." } });
    }
    const holidays = await fetchHolidaysForLeaveRangeServer(
      startDate,
      endDate,
      verified.payload.department || null
    );
    return res.json({ success: true, holidays });
  } catch (err) {
    console.error("[GET /api/leave-requests/holidays] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load holidays." } });
  }
});

// GET /api/leave-requests/pending-count — Lightweight count of submitted leave requests for AdminSidebar badge
app.get("/api/leave-requests/pending-count", requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS pending
       FROM leave_requests
       WHERE (archived IS NULL OR archived = 0)
         AND LOWER(COALESCE(status, 'submitted')) = 'submitted'`
    );
    return res.json({ pending: Number(rows?.[0]?.pending || 0) });
  } catch (err) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      return res.json({ pending: 0 });
    }
    console.error("[GET /api/leave-requests/pending-count] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load pending leave count." } });
  }
});

// GET /api/leave-requests/my-recent — Verified employee views their recent leave requests
app.get("/api/leave-requests/my-recent", async (req, res) => {
  try {
    const faceToken = extractFaceTokenFromRequest(req);
    if (!faceToken) {
      return res.status(401).json({
        error: { message: "Face verification token is required.", code: "FACE_TOKEN_REQUIRED" },
      });
    }
    const verified = verifyFaceToken(faceToken);
    if (!verified.valid || !verified.payload?.pid) {
      return res.status(401).json({
        error: { message: "Face verification expired or invalid.", code: "FACE_TOKEN_INVALID" },
      });
    }
    const personId = String(verified.payload.pid).trim();
    const [rows] = await pool.query(
      `SELECT id, person_id, employee_name, department, manager_name, leave_type, other_leave_type,
              start_date, end_date, duration_type, total_days, reason, contact_number,
              employee_signature, attachment_name, attachment_mime,
              (attachment_data IS NOT NULL AND attachment_data != '') AS has_attachment,
              status, admin_remarks, manager_signature, reviewed_by, reviewed_at, submitted_at, archived
       FROM leave_requests
       WHERE person_id = ? AND (archived = 0 OR archived IS NULL)
       ORDER BY submitted_at DESC, id DESC
       LIMIT 10`,
      [personId]
    );

    // Lightweight manager/supervisor autocomplete suggestions (admins, managers & prior supervisor names)
    let managers = [];
    try {
      const [[mgrPersonRows], [priorMgrRows]] = await Promise.all([
        pool.query(
          `SELECT DISTINCT name
           FROM persons
           WHERE (archived = 0 OR archived IS NULL)
             AND name IS NOT NULL AND name != ''
             AND (
               LOWER(COALESCE(role, '')) IN ('admin', 'manager', 'secretary')
               OR LOWER(COALESCE(department, '')) LIKE '%manager%'
               OR LOWER(COALESCE(department, '')) LIKE '%admin%'
             )
           ORDER BY name ASC
           LIMIT 30`
        ),
        pool.query(
          `SELECT DISTINCT manager_name
           FROM leave_requests
           WHERE manager_name IS NOT NULL AND manager_name != ''
           ORDER BY manager_name ASC
           LIMIT 30`
        ),
      ]);
      const mgrSet = new Set();
      for (const r of rows || []) {
        if (r?.manager_name && String(r.manager_name).trim()) mgrSet.add(String(r.manager_name).trim());
      }
      for (const r of mgrPersonRows || []) {
        if (r?.name && String(r.name).trim()) mgrSet.add(String(r.name).trim());
      }
      for (const r of priorMgrRows || []) {
        if (r?.manager_name && String(r.manager_name).trim()) mgrSet.add(String(r.manager_name).trim());
      }
      managers = Array.from(mgrSet);
    } catch (_) {
      managers = [];
    }

    return res.json({
      success: true,
      data: (rows || []).map(normalizeLeaveRowServer),
      managers,
    });
  } catch (err) {
    console.error("[GET /api/leave-requests/my-recent] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load recent leave requests." } });
  }
});

// PATCH /api/leave-requests/:id/withdraw — Verified employee withdraws their own pending (submitted) leave request
app.patch("/api/leave-requests/:id/withdraw", async (req, res) => {
  try {
    const faceToken = extractFaceTokenFromRequest(req);
    if (!faceToken) {
      return res.status(401).json({
        error: { message: "Face verification token is required.", code: "FACE_TOKEN_REQUIRED" },
      });
    }
    const verified = verifyFaceToken(faceToken);
    if (!verified.valid || !verified.payload?.pid) {
      return res.status(401).json({
        error: { message: "Face verification expired or invalid. Please re-verify your face.", code: "FACE_TOKEN_INVALID" },
      });
    }

    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: { message: "Invalid leave request ID." } });
    }

    const [existingRows] = await pool.query("SELECT * FROM leave_requests WHERE id = ? LIMIT 1", [id]);
    if (!existingRows || existingRows.length === 0) {
      return res.status(404).json({ error: { message: "Leave request not found." } });
    }

    const existing = normalizeLeaveRowServer(existingRows[0]);
    if (String(existing.person_id) !== String(verified.payload.pid).trim()) {
      return res.status(403).json({
        error: { message: "You can only withdraw your own leave requests." },
      });
    }

    const currentStatus = String(existing.status || "submitted").toLowerCase();
    if (Number(existing.archived || 0) === 1 || currentStatus !== "submitted") {
      return res.status(409).json({
        error: {
          message: `Only pending (submitted) leave requests can be withdrawn (current status: ${currentStatus}).`,
          code: "LEAVE_NOT_WITHDRAWABLE",
        },
      });
    }

    const updated = { ...existing, status: "withdrawn" };
    await withDbTransactionServer(async (conn) => {
      await conn.query("UPDATE leave_requests SET status = 'withdrawn' WHERE id = ?", [id]);
      await syncLeaveAttendanceRowsServer(updated, { active: false, dbConn: conn });
    });

    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error("[PATCH /api/leave-requests/:id/withdraw] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to withdraw leave request." } });
  }
});

// GET /api/leave-requests — Admin paginated list of submitted leave forms
app.get("/api/leave-requests", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const search = String(req.query.search || "").trim();
    const status = String(req.query.status || "").trim().toLowerCase();
    const leaveType = String(req.query.leaveType || "").trim();
    const department = String(req.query.department || "").trim();
    const dateFilter = String(req.query.date || "").trim();
    const archivedFlag = String(req.query.archived || "0").toLowerCase();
    const showArchived = archivedFlag === "1" || archivedFlag === "true";
    const sortOrder = String(req.query.sortOrder || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";

    const clauses = [
      showArchived ? "lr.archived = 1" : "(lr.archived IS NULL OR lr.archived = 0)",
    ];
    const params = [];

    if (search) {
      const likeVal = `%${search}%`;
      clauses.push(
        "(LOWER(COALESCE(lr.employee_name, '')) LIKE LOWER(?) OR LOWER(CAST(lr.person_id AS CHAR)) LIKE LOWER(?) OR LOWER(COALESCE(lr.manager_name, '')) LIKE LOWER(?) OR LOWER(COALESCE(lr.reason, '')) LIKE LOWER(?))"
      );
      params.push(likeVal, likeVal, likeVal, likeVal);
    }
    if (["submitted", "approved", "rejected", "withdrawn"].includes(status)) {
      clauses.push("LOWER(COALESCE(lr.status, 'submitted')) = ?");
      params.push(status);
    }
    if (leaveType) {
      clauses.push("LOWER(COALESCE(lr.leave_type, '')) = LOWER(?)");
      params.push(leaveType);
    }
    if (department) {
      clauses.push("COALESCE(NULLIF(p.department, ''), lr.department) = ?");
      params.push(department);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
      clauses.push("lr.start_date <= ? AND lr.end_date >= ?");
      params.push(dateFilter, dateFilter);
    }

    const whereSql = `WHERE ${clauses.join(" AND ")}`;

    const [[countRows], [summaryRows]] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS total
         FROM leave_requests lr
         LEFT JOIN persons p ON p.id = lr.person_id
         ${whereSql}`,
        params
      ),
      pool.query(
        `SELECT LOWER(COALESCE(status, 'submitted')) AS status, COUNT(*) AS cnt
         FROM leave_requests
         WHERE (archived IS NULL OR archived = 0)
         GROUP BY LOWER(COALESCE(status, 'submitted'))`
      ),
    ]);

    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * pageSize;

    const [rows] = await pool.query(
      `SELECT lr.id, lr.person_id, lr.manager_name, lr.leave_type, lr.other_leave_type,
              lr.start_date, lr.end_date, lr.duration_type, lr.total_days, lr.reason,
              lr.contact_number, lr.attachment_name, lr.attachment_mime,
              (lr.employee_signature IS NOT NULL AND lr.employee_signature != '') AS has_employee_signature,
              (lr.manager_signature IS NOT NULL AND lr.manager_signature != '') AS has_manager_signature,
              (lr.attachment_data IS NOT NULL AND lr.attachment_data != '') AS has_attachment,
              lr.status, lr.admin_remarks, lr.reviewed_by, lr.reviewed_at,
              lr.submitted_at, lr.archived,
              COALESCE(NULLIF(p.name, ''), lr.employee_name) AS employee_name,
              COALESCE(NULLIF(p.department, ''), lr.department) AS department,
              p.email AS employee_email,
              p.phone_number AS employee_phone
       FROM leave_requests lr
       LEFT JOIN persons p ON p.id = lr.person_id
       ${whereSql}
       ORDER BY lr.submitted_at ${sortOrder}, lr.id ${sortOrder}
       LIMIT ? OFFSET ?`,
      [...params, pageSize, offset]
    );

    const counts = { submitted: 0, approved: 0, rejected: 0, withdrawn: 0, total: 0 };
    for (const s of summaryRows || []) {
      const k = String(s.status || "submitted").toLowerCase();
      const c = Number(s.cnt || 0);
      if (Object.prototype.hasOwnProperty.call(counts, k)) {
        counts[k] = c;
      }
      counts.total += c;
    }

    return res.json({
      data: (rows || []).map(normalizeLeaveRowServer),
      total,
      page: safePage,
      pageSize,
      totalPages,
      counts,
    });
  } catch (err) {
    console.error("[GET /api/leave-requests] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load leave requests." } });
  }
});

// GET /api/leave-requests/:id — Admin fetch single leave request details for PDF viewing
app.get("/api/leave-requests/:id", requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: { message: "Invalid leave request ID." } });
    }
    const [rows] = await pool.query(
      `SELECT lr.*,
              COALESCE(NULLIF(p.name, ''), lr.employee_name) AS employee_name,
              COALESCE(NULLIF(p.department, ''), lr.department) AS department,
              p.email AS employee_email,
              p.phone_number AS employee_phone,
              p.address AS employee_address
       FROM leave_requests lr
       LEFT JOIN persons p ON p.id = lr.person_id
       WHERE lr.id = ?
       LIMIT 1`,
      [id]
    );
    if (!rows || rows.length === 0) {
      return res.status(404).json({ error: { message: "Leave request not found." } });
    }
    return res.json({ data: normalizeLeaveRowServer(rows[0]) });
  } catch (err) {
    console.error("[GET /api/leave-requests/:id] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to load leave request." } });
  }
});

function formatLeaveRefNoServer(id) {
  const n = Number(id || 0);
  return n > 0 ? `AR-${String(n).padStart(6, "0")}` : "AR-000000";
}

function buildLeaveSubmittedAdminEmailTemplate({
  leaveRequest,
  person = null,
  reviewUrl = "https://attendance.multifactors-sales.com/admin/leave-requests",
}) {
  const refNo = formatLeaveRefNoServer(leaveRequest?.id);
  const name = person?.name || leaveRequest?.employee_name || "Employee";
  const empId = String(leaveRequest?.person_id || person?.id || "-");
  const dept = leaveRequest?.department || person?.department || "Unassigned";
  const managerName = leaveRequest?.manager_name || "Not specified";
  const contactNo = leaveRequest?.contact_number || person?.phone_number || "Not provided";
  const leaveTypeDisplay =
    leaveRequest?.leave_type === "Other" && leaveRequest?.other_leave_type
      ? `Other (${leaveRequest.other_leave_type})`
      : leaveRequest?.leave_type || "Leave";

  const startYmd = String(leaveRequest?.start_date || "").slice(0, 10);
  const endYmd = String(leaveRequest?.end_date || startYmd).slice(0, 10);
  const isSingleDay = !endYmd || endYmd === startYmd;
  const shortDateRange = isSingleDay
    ? formatHumanDateShortServer(startYmd)
    : `${formatHumanDateShortServer(startYmd)} – ${formatHumanDateShortServer(endYmd)}`;
  const longDateRange = isSingleDay
    ? formatHumanDateLongServer(startYmd)
    : `${formatHumanDateLongServer(startYmd)} – ${formatHumanDateLongServer(endYmd)}`;

  const totalDays = Number(leaveRequest?.total_days || 1);
  const durationDisplay = `${totalDays} ${totalDays === 1 ? "working day" : "working days"} (${formatDurationLabelServer(
    leaveRequest?.duration_type
  )})`;
  const reason = String(leaveRequest?.reason || "—").trim();
  const hasAttachment = Boolean(leaveRequest?.attachment_data || leaveRequest?.has_attachment);
  const attachmentLabel = hasAttachment
    ? `${leaveRequest?.attachment_name || "supporting-document"} (attached to this email)`
    : "None";

  const subject = `New Leave Request — ${name} (${leaveTypeDisplay}, ${shortDateRange}) [${refNo}]`;

  const textLines = [
    "Multifactors Sales — Attendance & Leave System",
    "",
    `A new Absence / Leave Request has been submitted and is awaiting HR / Manager review.`,
    "",
    `Reference No.: ${refNo}`,
    `Employee: ${name} (ID: ${empId})`,
    `Department: ${dept}`,
    `Manager / Supervisor: ${managerName}`,
    `Type of Absence: ${leaveTypeDisplay}`,
    `Dates of Absence: ${longDateRange}`,
    `Duration: ${durationDisplay}`,
    `Contact Number: ${contactNo}`,
    `Supporting Document: ${attachmentLabel}`,
    "",
    `Reason for Absence:`,
    reason,
    "",
    `Review & Approve in Admin Panel: ${reviewUrl}`,
    "",
    "This is an automated notification from Multifactors Sales Attendance System.",
  ];
  const text = textLines.join("\n");

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#237227;color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">New Absence / Leave Request Submitted</h2>
      <p style="margin:4px 0 0;font-size:12px;opacity:0.9;">Multifactors Sales — Attendance &amp; HR Management</p>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin-top:0;"><strong>${escapeHtmlServer(name)}</strong> submitted a new leave request awaiting Manager / HR review.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;">
        <tr><td style="padding:8px 12px;font-weight:700;width:165px;border-bottom:1px solid #e5e7eb;">Reference No.:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-family:monospace;font-weight:700;">${escapeHtmlServer(refNo)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Employee:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;"><strong>${escapeHtmlServer(name)}</strong> (ID: ${escapeHtmlServer(empId)})</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Department:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(dept)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Manager:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(managerName)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Type of Absence:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;"><strong style="color:#237227;">${escapeHtmlServer(leaveTypeDisplay)}</strong></td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Dates of Absence:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(longDateRange)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Duration:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(durationDisplay)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Contact Number:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(contactNo)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;">Supporting Document:</td><td style="padding:8px 12px;">${escapeHtmlServer(attachmentLabel)}</td></tr>
      </table>
      <div style="margin:16px 0;background:#f8fafc;border-left:4px solid #237227;border-radius:6px;padding:12px 14px;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#475569;margin-bottom:4px;">Reason for Absence</div>
        <div style="font-size:14px;color:#1f2937;white-space:pre-wrap;">${escapeHtmlServer(reason)}</div>
      </div>
      <div style="margin:22px 0 8px;text-align:center;">
        <a href="${escapeHtmlServer(reviewUrl)}" style="display:inline-block;padding:11px 22px;background:#237227;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;border-radius:8px;">Review &amp; Approve in Admin Panel</a>
      </div>
      <p style="margin-top:24px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
        <em>This is an automated notification from Multifactors Sales Attendance System.</em>
      </p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

async function sendLeaveSubmittedAdminEmailServer({
  leaveRequest,
  person = null,
  triggerSource = "leave_submit",
  emailSender = null,
}) {
  const workDate =
    /^\d{4}-\d{2}-\d{2}$/.test(String(leaveRequest?.start_date || "").slice(0, 10))
      ? String(leaveRequest.start_date).slice(0, 10)
      : getManilaNowParts(new Date()).dateYmd;
  const empName =
    person?.name || leaveRequest?.employee_name || `Employee ${leaveRequest?.person_id || ""}`;

  try {
    await ensureEmailNotificationTables();
  } catch (_) {}

  let recipients = [];
  try {
    const settings = await getEmailNotificationSettingsRow();
    recipients = parseEmailListServer(settings?.admin_emails || "");
  } catch (err) {
    console.warn("[sendLeaveSubmittedAdminEmailServer] settings lookup warning:", err.message);
  }
  if (recipients.length === 0) {
    recipients = ["multifactorssales@gmail.com"];
  }

  // Extract raw base64 supporting document attachment (if employee uploaded one)
  const attachments = [];
  if (leaveRequest?.attachment_data && typeof leaveRequest.attachment_data === "string") {
    const commaIdx = leaveRequest.attachment_data.indexOf(",");
    if (commaIdx > 0) {
      const b64 = leaveRequest.attachment_data.slice(commaIdx + 1).trim();
      if (b64) {
        attachments.push({
          filename: leaveRequest.attachment_name || "supporting-document.jpg",
          content: b64,
        });
      }
    }
  }

  const tpl = buildLeaveSubmittedAdminEmailTemplate({ leaveRequest, person });
  const senderFn =
    typeof emailSender === "function"
      ? emailSender
      : typeof app?.locals?.emailSender === "function"
      ? app.locals.emailSender
      : sendResendEmailServer;

  let sent = 0;
  let failed = 0;
  let lastError = null;
  let lastId = null;

  for (const recipientEmail of recipients) {
    let sendRes;
    try {
      sendRes = await senderFn({
        to: recipientEmail,
        subject: tpl.subject,
        html: tpl.html,
        text: tpl.text,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
    } catch (err) {
      sendRes = { ok: false, error: err?.message || "Unexpected email sending error." };
    }

    if (sendRes?.ok) {
      sent++;
      lastId = sendRes.id || lastId;
      await pool
        .query(
          `INSERT INTO email_notification_logs
            (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
           VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, NULL, NULL, ?)`,
          [
            workDate,
            "leave_submitted",
            String(leaveRequest?.person_id || ""),
            empName,
            recipientEmail,
            tpl.subject,
            sendRes.id || null,
            triggerSource,
          ]
        )
        .catch(() => {});
    } else {
      failed++;
      lastError = String(sendRes?.error || "Failed to send email via Resend.");
      await pool
        .query(
          `INSERT INTO email_notification_logs
            (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
           VALUES (?, ?, ?, ?, ?, ?, 'failed', NULL, ?, NULL, ?)`,
          [
            workDate,
            "leave_submitted",
            String(leaveRequest?.person_id || ""),
            empName,
            recipientEmail,
            tpl.subject,
            lastError,
            triggerSource,
          ]
        )
        .catch(() => {});
    }
  }

  return {
    status: sent > 0 ? "sent" : failed > 0 ? "failed" : "skipped",
    recipients,
    sent,
    failed,
    attachmentIncluded: attachments.length > 0,
    providerMessageId: lastId,
    error: lastError,
  };
}

function buildLeaveStatusEmailTemplate({ leaveRequest, person = null, status = "approved" }) {
  const isApproved = String(status || "").trim().toLowerCase() === "approved";
  const refNo = formatLeaveRefNoServer(leaveRequest?.id);
  const name = person?.name || leaveRequest?.employee_name || "Employee";
  const empId = String(leaveRequest?.person_id || person?.id || "-");
  const dept = leaveRequest?.department || person?.department || "Unassigned";
  const leaveTypeDisplay =
    leaveRequest?.leave_type === "Other" && leaveRequest?.other_leave_type
      ? `Other (${leaveRequest.other_leave_type})`
      : leaveRequest?.leave_type || "Leave";

  const startYmd = String(leaveRequest?.start_date || "").slice(0, 10);
  const endYmd = String(leaveRequest?.end_date || startYmd).slice(0, 10);
  const isSingleDay = !endYmd || endYmd === startYmd;
  const shortDateRange = isSingleDay
    ? formatHumanDateShortServer(startYmd)
    : `${formatHumanDateShortServer(startYmd)} – ${formatHumanDateShortServer(endYmd)}`;
  const longDateRange = isSingleDay
    ? formatHumanDateLongServer(startYmd)
    : `${formatHumanDateLongServer(startYmd)} – ${formatHumanDateLongServer(endYmd)}`;

  const totalDays = Number(leaveRequest?.total_days || 1);
  const durationDisplay = `${totalDays} ${totalDays === 1 ? "day" : "days"} (${formatDurationLabelServer(
    leaveRequest?.duration_type
  )})`;
  const reviewedBy = leaveRequest?.reviewed_by || "HR / Management";
  const reviewedOnYmd = String(leaveRequest?.reviewed_at || "").slice(0, 10);
  const reviewedOnDisplay = reviewedOnYmd
    ? formatHumanDateShortServer(reviewedOnYmd)
    : formatHumanDateShortServer(getManilaNowParts(new Date()).dateYmd);
  const comments = String(leaveRequest?.admin_remarks || "").trim();

  const statusLabel = isApproved ? "APPROVED" : "REJECTED";
  const actionVerb = isApproved ? "Approved" : "Rejected";
  const headerBg = isApproved ? "#237227" : "#dc2626";
  const statusColor = isApproved ? "#237227" : "#dc2626";
  const statusPillBg = isApproved ? "#ecfdf5" : "#fef2f2";
  const statusPillBorder = isApproved ? "#a7f3d0" : "#fecaca";

  const subject = `Leave Request ${actionVerb} — ${leaveTypeDisplay} (${shortDateRange}) [${refNo}]`;

  const attendanceNoteText = isApproved
    ? 'Attendance Note: Your attendance record for the date(s) above is logged as "submitted a leave form.", and automated Missing Time-In / Missing Time-Out reminders are paused for those date(s).'
    : "Important: The leave entry has been removed from Attendance Records for the date(s) above, and regular attendance scanning and automated Missing Time-In / Time-Out reminders will apply. Please coordinate with HR / Admin if you have any questions.";

  const textLines = [
    `Multifactors Sales — Attendance System`,
    ``,
    `Hi ${name},`,
    ``,
    `Your Absence / Leave Request has been ${statusLabel} by HR / Management.`,
    ``,
    `Reference No.: ${refNo}`,
    `Employee ID: ${empId}`,
    `Department: ${dept}`,
    `Type of Absence: ${leaveTypeDisplay}`,
    `Dates of Absence: ${longDateRange}`,
    `Duration: ${durationDisplay}`,
    `Status: ${statusLabel}`,
    `Reviewed By: ${reviewedBy}`,
    `Reviewed On: ${reviewedOnDisplay}`,
    ...(comments ? [``, `Manager Comments: ${comments}`] : []),
    ``,
    attendanceNoteText,
    ``,
    `This is an automated notification from Multifactors Sales Attendance System.`,
  ];
  const text = textLines.join("\n");

  const commentsHtml = comments
    ? `<div style="margin:16px 0;background:#f8fafc;border-left:4px solid ${headerBg};border-radius:6px;padding:12px 14px;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;color:#475569;margin-bottom:4px;">Manager Comments</div>
        <div style="font-size:14px;color:#1f2937;white-space:pre-wrap;">${escapeHtmlServer(comments)}</div>
      </div>`
    : "";

  const attendanceNoteHtml = isApproved
    ? `<div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:12px 14px;color:#065f46;font-size:13px;">
        <strong>Attendance Note:</strong> Your attendance record for the date(s) above is logged as <strong>&ldquo;submitted a leave form.&rdquo;</strong>, and automated Missing Time-In / Missing Time-Out reminders are paused for those date(s).
      </div>`
    : `<div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 14px;color:#92400e;font-size:13px;">
        <strong>Important:</strong> The leave entry has been removed from Attendance Records for the date(s) above, and regular attendance scanning and automated Missing Time-In / Time-Out reminders will apply. Please coordinate with <strong>HR / Admin</strong> if you have any questions.
      </div>`;

  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background-color:#f4f7f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:${headerBg};color:#ffffff;padding:20px 24px;">
      <h2 style="margin:0;font-size:18px;font-weight:700;">Multifactors Sales — Attendance System</h2>
    </div>
    <div style="padding:24px;line-height:1.6;font-size:14px;">
      <p style="margin-top:0;">Hi <strong>${escapeHtmlServer(name)}</strong>,</p>
      <p>Your Absence / Leave Request has been <strong style="color:${statusColor};">${statusLabel}</strong> by HR / Management.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;">
        <tr><td style="padding:8px 12px;font-weight:700;width:155px;border-bottom:1px solid #e5e7eb;">Reference No.:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-family:monospace;font-weight:700;">${escapeHtmlServer(refNo)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Employee ID:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(empId)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Department:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(dept)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Type of Absence:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(leaveTypeDisplay)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Dates of Absence:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(longDateRange)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Duration:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(durationDisplay)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Status:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;"><span style="display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:700;color:${statusColor};background:${statusPillBg};border:1px solid ${statusPillBorder};">${statusLabel}</span></td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e5e7eb;">Reviewed By:</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${escapeHtmlServer(reviewedBy)}</td></tr>
        <tr><td style="padding:8px 12px;font-weight:700;">Reviewed On:</td><td style="padding:8px 12px;">${escapeHtmlServer(reviewedOnDisplay)}</td></tr>
      </table>
      ${commentsHtml}
      ${attendanceNoteHtml}
      <p style="margin-top:24px;font-size:12px;color:#6b7280;border-top:1px solid #e5e7eb;padding-top:12px;">
        <em>This is an automated notification from Multifactors Sales Attendance System.</em>
      </p>
    </div>
  </div>
</body>
</html>`;

  return { subject, html, text };
}

async function sendLeaveDecisionEmailServer({
  leaveRequest,
  nextStatus,
  triggerSource = "leave_review",
  emailSender = null,
}) {
  const statusNorm = String(nextStatus || "").trim().toLowerCase();
  if (!["approved", "rejected"].includes(statusNorm)) {
    return { status: "not_applicable", recipientEmail: null, error: null, providerMessageId: null };
  }

  const notifType = statusNorm === "approved" ? "leave_approved" : "leave_rejected";
  const workDate =
    /^\d{4}-\d{2}-\d{2}$/.test(String(leaveRequest?.start_date || "").slice(0, 10))
      ? String(leaveRequest.start_date).slice(0, 10)
      : getManilaNowParts(new Date()).dateYmd;

  try {
    await ensureEmailNotificationTables();
  } catch (_) {}

  let person = null;
  try {
    const [pRows] = await pool.query(
      "SELECT id, name, department, email FROM persons WHERE id = ? LIMIT 1",
      [String(leaveRequest?.person_id || "")]
    );
    person = (pRows && pRows[0]) || null;
  } catch (err) {
    console.warn("[sendLeaveDecisionEmailServer] person lookup warning:", err.message);
  }

  const cleanEmail = String(person?.email || leaveRequest?.employee_email || "").trim().toLowerCase();
  const validEmail = EMAIL_REGEX.test(cleanEmail) ? cleanEmail : null;
  const empName = person?.name || leaveRequest?.employee_name || `Employee ${leaveRequest?.person_id || ""}`;

  if (!validEmail) {
    const skipMsg = "No valid email on file in Persons";
    await pool
      .query(
        `INSERT INTO email_notification_logs
          (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
         VALUES (?, ?, ?, ?, '(none)', ?, 'skipped', NULL, ?, NULL, ?)`,
        [
          workDate,
          notifType,
          String(leaveRequest?.person_id || ""),
          empName,
          `Skipped: Leave Request ${statusNorm === "approved" ? "Approved" : "Rejected"} (${formatLeaveRefNoServer(leaveRequest?.id)})`,
          skipMsg,
          triggerSource,
        ]
      )
      .catch(() => {});

    return {
      status: "skipped",
      recipientEmail: null,
      error: skipMsg,
      providerMessageId: null,
    };
  }

  const tpl = buildLeaveStatusEmailTemplate({ leaveRequest, person, status: statusNorm });
  const senderFn = typeof emailSender === "function" ? emailSender : sendResendEmailServer;

  let sendRes;
  try {
    sendRes = await senderFn({
      to: validEmail,
      subject: tpl.subject,
      html: tpl.html,
      text: tpl.text,
    });
  } catch (err) {
    sendRes = { ok: false, error: err?.message || "Unexpected email sending error." };
  }

  if (sendRes?.ok) {
    await pool
      .query(
        `INSERT INTO email_notification_logs
          (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
         VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, NULL, NULL, ?)`,
        [
          workDate,
          notifType,
          String(leaveRequest?.person_id || ""),
          empName,
          validEmail,
          tpl.subject,
          sendRes.id || null,
          triggerSource,
        ]
      )
      .catch(() => {});

    return {
      status: "sent",
      recipientEmail: validEmail,
      error: null,
      providerMessageId: sendRes.id || null,
    };
  }

  const errMsg = String(sendRes?.error || "Failed to send email via Resend.");
  await pool
    .query(
      `INSERT INTO email_notification_logs
        (work_date, notification_type, target_person_id, target_person_name, recipient_email, subject, status, provider_message_id, error_message, dedupe_key, trigger_source)
       VALUES (?, ?, ?, ?, ?, ?, 'failed', NULL, ?, NULL, ?)`,
      [
        workDate,
        notifType,
        String(leaveRequest?.person_id || ""),
        empName,
        validEmail,
        tpl.subject,
        errMsg,
        triggerSource,
      ]
    )
    .catch(() => {});

  return {
    status: "failed",
    recipientEmail: validEmail,
    error: errMsg,
    providerMessageId: null,
  };
}

// PATCH /api/leave-requests/:id/status — Admin Approve / Reject / Reset status
app.patch("/api/leave-requests/:id/status", requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: { message: "Invalid leave request ID." } });
    }
    const nextStatus = String(req.body?.status || "").trim().toLowerCase();
    if (!["submitted", "approved", "rejected"].includes(nextStatus)) {
      return res.status(400).json({ error: { message: "Status must be 'submitted', 'approved', or 'rejected'." } });
    }
    const adminRemarks =
      req.body?.admin_remarks !== undefined
        ? String(req.body.admin_remarks || "").trim().slice(0, 1000) || null
        : undefined;
    const mgrSigCheck = sanitizeSignatureDataUrlServer(req.body?.manager_signature);
    if (mgrSigCheck.error) {
      return res.status(400).json({ error: { message: mgrSigCheck.error } });
    }

    const [existingRows] = await pool.query("SELECT * FROM leave_requests WHERE id = ? LIMIT 1", [id]);
    if (!existingRows || existingRows.length === 0) {
      return res.status(404).json({ error: { message: "Leave request not found." } });
    }
    const existing = normalizeLeaveRowServer(existingRows[0]);

    const reviewerName = req.staffUser?.name || req.staffUser?.email || "Admin";
    const nowManila = getManilaNowParts(new Date());
    const reviewedAt =
      nextStatus === "submitted"
        ? null
        : `${nowManila.dateYmd} ${nowManila.timeHm}:${String(new Date().getSeconds()).padStart(2, "0")}`;
    const reviewedBy = nextStatus === "submitted" ? null : reviewerName;
    const finalRemarks = adminRemarks !== undefined ? adminRemarks : existing.admin_remarks;
    const finalManagerSignature =
      nextStatus === "submitted"
        ? null
        : mgrSigCheck.provided
        ? mgrSigCheck.value
        : existing.manager_signature || null;

    const updated = {
      ...existing,
      status: nextStatus,
      admin_remarks: finalRemarks,
      manager_signature: finalManagerSignature,
      reviewed_by: reviewedBy,
      reviewed_at: reviewedAt,
    };

    // Sync leave status and attendance log rows atomically
    const shouldKeepAttendanceActive = nextStatus !== "rejected" && Number(updated.archived || 0) === 0;
    await withDbTransactionServer(async (conn) => {
      await conn.query(
        `UPDATE leave_requests
         SET status = ?, admin_remarks = ?, manager_signature = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ?`,
        [nextStatus, finalRemarks, finalManagerSignature, reviewedBy, reviewedAt, id]
      );
      await syncLeaveAttendanceRowsServer(updated, { active: shouldKeepAttendanceActive, dbConn: conn });
    });

    // Send automated Gmail notification when approved or rejected (if status or remarks changed)
    let emailNotification = {
      status: "not_applicable",
      recipientEmail: null,
      error: null,
      providerMessageId: null,
    };
    const shouldNotify =
      req.body?.send_email !== false &&
      (nextStatus === "approved" || nextStatus === "rejected") &&
      (String(existing.status || "submitted").toLowerCase() !== nextStatus ||
        String(existing.admin_remarks || "") !== String(finalRemarks || ""));

    if (shouldNotify) {
      emailNotification = await sendLeaveDecisionEmailServer({
        leaveRequest: updated,
        nextStatus,
        triggerSource: "leave_review",
      });
    }

    return res.json({ success: true, data: updated, emailNotification });
  } catch (err) {
    console.error("[PATCH /api/leave-requests/:id/status] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to update leave request status." } });
  }
});

// PATCH /api/leave-requests/:id/archive — Admin archive / restore leave request & linked attendance rows
app.patch("/api/leave-requests/:id/archive", requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ error: { message: "Invalid leave request ID." } });
    }
    const archived = req.body?.archived ? 1 : 0;
    const [existingRows] = await pool.query("SELECT * FROM leave_requests WHERE id = ? LIMIT 1", [id]);
    if (!existingRows || existingRows.length === 0) {
      return res.status(404).json({ error: { message: "Leave request not found." } });
    }
    const existing = normalizeLeaveRowServer(existingRows[0]);
    const updated = { ...existing, archived };
    const stLower = String(updated.status || "submitted").toLowerCase();
    const shouldKeepAttendanceActive = archived === 0 && !["rejected", "withdrawn"].includes(stLower);
    await withDbTransactionServer(async (conn) => {
      await conn.query("UPDATE leave_requests SET archived = ? WHERE id = ?", [archived, id]);
      await syncLeaveAttendanceRowsServer(updated, { active: shouldKeepAttendanceActive, dbConn: conn });
    });

    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error("[PATCH /api/leave-requests/:id/archive] Error:", err.message);
    return res.status(500).json({ error: { message: err.message || "Failed to update leave request archive state." } });
  }
});

// Serve Frontend with static caching to reduce unnecessary bandwidth downloads
const staticDir = fs.existsSync(path.join(__dirname, "build"))
  ? path.join(__dirname, "build")
  : path.join(__dirname, "public");

app.use(express.static(staticDir, {
  maxAge: "30d",
  etag: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith("index.html") || filePath.endsWith(".html") || filePath.endsWith("service-worker.js")) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    } else if (filePath.includes("static")) {
      res.setHeader("Cache-Control", "public, max-age=2592000, immutable");
    }
  },
}));

app.use((req, res) => {
  if (req.path === "/api" || req.path.startsWith("/api/") || req.path === "/health" || req.path.startsWith("/health/")) {
    return res.status(404).json({ error: { message: `Endpoint not found: ${req.method} ${req.path}` } });
  }
  if (
    req.path.startsWith("/static/") ||
    req.path.startsWith("/models/") ||
    req.path.startsWith("/image/") ||
    /\.(js|css|map|wasm|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot)$/i.test(req.path)
  ) {
    return res.status(404).type("text/plain").send("Static asset not found");
  }
  const indexPath = path.join(staticDir, "index.html");
  if (!fs.existsSync(indexPath)) {
    return res.status(404).json({ error: { message: "Frontend static files are not present in backend directory." } });
  }
  return res.sendFile(indexPath);
});

if (process.env.SKIP_SERVER_LISTEN !== "1") {
  app.listen(PORT, () => {
    console.log(`Server running at port ${PORT}`);
    setTimeout(async () => {
      // Storage optimization: prune old photos before running lightweight payroll sync
      await pruneOldAttendancePhotos(PHOTO_RETENTION_DAYS);
      await regeneratePayrollPeriodsIfNeeded();
      clearHlsArtifacts();
    }, 4000);

    // Periodic daily retention cleaner (every 24 hours)
    setInterval(() => {
      pruneOldAttendancePhotos(PHOTO_RETENTION_DAYS);
    }, 24 * 60 * 60 * 1000);

    // Periodic HLS artifact cleaner (every 30 minutes)
    setInterval(() => {
      clearHlsArtifacts();
    }, 30 * 60 * 1000);

    // Automated Missing Time-In / Time-Out Email Notification Scheduler (Asia/Manila, checked every 60s)
    setInterval(() => {
      runMissingPunchNotificationCheckServer({
        mode: "auto",
        dryRun: false,
        triggerSource: "scheduler",
      }).catch((err) => {
        console.warn("[Email Notifications Scheduler] warning:", err.message);
      });
    }, 60 * 1000);
  });
} else {
  module.exports = {
    app,
    isBcryptHash,
    validatePasswordStrength,
    hashPassword,
    verifyUserPassword,
    sanitizePersonWritePayload,
    stripPasswordFromResponse,
    signStaffJwt,
    verifyStaffJwtToken,
    signFaceToken,
    verifyFaceToken,
    clearAuthUserCache,
    clearEligiblePersonsCache,
    faceTokenUsesMemory,
    parseDahuaRows,
    parseDahuaCreateTimeSec,
    dedupeDahuaAttendanceByPersonDay,
    fetchDahuaAttendanceRecordsWithFetcher,
    syncDeduplicatedAttendanceToDb,
    computeAttendanceStatusServer,
    computeAttendanceSummaryServer,
    groupFieldAttendanceCards,
    filterFieldAttendanceCardGroups,
    resolvePayrollDefaultCutoffServer,
    computePayrollAttendanceWindowServer,
    buildDashboardChartBucketsServer,
    getManilaNowParts,
    shiftYmdDaysServer,
    buildMissingTimeInEmailTemplate,
    buildMissingTimeOutEmailTemplate,
    buildAdminDigestEmailTemplate,
    detectMissingPunchesForDateServer,
    runMissingPunchNotificationCheckServer,
    sendResendEmailServer,
    LEAVE_ATTENDANCE_STATUS_LABEL,
    OFFICIAL_LEAVE_TYPES,
    enumerateLeaveDatesServer,
    enumerateWorkingLeaveDatesServer,
    buildLeaveSubmittedAdminEmailTemplate,
    sendLeaveSubmittedAdminEmailServer,
    buildLeaveStatusEmailTemplate,
    sendLeaveDecisionEmailServer,
    withDbTransactionServer,
  };
}