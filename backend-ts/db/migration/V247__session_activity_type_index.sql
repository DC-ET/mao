-- V247: session_activity 按 type 过滤的播报查询索引（selectBySessionAndType / BeforeId）。
--
-- 背景：progress_note 查询形状为 `WHERE session_id = ? AND type = ? ORDER BY id DESC LIMIT ?`，
-- 原索引只有 idx_session_created (session_id, created_at)，type 无法过滤/排序，实测扫描
-- 93 万行、单次最长 5.2s（slow.log 26 次）。补 (session_id, type, id) 等值前缀 + id 排序。
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'session_activity'
    AND INDEX_NAME = 'idx_session_activity_session_type_id'
);
SET @ddl := IF(@idx_exists = 0,
  'ALTER TABLE `session_activity` ADD INDEX `idx_session_activity_session_type_id` (`session_id`, `type`, `id`)',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需回滚）：ALTER TABLE `session_activity` DROP INDEX `idx_session_activity_session_type_id`;
