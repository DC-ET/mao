-- 信号哨兵忙时行为（技术方案 2026-12-19 §3.1）：
-- signal_watcher.busy_mode：QUEUE=排队（默认，保持现状）/ INTERRUPT=插队纠偏；
--   仅 REUSE_SESSION / SPECIFIED_SESSION 可配，NEW_SESSION 恒为 QUEUE。历史行默认即排队，无需回填。
-- message_queue.signal_interrupt：1=插队哨兵消息（队首插入、不参与同源合并、回补保留标记），
--   内部字段，不暴露到 REST/WS/CLI；历史行默认 0。
ALTER TABLE signal_watcher
  ADD COLUMN busy_mode VARCHAR(16) NOT NULL DEFAULT 'QUEUE'
    COMMENT '忙时行为：QUEUE=排队（默认） / INTERRUPT=插队纠偏';

ALTER TABLE message_queue
  ADD COLUMN signal_interrupt TINYINT(1) NOT NULL DEFAULT 0
    COMMENT '插队哨兵消息标记：1=队首插队、不参与同源合并（内部字段）';
