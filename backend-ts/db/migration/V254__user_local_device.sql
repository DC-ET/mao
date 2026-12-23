-- 用户本地执行端设备清单（技术方案 2026-12-23）：桌面客户端 / mao-agent 在 WS auth
-- 成功后 upsert。在线态不落库，列表接口用注册表现算。移除为硬删，下次连上再 INSERT。
CREATE TABLE `user_local_device` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT NOT NULL,
  `device_id` VARCHAR(64) NOT NULL,
  `device_name` VARCHAR(128) NOT NULL,
  `platform` VARCHAR(32) NOT NULL,
  `client_version` VARCHAR(32) NULL,
  `last_client_type` VARCHAR(16) NOT NULL COMMENT 'electron / cli，最后一次登记的执行端类型',
  `default_workspace` VARCHAR(512) NULL COMMENT '该设备上报的默认目录绝对路径',
  `shell_path` VARCHAR(255) NULL,
  `os_version` VARCHAR(255) NULL,
  `last_seen_at` DATETIME NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_device` (`user_id`, `device_id`),
  KEY `idx_user_id` (`user_id`)
) COMMENT='用户本地执行端设备清单（桌面 / mao-agent）';
