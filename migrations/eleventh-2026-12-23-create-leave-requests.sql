-- =============================================================================
-- Migration 11: Employee Absence / Leave Request Forms
-- File: migrations/eleventh-2026-12-23-create-leave-requests.sql
-- Description: Creates the leave_requests table (mirroring the official
--              Multifactors Sales Absence Request form) and adds
--              leave_request_id to attendance for bidirectional syncing.
-- =============================================================================

CREATE TABLE IF NOT EXISTS `leave_requests` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `person_id` VARCHAR(191) NOT NULL,
  `employee_name` VARCHAR(255) NOT NULL,
  `department` VARCHAR(255) NULL,
  `manager_name` VARCHAR(255) NULL,
  `leave_type` VARCHAR(64) NOT NULL,
  `other_leave_type` VARCHAR(120) NULL,
  `start_date` DATE NOT NULL,
  `end_date` DATE NOT NULL,
  `duration_type` VARCHAR(32) NOT NULL DEFAULT 'full_day',
  `total_days` DECIMAL(5, 2) NOT NULL DEFAULT 1.00,
  `reason` TEXT NOT NULL,
  `contact_number` VARCHAR(64) NULL,
  `employee_signature` LONGTEXT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'submitted',
  `admin_remarks` TEXT NULL,
  `manager_signature` LONGTEXT NULL,
  `reviewed_by` VARCHAR(255) NULL,
  `reviewed_at` DATETIME NULL,
  `submitted_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `archived` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  KEY `idx_leave_person_dates` (`person_id`, `start_date`, `end_date`),
  KEY `idx_leave_status_submitted` (`status`, `submitted_at`),
  KEY `idx_leave_dates` (`start_date`, `end_date`),
  CONSTRAINT `fk_leave_requests_person_id` FOREIGN KEY (`person_id`) REFERENCES `persons` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Add leave_request_id column to attendance if it does not exist yet
SET @has_leave_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance' AND COLUMN_NAME = 'leave_request_id'
);
SET @sql_add_leave_col := IF(
  @has_leave_col = 0,
  'ALTER TABLE `attendance` ADD COLUMN `leave_request_id` BIGINT NULL AFTER `photo`',
  'SELECT 1'
);
PREPARE stmt_add_leave_col FROM @sql_add_leave_col;
EXECUTE stmt_add_leave_col;
DEALLOCATE PREPARE stmt_add_leave_col;

SET @has_leave_idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance' AND INDEX_NAME = 'idx_attendance_leave_request'
);
SET @sql_add_leave_idx := IF(
  @has_leave_idx = 0,
  'CREATE INDEX `idx_attendance_leave_request` ON `attendance` (`leave_request_id`)',
  'SELECT 1'
);
PREPARE stmt_add_leave_idx FROM @sql_add_leave_idx;
EXECUTE stmt_add_leave_idx;
DEALLOCATE PREPARE stmt_add_leave_idx;
