# 用量明细按会话筛选与深链技术方案（桌面端）

> 状态：已实施并在 `feat/session-usage-filter` 分支自测通过（2026-12-22）；本文只做设计记录，实现见同分支改动
> 日期：2026-12-21
> 评审修订：2026-12-22（结论：整体可行。修正 §4.3 状态更新方式、§4.2 输入框回显初值、§1.1/§3.2 `queryOptInt` 口径 3 处缺陷；补充既有 tripwire 测试、测试桩、边界与验收 4 处遗漏。修订点在正文以「（评审修正）」/「（评审补充）」标注；完整清单见 §8）
> 基线：`main@318e2ff5`（本文行号均为 2026-12-21 在该提交实测；2026-12-22 在 `c3eb792b` 复核，`desktop/src/components/usage/`、`desktop/src/api/index.ts`、`backend-ts/src/usage/`、`backend-ts/src/common/request.ts` 自基线起无改动，行号仍有效）
> 来源提案：[2026-12-21-session-usage-visibility.md](../../proposals/2026-12/2026-12-21-session-usage-visibility.md)
> 范围：仅 `desktop/`。不涉及 `backend-ts`、`admin`、`android`、数据库迁移、`shared/contracts`。

**与提案的差异（均已由需求方拍板，以 §0 为准）**

1. 提案目标 2「检查器加『本会话用量』折叠卡」不做：不做卡片、不做懒加载 summary、不在检查器提供任何用量入口。
2. 提案目标 1「新增 `GET /v1/llm-calls/me/session-summary`」不做：没有消费方；后端零改动，复用现有 `GET /v1/llm-calls/me?sessionId=`。
3. 提案筛选栏的「仅看本会话 #id ×」chip 不做，改为筛选栏「会话 ID」可清除输入框；也不新增明细行筛选按钮。
4. 提案目标 5「成本口径显式」不新增任何展示：现有总览脚注、明细表列与费用计算全部不变。
5. 深链协议保留并扩展：`open_usage_drawer` / `UsageDrawer.openRequest` 支持 `sessionId`；带 `sessionId` 时隐含打开明细 Tab，覆盖式只保留会话筛选。
6. 明细保持现状「不限时间」，不跟随抽屉顶部统计周期；会话筛选也不叠加时间窗。

## 0. 决策记录（2026-12-21 与需求方逐条确认）

| # | 决策点 | 定稿 | 影响与说明 |
|---|--------|------|------------|
| D1 | 本期范围 | 只做桌面端「用量明细按会话筛选 + 深链协议」 | 不做检查器折叠卡、不做后端 `session-summary` 接口、不做成本新展示；除筛选栏输入框外不新增任何入口 |
| D2 | 筛选入口 | 明细筛选栏增加「会话 ID」输入框 | 不做明细行快捷筛选按钮，不做检查器入口；现有会话号点击跳任务不变 |
| D3 | 呈现与清除 | 只放一个可清除的「会话 ID」输入框，不另做 chip | 输入框即筛选状态回显；清空输入或点清除图标恢复全量 |
| D4 | 输入校验与生效 | 只接受正整数；空值 = 不筛选；失焦 / 回车 / 点「查询」生效；非法值提示「请输入正整数会话 ID」，不改变当前已生效筛选，输入框回显当前生效值 | 避免每敲一位就发请求；非法值绝不发给后端（后端会把非数字静默当未传） |
| D5 | 深链语义 | 事件 detail 中的正整数 `sessionId` 隐含打开明细 Tab（`tab` 缺失或为其它 Tab 都以明细为准）；打开后覆盖式清空场景 / 模型 / 结果筛选、只留该会话并回第 1 页 | 保证看到该会话（不与其它筛选叠加）的明细；重复派发由 nonce 触发再次应用 |
| D6 | 再次打开抽屉 | 顶栏手动打开（不带 `sessionId`）不清空上次的会话筛选 | 与场景 / 模型 / 结果筛选的保留行为一致；输入框里能直接看到并清除 |
| D7 | 作用范围 | 会话筛选只影响明细 Tab | 总览 / 趋势 / 预算的统计窗口与口径完全不变 |
| D8 | 时间范围 | 明细保持不限时间（不传 `startDate` / `endDate`），不跟随顶部统计周期；会话筛选也不叠加时间窗 | 不改变明细现有时间口径；顶部周期仍只作用于总览 / 趋势 |
| D9 | 后端 | 零改动 | 复用 `GET /v1/llm-calls/me?sessionId=`，按 JWT 当前用户 + `session_id` 过滤，不泄漏他人用量 |
| D10 | 既有行为 | 重置按钮清空全部筛选（含会话）；刷新按钮保持当前页与筛选；明细行会话号点击仍跳任务 | 不改变分页、刷新、跳转、费用展示 |
| D11 | 筛选状态更新方式（评审补充） | 明细 `filters` 保持 `reactive` 单实例，模板改为 `:model-value` + `@update:model-value="applyFilters"`，把子组件 emit 的新对象 `Object.assign` 合并回同一实例；不用 `v-model` 直接整体换代 | `v-model` + `const reactive` 会被编译器改写成 `setup-let`，emit 的新对象是**普通对象**，此后 `Object.assign(filters, …)` 不再触发子组件 watch 与重渲染（已用最小用例在 desktop vitest 实测：watch 触发 0 次）。原地合并同时消掉构建期 `v-model cannot update a const reactive binding` 警告 |
| D12 | 输入归一化（评审补充） | 除去首尾空格外，全角数字按半角处理、前导零去掉（`０４２` / `042` → 42）；归一化后不是正整数才提示 | 中文输入法下表数字默认全角，直接拒收会让用户以为功能坏了；归一化只在前端做，不改变「非法值绝不发给后端」的约束 |

## 1. 需求背景

### 1.1 现状证据（2026-12-21 核对代码）

| 项 | 现状 | 位置 |
|---|---|---|
| 明细筛选只有场景 / 模型 / 结果 | `UsageFilters` 无会话字段；筛选栏只有三个下拉 | `desktop/src/components/usage/types.ts:2-11`、`UsageFilterBar.vue:1-31` |
| 明细请求不带会话 | `fetchRecords` 只传 `scene` / `modelId` / `success` / `cancelled`；`fetchMyLlmCalls` 类型也未声明 `sessionId` | `UsageDetailTab.vue:72-79`、`desktop/src/api/index.ts:991-1001` |
| 后端用户明细已支持会话过滤 | `/v1/llm-calls/me` 读 `queryOptInt(request, 'sessionId')`，经 `listForUser` 强制注入 `userId` 后查库 | `backend-ts/src/usage/llm-call.routes.ts:100-118`（`:108`）、`llm-call.service.ts:347-354` |
| 仓储已按用户 + 会话过滤 | `where` 同时拼 `user_id = ?` 与 `session_id = ?` | `backend-ts/src/usage/llm-call.repository.ts:214-228` |
| 索引已有 | `(session_id, created_at)` 自 V113 起存在，无迁移需求 | `backend-ts/db/migration/V113__llm_call.sql:27` |
| 非法会话参数不会被后端拒绝，反而被静默改写 | `queryOptInt` = `Math.trunc(Number(raw))`：非数字（`abc`）返回 `undefined`（等于没传，列表变全量）；小数被截断（`1.5` → **1**，会查到另一个会话的记录）；`0` 与负数原样透传（`0` 命中 `session_id = 0`，返回空列表） | `backend-ts/src/common/request.ts:49-57`（函数体内 `Math.trunc(Number(raw))`，注释亦写明「浮点按整数部分取整」「符号保持原样」） |
| 明细不受顶部统计周期影响 | `UsageDrawer` 只给趋势 Tab 传 `range` / `dateRange`，明细只有 `refreshKey` | `UsageDrawer.vue:46-63`、`UsageDetailTab.vue:37-40` |
| 跨组件打开协议只带 Tab | `open_usage_drawer` 的 detail 只有 `{ tab }`，`openRequest` 为 `{ tab, nonce }`，抽屉只据此切 Tab | `UsageBell.vue:13-24`、`UsageDrawer.vue:80-86`、`:132-135` |
| 既有派发方 | 收件箱预算提醒 / 对话区预算横幅派发 `{ tab: 'budget' }`；顶栏与摘要「查看用量」不带 detail | `InboxDrawer.vue:105`、`ChatPanel.vue:663`、`TopNav.vue:332`、`InboxDrawer.vue:153` |
| 会话号点击跳任务 | 明细表会话列点击 `#id` 派发 `go-session`，关闭抽屉并跳转 `/tasks/:id` | `UsageRecordTable.vue:41-48`、`UsageDetailTab.vue:99-102` |

### 1.2 为什么做

个人用量抽屉已能看总账、趋势与逐条明细，明细行也显示会话号，但用户仍无法只看某个会话的调用：后端 `GET /v1/llm-calls/me` 从一开始就支持 `sessionId`，前端却没有接出来；同时其他组件也无法带会话条件打开用量明细。本方案作为纯读侧的前端增量，补齐两件事：

1. 用户在用量明细筛选栏输入会话 ID 即可只看该会话的调用，清空即恢复全量；
2. 任何组件都可以通过既有 `open_usage_drawer` 事件或 `UsageDrawer.openRequest` 带 `sessionId`，直接打开「仅看该会话」的明细 Tab。

提案原先依赖的检查器「本会话用量」折叠卡与后端会话汇总接口本期不做，相关入口与展示随之下沉为筛选栏输入框与深链协议，不改变任何写入、成本计算与预算判定。

## 2. 需求描述

### 2.1 要做的

| # | 内容 | 对应提案 |
|---|---|---|
| P1 | `UsageFilters` 增加 `sessionId: number \| undefined`，`EMPTY_USAGE_FILTERS` 同步；`fetchMyLlmCalls` 参数声明补 `sessionId?: number`；`UsageDetailTab.fetchRecords` 把 `filters.sessionId` 传给接口 | 提案目标 3 |
| P2 | `UsageFilterBar` 在「结果」后新增「会话」输入框（可清除，placeholder「会话 ID」）；只接受正整数（先做全角转半角、去前导零、去首尾空格归一化）；空值清筛选，失焦 / 回车 / 点「查询」生效；非法值 `ElMessage.warning('请输入正整数会话 ID')` 且不改变已生效筛选并回显；重置按钮一并清空会话筛选；输入框初值与父组件值变化（深链 / 重置）都同步回显 | 提案目标 3（chip 改为输入框） |
| P3 | `open_usage_drawer` 事件 detail 与 `UsageDrawer.openRequest` 支持 `sessionId?: number`；`UsageBell` 收到合法正整数 `sessionId` 时强制 `tab: 'detail'` 并原样带入；非法 / 缺省 `sessionId` 保持现有行为 | 提案目标 4 |
| P4 | `UsageDrawer` 将 `sessionId` 连同 nonce 透传给 `UsageDetailTab`（`sessionRequest: { sessionId, nonce }`）；明细无论首次挂载还是已挂载，收到请求都以「仅该会话」覆盖全部筛选（清空场景 / 模型 / 结果）、回第 1 页并重查；筛选状态一律**原地合并**（D11），不整体换代 | 提案目标 4 |
| P5 | 单测与文档：筛选栏校验 / 归一化 / 清除 / 重置、明细载荷与深链重置、事件透传、抽屉 Tab / prop 透传；同步更新既有源码 tripwire（`budget-block-banner.test.ts`）；更新 `skills/mao-cli/reference/desktop.md` 与 `changelog/unreleased/` 碎片 | 工程交付 |

### 2.2 明确不做

- 不做检查器「本会话用量」折叠卡，不做任何检查器 UI、懒加载 summary 或「查看调用明细」按钮。
- 不新增后端 `GET /v1/llm-calls/me/session-summary`，不做会话级聚合查询、按模型拆分、成功率 / 成本卡片；不改 `llm-call.routes.ts`、`llm-call.service.ts`、`llm-call.repository.ts`。
- 不做数据库迁移、不改 `shared/contracts`、不改 admin 与 android。
- 不做筛选栏「仅看本会话 #id ×」chip；不做明细行「只看此会话」按钮；不改变明细行点击会话号跳任务的行为。
- 不改成本计算、成本快照、预算判定与预算接口；不新增任何成本 / 汇总展示位。
- 不做总览 / 趋势 / 预算 Tab 的会话过滤；不改顶部统计周期语义；明细不跟随顶部周期，不新增 `startDate` / `endDate` 传参。
- 不改运行轨迹面板、收件箱、对话区预算横幅、顶栏入口的既有行为；不改 `UsageRecordTable`、`UsageOverviewTab`、`UsageTrendTab`、`UsageBudgetTab`、`PeriodPicker`、`usage-range.ts`。
- 不做 URL / 路由 query 同步、不做导出、不做会话间对比、不做会话级预算 / 拦截。
- 不新增 Playwright E2E 用例；验证走 desktop 既有 Vitest 单测、`npm run build` 与手动验收。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| 明细输入会话 ID `123` 后失焦 / 回车 | 发出一次 `update:modelValue`（`sessionId: 123`）与一次查询；`/v1/llm-calls/me` 请求带 `sessionId=123`；列表只显示该会话的调用，`total` 与后端一致；页码回第 1 页 |
| 输入框输入非正整数（`0`、`-3`、`1.5`、`abc`）后失焦 / 回车 | 弹出「请输入正整数会话 ID」；不改变当前已生效筛选、不发查询；输入框回显当前生效值（未设置时为空） |
| 输入框只有空格（`'   '`）后失焦 / 回车 | trim 后为空，按「清空会话筛选」处理：`sessionId` 变 `undefined` 并重查，**不弹提示**（与 D4「空值 = 不筛选」一致） |
| 输入全角数字 `０４２` 或带前导零 `042` 后失焦 / 回车 | 归一化为 `42` 生效，输入框回显 `42`，不弹提示 |
| 输入框清空或点清除图标 | `sessionId` 变为 `undefined` 并重查；列表恢复全量；若原本就为空则不产生多余更新 |
| 修改场景 / 模型 / 结果筛选 | 会话筛选保持；筛选栏输入框仍显示该会话 ID；改条件回第 1 页 |
| 点「查询」且输入框有未提交的合法值 | 先应用该会话 ID，再只发一次查询；有未提交的非法值时提示并回显，按当前已生效筛选查询 |
| 点「重置」 | 场景 / 模型 / 结果 / 会话全部清空，输入框清空，回第 1 页重查；顶部统计周期不变 |
| 深链 `open_usage_drawer` detail 为 `{ tab: 'detail', sessionId: 42 }`、只 `{ sessionId: 42 }` 或 `{ tab: 'budget', sessionId: 42 }` | 均打开抽屉并切到明细 Tab；场景 / 模型 / 结果清空，只保留会话筛选 42，输入框显示 `42`，回第 1 页重查；顶部统计周期不变 |
| 已在明细第 3 页并改了其它筛选，再次带同一会话 ID 深链 | nonce 变化触发再次应用：清空其它筛选、回第 1 页、重查该会话 |
| 先在下拉里改过场景 / 模型 / 结果，再带会话 ID 深链（评审补充） | 三个下拉**都能正确回显为空**、会话输入框显示该 ID（验证 D11 原地合并：整代换对象会让子组件 watch 与 computed 失效，见 §4.3） |
| 明细 Tab 已挂载但抽屉已关闭时收到深链（评审补充） | 抽屉打开时已处于明细 Tab 且筛选为「仅该会话」；期间会多一次后台查询（不影响正确性，见 §4.6） |
| 深链 `sessionId` 非法（`0` / `-1` / `1.5` / 字符串）且带 `tab: 'budget'` | 忽略 `sessionId`，按原 `tab: 'budget'` 行为切到预算 Tab；只带非法 `sessionId` 不带 `tab` 时只开抽屉，不改 Tab 与筛选 |
| 顶栏手动打开（不带 `sessionId`） | 首次打开无会话筛选；若之前已设过会话筛选，则像其它筛选一样保留并回显，可手动清除 |
| 直接打开带会话筛选的明细后切到总览 / 趋势 / 预算 | 其它 Tab 的数据与统计周期不受影响；切回明细时筛选保留 |
| 输入他人会话 ID / 不存在的会话 ID | 列表为空（后端按当前用户 `user_id` + `session_id` 过滤），不报错、不泄漏他人调用 |
| 刷新按钮 | 保持当前页码与会话筛选重查 |
| 回归 | 既有明细分页 / 跳任务、抽屉总览 / 趋势 / 预算、预算提醒跳转、顶栏打开、`UsageBell` 既有事件用例全部不变（唯一例外：`budget-block-banner.test.ts` 对 `UsageBell.vue` 的源码 tripwire 随改写同批更新语义断言，见 §4.5）；`cd desktop && npm run test:unit` 与 `cd desktop && npm run build` 通过 |

## 3. 技术选型

### 3.1 方案对比

| 方案 | 做法 | 结论 | 原因 |
|---|---|---|---|
| A. 只做 chip + 深链（提案原案） | 筛选栏只显示只读 chip，由卡片按钮派发 | 不做 | 检查器卡片移除后没有任何派发入口，用户无法主动筛选 |
| B. 明细行加「只看此会话」按钮 | 会话列旁加筛选图标 | 不做 | 改变会话列现有交互密度，且与点击 `#id` 跳任务的语义容易混淆 |
| C. 筛选栏会话 ID 输入框（选定） | 在场景 / 模型 / 结果后加可清除输入框，深链同样落到该输入框 | **采用** | 用户可直接输入、直接清除；不依赖特定入口；深链与手动筛选共用同一状态 |
| D. 新增后端 `session-summary` 接口 | 复用聚合 SQL 返回会话汇总 | 不做 | 卡片取消后无消费方；明细列表现有接口已满足筛选需求 |
| E. 明细跟随顶部统计周期 | 把 `range` / `dateRange` 换算成起止日传给明细 | 不做 | 会丢掉明细现有「不限时间」能力（已确认保持现状） |

### 3.2 关键技术选型

- **纯桌面端改动，后端零改动**：`GET /v1/llm-calls/me` 已读取 `sessionId`，并由 `listForUser` 强制注入 JWT 的 `userId`；仓储同时过滤 `user_id` 与 `session_id`，走既有索引，不需要新端点或迁移。
- **会话筛选与其它筛选同源**：`sessionId` 放进 `UsageFilters`，与 `scene` / `modelId` / `success` / `cancelled` 一起随 `update:modelValue` 对象整体更新、随 `search` 事件触发查询；分页回第 1 页继续走既有 `handleSearch`。
- **输入文本是受控本地态**：`UsageFilterBar` 内部保存输入框字符串，随 `props.modelValue.sessionId` 同步；提交时统一校验并转成正整数或 `undefined`，只把合法值写入 `UsageFilters`。
- **校验必须在桌面端完成**：`queryOptInt` 不拒绝任何输入——非数字静默当成未传（意外返回全量列表）、小数按 `Math.trunc` 截断（`1.5` 变成 1，查到别的会话）、`0` 与负数原样透传；桌面端绝不把原始输入直接拼进请求，统一收口到 `session-id.ts` 的校验函数，筛选栏与事件入口共用同一规则。
- **筛选状态原地合并，不做整代换（评审补充）**：`UsageDetailTab` 的 `filters` 必须始终是同一个 `reactive` 代理，模板用 `:model-value` + `@update:model-value="applyFilters"`（`Object.assign` 合并），不用 `v-model`。理由：`<script setup>` 里 `v-model="filters"` 绑 `const reactive` 会被编译器改写成 `setup-let` 并输出警告，emit 出来的新对象是**普通对象**，之后 `Object.assign(filters, …)` 既不触发子组件 `watch`，也让子组件 `computed` 失去依赖（实测边界见 §4.3）。
- **深链协议只做向后兼容扩展**：`open_usage_drawer` 的 detail 与 `openRequest` 只增加缺省字段 `sessionId`；nonce 自增语义保留，保证连续两次相同会话 ID 也能触发；`sessionId` 隐含明细 Tab 的归一化放在 `UsageBell` 入口，`UsageDrawer` 只消费归一化结果。
- **明细重置用独立请求 prop**：`UsageDrawer` 把带 nonce 的 `sessionRequest` 传给 `UsageDetailTab`，不把 `openRequest.tab` 语义耦合进明细；子组件首次挂载读初值、已挂载后 watch 变化，两种情况都只触发一次查询。
- **测试沿用既有设施**：desktop 无组件测试库，继续用 `UsageFilterBar.test.ts` / `UsageDetailTab.test.ts` / `UsageBell.test.ts` 的无 DOM renderer + SFC 编译套路；新增 `UsageDrawer.test.ts` 验证 openRequest 到 Tab 与 `sessionRequest` 的透传，新增 `session-id.test.ts` 直测校验函数。不引入新依赖。

## 4. 详细设计

### 4.1 类型、API 与校验工具

**`desktop/src/components/usage/types.ts`**

```ts
/** 明细筛选（场景 / 模型 / 结果 / 会话），抽屉明细 Tab 使用。 */
export interface UsageFilters {
  scene: string
  modelId: number | undefined
  success: boolean | undefined
  cancelled: boolean | undefined
  sessionId: number | undefined
}

export const EMPTY_USAGE_FILTERS: UsageFilters = {
  scene: '',
  modelId: undefined,
  success: undefined,
  cancelled: undefined,
  sessionId: undefined,
}
```

**`desktop/src/api/index.ts`（`fetchMyLlmCalls`）**

- 参数类型新增 `sessionId?: number`；注释更新为「场景 / 模型 / 成败 / 会话筛选，后端 `/v1/llm-calls/me` 均已支持」。
- 不新增 API 函数；`sessionId` 为 `undefined` 时随 axios params 自动缺省，不传该 query 参数。

**`desktop/src/components/usage/session-id.ts`（新增，纯函数）**

```ts
/**
 * 解析输入框文本：先全角数字转半角、去首尾空格与前导零，再要求结果是十进制正安全整数。
 * 返回 null = 「归一化后不是正整数」，由调用方提示；空串（trim 后为空）由调用方按清空处理。
 */
export function parseSessionIdInput(raw: string): number | null {
  const normalized = raw
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim()
    .replace(/^0+(?=\d)/, '')
  if (!/^[1-9]\d*$/.test(normalized)) return null
  const n = Number(normalized)
  return Number.isSafeInteger(n) ? n : null
}

/** 深链事件的 sessionId 边界校验：必须是正的安全整数（number）。 */
export function isPositiveSessionId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
```

规则：`0`（含 `00`、全角 `０`）、负数、小数、科学计数法、含空白 / 字母、超过安全整数范围的输入一律非法；`' 12 '`、`'042'`、`'０４２'` 归一化后都按 `12` / `42` 接受；`UsageFilterBar` 负责空串分支（trim 后为空 → 清空筛选，不提示），`UsageBell` 只用 `isPositiveSessionId` 校验事件 detail（字符串形式的 `sessionId` 不接受）。全角归一化只在前端做，不放进共享校验或后端。

### 4.2 `UsageFilterBar.vue`

**模板**：在「结果」表单项之后、「查询 / 重置」按钮之前新增：

```html
<el-form-item label="会话">
  <el-input
    v-model="sessionText"
    clearable
    placeholder="会话 ID"
    style="width: 120px"
    @change="handleSessionChange"
    @keyup.enter="handleSessionChange"
    @clear="handleSessionClear"
  />
</el-form-item>
```

**状态与同步**

- 新增 `sessionText = ref(props.modelValue.sessionId != null ? String(props.modelValue.sessionId) : '')`；`watch(() => props.modelValue.sessionId, (id) => { sessionText.value = id != null ? String(id) : '' })`（不带 `immediate`，初值已在上行给出）。**初值必须从 props 取（评审修正）**：深链首次打开时明细以「仅该会话」挂载、筛选栏同时挂载，watch 不带 `immediate` 又不会因挂载触发，只写 `ref('')` 会让输入框空着却已在按会话过滤。深链后续重置、`handleReset`、父组件清筛选仍靠 watch 同步。
- 既有 `patch(next)` 保持「update + search」语义，用于三个下拉；会话输入另走带校验的提交函数，避免非法值进入 `UsageFilters`。
- 提交流程（`applySessionInput`）第 1 步对空串的判断要用 `raw.trim() === ''`（即 `'   '` 视为清空，与 §2.3 一致）。

**提交与事件**

```ts
function applySessionInput(triggerSearch: boolean): boolean
```

1. `raw = sessionText.value.trim()`；
2. `raw === ''` → `next = undefined`；否则 `next = parseSessionIdInput(raw)`；
3. `raw !== '' && next == null` → `ElMessage.warning('请输入正整数会话 ID')`，把 `sessionText` 回显为当前 `props.modelValue.sessionId`（无则空串），返回 `false`，不 emit、不查询；
4. `next === props.modelValue.sessionId` → 把 `sessionText` 归一化为当前值（例如 `' 42 '` → `'42'`），返回 `false`，不重复查询；
5. 否则 `emit('update:modelValue', { ...props.modelValue, sessionId: next })`；`triggerSearch` 为真时再 `emit('search')`，返回 `true`。

事件接线：

- `@change`（失焦 / 回车提交）与 `@keyup.enter`：调用 `applySessionInput(true)`。两者可能同时触发时，第二次因第 4 步判定「值未变」而不再查询，保证一次提交最多一次查询。
- `@clear`：若当前 `props.modelValue.sessionId != null`，走 `patch({ sessionId: undefined })` 清筛选并查询；若原本已是空，则只保持 `sessionText = ''`，不产生多余查询。Element Plus 清除后再触发的 `@change` 同样会被第 4 步拦截。
- 「查询」按钮：改为 `handleQuery()`——先 `applySessionInput(false)`（只把合法且变化了的输入写入 `UsageFilters`），再 `emit('search')` 一次。非法输入时先提示并回显，再按当前已生效的筛选查询。其它下拉的「改即查」行为不变。
- `handleReset()`：`emit('update:modelValue', { ...EMPTY_USAGE_FILTERS })`，`sessionText = ''`，`emit('search')`。
- 导入 `ElMessage`（`element-plus`）；测试中按既有 `InboxDrawer.test.ts` 方式 mock `ElMessage.warning` 或直接桩掉 `element-plus` 的该导出。

布局：`el-form :inline="true"` 会自动换行；120px 宽度与「场景」下拉一致，不新增响应式样式。

### 4.3 `UsageDetailTab.vue`

**props**：在现有 `refreshKey?: number` 之外新增：

```ts
/** 深链打开请求：每次 nonce 变化都重新应用覆盖式会话筛选并重查。 */
sessionRequest?: { sessionId: number; nonce: number } | null
```

**筛选状态更新方式（评审修正，D11）**：`filters` 保持单个 `reactive` 实例，模板由 `v-model` 改为显式绑定：

```html
<UsageFilterBar :model-value="filters" @update:model-value="applyFilters" @search="handleSearch" />
```

```ts
function applyFilters(next: UsageFilters) {
  // 原地合并：filters 始终是同一个 reactive 代理，子组件 props 恒等、属性变化可被追踪
  Object.assign(filters, next)
}
```

原因（已用最小用例在 `desktop` vitest 实测）：`<script setup>` 中 `v-model="filters"` 绑 `const reactive` 会被 `@vue/compiler-sfc` 改写成 `setup-let` 并打印 `v-model cannot update a const reactive binding` 警告；子组件 emit 的是 `{ ...props.modelValue, ...next }` 新对象，经 `v-model` 直接赋给该绑定后 `filters` 变成**普通对象**。此后：

1. 子组件 `watch(() => props.modelValue.sessionId)` 失去依赖 → 深链覆盖筛选时输入框与三个下拉都不回显（实测 watch 触发 0 次）；
2. 子组件 `computed`（场景 / 模型 / 结果下拉）也失去依赖 → 显示与实际筛选不一致。

改为原地合并后同一用例通过（子组件 session watch 触发、scene watch 依次收到 `'chat'` → `''`）。附带收益：构建日志不再出现上述 `v-model` 警告。`UsageFilterBar` 内部的 `patch()` 仍然 emit 新对象（不需要改），由本组件合并回同一实例。

**初始状态**：若挂载时已带 `sessionRequest.sessionId`（抽屉未打开时事件先到达、明细 Tab 首次渲染），`filters` 初始化为 `{ ...EMPTY_USAGE_FILTERS, sessionId }`；否则与现状一致用 `EMPTY_USAGE_FILTERS`。这样首次 `onMounted(fetchRecords)` 只发一次带 `sessionId` 的请求。

**响应后续请求**：

```ts
watch(() => props.sessionRequest, (req) => {
  if (!req) return
  applyFilters({ ...EMPTY_USAGE_FILTERS, sessionId: req.sessionId })
  currentPage.value = 1
  void fetchRecords()
})
```

- watch 不带 `immediate`，避免首次挂载重复请求；`UsageDrawer` 每次收到带 `sessionId` 的 `openRequest` 都会生成新对象（nonce 自增），同会话重复深链也会触发。
- 覆盖式语义：`applyFilters` 把 `scene` / `modelId` / `success` / `cancelled` 恢复为空，只保留 `sessionId`；`UsageFilterBar` 通过 `modelValue.sessionId` 的 watch 同步更新输入框（依赖 D11 的原地合并，整代换会让该 watch 不触发）。
- 请求载荷：`fetchRecords` 的 `fetchMyLlmCalls({...})` 增加 `sessionId: filters.sessionId`。不新增 `startDate` / `endDate`，保持不限时间。
- 既有 `handleSearch`（筛选变化回第 1 页）、`handleSizeChange`、`refreshKey`（保持当前页重查）、`fetchSeq`（丢弃过期响应）、`goSession`（关闭抽屉并跳 `/tasks/:id`）全部不变。

### 4.4 `UsageDrawer.vue`

- `openRequest` prop 类型扩展为 `{ tab: UsageTab; nonce: number; sessionId?: number } | null`；注释补充 `sessionId` 语义。
- 新增 `const sessionRequest = ref<{ sessionId: number; nonce: number } | null>(null)`。
- 既有 watch 扩展：

```ts
watch(() => props.openRequest, (req) => {
  if (req?.tab) activeTab.value = req.tab
  if (req?.sessionId != null) {
    sessionRequest.value = { sessionId: req.sessionId, nonce: req.nonce }
  }
})
```

- 模板中 `<UsageDetailTab :refresh-key="refreshKey" :session-request="sessionRequest" @close="visible = false" />`。
- 没有 `sessionId` 的 `openRequest`（预算提醒等）只切 Tab，不改 `sessionRequest`；顶栏手动打开不改 `openRequest`，因此也不清空明细里已保留的会话筛选（D6）。
- `range` / `dateRange` / `fetchSummary` / 趋势 / 预算逻辑不动；明细仍不接收统计周期。

### 4.5 `UsageBell.vue`

- `openRequest` 类型扩展为 `{ tab: UsageTab; nonce: number; sessionId?: number } | null`。
- 事件处理改为：

```ts
interface OpenUsageDrawerDetail { tab?: UsageTab; sessionId?: number }

function handleOpenUsageDrawer(e: Event) {
  drawerVisible.value = true
  const detail = (e as CustomEvent<OpenUsageDrawerDetail>).detail
  if (isPositiveSessionId(detail?.sessionId)) {
    openRequest.value = { tab: 'detail', nonce: ++openNonce, sessionId: detail.sessionId }
    return
  }
  const tab = detail?.tab
  if (tab) openRequest.value = { tab, nonce: ++openNonce }
}
```

- 合法 `sessionId` 优先于 detail 里的 `tab`：无论 `tab` 缺失还是写成 `budget` 等其它值，一律打开明细 Tab（D5）。
- `sessionId` 缺省或非法时逐字节保持现行为：有 `tab` 则切 Tab，无 `tab` 则只开抽屉、不更新 `openRequest`。
- `TopNav.vue` / `InboxDrawer.vue` / `ChatPanel.vue` 的既有派发不改；`UsageBell.test.ts` 现有用例继续兜底。
- **既有源码 tripwire 必须同步更新（评审补充遗漏）**：`desktop/src/components/chat/budget-block-banner.test.ts` 用字面串断言 `UsageBell.vue` 含 `(e as CustomEvent<{ tab?: UsageTab }>).detail?.tab`。上面的改写不再出现该表达式，该用例会直接红。改成守住同一契约的新断言：`expect(usageBell).toContain('isPositiveSessionId(detail?.sessionId)')` 且 `expect(usageBell).toContain('if (tab)')`（即「有 tab 才切 Tab、sessionId 优先归一化」两条语义仍在）。不改这条 tripwire 就会让 §6.4「既有用例全部通过」失真。

### 4.6 边界与口径

| 场景 | 处理 |
|---|---|
| 深链到达时抽屉关闭、明细 Tab 尚未挂载 | `UsageBell` 先写入 `openRequest`；`UsageDrawer` 的 watch 设置 `activeTab = 'detail'` 与 `sessionRequest`；明细挂载时直接以 `sessionRequest.sessionId` 初始化筛选并拉取一次 |
| 深链到达时抽屉已打开、明细已挂载 | `UsageDetailTab` 的 `sessionRequest` watch 触发：覆盖筛选、回第 1 页、重查；请求序号机制丢弃旧响应 |
| 同一会话 ID 连续两次深链 | 每次 `nonce` 自增且 `sessionRequest` 为新对象，watch 必触发；即使上次已在该会话，也会重置其它筛选与页码 |
| 非法 / 缺省 `sessionId` | 输入框路径不可能产生（校验拦截）；事件路径忽略非法值，仅按 `tab` 走既有逻辑 |
| 他人会话 / 已删除会话 ID | 后端以 JWT `userId` + `session_id` 过滤，返回 0 条；前端沿用「暂无调用记录」空态，不报错 |
| 会话筛选与其它筛选组合 | 全部以 `UsageFilters` 一起下发；任一下拉变化保留 `sessionId`，改条件回第 1 页 |
| 筛选持久化 | 与其它筛选一致：关闭抽屉、顶栏重开、切 Tab 均保留，直到清除或重置；切入深链时按 D5 覆盖 |
| 统计周期 | 顶部周期只影响总览 / 趋势；明细请求不带日期参数，切换周期不触发明细重拉（现状不变） |
| 窄屏 | 筛选栏表单项按 `el-form` 既有规则换行，输入框固定 120px，不做额外布局改造 |
| 抽屉关闭但明细 Tab 仍挂载时收到深链（评审补充） | `sessionRequest` watch 照常生效并**在后台发一次查询**；打开抽屉即看到「仅该会话」结果。可接受：不额外加 visible 判断，避免把「打开时才有数据」的时序复杂度引进来 |
| 输入框失焦顺带点到下拉（评审补充） | 先由 `@change` 提交会话（1 次查询），再由下拉 `patch` 提交场景（1 次查询）；两次请求幂等，最终筛选 = 会话 + 新场景，不视为缺陷 |
| 输入框初值（评审补充） | `sessionText` 用 `props.modelValue.sessionId` 初始化，深链首挂载即显示该 ID；后续由 watch 同步 |

## 5. 实现步骤

### 阶段一：类型、API 与校验工具（约 0.15 人日）

1. `desktop/src/components/usage/types.ts`：`UsageFilters` 增加 `sessionId`，`EMPTY_USAGE_FILTERS` 补 `sessionId: undefined`（§4.1）。
2. `desktop/src/api/index.ts`：`fetchMyLlmCalls` 参数补 `sessionId?: number`，更新注释（§4.1）。
3. 新增 `desktop/src/components/usage/session-id.ts`：`parseSessionIdInput`、`isPositiveSessionId`（§4.1）。
4. 新增 `desktop/src/components/usage/session-id.test.ts`：合法正整数、前后空白、全角数字（`０４２`）、前导零（`042`）、`0` / `00` / `-0` / 负数 / 小数 / 非数字 / 空串 / 超安全整数、事件侧非 number 值与负数。

### 阶段二：筛选栏会话输入框（约 0.2 人日）

5. `desktop/src/components/usage/UsageFilterBar.vue`：
   - 模板新增「会话」`el-input`（可清除，placeholder「会话 ID」，120px）；
   - `sessionText` **用 `props.modelValue.sessionId` 初始化**，并由 watch 持续同步（§4.2）；
   - `applySessionInput`（空串先分支、归一化后校验）、`handleSessionChange`、`handleSessionClear`、`handleQuery`；重置同步清空（§4.2）。
6. 扩充 `desktop/src/components/usage/UsageFilterBar.test.ts`：
   - **测试设施（评审补充遗漏）**：现有 harness 的 `patchProp` 只收集 `onClick`，且没有 `ElInput` 替身。需新增 `ElInput` stub（`modelValue` prop、可编程设置文本、回放 `update:modelValue` / `change` / `keyup.enter` / `clear`），并把 `patchProp` 的事件收集放宽到 `/^on[A-Z]/`（`UsageDetailTab.test.ts` 已是这个写法）；`element-plus` 按 `InboxDrawer.test.ts` 的方式 `vi.mock` 只保留 `ElMessage.warning`（组件只从该包导入 `ElMessage`）；
   - 输入合法会话 ID 失焦 / 回车 → `update` 带 `sessionId` 且只触发一次 `search`；
   - 连续 `@change` + `@keyup.enter` 不重复查询；
   - 非法输入 → 提示 `ElMessage.warning`、无 update / search、输入框回显当前生效值；
   - 纯空格 → 按清空处理（`sessionId: undefined` + 查询，不提示）；
   - 全角 `０４２` / 前导零 `042` → 归一化为 42 并回显 `42`；
   - 清除图标 / 空串 → `sessionId: undefined` 并查询；原本为空时不产生多余查询；
   - 点「查询」带未提交合法值 → 先 update 再只查询一次；带非法值 → 提示后按旧筛选查询；
   - 重置 → 提交空筛选（含 `sessionId: undefined`）并查询；
   - 父组件将 `sessionId` 由外部改值（模拟深链 / 重置）→ 输入框同步回显；**挂载时父组件已有 `sessionId`（深链首挂载）→ 输入框首屏即显示**。

### 阶段三：明细 Tab、抽屉与深链（约 0.25 人日）

7. `desktop/src/components/usage/UsageDetailTab.vue`：
   - props 新增 `sessionRequest?: { sessionId: number; nonce: number } | null`；
   - 模板 `v-model="filters"` 改为 `:model-value="filters"` + `@update:model-value="applyFilters"`，`applyFilters` 原地 `Object.assign`（§4.3，D11）；
   - 初始 `filters` 消费 `sessionRequest.sessionId`；
   - watch `sessionRequest`：`applyFilters` 覆盖为空筛选 + 该会话、回第 1 页、`fetchRecords`；
   - `fetchRecords` 载荷补 `sessionId`（§4.3）。
8. `desktop/src/components/usage/UsageDrawer.vue`：`openRequest` 类型扩展；新增 `sessionRequest` ref；watch 同步 Tab 与 `sessionRequest`；模板透传给 `UsageDetailTab`（§4.4）。
9. `desktop/src/components/usage/UsageBell.vue`：`openRequest` 类型扩展；事件处理按 `isPositiveSessionId` 归一化 `tab: 'detail'` + `sessionId`（§4.5）。
10. 扩充 `desktop/src/components/usage/UsageDetailTab.test.ts`：
    - **测试设施（评审补充遗漏）**：`mount()` 需支持传入 `sessionRequest`（当前只传 `refreshKey`），并暴露改写它以模拟「已挂载后深链」；`FilterBarStub` 需能 emit `update:modelValue`（模拟下拉改值），用来覆盖 D11；
    - 挂载时带 `sessionRequest` → 首次请求即带 `sessionId`；
    - 无 `sessionRequest` → 首屏请求与现状一致（不带 `sessionId` 字段或为 `undefined`；`toEqual` 会忽略 `undefined`，既有断言无需改写）；
    - 后续 `sessionRequest` nonce 变化 → 清空其它筛选、回第 1 页、请求带新 `sessionId`；
    - **先经 `update:modelValue` 改过场景，再深链 → 会话生效且场景被清空**（D11 回归项）；
    - 修改场景 / 模型 / 结果 → 请求保留 `sessionId` 并回第 1 页；
    - 刷新令牌变化 → 保留当前页码与 `sessionId`；
    - 点会话号 → 关闭抽屉并跳任务（回归）。
11. 扩充 `desktop/src/components/usage/UsageBell.test.ts`：
    - **测试设施（评审补充遗漏）**：`captured.drawerProps` 类型与 `dispatch(detail)` 形参都要加 `sessionId?: number`；
    - `{ tab: 'detail', sessionId: 7 }` → `openRequest` 带 `tab: 'detail'`、`sessionId: 7`、nonce 递增；
    - `{ sessionId: 7 }`（无 tab）→ `tab: 'detail'`；
    - `{ tab: 'budget', sessionId: 7 }` → `tab: 'detail'`（sessionId 优先）；
    - `{ tab: 'budget', sessionId: 0 | -1 | 1.5 | '7' }` → 仍按 `tab: 'budget'`，不携带 `sessionId`；
    - 不带 detail / 不带 sessionId / 非法 sessionId 无 tab → 既有行为不变。
12. 新增 `desktop/src/components/usage/UsageDrawer.test.ts`（沿用无 DOM renderer + SFC 编译套路）。**需要的替身（评审补充，否则挂不起来）**：全局注册 `el-drawer`（渲染 `header` + 默认插槽）、`el-tabs`（透出 `modelValue` 并渲染默认插槽）、`el-tab-pane`（渲染默认插槽）、`el-button`、`el-tooltip`；模块 mock `../../api`（`fetchMyUsageSummary`）与 `element-plus`（`ElMessage` 及 `Refresh` 图标可走真实 `@element-plus/icons-vue`）；`PeriodPicker` / `UsageOverviewTab` / `UsageTrendTab` / `UsageBudgetTab` / `UsageDetailTab` 用 stub 捕获 props：
    - `openRequest = { tab: 'detail', sessionId: 9, nonce: 1 }` → `activeTab` 为 `detail`，`UsageDetailTab` 收到 `sessionRequest = { sessionId: 9, nonce: 1 }`；
    - 仅 `{ tab: 'budget', nonce: 2 }` → 切到预算，不重置 `sessionRequest`；
    - 同会话新 nonce 再次透传新对象。

### 阶段四：文档、验证与手动验收（约 0.2 人日）

13. 更新 `desktop/src/components/chat/budget-block-banner.test.ts`：把对 `UsageBell.vue` 的源码 tripwire 从旧表达式改为 `isPositiveSessionId(detail?.sessionId)` + `if (tab)`（§4.5），保持「预算横幅 → 抽屉预算 Tab」契约仍然被锁住。
14. 文档同步：`skills/mao-cli/reference/desktop.md`「使用记录与我的用量」明细行补会话 ID 筛选、不受统计周期影响，以及 `open_usage_drawer` detail 可带 `sessionId` 的说明（§6.2）。
15. 新增 `changelog/unreleased/2026-12-21-session-usage-filter-deep-link.md`（§6.2）。
16. 运行验证（长输出先落盘再 grep 摘要，遵守 `AGENTS.md`）：
    - `cd desktop && npm run test:unit > /tmp/desktop-unit.log 2>&1; echo exit=$?`；
    - `cd desktop && npm run build > /tmp/desktop-build.log 2>&1; echo exit=$?`（必须跑 `npm run build`，不要用 `npx vue-tsc --noEmit` 替代）；
    - 后端零改动，不跑后端测试；不执行提交与部署（除非用户另行要求）。
17. 手动验收按 §2.3 逐项走一遍：输入合法 / 非法 / 全角与前导零 / 纯空格 / 清空 / 重置 / 与其它筛选组合 / 查询按钮未提交值 / 深链三种 detail / 重复深链 / 下拉改动后再深链 / 顶栏重开保留 / 其它 Tab 不受影响／他人会话空列表 / 刷新按钮。

## 6. 落地清单

### 6.1 代码文件

- [x] `desktop/src/components/usage/types.ts`：`UsageFilters` 与 `EMPTY_USAGE_FILTERS` 增加 `sessionId`；头注释把「设置页与抽屉明细 Tab 共用」改成「抽屉明细 Tab 使用」（已无设置页消费方）。
- [x] `desktop/src/api/index.ts`：`fetchMyLlmCalls` 参数声明补 `sessionId?: number`。
- [x] `desktop/src/components/usage/session-id.ts`（新增）：`parseSessionIdInput`、`isPositiveSessionId`。
- [x] `desktop/src/components/usage/UsageFilterBar.vue`：会话 ID 输入框、校验、提交时机、清除、查询、重置与外部同步。
- [x] `desktop/src/components/usage/UsageDetailTab.vue`：`sessionRequest` prop、初始筛选、watch 覆盖式重置、请求载荷带 `sessionId`；模板 `v-model` 改为 `:model-value` + `@update:model-value="applyFilters"`（D11）。
- [x] `desktop/src/components/usage/UsageDrawer.vue`：`openRequest` 类型扩展、`sessionRequest` 状态与透传。
- [x] `desktop/src/components/usage/UsageBell.vue`：`open_usage_drawer` detail 解析 `sessionId`、隐含明细 Tab、`openRequest` 携带 `sessionId`。
- [x] `desktop/src/components/usage/session-id.test.ts`（新增）。
- [x] `desktop/src/components/usage/UsageFilterBar.test.ts`（扩充，含新增 `ElInput` 替身与事件收集放宽）。
- [x] `desktop/src/components/usage/UsageDetailTab.test.ts`（扩充，含 `sessionRequest` 传参能力）。
- [x] `desktop/src/components/usage/UsageBell.test.ts`（扩充，含 harness 类型补 `sessionId`）。
- [x] `desktop/src/components/usage/UsageDrawer.test.ts`（新增）。
- [x] `desktop/src/components/chat/budget-block-banner.test.ts`（改 `UsageBell.vue` 源码 tripwire，§4.5）。

### 6.2 文档与发布

- [x] `skills/mao-cli/reference/desktop.md`「使用记录与我的用量」明细行：补「可按场景、模型、结果、会话 ID 筛选（会话 ID 只接受正整数，全角数字与前导零会自动归一，失焦 / 回车 / 查询生效，清空恢复全量）；明细不受顶部统计周期影响」；同段补一句「`open_usage_drawer` 事件的 detail 可带 `sessionId`（正整数），会直接打开明细 Tab 并只筛该会话」；不改其它段落。
- [ ] 新增 `changelog/unreleased/2026-12-21-session-usage-filter-deep-link.md`，只写 `### 前端（桌面 / Web / 安卓）` 小节，写明「我的用量明细可按会话 ID 筛选；跨组件打开协议支持带 sessionId 打开指定会话明细」。
- [ ] 不改 `docs/proposals/`（提案是历史输入）、不改 `AGENTS.md`、不改 `skills/mao-cli/reference/llm-call.md`（CLI 无改动，接口文档已覆盖 `--session-id`）。
- [ ] 不新增数据库迁移、不改 `shared/contracts`、不改 admin / android。

### 6.3 明确不动的文件与行为（回归护栏）

- [x] `backend-ts/src/usage/` 全部文件（路由、服务、仓储）与 `llm_call` 相关迁移、索引。
- [x] `desktop/src/components/task/TaskInspector.vue` 及检查器任何卡片 / 懒加载逻辑（本次不做）。
- [x] `desktop/src/components/usage/UsageOverviewTab.vue`、`UsageTrendTab.vue`、`UsageBudgetTab.vue`、`UsageRecordTable.vue`、`PeriodPicker.vue`、`usage-range.ts`。
- [x] `desktop/src/components/usage/UsageDrawer.vue` 的统计周期、总览 / 趋势 / 预算数据加载与刷新逻辑。
- [x] `desktop/src/components/inbox/InboxDrawer.vue`、`desktop/src/components/chat/ChatPanel.vue`、`desktop/src/components/common/TopNav.vue` 的既有 `open_usage_drawer` 派发行为。
- [x] `desktop/src/components/usage/UsageRecordTable.vue` 会话号点击跳任务（`go-session`）与明细分页交互。
- [ ] 运行轨迹面板、成本计算 / 快照、预算接口与判定。

### 6.4 完成定义

- `cd desktop && npm run test:unit` 与 `cd desktop && npm run build` 退出码均为 0；
- §2.3 手动验收全部通过；
- §6.2 文档与 changelog 碎片已写入，未改动历史文档；
- 不执行提交与部署（提交或部署由用户另行指示）。

## 7. 风险与回退

| 风险 | 影响 | 对策 |
|---|---|---|
| 非法会话输入被发到后端 | 后端 `queryOptInt` 不拒绝输入：非数字静默当未传（列表变全量）、小数被截断（`1.5` 查成会话 1）、`0` 命中空列表 | 输入只经 `parseSessionIdInput` / `isPositiveSessionId` 归一化 + 校验后转成正整数或 `undefined`，非法值在桌面端拦截并回显；补非法值单测 |
| `v-model` + `const reactive` 让筛选状态退化成普通对象（评审补充） | 改过任一筛选后，深链覆盖既不能回显输入框也不能清空下拉（子组件 watch / computed 失去依赖） | D11：`filters` 保持单实例 `reactive`，模板改 `:model-value` + `@update:model-value="applyFilters"` 原地合并；单测加「先改下拉再深链」回归项 |
| 输入框首挂载不回显（评审补充） | 深链打开时输入框空白、但列表已按会话过滤，用户以为筛选没生效 | `sessionText` 用 `props.modelValue.sessionId` 初始化；单测覆盖「挂载即带值」 |
| 既有源码 tripwire 被改动打破（评审补充） | `budget-block-banner.test.ts` 对 `UsageBell.vue` 的字面串断言失败，`test:unit` 红 | 同批更新该断言（§4.5），保持「预算横幅 → 预算 Tab」契约仍被锁住 |
| 深链覆盖用户已有筛选与页码 | 用户原本在看特定场景 / 模型，被深链请求清空 | D5 明确覆盖式语义（深链意图就是「只看该会话」）；筛选栏输入框与三个下拉实时可见、可重新设置；测试覆盖覆盖式重置 |
| `sessionId` 与 `tab` 同时出现时语义冲突 | 调用方传 `{ tab: 'budget', sessionId }` 期望不清 | D5 明确 `sessionId` 优先隐含明细，在 `UsageBell` 入口统一归一化；测试覆盖 |
| 深链到达时明细未挂载 / 已挂载的时序差异 | 首次漏筛选或重复请求 | 初始值直接读 `sessionRequest`，后续靠 watch + nonce；请求序号丢弃过期响应；单测覆盖两种路径 |
| 输入失焦与点击「查询」重复提交 | 连续发两次相同请求、列表闪动 | 提交函数用当前 `modelValue.sessionId` 判重，只有值变化才 update；查询按钮先提交再统一发一次 `search`；测试断言查询次数 |
| 新字段影响现有筛选代码 / 测试 | 类型报错或 `EMPTY_USAGE_FILTERS` 断言不一致 | 全仓库仅 `UsageFilterBar` / `UsageDetailTab` 使用 `UsageFilters`；同步更新 `EMPTY_USAGE_FILTERS` 与既有单测；`npm run build` 兜底类型 |
| 用户从顶栏重新打开仍带着会话筛选 | 用户忘记清筛选，误以为明细变少 | D6 与其它筛选保持一致；输入框始终回显当前会话 ID 且可一键清除；清空 / 重置都会查询 |
| 他人会话 ID 被用来窥探 | 泄漏他人用量 | 后端 `listForUser` 强制注入当前 JWT `userId`，仓储同时 `user_id = ? AND session_id = ?`；前端无需额外校验归属，验收覆盖空列表 |
| 回退 | 新功能不可用 | 纯前端只读改动：移除输入框、`sessionRequest` prop / watch、`openRequest.sessionId` 字段即可回退；无数据变更、无迁移、无后端依赖 |

工作量预估：约 0.7–1.0 人日（桌面端代码 0.4 + 单测与测试桩 0.3 + 文档与手动验收 0.2）。较原估 0.5–0.75 上调，主因是 §4.2 / §4.3 的修正与新增测试桩（评审补充）。

## 8. 评审记录（2026-12-22）

**可行性结论：可行。** 需求侧站得住：后端 `GET /v1/llm-calls/me` 自始支持 `sessionId` 且强制注入 JWT `userId`，`(session_id, created_at)` 索引自 V113 存在，明细本来就「不限时间」，因此这是纯读侧前端增量，0 迁移、0 后端改动、0 新依赖，回退只需删前端改动。剩余风险集中在时序与响应性细节，均已在本轮补齐。

**本轮修正（3 处技术缺陷）**

1. §4.3 原设计用 `Object.assign(filters, …)` 配 `v-model="filters"`：`const reactive` 会被编译成 `setup-let`，任何一次下拉改动后 `filters` 变成普通对象，后续 `Object.assign` 不再触发子组件 watch（实测 0 次）→ 深链覆盖时输入框与下拉都不回显。改为 `:model-value` + `applyFilters` 原地合并（D11），同一用例已实测通过。
2. §4.2 `sessionText` 初值为 `ref('')` 且 watch 不带 `immediate` → 深链首挂载输入框空白但列表已在按会话过滤。改为用 `props.modelValue.sessionId` 初始化。
3. §1.1 / §3.2 `queryOptInt` 口径写错：不只「非数字返回 undefined + 负数透传」，小数会被 `Math.trunc` 截断（`1.5` → 1，查到别的会话），`0` 会命中空列表。校验必要性的论证随之加强。

**本轮补充（4 处遗漏）**

1. `desktop/src/components/chat/budget-block-banner.test.ts` 对 `UsageBell.vue` 的源码 tripwire 会因改写 handler 而红，原方案没排期 → 已列入阶段四与 §6.1。
2. `UsageFilterBar.test.ts` 现有 harness 只收集 `onClick`、无 `ElInput` 替身，原方案描述的输入 / 失焦 / 回车 / 清除用例写不出来 → 已写明设施改造。
3. `UsageDetailTab.test.ts` / `UsageBell.test.ts` 的挂载能力（`sessionRequest` 参数、`dispatch` 形状）需同步小改；`UsageDrawer.test.ts` 需要 `el-drawer` / `el-tabs` / `el-tab-pane` 等替身清单 → 已写明。
4. `UsageBell` 的「sessionId 优先于 tab」这一新语义没有消费者文档 → 已要求写进 `skills/mao-cli/reference/desktop.md`。

**顺带修正**

- §2.3 原文把「纯空格」列为「非法值 → 提示」，与 §4.2「trim 后为空 → 清空」矛盾，统一为**清空、不提示**（D4）。
- 新增 D12：全角数字与前导零归一化（中文输入法默认全角，直接拒收会让用户以为功能坏了）。
- 补充边界：抽屉关闭但明细已挂载时深链会后台多查一次；失焦顺带点到下拉会连发两条查询（均确认可接受，不额外加复杂度）。
- `types.ts` 头注释「设置页与抽屉明细 Tab 共用」已无设置页消费方，实施时顺手改成「抽屉明细 Tab 使用」。
