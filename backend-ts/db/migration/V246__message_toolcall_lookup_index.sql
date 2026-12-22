-- V246: 按 tool_call_id 精确取 TOOL 消息的查询索引（selectToolMessageByCallId）。
--
-- 背景：该查询按 session_id + deleted + role + tool_call_id 等值过滤，原先无 tool_call_id
-- 索引，叠加 ORDER BY id ASC LIMIT 1，优化器为免排序改为倒序扫 PRIMARY，命中不到就扫完
-- 整表（177 万行 / 单次最长 88s）；而每个工具结果落库（upsertToolResult）都会调它，
-- 是连接池饱和的最大来源（slow.log 11 天 5762 次、累计 26559s）。
--
-- 索引设计：(session_id, deleted, role, tool_call_id) 四个等值前缀；InnoDB 二级索引末尾
-- 隐含主键 id，ORDER BY id ASC LIMIT 1 可直接按索引顺序取首条，无需 filesort。
--
-- 注意：message 约 177 万行 / 9GB，上表 DDL 请安排在低峰并监控（V241 曾因大表 DDL
-- 长时间阻塞读写），勿在业务高峰随启动自动执行。
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'message'
    AND INDEX_NAME = 'idx_message_session_deleted_role_toolcall'
);
SET @ddl := IF(@idx_exists = 0,
  'ALTER TABLE `message` ADD INDEX `idx_message_session_deleted_role_toolcall` (`session_id`, `deleted`, `role`, `tool_call_id`)',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需回滚）：ALTER TABLE `message` DROP INDEX `idx_message_session_deleted_role_toolcall`;
