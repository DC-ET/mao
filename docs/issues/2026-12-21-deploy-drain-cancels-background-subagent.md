# 【后端】蓝绿部署排空把在途后台子代理写成 CANCELLED 且不可恢复：主会话显示「子代理已取消」

> 发现时间：2026-12-21 23:11（用户反馈「部署后主会话说子代理被取消」）
> 现象载体：后台子代理执行 `#832`（父会话 `#3837`「查看大表清理方案」→ 子会话 `#4522`「监控归档任务#564」，agent_type=worker，invocation_type=BACKGROUND）；触发部署的会话 `#564`「重新部署下 mao」
> 严重程度：中（后台子代理被误判为取消，运行约 2 小时的工作丢失，父会话收到「已取消」通知；主会话自身可正常续跑。不破坏数据，但长任务在部署窗口会被打断且无法自动恢复）
> 当前状态：**已修复**（2026-12-22：采纳建议 2 的「取消原因」变体——不动 `ledger.terminal()` 的相位守卫（恢复续跑本身持有 `RESUMING` 相位，相位守卫会误伤），改在 `runBackground()` 与 `recoverOwned()` 的取消出口按 `AgentLoop.getCancelReason(childId)==='DRAIN'` 跳过终态写入与投递，台账保持 `RUNNING`/`RECOVERING` 待新实例按租约接管；WS 重试路径原有 `deployResume` 守卫不变。回归测试见 `background-subagent-manager.spec.ts`、`subagent-execution-recovery.service.spec.ts`）

---

## 1. 现象

部署后，主会话（父会话 `#3837`）收到后台子代理的完成通知，正文是「后台子代理（worker）已取消：后台子代理已取消」。该子代理实际是被部署排空打断，并非用户取消。子会话 `#4522` 相位停在 `RESUMING`，父会话 `#3837` 已 `COMPLETED`。

## 2. 现场证据

### 2.1 数据库（生产只读）

`subagent_execution` 行 `#832`：

| 字段 | 值 |
| --- | --- |
| id | 832 |
| parent_session_id | 3837 |
| child_session_id | 4522 |
| agent_type / invocation_type | worker / BACKGROUND |
| status | CANCELLED |
| result | 后台子代理已取消 |
| delivery_status | DELIVERED |
| started_at | 2026-12-21 21:13:56 |
| completed_at | 2026-12-21 23:11:40 |

`session` 相关行：

| id | phase | session_type | source | title |
| --- | --- | --- | --- | --- |
| 3837 | COMPLETED | NORMAL | web | 查看大表清理方案 |
| 4522 | RESUMING | SUBAGENT | web | 监控归档任务#564 |
| 564 | COMPLETED | NORMAL | feishu | 重新部署下 mao |

注意：子会话 `#4522` 停在 `RESUMING`，而对应 `subagent_execution #832` 已是终态 `CANCELLED`——二者状态不一致。

### 2.2 旧实例后端日志（`/opt/mao/backend-ts/logs/backend-ts-9080.log`）

```
23:10:54.070 INFO  Deploy switched traffic to port 9081; draining this instance on port 9080
23:11:34.162 WARN  停机时仍有 2 个执行未收尾，尝试标记 RESUMING: 4522,564
23:11:39.172 WARN  停机取消后仍有执行未退出: 4522,564
23:11:40.679 INFO  Ignoring terminal transition for draining session: sessionId=4522, to=CANCELLED
```

关键点：

- 排空确实把 `4522`（后台子代理子会话）和 `564`（主会话）都标成 `RESUMING` 并发了 `DRAIN` 取消；
- `564` 是主会话，新实例续跑后 `COMPLETED`，符合「中断可续跑」预期；
- `4522` 是后台子代理子会话：`23:11:40` 会话相位守卫已把「`4522 → CANCELLED`」忽略（所以会话停在 `RESUMING`），但 `subagent_execution #832` 仍被写成终态 `CANCELLED`。

## 3. 触发条件

1. 通过蓝绿部署（`restart.sh` → `scripts/lib/blue-green.sh`）重启，旧实例进入 drain 窗口（默认 60s，`MAO_BLUE_GREEN_DRAIN_SEC`）；
2. 该窗口内旧实例上存在**正在运行的后台子代理**（`BACKGROUND` / `FOLLOWUP`）；
3. drain 宽限期（`drainGraceMs`，默认约 40s）到期仍未收尾 → 触发停机中断收尾，后台子代理子会话被纳入列表并连带其 `subagent_execution` 被写成终态 `CANCELLED`。

## 4. 根因

本质：**蓝绿排空的语义是「中断、稍后由新实例续跑」，但后台子代理这条链路把「中断」降级成了「取消」，且抢先把 `subagent_execution` 落成终态，导致恢复链路无从接手。**

### 4.1 停机「在途会话」把子代理子会话也包含进来

- `backend-ts/src/app-shutdown.ts`：`listInFlightSessionIds()` = `agentLoop.listActiveSessionIds()` ∪ `wsHandler.listActiveExecutionSessionIds()`；
- `backend-ts/src/harness/core/agent-loop.ts` `listActiveSessionIds()` 返回 `cancelFlags.keys()`；
- 后台子代理在 `BackgroundSubagentManager.runBackground()` 里为子会话 `registerCancelFlag(childId)`，子会话因此进入 `cancelFlags`，被当成「普通在途主执行」一起收尾。

### 4.2 排空只置内存 flag + 标 RESUMING，靠「相位守卫」在恢复端还原「中断」语义

- `deploy-interrupt.ts` `interruptDrainingExecutions()`：先 `markInterruptedIfActive`（写会话相位 `RESUMING`），再 `requestCancel(sessionId, 'DRAIN')`（置内存取消标志）；
- `session.service.ts:2151` `markInterruptedIfActive` → `markPhaseIfIn(RESUMING, ['RUNNING','RESUMING'])`；
- 进程即将销毁，无法原地「暂停」一个正在跑的循环再迁移到新进程继续，唯一可行的手段就是「置取消标志让循环干净退出」。因此「中断」复用了「取消」这套原语；而「中断 vs 取消」的真实语义，要靠**恢复链路**用「会话相位=RESUMING」去还原——主会话就是这么圆回来的（`task-terminal.service.ts` 的 `finishExecution` 见此相位会忽略终态，见 4.3）。

### 4.3 关键缺口：会话相位守卫不保护 `subagent_execution` 台账

- 会话相位层有守卫：`backend-ts/src/session/task-terminal.service.ts:140-146` `finishExecution()`：`if (previous.phase === 'RESUMING')` → 打日志 `Ignoring terminal transition for draining session` 并 `return`，不再把会话写成 `CANCELLED`（日志 `23:11:40.679` 即此守卫命中，会话 `#4522` 因此停在 `RESUMING`）。
- 但 `subagent_execution` 台账是**另一条独立落库路径，没有这个守卫**：
  - `BackgroundSubagentManager.runBackground()` 中，`cancel.get()` 为真 → 直接给 `status='CANCELLED', result='后台子代理已取消'`；
  - 收尾走 `complete()` → `subagentExecutionMapper.updateTerminal()`（= `subagent-result-ledger.ts` `terminal()`，`:267-299`），直接 `UPDATE subagent_execution SET status='CANCELLED'`，**既不检查子会话相位是否为 `RESUMING`（排空中断），也没有任何 drain 守卫**；
  - `terminal()` 的唯一前置判断是 `row.status ∈ {RUNNING,RECOVERING} && lease 有效 && owner/token 匹配`，drain 时这些全部满足（旧实例仍持有租约），于是正常写入终态。
- 结果：会话相位被守卫保成 `RESUMING`，而台账被写成 `CANCELLED`——**两层状态不一致**。

### 4.4 恢复链路按台账 `status` 判定，于是永不恢复

- `backend-ts/src/harness/delegate/subagent-execution-recovery.service.ts` `recover()` 顶部：`if (!['RUNNING','RECOVERING'].includes(execution.status ?? '')) return;`——已是 `CANCELLED` 直接跳过；
- `subagent-recovery-coordinator.ts` 的 background 分支只在 `!leaseLive` 时才 enqueue，且即便 enqueue，`recover()` 又会因 `CANCELLED` 跳过；
- 最终新实例不恢复该子代理，只把「已取消」结果投递回父会话（`subagent-result-delivery.service.ts` `deliverBackground()`）。

## 5. 影响面

- 部署窗口内所有**正在运行的后台子代理**（`BACKGROUND` / `FOLLOWUP`）都会被误取消；长任务（本例运行约 2 小时）工作丢失、无法自动恢复。
- 子会话相位停留在 `RESUMING`（孤儿），既不续跑也不被正常收尾。
- 触发与部署频率、长任务占比正相关：只在「部署那一刻正好有后台子代理在跑」时命中，属于低频但每命中一次就丢一份真实工作。
- 主会话本身不受损（可正常续跑），故问题较隐蔽，容易被忽略。

## 6. 修复建议（本次不修复）

方向（择一或组合）：

1. **停机时排除后台子代理子会话**：`listInFlightSessionIds()` 过滤掉 `session_type=SUBAGENT` / 存在在途 `subagent_execution` 的 child，不对其 `markInterruptedIfActive + requestCancel('DRAIN')`；旧实例退出后由新实例按 `subagent_execution` 租约恢复（`subagent-recovery-coordinator` 的 background `!leaseLive` 分支本就具备接管能力）。
2. **给台账终态写入补同样的 drain 守卫**：`ledger.terminal()` / `complete()` 在子会话相位为 `RESUMING`（排空中断）时不写 `CANCELLED` 终态，保留 `RUNNING` 让新实例恢复；或把取消原因持久化（如 `cancel_reason='DRAIN'`），让恢复逻辑区分「部署排空的中断」与「用户主动取消」——前者允许恢复，后者保持取消。
3. **补回归测试**：父会话 `COMPLETED` + 后台子代理 `RUNNING` 时触发部署 shutdown，断言 `subagent_execution` 不被写成 `CANCELLED`、子会话不残留孤儿 `RESUMING`；租约失效后新实例能恢复执行、产生 `subagent_result_event`、最终唤醒父会话。

## 7. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 蓝绿 drain 默认 60s / 排空调度 | `scripts/lib/blue-green.sh:10`（`MAO_BLUE_GREEN_DRAIN_SEC:=60`）、`:362`、`:436`、`:512` |
| 旧实例收到切流后主动 shutdown | `backend-ts/src/harness/core/deploy-drain-watcher.ts`（`poll()` → `shutdown()`） |
| 停机收集在途会话 + 宽限收尾 | `backend-ts/src/app-shutdown.ts`（`listInFlightSessionIds`、`settleInFlightExecutions`、`drainGraceMs`） |
| 在途会话集合含子代理子会话（根因入口） | `backend-ts/src/harness/core/agent-loop.ts` `listActiveSessionIds()`（返回 `cancelFlags.keys()`）；`harness/delegate/background-subagent-manager.ts` `runBackground()` 里 `loop.registerCancelFlag(childId)` |
| 排空中断：标 RESUMING + DRAIN 取消 | `backend-ts/src/harness/core/deploy-interrupt.ts` `interruptDrainingExecutions()` |
| 标记会话 RESUMING | `backend-ts/src/session/session.service.ts:2151` `markInterruptedIfActive()` |
| 会话相位守卫（保住会话、救不了台账） | `backend-ts/src/session/task-terminal.service.ts:140-146` `finishExecution()` |
| 后台子代理被写成 CANCELLED | `backend-ts/src/harness/delegate/background-subagent-manager.ts` `runBackground()`（`cancel.get()` → `status='CANCELLED', result='后台子代理已取消'`） |
| 台账终态写入（无 drain 守卫） | `backend-ts/src/harness/delegate/subagent-result-ledger.ts:267-299` `terminal()`；入口 `subagent-execution.mapper.ts:171` `updateTerminal()` |
| 恢复只认 RUNNING/RECOVERING | `backend-ts/src/harness/delegate/subagent-execution-recovery.service.ts` `recover()` 顶部 |
| 后台恢复按租约失效入队 | `backend-ts/src/harness/delegate/subagent-recovery-coordinator.ts` |
| 取消结果投递父会话 | `backend-ts/src/harness/delegate/subagent-result-delivery.service.ts` `deliverBackground()` |
