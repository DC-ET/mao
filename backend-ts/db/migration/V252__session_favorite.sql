-- V252: 会话收藏标记（技术方案 2026-12-23 会话收藏）。
--
-- 背景：V001 初始表的 is_favorite 已在 V173（0.0.351）随旧收藏/置顶功能一并移除，
-- 本次按需求重新引入收藏（不带置顶）。收藏视图只查 user_id + is_favorite = 1 + ACTIVE，
-- 单用户会话量级可控，先走 idx_user 不另建索引。
-- 注意：session 表目前约 1 万行级，加列请安排在低峰。
SET @col_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'session'
    AND COLUMN_NAME = 'is_favorite'
);
SET @ddl := IF(@col_exists = 0,
  'ALTER TABLE `session` ADD COLUMN `is_favorite` TINYINT NOT NULL DEFAULT 0 COMMENT ''是否收藏（1=收藏）'' AFTER `status`',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需回滚）：ALTER TABLE `session` DROP COLUMN `is_favorite`;
