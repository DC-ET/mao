# 【后端】Agent 运行中压缩时刷新页面丢失「正在整理」提示：`runtimeStatus` 被压缩自身的 LLM 等待/重试回调整体覆盖

> 发现时间：2026-12-18
> 现象载体：桌面端 / Web / 安卓共用聊天 UI（`desktop/`）；压缩提示 `ChatPanel.vue` 的「正在整理历史对话，腾出上下文空间…」
> 严重程度：低（仅提示展示错误：压缩仍正常进行并落库，水位下降与分隔线正常；刷新后提示条消失，用户误以为压缩未开始或卡住）
> 当前状态：**待修复**（根因已定位，见第 4 节；修复建议见第 7 节）

---

## 1. 现象

Agent 执行过程中触发上下文压缩（会话 phase 保持 `RUNNING`），聊天页顶部显示「正在整理历史对话，腾出上下文空间…」提示条。此时刷新页面（或切走后再回到该会话），提示条**不再出现**；但压缩实际仍在进行——随后上下文水位下降、压缩分隔线（`compaction_marker`）照常落库显示。

即：**压缩本身正常，只有「压缩中」这一瞬态提示无法跨刷新恢复。**

## 2. 设计预期（说明这为什么是 bug）

系统本就设计了跨刷新的瞬态恢复链路，运行中压缩理论上应能恢复提示：

1. 压缩开始时 `onCompactionStart` 把 `{ compacting }` 写入 `session.runtime_status_json` 持久化（`backend-ts/src/session/ws/ws-streaming-event-listener.ts:207-211`）。
2. 会话 VO 把 `runtimeStatusJson` 反序列化为 `vo.runtimeStatus`（`backend-ts/src/session/session-vo.ts:350-352`），REST 首屏下发。
3. 前端 `applyRuntimeStatus` 读到 `status.compacting` 后 `setCompacting(sid, true)`（`desktop/src/stores/session/list.ts:1078-1098`，核心在 `:1090`）；提示条读 `sessionStore.activeCompacting`（`desktop/src/components/chat/ChatPanel.vue:207`，数据源 `sessionCompacting` map 见 `desktop/src/stores/session/messages.ts:183/391`）。

运行中压缩期间 DB phase 保持 `RUNNING`（压缩链路无任何 `updatePhase`），`isActivePhase('RUNNING') === true`（`backend-ts/src/session/util/session-group-key.ts:259/264-265`），因此 `session-vo.ts:337` 的 `running=true`，前端 `applyRuntimeStatus` 的 `if (!session.running || !status)` 门禁**不会**早退清除。恢复链路的前置条件全部满足——问题出在持久化下来的值本身。

## 3. 触发条件与时序

压缩摘要 LLM 调用耗时通常数秒，覆盖必然发生：

1. `onCompactionStart` 写入 `{ compacting: { type, messageCount, estimatedTokens } }`（`compaction-service.ts:217` → listener `:210`）。
2. 紧接着 `invokeAndValidate`（`compaction-service.ts:263-299`）调用 LLM，并把 adapter 的 `onWaiting` / `onRetry` 接到**同一个 listener** 的 `onLlmWaiting` / `onLlmRetry`（`:295-298`）。
3. LLM adapter 每 2 秒触发一次 `onWaiting('stream_data' | 'response_headers')`（`backend-ts/src/harness/llm/openai-llm-adapter.ts:344`、`:518`）；重试走 `onRetry`。
4. 这些回调各自调用 `persistRuntimeStatus({ llmWaiting })` / `persistRuntimeStatus({ llmRetry })`（listener `:245`、`:256`），**整列覆盖**掉刚写入的 `{ compacting }`。
5. 用户在被覆盖之后刷新 → REST 拿到的 `runtimeStatus` 已无 `compacting` → `applyRuntimeStatus` 走 `setCompacting(sid, false)` → 提示消失。

## 4. 根因

**`runtimeStatus` 的持久化是「整体覆盖」而非「按字段合并」，压缩自身的 LLM 等待/重试回调在压缩进行中把 `compacting` 抹掉，导致刷新时无状态可恢复。**

链路细节：

1. `persistRuntimeStatus`（`ws-streaming-event-listener.ts:307-309`）是 fire-and-forget：
   ```ts
   void this.deps.sessionService.updateRuntimeStatus?.(this.sessionId, runtimeStatus).catch(() => {});
   ```
2. `updateRuntimeStatus`（`backend-ts/src/session/session.service.ts:2004-2008`）每次整列替换，不做合并：
   ```ts
   await this.sessionRepo.updateFields(sessionId, {
     runtimeStatusJson: runtimeStatus == null ? null : JSON.stringify(runtimeStatus),
   });
   ```
   对比 `updateContextTokens`（`session.service.ts:1985-2002`）有 per-session 串行写链，`runtimeStatus` **没有任何串行化**，后写必然覆盖先写。

3. `persistRuntimeStatus` 全部调用点及写入值（同一个 listener，同一列）：

   | 行号 | 回调 | 写入值 |
   | --- | --- | --- |
   | `:179` | `onMessageEnd` | `null` |
   | `:196` | `onError` | `null` |
   | `:210` | `onCompactionStart` | `{ compacting }` |
   | `:214` | `onCompactionEnd` | `null` |
   | `:245` | `onLlmWaiting` | `{ llmWaiting }` |
   | `:256` | `onLlmRetry` | `{ llmRetry }` |

4. 压缩期间抹掉 `compacting` 的是 `{ llmWaiting }` / `{ llmRetry }`，**不是** `null`：压缩内部不触发 `onMessageEnd`（唯一调用点是 `agent-loop.ts:753`，位于主执行循环结束处，不在压缩链路），压缩失败经 `onCompactionEnd` 写 `null` 属正常收尾。

5. 次要放大器：`onCompactionStart` 落库是 fire-and-forget 且无串行化，若刷新恰好发生在写入完成前，也可能读到旧值；但主因是约 2 秒后确定发生的 `onLlmWaiting` 覆盖。

## 5. 组件级复现（推理验证链）

在当前 `main` 上，压缩摘要调用走 `requestCompaction`（`harness-service.ts:767-786`）→ `compaction-orchestrator.compact`（`:780-782`）→ `context-manager` → `compaction-service.compactSession`（`:127`）→ `invokeAndValidate`（`:263`）。按第 3 节时序让 LLM 在 `onCompactionStart` 之后触发一次 `onWaiting`，即可观察到：

```
runtimeStatusJson 变化：
  {"compacting":{...}}                       ← onCompactionStart (t0)
  {"llmWaiting":{"phase":"stream_data",...}} ← 约 t0+2s，compacting 消失
```

刷新后 REST `runtimeStatus.compacting === undefined`，前端提示不出现。

> 验证要点（修复后）：压缩中叠加 `llmWaiting` / `llmRetry` 后，`runtimeStatusJson` 应**同时保留** `compacting` 与等待/重试字段；`onCompactionEnd` 后再清空。

## 6. 影响范围与排除项

- 仅影响「压缩中」瞬态提示的跨刷新恢复；压缩执行、水位下降、分隔线落库均正常。
- 影响所有端（提示 UI 共用 `desktop/`），且运行中自动压缩与运行中手动压缩（排队到工具轮边界后由 loop listener 下发 `compaction_start`）同样命中。
- 与以下情况区分：
  - **压缩恰好已结束**：结束时 phase 脱离 `RUNNING` 且写 `null`，提示本就该消失（`compaction_end` → `setCompacting(false)`，`useStreamWS.ts:1517-1518`）。
  - **空闲手动压缩**：`handleCompactNow` 空闲路径不改 DB phase（`streaming-ws-handler.ts:3046-3070`），刷新后 phase 为 `IDLE`/`COMPLETED`，被 `applyRuntimeStatus` 门禁及 `session_snapshot` 终态分支双重清除（`desktop/src/stores/session/list.ts:1081-1082`、`useStreamWS.ts:1742-1754`）——这是**另一个独立缺陷**，不在本报告范围。
  - **页面在线未刷新**：实时 `compaction_start` 事件正常点亮提示（`useStreamWS.ts:1513-1514`），不受本缺陷影响。

## 7. 修复建议

> 待实施。倾向方案 A。

**方案 A（推荐）：改 `updateRuntimeStatus` 为字段合并语义**

- 传对象时：读取当前 `runtimeStatusJson` 并 `JSON.parse`（损坏则视为空对象），与传入对象浅合并后写回，保留 `compacting` 等其它瞬态字段。
- 传 `null` 时：维持清空整列语义（`onCompactionEnd` / `onMessageEnd` / `onError` 依赖它）。
- 顺带把 `persistRuntimeStatus` 的无串行化 fire-and-forget 改为可等待或加 per-session 串行链，消除写入时序竞态。
- 效果：压缩期间 `onLlmWaiting` / `onLlmRetry` 写入不再抹掉 `compacting`，刷新后 REST 带回 `compacting`，前端正常恢复提示。
- 回归单测：`updateRuntimeStatus` 合并语义测试——先写 `{compacting}`，再写 `{llmWaiting}`，断言库内 `runtimeStatusJson` 同时含两者；再写 `null`，断言清空。

**方案 B（备选）：压缩期间不让 LLM 等待/重试回调落 `runtimeStatus`**

- 在 listener 上给压缩摘要调用单独标记（或压缩期间抑制 `onLlmWaiting`/`onLlmRetry` 的持久化），使 `compacting` 不被覆盖。
- 缺点：`runtimeStatus` 仍整体覆盖，其它并发瞬态字段（如执行中的 `llmRetry`）未来仍可能互相踩踏，不如方案 A 通用。

## 8. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 压缩开始/结束写 runtimeStatus | `backend-ts/src/session/ws/ws-streaming-event-listener.ts:207-215`（`onCompactionStart` / `onCompactionEnd`） |
| LLM 等待/重试写 runtimeStatus（覆盖点） | `backend-ts/src/session/ws/ws-streaming-event-listener.ts:245`、`:256` |
| `persistRuntimeStatus`（fire-and-forget） | `backend-ts/src/session/ws/ws-streaming-event-listener.ts:307-309` |
| `updateRuntimeStatus`（整体覆盖，根因） | `backend-ts/src/session/session.service.ts:2004-2008` |
| 对比：有串行链的 `updateContextTokens` | `backend-ts/src/session/session.service.ts:1985-2002` |
| 压缩 LLM 回调接线（覆盖触发源） | `backend-ts/src/harness/core/compaction-service.ts:217`、`:263-299`（`:295-298` 接 `onWaiting`/`onRetry`） |
| LLM adapter 2 秒节流 onWaiting | `backend-ts/src/harness/llm/openai-llm-adapter.ts:344`、`:518` |
| 唯一 `onMessageEnd` 调用点（排除项） | `backend-ts/src/harness/core/agent-loop.ts:753` |
| VO 反序列化 runtimeStatus | `backend-ts/src/session/session-vo.ts:350-352` |
| `running` 相位口径 | `backend-ts/src/session/session-vo.ts:337`；`backend-ts/src/session/util/session-group-key.ts:259/264-265` |
| 前端刷新恢复 compacting | `desktop/src/stores/session/list.ts:1078-1098`（`:1090`） |
| 实时点亮/熄灭 compacting | `desktop/src/composables/useStreamWS.ts:1513-1518` |
| 提示条 UI | `desktop/src/components/chat/ChatPanel.vue:207-210` |
| `sessionCompacting` map / `activeCompacting` | `desktop/src/stores/session/messages.ts:183`、`:391` |
