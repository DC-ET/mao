-- Agent 客户端可见角色。某 Agent 无有效行 = 全员可见（与升级前行为一致）。
CREATE TABLE IF NOT EXISTS `agent_role_visibility` (
    `id`         BIGINT PRIMARY KEY AUTO_INCREMENT,
    `agent_id`   BIGINT NOT NULL,
    `role_id`    BIGINT NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY `uk_agent_role_visibility` (`agent_id`, `role_id`),
    KEY `idx_agent_role_visibility_role` (`role_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Agent 客户端可见角色；某 Agent 无有效行 = 全员可见';
