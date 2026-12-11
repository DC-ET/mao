# 前置决策模型纳入模型管理（新增 `decision` 模型类型）技术方案

- 日期：2026-12-11
- 状态：评审通过（2026-12-11 按 `d701e1de` 逐项复核并修订实现细节，修订点见 §10），已实施
- 需求方：杨佳毅
- 关联代码：`backend-ts`（模型管理 + 审批/前置决策链路 + 系统设置）、`admin`（模型管理页 + 系统设置页）
- 关联文档：[2026-09-30 代理权限分级设计](../2026-09/2026-09-30-proxy-permission-level-design.md)（Jev 前置决策的引入背景）

## 〇、结论

**可行，推荐实施。** 现在 Jev 前置决策（`approval.jev.endpoint/model/apiKey`）的三项散配置，与 `llm_model` 的 `base_url/model_id/api_key` 一一对应，模型管理本身也已是「按 `model_type` 承载不同协议」的通用配置表（`text`/`audio`/`image`）。本次改造本质是**把散配置收编为一个类型化模型条目**，不是重写决策链路。

**2026-12-11 评审结论：需求成立、方案主路径可行，按本文实施。** 评审按当前 `main` 逐条核对了 §2 的现状结论（字段映射、调用链路、模型类型机制、设置校验口径），并修订了若干会影响落地正确性的细节：迁移脚本的生产执行形态与「解密失败不得按未配置处理」的熔断、`JevDecisionConfig` 缺模型 id 导致记账无法归因、`listActiveText` 与既有 `listActiveByType` 的复用方式、前端 `defaultType` 参数类型、`client_impersonation` 归一、迁移回滚的可重复性与安全边界。逐条见 §10。

已确认的三条决策（2026-12-11）：

| 编号 | 决策 | 结论 |
|---|---|---|
| D-1 | 存量配置迁移方式 | 部署后**手动执行一次幂等迁移脚本**，不做启动时自动迁移 |
| D-2 | decision 是否支持「默认模型」兜底 | **不支持**：系统设置必须显式选择，留空 = 关闭前置决策 |
| D-3 | 被系统设置引用的 decision 模型能否删除/停用/改类型 | **拒绝**，提示先修改系统设置 |
| D-4 | 旧 `settings test jev` 接口/命令是否保留兼容 | **不保留**：直接删除接口与文档命令，不做 410 过渡；仓库 `skills/mao-cli` 随本次一并更新为最新口径 |

## 一、需求与目标

### 1.1 背景

管理后台「系统设置 → 审批」目前要求管理员直接填写 Jev 前置决策的三项配置：

- `approval.jev.endpoint`：Jev 端点（直连 `https://api.typesafe.ai/v1/systemone`，OpenRouter 通道填 `https://openrouter.ai/api/alpha/decisions`）
- `approval.jev.model`：决策模型名（`jev-latest` / `typesafe/jev-1.13`）
- `approval.jev.apiKey`：API Key（`is_secret=1`，加密存储；留空则关闭前置决策）

问题：

1. 端点 / 模型名 / 密钥只能填一套，无法同时保存多套通道（直连、OpenRouter、内部代理）以便随时切换；
2. 密钥输入框直接暴露在系统设置页，与其他模型密钥的管理方式（模型管理 → API Key 掩码/测试/停用）割裂；
3. 通道参数填错（例如 OpenRouter 端点配 `jev-latest` 模型名）只有等运行期决策失败、静默降级才能发现，系统设置页的「测试连接」是唯一的验证入口，且与模型管理能力重复。

### 1.2 需求定义（来自用户原文）

> 目前用于前置审批的决策模型是在系统设置里面进行配置的，我在想是不是应该把决策模型作为一类新的模型类型，放到模型管理里面，管理员可以添加多个决策模型，然后在系统设置里面只需要下拉选择一个就可以了？

目标形态：

- 模型管理新增「决策模型」类型，可添加多条（不同供应商 / 端点 / 模型名 / Key）；
- 系统设置「审批」只保留一个下拉，从启用中的决策模型里选一个；留空 = 关闭前置决策；
- 决策模型的连通性测试、密钥掩码、启停、复制等能力复用模型管理现有机制。

### 1.3 范围

**做**：

- `llm_model.model_type` 新增 `decision` 枚举，模型管理新增 tab 与表单分支；
- 系统设置新增 `approval.decisionModelId`，删除 `approval.jev.*` 三行；
- 运行时前置决策改为「系统设置选中的 decision 模型」解析，失败仍降级为 LLM 审批推理；
- 模型连通性测试新增 decision 探针；
- 存量配置的一次性迁移脚本；
- 引用保护（删除 / 停用 / 改类型）。

**不做**（本方案不覆盖）：

- 不做「决策用途」多维度（当前只有「高风险判定」一个用途，多模型仅表示多通道，不引入 `purpose` 字段）；
- 不做通道路由/自动故障转移/负载均衡：同一时刻只有一个 decision 模型生效，选中的通道失败即降级 LLM 审批；
- 不保留旧 `POST /v1/system-settings/test/jev` 与 `mao settings test jev` 的兼容层/410 过渡：接口、命令、文档直接下线（D-4）；
- 不支持 decision 类型的 `ECP Token` 凭证（第三方决策服务不应接收公司身份凭证）；
- 不新增决策调用的记账能力：沿用 2026-12-11 已上线的 `llm_call` 记账（scene=`jev_prefilter`），本次只把记账的模型名换为模型配置，并补上 `model_id` 关联（见 §3.4.5）；
- 不改 `approval.modelId`（审批推理用文本模型）的现有语义与校验口径；
- 不改动 Jev 的判定问题、阈值（`HIGH_RISK_THRESHOLD = 0.3`）与调用时机。

## 二、现状调研结论

> 以下均为当前 `main`（`d701e1de`，2026-12-11 评审时 HEAD）的实际代码结论，路径可逐一核对。评审已复核：提交 `6c89cb63` 的记账改动与本文 §2.2/§3.4.5 一致。

### 2.1 配置存储

`db/migration/V127__approval_settings.sql` 写入三行 `system_setting`（分类 `审批`），其中 `approval.jev.apiKey` 的 `is_secret=1`，由 `SystemSettingService.encryptSecret`（`src/settings/settings.service.ts:926`）用 `SETTINGS_SECRET`（`create-app.ts:284`）做 AES-GCM 加密存储，读取时 `getSecretValue` 解密。

「审批」分类当前全部配置项：

| key | 类型 | 说明 |
|---|---|---|
| `approval.modelId` | 模型下拉（文本） | LOCAL 模式工具审批使用的 LLM 模型；留空用会话模型 |
| `approval.jev.endpoint` | 文本 | Jev 端点 |
| `approval.jev.model` | 文本 | Jev 模型名 |
| `approval.jev.apiKey` | 密码 | Jev API Key；留空关闭前置决策 |
| `approval.rule.denyTokens` | 文本 | 审批规则 denylist 扩展 token（V137） |

### 2.2 运行时调用链路

```
tool-dispatcher.shouldRequireApproval（src/harness/tool/tool-dispatcher.ts）
  ├─ SMART：tryJevPrefilter → 低风险直接放行；高风险/失败 → DangerAssessor（LLM 审批）
  └─ PROXY：tryJevPrefilter → 低风险放行（带标记）；高风险/失败 → ProxyApprover（LLM 审批）

tryJevPrefilter → JevRiskAssessor.assessRisk（src/harness/tool/jev-risk-assessor.ts）
  ├─ 读 approval.jev.apiKey（解密）→ 空 = 未配置，返回 ok=false
  ├─ 读 approval.jev.endpoint / model → 空则用默认值
  ├─ POST {endpoint}，Bearer apiKey，body = { model, state:{tool,arguments}, questions:{high_risk:{type:'noul',...}} }
  └─ 解析 answers.high_risk.noul ∈ [0,1] → highRisk = probability >= 0.3
```

任何失败（未配置 / 超时 / 非 2xx / 响应畸形）都返回 `ok=false`，由调用方降级为 LLM 审批（fail-safe 向安全侧：不会因为决策服务不可用而少审）。

> 记账现状（2026-12-11 `6c89cb63`）：Jev 调用已记入 `llm_call`（scene=`jev_prefilter`），`assessRisk` 透传 `userId/sessionId/agentId`，`JevCallRecorder` 以 `configuredModel`（`approval.jev.model`）与响应 model 落 `model_name/provider_model_id`；当前 `model_id` 固定为 `NULL`。本次改造需要把 `model_id` 补成 decision 模型的真实 id（§3.4.5）。

### 2.3 模型管理的类型机制

`llm_model` 表由 `V001` 创建，后续补列；关键列：

| 列 | 用途 |
|---|---|
| `model_type` | `text`（默认）/ `audio` / `image`（V063/V066），`VARCHAR(16)` |
| `base_url` | API 地址（前缀语义：由对应协议客户端追加路径——OpenAI 兼容 `/chat/completions`、Anthropic `/messages`、Responses `/responses`、Images `/images/generations`） |
| `api_key` | **明文**存储，接口回显时掩码（`model.routes.ts:219`） |
| `model_id` | 模型标识 |
| `api_protocol` | `''`（OpenAI 兼容）/ `anthropic` / `openai-responses`（V091） |
| `auth_type` | `api_key` / `ecp`（V198） |
| `is_default` | 按 `model_type` 作用域的默认标记（2026-11-27） |
| `client_visible` | 客户端可选（V205），仅 text 参与客户端选择器 |
| `deleted` | 软删 |

后端 `ModelService`：

- `createModel`（`model.service.ts:323`）/ `updateModel`（:399）：`modelType` 目前**没有白名单校验**，任意字符串会落库；
- `testConnectivity`（:553）：按 `modelType` 分支，`audio` → TTS 探针，`image` → Images 探针，其余走 Chat Completions 探针；
- `deleteModel`（:506）：默认模型拒绝删除；清理 Agent 特色工具绑定；
- `updateStatus`（:529）：`text` 默认模型不能停用唯一启用项。

仓储层已有 `listActiveByType(modelType)`（Agent 特色工具候选用，忽略 `client_visible`，id ASC）；`listActiveText(clientVisibleOnly)` 只服务 `/v1/models/active` 的文本口径。decision 列表直接复用既有 `listActiveByType('decision')`，**不改造 `listActiveText` 签名**（见 §3.3.1）。

前端：

- `ModelListView.vue`：硬编码 tab `text | audio | image`（:15-17、`TabType` :299），按 tab 拉 `/v1/models?modelType=`；
- `ModelFormDialog.vue`：类型单选仅三种，`isTextType/isImageType/isAudioType` 控制字段显隐，提交前对 image 删除 `apiProtocol/effort`、对非 text 清零视觉/价格/客户端可选；
- `testConnectivity` 的结果弹窗按 `audioTest` / `imageTest` 分支渲染。

### 2.4 系统设置渲染机制

`admin/src/views/settings/SystemSettingsView.vue` 完全按 `system_setting` 行渲染：分类卡片 + 每行控件由前端 key 集合决定。模型类下拉统一来自 `MODEL_SELECT_KEYS`（:285），数据源是 `GET /v1/models/active`（:922）。

后端 `GET /v1/models/active`（`model.routes.ts:84`）→ `ModelService.listActiveModels` → `MysqlLlmModelRepository.listActiveText`，**只返回 `model_type='text'` 的启用模型**（`model.repository.ts:67`）。

`settings.service.validateValue`（:1105）对 `approval.modelId` 等模型类 key 只校验「是有效 ID 且模型存在」（:1129-1144），不校验类型。

### 2.5 可行性结论（字段映射）

| 现有配置 | `llm_model` 字段 | 差异 |
|---|---|---|
| `approval.jev.endpoint` | `base_url` | decision 的 `base_url` 是**完整端点**，不追加路径后缀 |
| `approval.jev.model` | `model_id` | 无 |
| `approval.jev.apiKey` | `api_key` | 加密存储 → 明文（迁移必须走应用层，见 §5） |

结论：字段一一对应，改造是「搬家 + 类型化」；字段映射层面唯一的实质技术坑是密钥加密口径不同导致的迁移方式约束（落地另需处理迁移执行环境与记账归因，见 §5、§3.4.5）。

## 三、方案设计

### 3.1 总体思路

1. `llm_model.model_type` 新增枚举 `decision`，**类型即协议**：decision 固定使用 Jev Decisions 协议，不新增 `api_protocol` 值，不暴露协议选择；
2. 系统设置新增 `approval.decisionModelId`，下拉只列启用中的 decision 模型；留空 = 关闭前置决策；
3. 运行时 `JevRiskAssessor` 从「读三项配置」改为「读模型 id → 查模型 → 校验类型/状态 → 构建连接参数」，失败语义保持降级；
4. 删除 `approval.jev.*` 三行与相关代码，不做双轨兼容。

### 3.2 数据模型

#### 3.2.1 类型枚举与白名单

- `model_type` 取值扩为 `text | audio | image | decision`；
- 后端新增 `MODEL_TYPE_VALUES` 白名单，`createModel/updateModel` 显式归一与校验（非法值抛 `PARAM_INVALID`），顺带修掉现状「任意字符串可落库」的问题；
- 前端 `TabType` 扩为 `'text' | 'audio' | 'image' | 'decision'`。

#### 3.2.2 decision 类型的字段语义

| 字段 | decision 语义 | 约束 |
|---|---|---|
| `name` | 展示名（如 `Jev 前置决策（sub2api）`） | 必填 |
| `provider` | 通道名（`typesafe` / `openrouter` / `sub2api`） | 可选，仅展示/分组 |
| `base_url` | **完整决策端点**（如 `https://api.typesafe.ai/v1/systemone`），不追加任何后缀 | 必填，trim 后 `http(s)://` 开头；按输入原样使用（不去尾斜杠，与旧配置一致） |
| `model_id` | 决策模型名（`jev-latest` / `typesafe/jev-1.13`） | 必填 |
| `api_key` | 第三方 API Key | 必填（`auth_type` 固定 `api_key`） |
| `auth_type` | 固定 `api_key` | 提交 `ecp` 直接拒绝 |
| `api_protocol` | 强制空串 | 忽略提交值 |
| `effort` | 强制空串 | 忽略提交值 |
| `client_impersonation` | 强制 `none` | 忽略提交值（客户指纹只对聊天协议有意义） |
| `supports_vision` | 强制 0 | 忽略提交值 |
| `context_window_tokens` / `max_request_body_bytes` / `price_*` | 强制 `NULL` | 忽略提交值 |
| `client_visible` | 强制 1 | 客户端模型选择器只查 text，decision 天然不出现 |
| `is_default` | 强制 0 | decision 不参与默认兜底（D-2） |
| `status` | 1 启用 / 0 停用 | 停用后运行期降级 |

以上归一必须在 **create 与 update 两条路径都执行**：update 时即使请求带了 `isDefault=1` / `price*` / `supportsVision=1` / `authType='ecp'`，decision 类型一律按本表落库（或直接拒绝 `ecp`），不能只在创建时归一。类型变更（text/image/audio → decision 或反向）同样适用，见 §3.2.3。

#### 3.2.3 生命周期约束

| 操作 | 约束 |
|---|---|
| 创建 | 类型白名单校验；decision 强制 `auth_type=api_key`、清空协议/推理力度/价格/视觉等字段；`base_url` 必须 http(s) |
| 编辑（类型不变） | 允许改名称/供应商/端点/模型名/Key/启停；禁止 `auth_type=ecp`；decision 仍按 §3.2.2 强制归一无关字段 |
| 编辑（类型变更） | 沿用现有「编辑时不可切换类型」的 UI 约束；API 层若 `typeChanged` 且被 `approval.decisionModelId` 引用 → 拒绝（防止系统设置指向的模型悄悄变成非 decision）；变更进入 decision 时执行同一套字段归一与 `base_url/api_key/model_id` 必填校验 |
| 删除 | 被 `approval.decisionModelId` 引用 → 拒绝，提示「请先在系统设置中改选或清空前置决策模型」 |
| 停用 | 被引用 → 拒绝（避免「设置里看着开着、实际已降级」） |

引用判定：读取 `approval.decisionModelId`，与模型 id 比较；读取失败按「未引用」处理并记 warn（不阻断运维操作，运行期仍会降级）。校验与删除之间存在极窄并发窗口（校验通过后系统设置恰好改选到该模型）：此时删除仍会成功，运行期按 resolver 返回 null 降级，属于安全侧，不为此跨表加锁。

### 3.3 后端 API

#### 3.3.1 `GET /v1/models/active` 增加类型参数

```
GET /v1/models/active?modelType=decision
```

- `modelType` 可选，白名单 `text | decision`，缺省 `text`（保持现有调用方行为不变）；
- 服务层**保持** `listActiveModels(clientVisibleOnly = false)` 原签名不动（既有 `listActiveModels(true)` 的单测与调用不受影响），新增 `listActiveDecisionModels()` → `modelRepo.listActiveByType('decision')`；
- `model.routes.ts` 的 `/v1/models/active` 按 `modelType` 二选一：`decision` 走新方法，其余走原方法；
- **不修改 `LlmModelRepository` 接口**：`listActiveByType` 已存在，无需把 `listActiveText` 泛化，避免波及 Agent 特色工具候选与相关单测；
- `scope=client` 仅对 text 有意义，`modelType=decision` 时忽略该参数；
- decision 下拉的展示顺序在前端按 `name` 排序（SQL 保持 id ASC，不新增排序参数）。

#### 3.3.2 模型创建/更新/测试

- `POST /v1/models`、`PUT /v1/models/:id`：类型白名单 + decision 字段归一（§3.2.2）；
- `POST /v1/models/:id/test`：decision 分支先校验 `auth_type === 'api_key'`（存量脏数据为 `ecp` 时直接返回可读错误）、`base_url/model_id/api_key` 非空，再调用决策探针，返回：

```ts
// ModelTestResult 增量字段
decisionTest?: boolean;
decisionProbability?: number;   // answers.probe.noul
decisionModel?: string;         // 上游返回 model
```

探针载荷沿用现有 `testJevConnection` 的固定只读问题（`read_file` / `README.md`），**不发送真实用户工具参数**，避免测试行为外发业务数据。探针**不写 `llm_call`**（与旧系统设置「测试连接」同口径：探测请求没有真实会话/用户归因）；如需与其它模型类型的 connectivity_test 流水对齐，后续再给 `ModelService` 注入 decision recorder，不在本次范围。

#### 3.3.3 系统设置校验

`settings.service.validateValue` 新增 `approval.decisionModelId` 分支（**必须放在现有「模型类 key 组合判断」之前**，否则会先命中只校验存在性的分支并 `return`）：

- 空值 → 允许（= 关闭前置决策）；
- 非数字（`parseLongId` 失败）/ 模型不存在（`findById` 已排除软删）/ `model_type !== 'decision'` / `status !== 1` / `auth_type !== 'api_key'` → 拒绝，提示「指定的模型不是可用的决策模型」。

### 3.4 运行时改造

#### 3.4.1 新增决策客户端 `src/harness/tool/jev-decisions.client.ts`

把现有两处重复的协议实现（`jev-risk-assessor.ts` 与 `settings-test.service.ts` 的 `testJevConnection`）收敛为一个模块：

```ts
export interface JevDecisionConfig {
  /** llm_model.id：用于 llm_call.model_id 归因；模型测试探针为 null。 */
  modelRowId?: number | null;
  endpoint: string;
  model: string;
  apiKey: string;
}
export interface JevDecisionQuestion { key: string; instructions: string; criteria: { true: string; false: string } }

export interface JevDecisionResult {
  probability: number;
  model: string;
  /** 归一后的 token 用量，直接喂 JevCallRecorder（与 ChatUsage 同口径）。 */
  usage: ChatUsage | null;
  /** 上游返回的实际成本（微单位，美元 × 1e6）；未返回为 null。 */
  costMicros: number | null;
}

export async function askDecision(
  cfg: JevDecisionConfig,
  question: JevDecisionQuestion,
  state: { tool: string; arguments: unknown },
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<JevDecisionResult>;
```

- 请求：`POST {endpoint}`，`Authorization: Bearer {apiKey}`，`Content-Type: application/json`，超时 10s（`AbortController`），不重试；`ChatUsage` 从 `../llm/chat-request.js` 引入；
- 响应：`answers[{question.key}].noul` 必须是 `[0,1]` 数字，否则抛「响应不符合决策协议」；探针用 `question.key='probe'`，运行期用 `'high_risk'`，两者共用同一实现；
- 返回值同时携带归一后的 `usage` 与上游 `cost`，供 `JevCallRecorder` 记账（改造前由 `JevRiskAssessor` 内联解析，改造后统一由 `askDecision` 产出）；
- 错误分类保持现有文案（超时 / 401-403 无权限 / 非 2xx / 畸形响应），供模型测试与运行期日志复用。

#### 3.4.2 新增 `DecisionModelResolver`

```ts
// src/harness/tool/decision-model-resolver.ts
export class DecisionModelResolver {
  constructor(
    private readonly settingLookup: (key: string) => Promise<string | null>,
    private readonly modelLookup: (id: number) => Promise<LlmModel | null>,
  ) {}

  /** 解析系统设置选中的 decision 模型配置；未配置/无效/停用 → null（调用方降级）。 */
  async resolve(): Promise<JevDecisionConfig | null>;
}
```

解析规则：

1. 读 `approval.decisionModelId`，空 / 非正整数 → `null`（日志 info：前置决策未启用）；
2. `modelLookup(id)` 为 null / `deleted === 1` / `status !== 1` / `model_type !== 'decision'` / `auth_type !== 'api_key'` → `null`（日志 warn，带 id；`findById` 本身已排除软删，第 2 项是防御性复核）；
3. `base_url` / `model_id` / `api_key` 任一为空 → `null`（日志 warn）；
4. 命中时返回 `{ modelRowId: model.id, endpoint: base_url, model: model_id, apiKey }`；
5. 每次决策即时读取，不缓存（与 `ApprovalModelResolver` 一致，改配置立即生效）。单次决策 2 次读库（1 行设置 + 1 行模型），与原实现 3 次读设置相当。

装配：`create-app.ts` 中 resolver 用 `settingService.getValue` + `modelRepo.findById` 构造，位置在 `jevRiskAssessor` 之前，无构造顺序问题；`ModelService` 的引用查询闭包改用它自己的 `settingRepo.findByKey`（`ModelService` 在 `settingService` 之前构造，闭包必须延后取值）。

#### 3.4.3 `JevRiskAssessor` 改造

- 构造参数从 `JevSettingsLookup` 改为 `DecisionModelResolver`；
- 保留 2026-12-11 引入的 `JevCallRecorder` 注入与 `userId/sessionId/agentId` 透传；`configuredModel` 改为 decision 模型的 `model_id`，`modelId` 取 resolver 返回的 `modelRowId`，`responseModel` 仍取响应；
- 判定问题、阈值、状态解析逻辑不变，请求体构建与发送委托 `askDecision`；
- 返回结构 `JevRiskResult` 不变（`ok/highRisk/probability/reason`）；
- `reason` 区分 `decision model not configured` / `decision model unavailable` / `http 401` / `timeout` 等，便于排查；
- `DEFAULT_ENDPOINT` / `DEFAULT_MODEL` 常量删除（不再有默认通道；未配置就是关闭）。

#### 3.4.4 降级矩阵（与现状对齐）

| 场景 | 行为 |
|---|---|
| `approval.decisionModelId` 为空 | 跳过前置决策，直接 LLM 审批推理 |
| 模型不存在 / 已删 / 已停用 / 类型不符 / `auth_type=ecp` / 端点或 Key 为空 | 跳过，warn 日志 |
| 请求超时 / 401 / 非 2xx / 响应畸形 | 跳过，warn 日志 |
| 响应 `noul < 0.3` | 低风险，直接放行（SMART/PROXY 现有语义） |
| 响应 `noul >= 0.3` | 高风险，进入 LLM 审批推理 |

#### 3.4.5 用量记账与归因

2026-12-11 已上线 Jev 调用记账（`JevCallRecorder`，scene=`jev_prefilter`）。本次只做两处适配：

1. `JevCallRecordInput` 增加 `modelId?: number | null`，`createJevCallRecorder` 写 `modelConfig.id = input.modelId ?? undefined`（`LlmCallService` 用 `id ?? null` 落库，不要传 0），让 `llm_call.model_id` 指向 decision 模型；
2. `configuredModel` 改为 decision 模型的 `model_id`（原为 `approval.jev.model`）。

口径说明：

- `costMicros` 仍以上游返回的实际成本为准，未返回时落 0（不走 `llm_model` 价格兜底；decision 不配置价格）；
- 既有历史行 `model_id = NULL`、`model_name = jev-latest`，不追溯修改；改造后新行归到 decision 模型，用量分析「按模型」会出现新旧两行，属于预期；
- 前端模型类型中文名 `admin/src/utils/llmCallLabels.ts` 的 `MODEL_TYPE_LABELS` 增加 `decision: '决策'`，否则显示原始枚举。

### 3.5 管理端前端

#### 3.5.1 模型管理列表

- tab 增加「决策模型」（`decision`），`TabType` 扩展；
- decision tab 隐藏：视觉筛选、客户端可选筛选、默认筛选、上下文窗口列；表格保留 ID/名称/供应商/模型标识/API 地址/操作；
- `protocolLabel`：decision → `Jev Decisions 协议`（列表协议图标可复用中性图标，不复用 OpenAI/Anthropic 品牌图标）；
- 测试按钮文案：decision → `测试决策`；
- 测试结果弹窗新增 `decisionTest` 分支：展示「连通成功/失败 + P(high_risk) + 上游返回模型 + 耗时」。

#### 3.5.2 模型表单

- 模型类型单选增加「决策模型」，提示文案说明「用于前置审批的快速风险预判，不参与会话选择」；
- decision 下隐藏：上下文窗口、请求体上限、视觉、默认模型、客户端可选、客户端标识、API 协议、推理力度、价格页签、凭证方式（固定 API Key）；
- API 地址后缀：decision 显示「完整端点，不追加路径」提示，`apiProtocolSuffix` 返回空串；
- 提交 payload：decision 删除 `apiProtocol/effort/clientVisible`，`clientImpersonation='none'`、`contextWindowTokens=null`、`supportsVision=0`、价格清零、`maxRequestBodyBytes=null`、`isDefault=0`、`authType='api_key'`；
- `ModelFormDialog` 的 `defaultType` prop 联合类型扩为 `'text' | 'audio' | 'image' | 'decision'`（`ModelListView` 以 `:default-type="activeTab"` 传入），`TabState` 记录同步补 `decision` 一项；
- decision 下隐藏凭证方式单选（固定 API Key），沿用「API Key 必填」规则（编辑态留空保留原 Key）；
- 编辑态类型不可切换（沿用现有约束）；API 层类型变更仍按 §3.2.3 守卫与归一。

#### 3.5.3 系统设置「审批」

- 新增行 `approval.decisionModelId`（V228），描述：「前置决策模型（模型管理 → 决策模型）；留空则关闭前置决策，直接由审批模型推理」；
- 前端 `MODEL_SELECT_KEYS` 从 `Set<string>` 改为 `Map<string, 'text' | 'decision'>`（或等价的 `MODEL_SELECT_KEY_TYPES`）：
  - 现有 key 均映射 `text`；
  - `approval.decisionModelId` 映射 `decision`，下拉数据源 `GET /v1/models/active?modelType=decision`；
  - decision 下拉的标签用 `名称（模型标识）`，避免多通道同名时分不清；其他 key 的标签保持现状。
- 页面新增独立 `decisionModels` ref（`fetchModels` 并行拉文本与 decision 两路，任一失败保留旧列表），模板按 key 的类型选择数据源；`modelSelectPlaceholder` 增加 decision 分支「留空关闭前置决策」；
- 删除「审批」分类的「测试连接」按钮与 `testJevConnection` 前端逻辑（测试能力已迁到模型管理）。注意权限口径：模型测试接口要求 `model:write`，只有 `settings:write` 的管理员不能再测试决策通道，这与「模型配置归模型管理」一致，需在发布说明中提一句；
- 不保留兼容层：直接删除 `POST /v1/system-settings/test/jev` 与 `mao settings test jev`（D-4），不做 410 过渡；仓库 `skills/mao-cli` 是 CLI 唯一口径，**实现与文档一起更新**（`lib/commands/{model,settings}.js` + `reference/*.md`，清单见 §4.1）；
- `settingsLocator.ts` 的 `RETIRED_SETTING_PREFIXES` 增加 `'approval.jev.'`：迁移脚本执行前，旧三行即使还在库里也不在设置页/搜索中出现，避免误导。

### 3.6 安全设计

1. **凭证边界**：decision 固定 `auth_type=api_key`，ECP Token 不得发往第三方决策服务；
2. **数据外发告知**：模型表单在 decision 类型下显示提示「决策请求会把工具名与参数发往该第三方服务」，与现有 `approval.jev.apiKey` 的描述保持一致；
3. **密钥展示**：沿用模型管理的掩码回显与 `revealApiKey` 权限口径，不在系统设置页再暴露一个明文入口；
4. **测试探针**：模型测试只发送固定只读载荷，不使用真实会话的工具参数；
5. **存储形态变化（需知悉）**：旧 `approval.jev.apiKey` 是 AES-GCM 密文且没有任何接口回显明文；收编后 `llm_model.api_key` 是**明文列**，拥有 `model:write` 的管理员可通过 `GET /v1/models/:id` 取回明文。这与文本/图片/语音模型完全一致，属于本次「收编到模型管理」的既有取舍；若要收敛，可后续给 reveal 增加二次确认与审计，不在本次范围。

## 四、影响面评估

### 4.1 文件级清单

**后端（`backend-ts`）**

| 文件 | 改动 |
|---|---|
| `db/migration/V228__approval_decision_model.sql` | 新增 `approval.decisionModelId` 设置行（不删旧行，见 §5） |
| `src/model/types.ts` | `ModelTestResult` 增加 `decisionTest/decisionProbability/decisionModel` |
| `src/model/model.service.ts` | 类型白名单；decision 字段归一；`testConnectivity` decision 分支；删除/停用/改类型的引用保护 |
| `src/model/model.repository.ts` | 无需改动：decision 复用既有 `listActiveByType`（已忽略 `client_visible`）；如加注释说明 decision 语义即可 |
| `src/model/model.routes.ts` | `GET /v1/models/active` 增加 `modelType` 参数与白名单 |
| `src/harness/tool/jev-decisions.client.ts`（新增） | 决策协议请求/响应/错误分类，risk assessor 与模型测试共用（与 `image-api-client.ts` 同层，`model.service.ts` 已有同类跨层引用） |
| `src/harness/tool/decision-model-resolver.ts`（新增） | 系统设置 → decision 模型解析 |
| `src/harness/tool/jev-risk-assessor.ts` | 改用 resolver + `askDecision`，保留 recorder 与上下文透传（含 `modelId`），删除默认端点/模型常量 |
| `src/usage/jev-call-recorder.ts` | 记账带 decision 模型 id（`modelConfig.id`），`JevCallRecordInput` 增加 `modelId` |
| `src/settings/settings.service.ts` | 新增 `APPROVAL_DECISION_MODEL_ID_KEY`；`validateValue` 类型校验；删除 `JEV_*` 常量 |
| `src/settings/settings.routes.ts` | 删除 `POST /v1/system-settings/test/jev` 及相关 import |
| `src/settings/settings-test.service.ts` | 只删除 `testJevConnection/defaultJevHttp/JEV_DEFAULT_*`；**文件保留**——`feishu-auth.service.ts` 仍依赖同文件的飞书 URL 常量 |
| `src/create-app.ts` | 装配 `DecisionModelResolver`；`ModelService` 注入 decision 引用查询闭包（用 `settingRepo.findByKey` 构造，避免与 `settingService` 的构造顺序耦合） |
| `src/tools/migrate-approval-decision-model.ts`（新增） | 一次性幂等迁移 + 回滚脚本；纯规划函数与 CLI 入口同文件导出，供单测 |
| `package.json` | 新增 `migrate:approval-decision-model`（`node --env-file-if-exists=.env dist/tools/migrate-approval-decision-model.js`，不依赖 `tsx`） |

**管理端（`admin`）**

| 文件 | 改动 |
|---|---|
| `src/views/model/ModelListView.vue` | tab/`TabType`、decision 筛选与列显隐、按钮文案、测试结果弹窗分支 |
| `src/views/model/ModelFormDialog.vue` | 类型单选、`defaultType` prop 联合、字段显隐（含 `clientImpersonation`）、payload 归一、端点提示 |
| `src/views/settings/SystemSettingsView.vue` | 模型下拉按类型取数（新增 `decisionModels` ref 与按 key 选源）、移除审批测试按钮与 `testJevConnection` |
| `src/views/settings/settingsLocator.ts` | `RETIRED_SETTING_PREFIXES` 增加 `approval.jev.` |
| `src/utils/llmCallLabels.ts` | `MODEL_TYPE_LABELS` 增加 `decision: '决策'` |

**CLI（`skills/mao-cli`）**

| 文件 | 改动 |
|---|---|
| `lib/commands/model.js` | `--model-type` 白名单加 `decision`（create/update）；`list-active` 增加 `--model-type`（`text` / `decision`，缺省 text，转 `/models/active?modelType=`），HELP 同步 |
| `lib/commands/settings.js` | 删除 `test jev` 分支、HELP 行与未知目标提示里的 `jev` |
| `reference/model.md` | `--model-type` 取值表（list/create/update）、`list-active` 新参数、decision 不参与默认/客户端选择器的说明 |
| `reference/settings.md` | 删除 `approval.jev.*` 三行与 `settings test jev` 的命令表/示例/说明；新增 `approval.decisionModelId`、测试入口迁到模型管理、`jev_prefilter` 记账归因说明 |
| `reference/admin.md` | 审批卡片不再有 Jev 测试按钮；模型管理新增「决策模型」tab/表单 |
| `test/`（可选） | 若给 `--model-type` 本地校验补用例，新增 `model.test.js`；无 CLI 测试框架时至少手工覆盖 §6.2 |

**测试与文档**

- `backend-ts/src/model/model.service.spec.ts`、`model.routes.spec.ts`、`model.repository.spec.ts`；
- `backend-ts/src/harness/tool/jev-risk-assessor.spec.ts`、新增 `decision-model-resolver.spec.ts`、`jev-decisions.client.spec.ts`；
- `backend-ts/src/settings/settings.service.spec.ts`、`settings-test.service.spec.ts`（删除 jev 用例）；
- `admin/src/views/settings/settingsLocator.spec.ts`（`approval.jev.` 前缀退休）；
- 迁移脚本：`src/tools/migrate-approval-decision-model.spec.ts`（规划函数：已启用 / 未启用 / 已迁移 / 解密失败 / 回滚标记不匹配）；
- `tests/admin.spec.ts`（模型管理 tab 冒烟，如需）；
- `CHANGELOG.md` 顶部记录用户可见改动。

### 4.2 用户可见的行为变化

1. 模型管理多一个「决策模型」tab，可维护多套决策通道；
2. 系统设置「审批」的 Jev 三项输入框消失，改为一个下拉；留空语义不变（关闭前置决策）；
3. 决策模型的测试入口从系统设置移到模型管理，可显示返回概率；
4. 被系统设置引用的决策模型不能删除/停用，需先改选；
5. 升级后到迁移脚本执行前，前置决策处于关闭状态（失败向安全侧：仍走 LLM 审批，不会少审）；
6. 决策模型不会出现在客户端模型选择器、Agent 默认模型/机器人模型下拉中（这些入口仍只查 text）；但模型列表的「供应商」筛选是全局字典，decision 通道的供应商名也会出现在其它 tab 的供应商下拉里（既有行为，本次不新增按类型过滤）；
7. `mao settings test jev` 直接下线（help、未知目标提示、接口全部移除），不做兼容过渡；
8. `mao model create/update --model-type decision` 可用，`mao model list-active --model-type decision` 可查决策模型，`mao model test --id <decision>` 返回 `decisionTest/decisionProbability/decisionModel`。

### 4.3 明确不受影响

- 文本/语音/文生图模型的现有行为与校验；
- `approval.modelId`、`approval.rule.denyTokens` 的语义；
- Jev 阈值（0.3）、判定问题、SMART/PROXY 的审批流程；
- `llm_call` 的既有场景与统计口径不变；decision 调用沿用 `jev_prefilter` 场景，仅 `model_id` 关联从 `NULL` 变为 decision 模型（见 §3.4.5）。

## 五、兼容性、迁移与回滚

### 5.1 迁移原则

1. **不做长期双轨**：迁移完成后删除 `approval.jev.*` 三行与全部旧代码路径，运行期只认 `approval.decisionModelId`；
2. **密钥必须走应用层**：`system_setting` 的 secret 是 AES-GCM 密文，`llm_model.api_key` 是明文；纯 SQL 搬运会把密文当 Key 使用（必然 401）；
3. **手动执行**（D-1）：部署后由运维执行一次幂等脚本，不放进启动路径，避免蓝绿部署新旧实例并发隐式写库；
4. **失败向安全侧**：脚本未执行或失败时，前置决策保持关闭，仍走 LLM 审批，不会产生审批缺口；
5. **脚本必须能在生产形态执行**：编译进 `dist/`、用 `node` 运行，不依赖 `tsx` 等 devDependencies（后端镜像会 `npm prune --omit=dev`）；`SETTINGS_SECRET` 从环境变量或 `${MAO_SECRETS_DIR}/SETTINGS_SECRET` 读取，取不到就直接失败；**解密失败绝不按「未配置」处理**（见 §5.3 前置校验）。

### 5.2 迁移 SQL（V228）

```sql
-- V228: 前置决策模型纳入模型管理
-- 仅新增选择项；旧 approval.jev.* 三行由一次性迁移脚本在数据搬迁完成后删除。
INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('approval.decisionModelId', '', '审批',
 '前置决策模型（模型管理 → 决策模型）；留空则关闭前置决策，直接由审批模型推理', 1, 0);
```

无需改表结构：`model_type` 是 `VARCHAR(16)`，`decision` 长度足够，不引入 enum/约束（与 text/audio/image 一致）。

### 5.3 迁移脚本

路径：`backend-ts/src/tools/migrate-approval-decision-model.ts`（`tsc` 后为 `dist/tools/migrate-approval-decision-model.js`，不依赖 devDependency；`--env-file-if-exists` 需 Node ≥ 22.9，与当前运行时一致）

执行（二选一，均在**新版本已接管流量**后执行）：

```bash
# 宿主机部署
cd /opt/mao/backend-ts && node --env-file-if-exists=.env dist/tools/migrate-approval-decision-model.js --dry-run
cd /opt/mao/backend-ts && node --env-file-if-exists=.env dist/tools/migrate-approval-decision-model.js

# 容器部署（DB 环境变量来自 compose；SETTINGS_SECRET 从 secrets 卷读取）
docker compose exec backend node dist/tools/migrate-approval-decision-model.js --dry-run
docker compose exec backend node dist/tools/migrate-approval-decision-model.js
```

依赖装配：`loadConfig()` → `new Db(createPool(cfg), dbTimeoutsFromConfig(cfg))` → `MysqlSystemSettingRepository` / `MysqlLlmModelRepository`；不新造连接池与加解密实现。`SETTINGS_SECRET` 取 `process.env.SETTINGS_SECRET`，为空时回落读 `${MAO_SECRETS_DIR:-/opt/mao-data/secrets}/SETTINGS_SECRET`（容器 `docker exec` 不会继承 entrypoint `export` 的变量，必须读文件）。入口用 `import.meta.url === pathToFileURL(process.argv[1]).href` 判定直接执行（ESM），被单测 import 时不跑副作用。

**前置校验（任一失败即非 0 退出，不写库）**：

1. `approval.decisionModelId` 行必须存在（V228 已执行）；缺失说明迁移未跑或连错库。
2. `SETTINGS_SECRET` 必须可取得。
3. `approval.jev.apiKey` **原始值非空但 `decryptAesGcm` 失败** → 直接失败退出。**绝不按「未配置」处理**：`getSecretValue` 解密失败会静默返回空串，若据此走「未启用」分支会误删真实 Key 配置，且无法自动恢复（这是本方案唯一不可逆的误操作路径）。
4. 打印三行的存在性/长度/指纹摘要（不打印 Key 明文），供执行前核对。

步骤（幂等，`--dry-run` 只读、不开启事务/行锁、不写库）：

1. `SELECT ... FOR UPDATE` 锁 `approval.decisionModelId` 行；读值：
   - 已有值 → 校验目标模型存在、未删、启用且 `model_type='decision'`；通过则直接进入第 6 步清理旧行，不重复创建；校验失败则报错退出（不删旧行，留待人工处理）；
2. 读旧配置 `approval.jev.endpoint/model/apiKey`（apiKey 按前置校验解密）；
3. `apiKey` 为空（**原始值为空**，非解密失败）→ 现状即「关闭前置决策」：跳过模型创建，直接删除旧三行，输出「未启用，无需迁移」；
4. `apiKey` 非空 → 插入 `llm_model`：
   - `name = 'Jev 前置决策（迁移）'`（同时作为回滚识别标记）
   - `provider`：endpoint host 含 `openrouter.ai` → `openrouter`；其余用 endpoint hostname，**截断到 64 字符**（`llm_model.provider` 为 `VARCHAR(64)`）；不再统一标 `typesafe`，内部代理不会被误标
   - `base_url = endpoint || 'https://api.typesafe.ai/v1/systemone'`
   - `model_id = model || 'jev-latest'`
   - `api_key = 解密后的明文`
   - `model_type='decision'`、`api_protocol=''`、`effort=''`、`client_impersonation='none'`、`auth_type='api_key'`、`is_default=0`、`client_visible=1`、`status=1`
5. 写 `approval.decisionModelId = 新模型 id`（UPDATE，不新插行）；
6. `DELETE FROM system_setting WHERE setting_key IN ('approval.jev.endpoint','approval.jev.model','approval.jev.apiKey')`；
7. 输出摘要（模型 id/名称/端点 host、是否关闭、删除行数），异常时非 0 退出。

事务与并发：用 `db.transaction` 包住第 4-6 步（两个仓储用 `txDb` 重新构造）；行锁保证重复执行/并发执行串行化。规划逻辑抽成纯函数（`planForwardMigration` / `planRollback`）以便单测，CLI 入口只负责 IO 与事务。

**回滚（`--rollback`，同样支持 `--dry-run`）**：

- 仅当 `approval.decisionModelId` 指向的模型带迁移标记（`name = 'Jev 前置决策（迁移）'`）或显式传 `--model-id <id>` 时才执行；否则若 `decisionModelId` 为空且旧三行缺失（迁移时本就未启用），按默认端点/模型 + 空 Key 重建三行并提示「原为未启用状态」，再退出；其余情况拒绝（避免把管理员后续新建的通道回滚成旧配置）；
- 从该模型还原三行：`endpoint/model` 用模型字段，`apiKey` 用 `encryptAesGcmNonNull` 重新加密写入；旧行用 `INSERT ... ON DUPLICATE KEY UPDATE` 兜底；
- `approval.decisionModelId` **置空而不是删行**：V228 行必须始终存在，置空后再次正向迁移可以重复执行（删行会让前置校验失败、无法再迁移）；
- 模型用软删（`deleted=1`）保留审计痕迹，不物理删除；
- 任一步失败整体回滚。

### 5.4 发布顺序

1. 发布新版本（V228 自动执行，代码上线）；等蓝绿切换完成、新实例接管流量；此时 `decisionModelId` 为空，前置决策暂时关闭；
2. **立即**执行 `node dist/tools/migrate-approval-decision-model.js --dry-run`，核对摘要后去掉 `--dry-run` 正式执行；
3. 验证：系统设置「审批」下拉已选中迁移出的模型；模型管理「决策模型」可见；点「测试决策」返回概率；
4. 观察一次真实工具调用的审批日志（`Jev prefilter ... P(high_risk)=`），确认前置决策已恢复；
5. 若脚本失败：旧配置仍在库中，修复后重跑；期间前置决策关闭但审批流程完整，无安全缺口。蓝绿窗口内旧实例只会读到空配置而降级，不会写库。

### 5.5 回滚

| 场景 | 动作 |
|---|---|
| 新版本代码有问题 | 先跑 `--rollback` 还原旧三行，再回滚代码到上一版本 |
| 回滚后再次升级 | 旧三行仍在、`decisionModelId` 为空，直接重跑正向脚本即可（不要手工删 V228 行） |
| 只想关闭前置决策 | 系统设置清空 `approval.decisionModelId`（立即生效，无需重启） |
| 决策服务异常 | 无需操作：运行期自动降级为 LLM 审批 |

## 六、测试计划

### 6.1 后端单测

| 用例 | 断言 |
|---|---|
| `createModel` decision 类型 | 强制 `api_key` 凭证；清空协议/推理力度/价格/视觉/上下文/客户指纹；`is_default=0`；非法类型被拒 |
| `createModel` decision + `auth_type=ecp` | 抛 `PARAM_INVALID` |
| `updateModel` decision 类型不变 | 提交 `isDefault=1`/`supportsVision=1`/`price*`/`apiProtocol` 均被强制归一，`clientImpersonation='none'` |
| `updateModel` 类型变更 + 被引用 | 抛错，提示先改系统设置 |
| `updateModel` 类型变更进入 decision | 执行同一套字段归一；缺 `base_url/api_key/model_id` 被拒 |
| `deleteModel` / `updateStatus(0)` 被引用 | 抛错 |
| `testConnectivity` decision | 正常返回 `decisionTest=true` + 概率；401/超时/畸形响应返回可读错误；`auth_type=ecp` 直接拒绝；不产生 `llm_call` 行 |
| `ModelService.listActiveDecisionModels()` | 只返回启用的 decision，忽略 `client_visible`；原 `listActiveModels(clientVisibleOnly)` 行为不变 |
| `listActiveByType('decision')` | 同上（仓储口径） |
| `GET /v1/models/active?modelType=decision` | 白名单校验；缺省仍返回 text |
| `validateValue('approval.decisionModelId')` | 空通过；非 decision 模型拒绝；停用模型拒绝；`auth_type=ecp` 拒绝 |
| `DecisionModelResolver` | 未配置/不存在/已删/停用/类型不符/`ecp`/字段缺失 → null；正常 → 配置含 `modelRowId` |
| `JevRiskAssessor` | 低风险放行、高风险进入 LLM、各类失败降级；记账行带 `modelId` |
| 迁移规划函数 | 已启用→建模型并删旧行；未启用→只删旧行；已迁移→不重复建；原始 Key 非空但解密失败→中止；回滚标记不匹配→拒绝 |

### 6.2 前端手测

1. 模型管理：decision tab 新建 → 表单只显示决策相关字段 → 保存成功 → 列表出现；
2. 编辑 decision 模型：类型不可切换；测试决策返回概率；
3. 系统设置：下拉只出现 decision 模型；选中保存后模型管理里该模型「删除/停用」被拒；
4. 清空 `approval.decisionModelId` 后，前置决策关闭，审批仍可用；
5. 旧 `approval.jev.*` 配置不在设置页与搜索结果中出现；
6. 只有 `settings:write`、没有 `model:write` 的管理员：设置页看不到测试入口（预期），模型管理也进不去测试；
7. 迁移脚本 `--dry-run` 输出与实际执行摘要一致；`--rollback` 后旧三行恢复、`decisionModelId` 为空、可再次正向迁移；
8. `mao model create --model-type decision` 创建成功；`--model-type foo` 被本地拒绝且提示包含 `decision`；
9. `mao model list-active --model-type decision` 只返回决策模型；不带参数仍返回 text；
10. `mao model test --id <decision>` 返回 `decisionTest/decisionProbability/decisionModel`；
11. `mao settings test jev` 报未知目标，help 中不再出现 `jev`。

### 6.3 E2E（可选）

`tests/admin.spec.ts` 模型管理用例增加 decision tab 可见性断言；现有 text tab 表头断言不受影响。

## 七、工作量与实施顺序

| 阶段 | 内容 | 粗估 |
|---|---|---|
| 1 | V228 + 后端模型类型/校验/测试分支 + 单测 | 1.5–2 人日 |
| 2 | `jev-decisions.client` + resolver + risk assessor 改造 + 单测 | 1 人日 |
| 3 | 前端模型管理 tab/表单/系统设置下拉 | 1–1.5 人日 |
| 4 | 迁移脚本（含 `--dry-run`/回滚/规划函数单测）+ 演练 | 1–1.5 人日 |
| 5 | 联调、回归、CHANGELOG、`skills/mao-cli` 实现与文档 | 1–1.5 人日 |
| 合计 | | **5.5–7.5 人日** |

实施顺序建议：1 → 2 → 4（脚本可先用测试库演练）→ 3 → 5。

## 八、风险与决策

### 8.1 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 迁移脚本未执行/失败 | 前置决策关闭，审批成本上升（无安全缺口） | 发布清单强约束「部署后立即执行」；脚本幂等可重跑；日志与告警可观察 |
| 密钥加密口径误判 | 决策请求 401，静默降级 | 迁移脚本读原始密文并用 `decryptAesGcm` 解密，失败即中止（不走会静默返回空串的 `getSecretValue`）；迁移后必须做一次「测试决策」验证 |
| 系统设置指向的模型被停用/删除 | 决策静默降级 | D-3 引用保护 + `validateValue` 拒绝选择停用模型 |
| 记账归因变化 | 改造后 `llm_call.model_id` 指向 decision 模型，历史行为 NULL，按模型汇总出现新旧两行 | 预期行为：历史不追溯；在验收与文档中明确口径 |
| 类型即协议的未来扩展 | 若后续出现第二种决策协议，需要新增 `api_protocol` 值 | 当前不做；届时按「类型 + 协议」二维扩展，不影响已有 decision 模型 |
| 管理员误以为 decision 可用于 Agent | 选不到、困惑 | tab 隔离 + 表单提示 + 文档说明 |
| 密钥由密文变明文 | 拥有 `model:write` 的管理员可经 `GET /v1/models/:id` 取回明文（旧方案无明文出口） | 与所有模型同口径；表单掩码 + 文档明示；后续可给 reveal 加二次确认/审计 |
| 迁移脚本把解密失败当「未配置」 | 误删真实 Key 配置且不可自动恢复 | §5.3 前置校验：原始值非空 + 解密失败直接中止；`--dry-run` 先核对 |
| Agent 默认模型 API 未校验 `model_type` | 通过 API 可把 decision 设为 Agent 默认模型，会话按聊天协议调用该端点会失败 | 存量缺口（image/audio 同样存在），UI 下拉只列 text；本次不扩大范围，建议后续在 `AgentService.requireEnabledModel` 增加 text 类型校验 |
| 仓库 `skills/mao-cli` 未同步（help/参数/文档仍是三类型或仍含 jev） | CLI 与后端能力不一致 | §4.1 逐文件列出 CLI 改动（`model.js`/`settings.js`/`reference/*.md`）；§6.2 增加 CLI 手测；验收清单检查 |

### 8.2 已确认决策

- **D-1（2026-12-11）**：迁移采用部署后手动执行一次幂等脚本；不放进启动路径，不做双轨兼容。
- **D-2（2026-12-11）**：decision 不支持默认模型兜底；系统设置显式选择，留空即关闭。
- **D-3（2026-12-11）**：被 `approval.decisionModelId` 引用的模型拒绝删除、停用与改类型（提示先改系统设置）。
- **D-4（2026-12-11）**：不考虑向后兼容；`settings test jev` 接口/命令/文档直接删除，不做 410 过渡；仓库 `skills/mao-cli` 的实现与文档随本次一起更新到最新。

## 九、验收清单

- [ ] 模型管理出现「决策模型」tab，可新增多套通道并正确保存/编辑/复制；
- [ ] decision 表单不出现协议、推理力度、价格、视觉、上下文、客户端可选、客户指纹等无关字段；
- [ ] decision 的类型归一在创建与编辑两条路径都生效（编辑提交 `isDefault=1` 等字段被强制归一）；
- [ ] 决策模型「测试决策」可返回概率，401/超时/畸形响应有可读错误；
- [ ] 系统设置「审批」只保留下拉选择，留空即关闭前置决策；
- [ ] 选中决策模型后，真实工具调用的前置决策日志恢复（`P(high_risk)=...`）；
- [ ] 被引用模型删除/停用/改类型被拒，提示明确；
- [ ] 迁移脚本在测试库演练：已启用、未启用、重复执行、`--dry-run`、解密失败中止、回滚六种场景均符合预期；
- [ ] 回滚后 `approval.decisionModelId` 为空、旧三行可用，再次正向迁移成功；
- [ ] 用量分析可见 `jev_prefilter` 场景，按模型汇总中 decision 模型独立成行（历史 NULL 行不追溯），且新行 `model_id` 指向 decision 模型；
- [ ] 旧 `approval.jev.*` 设置行与代码路径删除干净，无死代码；`settings-test.service.ts` 保留飞书常量；
- [ ] `skills/mao-cli` 已同步到最新：`lib/commands/model.js` 支持 `--model-type decision` 与 `list-active --model-type`，`lib/commands/settings.js` 移除 jev，`reference/{settings,admin,model}.md` 无 `approval.jev.*` / `settings test jev` 残留；
- [ ] `CHANGELOG.md` 记录用户可见变化。

## 十、评审记录（2026-12-11）

**结论：需求成立、方案可行，可以按本文实施。** 需求本质是把三个散配置收编为一条带类型的模型记录，不改变决策协议、阈值与审批链路；`llm_model` 已经是多类型配置表（text/audio/image），新增 decision 不引入新的架构模式。

### 10.1 已核对为准确的现状结论

- `V127__approval_settings.sql` 三行配置、`is_secret=1`、AES-GCM 加解密（`settings.service.ts:926`）；
- `tool-dispatcher.tryJevPrefilter` → `JevRiskAssessor.assessRisk` 的调用与「失败一律降级」语义；
- `llm_model.model_type` 为 `VARCHAR(16)`，新增 `decision` 不需要改表；
- `createModel` / `updateModel` 当前确实无 `modelType` 白名单；`testConnectivity` 按类型分支；`deleteModel` / `updateStatus` 的默认模型守卫；
- `GET /v1/models/active` 只返回 text，且仓储层已有 `listActiveByType`；
- `validateValue` 对模型类 key 只校验存在，不校验类型；
- 系统设置页的 `MODEL_SELECT_KEYS`、`RETIRED_SETTING_PREFIXES`、测试按钮位置；
- `JevCallRecorder` 现状 `model_id = NULL`，`model_name` 取 `configuredModel`。

### 10.2 本次修订（实施以正文为准）

1. **迁移脚本执行形态**：原方案 `tsx scripts/*.ts` 在容器镜像（`npm prune --omit=dev`）里跑不起来；改为编译进 `dist/tools/` 用 `node` 执行，`SETTINGS_SECRET` 支持从 secrets 卷读取（`docker exec` 不继承 entrypoint export）。
2. **解密失败熔断**（最关键）：原第 3 步「apiKey 为空 → 删除旧行」会把「密文存在但解密失败」误判为未配置并删掉真实配置；现要求区分「原始值为空」与「解密失败」，后者直接中止。
3. **回滚可重复**：`approval.decisionModelId` 回滚时置空而不是删行（V228 行必须常驻，否则无法再次迁移）；模型软删保留审计；回滚需迁移标记或 `--model-id` 显式确认，避免回滚掉管理员新建的通道；增加 `--dry-run`。
4. **记账归因闭环**：`JevDecisionConfig` 增加 `modelRowId`，否则 `JevRiskAssessor` 拿不到模型 id，`llm_call.model_id` 仍会是 NULL。
5. **列表查询**：新增 `listActiveDecisionModels()` 包装既有 `listActiveByType('decision')`，`listActiveModels(clientVisibleOnly)` 原签名不动，不泛化 `listActiveText`（避免波及既有调用与单测）。
6. **前端补齐**：`ModelFormDialog.defaultType` 联合类型、`TabState` 的 decision 项、系统设置页独立 `decisionModels` 数据源与 placeholder、`client_impersonation` 强制 `none`。
7. **create/update 双路径归一**：明确 decision 的字段强制在创建与编辑都生效（含类型变更进入 decision）。
8. **不做向后兼容 + CLI 同步**：`settings test jev` 接口/命令/文档直接删除，不做 410；仓库 `skills/mao-cli` 的 `model.js`、`settings.js` 与 `reference/{settings,admin,model}.md` 随实现一起更新（D-4）；`settings-test.service.ts` 只删 Jev 部分、保留飞书常量。
9. **行号与基线修正**：`createModel:323 / updateModel:399 / updateStatus:529`、`TabType:299`，基线 commit 更新为 `d701e1de`。
10. **工作量**：迁移脚本加固（dry-run/回滚/规划函数单测）后调整为 5.5–7.5 人日（含 `skills/mao-cli` 实现与文档）。

### 10.3 建议后续跟进（不在本次范围）

- `AgentService.requireEnabledModel` 增加 `model_type === 'text'` 校验，封堵「API 直设 decision 为 Agent 默认模型」的存量缺口；
- decision 测试探针是否记 `llm_call(connectivity_test)`：本次明确不记，后续可与其他模型类型对齐；
- `llm_model.api_key` 明文化的进一步收敛（reveal 二次确认 + 审计）。
