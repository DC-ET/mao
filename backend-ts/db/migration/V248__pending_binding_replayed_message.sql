-- V248: 待绑定消息补投幂等标记从 message.metadata 挪回待绑定行自身。
--
-- 背景：恢复巡检按 `JSON_UNQUOTE(JSON_EXTRACT(message.metadata, '$.pendingBindingState')) = ?`
-- 反查已补投消息，message 表 177 万行且 JSON 表达式走不了索引，每次全表扫描 ~20s（slow.log
-- 11 天 59 次、累计 1212s）。改为在补投落库后把用户消息 id 记到待绑定行（state 有唯一索引），
-- 恢复时直接按 state 读取，不再查 message。两张表体量都很小（飞书 ~330 行），DDL 即时完成。
--
-- 条件化 PREPARE：低峰 DDL 脚本可能先于 Flyway 手工加过列，重入时必须跳过而不是报
-- Duplicate column name（否则后端启动会被 Flyway 阻断）。
SET @c_feishu := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'feishu_pending_binding_message'
    AND COLUMN_NAME = 'replayed_message_id'
);
SET @ddl_feishu := IF(@c_feishu = 0,
  'ALTER TABLE `feishu_pending_binding_message` ADD COLUMN `replayed_message_id` BIGINT NULL DEFAULT NULL COMMENT ''补投已落库的用户消息 id（幂等标记）'' AFTER `status`',
  'SELECT 1');
PREPARE stmt_feishu FROM @ddl_feishu;
EXECUTE stmt_feishu;
DEALLOCATE PREPARE stmt_feishu;

SET @c_dingtalk := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'dingtalk_pending_binding_message'
    AND COLUMN_NAME = 'replayed_message_id'
);
SET @ddl_dingtalk := IF(@c_dingtalk = 0,
  'ALTER TABLE `dingtalk_pending_binding_message` ADD COLUMN `replayed_message_id` BIGINT NULL DEFAULT NULL COMMENT ''补投已落库的用户消息 id（幂等标记）'' AFTER `status`',
  'SELECT 1');
PREPARE stmt_dingtalk FROM @ddl_dingtalk;
EXECUTE stmt_dingtalk;
DEALLOCATE PREPARE stmt_dingtalk;

-- 逆运算（如需回滚）：两张表分别 DROP COLUMN replayed_message_id;