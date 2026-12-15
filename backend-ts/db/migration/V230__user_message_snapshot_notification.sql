ALTER TABLE `task_notification_delivery`
    ADD COLUMN `user_message_snapshot` VARCHAR(500) NULL COMMENT '触发本轮任务的用户消息快照（发送时读快照，不查最新消息）' AFTER `title_snapshot`;
