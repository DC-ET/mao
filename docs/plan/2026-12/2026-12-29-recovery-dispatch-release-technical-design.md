# 崩溃恢复完成后主动释放调度占用（修复自引用部署后「正在结束本轮」长留）技术方案

- 日期：2026-12-29
- 状态：**设计 / 已评审并修订（2026-12-29），尚未实施**（本文仅为方案，不含代码改动；行号对应工作区与线上 `/opt/mao` 当前版本 `main@5ef31888`，2026-12-29 15:06；该版本已含 `e3db33fe`「回复结束后先交还执行权」。评审时基于工作区 `main@d7f1bedc` 复核，涉及的 `crash-recovery-runner.ts` / `session-dispatch-coordinator.ts` / `app-lifecycle.ts` 与 `5ef31888` 一致）
- 关联现象：会话 #2576 内让 Agent「再重新部署下前后端服务」，部署完成、回复与复制/点踩栏均已落定后，底部「正在结束本轮…」仍停留较久；任务卡显示已执行 7 步、耗时 8 分 41 秒。
- 关联文档：`docs/plan/2026-12/2026-12-19-interrupted-tool-call-recovery-technical-design.md`（被中断工具调用的恢复感知，同属自引用部署/崩溃恢复链路）；方向二「自部署命令脱离旧 unit cgroup」见 §10，本期不做。

## 评审结论（2026-12-29）

- **需求可行**：根因链（孤儿 `active_run_id` + 恢复终态不释放 + 租约/sweep/重连补偿）与线上日志、代码一致；修复只补「恢复终态后按旧 runId CAS 代际释放」这一步，不改前端判定、WS 协议、DB 结构、租约与 sweep 保护，风险可控、可 revert。
- **评审修订的 5 处方案缺陷**（正文已直接改掉）：
  1. `runRecovery` 内**不存在 `awaitingHandoff`**（它是 `streaming-ws-handler.ts` 的概念）：删除该守卫，runner 侧只用已提交的 phase 判定，交接窗口改由「重查 phase 仍为 `RESUMING` 则跳过」兜住（覆盖排空/交接与 catch 路径）。
  2. 释放时机从 `finally`（`extra.complete/cancel/fail` 之后）**提前到每次 `finishExecution` 返回后立即执行、早于 `extra.*`**：否则飞书/钉钉进度卡 PATCH 这类外部调用会把 IDLE 广播和「正在结束本轮」收起继续往后拖（与 `e3db33fe` 把 `finishDispatch` 提前的动机一致）。
  3. 终态判定改写为**释放前重查一次已提交 phase**，outcome 直接取该终态（COMPLETED/FAILED/CANCELLED）：不再依赖 `terminalPhase` 默认值 `FAILED`，也不会在「phase 已 COMPLETED 但后半段抛错」时误以 FAILED 释放（会把队列门禁置 pause）。
  4. 旧 runId 字段名已确认是 **`activeRunId`**（`SessionMapper.selectById` → `db.queryOne` → `toCamel`），删除 snake_case 兜底与 §11.1 的悬而未决。
  5. 补充「为什么必须走 `finish` 而不是直接 UPDATE」的账本理由（`ledger.finishRun` 按旧 runId 结算恢复期间以旧 `active_run_id` 认领的子代理结果事件；`recoverQueueClaim` 回收未交接的队列认领），并写明残留边界：旧实例在 `finishExecution` 之后、`finishDispatch` 之前被杀的「phase 已终态 + 锁残留」不会进入 `runRecovery`（相位不在允许集），仍由租约 TTL + sweep 兜底，本期不处理。

## 0. 结论与拟定决策

根因不是普通收尾慢，而是**自引用蓝绿部署打断了正常的执行权释放，崩溃恢复续跑完成后又没有补还调度锁**：旧实例 9081 在 drain 宽限后被 systemd 强杀，WS `finally` 里的 `finishDispatch(RELEASED)` 没跑完，`session.active_run_id` 残留为孤儿租约；新实例 9080 的崩溃恢复能把会话续跑到 COMPLETED，但恢复路径不持有旧 runId、`TaskTerminalService` 也没有 dispatch 协调器依赖，无法主动清锁，只能等 120s 租约过期后由协调器 `sweep()` 在「phase 已终态」时兜底回收并广播。前端有 dispatch 快照时只认 `mainState !== 'IDLE'`，于是回复已落定、相位已 COMPLETED，状态行仍显示「正在结束本轮…」，若 IDLE 广播再错过 electron 重连窗口，还要等重连快照补偿。

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 根因定性 | 孤儿 `active_run_id` 租约 + 崩溃恢复完成路径不释放调度占用；**不是** `e3db33fe` 的回归——那次修的是「正常收尾时外部卡片/回写慢」，覆盖不到「进程被强杀、finally 未执行」与「恢复路径不收敛旧租约」。 |
| D2 | 释放原语 | **复用现有 `SessionDispatchCoordinator.finish(sid, runId, outcome)` 的 CAS 代际释放**，不新增「按 sessionId 无条件清空」的 SQL。`release` 的 `WHERE active_run_id=?` 归属校验天然幂等、不会误杀易主后的新执行。 |
| D3 | 旧 runId 来源 | 恢复入口 `runRecovery` 本就 `selectById` 读了 session 整行；在恢复开始时把 `active_run_id` 快照为 `recoveredRunId` 带到终态。恢复流程不 `tryStart`，恢复期间该值稳定。不新造 runId、不依赖旧实例内存。 |
| D4 | 挂钩位置与时序 | 在 `crash-recovery-runner.runRecovery` 内，**每次 `finishExecution(终态)` 返回后立即**调用 `releaseOnce`（`await` 注入的 `releaseDispatch(sid, recoveredRunId, outcome)`），早于 `extra.complete/cancel/fail`（外部 IM 卡片调用）与 `finally` 的 `onExecutionFinished`（内含 `autoConsumeQueue`）。先还锁再接力队列，否则旧锁会让队列消费的 `tryStart` 失败；且不被卡片收口的网络耗时拖住 IDLE 广播。 |
| D5 | 安全守卫 | `releaseOnce` 先重查一次 session phase，**仅当 phase 已是终态（COMPLETED/FAILED/CANCELLED）、非 `deployResume`、且 `recoveredRunId` 非空** 才以该 phase 作为 outcome 调释放；phase 仍为 `RESUMING`（排空/交接窗口）或仍是活动相位（恢复异常未落终态）直接跳过，交回 handoff/sweep/下一轮恢复。同一轮只放一次（局部 `released` 标记）。CAS 不匹配（锁已被 sweep 清掉或已易主新 runId）时 `finish` 内部 0 行返回，不报错、不误杀。 |
| D6 | outcome 映射 | 不再由调用方假设：释放前重查到的已提交终态即 outcome——`COMPLETED` 置 `dispatch_paused=0`，`FAILED` 置 1，`CANCELLED` 沿用现有口径（`stopped_run_id` 命中或 FAILED 置 1，否则保持 `row.dispatchPaused`）；同时执行 `ledger.finishRun(sid, outcome, tx, recoveredRunId)` 与 `recoverQueueClaim`。 |
| D7 | 改动面 | 后端：`crash-recovery-runner.ts`、`app-lifecycle.ts`（装配），不改 `session-dispatch-coordinator.ts`（复用 `finish`）；补单测。**不改**前端判定、WS 协议、DB 结构、租约 TTL、sweep 周期；不加功能开关（回滚走 revert）。 |
| D8 | 前端 | 本期不改。后端在恢复终态后尽快 `finish` → `notify → broadcastDispatch(IDLE)` 后，现有 `mainState` watcher 与重连 `session_snapshot`/`snapshotsFor` 补偿即可让状态行消失。若上线后仍有极端错过实时帧的残留反馈，再单开前端乐观兜底（非本期）。 |
| D9 | 不做（方向二） | 不解决「自部署 shell 仍在旧后端 transient unit 的 cgroup 内、drain `systemctl stop` 会把部署命令一起杀」这一自引用中断源头；那是方向二（独立 `systemd-run --scope` 脱离旧 unit / drain 前识别在跑的自部署并等待），另文设计。本期只让「被中断后的恢复收尾」正确且及时。 |
| D10 | 已知残留边界（不做） | 旧实例在 `finishExecution` 落终态之后、`finishDispatch` 之前被强杀，DB 会是「phase 终态 + `active_run_id` 残留」。该相位不在 `runRecovery` 允许集内（不会走本文新增的释放点），仍由租约 120s + sweep ≤30s 兜底（现有行为）；`e3db33fe` 已把 `finishDispatch` 提前到卡片/来源回写之前，窗口很小，本期不扩展 sweep 提前清终态锁（lease TTL 同时是正常收尾尾部的保护缓冲）。 |

## 1. 问题陈述

### 1.1 用户可见现象

- 会话 #2576，15:06 左右发出「再重新部署下前后端服务」；Agent 在该会话内执行 `/opt/mao` 的前后端构建与蓝绿重启。
- 部署回复正文、验证结果、复制/点踩/Fork/分享操作栏均已出现，任务卡显示「已执行 7 个步骤，任务耗时 8 分 41 秒」；但底部羽毛状态行仍显示「🪶 正在结束本轮」，输入框区提示「正在运行，消息将进入队列…」，停止按钮仍在。等待一段时间（或客户端重连）后才恢复。

### 1.2 线上日志时间线（2026-12-29，会话 2576，日志 `/opt/mao-data/logs/`）

| 时间 | 事件 | 来源 |
|---|---|---|
| ~15:06:31 | 收到部署指令，Agent 在旧实例 **9081** 上跑构建/部署 shell | `backend-ts-9081.log` |
| 15:07:36 | 新实例 **9080** 启动；`Scheduling deferred crash recovery in 60s after blue-green drain` | `backend-ts-9080.log` |
| 15:07:37.857 | nginx 切流到 9080；旧实例 9081 `Deploy switched traffic ... draining this instance on port 9081`，主动断开飞书/微信/钉钉 bot WS；但 2576 的 Agent 循环仍在 9081 执行部署（15:07:40 LLM 响应头、15:07:41 `Created shell session: sh-2576-...-58df3a53`） | 9081 日志、`blue-green-drain.log` |
| 15:08:18.049 | `停机时仍有 1 个执行未收尾，尝试标记 RESUMING: 2576` | 9081 日志 |
| 15:08:23.067 | `停机取消后仍有执行未退出: 2576`；systemd stop 超时后强杀旧 unit，旧 WS `finally` 的 `finishDispatch(RELEASED)` 未跑完，`active_run_id` 残留 | 9081 最后两行、`blue-green.sh` `bg_stop_unit` |
| 15:08:23~24 | nginx 记录 electron/cli 旧 WS（101，75MB 级长连接）结束；约 1s 后 electron 重连到 9080，`WS stream registered ... clientType=electron clientVersion=0.0.546`；重连快照读到 DB 残留 phase=RESUMING→RUNNING、`active_run_id` 非空，`mainState=RUNNING` | `/var/log/nginx/access.log`、9080 日志 |
| 15:08:37 / 15:08:52 | 新实例两次 `Postponing deferred crash recovery: deploy still in flight ... (status=switched)`。让路闸门 = drain 60s + grace 60s；RESUMING 孤儿阈值 45s、RUNNING 120s，sweep 30s | 9080 日志、`deploy-lock.ts`、`crash-recovery-runner.ts:86-106,226-231` |
| 15:10:36.494 | `Found 1 orphan session(s) outside deploy window, initiating recovery` → `filled 1 missing tool output(s)`（补被 kill 的部署 shell 占位）→ `飞书恢复进度卡片无映射` → `starting recovery execution` | 9080 日志 |
| 15:10:41~15:15:05 | 恢复续跑（`resumedAfterInterrupt`）重新检查/重跑被中断的构建发布：多个 shell，最长 `sh-2576-...-99b90439` 15:12:15→15:14:59（约 2 分 44 秒）。对应回复中「admin 首次构建又被服务重启中断，重跑后正常发布」 | 9080 日志 |
| 15:15:12.362 | `Session 2576: recovery completed`；`finishExecution(COMPLETED)` 落库 phase、发 `session_status(COMPLETED)`，但**不释放 `active_run_id`** | 9080 日志、`crash-recovery-runner.ts:588-597` |
| 15:15:49 / 15:15:52 | electron 新 WS 连接/重连注册（`WS stream registered ... electron`），靠重连 `session_snapshot`/dispatch 快照补偿终态与 IDLE，状态行随后消失 | nginx access、9080 日志 |
| 收尾状态 | `active-backend-port=9080`；`deploy.lock` = `{"oldPort":9081,"newPort":9080,"status":"drained","drainSec":60}`；9081 unit 已停、端口无监听 | 运行时文件、`ss`、`systemctl` |

### 1.3 根因链（代码级）

1. **执行权用 session 行上的 run 锁表示**：`active_run_id` 非空即占用，`composeSnapshot` 以 `busy = !!row.activeRunId || isActivePhase(row.phase)` 计算 `mainState`（`session-dispatch-coordinator.ts` `tryStart:108`、`composeSnapshot` 约 `:236`）。
2. **正常释放路径被强杀打断**：WS 执行体 `finally` 中 `deployResume`/交接分支之后，本应 `await finishDispatch(sid, timing.runId, ...)`（`streaming-ws-handler.ts:2436-2442`），再做进度卡收口、来源回写、队列接力。旧实例在 drain 60s 后被 SIGTERM→SIGKILL，进程消失，这一步与后续 `dispatch.finish` 事务都没执行，留下 `active_run_id=旧runId` 与停在最后续租时刻的 120s 租约。
3. **崩溃恢复不还这把锁**：恢复用新 `executionId=randomUUID()`（`crash-recovery-runner.ts:526`）作为 harness 执行身份，恢复路径不 `tryStart`、内存无旧 runId；终态走 `taskTerminal.finishExecution`（`:590`），而 `TaskTerminalService` 构造依赖中没有 dispatch 协调器（`task-terminal.service.ts:66-82`）；`onExecutionFinished` 装配回调只做定时任务收敛、`autoConsumeQueue`、删飞书卡片、IM 接力（`app-lifecycle.ts:163-181`），也没有 `dispatch.finish`。
4. **唯一兜底是租约过期 + sweep，且恢复期间不能抢**：协调器 `sweep()` 每 30s 扫过期租约（`session-dispatch-coordinator.ts:283-320`），但有保护 `if (isActivePhase(row.phase) && row.dispatchKind !== 'RESULT_WAKE') return`（约 `:296`）。恢复进行中 phase=RUNNING 不清；要等 `15:15:12` phase 落 COMPLETED 且租约已过期，下一次 sweep（≤30s）才清 `active_run_id`、`revision+1`、`notify → broadcastDispatch`。若该 IDLE 广播发出时 electron WS 正处于旧连接已断/新连接未注册的窗口（nginx 与 9080 日志显示重连注册在 15:15:49/52），实时帧错过，只能等重连快照补偿。
5. **前端只认 dispatch 快照**：`isMainBusy` 在有 dispatch 时 `return input.dispatch.mainState !== 'IDLE'`（`desktop/src/utils/sessionRunState.ts:11-17`）；`shouldShowRunIndicator` 同口径（`runIndicator.ts:35-38`）。相位已终态而 `mainState` 仍 RUNNING 时，`runIndicatorStatus` 命中终态分支返回「正在结束本轮…」（`runIndicator.ts:98-100`，文案 `:54`）。终态 phase watcher 与 `mainState==='IDLE'` watcher 见 `useChat.ts:907-951`。

**为什么「有时候」才久**：普通蓝绿/重启时旧实例上没有在跑的执行，drain 宽限内正常退出、秒级切流，几乎无感；只有**自引用部署**（在会话里重启/部署自己的后端）必然命中「旧实例仍有执行 → kill → RESUMING → 延迟恢复让路约 2 分钟 → 续跑被中断的构建数分钟 → 终态后租约/sweep/重连补偿」整条链路。

## 2. 目标与边界

### 2.1 目标

1. 崩溃恢复（含蓝绿排空后续跑、失败批量恢复、子代理父会话恢复）走到真正终态后，**立即、幂等、代际安全地**释放旧实例遗留的 dispatch 调度占用（`active_run_id`/租约/等待位），并经现有 `notify → broadcastDispatch` 推送 IDLE，使前端「正在结束本轮…」状态行在回复落定后尽快消失，不再依赖 120s 租约 + 30s sweep + 重连补偿。
2. 恢复完成后的队列接力（`autoConsumeQueue`、IM drain、定时任务收敛）不再被残留 `active_run_id` 阻塞：先还锁，再接力。
3. 复用现有 `dispatch.finish` 的 CAS 归属校验、账本结算（`ledger.finishRun`）、队列认领回收（`recoverQueueClaim`）、`dispatch_paused` 口径与 revision/广播机制，不新造一套清字段逻辑。

### 2.2 不改变 / 非目标

- **不改**正常 WS 执行体的收尾顺序（`e3db33fe` 已把 `finishDispatch` 提前到进度卡/来源回写之前，本期不动）。
- **不改**崩溃恢复的候选收集、孤儿/RESUMING 阈值、蓝绿 defer/补扫、`CrashRecoveryRunner` 调度节奏；不改租约 TTL（120s）、sweep 周期（30s）、deploy 让路闸门（drain 60s + grace 60s）。这些是防双跑的既有保护，本期只补「终态主动释放」这一缺失动作，不削弱兜底。
- **不改**前端判定、WS 协议、`SessionDispatchSnapshot` 结构、DB 表结构（无新迁移）。
- **不解决方向二**：自引用部署的 cgroup 自杀（部署 shell 仍在旧 transient unit 内，drain `systemctl stop` 连带杀掉）。见 §10，另文设计。
- 不做前端乐观超时兜底（D8）；若后端及时释放后仍有极端「终态广播恰好断线且重连快照也错过」的残留，再单开。
- 不引入功能开关；回滚走 revert。

## 3. 方案原理

### 3.1 锁模型与「为什么不能按 sessionId 无条件清空」

调度协调器在 `session` 行上维护执行锁（`session-dispatch-coordinator.ts`）：

- `tryStart` 在事务内 `SELECT ... FOR UPDATE`，要求 `!row.activeRunId`，写入新 `runId`、`dispatch_owner`、`dispatch_kind`、`dispatch_lease_until = NOW(3)+120s`、`dispatch_revision+1`（`:105-126`）。
- `finish(sid, runId, outcome)` → `release` 在事务内重读行并做**代际 CAS**：`if (row?.activeRunId !== runId) return;`，随后 `ledger.finishRun`、`recoverQueueClaim`（AUTO_DRAIN/MANUAL_PROMOTE）、`UPDATE ... SET active_run_id=NULL, dispatch_owner=NULL, dispatch_kind=NULL, dispatch_waiting=0, dispatch_lease_until=NULL, dispatch_revision=dispatch_revision+1, dispatch_paused=? WHERE id=? AND active_run_id=?`（`:128-156`）。
- 租约由内存 `reservations` 心跳 `renew()` 续租；旧实例被杀后心跳消失，租约到期，`sweep()` 可回收（`:271-320`）。

最直觉的修法「恢复完成时 `UPDATE session SET active_run_id=NULL WHERE id=?`」是**错误**的：`active_run_id` 是代际锁，恢复终态把 phase 改成 COMPLETED 的同一瞬间，用户可能立即发下一条消息；若清锁与新执行 `tryStart`/sweep 回收/RESULT_WAKE 接力发生竞态，无条件清空或用「终态后重新查到的 active_run_id」去 finish，都可能把**新执行刚拿到的锁**当成残留释放，导致调度误判空闲、队列并发消费、双跑。现有 `release` 的 `WHERE active_run_id=?`、`liveSourceBindings`/`cancelFlags` 的对象身份判定，都是为「迟到的旧执行体不得清掉新执行」这同一类竞态设计（`streaming-ws-handler.ts:2430-2435` 注释）。本期必须继承该安全模型。

### 3.2 关键洞察：缺的只是「旧 runId」，而它在恢复开始时是确定且稳定的

`dispatch.finish(sid, runId, outcome)` 本身就是安全的 CAS 释放，且不依赖调用方在 `reservations` 中（`finish` 开头 `this.reservations.get(sid)===runId` 才删一个本就不存在的 key，无副作用，`:130`）。崩溃恢复路径之所以没释放，是因为：

1. 它没有旧实例内存里的那个 runId；
2. 但旧 runId **持久化在 `session.active_run_id` 列上**，而恢复入口 `runRecovery` 本就 `selectById` 读了 session 整行（`crash-recovery-runner.ts:518-525`）。runner 已有 duck-typing 读调度字段的先例（`'dispatchKind' in session`、`session.dispatchLeaseUntil`，`:49-55`、`:520`）。

恢复流程**不调用 `tryStart`/`reserveDispatch`**，因此整个恢复续跑期间 `active_run_id` 不会被恢复自身改写——在恢复开始时把它快照为 `recoveredRunId`，终态时把它喂给 `dispatch.finish`，就等于**替被 kill 的旧实例补跑了那次没跑完的 `finishDispatch(RELEASED/终态)`**。

> 字段名已核对：`SessionMapper.selectById` 就是 `findById`（`session.repository.ts:202`）→ `db.queryOne` → `toCamelList`（`db.ts:77`），整行键名均为 camelCase，故键是 `activeRunId`（与 runner 现有 `dispatchKind` / `dispatchLeaseUntil` duck-typing 同源）。`Session` 接口未声明该字段，按结构断言读取：`(current as Session & { activeRunId?: string | null }).activeRunId ?? null`；不做 snake_case 兜底、不新增查询。
>
> 另一个必须走 `finish` 而非手写 `UPDATE session SET active_run_id=NULL` 的理由：`release` 事务内的 `ledger.finishRun(sid, outcome, tx, runId)` 会按旧 runId 结算「恢复续跑期间以旧 `active_run_id` 认领的子代理结果事件」（`CLAIMED → ACKED/PENDING`；FAILED 时 HELD）；`recoverQueueClaim` 回收尚未交接到 RUNNING 的队列认领。手写清字段会把这两笔账漏掉，恢复期间运行/产出的子代理结果会挂死。

### 3.3 并发安全矩阵

终态释放调用 `finish(sid, recoveredRunId, outcome)` 时，按 DB 实际状态：

| 终态释放时的实际情况 | `release` CAS 行为 | 结果 |
|---|---|---|
| 旧孤儿锁仍在，`active_run_id === recoveredRunId`（最常见） | 匹配，执行账本结算 + 清锁 + `revision+1` + `notify/signal` | 正常释放，广播 IDLE，队列可接力 |
| sweep 已抢先回收（锁为 NULL 或已被 RESULT_WAKE 换成别的） | `row.activeRunId !== recoveredRunId`，`return`，0 行 | 幂等，不报错、不重复结算 |
| 用户新消息已 `tryStart`，锁易主为新 runId | `newRunId !== recoveredRunId`，0 行 | **不误杀新执行**；新锁由新执行自己的 finally 释放 |
| 恢复被用户/排空取消（非 deployResume） | 释放前重查到 phase=CANCELLED，以 `CANCELLED` 走同一 CAS；匹配才清，`stopped_run_id` 命中则置 `dispatch_paused=1` | 与正常取消收尾口径一致 |
| 恢复 catch 异常但已落终态（如 phase 先被写成 COMPLETED，后半段投递抛错） | 释放前重查 phase 为 COMPLETED，以 `COMPLETED` 释放，不置 pause | 账本/门禁与实际终态一致 |
| 恢复 catch 异常且 phase 仍是活动态（RUNNING/RESUMING 未完成转换） | 释放前重查不是终态 → **跳过释放** | 锁留给 handoff/sweep/下一轮崩溃恢复，不制造「无锁但 RUNNING」的中间态 |
| deployResume（蓝绿排空续跑）/ 交接窗口（phase 仍为 `RESUMING`） | 跳过主动释放 | 维持现状：phase 保持 RESUMING，交给 handoff 或 sweep，避免破坏双实例交接 |

### 3.4 为什么挂钩在 runner 终态、且在队列接力之前

- **只有 runner 同时拿得到 `recoveredRunId` 与准确的 `terminalPhase`**。现有 `onExecutionFinished?(sessionId, userId, phase)` 回调签名没有 runId，且飞书（`app-feishu-handler.ts:428`）、钉钉（`dingtalk/runtime.ts:402`）、WS 装配（`app-lifecycle.ts:163`）多处实现；把 runId 塞进该回调会扩散签名改动并让 IM 通道承担不属于它的释放职责。因此用**独立的构造注入回调** `releaseDispatch`，由 `app-lifecycle.ts` 装配为 `(sid, runId, outcome) => d.dispatch.finish(sid, runId, outcome)`，runner 只在自己确定的终态点调用。
- **顺序必须先于 `autoConsumeQueue`**。`onExecutionFinished` 装配体里 `void d.wsHandler.autoConsumeQueue(sessionId, userId)`（`app-lifecycle.ts:169`）是 fire-and-forget；而队列消费出队前的 `tryStart` 要求 `!row.activeRunId`（`session-dispatch-coordinator.ts:108`）。旧孤儿锁未清时，恢复后若有排队消息/IM 入站，`tryStart` 返回 null，接力被卡，要等 sweep。先 `await releaseDispatch(...)` 清锁并 `revision+1`，再触发 `autoConsumeQueue`/`drainNextIfPending`，队列才能正常出队；`finish` 成功后的 `signal`（COMPLETED）本身也会触发 `reconcile → canAutoDrain → hooks.drain`（`:133`、`:160-185`、`create-app.ts:1600`），与显式接力方向一致、互为兜底而非重复消费（协调器 `dirty/handling` 与 `tryStart` 的 `activeRunId` 互斥、`wsHandler.autoConsumeDispatching` 去重保证单跑）。
- **顺序还必须早于 `extra.complete / cancel / fail`**。这三者是飞书/钉钉进度卡的外部 PATCH，可能抖动或超时；若把释放留在 `finally`（在它们之后），IDLE 广播会被卡片网络耗时拖住，用户仍会多等一段「正在结束本轮…」。因此在每个 `finishExecution(终态)` 返回后**立刻**调 `releaseOnce`，再走 `extra.*` 与 `finally` 的 `onExecutionFinished`；释放自身 try/catch + warn，失败不影响卡片收口。

## 4. 改动点明细

> 行号以 `main@5ef31888` 为基线，实施时以当前代码为准；本文只描述意图与契约，不含最终代码。

### 4.1 `backend-ts/src/harness/core/crash-recovery-runner.ts`

1. **构造依赖新增可选释放口**（`CrashRecoveryRunner` 构造参数列表，约 `:115-135`，与 `onExecutionFinished`/`subagentCoordinator` 同区）：
   ```ts
   /**
    * 崩溃恢复已提交终态后，代际安全地释放旧实例遗留的 dispatch 租约。
    * 入参 runId 为恢复开始时快照的 activeRunId；outcome 取释放前重查到的已提交终态。
    * 实现必须复用 dispatch.finish 的 CAS；runId 不匹配时静默 0 行返回，不得抛错打断收尾。
    */
   releaseDispatch?: (
     sessionId: number,
     recoveredRunId: string,
     outcome: 'COMPLETED' | 'FAILED' | 'CANCELLED',
   ) => Promise<void>;
   ```
   （恢复终态只会是上述三种，不传 `RELEASED`——那是 WS handoff 路径的口径。）设为可选：批量失败恢复、单测手工构造 runner 等没有协调器的场景保持现状（不释放，退回 sweep 兜底），不强制改全部 new 点。

2. **恢复开始快照旧 runId**：在 `runRecovery`（`:518` 的 `current` / `:537` 之后的 `session = current`）通过 `dispatchBlocksRecovery` 与 `allowedPhases.includes(current.phase)` 早退校验之后、进入 try 执行前，读一次整行上已有的 camelCase 字段：
   ```ts
   // 旧实例被强杀时遗留的调度 runId；恢复不 tryStart，该值在本次恢复期间稳定。
   // mapper 整行经 toCamel（db.ts:77）返回，键为 activeRunId；Session 接口未声明，结构断言读取。
   const recoveredRunId: string | null =
     (current as Session & { activeRunId?: string | null }).activeRunId ?? null;
   ```
   不做 snake_case 兜底（见 §3.2 注）。`dispatchBlocksRecovery` 已对 `dispatchKind==='RESULT_WAKE'` 与有效租约做了不重放保护（`:49-55`、`:520`），能进到执行的通常是旧实例已死、租约已过期的孤儿；快照仅用于终态 CAS，不改变这些准入判断。

3. **终态释放，紧跟 `finishExecution`、先于 `extra.*` 与队列接力**：用局部 `released` 标记 + 一个 `releaseOnce()` 收口函数，在每条落终态的路径上、`finishExecution(...)` 返回后**立即** `await` 调用；**不要**等到 `finally`（那时 `extra.complete/cancel/fail` 的外部 PATCH 已先 await 完），也**不要**放到 `onExecutionFinished` 之后：
   - 成功：`finishExecution(... 'COMPLETED')` → `await releaseOnce()` → `extra.complete(...)`；
   - 非 deployResume 的取消：`finishExecution(... 'CANCELLED')` → `await releaseOnce()`（现有 `extra.cancel` 在 finish 之前，可不改顺序）；
   - catch：`extra.fail/onError` → `finishExecution(... 'FAILED', failMessage)` → `await releaseOnce()`；
   - LOCAL 不可达早退：`finishExecution(... 'FAILED', reason)` → `await releaseOnce()` → `return`（finally 仍会走）。
   - `releaseOnce` 契约：
     ```ts
     let released = false;
     const releaseOnce = async (): Promise<void> => {
       if (released || recoveredRunId == null || this.releaseDispatch == null) return;
       released = true;
       try {
         // 释放前重查已提交 phase：只有终态才放；RESUMING（排空/交接窗口）与仍活跃的相位跳过，
         // 交回 handoff / sweep / 下一轮崩溃恢复（覆盖 catch 路径会话恰在排空窗口被标 RESUMING 的情况）。
         const phase = (await this.sessionService.getSession(sessionId)).phase;
         if (phase !== 'COMPLETED' && phase !== 'FAILED' && phase !== 'CANCELLED') return;
         harnessLog('info', `Session ${sessionId}: releasing recovered dispatch run=${recoveredRunId} outcome=${phase}`);
         await this.releaseDispatch(sessionId, recoveredRunId, phase);
       } catch (e) {
         harnessLog('warn', `release dispatch after recovery failed sid=${sessionId}`, e);
       }
     };
     ```
   - **不依赖 `terminalPhase` 默认值**，也不单独判 `deployResume`：`deployResume===true` 时现有逻辑本就不调 `finishExecution`、不调 `onExecutionFinished`（`:580-617`），也就不会调 `releaseOnce`；`RESUMING` 与仍活跃的相位由上面的重查 phase 兜住。`runRecovery` 里**没有** `awaitingHandoff`（那是 `streaming-ws-handler.ts:2315` 的执行体变量），不要照搬该守卫。
   - 释放失败只 warn，**不得**阻断 `extra.*`、`onExecutionFinished`、卡片收口与异常上抛——释放是收尾增强，不是新的失败源；同一轮靠 `released` 只放一次。
   - **不**以 `userId != null` 作为释放前提：锁是 session 级，装配层 `dispatch.finish` 只按 `sid + runId` CAS、不依赖 userId；无 userId 的异常/系统会话若有残留锁同样应释放（现有 `onExecutionFinished` 的 `userId != null && !deployResume` 条件不变，只管后续接力）。

   语义上等价于替旧实例补跑一次 `finishDispatch`：
   ```ts
   // 由 releaseOnce 内部执行（released 保证一轮一次；phase 重查保证只对已提交终态释放）
   await this.releaseDispatch(sessionId, recoveredRunId, committedPhase);
   // finally 继续照旧：
   if (userId != null && !deployResume) {
     try { await this.onExecutionFinished?.(sessionId, userId, terminalPhase); } ...
   }
   ```
   注意现有 `finally` 里 `onExecutionFinished` 的条件仍是 `userId != null && !deployResume`（`:615-620`），本期不改；释放已由 `releaseOnce` 在它之前 `await` 完成。

4. **不改动** `notifyClient` 的 `session_status` 终态事件（`:630` 起）与 `TaskTerminalService.finishExecution`：phase 落库、citations 先于终态事件、WS 广播等既有顺序保持不变。释放 dispatch 是额外一步，其自身的 `notify → broadcastDispatch` 负责把 `mainState=IDLE` 推给在线客户端。

### 4.2 `backend-ts/src/app-lifecycle.ts`（装配）

在 `new CrashRecoveryRunner(...)` 的参数末尾（`d.localToolSessions` 之后，约 `:159-185`）补一个实参，把协调器接进恢复内核：

```ts
async (sessionId: number, runId: string, outcome: 'COMPLETED' | 'FAILED' | 'CANCELLED') => {
  // 复用协调器 CAS 释放：runId 不匹配（已被 sweep 清/易主新执行）时 finish 内部 0 行返回。
  await d.dispatch?.finish(sessionId, runId, outcome);
},
```

- `d.dispatch` 即 `create-app.ts:1249` 创建的 `SessionDispatchCoordinator`，其 `hooks.notify = sid => wsHandler.broadcastDispatch(sid)`（`create-app.ts:1599`）已接好，`finish` 成功后会自增 revision 并广播，无需在装配回调里再手动发 WS。
- `d.dispatch` 可能在极早期未装配（可选链 `?.`）；此时跳过，退回 sweep 兜底，与 D7 可选依赖一致。
- 不要把释放塞进现有 `onExecutionFinished`（`:163-181`）：那里没有 runId，且 `autoConsumeQueue` 是 `void` 异步；释放必须在它之前 `await` 完成（见 §3.4），所以用独立回调由 runner 在正确时序点调用。

### 4.3 `session-dispatch-coordinator.ts`：原则上不改

- 直接复用 `finish(sid, runId, outcome)`（`:128`）与私有 `release`（`:144-156`）。其 CAS、`ledger.finishRun`、`recoverQueueClaim`、`dispatch_paused`、revision 自增、`signal/notify` 已满足全部需求。
- 是否在日志/指标上区分「恢复释放」与「正常释放」：**不新增协调器 API/薄封装**（避免无谓抽象）；区分靠 runner 侧 `releaseOnce` 内已有的一行 `harnessLog('info', 'releasing recovered dispatch run=... outcome=...')`。
- **不**改 `sweep()` 的 `isActivePhase` 保护（`:296`）：恢复进行中 phase=RUNNING 不允许 sweep 抢锁，是防双跑的关键；主动释放只发生在恢复已到终态之后，与该保护不冲突。

### 4.4 前端、协议、DB

- 无改动。后端 `finish` 提交后 `broadcastDispatch` 推 `mainState:'IDLE'`、`canSendNow:true`、新 `revision`；前端 `applySessionDispatch` 的 revision 守卫（`desktop/src/stores/session/list.ts:74-78`）接受更新快照，`isMainBusy`/`shouldShowRunIndicator`（`sessionRunState.ts:11`、`runIndicator.ts:36`）随即转 false，状态行与停止按钮消失、输入框恢复。错过实时帧时，重连 `session_snapshot`（`streaming-ws-handler.ts:1897-1912` 注释明示终态也随快照带回）与 REST `snapshotsFor` 首屏回填兜底。
- 无 DB 迁移、无新 WS 事件、无 `LlmCallScene`/跨端枚举改动。

## 5. 恢复终态时序（改后）

```text
旧实例 9081（在会话 2576 内自部署）
  蓝绿 drain 60s → systemctl stop → SIGTERM/SIGKILL
    └─ WS finally 的 finishDispatch(RELEASED) 未跑完
       DB 残留：phase=RESUMING→(新实例恢复置)RUNNING，active_run_id=旧runId，租约 120s

新实例 9080
  启动 deferred recovery；deploy 让路（drain60+grace60）+ RESUMING 孤儿阈值 45s
  sweepOrphans → recoverSession → runRecovery(sid)
    current = selectById(sid)
    recoveredRunId = (current as { activeRunId?: string }).activeRunId ?? null   ← 恢复开始快照（camelCase）
    （恢复不 tryStart；且 phase∈RUNNING/RESUMING 时 sweep 的 isActivePhase 保护
      不会清此锁，故恢复期间 recoveredRunId 稳定）
    updatePhase RUNNING → harnessService.execute(..., {resumedAfterInterrupt:true})
      ├─ 成功：finishExecution(COMPLETED) → releaseOnce() → extra.complete
      ├─ 非排空取消：finishExecution(CANCELLED) → releaseOnce()
      ├─ 异常：extra.fail → finishExecution(FAILED) → releaseOnce()
      └─ LOCAL 不可达：finishExecution(FAILED) → releaseOnce() → return
    releaseOnce（首次调用即置 released）:
      phase = getSession(sid).phase（重查已提交相位）
      phase ∈ {COMPLETED, FAILED, CANCELLED} 且 recoveredRunId 非空且 releaseDispatch 已注入
        → await releaseDispatch(sid, recoveredRunId, phase)
            └─ dispatch.finish → release CAS：
                 active_run_id===recoveredRunId ? 清锁+账本+revision+1+notify
                 : 0 行（已被 sweep 清 / 已易主新 runId），幂等 no-op
      否则（RESUMING 交接窗口 / 仍活跃 / 读失败）跳过，交回 handoff/sweep/下一轮恢复
      （任何异常只 warn，不影响 extra.* 与下方 finally）
    finally:
      if (userId != null && !deployResume)
        onExecutionFinished → autoConsumeQueue / 删卡片 / IM drain / 定时收敛
```

终态后 `dispatch.finish` 的 `notify/signal` → `broadcastDispatch(sid)` 推 `mainState:'IDLE'`；在线 electron 即时收起「正在结束本轮…」，断线期间由重连 `session_snapshot` 与 REST `snapshotsFor` 按 revision 补偿。

## 6. 测试计划

后端单测（Vitest），主要落在 `crash-recovery-runner.spec.ts` 与 `session-dispatch-coordinator.spec.ts`，必要时 `app-lifecycle` 装配测试：

1. **恢复完成主动释放**：RUNNING/RESUMING 孤儿恢复成功，`finishExecution(COMPLETED)` 后以快照的旧 `activeRunId` 调用 `releaseDispatch`/`dispatch.finish`，outcome=COMPLETED；协调器侧断言 `active_run_id` 置 NULL、`dispatch_owner/dispatch_kind/dispatch_waiting` 清空、`dispatch_revision+1`、`notify`/广播被触发、`dispatch_paused=0`。
2. **CAS 不匹配幂等**：终态时若 `active_run_id` 已为 NULL（sweep 抢先）或已是另一个新 runId（用户新消息 tryStart 易主），`finish`/`release` 0 行返回、不抛错、不结算新执行账本、不清新锁；runner 不因此进入 catch/FAILED。
3. **调用时序**：用调用顺序数组断言 ① `releaseDispatch` 的 await 完成早于 `extra.complete`（成功路径）与 `onExecutionFinished`/`autoConsumeQueue`；② 同类 `extra.cancel`/`extra.fail` 路径释放也在 `finishExecution` 之后立即发生；③ 旧锁存在时 `autoConsumeQueue` 不再因 `tryStart` 失败而空转；④ 同一轮只调用一次 `releaseDispatch`。
4. **outcome 来自已提交 phase**：成功 COMPLETED；非 deployResume 取消 CANCELLED；execute 抛错且 `finishExecution(FAILED)` 落库后为 FAILED；另覆盖「`finishExecution(COMPLETED)` 已落库但之后抛错」→ 释放前重查 phase=COMPLETED，以 COMPLETED 释放且 **不** 置 `dispatch_paused=1`。
5. **deployResume / 交接不释放**：`isDeployResumingPhase` 为真（排空续跑）或重查 phase 仍为 `RESUMING`（含 catch 路径在排空窗口抛错）时，不调用 `releaseDispatch`、不改变 RESUMING/交接语义、不触发取消/接力（对齐现有 `:580-620` 分支与 `streaming-ws-handler.ts:2424-2442`）。
6. **无旧 runId / 无协调器**：`activeRunId` 本就为空（IM 直跑、老会话）或 `releaseDispatch` 未注入（可选依赖）时，恢复与 `onExecutionFinished` 正常完成，不报错，退回 sweep 兜底。
7. **已终态 / 活动相位早退**：`finishExecution` 对已 COMPLETED/RESUMING 的让路早退（`task-terminal.service.ts` 既有 `isTerminalPhase`/RESUMING 忽略）时，释放以重查到的真实 phase 为准；`dispatchBlocksRecovery` / 相位不匹配早退与「异常后 phase 仍是 RUNNING」两种情况均不调用 `releaseDispatch`；`activeRunId` 以 camelCase 结构化读取（runner 注入的 session 行只有 `activeRunId`，不带 snake_case 键也能通过）。
8. **释放异常隔离**：`releaseDispatch` 抛错被吞为 warn，`extra.complete`/`onExecutionFinished` 与恢复返回值仍正常完成。
9. 协调器既有 `finish`/`release`/`sweep`/`tryStart` 测试保持全绿，不削弱 `isActivePhase` 防抢锁保护。

运行：`cd backend-ts && npm test`（落盘日志再看摘要）、`npm run build`（tsc）。本期无前端改动，desktop/admin build 非必需；若顺带改了装配类型导致跨端契约变化才跑 `npm run build`。

## 7. 发布与验证

- 改动仅后端 TS，无 DB 迁移、无协议变更；随正常后端蓝绿发布（`scripts/restart-backend.sh` → `backend-ts/restart.sh`）。
- **注意自引用**：在 mao 会话里发布后端本身就是一次方向二描述的自部署，会再次经历 drain/恢复；建议挑无重要在跑任务的窗口，或由外部终端/管理后台触发，避免"被修复的链路"在发布当口又被自引用中断干扰判断。发布后观察 `/opt/mao-data/logs/backend-ts-*.log`：
  - 正常：普通会话结束不再有长留「正在结束本轮」；
  - 自部署/重启场景：恢复完成日志后应紧跟 dispatch 释放/广播（或 CAS no-op），不再出现要等租约+sweep 的空窗；`deploy.lock` 终态 `drained`、旧端口 unit 已停。
- 回归：普通问答、工具调用、子代理等待/唤醒、飞书/钉钉/微信通道执行与进度卡、定时任务/哨兵触发、排队消息自动接力。

## 8. 风险与回滚

- **主要风险：误释放新执行的锁（双跑/队列并发）**。由 §3.1/§3.3 的 CAS 代际校验 + 释放前重查已提交 phase（只对终态放，RESUMING/活动相位跳过）+ 仅在 `finishExecution` 返回后调用控制；测试 2/4/5/7 专门锁死。`release` 的 `WHERE active_run_id=?` 不匹配即 0 行，是最后一道闸。
- **次要风险：释放抛错影响收尾**。`releaseOnce` 整体 try/catch、失败仅 warn，不阻断 `extra.*`、`onExecutionFinished`、卡片收口；最坏退回现状（等 sweep），不劣化。
- **已确认不存在的风险项**：恢复期间 `phase` 处于 RESUMING/RUNNING（活跃相位），`sweep()` 的 `isActivePhase` 保护不会抢清锁；释放只发生在 `finishExecution` 已把 phase 写成终态之后，此时即使 sweep 抢先清锁，CAS 也只会 0 行 no-op。在 `finishExecution` 落终态～`releaseDispatch` 的短窗口里用户新消息 `tryStart` 也拿不到锁（`active_run_id` 仍是旧值），不会出现「释放了新执行」的竞态；sweep 若抢先清掉，则新执行可能已拿到新 runId，CAS 仍不匹配，安全。
- **可选依赖缺失**：`releaseDispatch` 可选、`d.dispatch?.` 可选链，未装配时行为同今天（sweep 兜底）。
- **回滚**：纯增量挂钩，revert 对应提交即可；无 DB/协议/前端回滚负担。回滚后回到"终态后等租约过期 + sweep + 重连补偿"的现状，不产生脏数据（`active_run_id` 本就有 TTL 与 sweep 回收）。

## 9. 已核对的关键代码事实（评审基线 `main@5ef31888`）

- 前端判定：`desktop/src/components/chat/runIndicator.ts:35-38,54,98-100`；`desktop/src/utils/sessionRunState.ts:11-17`；终态/IDLE watcher `desktop/src/composables/useChat.ts:907-951`；dispatch revision 守卫 `desktop/src/stores/session/list.ts:74-78`。
- 调度协调器：`backend-ts/src/session/session-dispatch-coordinator.ts` `tryStart:105-126`、`finish:128-142`、`release:144-156`、`composeSnapshot`（busy/mainState）、`renew:271-281`、`sweep:283-320`（`isActivePhase` 保护约 `:296`）、`DispatchStateRow.activeRunId:17`。
- 崩溃恢复：`backend-ts/src/harness/core/crash-recovery-runner.ts` 构造 `:115-135`、调度常量 `:86-106`、`runRecovery` 读行/早退 `:518-526`、执行与终态 `:560-620`、`notifyClient` `:630+`、`dispatchBlocksRecovery` `:49-55`。**无 `awaitingHandoff` 变量**（该名仅存在于 `streaming-ws-handler.ts:2315` 的执行体）；`finishExecution` 在 `runRecovery` 里共 4 处：LOCAL 不可达 FAILED（`:540`）、取消 CANCELLED（`:586`）、成功 COMPLETED（`:590`）、catch FAILED（`:609`）。
- 整行映射：`SessionMapper.selectById` → `SessionRepository.findById`（`session.repository.ts:202`）→ `db.queryOne`（`toCamelList`，`db.ts:77`），所以调度字段键为 `activeRunId` / `dispatchKind` / `dispatchLeaseUntil`；`session/types.ts` 与 `harness/deps.ts` 的 `Session` 接口未声明 `activeRunId`（需结构断言或扩展声明）。`ledger.finishRun`（`subagent-result-ledger.ts:192-216`）按 `runId` 把 `CLAIMED` 结果事件置 `ACKED/PENDING` 或 `HELD`，`recoverQueueClaim`（`message-queue.repository.ts:8-22`）只回收仍为 `CLAIMED` 的队列认领。
- 终态服务无 dispatch 依赖：`backend-ts/src/session/task-terminal.service.ts:66-82`（构造）、`finishExecution:104-208`（RESUMING/已终态让路、phase、citations、`session_status` 广播）。
- 装配：`backend-ts/src/app-lifecycle.ts:159-185`（`new CrashRecoveryRunner` 与 `onExecutionFinished`：reconcile、`autoConsumeQueue`、删卡片、IM drain）；`backend-ts/src/create-app.ts:1249`（协调器创建）、`:1596-1602`（hooks：`notify=broadcastDispatch`、`drain=autoConsumeQueue`、`wake`）。
- 正常 WS 收尾顺序（本期不改，仅对照）：`backend-ts/src/session/ws/streaming-ws-handler.ts:2401-2470`（资源清理、deployResume/交接分支、先 `finishDispatch` 后卡片/回写/接力）、`finishDispatch:836-842`、重连终态快照 `:1897-1912`。
- 部署/排空：`/opt/mao/scripts/lib/blue-green.sh`（drain 60s、`bg_stop_unit` systemctl stop、transient unit `Restart=on-failure`）、`backend-ts/src/harness/core/deploy-lock.ts`（`shouldDeferAllRecoveryDuringDeploy`、drain/grace、`isDrainingInstance`）。
- 线上日志证据：`/opt/mao-data/logs/backend-ts-9081.log`（15:07:37 drain、15:08:18/23 未收尾强杀）、`backend-ts-9080.log`（15:07:37 deferred、15:08:37/52 让路、15:10:36 orphan recovery、15:15:12 recovery completed、15:15:52 electron 重连注册）、`blue-green-drain.log`、`/var/log/nginx/access.log`（15:08:23 旧 WS 结束、15:15:49 electron 重连）。

## 10. 方向二（本期不做，仅记录边界）

自引用部署的中断源头：Agent 的部署 shell 虽经 `restart.sh` `setsid` 脱离云会话进程组，但仍运行在旧后端的 transient systemd unit（`mao-backend-<port>-*.service`）cgroup 内；drain 60s 后 `bg_stop_port → systemctl stop` 会连同该 unit 的所有进程（含正在跑构建/发布的部署脚本及其子 shell）一起终止，导致"部署后端的动作被本次后端重启杀死"，再由崩溃恢复续跑、重跑被中断的构建（本次 8 分 41 秒的主要耗时与"admin 首次构建被重启中断"皆源于此）。

候选方向（另文设计，不在本期）：

1. 自部署命令经独立 `systemd-run --scope --unit=mao-self-deploy-<ts>`（或 `setsid` + 独立 cgroup/`systemd-run --slice`）脱离旧后端 unit，使 drain 停旧实例时不杀部署脚本；部署脚本自身负责新实例健康检查、切流与旧实例 drain。
2. 或 drain/停机前识别"本会话触发的部署 run 仍在执行"，延长 drain 宽限并等待部署完成再停旧实例（复杂度高，且等待期间旧实例仍承载流量与执行，需评估双跑与回滚）。
3. 配套：被中断工具轮的恢复感知已由 `2026-12-19-interrupted-tool-call-recovery-technical-design.md` 处理（补占位 + 中断告知 + 自重启提示），与本期释放锁互补。

方向一（本文）修"被中断后的执行权泄漏与收尾卡顿"，方向二修"自部署为什么会被中断、需要恢复续跑"；两者可独立交付，方向一风险与改动面更小，建议先行。

## 11. 实施时仍需注意（评审已定稿）

1. **旧 runId 字段名（已定）**：`SessionMapper.selectById` 整行经 `toCamel`（`db.ts:77`）返回，键就是 `activeRunId`；用结构断言 `(current as Session & { activeRunId?: string | null }).activeRunId ?? null` 读取，不写 snake_case 兜底，不新增查询。若实施时顺手把 `activeRunId?: string | null` 补进 `harness/deps.ts` 的 `Session` 接口（与既有 `stoppedRunId` / `dispatchRevision` 同区）也可以，但非必需。
2. **终态判定（已定）**：不依赖 `terminalPhase` 默认值，也不存在 `awaitingHandoff`；`releaseOnce` 内重查 `getSession(sessionId).phase`，仅 `COMPLETED/FAILED/CANCELLED` 才调 `releaseDispatch(sid, recoveredRunId, phase)`，用该 phase 作 outcome；`RESUMING`、仍活跃或读失败均跳过。**注意 `finishExecution` 对已终态/RESUMING 会静默早退**，所以不要用「是否调用过 `finishExecution`」判断，用重查 phase。
3. **释放与 `autoConsumeQueue` 的时序（已定）**：释放紧跟每个 `finishExecution` 返回后 `await`（在 `extra.*` 与 `finally` 的 `onExecutionFinished` 之前）。`onExecutionFinished` 内部仍是 fire-and-forget 接力；`dispatch.finish(COMPLETED)` 的 `signal → reconcile → hooks.drain` 与显式 `autoConsumeQueue` 并发不会重复出队（协调器 `activeRunId` + `tryStart` 互斥、`wsHandler.autoConsumeDispatching` 去重），测试 3 覆盖调用顺序即可。
4. **`finishRecovered` 薄封装（已定：不加）**：直接 `d.dispatch.finish`；日志区分靠 runner 侧 `harnessLog('info', ...)` 打 `releasing recovered dispatch run=<oldRunId> outcome=<phase>`（`releaseOnce` 内已写），不新增协调器 API。
5. **实施时顺手核对一处注释**：`recoverQueueClaim` 注释「只回收尚未交给 RUNNING 续跑的本轮认领」——恢复续跑若对应 AUTO_DRAIN/MANUAL_PROMOTE，交接发生在旧实例；若旧实例在交接前死掉，该会话相位不会是 RUNNING/RESUMING（不会进入 `runRecovery`），由 sweep 回收；恢复终态释放时 `recoverQueueClaim` 对已 `DELETED` 的队列行是 no-op，行为正确，无需改。

