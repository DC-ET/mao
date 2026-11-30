CREATE TABLE `browser_replay_archive` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT NOT NULL COMMENT 'runtime 一级目录 uid（录制写入身份）',
  `session_id` BIGINT NOT NULL,
  `live_id` VARCHAR(32) NOT NULL COMMENT 'L<startedAt 毫秒>',
  `started_at` BIGINT NOT NULL COMMENT 'epoch ms',
  `ended_at` BIGINT NULL,
  `frame_count` INT NOT NULL DEFAULT 0,
  `duration_ms` BIGINT NULL,
  `approx_bytes` BIGINT NOT NULL DEFAULT 0,
  `truncated` TINYINT(1) NOT NULL DEFAULT 0,
  `page_url` VARCHAR(2048) NULL,
  `storage` VARCHAR(16) NOT NULL COMMENT 'oss|cos|obs',
  `bucket` VARCHAR(255) NOT NULL COMMENT '写入时固化',
  `object_prefix` VARCHAR(512) NOT NULL COMMENT '带尾斜杠',
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending|archiving|archived|failed|deleting',
  `generation` INT NOT NULL DEFAULT 1,
  `claim_token` VARCHAR(64) NULL,
  `claim_expires_at` DATETIME NULL,
  `attempts` INT NOT NULL DEFAULT 0,
  `next_retry_at` DATETIME NULL,
  `last_error` VARCHAR(1024) NULL,
  `archived_at` DATETIME NULL,
  `archive_expires_at` DATETIME NULL,
  `local_deleted_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_browser_replay_live` (`session_id`, `live_id`),
  KEY `idx_browser_replay_user_time` (`user_id`, `started_at`),
  KEY `idx_browser_replay_started` (`started_at`),
  KEY `idx_browser_replay_status_retry` (`status`, `next_retry_at`),
  KEY `idx_browser_replay_status_expire` (`status`, `archive_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='浏览器回放对象存储归档索引';

INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('browserReplay.archive.enabled', 'false', '运行环境', '浏览器回放归档开关：true=开启，false=关闭。TTL 到期先上传对象存储，成功后才删除本地。', 1, 0),
('browserReplay.archive.provider', NULL, '运行环境', '归档使用的对象存储：oss/cos/obs；复用对应 provider 凭证配置。', 1, 0),
('browserReplay.archive.bucket', NULL, '运行环境', '归档 bucket；空=使用 provider 配置的 bucket；建议独立私有 bucket。', 1, 0),
('browserReplay.archive.extraRetentionDays', '90', '运行环境', '本地删除后额外保留天数（1-365）；总保留=本地 TTL+该值。', 1, 0);

UPDATE `system_setting`
SET `description` = '浏览器回放本地保留天数：0=不按天清理本地（也不自动归档）；默认 7。保存后即时生效。'
WHERE `setting_key` = 'harness.cleanup.browserReplayTtlDays';
