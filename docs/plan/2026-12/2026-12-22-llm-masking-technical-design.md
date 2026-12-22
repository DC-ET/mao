# LLM 请求脱敏（Privacy Masking）技术方案

- 日期：2026-12-22
- 状态：提案（待评审）
- 范围：backend-ts + shared/contracts + desktop + admin + 文档；不涉及 android 原生改动
- 调研依据：[yetone/magpie](https://github.com/yetone/magpie)（Go，MIT）脱敏实现逆向调研，核心参考 `internal/redact/`（规则引擎 + 占位符 + 还原 + 流式 writer）、`internal/masking/`（编排层）、`internal/gwmw/`（网关中间件）、`internal/pii/`（本地 NER 模型，本期不做）
- 关联代码：`backend-ts/src/app-llm-engine.ts`、`backend-ts/src/usage/recording-llm-adapter.ts`、`backend-ts/src/usage/recording-llm-chat-client.ts`、`backend-ts/src/usage/llm-call-context.ts`、`backend-ts/src/harness/llm/chat-request.ts`、`backend-ts/src/harness/llm/llm-adapter-facade.ts`、`backend-ts/src/harness/core/agent-loop.ts`、`backend-ts/src/session/session-title.service.ts`、`shared/contracts/src/`

## 0. 决策记录（待与需求方确认）

| # | 议题 | 定稿 |
|---|---|---|
| 1 | 威胁模型 | 防止用户秘密**明文到达 LLM 厂商**（厂商日志/泄露/训练留存）。不防 Mao 服务端自身与 DB——DB 本就存明文消息，本期不改静态存储口径 |
| 2 | 语义 | 出站掩码 + 入站还原：同一会话内用户看到的仍是真实值，厂商只见到占位符 |
| 3 | 接入形态 | 适配器装饰器（`MaskingLlmAdapter` 包 `LlmAdapterFacade`、`MaskingLlmChatClient` 包旁路 chat client），不做独立网关代理 |
| 4 | 失败策略 | 出站掩码阶段引擎异常 → **fail-closed**（请求扣留，不上送原文）；入站还原阶段异常 → 逐 chunk 降级放行原样 + warn 日志（还原失败无法回滚已出站请求） |
| 5 | 检测能力 | 仅规则引擎（约 20 条规则 + 校验器），含 CJK 密码/密钥命名规则；**不做**本地 NER 模型、图片 OCR 脱敏（Phase 3 再议） |
| 6 | 占位符 | `{{KIND_hash8}}`，HMAC-SHA256(kind‖value) 确定性生成；HMAC key **按用户**生成、`SETTINGS_SECRET` AES-GCM 加密存 DB，跨重启/多实例稳定；值映射仅进程内 LRU（重启后由下一轮请求重新掩码自动重建，无需持久化） |
| 7 | 开关层级 | admin 全局总开关（`system_setting`，默认关）+ 用户级偏好（默认关）。两级都开才生效 |
| 8 | 还原时机 | 适配器出口统一还原（流 delta 与非流响应）；此后 agent-loop、WS、DB 落库均为明文，无静态占位符 |
| 9 | 场景覆盖 | 走 `LlmAdapter`/`LlmChatClient` 的全部场景（agent、compaction、标题、记忆、git commit、飞书摘要等）按 userId 命中即掩；`voice_synthesis`（TTS 朗读无法还原）与 `connectivity_test`（无用户内容）跳过 |
| 10 | 审计 | 新表 `masking_event` 按次记录命中元数据（kind/head/len/占位符/action，**不存原值**）；admin 复用 `analytics:read` 权限查看，用户在设置页看自己的记录 |
| 11 | 用量口径 | 掩码发生在 `RecordingLlmAdapter` 内层 → 记账的 requestBytes/usage/成本反映厂商实际收到的（掩码后）请求，与计费一致 |

## 1. 需求背景

### 1.1 现状（代码事实）

- Mao 所有 LLM 调用集中在 backend-ts 服务端：`assembleLlmEngine()`（`app-llm-engine.ts:74-120`）组装 `LlmAdapterFacade` 并包一层 `RecordingLlmAdapter` 记账；agent 主循环在 `harness/core/agent-loop.ts:501` 调 `llmAdapter.stream`；旁路场景（标题 `session-title.service.ts:235`、压缩、记忆抽取、git commit message、飞书摘要、连通性测试）共用同一实例或走 `LlmChatClient` 链（`usage/recording-llm-chat-client.ts`）。
- 每次调用的用户/会话/场景上下文由 `LlmCallContext`（AsyncLocalStorage，`usage/llm-call-context.ts`）携带，适配器内可取到 `userId`。
- 用户消息与工具结果（命令输出、读文件、`.env` 等）常含 API key、密码、内网地址等秘密，当前**原样进入厂商请求体**。
- 流式链路：适配器产出 `StreamChunk` → agent-loop 回调拼装 content/thinking/toolCalls → `StreamingWsHandler` 推 WS → 前端渲染；assistant 消息与 tool_calls 由 persistenceCallback 落库。

### 1.2 magpie 调研结论（能力来源）

- 双向确定性替换：出站把敏感值换成 `{{API_KEY_k3v9x2mq}}`（HMAC-SHA256 截断 base32，同值恒同占位符，保 prompt cache 与多轮一致），入站按占位符换回。
- 97 条内置规则（35 类），误报防线完善：markers 子串预筛、校验器（Luhn、中国身份证校验码、email TLD、`notASlug`）、量词排除（`密钥为 2048 位`）、代码/变量名排除。
- JSON 请求掩码用字节级扫描是因为它做代理必须保字节；Mao 自建请求体，直接结构化 walk 即可（详见 §3.1）。
- 还原需处理模型改写：大小写、丢/多括号、括号内空格、URL 编码（`%7B`）；流式响应中占位符可能**跨 chunk 分裂**，需按文本路径持有尾部拼接还原。
- `signature/encrypted_content/id/name` 等键必须豁免（厂商签名遮词即 400）。
- fail-closed：掩码组件不可用时请求扣留（503），绝不原文出站。
- 审计只记元数据不记值。

## 2. 需求描述

### 2.1 要做的

1. backend-ts 新增 `masking` 领域：规则引擎、占位符/值存储、请求掩码、响应还原、适配器装饰器、用户偏好与事件存储、REST API。
2. 契约：`@mao/contracts` 新增 `MaskingKind`/`MaskingAction`/事件摘要类型；desktop/admin 汉化表 `Record<MaskingKind, string>`。
3. desktop 设置新增「隐私」页：总开关、个人信息档（邮箱/手机号/证件/银行卡）、自定义敏感词、豁免值列表、脱敏预览（试一段文本看遮了什么）、本人最近脱敏记录。
4. admin：系统设置新增脱敏总开关卡片；观测新增脱敏事件列表（按用户/时间筛选）。
5. 测试、changelog、README/DEPLOY、mao-cli skill 同步。

### 2.2 明确不做（Phase 3 再议）

- 本地 NER 模型（1.6GB 下载、独立进程、GPU 管理）识别规则外的人名/地址。
- 图片 OCR 脱敏、语音脱敏、Warn/Block 三档动作（本期只有 mask/allow）、同形假 key（shape 模式）。
- DB 静态数据脱敏、历史存量消息回溯掩码。
- `magpie` 的路由级「已发送文本」记忆缓存（`sentSpans`）——Mao 每轮从 DB 明文重建上下文，规则引擎带预筛的性能足够，先不做缓存，压测后按需补。

### 2.3 验收口径

1. 用户开启脱敏后：含 `sk-…`、`password = "…"`、`密码：xxx`、邮箱、手机号等秘密的会话，厂商请求体中这些值全部为占位符（以 llm_calls 记录的请求摘要与日志抽查验证）。
2. 模型回复引用占位符时，用户在桌面端看到的与 DB 落库的均为真实值；占位符被模型改写（大小写/空格/URL 编码）仍能还原。
3. 占位符跨 chunk 分裂时无残留（不出现半个 `{{API_` 漏到前端）。
4. thinking signature、工具 id/name、图片/音频 data、URL 等字段原样通过，厂商不报 400。
5. 脱敏关闭时全链路字节级行为与现状一致（装饰器直通）。
6. 掩码引擎抛异常时请求不发出（fail-closed），用户得到明确报错。
7. 同一值在多轮中占位符稳定，厂商前缀缓存命中不劣化（对比开关前后 `cachedTokens`）。

## 3. 技术选型

### 3.1 方案对比

| 方案 | 说明 | 结论 |
|---|---|---|
| A. 适配器装饰器（选定） | 在 `LlmAdapterFacade` 外再包一层装饰器，出站掩 `ChatRequest`、入站还原 `StreamChunk`/`ChatResponse` | 与既有 `RecordingLlmAdapter` 同构；一处接入覆盖全部场景；TS 内实现引擎，无新进程 |
| B. HTTP 网关代理（magpie 形态） | 在 backend 出站 fetch 与厂商之间架代理，掩原始字节 | 需要字节级 JSON 扫描与四协议 SSE 逐事件解析，工程量数倍于 A；Mao 无此约束 |
| C. 各调用点散改 | 在 agent-loop、标题服务等每个出站点分别掩/还原 | 漏一处即泄露；还原逻辑散落难测，否决 |

### 3.2 关键技术选型

- 检测：移植 magpie 规则子集为 TS 正则 + 校验器函数；模块加载时一次性编译（Go 侧 `lazyre` 的懒编译在 TS 无必要）。
- 占位符：HMAC-SHA256（Node `crypto`）+ base32 小写截 8 位，格式与 magpie 一致（`{{KIND_hash8}}`），便于未来沿用其测试语料。
- 流式还原：在装饰器包装的 `StreamCallback.onChunk` 内做「逐 chunk 还原 + 尾部持有」，状态按路径（content / reasoningContent / toolCalls[i].arguments）隔离——Mao 的 `StreamChunk` 路径种类远少于 magpie 处理的四协议原始事件，状态机大幅简化。
- 每用户 HMAC key：AES-GCM 加密落 `user_masking_preference.hmac_key_cipher`，复用 `crypto/aes-gcm.ts` 与 `SETTINGS_SECRET`。
- 值映射：进程内 LRU（20 万上限，超限淘汰最旧一半）。「重启/换实例后映射丢失」无需持久化兜底：每轮请求都从 DB 明文重建上下文并重新掩码，占位符在响应返回前已重新插入映射（自愈）。

## 4. 详细设计

### 4.1 总体数据流

```
ChatRequest(明文) ─► MaskingLlmAdapter
                        │ ①掩码：walk messages/tools → 命中值→占位符（LRU 记映射，hits 收集）
                        │ ②事件：masking_event 落一行（hits 元数据）
                        ▼
                  RecordingLlmAdapter(记账：掩码后口径) ─► LlmAdapterFacade ─► 厂商
                        │
   StreamChunk ◄────────┘ ③还原：content/reasoningContent/toolCalls.arguments
   ChatResponse ◄────────      逐路径还原 + 尾部持有（跨 chunk 占位符拼接）
                        ▼
        agent-loop / StreamingWsHandler / DB（均为明文，无占位符）
```

装饰器组装（`app-llm-engine.ts`）：

```ts
const llmAdapter = new RecordingLlmAdapter(
  new MaskingLlmAdapter(
    new LlmAdapterFacade(/* 原样 */),
    maskingService,
  ),
  llmCallService,
);
```

旁路链路同理：`new RecordingLlmChatClient(new MaskingLlmChatClient(delegate, maskingService), callService)`。注意 `LlmChatMessage`（`model/types.ts:126`，仅 role/content/audio）是 `ChatMessage` 的简化子集，掩码核心按「消息内容字符串 + 豁免键」抽象复用，两链各写一个薄 walk 适配，`audio.data` 同样豁免。

### 4.2 契约（`shared/contracts/src/masking.ts`）

```ts
export type MaskingKind =
  | 'API_KEY' | 'TOKEN' | 'SECRET' | 'PASSWORD' | 'PRIVATE_KEY'
  | 'EMAIL' | 'PHONE' | 'ID_CARD' | 'BANK_CARD' | 'CUSTOM';

export type MaskingAction = 'mask' | 'allow';

export interface MaskingHit {
  kind: MaskingKind;
  action: MaskingAction;
  placeholder: string;   // {{API_KEY_ab12cd34}}
  head: string;          // 值前 4 字符（审计线索，非全值）
  len: number;           // 值长度
  by: string;            // 命中来源：rule:<名> | word | model(预留)
  field: string;         // 命中字段路径：user.content / tool.args / tools.description
}

export interface MaskingEventSummary { id, userId, sessionId, scene, maskedCount, restoredCount, unresolvedCount, durationMs, createdAt, hits: MaskingHit[] }
```

前端汉化：desktop `src/utils/maskingLabels.ts`、admin 同名文件，均用 `Record<MaskingKind, string>` / `Record<MaskingAction, string>` 声明吃编译期穷尽（沿用 `llmCallLabels.ts` 范式）。

### 4.3 规则引擎（`backend-ts/src/masking/rules.ts`）

规则 = `{ kind, re, markers[], validators[], category }`。先对文本做 markers 快速 `indexOf` 预筛（如 `sk-`、`ghp_`、`@`、`AKIA`、连续数字等），任一 marker 命中才跑对应正则；全部未命中直接返回空——大历史体量下开销可控的关键。

v1 规则清单（对齐 magpie `internal/redact/redact.go:225-340`，按对 Mao 用户的价值裁剪）：

| 类别 | 规则 | 校验器/防线 |
|---|---|---|
| PRIVATE_KEY | PEM 块 `-----BEGIN … PRIVATE KEY-----…` | — |
| API_KEY | `sk-`（含 `sk-ant-/sk-proj-` 前缀变体）、`*_sk_*`、`ark-`、`ghp_/gho_/ghu_/ghs_/ghr_/github_pat_/glpat-`、`AIza`、`xox`、`sk/rk_live_`、`AKIA/ASIA`、`hf_/gsk_/xai-/npm_/pypi-/dop_v1_/SG.` | `notASlug`（排除 URL slug）、token 字符边界 |
| TOKEN | JWT（`eyJ….eyJ….`）、Google `ya29.` / `1//0` | 长度边界 |
| SECRET | `password/secret/token/api_key/access_key/secret_key/auth/credential` 等字段名 + `:`/`=` + 引号值（`.env`/配置形态）；全大写 `*_KEY`/`*_PASS` 环境变量赋值；`Authorization`/`Cookie`/`Set-Cookie` 头值（行首与 curl `-H` 两形态） | `secretValue`（须含字母+数字或长度达标）、排除 `"key":"value"` 短值 |
| PASSWORD | URL userinfo 密码（`scheme://user:pass@host`） | 结尾取最后一个 `@` 前段 |
| SECRET（CJK） | `密码/口令/密钥/令牌/金鑰` + `为/是/：/:/=` + 值（magpie cjkPasswordNames/cjkKeyNames 同款） | 量词排除表（`位/字节/个/次/秒/…`）、纯数字需 ≥6 位 |
| EMAIL | 标准邮箱正则 | `realEmail`：常见 TLD 白名单 + 排除文件名/版本号形态 |
| PHONE | `1[3-9]\d{9}`（可选 +86 前缀） | 数字边界（不嵌在更长数字串里） |
| ID_CARD | 18 位身份证（出生段校验） | GB11643 校验码 |
| BANK_CARD | 13-19 位（可含空格/连字符分组） | Luhn |

自定义项：用户偏好里的 `customWords`（原值列表，子串匹配，kind=CUSTOM）与 `allowList`（精确原值，命中即放行并记 action=allow）。ASCII 大小写折叠匹配（`anyCase`，上限 4096 词）。

### 4.4 占位符与值存储（`placeholder.ts` + `store.ts`）

```ts
// 占位符：HMAC-SHA256(key, kind + '\x00' + value) → base32 小写截 8 位
tag = `{{${kind}_${b32(hmac)[:8].toLowerCase()}}}`
```

- **per-user key**：32 字节随机；首次使用时生成，`encryptAesGcmNonNull(base64(key), SETTINGS_SECRET)` 存 `user_masking_preference.hmac_key_cipher`，进程内按 userId 缓存。
- **值映射**：全局 `Map<placeholder, value>` + use-clock，上限 200_000，超限淘汰最旧一半（对齐 magpie `makeRoom`）。跨用户无键冲突（hash 含在占位符内）。
- **自愈性**：映射不持久化。实例重启/漂移后，下一轮请求从 DB 明文重建上下文重新掩码，占位符在响应回来前已回填映射；仅「上一轮响应中模型引用、本轮上下文不再包含」的极端场景出现 unresolved，计数入事件表。
- 重置用户 key（偏好页按钮）→ 旧占位符自然失效，无数据损坏（DB 存的是明文）。

### 4.5 请求掩码（`mask.ts`）

输入 `ChatRequest`，输出掩码后副本 + `MaskingHit[]`。walk 规则：

| 字段 | 处理 |
|---|---|
| `messages[].content`（string） | 掩码 |
| `messages[].content`（ContentPart[]） | 仅 `text` 分项掩码；`imageUrl.url` 整体豁免 |
| `messages[].reasoningContent` | 掩码（历史思考回传） |
| `messages[].toolCalls[].function.arguments` | 掩码（作为普通文本扫描；转义引号形态由校验器兜底） |
| `messages[].toolCalls[].function.name`、`id`、`toolCallId`、`role`、`type`、`name` | **豁免**（kept 键） |
| `messages[].toolCalls[].reasoning.encryptedContent` | **豁免**（sealed） |
| `messages[].audio.data` | **豁免**（base64） |
| `tools[].function.description` | 掩码 |
| `tools[].function.parameters`、`name` | **豁免**（结构供厂商校验，遮词即 400，magpie #3143 教训） |
| `temperature/stream/reasoning/thinking/promptCacheKey` 等 | 非文本，不触碰 |

实现上返回**新对象**（浅拷贝消息数组，仅替换被改动的字符串字段），不改入参——重试路径（agent-loop 重发同一 request）需要原始明文。命中文本以「倒序区间替换」合并（重叠区间按规则优先级取一），保证一次扫描一次重组。

豁免键集合对齐 magpie `kept`（`internal/redact/json.go:25`）裁剪 Mao 实际字段：`signature/thoughtSignature/thought_signature/encrypted_content/reasoning_opaque/continuation_token/id/tool_call_id/call_id/item_id/type/role/name/model/media_type/mime_type/url/image_url/stop_reason/finish_reason/status/object/event`。

### 4.6 响应还原（`restore.ts`）

**占位符识别**：正则 `\{\{[A-Za-z][A-Za-z0-9_]*_[A-Za-z0-9]{8}\}\}`。查表前先 `canonical()` 归一（类别段大写、hash 段小写），容忍模型改写大小写。

**还原变体（v1 全支持）**：

1. 原样 `{{X}}`；
2. 大小写变体（canonical 归一后命中）；
3. 括号内空格 `{{ X }}`；
4. 单/双侧丢括号 `{X}`/`{{X}`/`X}}`（括号匹配逻辑移植 magpie `braces()`）；
5. URL 编码括号 `%7B…%7D` / HTML 实体 `&#123;…&#125;`——值按对应编码写回（`encodeURIComponent` / HTML escape），与 magpie `enc` 语义一致；
6. 写入 tool args 的还原值经 JSON 转义（`JSON.stringify(v).slice(1,-1)`），与 args 是 JSON 字符串文本的语义对齐；content/reasoning 路径原样写回。

**流式尾部持有（跨 chunk 占位符）**：`StreamRestoreSession` 维护每路径 pending 尾巴：

```
onText(path, piece):
  s = pending(path) + piece
  cut = 最长后缀长度，使其匹配「占位符严格前缀」且总长 ≤ 46
        （模式：^\{\{?[A-Z][A-Z0-9_]*(_[A-Za-z0-9]{0,8})?\}?\}?$ 等前缀形态）
  emit restore(s[0..len-cut])；pending(path) = s[len-cut..]
finish/reset:
  emit restore(pending(path))；清空
```

- 持有仅在值映射非空（`holding()`）时启用——未脱敏会话零开销、零持有延迟。
- `onStreamReset`/`onError`/`onComplete` 均强制 flush，保证不吞尾巴。
- 状态键：`content` / `thinking` / `tool:<choiceIndex>:<toolIndex>`，多 choice 与并行工具调用互不串线。
- 还原函数逐 chunk try/catch：异常时放行原始 chunk + warn 日志（fail-open 仅此一处，出站掩码仍 fail-closed）。

**非流 `chat()`**：对 `response.choices[].message.{content, reasoningContent}` 与 `toolCalls[].function.arguments` 直接整体 restore；返回前统计 restored/unresolved。

### 4.7 装饰器（`masking-llm-adapter.ts` / `masking-llm-chat-client.ts`）

```
生效判定（每次调用实时读）：
  systemSetting masking.enabled === true
  && LlmCallContext.get()?.userId 存在
  && 该用户偏好 enabled === true
  && config.apiProtocol !== 'openai-speech'          // TTS 朗读无法还原
  && scene ∉ { voice_synthesis, connectivity_test }  // 同上/无用户内容
```

- `stream()`：掩 request → 包装 StreamCallback（还原 + 尾部持有 + hits 收集）→ 调 delegate → `onComplete/onError` 后落 `masking_event`（仅 hits>0 或 unresolved>0 时写行，写失败仅 warn）。
- `chat()`：掩 request → delegate → 掩 response → 落事件。
- **fail-closed**：掩码阶段（含偏好读取后的引擎执行）任何异常 → 抛出，请求不调用 delegate。异常消息明确（「脱敏执行失败，请求已扣留」），agent-loop 按 LLM 调用失败既有路径处理。
- 未生效时直通（引用透传，零拷贝零延迟）。
- 事件记录含 `scene`（取自 `LlmCallContext`）、`durationMs`（掩码+还原耗时）、`hitsJson`、`maskedCount/restoredCount/unresolvedCount`。

### 4.8 数据模型与迁移（`V252__llm_masking.sql`，两张表一并建；V251 已被主线 `message_session_created_index` 占用，实施时以 main 最新迁移号顺延为准）

```sql
CREATE TABLE IF NOT EXISTS user_masking_preference (
  user_id BIGINT NOT NULL PRIMARY KEY,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  mask_personal TINYINT(1) NOT NULL DEFAULT 1,
  custom_words MEDIUMTEXT NULL,        -- JSON string[]
  allow_list MEDIUMTEXT NULL,          -- JSON string[]（精确原值）
  hmac_key_cipher TEXT NULL,           -- AES-GCM(SETTINGS_SECRET) 密文
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS masking_event (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  session_id BIGINT NULL,
  agent_id BIGINT NULL,
  scene VARCHAR(64) NULL,
  masked_count INT NOT NULL DEFAULT 0,
  restored_count INT NOT NULL DEFAULT 0,
  unresolved_count INT NOT NULL DEFAULT 0,
  duration_ms INT NULL,
  hits_json MEDIUMTEXT NOT NULL,       -- MaskingHit[]（不含原值）
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_masking_user_created (user_id, id),
  KEY idx_masking_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

保留策略：默认 90 天，由 masking service 内注册的每日轻量清理（`DELETE … WHERE created_at < ? LIMIT 1000` 循环，模块级 `setInterval` 单实例执行）完成；全局开关关闭时不清理停摆（事件不再产生，历史照常过期）。

### 4.9 设置读取与缓存（`preference.repository.ts` / `masking.service.ts`）

- `MaskingService`：聚合全局开关（`settingService.getValue('masking.enabled')`）+ 用户偏好（30s 进程内缓存，PUT 时主动失效）+ HMAC key 惰性解密缓存。
- `masking.enabled` 键入 `settings/types.ts` 与 `settings.service.ts` 解析（缺省 false），admin 走既有 `settings:write` 通道，不新增权限码。
- 用户偏好写接口校验：customWords ≤ 500 条、单条 ≤ 200 字符；allowList ≤ 200 条。

### 4.10 API 设计（`backend-ts/src/masking/masking.routes.ts` + `masking-admin.routes.ts`）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/v1/masking/preference` | 登录用户 | 本人偏好（hmac_key_cipher 不出参） |
| PUT | `/api/v1/masking/preference` | 登录用户 | 更新开关/档位/自定义词/豁免 |
| POST | `/api/v1/masking/preview` | 登录用户 | `{text}` → `{output, hits[]}`；**不写值映射、不落事件**（tag-only put） |
| GET | `/api/v1/masking/events?cursor&limit` | 登录用户 | 本人最近事件（倒序分页） |
| GET | `/api/v1/admin/masking/events?userId&page&size` | `analytics:read` | 全量事件观测列表 |
| POST | `/api/v1/admin/masking/events/prune` | `settings:write` | 手动触发过期清理（可选） |

### 4.11 桌面端 UI（desktop）

- 新视图 `desktop/src/views/settings/PrivacyMaskingView.vue`：
  - 总开关 + 「脱敏个人信息」开关（secrets 恒随总开关）；
  - 自定义敏感词（chip 输入）、豁免值列表（chip 输入，精确匹配）；
  - 脱敏预览：textarea + 实时调 preview 接口，命中列表按 kind 分色展示；
  - 本人最近脱敏记录（分页表格：时间/场景/kind/占位符/数量/耗时），复用 `llmCallLabels` 式汉化表渲染。
- 导航：`SettingsView.vue` nav 新增「隐私」→ `/settings/privacy-masking`；路由进 `desktop/src/router`。
- API client：`desktop/src/api/masking.ts`，状态进 pinia store（如需跨组件共享则 `stores/masking.ts`，简单页面可组件内管理）。
- 桌面端展示的均为还原后文本，无额外改动；`useStreamWS` 不动。

### 4.12 管理后台 UI（admin）

- 系统设置页新增「脱敏」卡片：全局总开关（`masking.enabled`）+ 说明文案与风险提示（模型将看到占位符，无法回答「为什么这个 token 被拒」类问题）。
- 新视图 `admin/src/views/masking/MaskingEventView.vue` + 路由：事件列表（用户筛选、时间倒序、hits 展开），入口进观测分组；`admin/src/router/index.ts` 注册。
- 汉化表：admin `src/utils/maskingLabels.ts`（Record 穷尽）。

### 4.13 性能预算与 prompt cache

- 规则引擎：markers 预筛后每条文本实际执行的正则数 ≈ 2-4 条；300KB 历史的掩码预期 < 15ms（单线程内完成，不出事件循环瓶颈；超长文本按 64KB 分块扫描，块间边界回退一个 marker 窗口避免切断命中）。
- 确定性 HMAC → 每轮从 DB 重建的上下文掩码后字节稳定 → 厂商前缀缓存命中不受影响（magpie 明确以此为目标设计，Mao 同口径；`promptCacheKey` 粘性路由不变）。
- 记账口径：`requestBytes`/usage 为掩码后（即厂商计费）口径，开关关闭时与现状一致。

## 5. 实现步骤（建议 commit 划分）

1. `feat(masking): 契约与规则引擎`——`shared/contracts/src/masking.ts` + `backend-ts/src/masking/{rules,validators}.ts` + 单测（含 CJK 用例）。
2. `feat(masking): 占位符存储与掩码/还原核心`——`placeholder.ts`/`store.ts`/`mask.ts`/`restore.ts` + 单测（round-trip、变体、kept 键）。
3. `feat(masking): 流式还原会话`——`StreamRestoreSession` 尾部持有 + 跨 chunk 单测。
4. `feat(db): V252 迁移与偏好/事件仓储`——迁移 SQL + repository + 单测。
5. `feat(masking): 装饰器与装配`——`MaskingLlmAdapter`/`MaskingLlmChatClient`/`masking.service.ts` + `app-llm-engine.ts`、`create-app.ts` 接线 + 集成单测（假 delegate 捕获请求、回放分片占位符流）。
6. `feat(masking): REST API`——routes + 权限 + spec。
7. `feat(desktop): 设置-隐私页`——视图/路由/api client/汉化表。
8. `feat(admin): 全局开关与观测页`。
9. `docs(masking): README/DEPLOY/changelog/mao-cli skill 同步`。

## 6. 落地清单

| 层 | 文件 |
|---|---|
| contracts | `shared/contracts/src/masking.ts`（新增）、`shared/contracts/src/index.ts`（导出） |
| backend 引擎 | `backend-ts/src/masking/rules.ts`、`validators.ts`、`placeholder.ts`、`store.ts`、`mask.ts`、`restore.ts`、`stream-restore-session.ts`（均新增） |
| backend 装配 | `backend-ts/src/masking/masking-llm-adapter.ts`、`masking-llm-chat-client.ts`、`masking.service.ts`（新增）；`backend-ts/src/app-llm-engine.ts`、`backend-ts/src/create-app.ts`（改装配） |
| backend 存储/API | `backend-ts/src/masking/preference.repository.ts`、`event.repository.ts`、`masking.routes.ts`、`masking-admin.routes.ts`（新增）；`backend-ts/src/settings/types.ts`、`settings.service.ts`（加 `masking.enabled`） |
| DB | `backend-ts/db/migration/V252__llm_masking.sql` |
| desktop | `src/views/settings/PrivacyMaskingView.vue`、`src/views/settings/SettingsView.vue`（导航）、`src/router/index.ts`、`src/api/masking.ts`、`src/utils/maskingLabels.ts` |
| admin | `src/views/settings/`（脱敏卡片）、`src/views/masking/MaskingEventView.vue`、`src/router/index.ts`、`src/utils/maskingLabels.ts` |
| 文档 | `README.md`、`DEPLOY.md`、`changelog/unreleased/2026-12-xx-llm-masking.md`、`skills/mao-cli/`（feature 说明） |

## 7. 测试与验证

单测（Vitest，`npm test` 落盘跑）：

- **规则金标准**：移植 magpie `internal/redact/eval_cases_test.go`（26KB 用例）中与 v1 规则对应的断言为 TS 表驱动用例（含误报反例：`sort_key`、URL slug、`"key":"value"`、`密钥为 2048 位`、文件名邮箱、UUID/hex hash）。
- **占位符**：确定性（同值同占位符）、跨用户隔离（不同 key 不同占位符）、LRU 淘汰后 unresolved 计数。
- **掩码 walk**：string/contentParts/tool args/豁免键逐一断言；入参不被修改。
- **还原**：六类变体、escaped 写回、大小写、URL 编码值写回。
- **流式**：占位符在 2/3/4 个 chunk 间分裂拼接还原；多工具并行互串；`onStreamReset` flush；未脱敏直通零持有。
- **装饰器**：fail-closed（引擎抛错不调 delegate）、场景豁免表、事件落库内容（无原值）、关闭态字节级直通。
- **routes/repository**：常规 spec（沿用项目现有 routes spec 风格）。

手工验证：

- E2E：`bash scripts/e2e-setup.sh` 后本地起后端，开启偏好后跑一轮含秘密的会话，抓 `llm_calls` 请求摘要核对占位符；关偏好对比行为一致。
- 缓存：同一会话连续两轮，对比开关前后 `cachedTokens` 无回退。
- admin/desktop `npm run build`（`vue-tsc -b`）通过；后端 `npm run build && npm test` 通过。

## 8. 迁移、文档与发布

- 迁移 V252 随启动自动执行（`FLYWAY_ENABLED`），纯新增表，无存量数据变更。
- `changelog/unreleased/2026-12-xx-llm-masking.md`：后端/前端（桌面/Web/安卓）/管理后台三小节。
- `README.md` 功能简介 + `DEPLOY.md`（`SETTINGS_SECRET` 为既有必配，无新环境变量；可选运维开关说明）。
- `skills/mao-cli/`：新增 masking 偏好与事件 API 说明（用户/运维问答口径）。
- 发布默认全关（全局开关 + 用户开关双默认 off），管理员在 admin 开启后用户自选开启——灰度即天然成立，无需 feature flag。

## 9. 风险与人为边界

| 风险 | 缓解 |
|---|---|
| 误杀正常内容（测试 token、示例 key、hex hash），破坏 agent 任务 | 校验器全量移植；v1 默认仅 secrets 档；个人档独立开关；allowList 精确豁免；preview 让用户先行验证；观测页命中率可查 |
| 模型改写占位符导致还原失败（用户看到 `{{API_KEY_…}}` 残留） | canonical + 括号/编码变体还原已覆盖绝大多数；unresolved 计数进事件表，admin 观测可见；hash 段 base32 出现 `0/1/8/9` 可识别为「曾存在占位符」打 warn |
| 掩码改变 token 数与缓存 | 占位符长度与原值相近（±10 字符内）、确定性生成；验收口径 7 专项对比 |
| fail-closed 误伤（引擎 bug 时会话不可用） | 引擎异常即调用失败，agent-loop 既有重试/报错路径兜底；观测页 `unresolved/duration` 异常升高可快速定位；紧急出路是关用户偏好或全局开关 |
| 双链路遗漏（`LlmChatClient` 旁路） | 装配处一并包装；落地清单显式列出；后续新增 LLM 出口时按 AGENTS.md 增补规范 |
| 服务端内部仍见明文 | 明确为设计边界（决策 #1）：Mao 服务端是用户自部署信任域，本期只防厂商腿；文档与设置页文案写清语义 |
