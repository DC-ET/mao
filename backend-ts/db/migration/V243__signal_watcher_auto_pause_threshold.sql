-- 信号哨兵连续失败自动停用阈值（技术方案 2026-12-19 §3.1）：
-- 每哨兵独立配置；NULL=关闭（默认，永不自动停用）。
-- 历史行不回填：上线后存量哨兵不再自动停用，旧行为需用户自己配置阈值（如 5）。
ALTER TABLE signal_watcher
  ADD COLUMN auto_pause_threshold INT NULL DEFAULT NULL
    COMMENT '连续失败自动停用阈值；NULL=关闭（永不自动停用）';
