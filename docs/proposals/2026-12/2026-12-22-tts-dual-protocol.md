# 提案：语音生成双协议 —— Chat 音频输出与 OpenAI 专用 TTS

> Mao 目前只支持一套语音生成协议：把文本塞进 `/v1/chat/completions` 的 messages、带 `audio: {format}` 参数、从 `choices[0].message.audio.data` 读 base64 音频。这套「Chat 音频输出」口径能覆盖 qwen-omni 等网关模型，但接不了两类主流供给：OpenAI 官方 TTS（`gpt-4o-mini-tts` / `tts-1`，只提供 `/v1/audio/speech`），以及只暴露专用 TTS 端点的网关——实测 WorkBuddy TTS 经 Magpie 网关的 `/v1/audio/speech` 可用（200，16kHz WAV），而 Mao 用 `/v1/chat/completions` 打它必报 `400 model [workbuddy-tts] service info not found`，协议层面不匹配。本提案给语音模型（model_type=audio）引入协议可选：新增 `openai-speech`（专用 TTS，`POST /audio/speech`）协议适配器，管理后台配置语音模型时可在「OpenAI 兼容（Chat 音频输出）」与「OpenAI 专用 TTS（/audio/speech）」间选择，默认仍是前者，存量模型零变化。

- 状态：已立项（技术方案：[2026-12-22-tts-dual-protocol-technical-design.md](../../plan/2026-12/2026-12-22-tts-dual-protocol-technical-design.md)）
- 日期：2026-12-22
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中小（约 2-3 人日；1 迁移 V246；backend-ts + admin + contracts；desktop 仅汉化表补一项）
- 关联：`backend-ts/src/harness/llm/json.ts:101`（audio 参数序列化）、`backend-ts/src/harness/llm/openai-llm-adapter.ts:451`（固定拼 `/chat/completions`）、`backend-ts/src/app-llm-engine.ts:101-107`（适配器路由注册）、`backend-ts/src/harness/tool/impl/text-to-speech-tool.ts:136`（协议门禁）、`backend-ts/src/weixin/voice-synthesis.service.ts:67`、`backend-ts/src/model/model.service.ts:150,786-830`（默认模型守卫 + 连通性测试）、`backend-ts/src/model/model.repository.ts:91-100`（audio 门禁 SQL）、`backend-ts/src/harness/tool/featured-model-resolver.ts:51`、`shared/contracts/src/model.ts:26`（`ApiProtocol` 联合）、`admin/src/views/model/ModelFormDialog.vue:103-108,334,348`（协议选择与后缀提示）、`admin/src/utils/llmCallLabels.ts:60-68` 与 `desktop/src/utils/llmCallLabels.ts`（协议汉化表）

## 1. 背景与现状

| 场景 | 现状 | 证据 |
|---|---|---|
| 语音生成协议 | 仅一套：`/chat/completions` + `audio:{format}` → `message.audio.data`（base64） | `json.ts:101`、`openai-llm-adapter.ts:451`、`text-to-speech-tool.ts:168` |
| 协议路由 | `LlmAdapterFacade` 按 `api_protocol` 分发；未注册协议回落 OpenAI 适配器 | `llm-adapter-facade.ts:22-26`、`app-llm-engine.ts:101-107` |
| audio 模型门禁 | `api_protocol` 必须为空或 `openai-compatible`，其余协议「适配器不序列化 audio 字段」被拒 | `model.service.ts:146-150`、`model.repository.ts:91-100`、`featured-model-resolver.ts:51` |
| 调用方 | 三处，均已收敛到 `llmAdapter.chat` + 读 `message.audio`：`text_to_speech` 工具、微信语音回复、后台连通性测试 | `text-to-speech-tool.ts:145-171`、`voice-synthesis.service.ts:62-92`、`model.service.ts:786-830` |
| 管理后台 | audio 类型模型协议选择器复用文本模型三选项，实际只有 OpenAI 兼容可选；URL 后缀固定显示 `/chat/completions` | `ModelFormDialog.vue:103-108,334,348-356` |
| 外部供给 | OpenAI 官方 TTS 与 WorkBuddy（经 Magpie 翻译层）都只提供 `/v1/audio/speech`：`{model, input, voice, response_format}` → 二进制音频 | OpenAI Audio API；Magpie workbuddy-auth 插件实测（2026-12-22 调研） |
| 用量记录 | 三处调用都包在 `LlmCallContext.runAsync(scene=voice_synthesis)` 里，经 `RecordingLlmAdapter` 落 `llm_call` | `text-to-speech-tool.ts:145`、`llmCallLabels.ts:21` |

核心矛盾：语音生成的「协议」目前寄生在 chat 协议上（`api_protocol=openai-compatible` 隐含 Chat 音频输出），没有一个独立的语音协议维度，导致专用 TTS 端点无法表达。

## 2. 目标 / 非目标

**目标**

1. 新增语音协议 `openai-speech`：`POST {baseUrl}/audio/speech`，请求体 `{model, input, voice, response_format, speed?}`，响应为二进制音频（兼容网关返回 base64 JSON 的变体）。实现为独立适配器 `OpenAiSpeechLlmAdapter`，实现 `LlmAdapter` 接口注册进 `LlmAdapterFacade`——三个调用方（TTS 工具 / 微信语音 / 连通性测试）**一行不改**，仍走 `llmAdapter.chat`，响应统一包装成 `choices[0].message.audio{data, format}` 现有形态。
2. 管理后台语音模型表单：「API 协议」选择器对 audio 类型收窄为两项——「OpenAI 兼容（Chat 音频输出，/chat/completions）」**默认**与「OpenAI 专用 TTS（/audio/speech）」；URL 后缀提示随协议切换（`/chat/completions` ↔ `/audio/speech`）。
3. 新增可选配置「语音音色」（`tts_voice`，仅 openai-speech 协议显示；空 = `alloy`）。OpenAI `/audio/speech` 的 `voice` 必填，必须在模型上可配。
4. 门禁同步放宽：audio 模型的协议白名单从「仅 openai-compatible」扩为「openai-compatible 或 openai-speech」，涉及默认模型守卫、候选解析、仓储 SQL 三处。
5. 存量零变化：现有 audio 模型（`api_protocol` 空或 openai-compatible）行为、用量记录、连通性测试完全不变。

**非目标**

- ASR（`/audio/transcriptions`）：Mao 无语音识别模型类型，另案。
- WorkBuddy 原生私有协议（`/agenttool/v1/tts` SSE）：经 Magpie 网关翻译后即可用本协议接入，不直连。
- 工具级音色/语速参数（`text_to_speech` 入参加 voice）、流式 TTS 播放、多音色列表拉取（`/v1/audio/voices`）。
- 专用 TTS 的 token 计量：该端点按字符计费、响应无 usage，`llm_call` 记 0 token（与文生图按次记录的口径差异在用量文档标注）。
- anthropic / openai-responses 协议的 audio 支持（现状即拒绝，维持）。

## 3. 方案

### 3.1 协议枚举与路由（contracts + facade）

- `shared/contracts/src/model.ts` 的 `ApiProtocol` 联合增加 `'openai-speech'`。按跨端枚举收口规范，admin/desktop 两份 `PROTOCOL_LABELS: Record<ApiProtocol | 'unknown', string>` 漏加即编译失败（`llmCallLabels.ts` 两端各补「OpenAI 专用 TTS」）。
- `backend-ts/src/harness/llm/openai-speech-llm-adapter.ts`（新文件）实现 `LlmAdapter`：
  - `chat(request, config)`：取 `messages` 里首条非空文本（现调用方固定传单条 assistant 消息）为 `input`；`request.audio.format`（默认 wav）映射 `response_format`；`voice` 取 `config.ttsVoice`，空回落 `alloy`。
  - 响应处理：`Content-Type: audio/*` 直接收二进制；`application/json` 时尝试 `{audio:{data}}` / `{data}` / `{b64_json}` 取 base64（聚合网关变体，与 `stripDataUri` 同思路）。统一包装为 `ChatResponse{choices:[{message:{audio:{data: base64, format}}}], usage: emptyUsage()}`。
  - `stream()` 抛 `unsupported_protocol`（TTS 不进 Agent 循环流式）；鉴权复用 `llm-auth.ts`（API Key Bearer / ECP Token）与 `client-impersonation-headers.ts`；超时/重试参数沿用 `OpenAiLlmAdapter` 同款配置项。
- `app-llm-engine.ts:101-107` 的 facade Map 注册 `['openai-speech', speechLlmAdapter]`。经 `RecordingLlmAdapter` 包装，`llm_call` 的 scene/protocol/耗时记录自动成立，无需新埋点。

### 3.2 门禁放宽（三处 + 迁移谓词）

| 位置 | 现判据 | 改为 |
|---|---|---|
| `model.service.ts:150` 默认守卫 | `api_protocol` 空 = 可作 audio 默认 | 空 / `openai-compatible` / `openai-speech` 均可 |
| `featured-model-resolver.ts:51` | `'' \|\| 'openai-compatible'` | 加 `openai-speech` |
| `model.repository.ts:91-100` SQL | `api_protocol IN ('', 'openai-compatible')` | 加 `OR api_protocol = 'openai-speech'` |

`text-to-speech-tool.ts:136` 的 `unsupported_protocol` 分支同样放行 `openai-speech`（其报错文案同步改写）。V214 迁移里的历史谓词不改（已执行），运行时口径以代码为准。

### 3.3 音色配置（V246）

```sql
-- V246__llm_model_tts_voice.sql
ALTER TABLE `llm_model` ADD COLUMN `tts_voice` VARCHAR(64) NOT NULL DEFAULT '' COMMENT '语音音色（仅 api_protocol=openai-speech 生效；空=alloy）' AFTER `effort`;
```

`LlmModel` / `LlmModelConfig` / 契约 `ModelVO` 加 `ttsVoice?: string | null`，repository 读写透传。`speed`/`instructions` 不入库（非目标，字段留协议扩展位）。

### 3.4 管理后台表单（ModelFormDialog.vue）

- audio 类型：「API 协议」选项收窄为两项（`openai-compatible` 默认 / `openai-speech`），文本模型三选项不变；`anthropic`、`openai-responses` 对 audio 继续不可选。
- `apiProtocolSuffix`（:348）：audio + `openai-speech` 显示 `/audio/speech`，audio + `openai-compatible` 维持 `/chat/completions`。
- `audioDefaultDisabled`（:334）等 audio 相关 computed 按 3.2 新白名单同步。
- 新增「语音音色」输入框，仅 `modelType=audio && apiProtocol==='openai-speech'` 显示，placeholder「alloy（默认）」；提交随 payload 走 `ttsVoice`。
- `ModelListView.vue` 协议列走既有 `PROTOCOL_LABELS`，补枚举后自动生效。

### 3.5 兼容性与已知边界

- 存量 audio 模型不迁移：`api_protocol` 空 = Chat 音频输出，语义与今日一致；`openai-speech` 只对显式配置的新模型生效。
- `prompt_cache_key` 降级器是 OpenAI 适配器专属逻辑，speech 适配器无此字段，无需处理。
- `/audio/speech` 输入上限（OpenAI 4096 字符）宽于 `text_to_speech` 工具的 2000 字上限，不需要分段逻辑；微信通道 240 字裁剪在调用方已完成。
- 网关 404/400 报错文案透传时走既有 `maskSecret` 脱敏路径（speech 适配器内对齐 openai 适配器的错误包装）。

## 4. 测试

- `openai-speech-llm-adapter.spec.ts`（新）：二进制响应、base64 JSON 变体、voice 缺省回落、`response_format` 映射、鉴权头（API Key / ECP）、stream 抛错、错误脱敏。
- `llm-adapter-facade.spec.ts`：`openai-speech` 路由到 speech 适配器、未知协议仍回落。
- `text-to-speech-tool.spec.ts`：openai-speech 模型走通 / 协议门禁文案更新后的成功与失败用例。
- `model.service.spec.ts`：连通性测试对 openai-speech 模型出请求体断言（`/audio/speech` + voice）；默认模型守卫三协议白名单。
- `featured-model-resolver.spec.ts` / repository 测试：白名单放宽。
- admin：`ModelFormDialog` 协议切换 → 后缀提示 / 音色字段显隐（组件测试或 Playwright `tests/admin.spec.ts` 补一例）。
- 回归：现有 audio 模型（openai-compatible）测试全绿，`npm run build`（vue-tsc -b）两端过——`Record` 穷尽会强制两端汉化表补枚举。

## 5. 迁移与发布

- 迁移 V246（`FLYWAY_ENABLED` 启动执行），加列带 DEFAULT，无数据回填。
- CHANGELOG：`changelog/unreleased/2026-12-22-tts-dual-protocol.md`，小节 backend-ts（新协议适配器 + 门禁放宽）与 admin（表单协议选择 + 音色配置）。
- 文档同步：README.md 模型配置处补一句协议说明；`skills/mao-cli/reference/` 模型管理相关章节若列有 audio 协议口径则同步。
- 上线顺序无依赖：迁移只加列，适配器注册与门禁放宽同版本发布；未配置 openai-speech 模型时行为与旧版完全一致，可随时回滚。
