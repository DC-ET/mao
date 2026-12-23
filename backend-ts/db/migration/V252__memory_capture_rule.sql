-- 长期记忆抽取规则优化（2026-12-23 技术方案 §4.1）：
-- user_memory_capture_rule 用户自定义采集规则（一句话自然语言约束，存库、跨项目生效、只拼进抽取 prompt）。
-- 规则是配置不是事实：启停/删除为行级操作，不设条数上限（R4），仅保留单条 500 字护栏；硬删，不软删。

CREATE TABLE IF NOT EXISTS `user_memory_capture_rule` (
    `id`         BIGINT PRIMARY KEY AUTO_INCREMENT,
    `user_id`    BIGINT NOT NULL,
    `content`    VARCHAR(500) NOT NULL COMMENT '用户手写的一句话自然语言规则，已规范化（空白折叠+trim）',
    `enabled`    TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=参与抽取 prompt；0=停用但保留',
    `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
    `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX `idx_rule_user` (`user_id`, `enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
