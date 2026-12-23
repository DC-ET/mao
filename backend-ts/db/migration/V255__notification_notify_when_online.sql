ALTER TABLE `user_task_notification_preference`
  ADD COLUMN `notify_when_online` TINYINT(1) NOT NULL DEFAULT 0
    COMMENT '客户端在线时也发送推送：0=否，1=是';
