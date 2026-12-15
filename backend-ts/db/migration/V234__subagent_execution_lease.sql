-- 子执行独立于父 run；旧版本的在途执行须按切换约定先排空。
ALTER TABLE subagent_execution
  ADD COLUMN execution_owner VARCHAR(64) NULL,
  ADD COLUMN execution_lease_until DATETIME(3) NULL,
  ADD INDEX idx_subagent_lease (delivery_status, status, execution_lease_until);
