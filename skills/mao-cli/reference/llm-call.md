# llm-call — LLM 调用流水

## 用途

查询逐次 LLM 调用明细（场景、模型、Token、耗时、成败）。与 `analytics summary` 的聚合报表互补。

结果三态：**成功 / 失败 / 取消**。用户点「停止」产生的取消（`errorMessage` 含 `Cancelled by user`）不是失败——不计入失败数，也不进成功率分母；筛选时 `--success false` 只查纯失败，取消用 `--cancelled true` 单查。

## 命令选择

| 场景 | 命令 |
|------|------|
| 当前用户自己的调用 | `llm-call me` |
| 当前用户自己的用量汇总 / 趋势 | `llm-call me-summary` / `llm-call me-trends` |
| 管理员查全站 | `llm-call list` |
| 管理员查单个用户用量 | `llm-call user-summary` / `llm-call user-trends` |

## 命令：llm-call me

`GET /llm-calls/me`

| 参数 | 必填 | 类型 | 默认 | 含义 |
|------|------|------|------|------|
| `--page` | 否 | 整数 | 1 | 页码 |
| `--size` | 否 | 整数 | 20 | 每页条数（最大 100） |
| `--scene` | 否 | 字符串 | | 场景：`agent` / `compaction` / `session_title` / `git_commit_message` / `feedback_experience_draft` / `jev_prefilter` / `danger_assess` / `proxy_approve` / `voice_synthesis` / `feishu_summarize` / `connectivity_test` / `memory_extract` / `image_generation` / `session_progress` / `unknown`；后端按自由串过滤不校验，新场景随版本增加 |
| `--success` | 否 | 布尔 | | 仅成功或失败（`false` 为纯失败，不含取消） |
| `--cancelled` | 否 | 布尔 | | 取消筛选：`true` 只查用户取消，`false` 排除取消 |
| `--session-id` | 否 | 整数 | | 会话 ID |
| `--model-id` | 否 | 整数 | | 模型 ID |
| `--start-date` | 否 | `YYYY-MM-DD` | | 开始日期（须为真实公历日）。仅 `me`：非法日期（如 `2026-02-31`）会被忽略 |
| `--end-date` | 否 | `YYYY-MM-DD` | | 结束日期。仅 `me`：非法日期会被忽略 |

`me` 不带日期时不限时间（只查当前用户自己的调用）。

## 命令：llm-call list

`GET /admin/llm-calls`（需 `llm-call:read`）

额外支持 `--user-id`、`--agent-id`、`--range`；`--cancelled` 同 `llm-call me`。

**时间窗（与管理后台「调用流水」页、会话列表同一口径）**：默认最近 7 天（含今天，不传参数也按 7 天兜底，按北京时间日历日切分）。`--range` 取值 `1d` / `3d` / `7d` / `30d` / `90d` / `all`（大小写不敏感）；`all` 才不限时间。`--start-date` / `--end-date` 是显式区间（含首尾整天，可只给一边），优先于预设档；`--range all` 会忽略这两个日期。非法档位、非法日期或开始晚于结束会直接报错，不会悄悄查全表。

```bash
mao llm-call list                       # 最近 7 天
mao llm-call list --range 30d
mao llm-call list --range all           # 全部时间（大表会慢）
mao llm-call list --start-date 2026-09-01 --end-date 2026-09-15
```

## 用户端用量汇总与趋势（我的用量抽屉）

桌面/Web 顶栏「我的用量」抽屉的数据源，仅需登录、按 JWT userId 过滤、无额外权限码：

| 接口 | 用途 |
|------|------|
| `GET /llm-calls/me/summary?range=last30` | 窗口总账（调用数/成败/token 四项/成本）+ 按模型 + 按场景 + 按 Agent |
| `GET /llm-calls/me/trends?range=last30&granularity=day` | 趋势序列（按天/小时分桶） |

- `range`：统计周期，取值 `today` / `yesterday` / `week` / `lastWeek` / `month` / `lastMonth` / `last7` / `last30` / `custom`，参数缺失时回落 `last30`（客户端抽屉默认传 `today`）；均为 Asia/Shanghai 日历口径（本周按周一起算，本月从 1 号起算至今天）。`lastWeek` 为上一个完整自然周（周一至周日），`lastMonth` 为上一个完整自然月。
- `startDate` / `endDate`：自定义周期（`range=custom`）的起止日，格式 `YYYY-MM-DD`，闭区间含首尾全天；两个参数只在 `range=custom` 时读取，其他周期传了也忽略。缺失、格式非法、日历上不存在（如 `2026-02-31`、非闰年 `2026-02-29`）时回落 `last30`；**起晚于止时交换两端**（不回落、不报错）。
- `granularity`：`day`（默认）或 `hour`；客户端对今日/昨日自动传 `hour`。`hour` 桶在窗口含今天时不超过当前整点，窗口已结束（如昨日）则补满全天 24 个整点。
- 趋势由后端补零：返回的 `buckets[]` 是连续完整序列，无数据时段为 0，前端不做日期运算。每桶字段 `{ bucket, callCount, failCount, cancelledCount, promptTokens, cachedTokens, totalTokens, cost }`，`promptTokens`/`cachedTokens` 支撑前端算每个时间点的缓存命中率。`failCount` 不含取消，取消数看 `cancelledCount`。
- 成本口径：`SUM(cost_micros)/1e6`，未配价的调用不计入（总账 cost 可能为 0）。
- CLI：`mao llm-call me-summary` / `mao llm-call me-trends` 已封装这两个接口；管理端查指定用户用 `mao llm-call user-summary --user-id <id>` / `user-trends --user-id <id>`（需 `analytics:read`，自定义区间跨度上限与后端一致）。

```bash
mao llm-call me-summary --range today
mao llm-call me-trends --range last7 --granularity day
mao llm-call user-summary --user-id 9 --range last30
mao llm-call user-trends --user-id 9 --range custom --start-date 2026-09-01 --end-date 2026-09-15
```

## 返回字段

| 字段 | 说明 |
|------|------|
| `records[]` | 调用记录 |
| `total` / `page` / `size` | 分页 |

单条记录主要字段：`createdAt`、`userId`、`sessionId`、`agentId`、`modelName`、`provider`、`scene`、`stream`、`promptTokens`、`completionTokens`、`cachedTokens`、`totalTokens`、`requestBytes`、`firstTokenMs`、`durationMs`、`success`、`errorMessage`、`cancelled`，以及 `costMicros`（单次调用成本快照，**微单位** = 成本单位×1e6；模型未配价格或只配一个方向时为 `null`，`0` 表示该模型被配成免费）。价格在调用写入时快照，之后改价不影响历史行；管理后台「调用流水」页与 CSV 导出里的「成本」列为成本单位（`costMicros/1e6`）。流被上游截断或用户取消时，若用量已经返回，失败行仍按这些 token 计价。飞书群聊溢出摘要（`feishu_summarize`）记在会话所用模型上，调用归属本次触发的发言者（缺省回退会话归属人）；非流式调用（飞书摘要、连通性测试等）自 0.0.483 起同样记录真实 token 与成本（此前为 0）。OpenAI 专用 TTS（`openai-speech`，`/audio/speech`）的调用（场景 `voice_synthesis` / `connectivity_test`）同样照常落记录（协议、耗时、成功/失败），但该协议按字符计费且响应无 usage，token 记 0、不产生成本（未配价时 `costMicros` 为 `null`，聚合忽略）；协议中文名在管理后台与桌面端显示为「OpenAI 专用 TTS」。

`requestBytes`：该次 chat/stream 的请求体估算字节数，与会话压缩的体积判断同一口径（不含 HTTP 头）。`null` 表示未记录：升级前的历史行，以及图片生成（不经 chat 适配器）。管理后台调用流水、CSV（列名「请求体(字节)」，空单元格表示未记录）、桌面「我的用量」明细和运行轨迹「计时与元信息」都会展示；界面把字节数格式化成 B/KB/MB，未记录显示为空或破折号。

`cancelled`（0/1，读时按 `errorMessage` 是否含 `Cancelled by user` 派生，历史行同样生效）：1 = 用户点「停止」取消，此时 `success` 仍为 0，但展示与统计都按「取消」而非「失败」计。

`summary` 返回 `{ range, window: { startYmd, endYmd }, totals: { callCount, successCount, failCount, cancelledCount, promptTokens, completionTokens, cachedTokens, totalTokens, cost, decodeTokens, decodeMs }, byModel[], byScene[], byAgent[] }`；`byModel[]` 行为 `{ modelId, modelName, callCount, failCount, cancelledCount, promptTokens, completionTokens, totalTokens, cost }`；`byScene[]` 行为 `{ scene: string, callCount, failCount, cancelledCount, totalTokens }`（无 cost / agentName）；`byAgent[]` 行为 `{ agentId, agentName, callCount, failCount, cancelledCount, totalTokens, cost }`（`agentId`/`agentName` 为 null 分别表示无归属调用与已删 Agent）；`trends` 返回 `{ range, granularity, window, buckets: [{ bucket, callCount, failCount, cancelledCount, promptTokens, cachedTokens, totalTokens, cost, decodeTokens, decodeMs }] }`。所有 `failCount` 均已剔除取消；「我的用量」抽屉的成功率分母 = 调用数 − 取消数。`decodeTokens` / `decodeMs`（0.0.364 起）是输出速度的聚合原料：只累计「可解码」调用（流式且首字不晚于结束、有输出），前端按 `decodeTokens ÷ (decodeMs/1000)` 得窗口加权平均速度，历史数据同样可算。

## 示例

```bash
mao llm-call me --page 1 --size 20 --raw
mao llm-call me-summary --range today
mao llm-call list --scene agent --range 7d
mao llm-call list --scene agent --start-date 2026-09-01 --end-date 2026-09-15
```
