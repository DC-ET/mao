# 语音生成双协议（Chat 音频输出 + OpenAI 专用 TTS）技术方案

- 日期：2026-12-22
- 状态：已实施（2026-12-22）
- 关联提案：[语音生成双协议](../../proposals/2026-12/2026-12-22-tts-dual-protocol.md)
- 范围：backend-ts + admin + shared/contracts + 文档；desktop 仅协议汉化表；不新增 android 原生改动
- 关联代码：`shared/contracts/src/model.ts`、`backend-ts/src/harness/llm/openai-llm-adapter.ts`、`backend-ts/src/harness/llm/llm-adapter-facade.ts`、`backend-ts/src/app-llm-engine.ts`、`backend-ts/src/create-app.ts`、`backend-ts/src/model/model.service.ts`、`backend-ts/src/model/model.repository.ts`、`backend-ts/src/agent/agent.service.ts`、`backend-ts/src/harness/tool/featured-model-resolver.ts`、`backend-ts/src/harness/tool/impl/text-to-speech-tool.ts`、`backend-ts/src/weixin/voice-synthesis.service.ts`、`admin/src/views/model/ModelFormDialog.vue`

## 0. 决策记录（2026-12-22 与需求方逐项确认）

| # | 议题 | 定稿 |
|---|---|---|
| D1 | 协议建模 | 复用 `llm_model.api_protocol`，在契约 `ApiProtocol` 新增 `'openai-speech'`；入库显式保存 `openai-speech`，不新增独立 `tts_protocol` 字段 |
| D2 | 适配层落点 | 新增独立 `OpenAiSpeechLlmAdapter` 实现 `LlmAdapter`，注册进 `LlmAdapterFacade` 协议 Map；响应统一包装成现有 `choices[0].message.audio{data, format}` 形态 |
| D3 | 协议适用范围 | `openai-speech` 仅允许 `modelType=audio`；管理后台表单收窄，后端 `model.service` 创建/修改同步拒绝非 audio 配 `openai-speech` |
| D4 | 音色配置形态 | 模型级 `tts_voice` 为自由文本（VARCHAR(64)），空值回落 `alloy`；表单占位「alloy（默认）」并给常用音色提示，不限制为固定下拉 |
| D5 | 工具入参范围（新增） | `text_to_speech` 新增可选 `voice` 与 `speed` 入参（原提案列为非目标，本轮确认纳入） |
| D6 | 工具 voice 作用范围 | 两种协议都生效：工具显式传 `voice` 时写入 `request.audio.voice`，`openai-compatible` 原样透传，`openai-speech` 映射到请求体 `voice` |
| D7 | 模型级音色作用范围 | 模型 `tts_voice` 仅 `openai-speech` 适配器读取；`openai-compatible` 模型不自动注入 voice，存量行为零变化 |
| D8 | 其余参数边界 | `speed` 仅工具级、不存模型；`instructions`、流式播放、`/v1/audio/voices` 列表拉取本次均不做 |
| D9 | 工具 speed 作用范围 | 仅 `openai-speech` 消费（请求体 `speed`，0.25~4.0，缺省不发送）；对 `openai-compatible` 模型显式传 `speed` 返回参数错误 |
| D10 | 响应兼容 | 支持标准二进制音频（`audio/*`）与网关 base64 JSON 变体（`{audio:{data}}` / `{data}` / `{b64_json}`，兼容 data URI 前缀）；错误体脱敏透传 |
| D11 | 失败与回退 | 不做跨协议自动回退；429/5xx 沿用 `OpenAiLlmAdapter` 同款重试与超时配置；`stream()` 抛 `unsupported_protocol` |
| D12 | 用量口径 | `llm_call` 照常落记录（scene、protocol、耗时、成功/失败），token 记 0、成本不产生（未配价时 `cost_micros` 为 NULL，聚合忽略）；文档注明该协议按字符计费、响应无 usage |
| D13 | 默认与存量 | 新建 audio 模型默认协议仍为 `openai-compatible`；存量零迁移，仅 V246 增加 `tts_voice` 列（默认空串） |
| D14 | 门禁放行范围 | 默认语音模型、Agent 绑定语音模型、无默认时首个启用语音模型兜底，三条解析路径全链路放行 `openai-speech` |
| D15 | 工具 voice schema | 自由字符串 + 描述给示例，仅做 trim 与长度 ≤64 校验；`speed` 声明为 number（0.25~4），不传默认 1.0 |

**与提案的差异（以本表与正文为准）**：

1. 提案「三个调用方一行不改」不准确：调用形态确实不变（仍 `llmAdapter.chat` + 读 `message.audio`），但 `LlmModelConfig` 需新增 `ttsVoice` 并在三处配置构造点透传（`text-to-speech-tool.ts`、`voice-synthesis.service.ts`、`model.service.ts` 连通性测试），否则 speech 适配器拿不到模型音色。
2. 提案漏列第四处协议门禁：`backend-ts/src/agent/agent.service.ts` 的 `requireFeaturedModel` 也校验 audio 协议，必须同步放行 `openai-speech`，否则 Agent 无法绑定专用 TTS 模型。
3. 连通性测试走 `create-app.ts` 的 `llmChatClients`（`LlmChatClient`），不是 harness 的 `LlmAdapterFacade`；需在两个装配点分别注册 speech 适配器/客户端。
4. 工具级 `voice` / `speed` 入参为本次新增范围；其余提案非目标维持不做。

## 1. 需求背景

### 1.1 现状（代码事实）

| 场景 | 现状 | 证据 |
|---|---|---|
| 语音生成协议 | 仅一套：`/chat/completions` + `audio:{format}` → `message.audio.data`（base64） | `backend-ts/src/harness/llm/json.ts:101`、`openai-llm-adapter.ts:451`、`text-to-speech-tool.ts:145-171` |
| 协议路由 | `LlmAdapterFacade` 按 `api_protocol` 分发，未注册协议回落 OpenAI 适配器；连通性测试另有 `llmChatClients` Map | `llm-adapter-facade.ts:22-26`、`app-llm-engine.ts:101-107`、`create-app.ts:516-525` |
| 协议枚举 | `ApiProtocol = 'openai-compatible' \| 'anthropic' \| 'openai-responses' \| 'jev-decisions'`；`openai-compatible` 入库归一为 `''` | `shared/contracts/src/model.ts:26`、`model.service.ts:158-170` |
| audio 门禁 | 共五处只认 `''` / `openai-compatible`：默认模型守卫、Agent 绑定校验、特色工具解析、仓储 SQL、TTS 工具协议门禁 | `model.service.ts:149-154`、`agent.service.ts:330-333`、`featured-model-resolver.ts:49-51`、`model.repository.ts:86-113`、`text-to-speech-tool.ts:136-138` |
| 调用方 | 三处音频调用：`text_to_speech` 工具、微信语音回复、后台连通性测试；均读 `message.audio` | `text-to-speech-tool.ts:145-171`、`voice-synthesis.service.ts:62-92`、`model.service.ts:745-848` |
| 管理后台 | audio 类型协议选择器复用文本模型三选项，实际只有 OpenAI 兼容可用；URL 后缀固定 `/chat/completions` | `admin/src/views/model/ModelFormDialog.vue:102-108,332-356` |
| 外部供给 | OpenAI 官方 TTS（`gpt-4o-mini-tts` / `tts-1`）与 WorkBuddy（经 Magpie 网关翻译层）均只提供 `POST /v1/audio/speech`：`{model, input, voice, response_format, speed?}` → 二进制音频 | OpenAI Audio API；Magpie workbuddy-auth 插件实测（2026-12-22 调研） |
| 用量记录 | 三处调用包在 `LlmCallContext.runAsync(scene=voice_synthesis / connectivity_test)`，经 `RecordingLlmAdapter` / `RecordingLlmChatClient` 落 `llm_call` | `text-to-speech-tool.ts:145`、`usage/recording-llm-adapter.ts`、`usage/recording-llm-chat-client.ts` |

核心矛盾：语音生成的「协议」寄生在 chat 协议上（`api_protocol=''` 隐含 Chat 音频输出），没有独立的语音协议维度，专用 TTS 端点无法表达；同时模型上没有音色配置位，工具也无法覆盖音色/语速。

## 2. 需求描述

### 2.1 要做的

| # | 内容 | 对应决策 |
|---|---|---|
| P1 | 契约新增协议枚举 `openai-speech`，配套 `ModelVO.ttsVoice` 与 admin/desktop 汉化表「OpenAI 专用 TTS」 | D1 |
| P2 | 新增 `OpenAiSpeechLlmAdapter`（实现 `LlmAdapter`）：请求 `POST {baseUrl}/audio/speech`，映射 `{model,input,voice,response_format,speed?}`，兼容二进制与 base64 JSON 响应，统一包装为现有 audio 响应形态；`stream()` 抛 `unsupported_protocol`；接入 `LlmAdapterFacade` | D2、D10、D11 |
| P3 | 连通性测试装配：为 `create-app.ts` 的 `llmChatClients` 注册 `openai-speech` 客户端；三处调用方配置构造与 `llmModelToConfig` 透传 `ttsVoice` | D2、D14 |
| P4 | 门禁全链路放行 `openai-speech`：默认语音模型守卫、Agent 绑定校验、特色工具解析判定、仓储 SQL（`findFirstActiveAudioModel` / `AUDIO_PROTOCOL_SQL`）、`text_to_speech` 工具协议门禁 | D14 |
| P5 | 模型 `tts_voice` 全链路：V246 迁移加列；`LlmModel` / 仓储 / `ModelService` / 路由 DTO / `ModelVO` 读写透传；仅 audio + `openai-speech` 保存，空=alloy，长度 ≤64 | D4、D8、D13 |
| P6 | 管理后台语音模型表单：协议选项收窄为两项、后缀 `/audio/speech` 随协议切换、默认开关与提示同步、`tts_voice` 输入框仅 speech 显示 | D3、D4 |
| P7 | `text_to_speech` 工具新增 `voice` / `speed` 入参：schema、校验、错误码、写入 `request.audio`；speech 适配器按「工具 voice > 模型 tts_voice > alloy」解析 | D5、D6、D7、D9、D15 |
| P8 | 文档与变更说明：`changelog/unreleased/2026-12-22-tts-dual-protocol.md`；同步 `skills/mao-cli/reference/` 的 `model.md`、`admin.md`、`tool.md`、`llm-call.md` | D12 |
| P9 | 测试：适配器、facade、门禁、工具、模型服务、仓储、admin 纯函数单测与两端构建 | — |

### 2.2 明确不做

- 不做 ASR（`/audio/transcriptions`）；Mao 无语音识别模型类型。
- 不做 WorkBuddy 原生私有协议（`/agenttool/v1/tts` SSE）；经网关翻译后使用本协议接入，不直连。
- 不做 `instructions`、流式 TTS 播放、`/v1/audio/voices` 多音色列表拉取；不把 `speed` 存到模型表。
- 不做 `anthropic` / `openai-responses` 协议的 audio 支持；运行时维持拒绝。也不收紧存量 audio + `anthropic`/`openai-responses` 的写入（存量零变化），仅表单不再提供这两个选项。
- 不做专用 TTS 的 token 估算/成本折算；`llm_call` 记 0 token（见 §4.8）。
- 不做跨协议自动回退、不做存量模型自动探测迁移、不做 `openai-compatible` 写入 `openai-speech` 的数据回填。
- 不改 `mao-cli`（`skills/mao-cli`）的 `model create/update` 命令参数（不新增 `--tts-voice`；语音模型协议可通过既有 `--api-protocol` 传 `openai-speech`，音色在管理后台配置）；只同步 `skills/mao-cli/reference/` 文档。
- 不做桌面端/管理后台之外的新表单（桌面端不新增音色 UI）；不改微信语音回复文案与时长裁剪逻辑。
- 不做音频转码、格式嗅探、分段合成；不校验音色名是否存在于上游（由上游返回错误并经脱敏透传）。
- 不改文本模型/图片模型/决策模型的既有协议与表单行为；不新增 Playwright E2E 用例（admin 用 vitest 纯函数单测 + build 验证）。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| 新建 audio 模型不选协议 | 默认 `openai-compatible`（入库 `''`），后缀显示 `/chat/completions`，音色输入框不显示 |
| audio 模型 API 协议下拉 | 只有「OpenAI 兼容（Chat 音频输出）」与「OpenAI 专用 TTS（/audio/speech）」两项；文本模型仍是原三项 |
| audio 模型选 `openai-speech` | 后缀显示 `/audio/speech`；「语音音色」输入框出现，占位「alloy（默认）」；可设为默认模型 |
| `tts_voice` 保存/回显 | 输入 `nova` 保存后 `ModelVO.ttsVoice='nova'`，编辑弹窗回显；留空存 `''`；超过 64 字符后端拒绝（`PARAM_INVALID`） |
| 协议切回 `openai-compatible` | 音色字段隐藏，提交后 `tts_voice` 落空串（`ModelVO.ttsVoice=''`） |
| 非 audio 类型提交 `apiProtocol=openai-speech` | 后端拒绝（`PARAM_INVALID`），不落库 |
| 模型连通性测试（`openai-speech`） | 向 `/audio/speech` 发固定测试文本，返回音频并展示试听/格式/大小/采样率；失败时展示脱敏后的错误 |
| `text_to_speech`（speech 模型） | 传 `voice=nova` → 请求体 `voice=nova`；不传 → 用模型 `tts_voice`；模型也为空 → `alloy`；传 `speed=1.5` → 请求体带 `speed:1.5`；不传不带 `speed` |
| `text_to_speech`（Chat 音频模型） | 不传 `voice` 时请求 `audio` 只有 `{format:'wav'}`（与改动前一致）；传 `voice=nova` 时 `audio.voice='nova'`；传 `speed` 返回错误 `unsupported_speed` 且不发请求 |
| `text_to_speech` 参数非法 | `voice` 非字符串或 >64 字符 → `invalid_voice`；`speed` 非 0.25~4 的有限数 → `invalid_speed` |
| 默认语音模型 / Agent 绑定 / 无默认兜底 | 均能解析到启用的 `openai-speech` 模型；`openai-compatible` 存量模型行为不变 |
| `openai-speech` 网关响应 | 二进制 `audio/wav` 与 JSON `{audio:{data}}` / `{data}` / `{b64_json}` 均返回 `message.audio{data, format}`；`data:` 前缀被剥离 |
| 网关 404/400 | 报错带状态码与错误体，API Key / Bearer / `sk-` 已脱敏；不会自动改打 `/chat/completions` |
| 用量记录 | `llm_call` 出现 `protocol='openai-speech'`、`scene='voice_synthesis'` 或 `connectivity_test` 的记录，token 为 0、不产生成本，成功/失败与耗时正确 |
| 回归 | 存量 audio（`''` / `openai-compatible`）模型表单、连通性测试、TTS 工具、微信语音行为不变；`backend-ts npm test`、`admin npm run build`、`desktop npm run build` 通过 |

## 3. 技术选型

### 3.1 方案对比

| 方案 | 做法 | 结论 | 原因 |
|---|---|---|---|
| A. 复用 `api_protocol` 新增 `openai-speech`（选定） | 协议枚举统一、入库显式保存 | **采用** | 改动面最小；`llm_call.protocol`、汉化表、门禁、表单都复用现有协议维度 |
| B. 新增独立 `tts_protocol` 字段 | 语音协议与 chat 协议分列 | 不做 | 需定义两列组合语义，表单/契约/展示面改动更大 |
| C. 独立 `LlmAdapter` + facade 注册（选定） | 响应包装为现有 audio 形态，调用方只透传配置 | **采用** | 唯一协议逻辑在适配器内；三个调用方调用形态不变；用量记录自动成立 |
| D. 三个调用方各自分支发 `/audio/speech` | 在各调用点判断协议 | 不做 | 重复实现请求/响应/重试/错误脱敏，容易漏改 |
| E. 专用 TTS 按字符估算 token（选定为否） | 用文本长度折算 token | 不做 | 上游按字符计费且无 usage，估算值会污染 token 成本报表 |
| F. `llm_call` token/成本记 0（选定） | 保留调用记录与耗时 | **采用** | 可观测性不丢，口径诚实；文档注明计费差异 |
| G. 失败自动回退 Chat 协议 | speech 失败重试 `/chat/completions` | 不做 | 专用 TTS 网关通常无 chat 端点，会掩盖配置错误 |
| H. 仅支持标准二进制响应 | 不做网关变体 | 不做 | 聚合网关存在 base64 JSON 变体且成本低，一并兼容 |

### 3.2 关键技术选型

- **协议枚举统一收口**：`shared/contracts/src/model.ts` 的 `ApiProtocol` 增加 `'openai-speech'`，admin / desktop 的 `PROTOCOL_LABELS: Record<ApiProtocol | 'unknown', string>` 漏加即编译失败，由类型系统强制补齐两端汉化。
- **双装配点注册**：harness 侧 `app-llm-engine.ts` 的 `LlmAdapterFacade` Map 注册 speech 适配器（服务 TTS 工具与微信语音）；`create-app.ts` 的 `llmChatClients` Map 注册 speech `LlmChatClient`（服务模型连通性测试）。两处共用同一 `OpenAiSpeechLlmAdapter` 实现（`LlmChatClient` 用薄对象委托，避免两套 HTTP 逻辑）。
- **协议逻辑集中**：请求构造、URL 拼接、响应解析、重试/超时/取消、错误脱敏全部在 `OpenAiSpeechLlmAdapter` 内；不侵入 `openai-llm-adapter.ts` 的现有聊天逻辑。
- **配置透传 `ttsVoice`**：`harness/llm/chat-request.ts` 与 `model/types.ts` 两份 `LlmModelConfig` 都补 `ttsVoice?: string | null`；`llmModelToConfig` 与三处调用方配置构造补一行透传。
- **音色优先级单点实现**：`speechVoice = nonEmpty(request.audio.voice) ?? nonEmpty(config.ttsVoice) ?? 'alloy'`；模型级 `ttsVoice` 只由 speech 适配器读取，`openai-compatible` 的 OpenAI 适配器不感知。
- **工具参数走既有 `request.audio` 通道**：`ChatRequest.audio` 是 `Record<string, unknown>`，工具把显式传入的 `voice` / `speed` 放进 `audio`；chat 协议原样序列化，speech 适配器读取并映射，避免给 `ChatRequest` 新增专用字段与影响其它适配器。
- **迁移仅加列**：V246 `ALTER TABLE llm_model ADD COLUMN tts_voice VARCHAR(64) NOT NULL DEFAULT ''`，无数据回填；存量行默认空串即 alloy 默认行为。
- **非 speech 清空音色**：后端 `model.service` 对非 `audio + openai-speech` 组合统一把 `tts_voice` 归一为 `''`，避免协议切换后残留无效配置。
- **表单逻辑抽纯函数**：admin 把协议选项、后缀、默认开关、音色显隐抽到 `admin/src/views/model/modelProtocol.ts`，在 `modelProtocol.spec.ts` 用 admin 既有 vitest 覆盖。

## 4. 详细设计

### 4.1 契约与协议枚举

- `shared/contracts/src/model.ts`
  - `ApiProtocol` 增加 `'openai-speech'`，联合变为 `'openai-compatible' | 'anthropic' | 'openai-responses' | 'openai-speech' | 'jev-decisions'`。
  - `ModelVO` 增加 `ttsVoice?: string | null`（读侧保持 string，历史脏值回落空串由消费端处理，同 `effort` 约定）。
- 存储取值：`''` 仍代表 OpenAI 兼容（`normalizeApiProtocol` 继续把 `openai-compatible` 归一为 `''`）；`openai-speech` 显式入库；`anthropic` / `openai-responses` 存量语义不变。
- `admin/src/utils/llmCallLabels.ts` 与 `desktop/src/utils/llmCallLabels.ts` 的 `PROTOCOL_LABELS` 增加 `'openai-speech': 'OpenAI 专用 TTS'`（`Record<ApiProtocol | 'unknown', string>` 编译期穷尽）。
- **修正提案误判**：`admin/src/views/model/ModelListView.vue` 的协议列并非走 `PROTOCOL_LABELS`，而是本地 `protocolLabel(row)`（`ModelListView.vue:392-396`）。需新增分支：`apiProtocol === 'openai-speech'` → `OpenAI 专用 TTS（/audio/speech）协议`；图标仍沿用 OpenAI 图标（`protocolIconPath` 不改）。

### 4.2 `OpenAiSpeechLlmAdapter`（新文件 `backend-ts/src/harness/llm/openai-speech-llm-adapter.ts`）

实现 `LlmAdapter`（`chat` + `stream`），构造参数与 `OpenAiLlmAdapter` 同款：`retry: LlmRetryConfig`、`authResolver: LlmAuthResolver`。

**请求构造**：`POST {baseUrl 去尾斜杠}/audio/speech`，请求头 `Authorization: Bearer <resolveApiKey(config)>`、`Content-Type: application/json`，并按 `config.clientImpersonation` 调 `applyClientImpersonationHeaders`。

| 请求体字段 | 来源 | 规则 |
|---|---|---|
| `model` | `config.modelId` | 原样 |
| `input` | `request.messages` | 取首条非空文本（string 内容直接用；content 为 parts 数组时拼接 `type='text'` 的文本）；找不到则抛错「语音合成输入文本为空」 |
| `voice` | `request.audio.voice` → `config.ttsVoice` → `'alloy'` | 逐级取 trim 后非空值（D6、D7） |
| `response_format` | `request.audio.format` | 去 `audio/` 前缀、转小写，匹配 `/^[a-z0-9]{1,8}$/` 否则 `wav`；缺省 `wav` |
| `speed` | `request.audio.speed` | 仅在提供时校验为有限数且 0.25~4，非法抛参数错误；合法时写入 `speed`，未提供不发送 |

**重试与超时**：沿用 `OpenAiLlmAdapter` 对 `LlmRetryConfig` 的消费口径 —— `rateLimitMaxRetries` / `rateLimitRetryDelaySeconds` / `rateLimitMaxRetryDelaySeconds` / `callTimeoutSeconds` / `httpCallTimeoutSeconds`；408/429/5xx 按既有退避重试，每轮重试前重新解析凭证（支持 ECP Token 轮换），支持 `cancelFlag` 与 `callback?.onRetry`。不实现 `prompt_cache_key` 400 降级（该字段与本协议无关）。

**响应解析**：

| 情况 | 处理 |
|---|---|
| 非 2xx | 读取错误体（截断）→ 抛 `LLM API returned {status}: {detail}`，经 `maskSecret` 脱敏（apiKey 原串、URL userinfo、`Bearer ...`、`sk-...`） |
| 2xx 且 Content-Type 以 `audio/` 开头（或非 JSON 的二进制） | 原始字节 → `base64`；空 buffer 抛「语音合成接口未返回音频数据」 |
| 2xx 且 JSON（`application/json`，或响应体为 `{` 开头） | 若含 `error` 按业务错误抛出；否则依次尝试 `audio.data`（`audio` 可为对象或字符串）、`data`、`b64_json`，剥离 `data:` URI 前缀后作为 base64；格式取 JSON 内 `format`（顶层或 `audio.format`，合法短串）否则用请求的 `format` |
| 统一包装 | `{ model: config.modelId, choices: [{ index: 0, message: { role: 'assistant', content: '', audio: { data: base64, format } }, finishReason: 'stop' }], usage: emptyUsage() }` |

**`stream()`**：直接抛错，错误信息含 `unsupported_protocol`（TTS 不进 Agent 循环流式链路，也不实现 SSE 增量播放）。

**已知边界**：响应音频格式以请求的 `format`（默认 `wav`）为准，不解析 Content-Type 子类型、不做音频转码；上游忽略 `response_format` 时由管理员按实际格式调整，不在服务端嗅探。

### 4.3 装配与调用方透传

- `backend-ts/src/app-llm-engine.ts`：用 `harnessTuning.llm` 的重试/超时配置与 `authResolver` 实例化 `OpenAiSpeechLlmAdapter`，在 `LlmAdapterFacade` 的 Map 增加 `['openai-speech', speechLlmAdapter]`。外层 `RecordingLlmAdapter` 自动落 `llm_call`（protocol 取 `config.apiProtocol='openai-speech'`）。
- `backend-ts/src/create-app.ts`：连通性测试走 `llmChatClients` Map（`ChatClient` 不是 `LlmAdapter`）。新增 speech 客户端实例：以同一 `OpenAiSpeechLlmAdapter` 类提供 `LlmChatClient` 薄委托（`chat(request, config)` → `adapter.chat(request, config)`，字段归一 `apiProtocol ?? undefined`、`ttsVoice ?? undefined`），包一层 `RecordingLlmChatClient` 后注册 `['openai-speech', speechChatClient]`；`routeChatClient` 与 `ModelService.chatClientFor` 自动命中。
- `LlmModelConfig` 两份定义补 `ttsVoice?: string | null`：`backend-ts/src/harness/llm/chat-request.ts` 与 `backend-ts/src/model/types.ts`（后者同时补 `LlmModel` 与 `LlmModelConfig`）。
- 配置透传点（D7、D14）：
  1. `backend-ts/src/harness/deps.ts` 的 `llmModelToConfig` 增加 `ttsVoice: model.ttsVoice ?? undefined`（统一转换路径）。
  2. `backend-ts/src/harness/tool/impl/text-to-speech-tool.ts` 构造 `llmAdapter.chat` 的 config 增加 `ttsVoice: model!.ttsVoice ?? undefined`。
  3. `backend-ts/src/weixin/voice-synthesis.service.ts` 构造 config 增加 `ttsVoice: model.ttsVoice ?? undefined`。
  4. `backend-ts/src/model/model.service.ts` 的 `testConnectivity` 构造 config 增加 `ttsVoice: model.ttsVoice ?? undefined`。
- 调用形态不变：三处仍调 `chat(...)` 并读 `response.choices[0].message.audio`；连通性测试仍走 `testAudioSynthesis`（固定文本 `你好，欢迎使用 Mao 语音合成测试。` + `audio:{format:'wav'}`），只是路由到 speech 客户端，返回音频后沿用既有 `audioData` / 试听 / WAV 解析逻辑。

### 4.4 门禁放宽（4 处判定 + 1 处工具门禁）

| 位置 | 现状 | 改为 |
|---|---|---|
| `backend-ts/src/model/model.service.ts` `requireAudioDefaultCompatible` | `apiProtocol !== ''` 即拒绝 | 放行 `''`、`openai-compatible`、`openai-speech`；错误文案改为「语音默认模型必须使用 OpenAI 兼容或 OpenAI 专用 TTS 协议」 |
| `backend-ts/src/agent/agent.service.ts` `requireFeaturedModel` | 仅 `''` / `openai-compatible` | 加 `openai-speech`；文案改为「语音模型协议需为 OpenAI 兼容或 OpenAI 专用 TTS」 |
| `backend-ts/src/harness/tool/featured-model-resolver.ts` `isOpenAiCompatibleAudio` | 仅 `''` / `openai-compatible` | 加 `openai-speech`（可顺手更名 `isSupportedAudioProtocol`，口径与仓储一致） |
| `backend-ts/src/model/model.repository.ts` `findFirstActiveAudioModel` 与 `AUDIO_PROTOCOL_SQL` | `api_protocol IS NULL OR '' OR 'openai-compatible'` | 增加 `OR api_protocol = 'openai-speech'`；两处共用同一谓词常量（`findDefaultByType` / `listActiveByType('audio')` 已复用 `AUDIO_PROTOCOL_SQL`，覆盖默认查询、Agent 候选、`/models/availability`） |
| `backend-ts/src/harness/tool/impl/text-to-speech-tool.ts` 协议门禁 | 非 `''` / `openai-compatible` 返回 `unsupported_protocol` | 放行 `openai-speech`；失败文案改为「语音模型协议需为 OpenAI 兼容或 OpenAI 专用 TTS（当前 ${apiProtocol}）」 |

说明：`model.service` 写入侧仅新增「非 audio 配 `openai-speech` 拒绝」；audio 配 `anthropic` / `openai-responses` 的存量写入不收紧，运行时仍被上述门禁拒绝，管理后台表单不再提供这两个选项。

### 4.5 数据模型与迁移（V246）

`backend-ts/db/migration/V246__llm_model_tts_voice.sql`：

```sql
-- 模型新增语音音色配置（技术方案 2026-12-22 语音生成双协议 §4.5）。
-- 仅 model_type=audio 且 api_protocol=openai-speech 生效；空串 = alloy 默认。
ALTER TABLE `llm_model`
  ADD COLUMN `tts_voice` VARCHAR(64) NOT NULL DEFAULT ''
    COMMENT '语音音色（仅 api_protocol=openai-speech 生效；空=alloy）' AFTER `effort`;
```

- `LlmModel`（`model/types.ts`）、`LlmModelConfig`（两份）、`ModelVO`、`model.routes.ts` 的 `CreateModelRequest` 增加 `ttsVoice`。
- `model.repository.ts` 的 `insert` / `updateById` 增加 `ttsVoice: model.ttsVoice ?? ''` 映射；`toVO` 返回 `ttsVoice: entity.ttsVoice ?? ''`。
- `model.service.ts`
  - `API_PROTOCOL_VALUES` 增加 `'openai-speech'`；`normalizeApiProtocol` 保留 `openai-speech`（仍把 `openai-compatible` 归一为 `''`）。`fetchRemoteModels` 复用该校验，「拉取模型列表」对 speech 模型可用（仍请求 `GET {baseUrl}/models`）。
  - 新增校验：`modelType !== 'audio' && apiProtocol === 'openai-speech'` → `PARAM_INVALID`（创建与修改的最终状态都校验）。
  - `normalizeTtsVoice(value)`：`undefined` 返回 `undefined`（修改时保持原值）；`null` 返回 `''`；字符串 trim 后按码点长度 ≤64，超长抛 `PARAM_INVALID`「语音音色最多 64 个字符」。
  - 创建：`ttsVoice` 参数追加在 `createModel` 末尾；仅 `audio + openai-speech` 保存归一值，否则存 `''`。
  - 修改：`ttsVoice` 参数追加在 `updateModel` 末尾；按最终 `nextModelType` / `nextApiProtocol` 判定：是 speech 组合时提交值覆盖、未提交保留原值；不是则强制置 `''`。
  - 路由 `POST /v1/models`、`PUT /v1/models/:id` 把 `body.ttsVoice` 传给 service。

### 4.6 管理后台表单（`admin/src/views/model/ModelFormDialog.vue`）

- 抽出纯函数模块 `admin/src/views/model/modelProtocol.ts`（配 `modelProtocol.spec.ts`）：
  - `protocolOptionsFor(modelType)`：audio → `openai-compatible`（标签「OpenAI 兼容（Chat 音频输出）」）与 `openai-speech`（标签「OpenAI 专用 TTS（/audio/speech）」）两项；text → 现有三项；image/decision 不适用。
  - `apiProtocolSuffix(modelType, apiProtocol)`：decision 空串、image `/images/generations`；audio + `openai-speech` → `/audio/speech`，其余沿用现有映射。
  - `audioDefaultDisabled(modelType, apiProtocol)`：audio 且协议不是 `openai-compatible` / `openai-speech` 时为 true。
  - `showsTtsVoice(modelType, apiProtocol)`：仅 `audio + openai-speech` 为 true。
- 模板：
  - 「API 协议」下拉按 `isAudioType` 渲染两组选项（audio 两项，文本三项）；audio 仍默认 `openai-compatible`。
  - 「接入配置」Tab 在 API 协议下方新增「语音音色」输入框，`v-if="showsTtsVoice(form.modelType, form.apiProtocol)"`，`maxlength="64"`，placeholder「alloy（默认）」，提示「OpenAI 专用 TTS 的音色名，如 alloy / nova / shimmer 或网关自定义音色；留空使用 alloy」。
- 脚本：`form.ttsVoice = ''` 加入 `reactive` 与 `resetForm`；编辑/复制回填 `ttsVoice: props.modelData.ttsVoice || ''`；`audioDefaultDisabled`、`defaultModelHint`、自动取消默认的提示文案改用新判定与「OpenAI 兼容或 OpenAI 专用 TTS」措辞。
- 提交：`payload.ttsVoice = isAudioType && form.apiProtocol === 'openai-speech' ? form.ttsVoice.trim() : ''`（音色随 payload 走 `ttsVoice`）。
- `ModelListView.vue`：`protocolLabel` 增加 `openai-speech` → `OpenAI 专用 TTS（/audio/speech）协议`。

### 4.7 `text_to_speech` 工具扩展

`backend-ts/src/harness/tool/impl/text-to-speech-tool.ts`：

| 项 | 设计 |
|---|---|
| 输入 schema 新增 | `voice: { type:'string', description:'可选音色名（如 alloy、nova、Cherry），不传使用模型配置音色或 alloy（默认）', maxLength:64 }`；`speed: { type:'number', description:'可选语速（0.25~4，仅 OpenAI 专用 TTS 协议支持；不传默认 1.0）', minimum:0.25, maximum:4 }` |
| `voice` 校验 | 缺省/null 视为未传；非字符串或 trim 后码点长度 >64 → `errorJson(..., 'invalid_voice')`；空串视为未传 |
| `speed` 校验 | 缺省/null 视为未传；接受 number 或可转有限数的字符串，要求 0.25~4，否则 → `errorJson(..., 'invalid_speed')` |
| 协议门禁 | 放行 `''` / `openai-compatible` / `openai-speech`，其余仍 `unsupported_protocol` |
| `speed` 与协议 | `speed` 已传且模型协议不是 `openai-speech` → `errorJson('speed 仅支持 OpenAI 专用 TTS 协议（openai-speech）', 'unsupported_speed')`，不发请求 |
| 请求构造 | `const audio: Record<string, unknown> = { format: 'wav' };` 传了 `voice` 写 `audio.voice`，传了 `speed`（仅 speech）写 `audio.speed`；`messages: [{ role:'assistant', content:text }]`；config 增加 `ttsVoice: model!.ttsVoice ?? undefined` |
| 实际解析（speech 适配器内） | `voice = audio.voice \|\| config.ttsVoice \|\| 'alloy'`；`speed = audio.speed`（未传不发）；`format = audio.format ?? 'wav'` |
| Chat 音频兼容模型 | 工具不传 `voice` 时 `audio` 仍只有 `{format:'wav'}`，与改动前完全一致；显式传 `voice` 时 OpenAI 适配器把 `audio.voice` 原样透传 |
| 工具描述 | 更新说明：`voice` / `speed` 为可选参数，语义如上；其余「2000 字上限」「send_file 交付」描述不变 |
| 结果 schema | 不新增字段（仍返回 `audio_url` / `audio_path` / `format` / `size_bytes` / `model` / `text_length`）；`toolDisplay.ts` 预览与 `no-progress-notice.ts` 语义键（`format`、`model`）无需改动 |

### 4.8 用量、错误与可观测性

- 专用 TTS 经 `RecordingLlmAdapter`（工具 / 微信）与 `RecordingLlmChatClient`（连通性测试）自动落 `llm_call`：`protocol='openai-speech'`、`scene='voice_synthesis'`（测试为 `connectivity_test`）、耗时与成功/失败正常记录。
- 响应 `usage` 为 `emptyUsage()`（0/0/0），因此 `llm_call` token 记 0；模型价格列在语音模型表单中被归零/为空，成本不会产生（未配价时 `cost_micros` 为 NULL，聚合忽略）。在 `skills/mao-cli/reference/llm-call.md` 与 `model.md` 注明「`/audio/speech` 按字符计费、响应无 usage，token/成本记 0」。
- 错误路径：适配器内统一 `maskSecret` 脱敏；连通性测试把错误放进 `ModelTestResult.error`；`text_to_speech` 返回 `error_code` JSON；微信语音失败仍静默返回 `null`（沿用现有降级）。
- 管理后台调用流水/用量页的协议展示由两端 `PROTOCOL_LABELS` 自动显示「OpenAI 专用 TTS」。

### 4.9 兼容性与已知边界

- 存量 audio 模型（`api_protocol` 为 `NULL`/`''`/`openai-compatible`）：配置、调用、用量完全不变；`tts_voice` 默认空串且不被 Chat 协议读取。
- 新模型默认协议仍 `openai-compatible`；只有显式选 `openai-speech` 并保存后才走 `/audio/speech`。
- `baseUrl` 约定与现有模型一致（通常以 `/v1` 结尾）：适配器只追加 `/audio/speech`，不自动补 `/v1`。
- 输入长度：OpenAI `/audio/speech` 上限 4096 字符；`text_to_speech` 工具上限 2000 字、微信语音裁剪后 ≤240 字左右，均不需分段逻辑。
- `prompt_cache_key` 降级器是 OpenAI Chat 适配器专属逻辑，speech 适配器无该字段，不涉及。
- 不保证所有网关支持 `wav` 输出；格式仍由请求 `audio.format` 决定（现有调用方固定 `wav`）。网关若只返回 mp3，需要在调用方改为请求 mp3 或后续另立项做转码（本次不做）。
- `openai-speech` 模型不参与文本模型选择器与客户端模型选择（与 audio 类型既有规则一致）。

## 5. 实现步骤

1. **契约与枚举**：`shared/contracts/src/model.ts` 增加 `openai-speech` 与 `ModelVO.ttsVoice`；两端 `llmCallLabels.ts` 补「OpenAI 专用 TTS」。先跑两端 tsc/build 确认 `Record` 穷尽通过。
2. **数据层**：新增 V246 迁移；`model/types.ts`、`model.repository.ts`、`model.service.ts`、`model.routes.ts` 打通 `tts_voice` 读写、协议归一、类型校验与音色清理；补 service / repository 单测。
3. **协议适配器**：新增 `openai-speech-llm-adapter.ts` 及 `openai-speech-llm-adapter.spec.ts`（请求映射、二进制/JSON 响应、voice/speed、鉴权、重试、错误脱敏、stream 抛错）；补 `llm-adapter-facade.spec.ts` 路由用例。
4. **装配与透传**：`app-llm-engine.ts` 注册 facade；`create-app.ts` 注册 `llmChatClients`；两份 `LlmModelConfig`、`llmModelToConfig` 与三处调用方配置补 `ttsVoice`；补 `model.service.spec.ts` 连通性测试断言。
5. **门禁放行**：按 §4.4 五处修改（含提案漏列的 `agent.service.ts`）；补 `featured-model-resolver.spec.ts`、`agent.service.spec.ts`、`model.repository.spec.ts` 与 `text-to-speech-tool.spec.ts` 门禁用例。
6. **工具参数**：`text-to-speech-tool.ts` 增加 `voice`/`speed` 入参、校验、错误码与请求构造；补成功/失败/边界用例（含 Chat 音频模型不传 voice 的零变化回归）。
7. **管理后台**：新增 `modelProtocol.ts` + `modelProtocol.spec.ts`；改 `ModelFormDialog.vue`（协议选项、后缀、默认开关/提示、音色字段、提交）；改 `ModelListView.vue` 协议标签；跑 admin vitest 与 build。
8. **文档与变更说明**：更新 `skills/mao-cli/reference/model.md`、`admin.md`、`tool.md`、`llm-call.md`；新增 `changelog/unreleased/2026-12-22-tts-dual-protocol.md`（小节：后端、管理后台、前端（桌面 / Web / 安卓））。提案台账 `docs/proposals/README.md` 按既有规则由待评审移入已立项并链接本文。
9. **整体验证**：按 §7 命令跑后端 build+test、admin build+vitest、desktop build+test:unit，并做一次真实网关连通性测试（OpenAI 专用 TTS 模型）。

依赖关系：1 → 2/3（类型先行）；3 → 4 → 5 → 6；2 与 3 可并行；7 依赖 1、2 的字段与枚举；8、9 收尾。

## 6. 落地清单

| 文件 | 改动 | 验证 |
|---|---|---|
| `shared/contracts/src/model.ts` | `ApiProtocol` 加 `openai-speech`；`ModelVO` 加 `ttsVoice` | backend/admin/desktop tsc |
| `admin/src/utils/llmCallLabels.ts`、`desktop/src/utils/llmCallLabels.ts` | `PROTOCOL_LABELS` 加 `openai-speech: 'OpenAI 专用 TTS'` | 两端 build；既有 label 单测补一项 |
| `backend-ts/db/migration/V246__llm_model_tts_voice.sql`（新） | `llm_model` 加 `tts_voice VARCHAR(64) NOT NULL DEFAULT ''` | 启动迁移 / 单测 |
| `backend-ts/src/harness/llm/openai-speech-llm-adapter.ts`（新） | speech 适配器 + `LlmChatClient` 薄委托支持 | 新增 `openai-speech-llm-adapter.spec.ts` |
| `backend-ts/src/harness/llm/chat-request.ts` | `LlmModelConfig` 加 `ttsVoice?: string` | tsc |
| `backend-ts/src/model/types.ts` | `LlmModel` / `LlmModelConfig` 加 `ttsVoice?: string \| null` | tsc |
| `backend-ts/src/app-llm-engine.ts` | 实例化 speech 适配器并注册 facade Map | facade spec / tsc |
| `backend-ts/src/create-app.ts` | `llmChatClients` 注册 `openai-speech`（`RecordingLlmChatClient` 包装） | model.service 连通性测试 |
| `backend-ts/src/harness/deps.ts` | `llmModelToConfig` 透传 `ttsVoice` | 单测 |
| `backend-ts/src/model/model.service.ts` | 协议枚举/校验、`ttsVoice` 归一与读写、默认守卫、连通性测试 config 透传 | `model.service.spec.ts` |
| `backend-ts/src/model/model.repository.ts` | `tts_voice` 读写映射；audio 协议 SQL 加 `openai-speech` | `model.repository.spec.ts` |
| `backend-ts/src/model/model.routes.ts` | `CreateModelRequest.ttsVoice`；创建/更新传参；`toVO` 返回 `ttsVoice` | 路由 spec / tsc |
| `backend-ts/src/agent/agent.service.ts` | `requireFeaturedModel` 放行 `openai-speech` 并改文案 | `agent.service.spec.ts` |
| `backend-ts/src/harness/tool/featured-model-resolver.ts` | audio 协议判定加 `openai-speech` | `featured-model-resolver.spec.ts` |
| `backend-ts/src/harness/tool/impl/text-to-speech-tool.ts` | 协议门禁、`voice`/`speed` 入参校验与请求构造、config 透传 `ttsVoice`、描述更新 | `text-to-speech-tool.spec.ts` |
| `backend-ts/src/weixin/voice-synthesis.service.ts` | config 透传 `ttsVoice` | 既有微信语音单测 / tsc |
| `admin/src/views/model/modelProtocol.ts`（新） | 协议选项/后缀/默认禁用/音色显隐纯函数 | 新增 `modelProtocol.spec.ts` |
| `admin/src/views/model/ModelFormDialog.vue` | audio 协议两项、后缀切换、默认提示、`tts_voice` 输入框、表单回填与提交 | admin vitest + build |
| `admin/src/views/model/ModelListView.vue` | 协议列增加 `openai-speech` 标签 | admin build |
| `skills/mao-cli/reference/model.md`、`admin.md`、`tool.md`、`llm-call.md` | 同步协议、音色/语速工具参数、音色配置、0 token 口径 | 文档复核 |
| `changelog/unreleased/2026-12-22-tts-dual-protocol.md`（新） | 后端 / 管理后台 / 前端小节 | 格式检查 |

## 7. 测试与验证

**后端新增/更新用例**：

- `openai-speech-llm-adapter.spec.ts`（新）
  - 请求 URL `/audio/speech`、请求体 `{model,input,voice,response_format,speed?}`；`speed` 缺省不出现；`response_format` 由 `audio.format` 映射。
  - `audio/*` 二进制响应 → `choices[0].message.audio.data` 为 base64、`format` 正确；空响应报错。
  - JSON 变体 `{audio:{data}}`、`{data}`、`{b64_json}`（含 data URI 前缀）解析成功；200 内嵌 `{error}` 抛错。
  - voice 优先级：`request.audio.voice` > `config.ttsVoice` > `alloy`。
  - 鉴权头：API Key 与 ECP（`authResolver`）两种；每轮重试重新解析。
  - `stream()` 抛含 `unsupported_protocol` 的错误。
  - 非 2xx 错误脱敏（apiKey / Bearer / `sk-`）；429/5xx 重试次数与超时配置生效。
- `llm-adapter-facade.spec.ts`：`openai-speech` 路由到 speech 适配器；未知协议仍回落 OpenAI。
- `text-to-speech-tool.spec.ts`：speech 模型走通并透传 `ttsVoice`；工具 `voice` 覆盖模型音色；`speed` 仅 speech 生效并对 compatible 返回 `unsupported_speed`；`invalid_voice` / `invalid_speed`；协议门禁新文案成功/失败；compatible 模型不传 voice 时请求体保持 `{format:'wav'}`。
- `model.service.spec.ts`：`openai-speech` 连通性测试请求体断言与成功/失败路径；默认模型守卫允许 `''`/`openai-compatible`/`openai-speech`；创建/更新对非 audio 配 `openai-speech` 拒绝；`ttsVoice` 64 字符边界与协议切换清空；`fetchRemoteModels` 接受 `openai-speech`。
- `model.repository.spec.ts`：`findFirstActiveAudioModel`、`findDefaultByType('audio')`、`listActiveByType('audio')` 包含 `openai-speech`。
- `featured-model-resolver.spec.ts`、`agent.service.spec.ts`：Agent 绑定与解析放行 `openai-speech`，仍拒绝 `anthropic` / `openai-responses`。
- `admin/src/views/model/modelProtocol.spec.ts`：audio 选项收窄为两项、文本三项不变、各协议后缀、默认禁用判定、音色显隐。
- 既有 `openai-llm-adapter.spec.ts`、`weixin` 语音、`llm-call` 回归全部保持通过。

**命令验证**：

```bash
cd backend-ts && npm run build > /tmp/tts-backend-build.log 2>&1; echo exit=$?
cd backend-ts && npm test > /tmp/tts-backend-test.log 2>&1; echo exit=$?
cd admin && npm test > /tmp/tts-admin-test.log 2>&1; echo exit=$?
cd admin && npm run build > /tmp/tts-admin-build.log 2>&1; echo exit=$?
cd desktop && npm run test:unit > /tmp/tts-desktop-test.log 2>&1; echo exit=$?
cd desktop && npm run build > /tmp/tts-desktop-build.log 2>&1; echo exit=$?
```

**人工验收**：管理后台配置一个 `openai-speech` 语音模型（分别指向 OpenAI 官方与经 Magpie 的 WorkBuddy）→ 保存 → 测试连接出音频；设为默认语音模型后，在启用 `text_to_speech` 的 Agent 会话里分别试不传 `voice`、传 `voice`、传 `speed`，确认请求与落盘音频；微信语音回复开关开启后验证语音消息；用量明细中确认 `protocol=openai-speech`、token 为 0 的记录。

## 8. 迁移、文档与发布

- 迁移 V246 随后端启动由 `FLYWAY_ENABLED` 执行，只加列、带默认值、无回填，可重复部署无数据风险。
- 上线顺序无强依赖：后端（迁移 + 适配器 + 门禁）与 admin 构建可同版本发布；未配置 `openai-speech` 模型时存量行为与旧版完全一致，可随时回滚后端与 admin。
- CHANGELOG 碎片 `changelog/unreleased/2026-12-22-tts-dual-protocol.md`：
  - 后端：语音模型支持 OpenAI 专用 TTS 协议（`/audio/speech`）、`tts_voice` 配置与全链路门禁放行；`text_to_speech` 支持 `voice` / `speed` 入参；用量记录口径说明。
  - 管理后台：语音模型表单协议选项收窄与切换提示、新增「语音音色」字段、模型列表/用量协议展示「OpenAI 专用 TTS」。
  - 前端（桌面 / Web / 安卓）：用量与调用流水的协议名汉化新增「OpenAI 专用 TTS」。
- 文档同步：`skills/mao-cli/reference/model.md`（协议口径、`tts_voice`、默认/候选放行、`--api-protocol` 说明修正）、`admin.md`（表单字段与后缀）、`tool.md`（`text_to_speech` 的 `voice`/`speed`）、`llm-call.md`（0 token / 按字符计费说明）。README 无模型协议章节，不做改动。
- 提案台账：按 `docs/proposals/README.md` 规则将提案由「待评审」移入「已立项」并链接本文。

## 9. 风险与人为边界

- 网关音色名/格式不校验：`tts_voice` 与工具 `voice` 均为自由文本，错误音色由上游返回 4xx，经连通性测试与工具错误可见；不在本地维护音色白名单。
- 响应格式以请求 `format` 为准：若网关忽略 `response_format` 返回其他编码，落盘扩展名可能与实际不符；本次不做转码/嗅探，需要时另立需求。
- `tts_voice` 编辑切换协议即清空：从 `openai-speech` 改回 `openai-compatible` 后原音色不保留，如需恢复需重新填写（与「仅 speech 生效」语义一致）。
- 非 audio 模型无法使用 `openai-speech`（前后端双拦截）；存量 audio + `anthropic`/`openai-responses` 数据不迁移、不主动清理，继续在运行时被拒绝。
- 用量页对 `openai-speech` 记录的 token 显示为 0 属预期口径，按字符计费需在外部账单核对。
