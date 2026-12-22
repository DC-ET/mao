-- V248: 待绑定消息补投幂等标记从 message.metadata 挪回待绑定行自身。
--
-- 背景：恢复巡检按 `JSON_UNQUOTE(JSON_EXTRACT(message.metadata, '$.pendingBindingState')) = ?`
-- 反查已补投消息，message 表 177 万行且 JSON 表达式走不了索引，每次全表扫描 ~20s（slow.log
-- 11 天 59 次、累计 1212s）。改为在补投落库后把用户消息 id 记到待绑定行（state 有唯一索引），
-- 恢复时直接按 state 读取，不再查 message。两张表体量都很小（飞书 ~330 行），DDL 即时完成。
ALTER TABLE `feishu_pending_binding_message`
  ADD COLUMN `replayed_message_id` BIGINT NULL DEFAULT NULL COMMENT '补投已落库的用户消息 id（幂等标记）' AFTER `status`;

ALTER TABLE `dingtalk_pending_binding_message`
  ADD COLUMN `replayed_message_id` BIGINT NULL DEFAULT NULL COMMENT '补投已落库的用户消息 id（幂等标记）' AFTER `status`;
