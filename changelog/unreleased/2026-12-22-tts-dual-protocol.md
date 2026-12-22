### 后端

- **语音模型支持 OpenAI 专用 TTS 协议**：新增 `openai-speech`（`POST /audio/speech`，兼容二进制音频与网关 base64 JSON 响应）；模型新增 `tts_voice` 音色配置（仅 `audio + openai-speech` 生效，空=alloy）；默认语音模型、Agent 绑定、首个启用兜底与 `text_to_speech` 全链路放行；`text_to_speech` 支持可选 `voice` / `speed` 入参（`speed` 仅专用 TTS 支持）；`llm_call` 照常记录协议、耗时与成败，token 记 0、不产生成本（按字符计费）。

### 管理后台

- **语音模型表单与协议展示**：语音模型 API 协议收窄为「OpenAI 兼容（Chat 音频输出）」与「OpenAI 专用 TTS（/audio/speech）」两项，地址后缀随协议切换，新增「语音音色」字段（仅专用 TTS 显示）；模型列表与调用流水展示「OpenAI 专用 TTS」。

### 前端（桌面 / Web / 安卓）

- **协议汉化补项**：用量与调用流水的协议名新增「OpenAI 专用 TTS」。
