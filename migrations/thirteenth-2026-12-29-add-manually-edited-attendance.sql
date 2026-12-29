-- =============================================================================
-- Migration 13: Track Admin-Edited Attendance Records
-- File: migrations/thirteenth-2026-12-29-add-manually-edited-attendance.sql
-- Description: Adds manually_edited flag to attendance so Dahua background sync
--              does not overwrite admin-edited times while preserving original
--              attendance method (e.g. face, card, field-site).
-- =============================================================================

SET @has_manually_edited := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attendance' AND COLUMN_NAME = 'manually_edited'
);
SET @sql_add_manually_edited := IF(
  @has_manually_edited = 0,
  'ALTER TABLE `attendance` ADD COLUMN `manually_edited` TINYINT(1) NOT NULL DEFAULT 0 AFTER `archived`',
  'SELECT 1'
);
PREPARE stmt_add_manually_edited FROM @sql_add_manually_edited;
EXECUTE stmt_add_manually_edited;
DEALLOCATE PREPARE stmt_add_manually_edited;
