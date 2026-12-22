-- V251: message 的会话排序索引 (session_id, deleted, created_at, id)。
--
-- 背景：listBySession `WHERE session_id=? AND deleted=0 ORDER BY created_at ASC, id ASC`
-- 现有索引 (session_id, deleted, id) 不满足 created_at 排序 → Using filesort（长期单会话
-- 3 万条 / 98MB 时整段排序）；selectThroughMessage / selectRange 等按 created_at 排序的
-- 会话查询同样受益。等值前缀在前、排序/范围列在后，InnoDB 末尾隐含主键 id 可省去显式 id 排序。
--
-- 注意：message 约 177 万行 / 9GB，上表 DDL 请安排在低峰并监控（同 V246/V241 的大表 DDL 规范）。
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'message'
    AND INDEX_NAME = 'idx_message_session_deleted_created_id'
);
SET @ddl := IF(@idx_exists = 0,
  'ALTER TABLE `message` ADD INDEX `idx_message_session_deleted_created_id` (`session_id`, `deleted`, `created_at`, `id`)',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需回滚）：ALTER TABLE `message` DROP INDEX `idx_message_session_deleted_created_id`;
