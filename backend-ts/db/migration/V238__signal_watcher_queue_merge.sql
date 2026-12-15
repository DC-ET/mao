-- 信号哨兵相邻排队消息追加合并（技术方案 2026-12-15 §3.1）
-- signal_watcher_id：稳定的哨兵主键，用于识别「同一个哨兵」的连续触发；NULL 表示非哨兵入队，
--   历史行不回填（无身份的行不参与合并）。
-- signal_single_triggered_at：尚未合并的单条哨兵消息的原始触发时间；首次合并时写入正文头部并清空。
-- 不加索引：仍按会话与状态取唯一队尾再比 ID，不按哨兵检索。
ALTER TABLE message_queue
  ADD COLUMN signal_watcher_id BIGINT NULL,
  ADD COLUMN signal_single_triggered_at DATETIME NULL;
