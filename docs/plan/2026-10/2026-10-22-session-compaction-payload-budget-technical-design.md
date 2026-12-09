# 会话压缩新增「请求体体积」触发 + 图片前置压缩 技术方案

- 状态：已实施（2026-12-09 按代码核实）；原状态：基础方案（2026-10-22 修订：缓存优先版，待评审后实施）
- 日期：2026-10-22
- 事故来源：会话 1396（王胡云 / 「VTN APP 首页改版方向」）连续 5 次 `LLM API returned 413`，会话被置为 `FAILED`
- 本版修订（按 2026-10-22 评审意见）：
  1. **压缩请求必须命中前缀缓存**：默认不剥图，压缩阈值控制在供应商上限的 80% 以内，保证「压缩请求 = 主请求前缀 + 一条指令」仍在供应商上限内；
  2. **图片只在 >1.5MB 时压缩**，≤1.5MB 原样使用，避免无差别有损重编码；
  3. **去掉注入侧总量预算（原 L2）与适配器兜底（原 L3）**：两者都会引入周期性前缀变化或重复编码，收益不及代价；存量数据由体积触发压缩兜底。
- 范围：后端 harness 的压缩触发、压缩请求构造、图片写入侧压缩；模型表新增 1 个可选上限字段；管理后台新增 1 个压缩配置项。**不改** WS 事件协议
- 关联代码（当前工作区 `mao/`，2026-10-22）：
  - `backend-ts/src/harness/core/compaction-config.ts`（压缩阈值）
  - `backend-ts/src/harness/core/compaction-service.ts`（触发判定、压缩请求派生、结果校验）
  - `backend-ts/src/harness/core/session-compaction-orchestrator.ts`（三个触发入口的统一编排）
  - `backend-ts/src/harness/core/harness-service.ts:498-522`（request_start 触发）
  - `backend-ts/src/harness/core/agent-loop.ts:520-545`（mid_loop 触发）、`:590-614`（manual 触发）
  - `backend-ts/src/harness/core/token-estimator.ts`（现有 token 估算口径）
  - `backend-ts/src/harness/core/active-context-calculator.ts`（锚点增量口径）
  - `backend-ts/src/harness/core/prompt-prefix-monitor.ts`（前缀指纹观测，本次复用做验证）
  - `backend-ts/src/harness/tool/prompt-image-resizer.ts`（尺寸规整，无字节目标）
  - `backend-ts/src/harness/tool/impl/read-file-tool.ts`（`readImage` 产出 data URI）
  - `backend-ts/src/harness/tool/impl/page-tools.ts`（`page_screenshot` 产出 data URI）
  - `backend-ts/src/settings/settings.service.ts` / `types.ts`（`harness.compaction.*` 配置）
  - `backend-ts/src/model/*`（模型配置，新增请求体上限字段）
  - `admin/src/views/settings/components/IntegrationConfigPanel.vue:326-332`（压缩配置表单）

## 1. 背景

### 1.1 事故数据

| 指标 | 数值 |
|---|---|
| 会话 | 1396，模型 `deepseek-v4.1-flash（official）`（provider `newapi`，`baseUrl=https://new-api.acg.team/v1`） |
| 上下文 token | 最后一次成功调用 `prompt_tokens = 180,594`（窗口 512k，远未触达 0.9×512k≈46 万） |
| 历史图片 | 54 张工具图片（`read_file` / `page_screenshot`），`message.metadata` 合计 **47.65 MiB** |
| 最后成功 | 18:32:51，请求体约 **49.76 MB** |
| 首次 413 | 18:32:55，Agent 又读了一张 461KB 截图，请求体约 **50.39 MB** |
| 失败次数 | 18:32:55 / 18:33:19 / 18:33:35 / 18:38:01 / 18:39:21 共 5 次，全部 413 |
| 上游边界 | 50MB（49.76MB 通过、50.39MB 被拒；new-api 自身 `MAX_REQUEST_BODY_MB` 默认 128，实测 60MB 空载可通过，限制在 new-api 背后的上游通道） |

### 1.2 根因

1. **每轮请求都重放全部历史图片**：`ToolMediaInjector.inject()` 把 `context.toolAttachments` 里所有历史工具图片的 base64 data URI 原样塞进请求，没有张数/字节预算。
2. **图片几乎不压缩**：`PromptImageResizer` 只在「长边 > 2048px 或 patches > 2500」时才重编码，1800×1200、1160×2048 这类合规尺寸的 PNG 截图原样保留（单张最大 2.7MB）。
3. **压缩只看 token**：线上 `triggerRatio = 0.9`，本会话 180k / 512k，永远不会触发；`TokenEstimator` 对图片只按 **1000 tokens/张** 估算（54 张 ≈ 5.4 万），图片的「字节成本」完全不参与决策。
4. **压缩请求自己也超限**：`CompactionService.deriveRequest()` 直接复制 `normalRequest`（已注入全部图片）再加一条指令，压缩请求同样是 50MB，即使强制手动整理也会 413。

### 1.3 现有机制覆盖情况

| 机制 | 位置 | 能否覆盖 |
|---|---|---|
| token 阈值压缩 | `compaction-service.ts` + `compactSession` | 否，图片按 1000 token/张，体积先行触顶 |
| mid-loop 压缩 | `agent-loop.ts:520-545` | 否，同一 token 判据 |
| 手动整理 | `agent-loop.ts:590-614` | 否，压缩请求带全部图片，同样 413 |
| 图片尺寸规整 | `prompt-image-resizer.ts` | 部分，只处理超大尺寸，PNG 不重编码 |
| 413 重试 | `openai-llm-adapter.ts` | 否，413 不在可重试状态白名单，直接失败 |

## 2. 目标与非目标

### 2.1 目标

1. **新增请求体体积触发**：请求体估算体积超过阈值时触发会话压缩，与 token 阈值是「或」关系。
2. **阈值跟随供应商上限**：触发阈值默认取 `min(全局 40 MiB, 供应商请求体上限 × 0.8)`，保证「压缩请求 = 主请求 + 一条指令」不会超过供应商上限。
3. **压缩请求必须命中前缀缓存**：默认**不剥离历史图片、不裁剪历史消息**，压缩请求与主请求共享完全一致的前缀，只追加一条交接指令。
4. **图片前置压缩**：工具产出图片时，**仅当图片字节 > 1.5MB** 才做有损压缩（目标 ≤1.2MB）；≤1.5MB 原样使用，不做任何重编码。
5. **不影响正常轮次缓存**：未触发压缩的轮次，请求体逐字节与改造前一致。
6. **可观测**：上下文详情能看到本次请求体积；压缩日志能看到触发原因（tokens / payload / both / manual）与实际请求体积。

### 2.2 非目标

- 不做注入侧「最近 N 张 / 总量 X MB」的历史图片裁剪（会周期性改写历史中段，破坏前缀缓存）。
- 不做适配器层逐请求重编码（每轮重复解码大图，且参数变更会造成一次性全量失效）。
- 不按供应商维护硬上限表到代码常量：上限通过模型配置显式声明，缺省用全局阈值。
- 不改动 `TokenEstimator` 的图片 token 估算口径。
- 不改压缩摘要的模型、提示词与语义契约。
- 不压缩用户上传的原始文件（落盘文件保持原样），只压缩「发给模型的副本」。
- P0 不做 413 自动降级重试（列为 P2 可选）。

## 3. 方案总览

```
构建请求 (PromptEngine.buildRequest)
   │  历史图片原样注入（不做张数/总量裁剪 → 前缀稳定）
   ▼
估算体积 (RequestSizeEstimator：消息 + data URI + 工具定义)
   │
   ├─ token ≥ 窗口 × triggerRatio ─┐
   └─ 体积 ≥ 触发阈值 ─────────────┴─► 触发压缩
                                         │
                                         ├─ 压缩请求 = 主请求 + 交接指令
                                         │   （不剥图、不裁剪 → 命中缓存前缀）
                                         ├─ 生成摘要 → 推进边界（整窗重置）
                                         └─ 重建请求 → 体积回到基线
   ▼
发送
```

| 机制 | 位置 | 作用 | 对缓存的影响 |
|---|---|---|---|
| A. 图片前置压缩 | `read_file` / `page_screenshot` → `PromptImageResizer.compressForStore` | >1.5MB 的图压到 ≤1.2MB，写入即固定 | 无（写入侧一次性） |
| B. 体积触发压缩 | `harness-service`（request_start）+ `agent-loop`（mid-loop） | 请求体到阈值时整窗重置 | 一次性失效（压缩本身），压缩调用命中前缀 |
| C. 阈值跟随供应商上限 | 模型配置 `maxRequestBodyBytes` | 保证压缩请求发得出去 | 保证压缩请求与主请求同前缀 |

三者关系：A 把新增图片的成本压下来；B 在总量异常时一次性重置；C 保证 B 的执行本身不额外丢缓存。

## 4. 请求体体积指标

### 4.1 定义

`requestBytes` = 最终 `ChatRequest` 序列化为 HTTP body 后的字节数（UTF-8），口径与 `harness/llm/json.ts` 的 `serializeChatRequest` 一致：`messages` + `tools` + 顶层参数（`model` / `stream` / `reasoning` / `prompt_cache_key` 等）。

采用**估算**而不是真实 `JSON.stringify`：50MB 级字符串每次构建都序列化会带来 100ms 级开销与同量级临时内存，阈值判断 ±3% 精度足够。

### 4.2 新增 `RequestSizeEstimator`（`harness/core/request-size.ts`）

```ts
export class RequestSizeEstimator {
  /** 估算整个请求的 wire bytes（UTF-8）。 */
  estimate(request: ChatRequest): number;
  estimateMessages(messages: ChatMessage[]): number;
}
```

| 组成 | 估算方式 | 说明 |
|---|---|---|
| `role` / `toolCallId` | `Buffer.byteLength` | 小字段，直接精确算 |
| `content: string` | `Buffer.byteLength` | 文本，含中文（3 bytes/字） |
| `content: ContentPart[]` | 文本 `byteLength` + `image_url.url.length` | data URI 为纯 ASCII base64，`length` 即字节数 |
| `toolCalls` | `arguments.length + id.length + 常量` | 参数是 JSON 字符串 |
| `reasoningContent` | `Buffer.byteLength` | 历史 thinking 随请求回传 |
| `tools` | `Buffer.byteLength(JSON.stringify(tool.parameters))` | 按数组引用缓存；调用方每轮新建数组时命中率为 0（见 §4.3） |
| 顶层参数 | 常量（≤1KB） | 计入 |

- **精度**：JSON 转义会让文本里的 `"` `\` `\n` 膨胀，按首/中/尾采样外推补偿（实测不补偿时 JSON 密集会话低 35%）；base64 不需要转义。估算值再乘 **1.02** 安全系数。
- **性能**：229 条消息 + 54 个 data URI，一次估算 < 2ms（`length` 为 O(1)，文本走 `byteLength` + 96K 字符采样扫）。

### 4.3 逐项公式与校准

```ts
estimate(request) =
    160                                    // model / stream / reasoning_effort / prompt_cache_key 等顶层字段
  + toolsBytes                             // JSON.stringify(tool.parameters) 的字节和（按数组引用缓存，新建数组时 miss）
  + Σ estimateMessage(m)

estimateMessage(m) =
    48                                     // role/content/tool_calls 等 key 与 JSON 标点
  + byteLength(m.role)
  + contentBytes(m.content)
  + byteLength(m.toolCallId ?? '')
  + Σ_{tc ∈ m.toolCalls} (60 + byteLength(id) + byteLength(name) + byteLength(arguments))
  + (echoReasoning && m.role === 'assistant' ? 20 + byteLength(m.reasoningContent ?? '') : 0)

contentBytes(c) =
  string  → byteLength(c) + 转义膨胀（采样估算）   // 中文 3 bytes/字；引号/换行会再膨胀
  array   → Σ { type=text      → byteLength + 转义膨胀
                type=image_url → data URI: url.length（ASCII base64，1 char = 1 byte）
                                 http(s): ~1.65MB（发送前会压成 ≤1.2MB 的 data URI）
```

口径细节：

| 项 | 口径 | 原因 |
|---|---|---|
| `image_url.url`（data URI） | 取 `.length` 而不是 `byteLength` | base64 字符集全在 ASCII 内，长度即字节数；`byteLength` 会扫 50MB 字符串 |
| `image_url.url`（http/https） | 按压缩目标最坏值 ~1.65MB 计入（1.2MB × 1.03 × 4/3 + 前缀） | 适配器发送前会下载并压缩成 ≤1.2MB 的 data URI；只算 URL 长度会严重低估上传图会话。非视觉模型实际会替换成占位文本，属保守高估（<1% 场景） |
| 文本转义 | UTF-8 字节 + 首/中/尾各取 32KB 采样外推的转义膨胀（`"` `\` `\b` `\f` `\n` `\r` `\t` 各 +1 字符，其余控制字符 +5） | 工具输出里的 JSON 在 body 中是字符串值，实测不补偿会低 35% |
| `tools` | `JSON.stringify(parameters)` 后 `byteLength`，按数组引用 `WeakMap` 缓存 | schema 是嵌套对象，只序列化一次即最终字节，不再叠加转义补偿；调用方每轮新建数组时命中率为 0（40 工具约 0.5ms，可忽略） |
| `reasoningContent` | 仅 deepseek 系（`modelId` 含 `deepseek` 或 `ds-` 前缀）的 assistant 消息计入 | 与 `serializeChatRequest` 的 `shouldEchoReasoningContent` 同口径，否则会低估 thinking 回传字节 |
| 固定开销 | 每条消息 48B、每个 toolCall 60B、顶层 160B | 覆盖 JSON key、引号、逗号；文本会话误差 <2% |
| 安全系数 | 估算结果 × 1.02 | 覆盖字段名/结构开销抖动；JSON 转义另行采样补偿 |

精度与校准：

- 图片占比高的会话（本次事故 90% 以上是 base64），误差几乎为 0；
- 纯文本会话的固定开销按消息数线性计入，229 条消息约 14KB，相对 40MB 阈值可忽略；
- 用会话 1396 回测：最后一次成功请求估算 **49.76MB**，下一轮估到 **50.39MB** 时被上游以 50MB 拒绝，与真实边界偏差 <1%；
- JSON 密集文本（工具输出里回放 JSON）：转义补偿后误差收敛到 5% 内；仍未覆盖的是极端集中在一处的转义（采样误差），由 1.02 系数与 20% 阈值余量吸收。

不计入的部分：HTTP 头、分块编码开销（合计几十字节），以及网关 gzip——按未压缩 body 估算，偏保守。

### 4.4 与 token 口径的关系

- token 判定继续用 `ActiveContextCalculator`（锚点 + 增量），既有行为不变。
- 体积判定**总是对完整请求估算**，不做锚点增量：图片注入发生在 `buildRequest` 阶段，锚点里没有「体积」概念。
- 两个指标只用于「是否触发压缩」，不参与 token 水位展示（体积在 manifest 里单独展示，见 §10）。

## 5. 触发规则

### 5.1 阈值：全局 + 模型级上限

```ts
export class CompactionConfig {
  ...
  /** 全局请求体体积触发阈值（字节）；0 表示关闭体积触发。默认 40 MiB。 */
  triggerPayloadBytes = 40 * 1024 * 1024;
}

/** 模型级供应商请求体上限（新增字段，0 = 未知）。 */
interface LlmModelConfig {
  maxRequestBodyBytes?: number | null;
}
```

生效阈值：

```
providerLimit = modelConfig.maxRequestBodyBytes ?? 0
if (providerLimit > 0) {
  effectiveTrigger = min(config.triggerPayloadBytes, floor(providerLimit * 0.8))
} else {
  effectiveTrigger = config.triggerPayloadBytes
}
```

- 供应商支持 50MB → 阈值 40MB（正好是 80%）；
- 供应商支持 32MB → 阈值 25.6MB；
- 未配置上限的模型 → 用全局 40 MiB。
- **保证**：`effectiveTrigger + 交接指令（几 KB）< providerLimit`，压缩请求一定发得出去。

> 单位：模型上限在管理后台以**十进制 MB** 输入（1 MB = 1,000,000 字节），与供应商文档口径一致；按 50MB 上限填 `50` → 落库 50,000,000 → 触发阈值 min(40MiB, 40,000,000)=40,000,000，留 20% 余量。全局阈值仍按 MiB（41943040）。

### 5.2 判定函数

```ts
export type CompactionTriggerReason = 'tokens' | 'payload' | 'both' | 'manual';

CompactionConfig.shouldTrigger(params: {
  tokens: number;
  payloadBytes: number;
  triggerWindowTokens: number;
  effectiveTriggerBytes: number;
  config: CompactionConfig;
}): CompactionTriggerReason | null;
```

```
tokensHit  = tokens >= floor(triggerWindowTokens * config.triggerRatio)
payloadHit = effectiveTriggerBytes > 0 && payloadBytes >= effectiveTriggerBytes
if (tokensHit && payloadHit) return 'both'
if (tokensHit) return 'tokens'
if (payloadHit) return 'payload'
return null
```

`force=true`（手动整理）绕过判定。

### 5.3 三个调用点

| 入口 | 现状 | 改造 |
|---|---|---|
| `harness-service.buildContext`（request_start） | 先算 `activeTokensHint` 再调 `compact`，判定在 `compactSession` 内部 | 额外传入 `payloadBytes = estimate(normalRequest)` 与 `effectiveTriggerBytes` |
| `agent-loop.ts:529-537`（mid_loop） | 调用前只判 token | 改为 `shouldTrigger(...)`；**体积检查不受 `loopMidwayCompact` 开关限制**（见 5.5） |
| `agent-loop.ts:590-614`（manual） | `force=true` | 仅补传 `payloadBytes` 用于日志与事件 |

`compactSession` 签名扩一个可选参数（向后兼容，旧调用方不传即按 token 判定）：

```ts
async compactSession(
  sessionId, expectedOldBoundary, messages, snapshotMessageIds,
  normalRequest, modelConfig, config, listener, cancelFlag,
  activeTokensHint?: number | null,
  force = false,
  sessionModelConfig?: LlmModelConfig | null,
  payloadBytes?: number | null,          // 新增
  effectiveTriggerBytes?: number | null, // 新增
): Promise<SessionCompactionResult | null>
```

### 5.4 防抖与死循环

- **同一执行内只做一次体积压缩**：`AgentExecutionContext` 新增 `payloadCompactionDone: boolean`，置位后本执行不再因体积触发压缩。
- **压缩后仍超限则不再重试**：压缩完成后重新估算，若仍 ≥ 阈值，记录 `warn` 并跳过。整窗重置后体积通常回到 MB 级，正常路径不会触发。
- **不影响 token 触发**：token 触发的既有语义与频次保持不变。

### 5.5 为什么体积检查必须独立于 `loopMidwayCompact`

`loopMidwayCompact` 控制的是「每轮工具结束后是否检查 token 水位」，默认 true。如果把体积检查挂在同一个开关下，管理员关掉该开关后，一轮内连续读 20 张大图（30MB）就可能直接撞 50MB。

因此：**体积检查在每个工具轮边界无条件执行**，`loopMidwayCompact` 只控制 token 检查、快照落库与 `context_window` 事件。

> 实现成本：体积必须对「即将发送的完整请求」估算（含本轮工具结果、图片注入），因此每个工具轮仍会 `buildRequest` 一次；关掉 `loopMidwayCompact` 只是不再多算 tokens、不写上下文快照、不推 WS 事件。

## 6. 压缩请求与缓存

### 6.1 关键约束：前缀必须与主请求一致

压缩请求 = `normalRequest` 的完整消息列表 + 末尾追加一条交接指令：

```ts
const messages = source.messages ? [...source.messages] : [];
messages.push({ role: 'user', content: appendedUserContent });
return { ...source, messages, stream: true };  // promptCacheKey 随 ...source 保留
```

只要**不改动任何历史消息**，压缩请求与主请求的最长公共前缀就是整段历史，缓存命中到历史末尾，只有末尾指令是新增 token。

### 6.2 为什么默认不剥图

- 体积触发阈值是 `min(40MiB, 供应商上限×0.8)`，压缩请求 = 阈值请求体 + 指令（几 KB），**必然 < 供应商上限**，能发出去；
- 剥图会让压缩请求在「第一张图」处与前缀分叉，导致整段历史缓存失效——这正是要避免的；
- 压缩请求的开销从「整段历史全价」降到「新增消息 + 指令 + 历史的缓存读」，以 180k 历史、2k 新增估算，两者相差约 **30 倍**（0.36 元 vs 0.011 元）。

> 边界：上面的「必然 < 上限」成立的前提是请求体在阈值附近。如果单轮工具结果一次性把体积从阈值抬到上限以上（例如一次返回 20MB 文本），压缩请求仍可能超限——这种情况由 §6.4 的兜底剥图处理，属于配置/极端输入问题，不是常态。

### 6.3 前置条件：压缩模型必须与会话模型一致

线上 `system_setting.compaction.modelId` 为空 → 压缩使用会话主模型（`session.modelId`），与主请求同 `baseUrl`、同 `modelId`，缓存可共享。

**配置约束**（需要写进运维文档/后台提示）：
- 若把 `compaction.modelId` 配成另一个模型（例如便宜的小模型），压缩请求会打到不同模型/不同上游 → **缓存必然不共享**，且摘要质量口径变化；
- 因此「压缩必须命中缓存」的前提是：`compaction.modelId` 留空，或配置为与会话相同的模型；
- 实现上两者不一致时会打 `warn`（`Compaction model differs from session model, prompt cache will miss`），便于运维发现配置漂移。

### 6.4 兜底：只有超限才剥图

构造完压缩请求后再估算一次：

```
// 剥图安全线与「触发开关」解耦：triggerPayloadBytes=0 只关触发，不能连 413 兜底一起关掉。
// 未声明供应商上限时用独立常量 40MiB（存量 50MB 会话的第一次压缩请求不能原样发出去撞 413）；
// agent 级把 trigger 调小用于「提前压缩」时，也不该让每次压缩都剥图、miss 前缀缓存。
stripLimit = providerLimit > 0 ? providerLimit - 64KB : 40MiB
if (estimate(compactionRequest) >= stripLimit) {
  // 只会在「阈值配置错误」「供应商上限填小了」或「存量超大会话」时命中：
  // 剥掉历史图片（牺牲本次缓存）保证压缩动作能执行
  stripImagesForCompaction(compactionRequest);
  log('warn', 'compaction request exceeded payload limit, images stripped (cache miss for this call)');
  // 只有已知供应商硬上限才中断；未声明上限时剥图是尽力而为，剥完仍大也继续尝试
  // （纯文本超大会话没有图可剥，直接失败会让用户会话彻底卡死）。
  if (providerLimit > 0 && estimate(compactionRequest) >= providerLimit) {
    throw new CompactionPayloadOverflowException(...);  // 走既有降级
  }
}
```

- 正常路径（阈值 = 80% 上限）永远走不到剥图分支；
- 剥图只在兜底时发生，且日志明确标注本次压缩未命中缓存，便于排查配置问题；
- 现有的 `compactionRequestTokens >= overflowWindow` token 溢出保护保持不变；
- 体积压缩的**重试上限**：`compact()` 在摘要不合规/CAS 未推进时返回 false（不抛），mid-loop 最多尝试 2 次（`MAX_PAYLOAD_COMPACTION_ATTEMPTS`），避免每个工具轮都烧一次全量历史压缩；
- **运维建议**：未填供应商上限时剥图线固定 40MiB，意味着「提前压缩」（把全局 trigger 调到 40MiB 以下）不会提前剥图；对 32MB 级通道，请在模型配置里填真实上限，才能让 20% 余量与剥图线都按真实值生效。

### 6.5 缓存命中范围（以会话 1396 为例）

| 场景 | 压缩请求实际计费 |
|---|---|
| request_start 触发 | 上一轮请求前缀全部命中；只对「上一轮结束后新增的消息 + 指令」计全价 |
| mid-loop 触发 | 最近一次主请求前缀（到上一条 assistant 消息）全部命中；只对「本轮工具结果 + 指令」计全价 |

以 180k 历史、新增 2k token 估算：压缩调用从 0.36 元（全量全价）降到约 **0.011 元**（0.007 元历史缓存读 + 0.004 元新增全价，按 2 元/M 全价、0.04 元/M 缓存读）。

## 7. 图片前置压缩

### 7.1 触发规则：只压 >1.5MB 的图

```ts
export const STORE_COMPRESS_THRESHOLD_BYTES = 1.5 * 1024 * 1024; // 1.5MB（二进制）
export const STORE_TARGET_BYTES = 1.2 * 1024 * 1024;             // 压缩目标 ≤1.2MB
export const STORE_MAX_DIMENSION = 2048;                         // 长边上限（沿用）
```

判定顺序：

1. 先做**尺寸规整**（既有行为）：长边 > 2048px 或 patches > 2500 时缩放；
2. 若结果字节 **≤ 1.5MB** → **原样返回，不重编码**（保留 PNG 无损）；
3. 若结果字节 **> 1.5MB** → 进入压缩：按目标 1.2MB 迭代（质量 80→70→60，仍超则按 0.85 缩尺寸，最多 3 轮）；
4. 编码选择：带 alpha → WebP q80（截图文字优于 JPEG）；无 alpha → JPEG q80；
5. 仍超 1.2MB 时接受实际结果并记 `warn`，不阻断工具。

> 说明：「≤1.5MB 原样返回」指不做有损重编码；尺寸本身超限（>2048px / >2500 patches）仍按既有逻辑缩放，否则模型侧无法接受。
>
> 目标值必须小于触发阈值（1.5MB → 1.2MB），否则 1.4MB 的图会被「压」成更大的 1.6MB，反而增加体积。
>
> 阈值取舍：早期默认 500KB→300KB 能把图片会话压到触发线以下，但截图文字有可见损失；改为 1.5MB→1.2MB 后绝大多数截图（含 2K 屏整屏 PNG）不再重编码，代价是图片总体积上升、图片密集会话更容易触发一次体积压缩（见 §7.4）。
>
> 边界：动图（多帧 GIF / 动画 WebP）超过 1.5MB 时会被压成单帧（sharp 默认只取首帧，视觉模型本身也只取首帧）；无法解码的图（只有文件头）按原字节转 data URI，不会丢图；极端情况下所有编码尝试都不比原图小，则保留原图（不「压大」）。

### 7.2 接入点

| 工具 | 现状 | 改造 |
|---|---|---|
| `read_file`（`readImage`） | `PromptImageResizer.resizeForPrompt`（只限尺寸） | 尺寸规整后追加 `compressForStore`（>1.5MB 才生效） |
| `page_screenshot`（`PageScreenshotTool`） | 直接把客户端 data URI 塞进结果 | 解码 data URI → 同样的两步处理；失败时回退原图并 `warn` |
| IM 入站（feishu / weixin / dingtalk） | `media.images` 的 data URI 原样进 content part | 构造 content part 时 `compressDataUriForStore`（>1.5MB → ≤1.2MB）；落盘原图不动 |
| 远程图片 URL（桌面/Web 上传图，三个 LLM 适配器） | 每轮 `downloadAndEncode` 都重新下载 + 限尺寸 | 进程内 LRU：首次下载后 `compressForStore` 到 ≤1.2MB 并缓存，后续命中不再下载/编码 |
| 其他图片工具 | `ToolImageResultProcessor` 只做透传 | 不改 |

> 写入侧压缩是**一次性**的：落库的 `message.metadata.attachments[].data_uri` 就是处理后的字节，历史回放与请求构建不再重复编码，前缀天然稳定。

### 7.3 实现方式：sharp（进程内，无外部脚本）

压缩由 `sharp ^0.34.3`（libvips 的 Node 绑定）在 backend-ts 进程内完成，**不调用 ImageMagick / ffmpeg，也不起子进程**。`backend-ts/package.json` 已有该依赖，现有的 `PromptImageResizer.resizeForPrompt` 就在使用，不新增依赖。

```ts
async function compressForStore(input: Buffer, mimeHint: string, opts) {
  const meta = await sharp(input).metadata();                 // 只读头，判断尺寸与 alpha
  const target = computeTargetSize(meta.width, meta.height);  // 长边 ≤2048、patches ≤2500

  // ≤1.5MB 且尺寸合规：原样返回，不重编码
  if (fitsLimits(meta) && input.length <= STORE_COMPRESS_THRESHOLD_BYTES) return input;  // 1.5MB

  const encode = async (width: number, height: number, quality: number) => sharp(input)
    .rotate()                                                  // 按 EXIF 方向摆正
    .resize({ width, height, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })                           // 仅无 alpha 时
    .webp({ quality, effort: 4 })                              // 有 alpha；无 alpha 用 .jpeg({ quality, mozjpeg: true })
    .toBuffer();

  for (const attempt of attempts(target)) {                    // 质量 80/70/60，再按 0.85 缩尺寸
    const buf = await encode(attempt.width, attempt.height, attempt.quality);
    if (buf.length <= STORE_TARGET_BYTES) return buf;
  }
  return best;                                                 // 仍超目标：接受最好结果 + warn
}
```

实现要点：

| 项 | 说明 |
|---|---|
| 编码格式 | 有 alpha → WebP q80；无 alpha → JPEG q80（mozjpeg）；`rotate()` 摆正 EXIF |
| 迭代上限 | 质量 80→70→60，再按 0.85 缩尺寸，最多 3 轮；总编码次数 ≤6，防止 CPU 失控 |
| 确定性 | 固定参数、无随机、不保留元数据；同一输入两次输出字节一致（单测锚定） |
| 失败处理 | 解码/编码失败 → 回退原图并 `warn`，不阻断工具 |
| 运行位置 | backend-ts 进程（`read_file` / `page_screenshot` 的工具执行进程）；runtime 镜像内置与镜像 Node ABI 匹配的 sharp，容器模式不受影响 |
| 性能 | 单张 2MP 图 10–30ms；1396 的 34 张约 0.7s，分散在各次工具调用中 |
| 并发 | 同一执行内的工具调用串行/小并发，sharp 内部有线程池，无需额外限流 |

为什么不用系统命令：runtime 镜像不含 ImageMagick/ffmpeg，子进程还要处理路径、编码、超时；sharp 已在依赖里，且与现有图片链路是同一套实现，行为一致、可单测。

### 7.4 收益实测（会话 1396 原始数据）

历史参数（500KB → 300KB）下的实测：

| 指标 | 数值 |
|---|---|
| 工具图片总数 | 59 张（54 张事故时 + 5 张恢复后新增） |
| 原始二进制合计 | 38.65 MB（base64 约 51.5MB） |
| >500KB 的图片 | **34 张，合计 30.29 MB** |
| 压到 300KB 后 | 10.2 MB，总量降到 **18.57 MB（省 20.08 MB，约 52%）** |
| 处理后 base64 体积 | 约 **24.8 MB**，低于 40 MiB 触发线 |

当前默认（1.5MB → 1.2MB）的重算：

- 同一批事故数据平均单图 716KB，**全部低于 1.5MB → 一张都不压**，base64 仍是约 51.5MB，必然触发一次体积压缩（压缩请求会按 §6.4 剥图兜底，会话不会卡死，但要付一次前缀缓存 miss）；
- 线上 1396 会话现存 15 张图（二进制 9.64MB，最大单图 1.48MB）在 1.5MB 阈值下同样零压缩，base64 由约 6.9MB 变为 12.85MB。

结论：1.5MB→1.2MB 是「画质优先」的取舍——常规截图（2K 整屏 PNG 约 0.8–1.4MB）完全不重编码，文字不会糊；代价是图片密集会话总量更高、更容易撞 40MiB 触发线。真要压总量，把这两个常量调回 500KB/300KB 即可（只影响新读入的图，历史不重写）。

### 7.5 确定性

- 同一输入 + 同一参数 → 输出字节完全一致（sharp/libvips 编码确定）；
- 压缩参数变更（部署）只影响**新读的图**，历史消息不重写 → 不产生中段变化；
- 同一条消息重放时读的是落库后的字节，不重新编码。

### 7.6 压缩次数：每张图只压一次

- 压缩发生在**工具产出图片时**（`read_file` / `page_screenshot`），不是在每次 LLM 请求时；
- 压缩结果直接写进 `message.metadata.attachments[].data_uri`，之后每次 `buildRequest` 只是把这段字符串原样注入（`ToolMediaInjector` 只做字符串拼接），**零解码、零编码**；
- 同一文件被重复读取时会产生新的工具消息并再压一次（输出确定、字节相同），历史里已有的那条不会被改写；
- 适配器层既有的 `resizeDataUri` 仍会读一次图片头（判断尺寸是否合规），合规图直接返回原 data URI、不重编码——这是改造前就有的行为，本方案不新增请求期压缩；
- 唯一新增的请求期处理是**远程图片 URL 的下载缓存**（见 §7.7）：首次下载后压缩并缓存，后续请求直接复用字符串，不再解码/编码。

### 7.7 入站图片与远程 URL 图片

**IM 入站（一次性、写入侧）**：feishu / weixin / dingtalk 在把 `media.images` 的 data URI 放进 content part 时调用 `PromptImageResizer.compressDataUriForStore`：

- 落盘原图（`media.imagePaths`）不动，Agent 仍可用 `read_file` 读原图；
- 压缩只发生在消息入库那一刻，之后历史回放读的是同一段字符串，前缀稳定；
- 压缩失败、非 data URI 或压缩后未变小 → 原样返回，不影响消息入库。

**远程 URL 图片（进程内 LRU + 条件校验）**：桌面/Web 上传的图以 URL 进入消息，三个适配器（openai / responses / anthropic）的 `downloadAndEncode` 统一走 `harness/llm/remote-image-cache.ts`：

| 项 | 取值 / 行为 |
|---|---|
| 缓存键 | URL；条目内记录 `ETag` / `Last-Modified` 作为内容版本 |
| 首次 | 下载 → `compressForStore(threshold=1.2MB, target=1.2MB)` → 存 data URI |
| 命中（TTL 内） | 直接返回 data URI，不下载、不编码 |
| 过期（TTL 1h） | 带 `If-None-Match` / `If-Modified-Since` 条件请求：304 复用旧值并续期；200 重新压缩替换 |
| 失败 | 有旧值 → 复用旧值（只 `warn`）；无旧值 → 抛错，适配器回退原始 URL |
| 淘汰 | 按 data URI 字符数的字节预算（默认 64MB）做 LRU |
| 并发 | 同一 URL 的并发请求合并成一次下载 |
| 确定性 | 同一输入 + 同一参数输出字节一致；重启后重新计算，字节相同，不破坏前缀缓存 |

## 8. 前缀缓存影响分析

### 8.1 缓存命中条件

主流供应商（OpenAI / DeepSeek / Anthropic）的前缀缓存都是「从第一条消息开始逐 token 完全匹配」：

- 每轮**尾部追加**消息 → 已有前缀继续命中；
- 历史**中段**任何改写 / 删除 / 重排 → 从该位置起全部失效。

现有 `prompt-prefix-monitor.ts` 已按这个口径做逐条消息指纹比对，`tailRewrite` 不算变化、中段变化会告警 `message prefix changed ... divergedAt=N`。

### 8.2 逐项影响

| 方案点 | 是否改动历史中段 | 对缓存的影响 |
|---|---|---|
| 图片前置压缩（>1.5MB） | 否，写入时固定 | **无**：同一条历史每轮字节一致 |
| 体积触发压缩 | 是（整窗重置） | **一次性失效**，与现有 token 压缩同性质；之后重建前缀 |
| 压缩请求（不剥图） | 否，只在末尾追加指令 | **命中**：前缀与主请求完全一致 |
| 压缩请求兜底剥图 | 是（仅在配置错误时） | 该次压缩调用不命中，日志标注 |
| Manifest 增加 requestBytes | 否（不进请求体） | **无** |

### 8.3 正常轮次零影响

未触发压缩的轮次：请求体只多了「历史图片原样注入」这一既有行为，与改造前逐字节一致（图片压缩只影响新图，且新图在写入时就已固定）。因此多轮对话的缓存命中率不会因为本方案下降。

### 8.4 触发压缩时的失效范围

- 压缩请求本身：命中历史前缀，只付新增 token；
- 压缩后的第一个主请求：历史被摘要替换 → **全量未命中一次**（与现有 token 压缩完全一致，不可避免）；
- 之后的轮次：从新前缀（system + summary + 最后一条用户消息）开始稳定命中。

以 180k 历史、2 元/M 全价计：一次压缩带来的额外成本约 0.36 元（主请求全量）+ 0.004 元（压缩调用增量），且只在 40MB 级会话发生。

### 8.5 验证方法

1. **单元测试**：同一份历史连续两次 `buildRequest`，`serializeChatRequest` 输出字节完全一致；
2. **前缀指纹**：灰度期间观察 `prompt-prefix-monitor` 日志，正常轮次只允许出现 `message prefix tail rewritten` 或没有日志；出现 `message prefix changed ... divergedAt=N` 即回归；
3. **缓存命中率**：对比改造前后 `llm_call.cached_tokens / prompt_tokens` 的分布，正常会话不应下降；
4. **专项用例**：构造 60 张图的会话，确认在 40MB 触发点之前每轮 `divergedAt` 均为空。

## 9. 配置项与默认值

| 键 | 类型 | 默认 | 生效 | 说明 |
|---|---|---|---|---|
| `harness.compaction.triggerPayloadBytes` | number | `41943040`（40 MiB） | 冷启动构建（改后需重启） | 0 = 关闭体积触发 |
| `llm_model.max_request_body_bytes`（新增列） | bigint | `0`（未知） | 模型配置即时生效 | 供应商请求体上限；>0 时触发阈值 = `min(全局, 80%×该值)` |
| `harness.compaction.triggerRatio` | number | `0.8`（线上为 0.9） | 冷启动构建 | 既有 token 触发 |
| `harness.compaction.enabled` | boolean | `true` | 冷启动构建 | 关闭后自动压缩（含体积触发）不生效，手动仍可用 |
| 图片压缩阈值 | 常量 | `1.5 MiB` | 代码常量 | >1.5MB 才压 |
| 图片压缩目标 | 常量 | `1.2 MiB` | 代码常量 | 压到 ≤1.2MB |
| 图片尺寸上限 | 常量 | `2048px / 2500 patches` | 代码常量 | 沿用现有 |

新增设置项需要同步：
- `settings/settings.service.ts`：新增 key + `optPositiveInt(..., 40 * 1024 * 1024)`；
- `settings/types.ts`：`HarnessTuningSettings.compaction.triggerPayloadBytes`；
- 模型配置：`llm_model` 加列（迁移 `V167__llm_model_max_request_body_bytes.sql`）、`LlmModelConfig` 字段、`model.routes.ts` 的读写与校验（单位 MB）；
- 管理后台：`IntegrationConfigPanel.vue` 增加压缩阈值表单项；模型编辑页增加「请求体上限（MB）」可选输入；
- `harness-service.resolveCompactionConfig` 的 Agent 级合并补字段。

## 10. 可观测

### 10.1 上下文详情

`ContextManifest` 增加两个数字字段（随现有 `context_window` 事件的 manifest 下发，不改 WS 协议）：

```ts
export interface ContextManifest {
  ...
  /** 本次请求估算体积（字节）。 */
  requestBytes?: number;
  /** 生效的体积阈值（0 表示关闭）。 */
  payloadLimitBytes?: number;
}
```

`trimContextManifest` 的 8KB 上限不变；前端在上下文抽屉顶部展示「请求体积 12.3 MB / 40 MB」，超过 80% 标黄。

### 10.2 日志

- 触发：`Session compaction triggered reason=payload bytes=44040192 threshold=41943040 sessionId=1396`
- 阈值来源：`compaction trigger resolved: global=41943040 providerLimit=52428800 effective=41943040`
- 缓存保护兜底：`compaction request exceeded provider limit, images stripped (cache miss for this call)`
- 图片压缩：`Image compressed tool=read_file path=... 0.76MB -> 0.29MB (1500x1180 webp q80)`
- 跳过重压：`Image kept as-is tool=read_file path=... 0.45MB`

### 10.3 压缩事件（P1 可选）

`session_compaction_event` 增加 `trigger_reason`（varchar 16）与 `payload_bytes_before/after`（bigint），迁移 `V168__compaction_payload_reason.sql`。P0 先只写日志。

## 11. 存量数据与兼容

1. **存量会话**（如 1396 的 47.6MB 图片）不改数据：下次请求体积 ≥ 阈值 → 触发一次压缩 → 窗口重置后回落。
2. **已完成的一次性处置**：1396 已通过 `JSON_REMOVE(metadata, '$.attachments[0].data_uri')` 剥离最早 44 张图（备份 `/data/mao-data/backup/session-1396-metadata-20261022-200227.json.gz`），属于临时运维动作，方案落地后不再需要。
3. **JSONL 导出 / 压缩归档**：`message-jsonl.ts` 本就把 data URI 替换为占位符，行为不变。
4. **无视觉能力的模型**：`ToolMediaInjector` 已有 `supportsVision` 短路，不受影响。
5. **压缩模型配置**：`compaction.modelId` 必须留空或与会话模型一致，否则压缩请求不共享缓存（见 §6.3）。

## 12. 风险与取舍

| 风险 | 影响 | 对策 |
|---|---|---|
| 压缩触发导致上下文被摘要化 | 长会话细节丢失 | 默认 40MB 远高于正常会话（绝大多数 < 5MB）；阈值可配 |
| 图片有损压缩影响识别 | 截图文字可能不清 | 只压 >1.5MB 的图（常规 2K 整屏截图不重编码），目标 1.2MB、长边 2048px；保留原文件路径，模型可 `read_file` 重看 |
| 1.5MB 阈值压缩面变小 | 图片密集会话总量更高（1396 平均单图 716KB 全部不压），更容易撞 40MiB 触发线 | 体积触发 + 剥图兜底保证不卡死；需要压总量时把阈值/目标调回 500KB/300KB |
| 供应商上限填错 | 阈值过高 → 413；过低 → 频繁压缩 | 模型配置可随时改；未填时用全局 40MiB；P2 加 413 自愈 |
| 压缩模型被配成别的模型 | 压缩请求吃不到缓存 | 后台提示「留空 = 使用会话模型（可命中缓存）」；日志记录本次压缩使用的模型 |
| 网关把同一模型路由到不同上游 | 压缩请求命中率不稳定 | 不在本项目控制范围；`prompt_cache_key` 已用于 Responses 粘性路由 |
| 单图压缩后仍偏大 | 个别复杂截图压不到 1.2MB | 接受实际结果并记 `warn`，不阻断工具；总量仍由体积触发压缩兜底 |

## 13. 测试计划

### 13.1 单元测试

- `request-size.spec.ts`：空请求、中英混排文本、54 张 data URI、工具定义；与 `JSON.stringify` 真实值误差 ≤5%。
- `compaction-config.spec.ts`：`shouldTrigger` 四象限；`effectiveTriggerBytes` 在「未配置上限 / 上限 50MB / 上限 32MB」三种情况下的取值。
- `compaction-service.spec.ts`：
  - 体积触发时压缩被调用；
  - **压缩请求消息列表与 `normalRequest` 完全一致（只在末尾多一条指令）**；
  - 阈值配置错误导致压缩请求超限时，剥图分支生效并打日志；
  - `force=true` 绕过判定。
- `prompt-image-resizer.spec.ts`：
  - ≤1.5MB 输入原样返回（字节完全一致）；
  - >1.5MB 输入压到 ≤1.2MB；
  - alpha 图走 WebP；
  - 同输入两次输出字节一致（确定性）。
- `file-tools.spec.ts` / `page-tools.spec.ts`：`data_uri` 为处理后字节，`size_bytes` 口径正确。

### 13.2 集成 / 回归

- 构造 60 张 2MB 图片的会话（1.5MB 阈值下每张压到 1.2MB，合计约 72MB base64 约 96MB）→ 请求体积越过 40MiB → 触发一次体积压缩 → 压缩请求（>40MiB 安全线）剥图兜底后能发出 → 之后按新窗口继续。
- 反向：构造 30 张 1MB 图片（低于 1.5MB 阈值，全部原样）→ 不产生任何有损重编码，只由体积触发压缩兜底。
- 回归：普通会话（<1MB）不产生任何压缩调用（spy 断言 `compact` 未调用）。
- 缓存回归：同一历史连续两次构建请求，序列化字节一致。

### 13.3 手工验证

- 复现 1396 形态：连续读 20 张 2K 截图，观察请求体积曲线、压缩触发点、压缩后继续对话。
- 视觉可用性：同一张 UI 截图，压缩前后让模型描述页面元素，对比准确率。

## 14. 上线与回滚

- 后端改动走现有流程：工作区改代码 → push `origin/main` → `/data/deploy-mao.sh --backend-only`（蓝绿重启）。
- 配置默认即开启；临时关闭体积触发：`harness.compaction.triggerPayloadBytes = 0` 并重启。
- 图片压缩回退：代码级开关（`HARNESS_IMAGE_COMPRESS=off`）保留一个版本，稳定后删除。
- 回滚不影响已压缩的历史数据（只是图片小一点），无需数据订正。

## 15. 分期实施

| 阶段 | 内容 | 价值 | 预估 |
|---|---|---|---|
| P0 | §4 估算器、§5 体积触发 + 模型上限、§6 压缩保缓存、§7 图片前置压缩（>1.5MB） | 消除 413 卡死；压降低频；正常轮次缓存零影响 | 1.5–2 天 |
| P1 | §10 manifest 展示、压缩事件记录 reason/bytes | 可观测性 | 0.5–1 天 |
| P2 | 413 自愈（剥图重试一次）、按模型灰度阈值 | 对未知上游兜底 | 1 天 |

## 16. 待确认问题

1. **压缩目标字节**：已确认 `>1.5MB 才压、目标 ≤1.2MB`（画质优先；目标必须小于阈值）。若图片密集会话频繁撞 40MiB，可把两个常量整体调回 500KB/300KB。
2. **模型级上限**：新增 `llm_model.max_request_body_bytes`（MB），默认 0 = 未知、用全局 40MiB。是否所有模型都填？建议至少给 50MB 通道的模型填 50。
3. **图片格式**：PNG 截图压缩时默认转 WebP（带 alpha）或 JPEG（无 alpha），是否接受无损转有损？若要求保持 PNG，可改为「仅缩尺寸 + PNG 重编码」，收益会明显下降。
4. **触发阈值是否按模型灰度**：P0 先用全局 + 模型上限，暂不做按模型独立阈值。


