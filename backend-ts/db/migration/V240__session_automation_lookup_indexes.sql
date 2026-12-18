-- 会话侧边栏自动化查询索引：
-- 1. scheduled_task 按 (user_id, session_id, deleted) 查当前会话绑定的定时任务
-- 2. signal_watcher_check 按 triggered_session_id 反查触发过当前会话的信号哨兵（含 NEW_SESSION 模式）
CREATE INDEX `idx_scheduled_task_user_session`
  ON `scheduled_task` (`user_id`, `session_id`, `deleted`);

CREATE INDEX `idx_check_triggered_session`
  ON `signal_watcher_check` (`triggered_session_id`);
