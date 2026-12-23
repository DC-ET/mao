# Bug: LLM stream ECONNRESET 导致 spawn_subagent 卡死，会话永久死锁

**状态**：已驳回（2026-12-23）  
**日期**：2026-12-23  
**严重程度**：高（会话无法恢复，必须手动修数据库）  
**复现会话**：#2692  
**涉及模块**：`harness/core/`（agent loop）、`LlmAdapter`（流处理）、`session-dispatch-coordinator`、`subagent-result-ledger`

---

## 驳回结论（2026-12-23）

**驳回**：所述「LLM stream ECONNRESET 未传播 → spawn_subagent 挂起 → stop 失效 → 会话永久死锁」链路不成立，不修代码，不执行文中临时 SQL。

核查依据：

- 日志中 21:13:40–41 的三条 `read ECONNRESET` 来自微信 Bot 账号监控长轮询（`weixin/monitor.service.ts:171`），不是 LLM 请求；该时段 LLM 侧无 error / retry / timeout 日志。
- 用户点停止后取消正常生效：`21:17:18.013 LLM call failed Cancelled by user`、`21:17:18.058 Agent loop round 3 cancelled by user for session 2692`。
- 21:17:20 用户编辑消息重发，新 run 正常执行；21:42:48 会话 `COMPLETED`（当前 DB：`active_run_id=NULL`、`dispatch_paused=0`）。
- 文中 DB 快照的 `active_run_id` 是重发后的新 run、`stopped_run_id` 是停止的旧 run，`RUNNING` + lease 续租是活跃运行的正常状态，不是死锁；`release()`（`session-dispatch-coordinator.ts:133-138`）在 `COMPLETED` 时会把 `dispatch_paused` 置 0，`FRESH_USER` 也不受 `dispatch_paused` 门禁。
- 代码与实测：headers 后流中断会经 `callback.onError` 抛回 agent loop（模拟 socket reset 59ms 内报「模型流式响应已中断」），取消约 2s 内退出，且有 `streamIdleTimeoutSeconds`（默认 300s）兜底；`spawn_subagent` 本身不调用 LLM。
- 真实存在的仅为：21:13:24–21:17:18 上游 LLM 流收到 response headers 后约 4 分钟无数据输出（体验问题），用户手动停止后恢复。

以下为原始报告，仅作留档。

---

## 现象

用户在会话中发送消息，Agent 读取文件后调用 `spawn_subagent` 派出子代理。前端工具行显示「正在启动后台子代理」并持续转圈（实测 1m47s 以上），底部状态栏显示「正在运行，消息将进入队列」。用户点击停止按钮后，会话仍卡在 RUNNING 状态，无法接收新消息，子代理始终未创建。

---

## 根因

### 时序还原

| 时间 | 事件 |
|------|------|
| 21:12:57 | 用户发消息，Agent Loop 启动新 run（`active_run_id = e58c3a63`） |
| 21:13:16 | Agent 读完文件，LLM 开始生成，调用 `spawn_subagent` |
| 21:13:24 | 后端收到 LLM response headers（`phase=response_headers`） |
| 21:13:40 | 账号监控连接 ECONNRESET（3个账号同时断开） |
| 21:13:45 | connect success / ws reconnect（底层重连） |
| ~21:13:xx | 用户点击停止按钮，`ledger.stop()` 执行：`dispatch_paused=1`、`stopped_run_id=e58c3a63`、`task_epoch+1` |
| 此后 | `active_run_id` 未被清除，lease 每 ~20s 续租至 21:20:47+ |
| 全程 | `subagent_execution` 表中无任何 2692 的记录 |

### 核心问题

LLM stream 在收到 response headers 后发生网络中断（ECONNRESET），但错误没有正确传播回 Agent Loop，导致当前轮次无法终止，`release()` 永远不被调用。

具体表现：

1. **`spawn_subagent` 工具调用永久挂起**：`spawn_subagent` 内部依赖 LLM 返回完整响应才能执行，stream 断开但异常没有抛出，工具调用阻塞。
2. **run 进程存活但无进展**：`dispatch_lease_until` 持续续租，说明进程没有崩溃，只是在等一个永不完成的 stream。
3. **stop 信号无法生效**：用户点停止后 `dispatch_paused=1` 已写入，但 `active_run_id` 没有清掉，新消息进入队列后因 `dispatch_paused=1` 被拦，会话彻底死锁。

### 死锁状态（DB 快照）

```
session #2692：
  phase              = RUNNING
  active_run_id      = e58c3a63-702c-4680-a4b1-587addfb8a7e
  stopped_run_id     = f0a6f4b0-9d50-4fd0-8809-b4e4a59dddd3   ← stop 前的 run
  dispatch_paused    = 1                                        ← stop 已标记
  dispatch_lease_until = 2026-12-23 21:20:47.503               ← 仍在续租
  subagent_execution = 无记录                                   ← 子代理从未创建
```

`stopped_run_id ≠ active_run_id`（stop 时记录的是旧 run id，而当前 active run 是新启动的），`release()` 在检查 `stoppedRunId === runId` 时不匹配，不会将 `dispatch_paused` 置回 0。

---

## 影响

- 会话永久卡在 RUNNING 状态，前端无法发送新消息（进队列但不被处理）。
- 无用户可见的恢复入口，只能后台修数据库。
- 子代理未创建，原任务完全丢失。

---

## 临时修复（手动恢复死锁会话）

```sql
UPDATE session
SET active_run_id       = NULL,
    dispatch_owner      = NULL,
    dispatch_lease_until = NULL,
    phase               = 'FAILED',
    dispatch_paused     = 1
WHERE id = 2692
  AND active_run_id = 'e58c3a63-702c-4680-a4b1-587addfb8a7e';
```

执行后会话变为 `FAILED + dispatch_paused=1`，前端显示运行失败，用户可重新发消息。

---

## 代码侧需修复的问题

### 问题 1：LLM stream 错误未传播回 Agent Loop（主因）

**位置**：`backend-ts/src/harness/core/`（agent loop 主循环）及 `LlmAdapter` 流读取层

**现象**：收到 response headers 后 stream 中断（ECONNRESET），但当前轮次没有抛出异常、没有进入 retry 或 abort 流程，agent loop 挂死。

**预期行为**：stream 读取中断应抛出可被 agent loop 捕获的异常，触发正常的 retry 或失败路径，最终调用 `release()`，清掉 `active_run_id`。

### 问题 2：stop 信号无法中断挂起的 run

**位置**：`subagent-result-ledger.ts stop()` / `session-dispatch-coordinator.ts release()`

**现象**：`stop()` 写入 `dispatch_paused=1` 和 `stopped_run_id`，但对正在阻塞的 run 没有任何主动中断机制（如 cancel flag、AbortController）。

**预期行为**：`stop()` 应同时向当前 run 发出取消信号（已有 `AtomicBoolean` cancel flag 机制，参考 `signalCancel`），使挂起的工具调用和 LLM stream 提前退出。

### 问题 3：lease 续租掩盖了死锁状态

**位置**：lease keepAlive 逻辑

**现象**：进程挂死时 lease 仍正常续租，外部无法区分「正在执行」和「挂死」。

**建议**：在 lease 续租时检查 `stopped_run_id === active_run_id`，若成立则不再续租，让 lease 自然过期后由恢复扫描处理。

---

## 相关代码位置

| 文件 | 关键行 | 说明 |
|------|--------|------|
| `harness/delegate/subagent-result-ledger.ts` | L253 | `stop()` 写 `dispatch_paused=1` |
| `harness/tool/impl/background-subagent-tools.ts` | L63-72 | `spawn_subagent` 工具执行入口 |
| `harness/delegate/background-subagent-manager.ts` | L111-123 | `spawn()` 创建子代理 |
| `session/session-dispatch-coordinator.ts` | L137-138 | `release()` 判断 `stopped` 决定 `dispatch_paused` 值 |
| `session/session-dispatch-coordinator.ts` | L157 | reconcile 循环检查 `dispatch_paused` 门禁 |
