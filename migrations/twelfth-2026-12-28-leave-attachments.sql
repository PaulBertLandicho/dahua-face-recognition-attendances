-- =============================================================================
-- Migration 12: Leave Request Supporting Document / Medical Certificate Columns
-- File: migrations/twelfth-2026-12-28-leave-attachments.sql
-- Description: Adds optional attachment_data, attachment_name, and
--              attachment_mime columns to leave_requests for medical
--              certificates and supporting leave documents.
-- =============================================================================

SET @has_att_data := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leave_requests' AND COLUMN_NAME = 'attachment_data'
);
SET @sql_add_att_data := IF(
  @has_att_data = 0,
  'ALTER TABLE `leave_requests` ADD COLUMN `attachment_data` LONGTEXT NULL AFTER `employee_signature`',
  'SELECT 1'
);
PREPARE stmt_add_att_data FROM @sql_add_att_data;
EXECUTE stmt_add_att_data;
DEALLOCATE PREPARE stmt_add_att_data;

SET @has_att_name := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leave_requests' AND COLUMN_NAME = 'attachment_name'
);
SET @sql_add_att_name := IF(
  @has_att_name = 0,
  'ALTER TABLE `leave_requests` ADD COLUMN `attachment_name` VARCHAR(255) NULL AFTER `attachment_data`',
  'SELECT 1'
);
PREPARE stmt_add_att_name FROM @sql_add_att_name;
EXECUTE stmt_add_att_name;
DEALLOCATE PREPARE stmt_add_att_name;

SET @has_att_mime := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leave_requests' AND COLUMN_NAME = 'attachment_mime'
);
SET @sql_add_att_mime := IF(
  @has_att_mime = 0,
  'ALTER TABLE `leave_requests` ADD COLUMN `attachment_mime` VARCHAR(64) NULL AFTER `attachment_name`',
  'SELECT 1'
);
PREPARE stmt_add_att_mime FROM @sql_add_att_mime;
EXECUTE stmt_add_att_mime;
DEALLOCATE PREPARE stmt_add_att_mime;
