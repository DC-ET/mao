### 后端

- **修复 ECP Token 续期期间 LLM 重试复用旧票导致 401**：OpenAI / Responses / Anthropic 三类 LLM 适配器改为每次请求尝试前重新解析凭证，避免长请求跨过 ECP 续期后，重试仍携带已作废旧票被网关判 `INVALID_ECP_TOKEN`。
