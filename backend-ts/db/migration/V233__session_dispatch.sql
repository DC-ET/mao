-- Session-scoped admission fence. Short transactions only; a lease never holds a DB connection.
ALTER TABLE session
  ADD COLUMN active_run_id VARCHAR(64) NULL,
  ADD COLUMN dispatch_owner VARCHAR(64) NULL,
  ADD COLUMN dispatch_lease_until DATETIME(3) NULL,
  ADD COLUMN dispatch_paused TINYINT NOT NULL DEFAULT 0,
  ADD INDEX idx_dispatch_lease (dispatch_lease_until);
