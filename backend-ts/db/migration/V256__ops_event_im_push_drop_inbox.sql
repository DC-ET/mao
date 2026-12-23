-- 运维事件 IM 推送与收件箱拆除（技术方案 2026-12-23）：
-- 1) user_inbox_preference 改为 IM 事件门控：加失败开关与五类运维开关，存量任务/提问/审批一律置开；
-- 2) 删除收件箱专用列 system_notify_enabled / subagent_done_enabled；
-- 3) 投递表放宽 session_id、扩 terminal_phase，供运维行复用；
-- 4) 删除 digest.daily 出站订阅；
-- 5) DROP notification 与 user_digest_preference。

ALTER TABLE `user_inbox_preference`
    ADD COLUMN `task_failed_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT '任务失败 IM 推送' AFTER `task_completed_enabled`,
    ADD COLUMN `scheduled_task_paused_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT '定时任务自动暂停 IM 推送',
    ADD COLUMN `trigger_disabled_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT '触发器自动停用 IM 推送',
    ADD COLUMN `watcher_disabled_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT '哨兵自动停用 IM 推送',
    ADD COLUMN `token_disabled_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT 'Token 自动停用 IM 推送',
    ADD COLUMN `weixin_reply_window_closed_enabled` TINYINT NOT NULL DEFAULT 1 COMMENT '微信超窗降级推送';

UPDATE `user_inbox_preference`
SET `task_completed_enabled` = 1,
    `question_pending_enabled` = 1,
    `approval_pending_enabled` = 1;

ALTER TABLE `user_inbox_preference`
    DROP COLUMN `system_notify_enabled`,
    DROP COLUMN `subagent_done_enabled`;

ALTER TABLE `task_notification_delivery`
    MODIFY COLUMN `session_id` BIGINT NULL COMMENT '会话 ID；运维事件可空',
    MODIFY COLUMN `terminal_phase` VARCHAR(48) NOT NULL COMMENT '任务终态或运维 kind';

DELETE FROM `outbound_subscription` WHERE `event` = 'digest.daily';

DROP TABLE IF EXISTS `notification`;
DROP TABLE IF EXISTS `user_digest_preference`;
