-- V219: llm_call 记录每次 chat/stream 的请求体估算字节数。
-- 口径与会话压缩的 RequestSizeEstimator 相同（约 ±3%，不含 HTTP 头）。
-- NULL = 未记录：历史行不回填；图片生成不经 chat 适配器，同样留空。
ALTER TABLE `llm_call`
    ADD COLUMN `request_bytes` BIGINT NULL
        COMMENT '请求体估算字节数（与压缩体积触发同口径）。NULL = 未记录（历史行 / 图片生成）' AFTER `total_tokens`;
