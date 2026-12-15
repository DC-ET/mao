-- 不回填历史投递；active_run_id、主执行租约由主执行迁移维护。
ALTER TABLE `session`
  ADD COLUMN task_epoch BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN dispatch_revision BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN stopped_run_id VARCHAR(64) NULL,
  ADD COLUMN subagent_hold_reason VARCHAR(128) NULL;

ALTER TABLE subagent_execution
  ADD COLUMN parent_epoch BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN attempt_no INT NOT NULL DEFAULT 1,
  ADD COLUMN runtime_user_id BIGINT NULL,
  ADD COLUMN recovery_token VARCHAR(64) NULL,
  ADD COLUMN cancel_requested TINYINT NOT NULL DEFAULT 0,
  ADD INDEX idx_subagent_epoch_status (parent_session_id, parent_epoch, status);

CREATE TABLE subagent_result_event (
  id BIGINT NOT NULL AUTO_INCREMENT,
  parent_session_id BIGINT NOT NULL,
  parent_epoch BIGINT NOT NULL,
  execution_id BIGINT NOT NULL,
  attempt_no INT NOT NULL,
  child_session_id BIGINT NOT NULL,
  runtime_user_id BIGINT NOT NULL,
  outcome VARCHAR(16) NOT NULL,
  payload MEDIUMTEXT NOT NULL,
  state VARCHAR(16) NOT NULL,
  claimed_run_id VARCHAR(64) NULL,
  seen_at DATETIME(3) NULL,
  acknowledged_at DATETIME(3) NULL,
  reason VARCHAR(128) NULL,
  retry_count INT NOT NULL DEFAULT 0,
  next_retry_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_subagent_attempt (execution_id, attempt_no),
  KEY idx_subagent_event_parent (parent_session_id, parent_epoch, state, id),
  KEY idx_subagent_event_due (state, next_retry_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
