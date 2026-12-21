# 提案：会话用量与成本可见 —— 检查器「本会话用量」卡与明细按会话筛选

> 个人用量抽屉已经能看总账、趋势、逐条明细（明细行里的会话 ID 可以点回任务），`llm_call` 每条记录也带 `session_id`，但**反向**看不到：打开一条任务，只有上下文水位，没有「这条任务花了多少 token / 多少钱」；想从当前任务看用量，得打开抽屉、在明细里按时间翻找。后端 `GET /v1/llm-calls/me` 早就支持 `sessionId` 查询参数，`llm_call` 也有 `(session_id, created_at)` 索引，只是前端没用上、聚合接口没按会话筛。本提案是**纯读侧增量**：新增会话级用量汇总（仅本人范围），任务检查器展示「本会话用量」卡，用量明细支持「仅看本会话」筛选并从检查器带参跳转；不改任何 `llm_call` 写入、成本计算与预算判定。

- 状态：待评审
- 日期：2026-12-21
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：小到中（约 1.5-2 人日；0 迁移；backend 1 个只读端点 + repo 过滤；desktop 检查器卡片 + 用量筛选 / 深链；无 admin / android）
- 关联：`backend-ts/src/usage/llm-call.routes.ts:100-137`、`backend-ts/src/usage/llm-call.repository.ts:95-98,148-174,225-227,282`、`backend-ts/src/usage/llm-call.service.ts:357-375`、`desktop/src/api/index.ts:991-1001`、`desktop/src/components/usage/{UsageFilterBar.vue,UsageDetailTab.vue,UsageDrawer.vue,UsageBell.vue,types.ts}`、`desktop/src/components/task/TaskInspector.vue:67-212,720-790`、`backend-ts/db/migration/V113__llm_call.sql:27`

## 1. 背景与现状

| 场景 | 现状 | 证据 |
|---|---|---|
| 会话页 / 检查器 | 只有上下文水位（token）；没有本会话总 token / 成本 / 调用数 | `TaskInspector.vue:67-212` hero 卡；上下文区 `:720-790` |
| 用量明细 | 列中有会话 ID，可点击跳转任务；但不能按会话筛选 | `UsageDetailTab.vue:99-101`（`goSession`）；`UsageFilterBar.vue:1-30` 只有场景 / 模型 / 结果 |
| 用户明细 API | `GET /v1/llm-calls/me` 已接受 `sessionId` 过滤（另有 scene/model/success/cancelled） | `llm-call.routes.ts:100-118` |
| 用户聚合 API | `summary` / `trends` 只按时间窗，无 `sessionId`；`LlmCallAggFilter` 只有 `startAt` / `endAtExclusive` | `llm-call.routes.ts:120-137`、`llm-call.repository.ts:95-98`、`aggWhere:148-174` |
| 会话 trace | 运行轨迹已按 `selectBySessionWindow` 拉出该会话全部调用（逐条带成本），但未做聚合展示 | `run-trace.service.ts:126`、`llm-call.repository.ts:282` |
| 索引 | `llm_call` 已有 `(session_id, created_at)` | `V113__llm_call.sql:27` |
| 前端 API | `fetchMyLlmCalls` 的 TS 参数未声明 `sessionId`（后端已支持） | `desktop/src/api/index.ts:991-1001` |
| 跨组件开抽屉 | `open_usage_drawer` 事件支持 `{ tab }`；`UsageDrawer.openRequest` 只带 `tab + nonce` | `UsageBell.vue:13-27`、`UsageDrawer.vue:85,133` |

## 2. 目标 / 非目标

**目标**

1. 新增只读接口 `GET /v1/llm-calls/me/session-summary?sessionId=`（登录即可，仅统计**当前用户**在指定会话的调用；复用 `LlmCallSummaryRow` 形状：调用数 / 成功失败取消 / prompt、completion、cached、total tokens / cost / decode 统计），不限时间窗；非法 `sessionId` 返回 `PARAM_INVALID`。
2. 任务检查器（工作区 Tab）新增「本会话用量」折叠卡：调用次数、总 Token、估算成本、成功率（或缓存命中率）；0 调用时不显示；「查看调用明细」按钮打开用量抽屉的「明细」Tab 并带本会话筛选。
3. 用量明细支持按会话过滤：`UsageFilters` 增 `sessionId`；筛选栏显示「仅看本会话 #id ×」chip，可一键清除；`fetchMyLlmCalls` 补 `sessionId` 参数；筛选变化回第 1 页（沿用 `handleSearch`）。
4. 跨组件打开协议扩展：`open_usage_drawer` / `UsageDrawer.openRequest` 支持可选 `sessionId`，打开明细 Tab 时以该会话为初始筛选；从顶栏手动打开（不带 sessionId）保持现状。
5. 成本口径显式：沿用模型价格口径与「未配价调用成本不计入」说明；卡片数字与明细同源同口径。

**非目标**

- 不改 `llm_call` 写入、价格计算、成本快照、预算判定与预算接口。
- 不改用量抽屉总览 / 趋势 / 预算 Tab 的统计窗口与口径（不把会话过滤扩展到趋势图）。
- 不做会话间对比、不做会话级预算 / 拦截、不做导出 CSV（可后续另提）。
- 不改运行轨迹面板的展示与数据获取方式。

## 3. 方案设计

### 3.1 后端（只读）

- `llm-call.repository.ts`：`aggWhere` 支持 `filter.sessionId`（`session_id = ?`），`LlmCallAggFilter` 增 `sessionId?: number | null`；新增的会话汇总直接复用 `aggregateSummary(userId, { sessionId })`（无时间窗）。
- `llm-call.service.ts`：新增 `summaryForSession(userId, sessionId)`，返回 `LlmCallSummaryRow`（不查 byModel / byScene，避免额外开销；如需按模型拆分见决策点 2）。
- `llm-call.routes.ts`：新增 `GET /v1/llm-calls/me/session-summary`，`requireUserId`；`sessionId` 必填正整数（不合法直接 `PARAM_INVALID`）；只按 `user_id = 当前用户 AND session_id = ?` 聚合 → 天然不会读到他人调用行；不强制会话存在（会话被删时返回 0，语义稳定）。
- 无迁移：`(session_id, created_at)` 索引已在（`V113__llm_call.sql:27`）。

### 3.2 桌面端

- API：`fetchMyLlmCalls` 参数补 `sessionId?: number`；新增 `fetchMySessionUsageSummary(sessionId)`。
- `TaskInspector.vue`：主任务视图在 hero / 待办之后新增「本会话用量」折叠卡（沿用现有 `disclosure-card` 风格；仅当会话 id 存在且 `callCount > 0` 时显示；加载中显示骨架，失败静默不挡其它卡）。展示 `调用 N 次 · 总 Token X · 估算成本 ¥Y` 与「查看调用明细」按钮；点击 `window.dispatchEvent(new CustomEvent('open_usage_drawer', { detail: { tab: 'detail', sessionId } }))`。
- `UsageDrawer.vue`：`openRequest` 类型增 `sessionId?: number`；打开 detail Tab 时把 `sessionId` 透传给 `UsageDetailTab`（作为初始筛选，可在 chip 清除）。`UsageBell.vue` 同步透传事件 detail 的 `sessionId`。
- `UsageFilterBar.vue` / `UsageDetailTab.vue` / `types.ts`：`UsageFilters` 增 `sessionId`；筛选栏增加会话 chip（`仅看本会话 #1234` + 清除按钮）；`fetchMyLlmCalls` 调用带 `sessionId`；清空后恢复全量。
- 进入 / 切换会话时懒加载一次 summary；若调用尚未落库（刚创建的会话）则卡片不显示，下次进入自然出现。

## 4. 改动面（预估）

| 层 | 文件 | 改动 | 量级 |
|---|---|---|---|
| backend | `usage/llm-call.repository.ts` | `aggWhere` 支持 sessionId（其余聚合可直接复用） | ~15 行 |
| backend | `usage/llm-call.service.ts` | `summaryForSession` | ~20 行 |
| backend | `usage/llm-call.routes.ts` | 新只读端点 | ~25 行 |
| backend 测试 | `llm-call.repository.spec.ts` / `llm-call.routes.spec.ts` | 过滤 SQL、只统计本人、参数校验 | ~80 行 |
| desktop | `api/index.ts` | `fetchMyLlmCalls` 补 sessionId、`fetchMySessionUsageSummary` | ~15 行 |
| desktop | `components/task/TaskInspector.vue` | 「本会话用量」折叠卡 + 深链按钮 | ~80 行 |
| desktop | `components/usage/{UsageDrawer,UsageBell,UsageFilterBar,UsageDetailTab,types}` | sessionId 筛选、chip、事件透传 | ~80 行 |
| desktop 测试 | `UsageFilterBar.test.ts` / `UsageDetailTab.test.ts` / 新 inspector 测试 | 载荷带 sessionId、chip 清除、深链打开 | ~100 行 |
| 文档 | `skills/mao-cli/reference/{desktop,llm-call}.md`（如需）；实现时补 `changelog/unreleased/` | 指标口径说明 | 少量 |

不涉及数据库迁移、`shared/contracts` 必需变更（复用现有 `LlmCallSummaryRow` 类型）、admin、android。

## 5. 验收与测试

| 场景 | 期望 |
|---|---|
| 打开有 12 次调用的会话 | 检查器出现「本会话用量」卡：调用 12，tokens / 成本与明细按会话筛选后的合计一致；未配价调用的成本说明可见 |
| 点击「查看调用明细」 | 抽屉切到明细 Tab，列表只显示该会话的调用；筛选栏显示 `仅看本会话 #id` chip；清除后恢复全部 |
| 会话 0 次调用 / 加载失败 | 不显示卡片（或失败不影响其它分区），不出现错误横幅 |
| 修改场景 / 模型 / 结果筛选 | session 过滤保持；分页回第 1 页 |
| 直接打开用量抽屉（无 sessionId） | 与现状一致：无 chip、无筛选 |
| 非法 sessionId（0 / 非整数） | `PARAM_INVALID`；传入他人会话 id 时只返回当前用户自己的调用计数，不泄漏他人用量 |
| 回归 | 现有 `/llm-calls/me` 分页、summary / trends、预算、收件箱跳转、运行轨迹全部不变；`cd backend-ts && npm test` 与 `cd desktop && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 汇总与明细口径不一致（时间窗 / 取消态） | 汇总与明细都走同一 `user_id + session_id` 过滤、同一 `LlmCallSummaryRow` 聚合 SQL；验收做数字对账；未配价成本沿用现有说明 |
| 每次切换会话多一次请求 | 单行聚合走 `(session_id, created_at)` 索引、按 session_id 过滤；只查 totals（不查 byModel / byScene）；仅在有会话时懒加载，失败静默 |
| 深链带 sessionId 后用户忘记清筛选 | 筛选栏显式 chip + 清除按钮；从顶栏手动打开不带参数，行为不变 |
| 改 `open_usage_drawer` 影响既有预算跳转 | 事件 detail 仅新增可选字段；`UsageBell.test.ts` / `InboxDrawer.test.ts` 现有用例回归兜底 |
| 回退 | 纯读侧新增端点与 UI；回退只需移除卡片 / 筛选参数，不影响数据 |

## 7. 待决策点

1. **卡片位置**：主视图折叠卡 vs hero 卡内一行胶囊？建议折叠卡（信息量与现有分区一致、可收起），实现成本略高但更整齐。
2. **是否按模型拆分**（会话中间换过模型时）？建议首版只做合计 + 明细入口，避免增加聚合查询与 UI 复杂度。
3. **子代理 / 边路任务检查器是否同样显示**？建议同组件自然支持（有 sessionId 即可），不做额外区分。
4. **是否把 `sessionId` 过滤也加到「趋势」Tab**？建议不做：趋势是时间序列，会话筛选语义弱且要改的 Tab 多。
