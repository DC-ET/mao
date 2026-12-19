-- 触发类任务（定时任务/信号哨兵/子代理结果回传）通道进度卡执行账本（方案 2026-12-19 §7）。
-- 一次触发的「建卡 → 更新 → 终态/兜底」全生命周期记账：结果推送去重、崩溃恢复、
-- 旧执行迟到事件防护都以本表为准。仅加表/加列，不做存量回填。

CREATE TABLE IF NOT EXISTS `channel_run_progress` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `channel` VARCHAR(16) NOT NULL COMMENT 'feishu / dingtalk',
  `session_id` BIGINT NOT NULL,
  `execution_id` VARCHAR(64) NOT NULL COMMENT 'runExecution executionId / background review runId',
  `trigger_kind` VARCHAR(24) NOT NULL COMMENT 'SCHEDULED / SIGNAL / BACKGROUND_REVIEW',
  `trigger_ref` VARCHAR(128) NULL COMMENT '定时任务 id / 哨兵 id / 回传 runId',
  `trigger_label` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '触发来源展示文案（触发时快照，不随改名回刷）',
  `bot_id` BIGINT NULL,
  `card_id` VARCHAR(128) NULL COMMENT '飞书 message_id / 钉钉 outTrackId',
  `target_hash` CHAR(64) NOT NULL COMMENT '通道目标绑定指纹，终态回退/恢复前重算匹配',
  `owner_user_id` BIGINT NULL,
  `state` VARCHAR(24) NOT NULL DEFAULT 'CREATING' COMMENT 'CREATING/RUNNING/CARD_FINAL/FALLBACK_REQUIRED/FALLBACK_SENDING/FALLBACK_SENT/FAILED/CANCELLED',
  `message_id` BIGINT NULL COMMENT '终态对应的 ASSISTANT message id',
  `error` VARCHAR(500) NULL,
  `attempts` INT NOT NULL DEFAULT 0,
  `next_retry_at` DATETIME(3) NULL,
  `started_at` DATETIME(3) NOT NULL,
  `finished_at` DATETIME(3) NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_channel_run_progress_exec` (`channel`, `session_id`, `execution_id`),
  KEY `idx_channel_run_progress_due` (`state`, `next_retry_at`),
  KEY `idx_channel_run_progress_session` (`session_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='触发任务通道进度卡执行账本';

-- 两通道活跃映射绑定执行：恢复/回调据此区分旧执行迟到事件与当前执行。
ALTER TABLE `feishu_progress_card`
  ADD COLUMN `execution_id` VARCHAR(64) NULL COMMENT '建卡执行的 executionId（NULL=旧数据/入站路径）',
  ADD COLUMN `trigger_kind` VARCHAR(24) NULL,
  ADD COLUMN `trigger_label` VARCHAR(255) NULL;

ALTER TABLE `dingtalk_progress_card`
  ADD COLUMN `execution_id` VARCHAR(64) NULL COMMENT '建卡执行的 executionId（NULL=旧数据/入站路径）',
  ADD COLUMN `trigger_kind` VARCHAR(24) NULL,
  ADD COLUMN `trigger_label` VARCHAR(255) NULL;
