-- V260: 会话级长期记忆快照（提示词前缀缓存稳定化）
-- 同一会话内「长期记忆」节在首次注入时冻结：会话内新抽取 / 编辑 / 淘汰记忆不再改写该节文本，
-- 只对新会话、压缩提交后生效。此前每轮都重新查 memory_item，记忆一变动就整段打掉 system 前缀。
-- 落库而非进程内存：蓝绿重启后沿用同一文本，避免部署窗口制造一次全站前缀塌陷。
CREATE TABLE IF NOT EXISTS `session_memory_snapshot` (
    `session_id`    BIGINT       NOT NULL COMMENT '会话ID（一行一会话）',
    `user_id`       BIGINT       NOT NULL COMMENT '冻结时的运行身份用户ID；与当前运行身份不一致视为无效快照',
    `project_key`   VARCHAR(255) NOT NULL DEFAULT '' COMMENT '冻结时的会话 project_key；空串=无项目级记忆',
    `memories_json` MEDIUMTEXT   NOT NULL COMMENT '冻结的 MemoryHint[] JSON（会话内注入与 manifest 同源）',
    `memories_hash` CHAR(64)     NOT NULL COMMENT 'memories_json 的 sha256（排障用）',
    `created_at`    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT '冻结时刻',
    `updated_at`    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='会话级长期记忆快照（提示词前缀缓存稳定化）';
