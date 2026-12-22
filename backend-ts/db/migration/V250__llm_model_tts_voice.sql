-- 模型新增语音音色配置（技术方案 2026-12-22 语音生成双协议 §4.5）。
-- 仅 model_type=audio 且 api_protocol=openai-speech 生效；空串 = alloy 默认。
ALTER TABLE `llm_model`
  ADD COLUMN `tts_voice` VARCHAR(64) NOT NULL DEFAULT ''
    COMMENT '语音音色（仅 api_protocol=openai-speech 生效；空=alloy）' AFTER `effort`;
