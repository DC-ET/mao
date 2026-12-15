-- 模型决定与渠道投递分开确认。AUTHORIZED 仅固定原授权；同事务保存回复后才转为可投递的 PENDING。
-- 不复制消息或凭据；next_attempt_at 在 SENDING 时表示投递租约到期时间。
CREATE TABLE background_review_delivery (
  id BIGINT NOT NULL AUTO_INCREMENT,
  session_id BIGINT NOT NULL,
  run_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  task_epoch BIGINT NOT NULL,
  runtime_user_id BIGINT NOT NULL,
  source VARCHAR(16) NOT NULL,
  origin_at DATETIME(3) NOT NULL,
  target_hash CHAR(64) NOT NULL,
  message_id BIGINT NULL,
  content_hash CHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'AUTHORIZED',
  next_part INT NOT NULL DEFAULT 0,
  attempts INT NOT NULL DEFAULT 0,
  claim_token CHAR(36) NULL,
  next_attempt_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_review_delivery_run (session_id, run_id),
  KEY idx_review_delivery_due (next_attempt_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
