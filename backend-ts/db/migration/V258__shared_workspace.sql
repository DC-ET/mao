-- 共享工作区与工作区成员（技术方案 2026-12-23）。
-- 个人会话 / 通道会话的 shared_workspace_id 保持 NULL。
--
-- 可重入：2026-12-25 部署时 message 表（296 万行 / 10.9GB）ALTER 耗时超过蓝绿健康检查
-- 窗口，新实例被停止、Flyway 未记 V258，但前置语句已提交；重跑必须跳过已存在的表 / 列 / 索引。
-- 统一使用 IF NOT EXISTS 与条件化 PREPARE（与 V241 / V248 同款写法）。

CREATE TABLE IF NOT EXISTS `shared_workspace` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `name` VARCHAR(64) NOT NULL COMMENT '共享名称，管理员可改',
  `creator_user_id` BIGINT NOT NULL,
  `workspace_path` VARCHAR(512) NOT NULL COMMENT '绝对路径，创建后不变',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_path` (`workspace_path`),
  KEY `idx_shared_workspace_creator` (`creator_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `shared_workspace_member` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `workspace_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `role` VARCHAR(16) NOT NULL COMMENT 'ADMIN / MEMBER',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_member` (`workspace_id`, `user_id`),
  KEY `idx_shared_workspace_member_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @c_session_col := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'session'
    AND COLUMN_NAME = 'shared_workspace_id'
);
SET @ddl_session_col := IF(@c_session_col = 0,
  'ALTER TABLE `session` ADD COLUMN `shared_workspace_id` BIGINT NULL COMMENT ''非空表示共享工作区会话'' AFTER `user_id`',
  'SELECT 1');
PREPARE stmt_session_col FROM @ddl_session_col;
EXECUTE stmt_session_col;
DEALLOCATE PREPARE stmt_session_col;

SET @c_session_idx := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'session'
    AND INDEX_NAME = 'idx_session_shared_workspace'
);
SET @ddl_session_idx := IF(@c_session_idx = 0,
  'ALTER TABLE `session` ADD KEY `idx_session_shared_workspace` (`shared_workspace_id`, `status`)',
  'SELECT 1');
PREPARE stmt_session_idx FROM @ddl_session_idx;
EXECUTE stmt_session_idx;
DEALLOCATE PREPARE stmt_session_idx;

SET @c_message_col := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'message'
    AND COLUMN_NAME = 'sender_user_id'
);
SET @ddl_message_col := IF(@c_message_col = 0,
  'ALTER TABLE `message` ADD COLUMN `sender_user_id` BIGINT NULL COMMENT ''用户消息发送人；助手/工具/系统消息为空'' AFTER `session_id`',
  'SELECT 1');
PREPARE stmt_message_col FROM @ddl_message_col;
EXECUTE stmt_message_col;
DEALLOCATE PREPARE stmt_message_col;

CREATE TABLE IF NOT EXISTS `session_user_state` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `session_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `unread` TINYINT NOT NULL DEFAULT 0,
  `favorite` TINYINT NOT NULL DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_session_user_state` (`session_id`, `user_id`),
  KEY `idx_session_user_state_user` (`user_id`, `favorite`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
