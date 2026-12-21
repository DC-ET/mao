# 提案：定时任务手动创建 —— 桌面端直达入口、常用频率预设与 CLI 补齐

> 定时任务这条链路目前「看得见、改得动、跑得了、删得掉」，唯独**建不了**：用户要在会话里用自然语言让 Agent 调 `create_scheduled_task`，用户 REST 没有创建端点，设置页与任务检查器都没有「新建」，`mao scheduled-task create` 也只回一句「暂不支持」。本提案只补「创建」这一个口子：新增 `POST /v1/scheduled-tasks`（复用现有 `ScheduledTaskService.createTask` 的校验与落库），桌面端两个入口（设置页 / 会话检查器）复用现有编辑对话框的 Cron 预览与表单，CLI 把占位报错换成真实调用。调度、重试、错过补偿、立即执行、自动暂停等执行侧逻辑一行不改；Agent 工具仍是主路径，手动入口是补充。

- 状态：待评审
- 日期：2026-12-21
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 2-2.5 人日；0 迁移；backend-ts 1 个新路由；desktop 对话框新建态 + 2 处入口；mao-cli 1 个子命令；文档同步）
- 关联：`backend-ts/src/schedule/scheduled-task.routes.ts`（无 POST 创建）、`backend-ts/src/schedule/scheduled-task.service.ts:512`（`createTask` 现成）、`backend-ts/src/harness/tool/impl/scheduled-task-tools.ts:17`、`desktop/src/components/ScheduledTaskPanel.vue:3-5,117`、`desktop/src/components/ScheduledTaskEditDialog.vue:2,275-290`、`desktop/src/components/task/SessionScheduledTasks.vue:13-16,144`、`skills/mao-cli/lib/commands/scheduled-task.js:172`、`skills/mao-cli/reference/scheduled-task.md:13`

## 1. 背景与现状

| 场景 | 现状 | 证据 |
|---|---|---|
| 设置 → 定时任务 | 列表 + 启停 / 立即执行 / 编辑 / 删除；页头只有标题，无「新建」 | `ScheduledTaskPanel.vue:3-5`（`.panel-header` 只有 `<h3>`）、`:117`（只挂编辑对话框） |
| 编辑对话框 | 标题固定「编辑定时任务」；`task` 为空直接 return；提交只走 `updateTask` | `ScheduledTaskEditDialog.vue:2`、`:275-290` |
| 会话检查器「定时任务」分区 | 只读列表 + 空态「本会话暂无绑定定时任务 / 管理全部」；没有新建 | `SessionScheduledTasks.vue:13-16`、`TaskInspector.vue:413-470` |
| 用户 REST | 只有 `GET/PUT/DELETE`、`POST :id/run` 与 `POST cron-preview`，**无创建端点** | `scheduled-task.routes.ts:31-157` |
| 服务层 | `createTask(userId, agentId, sessionId, name, prompt, cronExpression, once?, reliability?)` 已有完整校验（名称/提示词长度、cron 解析、`nextFireTime`、`once` 自动判定、重试参数范围） | `scheduled-task.service.ts:512-533`、`:261-276`、`:1841-1862` |
| Agent 工具 | 唯一创建入口；`sessionId` 取当前会话，推导 `agentId`/`userId` | `scheduled-task-tools.ts:17-125` |
| CLI | `scheduled-task create` 明确抛「暂不支持」；文档写明「用户 REST API 暂未暴露创建」 | `scheduled-task.js:172-173`、`skills/mao-cli/reference/scheduled-task.md:13` |
| 校验先例 | 信号哨兵「指定会话」校验：存在、本人、主会话（非 SUBAGENT / SIDE_TASK）、非归档、Agent 一致 | `watcher.service.ts:1684-1713` |
| 调度器 | 定时任务只认 `session_id` 执行（无「无会话」形态），执行链路从 `scheduled-task.service.ts:715` 起按 session 加锁与入队 | `scheduled-task.service.ts:715` 起 |

> 为什么补手动入口而不是让用户继续找 Agent：让 Agent 建任务仍是主路径，但当用户已经明确知道 cron、提示词、目标会话（或当前没有合适会话 / 不想多一轮对话 / 预算被拦）时，缺一个确定性入口；`mao-cli` 的文档也把这条标为「暂未暴露」而非「不做」。桌面端已有 Cron 实时预览、一次性开关、重试 / 错过补偿的高级表单，只差把「编辑」对话框扩成「新建 / 编辑」两态。信号哨兵已经有完整的「新建 / 编辑 / 复制」表单，本提案把定时任务的入口补齐到同一水平。

## 2. 目标 / 非目标

**目标**

1. 新增 `POST /v1/scheduled-tasks`（登录用户本人的任务）：入参 `{ sessionId, name, prompt, cronExpression, once?, retryMax?, retryIntervalMinutes?, missedPolicy? }`；`agentId` 由所选会话推导；校验复用 `normalizeTaskName` / `normalizeTaskPrompt` / `parseCron` / `requireNextFireTime` / `reliabilityPatch`；返回新建任务（与列表行同形）。
2. 会话可执行性校验复用哨兵口径：会话存在、归当前用户、`sessionType` 为主会话（拒绝 `SUBAGENT` / `SIDE_TASK`）、未归档；`agentId` 为空时拒绝。
3. 桌面端「设置 → 定时任务」页头新增「新建定时任务」，新建态复用 `ScheduledTaskEditDialog`（加会话选择 + 6 个字段，Cron 预览继续走既有 `POST /v1/scheduled-tasks/cron-preview`）。
4. 会话检查器「定时任务」分区新增「新建」入口：会话已预选为当前会话，不再选会话；创建成功后本分区即时刷新。
5. 对话框提供常用频率预设（每天 9 点 / 工作日 9 点 / 每周一 10 点 / 每月 1 号 9 点 / 每 30 分钟）一键填入 Cron；保存前仍走同一份预览校验（北京时间）。预设只负责填表，不引入第二套解析。
6. `mao scheduled-task create` 改为真实调用新端点（支持 `--session-id` / `--name` / `--prompt` / `--cron-expression` / `--once` / `--retry-max` / `--retry-interval-minutes` / `--missed-policy`），输出与现有子命令一致（`--json` 等全局 flag 复用）。
7. 文档同步：`skills/mao-cli/reference/desktop.md` 定时任务段、`scheduled-task.md`；实现时按仓库规则补 `changelog/unreleased/` 碎片。

**非目标**

- 不改调度器、重试 / 退避、错过补偿、立即执行、连续失败自动暂停、运行记录的任何语义与代码路径。
- 不改 Agent 内置 `create_scheduled_task` 工具与它「仅响应用户直接表达 / 禁止擅自创建」的提示词边界。
- 不做管理后台代建（需同时选用户 + 会话，权限模型另行讨论）。
- 不做「无会话目标任务」新模型；任务仍绑定会话执行（与现状一致）。
- 不做模板市场、不做任务复制、不做会话维度批量创建；不做 Cron 构造器 UI（仍手填 + 预览 + 预设）；不做时区设置（沿用服务端 Asia/Shanghai）。

## 3. 方案概要

### 3.1 后端：新增创建端点

- `scheduled-task.routes.ts` 新增 `POST /v1/scheduled-tasks`：
  - `userId = requireUserId(req, deps.jwt)`；解析并校验 body（`sessionId` 正整数、`name`/`prompt`/`cronExpression` 必填）。
  - 会话校验：路由 deps 增加会话查询（`app-routes.ts:776` 处已持有 `sessionService`，只扩路由 deps），按哨兵口径查会话并校验归属 / 类型 / 归档；`agentId = session.agentId`，为空报 `PARAM_INVALID`。
  - 调 `deps.service.createTask(userId, agentId, sessionId, name, prompt, cronExpression, once, reliability)`（有可靠性字段才传第 8 参，与工具一致）；返回 `ok(task)`。
  - 本端点只服务本人创建；`permission` 的 `scheduled-task:write` 保持只作用于现有 PUT/DELETE/run 的跨用户语义，不改变权限模型。
- Cron 非法 / 名称或提示词超长 / 重试参数越界：由 `service` 既有校验抛 `BusinessException(PARAM_INVALID)`，走统一错误出口；失败不落库。
- 首版不额外限制 `executionMode`（与 Agent 工具现状一致，见 §7 决策点 1）。

### 3.2 桌面端：新建态与两个入口

- `ScheduledTaskEditDialog.vue` 扩为两态：
  - props `task: ScheduledTask | null` 已是可空（`:129`），`isCreate = task == null`：标题切「新建定时任务」，隐藏「已完结」告警，`canSubmit` 增加「已选会话」条件；提交分支：create → `createScheduledTask(payload)`，edit → 现有 `updateTask`（原路径不动）。
  - 新建态多一个「执行会话」选择框：数据复用 `GET /v1/sessions?keyword=`（本人会话；前端按 `sessionType === 'NORMAL'` 且未归档过滤，显示标题 + 当前 Agent 名）；支持输入关键词过滤；默认值由宿主传入的 `defaultSessionId` 决定，无默认则不选。
  - 常用频率预设 chips：点击只写 `form.cronExpression` 并触发既有 `fetchPreview()`，不新写第二套校验。
- 设置页 `ScheduledTaskPanel.vue`：页头 `panel-header`（`:3-5`）右侧加主按钮「新建定时任务」；打开新建态对话框；`@saved` 复用现有 `onSaved` 刷新列表（新任务默认 ACTIVE，落「启用中」）。
- 会话检查器 `SessionScheduledTasks.vue`：空态 `auto-empty`（`:13-16`）与已有列表上方各加一个「新建」入口，点击打开新建态对话框并传 `defaultSessionId = 当前会话 id`；`@saved` 通过现有 `refresh` 事件让 `TaskInspector` 重拉本会话任务（`TaskInspector.vue:470` 附近已有 `refreshScheduledTasks`）。
- API 层 `desktop/src/api/index.ts`：新增 `createScheduledTask(payload)`（POST `/scheduled-tasks`），复用现有 `listScheduledTasks` 的视图类型；错误提示走既有 axios 拦截器，失败时对话框保持打开（与编辑态一致）。

### 3.3 CLI：可用的 `scheduled-task create`

- `skills/mao-cli/lib/commands/scheduled-task.js:172` 的 `create` 分支改为校验必填 flag 后 `POST /scheduled-tasks`，输出结果与 list/update 同格式；`--once` 布尔、数字项沿用同文件 `optionalNumber` / `optionalBoolean` 校验。
- 帮助文案与 `reference/scheduled-task.md:13` 的「暂未暴露 / 暂不支持」说明同步改成新口径；`scheduled-task.md` 命令表加 `scheduled-task create`。

## 4. 改动面（预估）

| 层 | 文件 | 改动 | 量级 |
|---|---|---|---|
| backend | `backend-ts/src/schedule/scheduled-task.routes.ts` | 新增 POST 创建 + deps 增会话查询 | ~60 行 |
| backend | `backend-ts/src/app-routes.ts` | `registerScheduledTaskRoutes` 传入会话查询 | ~5 行 |
| backend 测试 | `scheduled-task.routes.spec.ts` / 新增用例 | 创建成功、归属/类型/归档校验、非法 cron、越权会话、可靠性参数 | ~150 行 |
| desktop | `desktop/src/components/ScheduledTaskEditDialog.vue` | 新建态（标题/会话选择/提交分支/预设） | ~80 行 |
| desktop | `desktop/src/components/ScheduledTaskPanel.vue` | 页头新建按钮 + 新建态接线 | ~20 行 |
| desktop | `desktop/src/components/task/SessionScheduledTasks.vue`（+ `TaskInspector.vue` 如需） | 新建入口、`defaultSessionId`、刷新 | ~30 行 |
| desktop | `desktop/src/api/index.ts` | `createScheduledTask` + 类型 | ~15 行 |
| desktop 测试 | 新增 / 扩充 dialog 测试 | 新建提交载荷、会话校验、预设填值、编辑态不回归 | ~120 行 |
| mao-cli | `skills/mao-cli/lib/commands/scheduled-task.js` + `reference/scheduled-task.md` | `create` 子命令与文档 | ~50 行 |
| 文档 / 发布 | `skills/mao-cli/reference/desktop.md` 定时任务段、`changelog/unreleased/`（实现时） | 口径同步 | 少量 |

不涉及数据库迁移、`shared/contracts` 变更（新建请求/响应可先放路由本地类型）、admin 与 android。

## 5. 验收与测试

| 场景 | 期望 |
|---|---|
| 设置页新建：选会话、填名称 / cron / 提示词 → 保存 | 200 返回新任务，列表「启用中」出现；`nextFireTime` 与预览一致 |
| 会话检查器新建 | 会话已预选当前会话；创建后该分区出现新任务，无需刷新整页 |
| 预设「工作日 9 点」→ `0 0 9 * * MON-FRI` | Cron 输入框与预览同步更新，一次性开关保持正确 |
| Cron 如 `0 0 0 30 2 *` | 前端 `canSubmit` 拦截 / 后端 `PARAM_INVALID`，不落库 |
| 指定他人会话 / 子代理 / 边路 / 已归档 / 已删会话 | 后端拒绝并给出可读错误；不创建任务 |
| `once` 语义 | 不传时按现有 `isOneShotCron` 自动判定；显式传值优先 |
| 可靠性字段越界（retryMax=9 等） | 后端拒绝（与编辑 / 工具同文案） |
| `mao scheduled-task create ...` | 返回新任务 JSON；`list` 可见 |
| 回归 | 既有编辑 / 启停 / 立即执行 / 删除 / 运行记录、Agent 工具创建、cron-preview、单测全部不变；`cd backend-ts && npm test` 与 `cd desktop && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 误绑会话（选到不合适的会话） | 会话选择框显示标题 + Agent 名；服务端按哨兵口径拒绝非法会话；创建成功后列表可见并可立即编辑 / 暂停 |
| 重复提交产生两条任务 | 对话框 `submitting` 守卫 + 按钮 loading（编辑态已有）；不加后端幂等（列表可见可删，见决策点 3） |
| 与 Agent 工具校验口径漂移 | 会话校验复用哨兵同一口径；cron / 名称 / 可靠性全部复用 `ScheduledTaskService` 现有函数，不另写一套 |
| 新建态改动影响编辑态 | 提交分支按 `task == null` 分流；编辑态行为、payload、文案保持原样，用现有 dialog 测试兜底 |
| 回退 | 新增端点与入口均为增量，撤掉按钮 / 路由即回现状；无迁移与数据变更 |

## 7. 待决策点

1. **会话范围**：建议与哨兵对齐为「本人、主会话、未归档」；是否额外禁止 LOCAL 会话？Agent 工具现状未限制，建议首版不额外限制、保持两个创建入口一致；若后续发现 LOCAL 定时触发依赖设备在线体验差，再统一收紧。
2. **管理后台代建**：是否需要在后台为指定用户 + 会话建任务？建议二期，先只做本人入口。
3. **重复创建去重**：同一会话同名同 cron 短时间内重复创建是否提示？建议先不做，列表直接可见。
4. **CLI 是否顺带补 `scheduled-task preview`**：`reference/scheduled-task.md:214` 提到 CLI 暂无预览；可复用 `/scheduled-tasks/cron-preview` 同端点顺手补上（可选，不阻塞本提案）。
