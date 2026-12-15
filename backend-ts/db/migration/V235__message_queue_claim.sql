-- CLAIMED 只覆盖出队到主执行真正启动的窗口。启动时与 session.RUNNING 同事务转 DELETED。
ALTER TABLE message_queue
  ADD COLUMN claimed_run_id VARCHAR(64) NULL,
  ADD COLUMN claimed_message_id BIGINT NULL,
  ADD UNIQUE KEY uk_message_queue_run (session_id, claimed_run_id),
  ADD UNIQUE KEY uk_message_queue_user_message (claimed_message_id);
