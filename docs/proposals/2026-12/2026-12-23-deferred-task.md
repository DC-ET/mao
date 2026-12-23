# 提案：延迟任务——一次性定时触发

> 现有三种触发机制：即时对话、周期定时任务（cron）、条件信号哨兵。缺少「在未来某个时间点执行一次」的轻量触发。常见场景：晚上 9 点把这份报告发进飞书群、30 分钟后确认一次部署结果、今晚低谷时段跑一次数据清理。用户目前的变通方式是创建 cron 触发一次后手动删除，繁琐且失败不可见。

- 状态：已否决
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：小到中（约 2 人日；1 次迁移；backend `scheduled_tasks` 表加字段 + service 条件分支；desktop 设置页新建面板新增「单次」模式 + 聊天输入栏「定时发送」入口；mao-cli 子命令扩展；admin 只读展示）
- 关联：`backend-ts/src/schedule/scheduled-task.service.ts`、`backend-ts/db/migration/`（下一个可用号）、`desktop/src/views/settings/ScheduledTaskSettings.vue`、`desktop/src/components/task/TaskInputBar.vue`

## 1. 背景与现状

| 场景 | 现状 | 痛点 |
|---|---|---|
| 定时推送报告 | 只能用 cron 表达式（`0 21 * * *`）→ 触发一次后需手动删除 | 多余的操作，忘删则每天重复触发 |
| 延迟确认任务 | 无原生支持；用户在对话里说「30 分钟后你提醒我」→ Agent 再创建 cron | 创建路径绕，会话依赖 Agent 能力 |
| 低谷时段一次性任务 | 同上 | — |
| 信号哨兵触发后的后续动作 | 触发新会话，但不能在触发完成后安排「2 小时后再跟一次」 | — |

现有 `scheduled_task` 表有 `cron_expression`、`status`、`next_run_at`，逻辑上只处理周期型任务；服务层 `scheduledTaskService` 在每次执行后重算 `next_run_at` 并继续调度。

## 2. 目标 / 非目标

**目标**

1. `scheduled_tasks` 表新增 `task_type ENUM('CRON','ONCE')` 列（迁移，默认 `CRON`，存量不受影响）。
2. `ONCE` 任务执行完成后自动归档（`status = 'DONE'`）；执行失败后标记 `status = 'FAILED'`，不重试，不重调度。
3. 桌面端「设置 → 定时任务」新建面板增加「执行模式」切换：周期（现有 cron 编辑器）/ 单次（日期时间选择器，精确到分钟，默认 Asia/Shanghai）。
4. 聊天输入栏增加「⏰ 定时发送」按钮：点击弹出轻量时间选择器，确认后将当前输入框内容与所选时间打包为 `ONCE` 任务，绑定当前会话。
5. 内置工具 `create_deferred_task(prompt, run_at, session_id?)`，Agent 可直接创建（与 `create_scheduled_task` 共用 service，`task_type='ONCE'`）。
6. mao-cli 扩展：`mao scheduled-task create --once --at "2026-12-25 21:00" [--session SESSION_ID]`。
7. 任务列表中 `ONCE` 类型已完成/失败的归入历史记录；待执行的显示倒计时「还有 3 小时」。

**非目标**

- 不做 `ONCE` 任务失败后自动重试（需要重试用 `CRON`，或手动重建）。
- 不新增独立的「延迟任务」菜单，折入现有定时任务设置页（加类型筛选 chip 区分）。
- 不支持「执行 N 次后停止」（N≥2 的有限次数重复仍用 cron + 手动处理）。
- 不支持在创建后修改执行时间（如需修改→删除重建；已过期但未执行的视为失败）。
- 不做「时区感知提醒 UI」（统一 Asia/Shanghai，与定时任务现有口径一致）。

## 3. 方案设计

### 3.1 数据库迁移

```sql
ALTER TABLE scheduled_tasks
  ADD COLUMN task_type ENUM('CRON','ONCE') NOT NULL DEFAULT 'CRON' AFTER name,
  ADD COLUMN run_once_at DATETIME NULL AFTER task_type;

-- ONCE 任务：next_run_at = run_once_at，cron_expression 允许为空
-- 存量数据：task_type 默认 CRON，run_once_at NULL，行为不变
ALTER TABLE scheduled_tasks MODIFY COLUMN cron_expression VARCHAR(100) NULL;
```

新增索引：`(task_type, next_run_at, status)` 覆盖调度扫描。

### 3.2 后端 service 改动

`scheduledTaskService.executeTask` 执行后：
- `CRON`：重算 `next_run_at`（现有逻辑）
- `ONCE`：`status = 'DONE'`，`next_run_at = NULL`，停止调度

`scheduledTaskService.createTask`：
- 接收 `taskType` + `runOnceAt`（ISO 8601）；`ONCE` 时校验 `runOnceAt` 非空且在未来；`cron_expression` 置空。
- `nextRunAt` 直接取 `runOnceAt`。

`scheduled-task.routes.ts` `POST /v1/scheduled-tasks`：新增 `taskType` / `runOnceAt` 字段，校验联合约束（`ONCE` 必须有 `runOnceAt`，`CRON` 必须有 `cronExpression`）。

`contracts`：`ScheduledTaskDto` / `CreateScheduledTaskDto` 新增 `taskType`、`runOnceAt`。

### 3.3 桌面端

**设置页 `ScheduledTaskSettings.vue`**：新建面板新增「执行模式」radio group（周期 / 单次）；选「单次」时隐藏 cron 编辑器，显示 `<input type="datetime-local">`；任务列表新增类型标签（周期 / 单次）和倒计时展示（单次待执行时）。

**聊天输入栏 `TaskInputBar.vue`**：发送按钮左侧新增⏰图标（`title="定时发送"`），hover 悬停触发时间选择器浮层；选择时间后 → 调 `createScheduledTask({ taskType:'ONCE', runOnceAt, prompt: inputContent, sessionId })`；创建成功后清空输入框，提示「已定时，将在 HH:mm 执行」。

## 4. 改动面（预估）

| 层 | 文件 | 量级 |
|---|---|---|
| backend DB | 新迁移文件 | ~20 行 SQL |
| backend service | `scheduled-task.service.ts` 执行后分支 + 创建校验 | ~40 行 |
| backend routes | `scheduled-task.routes.ts` 字段扩展 + 校验 | ~30 行 |
| backend 测试 | `scheduled-task.service.spec.ts` ONCE 创建、执行归档、失败不重调 | ~100 行 |
| contracts | `ScheduledTaskDto` 扩展 | ~10 行 |
| desktop 设置 | `ScheduledTaskSettings.vue` 创建面板切换 + 列表展示 | ~80 行 |
| desktop 输入 | `TaskInputBar.vue` ⏰ 按钮 + 轻量时间浮层 | ~60 行 |
| mao-cli | `scheduled-task.ts` create 子命令新增 `--once --at` | ~40 行 |
| admin | `ScheduledTaskList.vue`（只读展示 task_type 列） | ~15 行 |

不涉及：android、IM 渠道、工作区文件、LLM 调用路径、成本计算。

## 5. 验收

| 场景 | 期望 |
|---|---|
| 创建 ONCE 任务，时间到达 | 执行一次，状态变 DONE，不再出现在「下次执行」计划中 |
| 执行失败 | 状态变 FAILED，不重试，界面显示失败原因摘要 |
| 聊天输入栏⏰定时发送 | 创建 ONCE 任务绑定当前会话，输入框清空，吐司提示 |
| 存量 CRON 任务 | 行为完全不变；`task_type` 列默认 CRON，不出错 |
| `mao scheduled-task create --once --at "..."` | CLI 创建成功，在设置页可见，倒计时正确 |
| `--at` 时间已过期 | 创建接口返回 `PARAM_INVALID`，友好报错 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 时钟漂移导致 ONCE 任务被跳过 | 调度扫描窗口与现有 cron 逻辑一致（提前 1 分钟内即触发）；ONCE 失败归档，用户可见 |
| 迁移 cron_expression NULL 破坏现有校验 | 存量 CRON 行仍有值，只新建 ONCE 时为空；service 层在写入前做联合校验 |
| 输入栏⏰按钮与现有发送快捷键冲突 | 只有点击图标才触发，Enter 仍是即时发送 |
| 回退 | 迁移可回滚（DROP COLUMN）；前端只新增 UI 分支，不改存量路径 |

## 7. 待决策点

1. **「定时发送」入口在输入栏的位置**：发送按钮旁边（紧贴，始终可见）vs 溢出菜单（更低干扰）？建议始终可见，视觉权重低于发送按钮。
2. **ONCE 任务失败后是否推收件箱通知**？建议与 cron 任务失败同口径：推收件箱，不主动发 IM（避免骚扰）。
