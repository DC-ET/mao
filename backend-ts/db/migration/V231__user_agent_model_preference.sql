-- 用户 × Agent 级默认模型偏好（技术方案 2026-12-15 §4）
CREATE TABLE `user_agent_model_preference` (
  `id`         BIGINT NOT NULL AUTO_INCREMENT,
  `user_id`    BIGINT NOT NULL,
  `agent_id`   BIGINT NOT NULL,
  `model_id`   BIGINT NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_agent` (`user_id`, `agent_id`),
  KEY `idx_agent` (`agent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户级 Agent 默认模型偏好';

INSERT IGNORE INTO `system_setting`
  (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('userModelPreference.enabled', 'true', 'Agent 与模型',
 '允许用户在客户端为每个 Agent 设置个人默认模型；关闭后配置保留但不生效', 1, 0);
