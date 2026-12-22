# 定时任务手动创建（桌面设置页入口 + 频率预设 + CLI 补齐）技术方案

- 日期：2026-12-21（设计）/ 2026-12-22（实施）
- 状态：已实施并合入 `main`（2026-12-22，实现 commit `437daa4a`，已通过代码 review 与全量测试回归）
- 评审：2026-12-22 可行，已按评审意见修正并补齐（见 §8）
- 关联提案：[docs/proposals/2026-12/2026-12-21-scheduled-task-manual-create.md](../../proposals/2026-12/2026-12-21-scheduled-task-manual-create.md)
- 关联代码：
  - `backend-ts/src/schedule/scheduled-task.routes.ts`
  - `backend-ts/src/schedule/scheduled-task.service.ts`
  - `backend-ts/src/app-routes.ts`
  - `desktop/src/components/ScheduledTaskEditDialog.vue`
  - `desktop/src/components/ScheduledTaskPanel.vue`
  - `desktop/src/composables/useScheduledTasks.ts`
  - `desktop/src/utils/scheduledTaskEdit.ts`
  - `desktop/src/api/index.ts`
  - `skills/mao-cli/lib/commands/scheduled-task.js`
  - `skills/mao-cli/lib/cli.js`
  - `skills/mao-cli/reference/scheduled-task.md`
  - `skills/mao-cli/reference/desktop.md`

## 0. 结论与已确认决策

本方案补齐定时任务「手动创建」这一条链路：新增 `POST /v1/scheduled-tasks`，在桌面端「设置 → 定时任务」页加入「新建定时任务」入口并复用现有编辑对话框的新建态（含执行会话选择与常用频率预设），把 `mao scheduled-task create` 从占位报错改为真实调用，并顺手补齐 `mao scheduled-task preview`。调度、重试、错过补偿、立即执行、自动暂停、运行记录等执行侧逻辑一行不改；Agent 内置 `create_scheduled_task` 仍是主路径。

以下决策已于 2026-12-21 逐项确认（与提案不一致处以本表为准）：

| # | 议题 | 结论 |
|---|---|---|
| D1 | 会话范围 | 允许绑定**本人、未归档主会话**（拒绝 `SUBAGENT` / `SIDE_TASK`），且 `agentId` 非空；**允许 LOCAL 会话**，桌面选中 LOCAL 会话时提示「本地会话仅在对应设备在线时执行」。Agent 工具、信号哨兵、Webhook 触发器的既有校验均不改。 |
| D2 | 桌面入口 | **只在「设置 → 定时任务」页头提供「新建定时任务」**。不做会话检查器 / 任务检查器的新建入口，`TaskInspector.vue`、`SessionScheduledTasks.vue` 及「定时任务为 0 时隐藏分区」的现有规则保持不变。 |
| D3 | 管理后台代建 | 本期不做；管理后台继续只有查看 / 编辑 / 启停 / 立即执行 / 删除。 |
| D4 | 重复创建 | 不做服务端去重、不做幂等键、不做前端重复软提示；仅靠对话框 `submitting` / 按钮 loading 防双击。同会话同名同 Cron 允许再建一条，列表可见可删。 |
| D5 | CLI 范围 | 本期同时补 `scheduled-task create` 与 `scheduled-task preview`；`create` 的 `--session-id` **必填**，接受正整数或 `current`（读取 `MAO_SESSION_ID`），不传时报错，不做隐式回落。 |
| D6 | 会话选择默认值 | 设置页新建对话框打开时**不预选会话**，必须手动选择后才能保存。 |
| D7 | 创建时状态 | 一律创建为 `ACTIVE`；表单、API、CLI 都不提供初始状态（`PAUSED`）选择，想先不跑可在创建后暂停。 |
| D8 | 常用频率预设 | 固定 5 个预设（每天 9 点 / 工作日 9 点 / 每周一 10 点 / 每月 1 号 9 点 / 每 30 分钟）；**新建态与编辑态都显示**；点击只改 Cron 并立即走现有 `cron-preview`，不引入第二套解析。 |
| D9 | 创建成功反馈 | 对话框 toast 展示「已创建，下次触发 …」；设置页自动切到「启用中」标签，新任务出现在列表顶部。 |
| D10 | 编辑态与会话 | 编辑态**不支持更换绑定会话**（后端 `updateTask` 也不接受 `sessionId`）；执行侧（调度 / 重试 / 错过补偿 / 立即执行 / 自动暂停 / 运行记录）不做任何改动。 |
| D11 | 权限与兼容 | 登录用户只能为本人创建，不需要 `scheduled-task:write`（该权限仍只用于跨用户编辑 / 启停 / 删除 / 立即执行）；无数据库迁移、无 `shared/contracts` 变更、不改 `admin` 与 `android` 专属代码。 |

与提案的差异：按 D2 移除提案目标 4（会话检查器入口）；按 D5 新增 `scheduled-task preview`；按 D1 明确允许 LOCAL 并加提示（提案原建议为「首版不额外限制」）；按 D7 明确不提供初始状态选择；提案中的其余待决策点按 D3（管理后台不做）、D4（不去重）落定。

## 1. 需求背景

### 1.1 现状

定时任务这条链路目前「看得见、改得动、跑得了、删得掉」，唯独**建不了**：用户在会话里用自然语言让 Agent 调 `create_scheduled_task` 是唯一创建入口；用户 REST 没有创建端点，桌面端两个位置（设置页 / 会话检查器）都没有「新建」，`mao scheduled-task create` 直接抛「暂不支持」。

| 场景 | 现状 | 证据 |
|---|---|---|
| 设置 → 定时任务 | 列表 + 启停 / 立即执行 / 编辑 / 删除；页头只有 `<h3>定时任务</h3>`，无新建按钮 | `desktop/src/components/ScheduledTaskPanel.vue:3-5`、`:117` |
| 编辑对话框 | 标题固定「编辑定时任务」；`task` 为空时 `resetForm()` 直接 return，提交只走 `updateTask` | `desktop/src/components/ScheduledTaskEditDialog.vue:4`、`:129-132`、`:191-193`、`:275-290` |
| 会话检查器「定时任务」分区 | 只读列表 + 编辑 / 启停 / 立即执行；且定时任务为 0 时整个分区不渲染（空态实际不可达） | `desktop/src/components/task/SessionScheduledTasks.vue:13-16`；`TaskInspector.vue:948-979` |
| 用户 REST | 只有 `GET/PUT/DELETE`、`POST :id/run` 与 `POST cron-preview`，**无创建端点** | `backend-ts/src/schedule/scheduled-task.routes.ts:31-157` |
| 服务层 | `createTask(userId, agentId, sessionId, name, prompt, cronExpression, once?, reliability?)` 已有完整校验（名称 / 提示词长度、Cron 解析、`nextFireTime`、`once` 自动判定、可靠性参数范围） | `backend-ts/src/schedule/scheduled-task.service.ts:517-541`、`:1851-1872` |
| Agent 工具 | 唯一创建入口；`sessionId` 取当前会话，推导 `agentId` / `userId`；未做会话类型 / 归档 / 执行模式校验 | `backend-ts/src/harness/tool/impl/scheduled-task-tools.ts:17-125` |
| CLI | `scheduled-task create` 明确抛「暂不支持」；文档写明「用户 REST API 暂未暴露创建」；`preview` 也缺失 | `skills/mao-cli/lib/commands/scheduled-task.js:172-173`、`skills/mao-cli/reference/scheduled-task.md:13` |
| 会话查询 | `GET /v1/sessions` 默认返回本人 `ACTIVE` 主会话（SQL 已排除 `SUBAGENT` / `SIDE_TASK`），支持 `keyword` 按标题模糊匹配，返回 `title`、`summary`、`agentName`、`executionMode` 等 | `backend-ts/src/session/session.routes.ts:563-610`；`session.service.ts:573-590`；`session-vo.ts:301-370` |
| 校验先例 | 信号哨兵「指定会话」校验：存在、本人、主会话、非 LOCAL、Agent 一致、非归档 | `backend-ts/src/signal/watcher.service.ts:1684-1713` |
| 定时任务执行 | 只认 `session_id` 执行（无「无会话」形态），触发时向绑定会话入队消息；LOCAL 会话需要设备在线才能执行 | `backend-ts/src/schedule/scheduled-task.service.ts:715` 起 |

### 1.2 为什么补手动入口

让 Agent 建任务仍是主路径，但当用户已经明确知道 Cron、提示词、目标会话（或当前没有合适会话 / 不想多一轮对话 / 预算被拦）时，缺一个确定性入口；`mao-cli` 文档也把这条标为「暂未暴露」而非「不做」。桌面端已有 Cron 实时预览、一次性开关、重试 / 错过补偿的高级表单，只差把「编辑」对话框扩成「新建 / 编辑」两态，并在设置页给一个入口。

## 2. 需求描述

### 2.1 要做的

| # | 内容 | 对应提案 |
|---|---|---|
| P1 | 新增后端 `POST /v1/scheduled-tasks`：登录用户为本人创建任务，`agentId` 由所选会话推导；入参 `{ sessionId, name, prompt, cronExpression, once?, retryMax?, retryIntervalMinutes?, missedPolicy? }`；返回完整新任务（与列表行同形） | 目标 1 |
| P2 | 新端点按 D1 做会话校验：会话存在且归当前用户、主会话（拒绝 `SUBAGENT` / `SIDE_TASK`）、未归档、`agentId` 非空；允许 LOCAL；非法会话给出可读错误且不落库 | 目标 2 |
| P3 | 桌面端「设置 → 定时任务」页头新增「新建定时任务」主按钮；`ScheduledTaskEditDialog` 扩为新建 / 编辑两态：新建态标题「新建定时任务」、隐藏已完结告警、增加「执行会话」选择器（可搜索、显示标题 + Agent 名、LOCAL 带提示）、提交走创建接口；编辑态原路径不动 | 目标 3 |
| P4 | 对话框在新建 / 编辑两态都提供 5 个常用频率预设 chips；点击只写 `form.cronExpression` 并立即触发既有 `fetchPreview()` | 目标 5 |
| P5 | `mao scheduled-task create` 改为真实 `POST /scheduled-tasks` 调用，支持 `--session-id`（正整数或 `current`）、`--name`、`--prompt`、`--cron-expression`、`--once`、`--retry-max`、`--retry-interval-minutes`、`--missed-policy`；`--json` 等全局 flag 沿用现有 `outputResult` | 目标 6 |
| P6 | 新增 `mao scheduled-task preview`：`--expression` 必填，`--count` 非必填（1–10，默认不传由服务端取 3），调用既有 `POST /scheduled-tasks/cron-preview` | 决策 D5 |
| P7 | 文档与变更说明同步：`skills/mao-cli/reference/scheduled-task.md`、`skills/mao-cli/reference/desktop.md`、`skills/mao-cli/business_process.md`、`skills/mao-cli/lib/cli.js` 命令摘要；按仓库规则新增 `changelog/unreleased/2026-12-21-scheduled-task-manual-create.md` | 目标 7 |
| P8 | 测试：后端路由 spec（成功 / 各类非法会话 / 参数非法 / 可靠性越界 / 不落库）、桌面纯函数与 composable 单测、CLI 参数构造单测 | 目标 8 |

### 2.2 明确不做

- 不做会话检查器 / 任务检查器的新建入口；不改 `SessionScheduledTasks.vue`、`TaskInspector.vue` 的渲染条件与「0 条隐藏分区」规则。
- 不做管理后台代建（选择用户 + 会话的权限模型另行讨论）。
- 不做重复创建去重、幂等键、同名同 Cron 提示、每用户 / 每会话数量上限。
- 不提供初始状态选择（`ACTIVE` / `PAUSED`），API 不接收 `status`，CLI 不提供 `--status`。
- 不允许编辑任务时更换绑定会话；不新增「修改任务会话」接口。
- 不做「无会话目标任务」新模型；任务仍绑定会话执行（与现状一致）。
- 不做模板市场、任务复制、会话维度批量创建。
- 不做 Cron 构造器 UI（仍手填 + 预览 + 预设）；不做时区设置（沿用服务端 `Asia/Shanghai`）。
- 不改调度器、重试 / 退避、错过补偿、立即执行、连续失败自动暂停、运行记录的任何语义与代码路径。
- 不改 Agent 内置 `create_scheduled_task` 工具及它「仅响应用户直接表达 / 禁止擅自创建」的提示词边界；本次也不把该工具的会话校验对齐到新端点。
- 不改信号哨兵和 Webhook 触发器的会话校验（两者继续拒绝 LOCAL）。
- 不做数据库迁移；不新增或修改 `shared/contracts` 类型（新建请求 / 响应类型放桌面 API 层与路由本地声明）；不新增 admin、android 专属改动。
- 不新增 Playwright E2E 用例（沿用 backend-ts Vitest、desktop `npm run test:unit` / `npm run build`、mao-cli `npm test` 与手动验收）。
- CLI 不做交互式向导、不从 stdin 读取提示词、不暴露 `--agent-id` / `--status`；`list` 的 `--session-id` 保持只接受正整数，不顺手扩 `current`。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| 设置页新建：选会话、填名称 / Cron / 提示词 → 保存 | 200 返回新任务完整行（含 `finished:0`、`createdAt` 等）；自动切到「启用中」标签，列表顶部出现新任务（启用中）；toast 含下次触发时间；`nextFireTime` 与预览一致 |
| 预设「工作日 9 点」→ `0 0 9 * * MON-FRI` | Cron 输入框与预览同步更新；一次性开关按现有 `resolveOnceAfterPreview` 规则跟随；编辑态点击预设同样生效 |
| Cron 非法（如 `0 0 0 30 2 *`） | 前端 `canSubmit` 拦截；绕过前端时后端 `PARAM_INVALID`，不落库 |
| 会话校验：他人会话 / 不存在 / 已删除 | `SESSION_NOT_FOUND`，文案「指定的会话不存在」，不泄露存在性 |
| 会话校验：子代理 / 边路任务 / 已归档 / `agentId` 为空 | `PARAM_INVALID` + 对应可读错误，不创建任务 |
| 会话为 LOCAL 主会话 | 允许创建；选择时表单提示「本地会话仅在对应设备在线时执行」 |
| `once` 语义 | 不传时按现有 `isOneShotCron` 自动判定；显式传值优先 |
| 可靠性字段越界（如 `retryMax=9`） | 后端拒绝（与编辑 / 工具同文案），不落库 |
| `mao scheduled-task create ...` | 返回新任务 JSON；`list` 可见；`--session-id current` 在会话 shell 中可用；缺 `--session-id` 本地报错 |
| `mao scheduled-task preview --expression "0 0 9 * * ?"` | 打印预览结果（`valid` / `oneShot` / `nextFireTimes` / `message`）；非法表达式返回 `valid:false`，不抛 CLI 错误 |
| 新建弹窗关闭后再次打开（或编辑后切新建） | 表单、一次性开关、会话选择、预览区全部复位；不出现残留「校验中…」；会话下拉重新加载首屏 |
| 请求体夹带 `userId` / `agentId` / `status` 等额外字段 | 服务端一律忽略：归属取 JWT 用户、`agentId` 取所选会话、`status` 固定 `ACTIVE` |
| 回归 | 既有编辑 / 启停 / 立即执行 / 删除 / 运行记录、Agent 工具创建、`cron-preview`、任务检查器全部不变；`cd backend-ts && npm test`、`cd desktop && npm run build`、`cd skills/mao-cli && npm test` 通过 |

## 3. 技术选型

- **校验全部复用服务层**：名称 / 提示词长度与空值、Cron 解析与 `nextFireTime`、`once` 自动判定、可靠性参数范围，一律由 `ScheduledTaskService.createTask` 既有实现负责（`normalizeTaskName` / `normalizeTaskPrompt` / `parseCron` / `requireNextFireTime` / `reliabilityPatch`），路由层只做 body 类型与会话可执行性校验，不复制第二套规则。
- **会话查询走 `SessionService.findSession`**：该方法是 OD-1 契约的「不存在即 `null`」读路径，避免用 `getSession` 抛错再捕获；归属不匹配与不存在统一按「指定的会话不存在」返回，不泄露会话存在性。校验语义对齐信号哨兵的 `assertSpecifiedSession`，但按 D1 **不拒绝 LOCAL**、也不要求调用方传 `agentId`（新端点的 `agentId` 直接取所选会话的 `agentId`）。
- **路由 deps 扩展而非新服务**：`ScheduledTaskRouteDeps` 增加 `sessionService`（只需要 `findSession`），在 `app-routes.ts` 注册处把已有 `sessionService` 传入；不新增领域服务、不改数据库。
- **桌面端复用现有对话框与纯函数模块**：`ScheduledTaskEditDialog.vue` 按 `props.task == null` 分流新建 / 编辑；可提交判定、创建载荷、Cron 预设等可测逻辑放 `desktop/src/utils/scheduledTaskEdit.ts`（desktop 无组件测试基建，纯函数是单测抓手，与既有 `scheduledTaskEdit.test.ts` 一致）。
- **会话选择器直接复用 `GET /v1/sessions?keyword=`**：该接口默认只返回本人 `ACTIVE` 主会话（SQL 已排除 `SUBAGENT` / `SIDE_TASK`），并带 `title` / `summary` / `agentName` / `executionMode`，不需要新后端端点，也不使用需要日期范围的 `/v1/sessions/search`。前端再过滤 `agentId != null` 的项（无法绑定无 Agent 的会话）。
- **共享列表状态保证即时刷新**：`useScheduledTasks()` 的 `tasks` 是模块级 `ref`（`useScheduledTasks.ts:43`），对话框与设置页虽各调用一次 composable，但读写同一份列表；新建成功后把返回任务 `unshift` 进 `tasks`，设置页无需额外 `fetchTasks()` 即可看到新行。
- **预设只是一组常量**：`CRON_PRESETS` 定义为 5 个 `{ label, cron }`，点击只赋值给 `form.cronExpression` 并立即调用既有 `fetchPreview()`，不引入本地 Cron 解析，也不新增预览请求逻辑。
- **CLI 复用既有参数工具**：`requireSessionId`（`args.js:159`，已支持 `current` 读 `MAO_SESSION_ID`）、`requireString`、`optionalNumber`、`optionalBoolean`；请求与输出复用 `request` / `outputResult`，全局 `--json` 等行为不变。为便于 `node --test`，从 `scheduled-task.js` 导出纯函数 `buildCreateBody(flags)` / `buildPreviewBody(flags)`（只做参数校验与组装，不发请求）。
- **不新增依赖、不迁移数据库、不改 contracts**：请求 / 响应类型在路由文件与桌面 API 层本地声明；`admin` 与 `android` 不加专属逻辑。

## 4. 详细设计

### 4.1 后端：`POST /v1/scheduled-tasks`

#### 4.1.1 路由注册与依赖

- `backend-ts/src/schedule/scheduled-task.routes.ts`：
  - `ScheduledTaskRouteDeps` 增加 `sessionService: Pick<SessionService, 'findSession'>`（从 `../session/session.service.js` 引类型）。
  - 在 `registerScheduledTaskRoutes` 内新增 `app.post('/v1/scheduled-tasks', ...)`。与 `POST /v1/scheduled-tasks/cron-preview`、`POST /v1/scheduled-tasks/:id/run` 路径不冲突。
- `backend-ts/src/app-routes.ts:776` 注册处改为：
  ```ts
  registerScheduledTaskRoutes(api, {
    service: scheduledService,
    jwt,
    permission: permissionService,
    sessionService,
  });
  ```
- 既有直接构造 `registerScheduledTaskRoutes` 的测试（`backend-ts/src/permission/admin-permission-gates.spec.ts` 共三处：`:179`、`:198`、`:221`，第三处是 cron-preview 用例）补齐 `sessionService` stub，避免类型 / 运行期缺参（`sessionService` 为必填 deps，对象字面量缺字段会直接 tsc 失败）。

#### 4.1.2 请求体与校验顺序

请求体（JSON）：

| 字段 | 必填 | 类型 | 校验与处理 |
|---|---|---|---|
| `sessionId` | 是 | 正整数 | 路由校验：`typeof === 'number' && Number.isInteger && > 0`，否则 `BusinessException(PARAM_INVALID, 'sessionId 必须为正整数')` |
| `name` | 是 | string | 路由校验类型为字符串；空值 / 超 200 字符由 `service.createTask` 的 `normalizeTaskName` 拒绝 |
| `prompt` | 是 | string | 路由校验类型为字符串；空值 / 超 10000 字符由 `normalizeTaskPrompt` 拒绝 |
| `cronExpression` | 是 | string | 路由校验类型为字符串；非法表达式 / 算不出下次触发由 `parseCron` / `requireNextFireTime` 拒绝 |
| `once` | 否 | boolean | 未传或 `null` 视为未提供；传了必须为布尔值，否则 `PARAM_INVALID`；不传时由服务按 `isOneShotCron` 自动判定；显式传值优先 |
| `retryMax` | 否 | 整数 number | 未传或 `null` 视为未提供；传了必须为 number（路由校验类型），范围 0–5 与整数性由 `reliabilityPatch` 拒绝 |
| `retryIntervalMinutes` | 否 | 整数 number | 未传或 `null` 视为未提供；传了必须为 number，范围 1–60 与整数性由 `reliabilityPatch` 拒绝 |
| `missedPolicy` | 否 | string | 未传或 `null` 视为未提供；传了必须为字符串，取值 `RUN_ONCE` / `SKIP` 由 `reliabilityPatch` 拒绝 |

- 白名单读取：只读取上表 8 个字段，请求体里的其它字段（`userId` / `agentId` / `status` / `id` / `finished` / `fireCount` 等）一律忽略，不接受客户端指定——归属与快照字段全部由服务端推导（`userId` 来自 JWT、`agentId` 取所选会话、`status` 固定 `ACTIVE`）。

处理顺序（保证失败不落库）：

1. `const userId = requireUserId(req, deps.jwt)`。
2. 解析 body（`req.body ?? {}`）并按上表做类型校验；缺失必填字段直接抛 `PARAM_INVALID`（给出字段名，如「name 必须为字符串」；空字符串留给服务层抛既有的业务文案）。
3. 查会话并校验：
   ```ts
   const session = await deps.sessionService.findSession(sessionId);
   if (session == null || session.userId !== userId) {
     throw new BusinessException(ErrorCode.SESSION_NOT_FOUND, '指定的会话不存在');
   }
   if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') {
     throw new BusinessException(ErrorCode.PARAM_INVALID, '定时任务仅支持主会话');
   }
   if (session.status === 'ARCHIVED') {
     throw new BusinessException(ErrorCode.PARAM_INVALID, '定时任务不支持绑定已归档会话，请先恢复或重新选择');
   }
   if (session.agentId == null) {
     throw new BusinessException(ErrorCode.PARAM_INVALID, '所选会话未绑定智能体，无法创建定时任务');
   }
   ```
   - 不检查 `executionMode`（D1 允许 LOCAL）；不检查会话 `phase` / 运行状态（与 Agent 工具一致，忙碌时会由调度器排队）。
   - 用 `=== 'SUBAGENT' || === 'SIDE_TASK'` 拒绝而不是 `!== 'NORMAL'`，与哨兵 `watcher.service.ts:1701` 口径一致，兼容历史缺失 `sessionType` 的行（默认视为主会话）。
4. 组装可靠性参数：仅把请求中实际出现的 `retryMax` / `retryIntervalMinutes` / `missedPolicy` 放进 `reliability` 对象；`Object.keys(reliability).length > 0` 时以第 8 参传入 `createTask`，否则按 7 参调用（与 `scheduled-task-tools.ts:111-112` 一致）。未传的字段落库走表默认值（`retry_max=2` / `retry_interval_minutes=5` / `missed_policy='RUN_ONCE'`、`consecutive_failures=0`），`createTask` 的内存对象里没有这些值，必须靠第 6 步回读拿全。
5. 调用 `deps.service.createTask(userId, session.agentId, sessionId, name, prompt, cronExpression, once, reliability?)`；其内部完成全部业务校验并 `store.insert`；`agentId` 是创建时会话的 `session.agentId` 快照（与 Agent 工具一致，后续会话换 Agent 不回写任务）。
6. 回读完整行：`createTask` 返回的是内存构造对象，不含数据库默认回填的 `finished` / `createdAt` / `updatedAt` / `lastFireTime` / `lastExecutionStatus` 以及未显式传的可靠性三字段；调用 `const full = await deps.service.getById(task.id!)`（`store.selectById` 走 `SELECT *`，与 `listByUser` 的列表行同源），以 `sendJson(reply, 200, ok(full ?? task))` 返回，保证响应与 `GET /v1/scheduled-tasks` 列表行完全同形（桌面端 `useScheduledTasks` 会直接把返回行插入列表并依赖 `finished` 等字段）。
7. 权限：不调用 `hasPermission`；任何登录用户只能为本人创建（`userId` 来自 JWT，请求体不接受 `userId` / `agentId`）。`scheduled-task:write` 的跨用户语义保持不变。

#### 4.1.3 错误行为

- 所有失败由统一错误处理出口返回 `Result`（`PARAM_INVALID` 2001 / `SESSION_NOT_FOUND` 3002 等），与既有路由一致。
- `service.createTask` 在 `store.insert` 之前完成名称 / 提示词 / Cron / 可靠性校验，校验失败不会写入 `scheduled_task`。
- 会话在读取后被删除等并发场景：`findSession` 已返回 `null` 即拒绝；读到后创建前被删，任务仍会按现有「会话已删除」语义在执行时失败/停止（与 Agent 工具现状一致，不做额外事务）。

### 4.2 桌面端：API 层与 `useScheduledTasks`

#### 4.2.1 `desktop/src/api/index.ts`

新增类型与函数（放在既有 `SessionScheduledTaskView` / `listScheduledTasks` 附近）：

```ts
export interface ScheduledTaskCreatePayload {
  sessionId: number
  name: string
  prompt: string
  cronExpression: string
  once?: boolean
  retryMax?: number
  retryIntervalMinutes?: number
  missedPolicy?: 'RUN_ONCE' | 'SKIP'
}

/** 新建定时任务：POST /scheduled-tasks，返回新任务（与列表行同形）。 */
export async function createScheduledTask(payload: ScheduledTaskCreatePayload): Promise<SessionScheduledTaskView> {
  const { data } = await api.post('/scheduled-tasks', payload)
  return data
}

/** 新建对话框的会话选项：GET /sessions?keyword=，默认仅返回本人 ACTIVE 主会话。 */
export interface ScheduledTaskSessionOption {
  id: number
  title: string
  agentId: number | null
  agentName: string | null
  executionMode: string | null
}
export async function listScheduledTaskSessionOptions(keyword?: string): Promise<ScheduledTaskSessionOption[]> {
  const { data } = await api.get('/sessions', {
    params: keyword != null && keyword.trim() !== '' ? { keyword: keyword.trim() } : undefined,
    skipErrorToast: true,
  })
  /** GET /v1/sessions 返回 SessionVO[]（Result 已被拦截器解包，{ data } 即数组）。 */
  const list = (Array.isArray(data) ? data : []) as Array<{
    id?: number | null
    title?: string | null
    sessionType?: string | null
    agentId?: number | null
    agentName?: string | null
    executionMode?: string | null
  }>
  return list
    .filter((s) => (s.sessionType ?? 'NORMAL') === 'NORMAL' && s.agentId != null)
    .map((s) => ({
      id: Number(s.id),
      title: String(s.title ?? '').trim() || '未命名会话',
      agentId: Number(s.agentId),
      agentName: s.agentName ?? null,
      executionMode: s.executionMode ?? null,
    }))
}
```

- 接口口径（已核对代码）：`GET /v1/sessions` 的 `baseSessionListQuery`（`session.service.ts:573-597`）固定 `user_id = ? AND session_type NOT IN ('SUBAGENT', 'SIDE_TASK')`，未传 `status` 时只取 `status = 'ACTIVE'`；`keyword` 按 `title LIKE ?` 模糊匹配。VO 字段来自 `toSessionVO`（`session-vo.ts:301-360`，`sessionType` 缺省补 `'NORMAL'`、`agentName` 由 agent 表补、`executionMode` 直出）。本接口无分页且桌面侧边栏（`desktop/src/stores/session/list.ts:235`）已在用同一默认调用，会话很多时首屏一次拉全量属已知取舍（见 §7）。
- 错误提示：创建走协议既有 axios 拦截器（失败自动 toast），对话框保持打开；会话选项查询用 `skipErrorToast: true`（axios 模块增强已声明该字段，`api/index.ts:7-13`），由对话框内联显示「会话加载失败，点击重试」。
- 不修改 `SessionScheduledTaskView` 的既有字段。

#### 4.2.2 `desktop/src/composables/useScheduledTasks.ts`

- 新增并导出 `createTask(payload: ScheduledTaskCreatePayload): Promise<ScheduledTask | null>`：
  ```ts
  async function createTask(payload: ScheduledTaskCreatePayload): Promise<ScheduledTask | null> {
    try {
      const created = await createScheduledTask(payload)
      tasks.value = [created as ScheduledTask, ...tasks.value.filter((t) => t.id !== created.id)]
      return created as ScheduledTask
    } catch {
      // interceptor handles toast
      return null
    }
  }
  ```
- 因为 `tasks` 是模块级共享 ref，设置页的 `enabledTasks` 会同步出现新任务；无需再额外 `fetchTasks()`。
- 在 composable 返回对象中补 `createTask`。
- **测试坑**：`desktop/src/composables/useScheduledTasks.test.ts` 现有 `vi.mock('../api', () => ({ api: {...} }))` 工厂只导出 `api`；`useScheduledTasks.ts` 新增具名导入 `createScheduledTask` 后，mock 模块里没有这个导出，调用会 `TypeError: createScheduledTask is not a function`。需在同一工厂补 `createScheduledTask: vi.fn(async () => ({ code: 0, data: {} }))`，用例里 `import { createScheduledTask } from '../api'` 并用 `vi.mocked(createScheduledTask).mockResolvedValueOnce(...)`（或改为 composable 内直接 `api.post('/scheduled-tasks', payload)`，与 `toggleStatus` / `runNow` 现有写法一致；二选一，推荐保留 api 层封装）。

### 4.3 桌面端：`ScheduledTaskEditDialog.vue` 新建态

#### 4.3.1 两态判定与生命周期

- `const isCreate = computed(() => props.task == null)`；`props` 维持 `{ modelValue: boolean; task: ScheduledTask | null }`，不新增 `defaultSessionId`（会话检查器入口不做，D2）。
- 对话框标题：`isCreate ? '新建定时任务' : '编辑定时任务'`。
- `finished-alert` 只在 `!isCreate && finished` 时渲染。
- 打开 / 关闭时（`watch(() => props.modelValue)`，新建态与编辑态显式分流，不依赖 `resetForm` 的空 task 早退）：
  ```ts
  watch(() => props.modelValue, (open) => {
    if (open) {
      if (isCreate.value) {
        resetCreateForm()
        void loadSessions('')
        return
      }
      resetForm()
      void refreshDetail()
      void fetchPreview()
      return
    }
    cancelPreview()
    cancelSessionSearch()
  })
  onUnmounted(() => { cancelPreview(); cancelSessionSearch() })
  ```
  - 编辑态：保持现状（`resetForm()` 用 `props.task` 填表 → `refreshDetail()` 拉详情 → `fetchPreview()`）。
  - 新建态：`resetCreateForm()` 做全套复位并加载会话首屏：
    - `form` 重置为默认值（名称 / Cron / 提示词空串，`once=false`，`retryMax=DEFAULT_RETRY_MAX`，`retryIntervalMinutes=DEFAULT_RETRY_INTERVAL_MINUTES`，`missedPolicy='RUN_ONCE'`）；
    - `selectedSessionId=null`、`initialCron=''`、`onceTouched=false`、`finished=0`、`advancedOpen=false`；
    - `preview=null`、**`previewLoading=false`**、`previewSeq++`、`cancelPreview()`：上一轮在途 `fetchPreview()` 被代次作废后不会执行 `finally` 里的 `previewLoading=false`（`finally` 只在 `seq === previewSeq` 时复位），必须在这里显式清掉，否则重开新建对话框可能永远显示「校验中…」；
    - 会话搜索状态复位：`cancelSessionSearch()`、`sessionOptions=[]`、`sessionsLoading=false`、`sessionsError=false`、`sessionsSeq++`（作废在途的会话列表回包）；
    - 之后由 watch 调 `loadSessions('')` 拉空关键词首屏；**不调用** `refreshDetail()`；不调用 `fetchPreview()`（Cron 为空时预览区显示「请输入 Cron 表达式」）。
- `resetForm()` 保留 `if (!props.task) return` 防御，但打开分支已在 watch 里分流，新建态不再走 `resetForm()`。
- `canSubmit`：
  - 编辑态：`!submitting && canSubmitEdit(form, preview)`（不变）。
  - 新建态：`!submitting && canSubmitCreate(form, preview, selectedSessionId)`，其中 `canSubmitCreate` = `canSubmitEdit(form, preview) && Number.isInteger(sessionId) && sessionId > 0`。
- 提交分支 `handleSubmit()`：
  ```ts
  if (!canSubmit.value) return
  submitting.value = true
  try {
    if (isCreate.value) {
      const created = await createTask(buildCreatePayload(form, selectedSessionId.value!))
      if (created == null) return // 拦截器已 toast，对话框保持打开、表单不动
      ElMessage.success(created.nextFireTime ? `已创建，下次触发 ${formatNextFire(created.nextFireTime)}` : '已创建')
      emit('saved', created)
      visible.value = false
      return
    }
    // 既有编辑提交路径原样保留
  } finally {
    submitting.value = false
  }
  ```
- 编辑态所有既有守卫（详情竞态 `detailResponseApplies`、`onceTouched`、`onceMismatchWarning`）保持不变。

#### 4.3.2 执行会话选择器（仅新建态）

- 表单项 label「执行会话」，`required`，位于对话框表单最上方（任务名称之前），只在 `isCreate` 时渲染。
- 使用 Element Plus `el-select`：`v-model="selectedSessionId"`、`filterable`、`remote`、`remote-method="searchSessions"`、`clearable`、`loading="sessionsLoading"`、`placeholder="搜索并选择执行会话"`，宽度 100%。
- 数据加载：
  - 打开新建对话框时立即调用 `listScheduledTaskSessionOptions()`（空关键词）加载首屏；
  - 输入关键词时 `searchSessions(keyword)` 300ms 防抖调用同一函数；关键词清空或全空白时按空关键词重拉首屏（用户清空搜索框后能看到完整列表）；
  - 并发与竞态：用请求代次 `sessionsSeq`（发请求时 `++`、回包时比对）丢弃在途旧响应；`sessionsLoading=false` 只在匹配当前代次时收尾，`resetCreateForm` 里显式复位（同 `previewLoading` 的坑）；防抖定时器由 `cancelSessionSearch()` 清理，关闭对话框与 `onUnmounted` 都要调；
  - 当前已选项即使不在新结果里，也保留在下拉选项中，确保回显标签不丢；`el-option` 用 `:value="option.id"`（number）+ `:label="sessionOptionLabel(option)"`，label 形如 `{title} · {agentName ?? 'Agent #' + agentId}`，LOCAL 会话追加「本地会话」标签；
  - `selectedSessionId` 类型 `number | null`，`clearable` 清空后回到 `null`（`canSubmitCreate` 随之禁用保存）。
  - 无结果时显示「没有匹配的会话」（`el-select` 的 `no-data-text` 或空状态插槽）；加载失败时在表单项下方显示「会话加载失败」+ 重试按钮（重试按当前关键词重发），不阻断其它字段填写。
- 选中 LOCAL 会话（`executionMode === 'LOCAL'`）时，在下方显示提示文案：「本地会话仅在对应设备在线时执行；设备离线时任务会等待或失败。」（D1）。
- 选项已由 API 过滤：本人 `ACTIVE` 主会话且 `agentId != null`；已归档 / 子代理 / 边路任务不会出现在下拉里；如果保存前会话被删除或归档，由后端校验返回可读错误，对话框保持打开。
- 新建态不提供「更换已有任务的会话」；编辑态不渲染此表单项（D10）。

#### 4.3.3 常用频率预设（新建 / 编辑两态）

在 `desktop/src/utils/scheduledTaskEdit.ts` 增加常量：

```ts
export interface CronPreset { label: string; cron: string }
export const CRON_PRESETS: CronPreset[] = [
  { label: '每天 9 点', cron: '0 0 9 * * ?' },
  { label: '工作日 9 点', cron: '0 0 9 * * MON-FRI' },
  { label: '每周一 10 点', cron: '0 0 10 * * MON' },
  { label: '每月 1 号 9 点', cron: '0 0 9 1 * ?' },
  { label: '每 30 分钟', cron: '0 */30 * * * ?' },
]
```

- 位置：Cron 表达式输入框与提示文案之间，一行可换行的 chips（原生 `<button type="button">`，带 `aria-pressed` / 选中态），两态都渲染。
- 点击行为：
  1. `form.cronExpression = preset.cron`
  2. `cancelPreview()`（清掉手动输入留下的防抖定时器）
  3. 立即 `void fetchPreview()`（不走 400ms 防抖，点击即预览）
  4. `once` 是否跟随由既有 `fetchPreview()` 中的 `resolveOnceAfterPreview` 处理：预设均为循环 Cron（`oneShot=false`），若用户没手动拨过一次性开关且 Cron 相对打开时被改动，开关会同步为关闭。
- 预设只写 `form.cronExpression`，不直接改 `preview` / `once`；保存前仍以服务端 `cron-preview` 的 `valid` 为准。
- 当前 `form.cronExpression.trim()` 与某预设完全一致时高亮该 chip；不完全一致不高亮。编辑态打开时若原 Cron 恰好等于某预设，也会显示选中态，但不会自动改写原值。

#### 4.3.4 `utils/scheduledTaskEdit.ts` 新增纯函数

```ts
export interface ScheduledTaskCreateFields extends ScheduledTaskEditFields {
  sessionId: number
}

/** 新建可提交判定：会话已选 + 名称 / 提示词非空 + 本地 Cron 合法 + 预览通过。 */
export function canSubmitCreate(
  form: ScheduledTaskEditFields,
  preview: CronPreviewResult | null,
  sessionId: number | null,
): boolean {
  return Number.isInteger(sessionId) && (sessionId as number) > 0 && canSubmitEdit(form, preview)
}

/** 新建保存载荷：字段 trim 规则与 buildUpdatePayload 一致，额外带 sessionId，不带 status。 */
export function buildCreatePayload(
  form: ScheduledTaskEditFields,
  sessionId: number,
): ScheduledTaskCreateFields {
  return {
    sessionId,
    ...buildUpdatePayload(form),
  }
}
```

- `buildCreatePayload` 与 `buildUpdatePayload` 共用 trim 后的 6 个字段（`name`、`cronExpression`、`prompt`、`once`、`retryMax`、`retryIntervalMinutes`、`missedPolicy`），不发送 `status`（D7），也不发送 `agentId` / `userId`（后端推导）。
- 对应单测补在 `desktop/src/utils/scheduledTaskEdit.test.ts`：预设数量与 Cron 文案、`canSubmitCreate`（无会话 / 会话非法 / 预览无效 / 全部满足）、`buildCreatePayload`（含 trim、含 sessionId、无 status 字段）。

### 4.4 桌面端：设置页入口与列表反馈

#### 4.4.1 `ScheduledTaskPanel.vue`

- 页头（`:3-5`）改为左右布局：左侧 `<h3>定时任务</h3>`，右侧主按钮「新建定时任务」（`type="primary"`、`size="small"`，可访问文本即按钮文案）。空列表 / 加载 / 错误态下按钮都可见可点。
- 对话框可见态改造：现在 `editVisible` 由 `editingTask != null` 推导（`:152-158`），无法表达「新建态（task 为 null）」。改为：
  ```ts
  const dialogOpen = ref(false)
  const editingTask = ref<ScheduledTask | null>(null)
  const dialogVisible = computed({
    get: () => dialogOpen.value,
    set: (value: boolean) => {
      dialogOpen.value = value
      if (!value) editingTask.value = null
    },
  })
  function openCreate() { editingTask.value = null; dialogOpen.value = true }
  function openEdit(task: ScheduledTask) { editingTask.value = task; dialogOpen.value = true }
  ```
  模板：`<ScheduledTaskEditDialog v-model="dialogVisible" :task="editingTask" @saved="onSaved" />`；收起时清空 `editingTask`，避免下次打开串态。现有 `removeTask` 中「编辑中的任务被删先收起对话框」的判断改为 `editingTask.value?.id === id` 时同时置 `dialogOpen.value = false`。
- `onSaved(updated)`：
  - 新建成功（触发时 `editingTask.value == null`）：`activeTab.value = 'enabled'`；成功 toast 已由对话框发出，这里不重复提示。
  - 编辑成功：保持现有「完结任务被重新激活时按启停切标签并 `ElMessage.info`」逻辑不变。
  - 新任务行已由共享 `tasks`（4.2.2）插入到列表顶部，不额外调用 `fetchTasks()`（与编辑保存后只替换单行一致）。
  - **时序约束**：对话框必须保持「先 `emit('saved', created)`、再 `visible.value = false`」的顺序；`visible` 变 false 才会经 `dialogVisible` setter 清空 `editingTask`，若调换顺序面板会把新建误判成编辑（或给 `saved` 事件补 `isCreate` 第二参显式区分，实现时二选一并写清）。
- 样式：`.panel-header` 改为 flex；`.panel-header h3` 的 `margin-bottom` 由头部间距接管，避免按钮与标题错位。

#### 4.4.2 明确不改的桌面文件

- `desktop/src/components/task/SessionScheduledTasks.vue`：不改空态与列表，不加「新建」入口。
- `desktop/src/components/task/TaskInspector.vue`：不改 `showAutomationSections` / `showScheduledSection`（继续在任务数为 0 时隐藏分区；D2）。
- `desktop/src/components/ScheduledTaskPanel.vue` 的既有编辑 / 启停 / 立即执行 / 删除 / 运行记录逻辑除上述对话框可见态改造外不动。

### 4.5 CLI：`mao scheduled-task create` 与 `preview`

#### 4.5.1 `skills/mao-cli/lib/commands/scheduled-task.js`

- `HELP` 文案：
  - 用法补：
    - `mao scheduled-task create --session-id <会话 id|current> --name <名称> --prompt <提示词> --cron-expression <cron> [--once true|false] [--retry-max 0-5] [--retry-interval-minutes 1-60] [--missed-policy RUN_ONCE|SKIP]`
    - `mao scheduled-task preview --expression <cron> [--count 1-10]`
  - 删除「创建定时任务当前由 Agent 内置工具…暂未暴露 create」的说明；改为：创建仍可由 Agent 工具 `create_scheduled_task` 完成，也可用本命令手动创建；`--session-id` 必填，支持正整数或 `current`（读 `MAO_SESSION_ID`）；任务名称 ≤200 字符、提示词 ≤10000 字符；省略 `--once` 由服务端按 Cron 形态自动判定；创建即 ACTIVE。
  - 补 `preview` 说明：调用 `POST /scheduled-tasks/cron-preview`，非法表达式以正常响应返回 `valid:false` 与 `message`，CLI 不当作命令失败，退出码为 0。
- 抽出并导出纯函数（便于 node:test）：
  ```js
  /** 校验并组装 create 请求体；只做参数解析 / 范围校验，不请求网络。 */
  function buildCreateBody(flags) {
    const body = {
      sessionId: requireSessionId(flags, 'session-id', '执行会话 ID'),
      name: requireString(flags, 'name', '任务名称'),
      prompt: requireString(flags, 'prompt', '任务提示词'),
      cronExpression: requireString(flags, 'cron-expression', 'Cron 表达式'),
    };
    const once = optionalBoolean(flags, 'once');
    if (once !== undefined) body.once = once;
    // retry-max / retry-interval-minutes / missed-policy 校验与 update 同款：
    // retryMax 0-5 整数、retryIntervalMinutes 1-60 整数、missedPolicy RUN_ONCE|SKIP（大小写不敏感归一为大写）
    ...
    return body;
  }

  /** 校验并组装 preview 请求体。 */
  function buildPreviewBody(flags) {
    const expression = requireString(flags, 'expression', 'Cron 表达式');
    const count = optionalNumber(flags, 'count');
    if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10)) {
      throw createCliError('--count 必须是 1 到 10 的整数');
    }
    return count === undefined ? { expression } : { expression, count };
  }
  ```
  - `requireString` / `requireSessionId` / `optionalNumber` / `optionalBoolean` 来自 `../args`（`scheduled-task.js` 顶部补 `requireSessionId` 引入）。
  - 可靠性 flag 的校验逻辑与现有 `update` 分支保持一致（可抽出文件内 helper 同时供 `create` 与 `update` 使用，但不得改变 `update` 的既有入参 / 报错文案）。
- `create` 分支：
  ```js
  case 'create': {
    const body = buildCreateBody(flags);
    const result = await request({ ...common, method: 'POST', path: '/scheduled-tasks', body });
    outputResult(result, globals);
    return;
  }
  ```
- `preview` 分支：
  ```js
  case 'preview': {
    const body = buildPreviewBody(flags);
    const result = await request({ ...common, method: 'POST', path: '/scheduled-tasks/cron-preview', body });
    outputResult(result, globals);
    return;
  }
  ```
- `module.exports = { handle, HELP, buildCreateBody, buildPreviewBody }`。
- `skills/mao-cli/lib/cli.js:67` 命令摘要由「定时任务列表、详情、更新、删除」改为「定时任务列表、详情、创建、更新、预览、删除」。

#### 4.5.2 CLI 参数口径

| 命令 | 参数 | 规则 |
|---|---|---|
| `create` | `--session-id` | 必填；正整数或 `current`（`MAO_SESSION_ID` 缺失 / 非法时本地报错，提示显式传数字） |
| `create` | `--name` / `--prompt` / `--cron-expression` | 必填字符串，空串本地报错 |
| `create` | `--once` | 非必填布尔 `true` / `false` / `1` / `0`；不传不下发，由服务端自动判定 |
| `create` | `--retry-max` | 非必填 0–5 整数（与 update 同文案） |
| `create` | `--retry-interval-minutes` | 非必填 1–60 整数 |
| `create` | `--missed-policy` | 非必填 `RUN_ONCE` / `SKIP`（大小写不敏感） |
| `preview` | `--expression` | 必填字符串 |
| `preview` | `--count` | 非必填 1–10 整数；不传由服务端默认 3 |

- 输出：两者都走 `outputResult(result, globals)`，`--json` / `--raw` 等全局 flag 与其它子命令一致；不打印额外提示。
- 错误：本地参数错误走 `createCliError`（退出码非 0）；服务端业务错误由 `request` 既有处理输出；`preview` 的 `valid:false` 不是错误响应，仍按成功输出。
- 测试：新增 `skills/mao-cli/test/scheduled-task-create-preview.test.js`，用 `node:test` 覆盖 `buildCreateBody`（必填缺失、`--session-id current` 读取 `MAO_SESSION_ID`、`--once` 布尔、可靠性范围与 `missed-policy` 归一化、不传不出现字段）、`buildPreviewBody`（必填、`--count` 边界 1/10/越界）；测试里临时设置 `process.env.MAO_SESSION_ID` 的用例须在 `try/finally` 或 `t.after` 中还原，避免污染同进程其他用例。文件名与 `test/*.test.js` glob 一致。

### 4.6 文档与发布碎片

- `skills/mao-cli/reference/scheduled-task.md`：
  - 「模块职责」补「创建、预览」；
  - 「明确不包含」删掉「用户 REST API 暂未暴露创建 / create 直接报错」，改写为「创建入口有两类：Agent 工具 `create_scheduled_task` 与 `mao scheduled-task create`；两者共用 `ScheduledTaskService.createTask` 校验」并保留 Agent 工具边界说明；
  - 「命令选择」表新增 `scheduled-task create` 与 `scheduled-task preview` 两行；
  - 新增「命令：mao scheduled-task create」章节：用途（为本人创建任务，绑定所选会话，`agentId` 由会话推导，创建即 ACTIVE）、参数表（与 4.5.2 一致）、示例（数字会话 id 与 `--session-id current`）、REST 对照 `POST /scheduled-tasks` 及请求 / 返回形状、会话校验规则（本人、未归档主会话、`agentId` 非空；允许 LOCAL，但需设备在线时才能执行）；
  - 新增「命令：mao scheduled-task preview」章节：用途、参数表（`--expression`、`--count`）、示例、说明 `valid=false` 是正常响应；
  - 文末「Cron 预览（REST）」段把「CLI 暂未提供 `scheduled-task preview` 子命令」改为指向上面的 CLI 命令；「返回字段」补上 `once` / `retryMax` / `retryIntervalMinutes` / `missedPolicy` / `finished` / `finishedAt` / `consecutiveFailures`（与现状字段一致）。
- `skills/mao-cli/reference/desktop.md:243-245`「## 定时任务」段：补「设置 → 定时任务」页头「新建定时任务」入口、新建对话框提供执行会话选择（可搜索本人活跃主会话，显示标题 + Agent 名，LOCAL 会话提示需设备在线）、5 个常用频率预设、创建即启用并自动切到「启用中」；说明 Agent 自然语言创建仍是主路径。第 53 行对任务检查器的描述不改（D2）。
- `skills/mao-cli/business_process.md:67`「定时任务创建多由 Agent 工具 `create_scheduled_task` 完成」保留，并补半句「也可用 `mao scheduled-task create` 或桌面设置页手动创建」。
- `changelog/unreleased/2026-12-21-scheduled-task-manual-create.md`（实现时新增）：
  - `### 后端`：新增 `POST /v1/scheduled-tasks`，支持登录用户为本人主会话创建定时任务（复用现有校验与调度逻辑）。
  - `### 前端（桌面 / Web / 安卓）`：「设置 → 定时任务」新增「新建定时任务」入口，新建对话框支持选择执行会话与常用频率预设。
  - `### 终端 CLI（mao-cli）`：`mao scheduled-task create` 支持真实创建，新增 `mao scheduled-task preview`。
  - 不写版本号、不写 `##` 标题，遵循 `changelog/unreleased/README.md`。

## 5. 实现步骤

### 阶段一：后端（约 0.5 人日）

1. `backend-ts/src/schedule/scheduled-task.routes.ts`：
   - `ScheduledTaskRouteDeps` 增加 `sessionService: Pick<SessionService, 'findSession'>`；
   - 新增 `POST /v1/scheduled-tasks`（§4.1.2），含 body 类型校验、会话可执行性校验、`createTask` 调用与 `ok(task)` 返回；
   - 把可复用的 body 解析 / 会话校验写成文件内小函数，保持路由处理函数简洁。
2. `backend-ts/src/app-routes.ts:776`：注册 deps 传入 `sessionService`。
3. 更新 `backend-ts/src/permission/admin-permission-gates.spec.ts` 中三处 `registerScheduledTaskRoutes` 构造（`:179`、`:198`、`:221`），补 `sessionService` stub（`{ findSession: vi.fn() } as never`）。
4. 新增 `backend-ts/src/schedule/scheduled-task.routes.spec.ts`（Vitest + Fastify inject，mock `service.createTask` 与 `sessionService.findSession`）：
   - 成功创建：断言 `createTask` 入参 `(userId, session.agentId, sessionId, name, prompt, cron, once, reliability?)`，并断言调用 `getById(task.id)` 后返回完整行 `ok(full)`；`getById` 返回 null 时回退 `ok(task)`；
   - 不传可靠性字段时第 8 参不传 / 传空对象时行为与工具一致（按实现断言调用参数）；
   - 会话不存在 / 他人的会话 → `SESSION_NOT_FOUND` 且不调用 `createTask`；
   - 子代理 / 边路 / 已归档 / `agentId` 为空 → `PARAM_INVALID` 且不调用 `createTask`；
   - LOCAL 主会话 → 成功；
   - `sessionId` 非正整数、`name` / `prompt` / `cronExpression` 非字符串、`once` 非布尔、可靠性字段类型非法 → `PARAM_INVALID`，不调用 `createTask`；
   - 服务层抛 `BusinessException`（非法 Cron / 超长 / 可靠性越界）时错误原样透传、不落库（mock 抛错即可，真实校验由既有 service spec 覆盖）。

### 阶段二：桌面端（约 0.75 人日）

5. `desktop/src/api/index.ts`：新增 `ScheduledTaskCreatePayload`、`createScheduledTask`、`ScheduledTaskSessionOption`、`listScheduledTaskSessionOptions`（§4.2.1）。
6. `desktop/src/composables/useScheduledTasks.ts`：新增 `createTask`（§4.2.2）并加入返回对象；在 `useScheduledTasks.test.ts` 增加「创建成功后返回任务并插入共享列表顶部 / 失败返回 null 且不改列表」用例——现有 `vi.mock('../api', () => ({ api: {...} }))` 工厂需同步补 `createScheduledTask: vi.fn(...)` 导出（见 §4.2.2 测试坑）。
7. `desktop/src/utils/scheduledTaskEdit.ts`：新增 `CRON_PRESETS`、`ScheduledTaskCreateFields`、`canSubmitCreate`、`buildCreatePayload`（§4.3.3 / §4.3.4）；同步扩充 `scheduledTaskEdit.test.ts`。
8. `desktop/src/components/ScheduledTaskEditDialog.vue`：
   - 两态标题 / 告警显隐 / `resetCreateForm` / 打开时 `watch` 分支（编辑态与新建态显式分流，关闭与卸载清理两套定时器）；
   - `resetCreateForm` 复位 `previewLoading=false`、会话搜索状态（`sessionOptions` / `sessionsLoading` / `sessionsError` / `sessionsSeq++` / `cancelSessionSearch()`）；
   - 新建态「执行会话」选择器（远程搜索 + 300ms 防抖 + 空关键词重拉首屏 + 在途取消 + LOCAL 提示 + 加载失败重试 + 保留已选项）；
   - 预设 chips（两态）+ 点击立即预览；
   - `canSubmit` 与 `handleSubmit` 分支（§4.3.1），保持先 `emit('saved')` 再 `visible=false`。
9. `desktop/src/components/ScheduledTaskPanel.vue`：页头按钮、`dialogVisible` + `editingTask` 改造、`onSaved` 新建切「启用中」（§4.4.1）。
10. 自检：`cd desktop && npm run build` 与 `cd desktop && npm run test:unit`；手动检查新建 / 编辑两态、预设、LOCAL 提示、错误提示、创建后列表与标签切换、编辑态回归。

### 阶段三：CLI 与文档（约 0.5 人日）

11. `skills/mao-cli/lib/commands/scheduled-task.js`：HELP、`buildCreateBody`、`buildPreviewBody`、`create` / `preview` 分支、导出纯函数（§4.5.1）。
12. `skills/mao-cli/lib/cli.js:67` 命令摘要更新。
13. 新增 `skills/mao-cli/test/scheduled-task-create-preview.test.js`（§4.5.2）；跑 `cd skills/mao-cli && npm test`。
14. 文档同步：`reference/scheduled-task.md`、`reference/desktop.md`、`business_process.md`（§4.6）。
15. 新增 `changelog/unreleased/2026-12-21-scheduled-task-manual-create.md`。

### 阶段四：整体验证

16. 执行并记录结果（长输出先落盘再 grep 摘要，遵守仓库 `AGENTS.md`）：
    - `cd backend-ts && npm test > /tmp/backend-test.log 2>&1; echo exit=$?`（关注新增 routes spec 与既有 schedule / permission spec）；
    - `cd backend-ts && npm run build > /tmp/backend-build.log 2>&1; echo exit=$?`；
    - `cd desktop && npm run test:unit > /tmp/desktop-unit.log 2>&1; echo exit=$?`；
    - `cd desktop && npm run build > /tmp/desktop-build.log 2>&1; echo exit=$?`（必须跑 `npm run build`，不要用 `npx vue-tsc --noEmit` 替代）；
    - `cd skills/mao-cli && npm test > /tmp/mao-cli-test.log 2>&1; echo exit=$?`。
17. 手动验收按 §2.3 表逐项走一遍（可用开发后端 + 桌面 dev；不执行生产部署、不提交，除非用户另行要求）。

## 6. 落地清单

### 6.1 代码文件

- [ ] `backend-ts/src/schedule/scheduled-task.routes.ts`：deps 加 `sessionService`；新增 `POST /v1/scheduled-tasks`；body 类型校验 + 会话校验（D1：允许 LOCAL，拒绝非主会话 / 已归档 / 无 Agent / 非本人 / 不存在）+ 调 `service.createTask`。
- [ ] `backend-ts/src/app-routes.ts`：`registerScheduledTaskRoutes` 传入 `sessionService`。
- [ ] `backend-ts/src/schedule/scheduled-task.routes.spec.ts`（新增）：创建成功、会话各类非法、body 非法、可靠性透传、不落库。
- [ ] `backend-ts/src/permission/admin-permission-gates.spec.ts`：三处（`:179` / `:198` / `:221`）补 `sessionService` stub（不改原有权限断言）。
- [ ] `desktop/src/api/index.ts`：`ScheduledTaskCreatePayload`、`createScheduledTask`、`ScheduledTaskSessionOption`、`listScheduledTaskSessionOptions`。
- [ ] `desktop/src/composables/useScheduledTasks.ts`：`createTask`（成功后插入共享 `tasks` 顶部，失败返回 null）并导出。
- [ ] `desktop/src/utils/scheduledTaskEdit.ts`：`CRON_PRESETS`、`ScheduledTaskCreateFields`、`canSubmitCreate`、`buildCreatePayload`。
- [ ] `desktop/src/components/ScheduledTaskEditDialog.vue`：新建 / 编辑两态（`watch` 显式分流、`resetCreateForm` 复位 `previewLoading` 与会话搜索状态、关闭 / 卸载清理定时器）；执行会话选择器（仅新建态，支持搜索 + 空关键词重拉 + 防抖 + 在途取消 + LOCAL 提示 + 默认不选）；5 个预设 chips（两态）；新建提交分支（先 `emit('saved')` 再关闭）；编辑路径原样保留。
- [ ] `desktop/src/components/ScheduledTaskPanel.vue`：页头「新建定时任务」按钮；对话框可见态与 `task` 传参改造；新建成功切「启用中」标签；既有操作回归。
- [ ] `skills/mao-cli/lib/commands/scheduled-task.js`：`buildCreateBody` / `buildPreviewBody`、`create` / `preview` 分支、HELP 更新、导出纯函数。
- [ ] `skills/mao-cli/lib/cli.js`：命令摘要更新。
- [ ] `skills/mao-cli/test/scheduled-task-create-preview.test.js`（新增）。
- [ ] `desktop/src/utils/scheduledTaskEdit.test.ts`、`desktop/src/composables/useScheduledTasks.test.ts`：新增用例（后者需在现有 `vi.mock('../api')` 工厂补 `createScheduledTask` 导出）。

### 6.2 文档与发布

- [ ] `skills/mao-cli/reference/scheduled-task.md`：模块职责、明确不包含、命令选择表、`create` / `preview` 命令章节、Cron 预览段口径。
- [ ] `skills/mao-cli/reference/desktop.md`：「## 定时任务」段补设置页入口 / 执行会话 / 预设 / 创建后反馈。
- [ ] `skills/mao-cli/business_process.md`：定时任务创建入口口径补一句手动入口。
- [ ] `changelog/unreleased/2026-12-21-scheduled-task-manual-create.md`：后端 / 前端（桌面 / Web / 安卓）/ 终端 CLI（mao-cli）三小节。
- [ ] 不改 `docs/proposals/`（提案是历史输入）；不改 `AGENTS.md`；不新增数据库迁移、不改 `shared/contracts`、不改 admin / android。

### 6.3 明确不动的文件与行为（回归护栏）

- [ ] `desktop/src/components/task/SessionScheduledTasks.vue`、`desktop/src/components/task/TaskInspector.vue` 及其「0 条隐藏分区」逻辑。
- [ ] `backend-ts/src/schedule/scheduled-task.service.ts`（`createTask` 及其校验、调度器、重试、错过补偿、立即执行、自动暂停、运行记录）。
- [ ] `backend-ts/src/harness/tool/impl/scheduled-task-tools.ts`（Agent 工具与提示词）。
- [ ] `backend-ts/src/signal/watcher.service.ts`、`backend-ts/src/openapi/webhook-trigger.service.ts` 的会话校验。
- [ ] `desktop/src/components/ScheduledTaskPanel.vue` 的编辑 / 启停 / 立即执行 / 删除 / 运行记录行为；`ScheduledTaskEditDialog.vue` 的编辑态详情竞态校验、`onceTouched` 逻辑。
- [ ] `mao-cli` 的 `list` / `list-all` / `get` / `update` / `runs` / `run` / `delete` 既有参数与输出。

### 6.4 完成定义

- 5 条验证命令全部退出码 0，新增测试通过；
- 手动验收 §2.3 全部通过；
- 文档与 changelog 碎片已写入且未改动历史文档；不执行提交与部署（提交或部署由用户另行指示）。

## 7. 风险与回退

| 风险 | 影响 | 对策 |
|---|---|---|
| 误绑到不合适的会话 | 任务在不期望的会话中触发 | 会话选择器只列本人活跃主会话（API 已排除边路 / 子代理，前端再过滤无 Agent 项），显示标题 + Agent 名 + LOCAL 提示；后端按 D1 再校验；列表可见并可立即暂停 / 编辑 / 删除 |
| 重复提交产生两条任务 | 重复触发 | 对话框 `submitting` 守卫 + 按钮文案「保存中…」/ 禁用；按 D4 不加后端幂等（列表可见可删） |
| 新端点与 Agent 工具会话校验不一致 | 两个入口对边路 / 归档 / 无 Agent 会话的接受度不同 | 本次明确只收紧新端点（D1），服务层名称 / 提示词 / Cron / 可靠性校验完全共用；已在 §2.2 记录已知差异，后续如需统一再单独改 Agent 工具 |
| 新建态改动影响编辑态 | 既有编辑 / 重新激活 / 详情竞态回归 | `isCreate` 分支严格隔离；编辑态提交、`refreshDetail`、`resetForm` 原逻辑保留；靠既有 dialog 相关单测与手动回归兜底 |
| `ScheduledTaskPanel.vue` 打开新建时 `task` 为 null 与「关闭即清空」时序 | 新建态误触发编辑逻辑或串态 | 用独立 `dialogVisible` + `editingTask`；`onSaved` 在清空前判定新建 / 编辑；收起时清空 `editingTask` |
| `/v1/sessions` 返回会话数量较多 | 会话下拉首屏较慢 | 打开时加载一次空关键词，输入走 300ms 防抖 + 服务端 `keyword` 标题过滤；在途请求按序号丢弃；加载失败可重试，不阻断填写 |
| 新建态重开后残留预览 / 会话搜索在途状态 | 出现过期「校验中…」或旧关键词结果覆盖新结果 | `resetCreateForm` 显式 `previewLoading=false` 并 `previewSeq++`，会话搜索 `sessionsSeq++` + `sessionsLoading=false`；关闭 / 卸载调 `cancelPreview()` 与 `cancelSessionSearch()` |
| CLI `--session-id current` 在裸终端无 `MAO_SESSION_ID` | 创建失败 | 复用 `requireSessionId` 既有的明确报错，提示显式传数字 id |
| 没有数据库迁移 / 数据变更 | 无 | 回退只需撤掉新增按钮、新建分支、POST 路由与 CLI 子命令；已创建任务按现有编辑 / 删除能力处理，不影响调度器与存量数据 |

工作量预估：约 2 人日（后端 0.5 + 桌面端 0.75 + CLI / 文档 0.5 + 联调验证 0.25）。

## 8. 评审记录（2026-12-22）

### 8.1 结论

- **需求可行**：定时任务链路目前只缺手动创建入口；补齐后与信号哨兵的「新建 / 编辑」表单能力对齐，不改调度、重试、错过补偿、立即执行、自动暂停与运行记录任何语义，不做数据库迁移，复用 `ScheduledTaskService.createTask` 既有校验，影响面可控。
- **技术方案可行**：已按当前代码逐项核对关键假设：
  - `createTask`（`scheduled-task.service.ts:517-541`）的校验覆盖名称 / 提示词 / Cron / `nextFireTime` / `once` / 可靠性；返回的是内存对象、不含 DB 默认列，`getById` 走 `SELECT *` 与列表行同源 → §4.1.2 第 6 步回读成立且必要；
  - `findSession`（`session.service.ts:921`）是「不存在即 null」读路径，`findById` 已过滤逻辑删除；`Session` 类型含 `sessionType` / `status` / `agentId` / `executionMode`；
  - `GET /v1/sessions` 的 `baseSessionListQuery`（`session.service.ts:573-597`）固定排除 `SUBAGENT` / `SIDE_TASK`，未传 `status` 只取 `ACTIVE`，`keyword` 按 `title LIKE ?`；`toSessionVO`（`session-vo.ts:301-360`）返回 `sessionType`（缺省 `NORMAL`）/ `agentId` / `agentName` / `executionMode` → 会话选择器无需新端点；
  - axios 拦截器返回 `{ code, message, data }` 且 `skipErrorToast` 已有模块增强声明（`api/index.ts:7-13`），`const { data } = await api.get(...)` 的写法与现有 `listScheduledTasks` 一致；
  - CLI `requireSessionId`（`args.js:159`）已支持 `current` 读 `MAO_SESSION_ID`，`request` 支持 POST JSON body，`outputResult` / `--json` 行为不变；`reference/scheduled-task.md` 的「模块职责 / 明确不包含 / 命令选择 / Cron 预览（REST）/ 返回字段」章节均存在。

### 8.2 本次修正与补充（已写回正文）

1. §4.1.1 / §5.3 / §6.1：`admin-permission-gates.spec.ts` 实际有**三处** `registerScheduledTaskRoutes` 构造（`:179`、`:198`、`:221`，第三处是 cron-preview 用例），原写「两处」；`sessionService` 为必填 deps，三处都要补 stub，否则 tsc 直接失败。
2. §4.1.2：补白名单字段读取（请求体夹带的 `userId` / `agentId` / `status` / `id` 等一律忽略）、未传可靠性字段走 DB 默认值（回读是拿全字段的唯一途径）、`agentId` 为创建时会话快照。
3. §4.2.1：补 `listScheduledTaskSessionOptions` 的原始行类型与接口口径说明（无分页、默认 ACTIVE 主会话、`keyword` 走 `title LIKE`）。
4. §4.2.2 / §5.6 / §6.1：`useScheduledTasks.test.ts` 现有 `vi.mock('../api', () => ({ api: {...} }))` 工厂只导出 `api`；`useScheduledTasks.ts` 新增具名导入 `createScheduledTask` 后必须在工厂补导出，否则用例报 `createScheduledTask is not a function`。
5. §4.3.1：把打开分支写为显式代码（新建态不调 `refreshDetail()` / `fetchPreview()`）；`resetCreateForm` 补 `previewLoading=false`（被代次作废的在途 `fetchPreview` 不会执行 `finally` 复位，否则重开可能卡在「校验中…」）、会话搜索代次 / 状态复位、`cancelPreview` + `cancelSessionSearch`（关闭与 `onUnmounted` 都清理）。
6. §4.3.2：补清空关键词重拉首屏、`sessionsSeq` 代次丢弃旧回包、`el-option` 的 `:value` / `:label` 映射、`selectedSessionId` 清空回 `null`。
7. §4.4.1：补 `emit('saved', created)` 先于 `visible.value = false` 的时序约束（否则面板经 `dialogVisible` setter 清空 `editingTask` 后会把新建误判为编辑）。
8. §4.5.2：CLI 单测改动 `process.env.MAO_SESSION_ID` 须在 `try/finally` 或 `t.after` 还原，避免污染同进程用例。
9. 行号订正：`scheduled-task.service.ts:512-536 / 1841-1862` → `517-541 / 1851-1872`；`watcher.service.ts:1677-1713` → `1684-1713`。
10. §2.3 验收口径补两项（弹窗重开复位、请求体夹带字段被忽略）；§7 风险表补「新建态重开后残留 loading / 在途回包」风险与对策。

### 8.3 未改动但需知晓的边界

- 允许 LOCAL 会话是既定产品决策（D1）：调度侧对 LOCAL 无额外拦截，触发后沿既有消息队列等设备消费，设备长期离线时任务会等待 / 失败；提示文案已在 §4.3.2 记录。
- Agent 工具 `create_scheduled_task` 仍不做会话类型 / 归档校验（D1 明确本次只收紧新端点），两入口校验口径差异按 §2.2 保留，后续如需统一另立需求。
