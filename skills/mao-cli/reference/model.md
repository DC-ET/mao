# 模型模块（model）

## 模块职责

查询用户端可用的 LLM 模型，以及管理端的模型增删改、启停与连通性测试。

管理后台模型表单「拉取模型列表」走后端 `POST /models/remote-list`（需 `model:write`）：用表单当前的 API 地址 / Key（编辑时 Key 留空用库中已存 Key，ECP 用当前管理员本人的 ECP Token）请求上游 `GET {baseUrl}/models`，返回按同类型配置标记「已存在」的模型标识列表；文本 / 语音 / 文生图支持，决策模型不支持。CLI 暂无对应命令。

## 命令选择

| 场景 | 命令 |
|------|------|
| 列出启用中的模型 | `model list-active` |
| 获取默认模型 | `model default` |
| 分页筛选（含停用） | `model list` |
| 按 ID 查询 | `model get` |
| 列出提供商 | `model providers` |
| 查询 ECP 凭证方式可用性 | `model ecp-availability` |
| 新建模型配置 | `model create` |
| 更新模型配置 | `model update` |
| 删除 | `model delete` |
| 启停 | `model set-status` |
| 连通性测试 | `model test` |

`create`/`update` 的 `--base-url` 是**模型服务商 API 地址**。服务端地址请用环境变量 `MAO_BASE_URL`，不要同时用全局 `--base-url`。

---

## 命令：mao model list-active

### 用途

获取状态为启用的模型列表，创建会话时常用。`--model-type text`（缺省）返回启用中的文本模型；`--model-type decision` 返回启用中的决策模型（供系统设置「审批 → 前置决策模型」下拉选择）。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--model-type` | 否 | 字符串 | `text` | `text` / `decision`；`decision` 返回启用中的决策模型 | `modelType` |

需要鉴权。

### 返回结果

数组，元素常见字段：`id`、`name`、`provider`、`modelId`、`supportsVision`、`isDefault`、`contextWindowTokens`、`status`、`clientVisible`。

这是**管理端口径的全量列表**（`--model-type text` 时为启用中的文本模型，不论客户端是否可选）。客户端模型选择器走 `GET /models/active?scope=client`，只列 `clientVisible = true`；`mao chat` 已按客户端口径取数。`--model-type decision` 返回启用中的决策模型，不参与客户端模型选择器。

Agent 特色工具可用性走 `GET /models/availability`（登录即可，不要求 `model:read`）：返回 `image` / `audio` 两项的 `available`（布尔）、`modelName` 与 `models` 候选数组（`id` / `name` / `isDefault`，默认模型在前、其余按 id 升序；只含启用、未删除、协议兼容的模型），供管理后台显示「当前模型 / 无可用模型」与 Agent 表单的模型下拉。`audio` 只统计启用的 OpenAI 兼容（Chat 音频输出）与 OpenAI 专用 TTS（`openai-speech`）语音模型（Anthropic / Responses 协议会被跳过）。

默认模型按 `modelType` 作用域（2026-11-27 起）：文本 / 语音 / 图片各有一个默认，互不影响——设置图片默认不会动文本默认；decision 不支持默认模型兜底（系统设置显式选择，留空即关闭）。文本默认仍只影响新会话；图片 / 语音默认分别影响未指定模型的 Agent 的 `generate_image` / `edit_image` / `text_to_speech` 与微信语音回复。`create` / `update` 的 `--is-default 1` 对文本 / 语音 / 图片三种类型同样生效（decision 强制 `0`，不参与默认兜底）；语音默认模型必须是 OpenAI 兼容或 OpenAI 专用 TTS（`openai-speech`）协议，否则被拒绝。

### 示例

```bash
mao model list-active --json
mao model list-active --model-type decision --json
```

---

## 命令：mao model default

### 用途

获取系统默认模型；若无默认可能返回 `null`。

### 参数说明

无。

### 示例

```bash
mao model default
```

---

## 命令：mao model get

### 用途

按主键 ID 获取模型详情。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 模型主键 ID，对应路径 `/models/{id}` |

注意：这里的 `--id` 是数据库主键，不是模型厂商的 `modelId` 字符串。

### 示例

```bash
mao model get --id 3
```

---

## 命令：mao model providers

### 用途

列出已配置的模型提供商名称列表。

### 参数说明

无。

### 示例

```bash
mao model providers
```

## 命令：mao model ecp-availability

无参数。`GET /models/ecp-availability`（登录即可，不要求 `model:read`），返回 `{ enabled }`：模型表单「凭证方式」是否可选 ECP（要求系统已启用 ECP 飞书登录）。

```bash
mao model ecp-availability --json
```

---

## 命令：mao model list

### 用途

分页筛选全部模型（含停用）。管理端常用。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--page` | 否 | 整数 | 1 | 页码 | `page` |
| `--size` | 否 | 整数 | 10 | 每页 | `size` |
| `--keyword` | 否 | 字符串 | — | 关键词 | `keyword` |
| `--provider` | 否 | 字符串 | — | 提供商 | `provider` |
| `--status` | 否 | 整数 | — | 状态 | `status` |
| `--model-type` | 否 | 字符串 | — | `text` / `image` / `audio` / `decision` | `modelType` |
| `--supports-vision` | 否 | `0`/`1`（可裸写） | — | 是否支持视觉（裸开关等价 `1`） | `supportsVision` |
| `--is-default` | 否 | `0`/`1`（可裸写） | — | 是否默认（裸开关等价 `1`） | `isDefault` |
| `--client-visible` | 否 | 整数 | — | 客户端可选 `0/1`（`0` = 仅管理端） | `clientVisible` |

`GET /models`

```bash
mao model list --provider openai --status 1
```

---

## 命令：mao model create

### 用途

新建 OpenAI 兼容模型配置。需要管理权限。

### 参数说明

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--name` | 是 | 字符串 | 显示名称 | `name` |
| `--provider` | 是 | 字符串 | 提供商标识 | `provider` |
| `--base-url` | 是 | 字符串 | 模型 API Base URL；decision 类型填完整决策端点（不追加路径） | `baseUrl` |
| `--api-key` | 条件 | 字符串 | API Key；`--auth-type ecp` 时可省略（不走固定 Key）；decision 类型必填 | `apiKey` |
| `--auth-type` | 否 | `api_key`/`ecp` | 凭证方式：`api_key`（默认，固定 Key）/ `ecp`（调用时使用触发用户自己的 ECP Token，要求系统已启用 ECP 飞书登录；适用于接受 ECP Bearer 的内部网关）；decision 固定 `api_key`，不支持 `ecp` | `authType` |
| `--model-id` | 是 | 字符串 | 上游模型 ID | `modelId` |
| `--model-type` | 否 | `text`/`image`/`audio`/`decision` | 模型类型，缺省 `text`；图片/语音模型参与对应的默认模型与特色工具，decision 为前置决策模型 | `modelType` |
| `--api-protocol` | 否 | 字符串 | 上游协议：文本模型可选 `openai-compatible`（默认，入库归一空串）/ `anthropic` / `openai-responses`；语音模型可选 `openai-compatible`（Chat 音频输出，默认）或 `openai-speech`（OpenAI 专用 TTS，`POST /audio/speech`）；图片/决策模型忽略并清空 | `apiProtocol` |
| `--effort` | 否 | 字符串 | 推理强度参数（透传上游）；图片/语音模型忽略并清空 | `effort` |
| `--client-impersonation` | 否 | 字符串 | 客户端伪装标识（需要时透传上游） | `clientImpersonation` |
| `--max-request-body-bytes` | 否 | 整数 | 单次请求体上限（字节） | `maxRequestBodyBytes` |
| `--context-window-tokens` | 否 | 整数 | 上下文窗口 token 数 | `contextWindowTokens` |
| `--supports-vision` | 否 | `0`/`1` | 是否支持视觉 | `supportsVision` |
| `--is-default` | 否 | `0`/`1` | 是否默认模型 | `isDefault` |
| `--client-visible` | 否 | `0`/`1` | 客户端可选（缺省 `1`）。`0` = 仅管理端可配置：客户端新建会话与切换模型不展示，但 Agent 默认模型、机器人/渠道与已绑定会话仍可用。**文本**默认模型必须保持可见（图片 / 语音不参与客户端模型选择器，不受此约束） | `clientVisible` |
| `--price-input` | 否 | 数字 | 每百万**非缓存输入** token 价格（成本单位）；留空表示该类不计成本 | `priceInput` |
| `--price-cache-read` | 否 | 数字 | 每百万**缓存命中**输入 token 价格（OpenAI `cached_tokens` / Anthropic `cache_read_input_tokens`）；留空表示该类不计成本 | `priceCacheRead` |
| `--price-cache-write` | 否 | 数字 | 每百万**缓存写入** token 价格（Anthropic `cache_creation_input_tokens`，OpenAI 系无此概念）；留空表示该类不计成本 | `priceCacheWrite` |
| `--price-output` | 否 | 数字 | 每百万**输出** token 价格（成本单位）；留空表示该类不计成本 | `priceOutput` |

`decision` 类型说明：

- 用于前置审批的快速风险预判（Jev Decisions 协议），仅在系统设置「审批 → 前置决策模型」下拉中出现；
- **固定 `--auth-type api_key`**，不支持 `ecp`；
- `--base-url` 填**完整决策端点**（如 `https://api.typesafe.ai/v1/systemone`；OpenRouter 通道填 `https://openrouter.ai/api/alpha/decisions`），不追加任何路径后缀；
- 不参与默认模型与客户端模型选择器：`--is-default` 固定 `0`、`--client-visible` 固定 `1`（仅内部归一，客户端模型选择器只查文本模型）；`--api-protocol` / `--effort` / `--client-impersonation`、价格、视觉、上下文窗口等字段会被服务端忽略并清空。

价格规则（`price_input` / `price_output` 自 0.0.243、缓存两档自 0.0.250 起）：

- 单位是「成本单位/百万 token」，与用量分析页展示的成本同一口径；落库为 `DECIMAL(12,6)`，上限 999999.999999、最多 6 位小数。
- **留空（不传）= 该类 token 不计成本**，该模型的调用不产生成本；填 `0` 表示免费模型（成本按 0 计，与"不计"在分析页呈现不同）。
- 四类 token 分别计价：非缓存输入、缓存读、缓存写、输出。某类 token 实际产生了但对应价格留空，该次调用成本整行留空（不计入聚合），避免低估；只填输入/输出即可覆盖无缓存的调用。可直接照抄官方价目表，不必自行折算折扣。
- 价格在每次 LLM 调用**写入时快照**，之后改价只影响新调用，历史调用成本不回填。
- 本 CLI 只能设置价格、不能清空已设价格；清空请用管理后台模型编辑弹窗（清空输入框即显式置空）。

语音协议与音色（语音生成双协议）：

- 语音模型（`--model-type audio`）的 `apiProtocol` 支持 `openai-compatible`（Chat 音频输出，存量默认）与 `openai-speech`（OpenAI 专用 TTS，请求 `POST {baseUrl}/audio/speech`，响应兼容二进制音频与网关 base64 JSON 变体）。
- `openai-speech` 仅允许用于 `modelType=audio`；文本 / 图片 / 决策模型提交 `openai-speech` 会返回 `PARAM_INVALID`。
- 模型音色字段 `ttsVoice`（管理后台「语音音色」输入框，CLI `model create/update` 暂未提供独立参数）仅对 `audio + openai-speech` 保存，空串 = `alloy` 默认，最长 64 个字符；协议切回 `openai-compatible` 或非语音类型会强制归空串。
- 运行时 `text_to_speech` 的音色优先级：工具显式 `voice` > 模型 `ttsVoice` > `alloy`；`speed` 参数仅 `openai-speech` 支持；`openai-compatible` 模型不自动注入模型音色，存量行为不变。
- `openai-speech` 按字符计费且响应无 usage，`llm_call` 照常记录（协议 `openai-speech`、场景 `voice_synthesis` / `connectivity_test`），token 记 0、不产生成本（未配价时 `cost_micros` 为 NULL，聚合忽略）。

`POST /models`

```bash
export MAO_BASE_URL=https://mao.example.com
mao model create \
  --name 'GPT-4o' \
  --provider openai \
  --base-url 'https://api.openai.com/v1' \
  --api-key 'sk-xxx' \
  --model-id 'gpt-4o' \
  --context-window-tokens 128000 \
  --supports-vision 1 \
  --is-default 0 \
  --price-input 2.5 \
  --price-cache-read 0.25 \
  --price-cache-write 3.12 \
  --price-output 10
```

---

## 命令：mao model update

### 用途

更新已有模型配置。需要管理权限。

### 参数说明

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--id` | 是 | 整数 | 模型 ID | 路径 |
| `--name` | 否 | 字符串 | 显示名 | `name` |
| `--provider` | 否 | 字符串 | 提供商 | `provider` |
| `--base-url` | 否 | 字符串 | 模型 API 地址；decision 类型为完整决策端点（不追加路径） | `baseUrl` |
| `--api-key` | 否 | 字符串 | API Key；**留空表示不修改**（0.0.84 起编辑弹窗不回填掩码值，误提交掩码会被拦截提示） | `apiKey` |
| `--auth-type` | 否 | `api_key`/`ecp` | 凭证方式切换（不传=保持原值）；切到 `ecp` 要求系统已启用 ECP 飞书登录，且不要求再填 `--api-key`；decision 固定 `api_key` | `authType` |
| `--model-id` | 否 | 字符串 | 模型 ID | `modelId` |
| `--model-type` | 否 | `text`/`image`/`audio`/`decision` | 模型类型（不传=保持原值） | `modelType` |
| `--api-protocol` | 否 | 字符串 | 上游协议（不传=保持原值）；取值与 `create` 一致，语音模型支持 `openai-compatible` / `openai-speech` | `apiProtocol` |
| `--effort` | 否 | 字符串 | 推理强度参数 | `effort` |
| `--client-impersonation` | 否 | 字符串 | 客户端伪装标识 | `clientImpersonation` |
| `--max-request-body-bytes` | 否 | 整数 | 单次请求体上限（字节） | `maxRequestBodyBytes` |
| `--context-window-tokens` | 否 | 整数 | 上下文窗口 | `contextWindowTokens` |
| `--supports-vision` | 否 | `0`/`1` | 视觉 | `supportsVision` |
| `--is-default` | 否 | `0`/`1` | 默认 | `isDefault` |
| `--client-visible` | 否 | `0`/`1` | 客户端可选（不传=保持原值）；`0` = 仅管理端 | `clientVisible` |
| `--price-input` | 否 | 数字 | 每百万非缓存输入 token 价格（成本单位） | `priceInput` |
| `--price-cache-read` | 否 | 数字 | 每百万缓存命中输入 token 价格（成本单位） | `priceCacheRead` |
| `--price-cache-write` | 否 | 数字 | 每百万缓存写入 token 价格（成本单位） | `priceCacheWrite` |
| `--price-output` | 否 | 数字 | 每百万输出 token 价格（成本单位） | `priceOutput` |

价格口径与限制同 `create`（见上文「价格规则」）。

`PUT /models/{id}`

```bash
mao model update --id 1 --name 'GPT-4o-prod' --is-default 1
```

---

## 命令：mao model delete

### 用途

删除模型。需要管理权限。

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | 模型 ID |

`DELETE /models/{id}`

```bash
mao model delete --id 1
```

---

## 命令：mao model set-status

### 用途

启停模型。需要管理权限。

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--id` | 是 | 整数 | 模型 ID | 路径 |
| `--status` | 是 | 整数 | 状态（通常 `1` 启用 / `0` 停用） | `status` |

`PATCH /models/{id}/status`

```bash
mao model set-status --id 1 --status 1
```

---

## 命令：mao model test

### 用途

测试模型连通性。需要管理权限。文本模型仅发送一条 `Hi` 用户消息进行基础调用，不探测 mid system message 支持；返回 `connectivity`、`connectivityOutput`、`durationMs`，失败时包含 `error`。语音模型仍执行语音合成测试：`openai-compatible` 走 Chat 音频输出，`openai-speech` 向 `/audio/speech` 发送固定测试文本并返回音频（试听 / 格式 / 大小 / WAV 采样率），失败时展示脱敏后的错误。文生图模型调用 `POST {baseUrl}/images/generations`（提示词 `a professional product photo of a glossy red ceramic mug on a wooden table, soft studio lighting, sharp focus, realistic reflections, high detail`、`quality=low`），返回 `imageTest: true`，成功只带耗时，失败带 `error`；会真实出图并消耗额度。文生图模型的 `apiProtocol` / `effort` 在创建和更新时被忽略并清空。决策模型发送固定只读决策探针（`read_file` / `README.md`，不发真实工具参数），返回 `decisionTest: true`、`decisionProbability`（`answers.probe.noul`）、`decisionModel`（上游返回模型）与耗时，失败带 `error`；探针不写 `llm_call`。

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | 模型 ID |

`POST /models/{id}/test`

```bash
mao model test --id 1 --raw
```

## 与会话的关系

创建/更新会话时可传 `--model-id`（模型主键）。不传则服务端使用默认模型。
