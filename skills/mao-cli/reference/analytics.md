# analytics — 分析汇总 / 分维度

## 用途

获取管理端用量分析数据。管理后台「用量分析」页按维度分 Tab，前端只拉当前 Tab 对应接口；CLI 提供相同 scope，便于脚本核对。

逐次 LLM 调用明细见 [llm-call.md](llm-call.md) 与「调用流水」页，本组命令只做窗口内聚合，不返回单次 HTTP 调用列表。

## 命令选择

| 命令 | 对应管理后台 | 说明 |
|------|--------------|------|
| `analytics overview` | 总览 Tab | 运行态（实时/窗口）+ 窗口合计 + 环比 + Token spark + 构成与规则洞察 |
| `analytics trends` | 趋势 Tab | 按天或按小时的序列（会话/消息/Token/后台调用/调用质量/平均耗时）；`--granularity hour\|day`，默认 day |
| `analytics models` | 模型 Tab | 模型用量聚合 |
| `analytics users` | 用户 Tab | 用户活跃排行/明细，支持 `--limit` |
| `analytics agents` | Agent Tab | Agent 排行，支持 `--limit` |
| `analytics sessions` | 会话 Tab | phase 分布 + 会话类型/执行模式 + 实时运行态 |
| `analytics summary` | （旧）一页聚合 | 管理后台已切换分维度接口；CLI 仍保留全量汇总 |

### 历史接口（非 admin 前缀，CLI 不封装）

后端另有一组 `/v1/analytics/trends|tokens|users|agents/:id`（需 `analytics:read`），为早期端点的遗留实现，当前 desktop / admin / agent-cli 均无消费方；mao-cli 不封装。如需使用请直接调 REST，后续是否下线由后端决定。

## 公共参数

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--days` | 否 | 整数 | 30 | 统计天数窗口，服务端 clamp 到 1–90 | `days` |
| `--end-offset` | 否 | 整数 | 0 | 窗口结束日相对今天的前移天数（0=今日结尾，1=昨日结尾），服务端 clamp 到 0–365 | `endOffset` |
| `--limit` | 否 | 整数 | 20 | 仅 `users` / `agents`：排行条数，服务端 clamp 到 1–100 | `limit` |
| `--granularity` | 否 | `hour` \| `day` | `day` | 仅 `trends`：横轴粒度。`hour` 为 Asia/Shanghai 整点；窗口含今天时停在当前整点 | `granularity` |
| `--exclude-connectivity` | 否 | 布尔 | `true` | 是否排除 `connectivity_test` 自检调用。所有 scope 均支持；CLI 目前未暴露该开关，需要时直接调 REST | `excludeConnectivity` |

### 语义统计周期（0.0.375 起）

管理后台「用量分析」的周期选择器除滚动窗口外还提供日历周期（本周 / 上周 / 本月 / 上月）与自定义区间；CLI 用同一组可选入参，仍可继续用 `--days` / `--end-offset`（不传 `--range` 时行为完全不变）。

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--range` | 否 | 字符串 | 无 | 语义周期：`today` / `yesterday` / `week` / `lastWeek` / `month` / `lastMonth` / `custom`；服务端按 Asia/Shanghai 日历（周一为一周起点）解析成 `days` + `endOffset`。与 `--days` / `--end-offset` 二选一（同时给会报错，服务端以 `range` 为准） | `range` |
| `--start` / `--end` | 否 | `YYYY-MM-DD` | 无 | 仅 `--range custom`：自定义闭区间；跨度上限 90 天（与 `days` clamp 一致），结束日不晚于今天、不早于 365 天前（与 `endOffset` clamp 一致），超限由服务端 clamp | `start` / `end` |

- 日历周期口径：`week` = 本周一至今，`lastWeek` = 上周一至上周日（整 7 天），`month` = 本月 1 日至今，`lastMonth` = 上月整月（`custom` 为任意闭区间）
- 环比窗口仍是紧邻的上一个等长窗口（如 `lastMonth` 为 30 天时，环比是它前面 30 天），响应里的 `period.previousStart` / `previousEnd` 给出确切日期
- 例：`mao analytics overview --range lastMonth`、`mao analytics trends --range week --granularity hour`、`mao analytics users --range custom --start 2026-10-01 --end 2026-10-15`

### 统计口径

- 默认窗口以「今天」结尾，取最近 `days` 天；`--end-offset 1 --days 1` 即「昨日」
- 按半开区间 `[start 00:00:00, end+1 00:00:00)` 过滤 `created_at`
- 除 `overview` 中的实时运行态外，所有数字均为**窗口内新增**，不是全表累计
- 环比窗口是紧邻的上一个等长窗口（如 days=7 时为前 7 天；昨日的环比为前日）
- 环比窗口（已结束区间）的聚合结果在**后端进程内缓存 5 分钟**（0.0.338 起）：过去窗口不再增长，同一份结果供各 Tab 复用，因此`previousTotals` 最多滞后 5 分钟；本期窗口每次实时计算
- Token 分两类：`chatTokens` 来自 `message.token_count`（对话消耗），`backgroundTokens` 来自 `llm_usage`（后台调用，如会话标题、Git 提交信息生成）；管理后台 UI 紧凑展示用 K/M/B（千/百万/十亿）
- Token 展示口径（0.0.459 起统一为 llm_call）：总览「Token 消耗」卡片（`periodTotals.totalTokens`）、其 spark 折线（`spark[].totalTokens`）、环比窗口（`previousTotals.totalTokens`）与模型明细（`modelStats[].totalTokens`）均取 `SUM(llm_call.total_tokens)`，与调用次数 / 成本 / 用户与 Agent 排行同源——同窗口同 `excludeConnectivity` 下三处数字严格相等。`trends[].totalTokens` 与旧 `summary` 接口的 `periodTotals.totalTokens` 仍是 `chatTokens + backgroundTokens`（趋势堆叠图两段之和），未随之改变
- 无用户上下文的系统 / 后台调用（Git 提交信息、定时任务等）在用户维度归入 `userId=0`「未关联用户」（`COALESCE(user_id,0)`，与模型侧「未关联模型」对称），因此「用户 Token 占比」环图与用户 Tab `tokenTop` 的合计等于窗口 llm_call 总量；用户 Tab 明细（`userActivity`）遍历用户列表，不产生假用户行
- 管理后台总览的计数类 KPI（新增会话 / 消息数 / 活跃用户 / 会话总数）≥1 万时紧凑展示为「万 / 亿」并固定保留两位小数（如 1.70 万）；图表坐标轴与条形排行标签仍为一位小数
- 管理后台总览的 Token KPI（0.0.301 起）同样固定保留两位小数：`totalTokens` ≥1B 显示 1.40B、`chatTokens` / `backgroundTokens` / 命中与入 Token 同口径；趋势图纵轴、模型 / 用户 / Agent 各 Tab 的条形排行与 tooltip 仍为一位小数
- Token 紧凑展示（0.0.302 起）全站统一保留两位小数：管理后台 K/M/B 与桌面端 K/M/B/T 折算后固定两位（1.4B → 1.40B、667.6M → 667.58M），趋势纵轴、排行标签、tooltip、桌面「我的用量」抽屉与运行轨迹面板同口径；小于 1000 仍按千分位原样展示
- 成本展示（0.0.294 起）：「数据统计」各 Tab 与成本趋势图最多保留 2 位小数（千位以上取 1 位、万位以上取整，如 149.627 → 149.63）；「LLM 调用」页与「预算」页的单次调用成本仍保留 3 位小数，避免小额被显示成 0
- 缓存命中率（0.0.292 起进总览 KPI 条）= `sum(llm_call.cached_tokens) / sum(llm_call.prompt_tokens)`，默认排除连通性自检；分母为 0（窗口内无调用）时接口给 null、界面显示 `-`；环比按百分点差（pp）展示，30% → 35% 是 ↑ 5pp 而不是 ↑ 17%
- 调用结果三态（0.0.294 起）：`failCount` / `callFailCount` 只数**纯失败**，用户取消（`error_message` 含 `Cancelled by user`）单列 `cancelledCount` / `callCancelledCount`；`successRate` / `callSuccessRate` 分母为 `callCount - cancelledCount`（取消不是失败，也不是成功）。历史数据同样按此口径派生，无迁移
- 成本口径（0.0.243 起）：所有 `cost` / `totalCost` 字段均为**成本单位**（与模型价格填写口径一致），后端为 `COALESCE(SUM(llm_call.cost_micros),0)/1e6`。模型未配价格、或价格缺一个方向时该次调用成本为 NULL、不计入合计（不按 0 计），因此「没配价格的模型」在成本口径下等于没有开销，不等于免费。`connectivity_test` 等 scene 默认排除（`excludeConnectivity=true`）。子代理与边路任务会话的成本同样计入所属用户 / Agent
- 输出速度口径（0.0.364 起）：单次调用口径为「输出 tokens ÷ 解码耗时」（解码耗时 = `duration_ms - first_token_ms`），与桌面端「我的用量」明细列一致。`avgThroughput`（模型 Tab）是该模型窗口内加权平均（Σ输出 ÷ Σ解码秒），`throughputP50` / `throughputP95`（会话 Tab 质量项）是可解码调用的分位；非流式调用（`first_token_ms` 为空）、首字晚于结束、解码为 0 或输出为 0 的行一律不计入，窗口内没有可解码调用时显示「-」
- 平均耗时口径（0.0.371 起）：趋势桶（`trends[]`）的 `avgDurationMs` = Σ`llm_call.duration_ms` ÷ 桶内调用数（含取消，与模型页「耗时均值」同口径），`avgFirstTokenMs` = Σ`llm_call.first_token_ms` ÷ 桶内流式调用数（非流式调用没有首字输出，不进分子也不进分母）。桶内无调用时两个字段均为 null，桶内无流式调用时只有 `avgFirstTokenMs` 为 null；管理后台质量图把这两条线与成功率 / 缓存命中率画在一起（百分比走左轴、耗时走右轴 ms），null 断线不画 0
- 每百万 Token 平均成本（0.0.372 起）：趋势桶的 `costPerMTokens` = 桶内成本 ÷ 桶内 llm_call 调用 Token（`total_tokens` 合计）× 1e6，分母与成本同口径；桶内无调用（分母为 0）时为 null。管理后台成本图把它与桶内成本合计画在一起（合计走左轴、每百万 Token 走右轴，两者量级差一个数量级），模型未配价格时成本计 0、该值即为 0
- 会话结局：窗口内**创建**的会话按 phase 分布；`livePhases` / `overview.runningSessions` 等为实时快照，不与窗口分布混算
- 环比色约定：红=上升、绿=下降（纯方向口径，不区分指标的好坏）

## 接口路径

| 命令 | Path |
|------|------|
| `analytics overview` | `GET /admin/analytics/overview` |
| `analytics trends` | `GET /admin/analytics/trends` |
| `analytics models` | `GET /admin/analytics/models` |
| `analytics users` | `GET /admin/analytics/users` |
| `analytics agents` | `GET /admin/analytics/agents` |
| `analytics sessions` | `GET /admin/analytics/sessions` |
| `analytics summary` | `GET /admin/analytics/summary` |

## 返回结构（公共）

所有 scope 响应均带：

| 字段 | 说明 |
|------|------|
| `period` | `days` / `start` / `end` / `previousStart` / `previousEnd`（均为 `YYYY-MM-DD`） |

### overview

| 字段 | 说明 |
|------|------|
| `overview` | 全局累计概览 + `runningSessions` / `waitingSessions` / `failedSessions` / `cancelledSessions`（**实时快照**） |
| `periodTotals` | 窗口内合计：`sessions` / `messages` / `chatTokens` / `backgroundTokens` / `totalTokens` / `backgroundCalls` / `activeUsers` / `completedSessions` / `failedSessions` / `totalCost` / `promptTokens` / `cachedTokens` / `cacheHitRate`。其中 `totalTokens` 为 llm_call 口径（0.0.459 起，与调用 / 成本 / 模型与用户占比环一致），`chatTokens` / `backgroundTokens` 仍为 message / llm_usage 口径；`promptTokens` / `cachedTokens` / `cacheHitRate` 为 llm_call 口径（分母为 0 时 null） |
| `previousTotals` | 上一等长窗口同口径（含 `cacheHitRate`；`totalTokens` 与本期卡片同为 llm_call 口径，环比不跨口径相除） |
| `spark[]` | Token 日走势：`date` / `totalTokens`（llm_call 口径，与卡片同源，折线之和等于卡片数字） |
| `phaseDistribution[]` | 窗口内创建会话的阶段分布（固定 8 阶段：IDLE / RUNNING / RESUMING / WAITING_APPROVAL / CANCELLING / COMPLETED / FAILED / CANCELLED，无数据为 0；未知 phase 追加在末尾，保证合计等于 `periodTotals.sessions`） |
| `insights[]` | 规则洞察：`level`（info/warn）/ `text` / 可选 `path` |

### trends

| 字段 | 说明 |
|------|------|
| `granularity` | `day` 或 `hour`。`date` 在 day 下为 `YYYY-MM-DD`，在 hour 下为 `YYYY-MM-DD HH:00` |
| `trends[]` | 按粒度补零：`date` / `sessions` / `messages` / `chatTokens` / `backgroundTokens` / `totalTokens`（= `chatTokens` + `backgroundTokens`，message + llm_usage 口径，与堆叠柱两段一致）/ `backgroundCalls`，以及 llm_call 列 `callCount` / `callFailCount` / `callCancelledCount` / `callTokens` / `promptTokens` / `cachedTokens` / `cost` / `callSuccessRate` / `cacheHitRate` / `avgDurationMs` / `avgFirstTokenMs` / `costPerMTokens`（后三项为平均总耗时 ms / 平均首字耗时 ms / 每百万 Token 平均成本，口径见下） |
| `periodTotals` / `previousTotals` | 字段同 overview，但 `periodTotals.totalTokens` 是 `trends[].totalTokens` 之和（chat + background 口径）；`previousTotals.totalTokens` 与总览卡片同为 llm_call 口径（0.0.459 起） |

### models

| 字段 | 说明 |
|------|------|
| `modelStats[]` | `modelId` / `modelName` / `provider` / `status` / `isDefault` / `sessionCount` / `messageCount` / `chatTokens` / `backgroundTokens` / `totalTokens`（llm_call 口径，0.0.459 起，与 `callTokens` / 成本同源）/ `backgroundCalls` / `contextWindowTokens`，以及质量列：`callCount` / `callFailCount` / `callCancelledCount` / `callSuccessRate` / `callTokens` / `promptTokens` / `cachedTokens` / `cacheHitRate` / `avgFirstTokenMs` / `avgDurationMs` / `avgThroughput`（0.0.364 起，输出速度加权平均，口径见下）/ `retryCallCount`，以及成本列 `cost`（成本单位）。按 Token 合计降序；窗口内完全未被调用的模型不返回 |
| `periodTotals` | `{ totalTokens, totalCost }`（模型明细合计；`totalTokens` 为 llm_call 口径，等于同页「用户 Token 占比」中心数与总览卡片） |
| `sceneStats[]` | `{ key, callCount, failCount, cancelledCount, callTokens }`，默认全部模型；可传 `modelId` 按模型过滤（`0` = 未关联模型，按 `model_id IS NULL` 命中） |
| `protocolStats[]` | 同上，按 `llm_call.protocol` 分组；空串归一到 `openai-compatible`（与 `llm_model.api_protocol` 同语义，见迁移 V091），NULL 归 `unknown` |
| `userTokenTop[]` | 「用户 Token 占比」环图数据，与 users 的 `tokenTop` 同源（`llm_call` 口径，0.0.440 起）；无用户上下文的调用归入 `userId=0`「未关联用户」（0.0.459 起），合计等于窗口 llm_call 总量 |
| `excludeConnectivity` | 是否排除了 `connectivity_test`（默认 true） |

可选查询参数：`excludeConnectivity=true|false`、`modelId`。

### users

| 字段 | 说明 |
|------|------|
| `userActivity[]` | `userId` / `username` / `displayName` / `sessionCount` / `messageCount` / `totalTokens` / `lastLoginAt` / `callCount` / `callFailCount` / `callCancelledCount` / `callTokens` / `cost`，剔除零活跃用户，按 Token 倒序截断（同值按消息数降序，0.0.458 起）；`totalTokens` 与 `callTokens` 同源（`llm_call.total_tokens`，0.0.440 起，与调用/成本一致），`sessionCount` / `messageCount` 仍按会话/消息表统计 |
| `tokenTop[]` | 按调用 Token（`llm_call.total_tokens`，0.0.440 起）排序截断的排行：`userId` / `username` / `displayName` / `totalTokens`，仅返回 Token > 0 的用户；与 `userActivity[].totalTokens` 同源 |
| `periodTotals` | `{ activeUsers }` |

### agents

| 字段 | 说明 |
|------|------|
| `agentStats[]` | `agentId` / `agentName` / `sessionCount` / `messageCount` / `totalTokens` / `callCount` / `callFailCount` / `callCancelledCount` / `callTokens` / `callSuccessRate` / `cost` |

### sessions

| 字段 | 说明 |
|------|------|
| `phaseDistribution[]` | 窗口内创建会话 phase 分布（8 阶段，含 `CANCELLING`） |
| `sessionTypes[]` | `{ sessionType, count }`：NORMAL / SUBAGENT / SIDE_TASK |
| `executionModes[]` | `{ executionMode, count }`：CLOUD / LOCAL |
| `livePhases[]` | 实时 phase 快照（全表，不随周期变） |
| `periodTotals` | `{ sessions, activeUsers, completedSessions, failedSessions }` |
| `callQuality` | `callCount` / `successCount` / `failCount` / `cancelledCount` / `retryCallCount` / `promptTokens` / `cachedTokens` / `callTokens` / `successRate` / `retryRatio` / `cacheHitRate` / `firstTokenP50` / `firstTokenP95` / `durationP50` / `durationP95` / `throughputP50` / `throughputP95`（0.0.364 起，输出速度分位，口径见下） |
| `failTop` | `{ byModel[], byScene[] }`：失败次数 Top5，字段 `key` / `name` / `failCount` / `callCount` |

### trends（补充）

| 字段 | 说明 |
|------|------|
| `trends[]` 额外字段 | `callCount` / `callFailCount` / `callCancelledCount` / `callTokens` / `promptTokens` / `cachedTokens` / `callSuccessRate` / `cacheHitRate` / `avgDurationMs` / `avgFirstTokenMs` / `costPerMTokens` |
| `callQuality` | 窗口合计的质量摘要，同 sessions 口径（不含延迟分位） |

### summary（旧）

一页返回 overview + periodTotals + trends + phaseDistribution + agentStats + userActivity + modelStats。管理后台已改走分维度接口；字段与上表对应项一致（不含 Phase 2 质量列）。例外：`periodTotals.totalTokens` 仍是 `chatTokens + backgroundTokens`（message + llm_usage 口径，与 `trends[].totalTokens` 一致），未随 0.0.459 的 llm_call 统一改造；要 llm_call 口径请用 `analytics overview` / `analytics models`。

## 成功失败判断

- 成功：`code===0`，`data` 为上述对象
- 失败：stderr `message`

## 示例

```bash
mao analytics overview
mao analytics trends --days 7 --raw
mao analytics trends --days 1 --granularity hour --raw
mao analytics models --days 30 --raw
mao analytics models --days 7 --raw   # 质量列与 sceneStats
mao analytics users --days 7 --limit 50 --raw
mao analytics agents --days 7 --raw
mao analytics sessions --days 1 --end-offset 1 --raw
mao analytics summary --days 7 --raw
```

排查建议：只关心趋势时用 `--raw` 配合 `jq '.data.trends'`；核对环比用 `jq '{now:.data.periodTotals, prev:.data.previousTotals}'`；总览洞察用 `jq '.data.insights'`；模型慢/贵/易失败用 `jq '.data.modelStats[] | {modelName,totalTokens,callSuccessRate,avgDurationMs,cacheHitRate}'`。
