-- 共享工作区与工作区成员（技术方案 2026-12-23）。
-- 个人会话 / 通道会话的 shared_workspace_id 保持 NULL。

CREATE TABLE `shared_workspace` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `name` VARCHAR(64) NOT NULL COMMENT '共享名称，管理员可改',
  `creator_user_id` BIGINT NOT NULL,
  `workspace_path` VARCHAR(512) NOT NULL COMMENT '绝对路径，创建后不变',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_path` (`workspace_path`),
  KEY `idx_shared_workspace_creator` (`creator_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE `shared_workspace_member` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `workspace_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `role` VARCHAR(16) NOT NULL COMMENT 'ADMIN / MEMBER',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_member` (`workspace_id`, `user_id`),
  KEY `idx_shared_workspace_member_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE `session`
  ADD COLUMN `shared_workspace_id` BIGINT NULL COMMENT '非空表示共享工作区会话' AFTER `user_id`,
  ADD KEY `idx_session_shared_workspace` (`shared_workspace_id`, `status`);

ALTER TABLE `message`
  ADD COLUMN `sender_user_id` BIGINT NULL COMMENT '用户消息发送人；助手/工具/系统消息为空' AFTER `session_id`;

CREATE TABLE `session_user_state` (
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
