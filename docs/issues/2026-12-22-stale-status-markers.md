# 【前端/广播】状态角标残留：重试仍「已失败」、已回答仍「待回答」排查报告

> 发现时间：2026-12-22
> 现象载体：桌面端 / Web 聊天 UI（`desktop/`）+ 后端 `backend-ts`
> 涉及会话：`#3180`（重试仍已失败）、`#2678`（已回答仍待回答，部署于另一台服务器的最新版 Mao）
> 严重程度：中（假状态：右侧实际已推进，左侧卡片 / Tab 角标停留在旧状态；不丢数据，刷新或到终态后自愈）
> 当前状态：两处根因均已定位，**均未修复**（仅只读排查，未改代码）
> 说明：与「执行异常 Query inactivity timeout」是两个独立问题，后者已单独成文（`2026-12-22-query-inactivity-timeout.md`）。

---

## 0. 概要

| # | 现象 | 一句话根因 | 层级 |
| --- | --- | --- | --- |
| 二 | 点「重试」后任务继续跑，左侧任务列表仍「已失败」 | 首次失败时后端下发 `treeFailed=true`；重试进入 RUNNING 时**后端未为主会话重发**任务树信号，前端 `treeFailed` 残留，且侧栏「已失败」优先级高于「执行中」 | 后端漏广播 + 前端优先级 |
| 三 | 已回答 Agent 提问（显示「已回答」勾）后，左侧卡片与 Tab 角标仍「待回答」 | 回答后前端只清「实时提问列表」，**没有更新会话实体自身的 `pendingQuestionCount`**（`syncSideTaskPendingCount` 对主会话 no-op），两个状态解析器都优先读该字段 | 前端缓存未复位 |

问题二、三属**同一类缺陷**（会话内状态变化后残留的聚合/待处理信号未复位、状态解析器优先信任旧值），但触发链路不同、不是同一处 bug。详见 §3。

---

## 1. 问题二：重试后左侧任务列表仍显示「已失败」

### 1.1 现象

点异常横幅里的「重试」后，右侧聊天面板恢复执行（`正在等待模型响应` / `正在运行，消息将进入队列`），但左侧「聚焦」列表的任务卡片一直显示「已失败」（现场 `#3180`）。右侧任务区状态却是「运行中」，两处矛盾。

### 1.2 根因（treeFailed 残留 + 优先级）

1. 会话首次失败进入终态：`backend-ts/src/session/task-terminal.service.ts` `finishExecution` 对**主会话**（`sessionType !== 'SUBAGENT'`）会 `treeSignalPublisher.publish(sessionId)`；`backend-ts/src/harness/approval/session-tree-signal-publisher.ts` 的 `publishAsync` 里 `failed = parent.phase === 'FAILED'`，于是下发 `session_tree_status{ treeFailed:true }`。
2. 前端 `desktop/src/composables/useStreamWS.ts` `case 'session_tree_status'` → `sessionStore.updateSessionTreeSignals(...)` 把该会话实体 `treeFailed` 置 `true`（`desktop/src/stores/session/list.ts:376`）。
3. 点「重试」：后端 `backend-ts/src/session/ws/streaming-ws-handler.ts` `runRetryExecution`（约 `:2973`）把相位改回 `RUNNING` 并发 `session_status` / `session_list_update`(RUNNING)，但**只有 `sessionType === 'SIDE_TASK'` 才 `publishIfSideTask`（约 `:3000`）**——主会话重试**不重新发布任务树信号**。
4. 前端 `updateSessionPhase('RUNNING')` 只改 `phase`/`running`，**不清 `treeFailed`**（`desktop/src/stores/session/list.ts:847`；`treeFailed` 只由 `session_tree_status` 更新）。
5. 左侧列表判定 `desktop/src/components/task/TaskIndexPanel.vue` `statusOf`：`failed: … || !!session.treeFailed`（约 `:1801`）；`resolveSidebarStatus`（`desktop/src/components/task/sidebarVisual.ts:331-334`）**「已失败」优先级高于「执行中」**。

### 1.3 结论

重试跑到**终态之前**，`treeFailed` 停留 `true`，卡片持续显示「已失败」；只有这次重试结束、`finishExecution` 再次 `publish` 才会把 `treeFailed` 重算为 `false` 而恢复。属于后端「漏重发树信号」+ 前端「失败优先」叠加。

### 1.4 修复建议

- 后端：主会话重试进入 RUNNING 时也 `publishForSession(sessionId)`（或 `publish`），使 `treeFailed` 按当前相位重算。
- 前端兜底：相位转 RUNNING/RESUMING 时清掉该会话 `treeFailed`（配合后端）；或 `statusOf` 在 `running=true` 时不采信残留 `treeFailed`。
- 用例：后端断言主会话重试会重发 `session_tree_status`（treeFailed=false）；前端断言重试 RUNNING 后卡片转为「执行中」。

---

## 2. 问题三：已回答提问后仍显示「待回答」

### 2.1 现象

用户回答 Agent 的 `ask_user_questions` 并提交后，聊天里三轮「向用户提问（1 个问题已回答）」都显示绿色勾，Agent 已继续执行（`正在等待模型响应`），但左侧任务卡片角标和会话 Tab 角标仍显示「待回答」（现场 `#2678`，部署于另一台服务器的最新版 Mao）。

### 2.2 根因（会话实体 `pendingQuestionCount` 未复位）

1. 回答走 `ask_user_questions_result` → 后端 `backend-ts/src/session/ws/streaming-ws-handler.ts` `handleAskUserQuestionsResult`（约 `:2545-2554`）：`askUserQuestionsRegistry.complete()` 成功后，下发 `ask_user_questions_cancelled`（带 requestId）、`session_status RUNNING`、`session_list_update RUNNING`，并 `treeSignalPublisher.publishForSession(sessionId)`。**后端 registry 计数已正确归零。**
2. 前端 `ask_user_questions_cancelled` → `desktop/src/stores/session/messages.ts` `removeAskQuestion` 只清**实时提问列表** `sessionPendingQuestions`，并调用 `syncSideTaskPendingCount` 回写计数。
3. 但 `syncSideTaskPendingCount`（`desktop/src/stores/session/sideTask.ts:160-177`）**只命中边路任务缓存，对主会话是 no-op**——主会话实体自身的 `pendingQuestionCount` **完全没有被更新**。
4. 该字段只在会话列表加载时由服务端 VO 写入（`backend-ts/src/session/session-vo.ts` `fillTreeSignals` `:891`：`vo.pendingQuestionCount = questionCounts.get(main.id) ?? 0`）。回答/取消/终态都不会改它。
5. 两个状态解析器都优先读这个残留字段：
   - Tab 角标 `tabPendingKind → sessionPendingKind → hasOwnPendingQuestion`：`sessionPendingQuestions` 为空后，回落到 `session.pendingQuestionCount > 0` → 「待回答」。
   - 左侧卡片 `hasPendingQuestion → hasTreePendingQuestion`：**先**调 `hasOwnPendingQuestion`（同样读到 `pendingQuestionCount > 0` 即返回 true），才轮到 `treePendingQuestionCount`；所以即便 `treePendingQuestionCount` 已被 `publishForSession` 刷新为 0，也**先被自身字段命中**（`desktop/src/utils/sessionPendingSignals.ts`）。

### 2.3 结论

回答后「实时列表」和「tree 聚合」都归零了，但**会话实体自身 `pendingQuestionCount` 残留**，而 `hasOwnPendingQuestion`（Tab）与 `hasTreePendingQuestion`（左侧，先查自身）都把它当作待回答。于是要等下一次完整会话列表刷新（重新从服务端重算 VO）才消失。刷新页面通常会自愈，这也印证是客户端缓存字段未复位。

### 2.4 修复建议

- 前端：回答/清除时同步更新**主会话实体**的 `pendingQuestionCount`（扩展 `syncSideTaskPendingCount` 使其覆盖主会话，或新增 `syncSessionPendingCount`）；`ask_user_questions_cancelled` 处理里对任意会话 `updateSession(id, { pendingQuestionCount: 更小值/0 })`。
- 终态兜底：`clearAskQuestions`（终态/停止）同样清零主会话实体 `pendingQuestionCount`。
- 可选：回答成功后 `fetchSession(id)` 回拉一次详情 VO，保证与服务端一致（代价较小）。
- 用例：前端断言「回答事件后主会话实体 `pendingQuestionCount=0`，Tab 与左侧卡片角标移除」。

---

## 3. 问题二与问题三是否同一个问题？

- **同属一类**：都是「会话内状态变化后，残留的聚合/待处理信号（`treeFailed` / `pendingQuestionCount`）没有及时复位，而左侧卡片/Tab 状态解析器优先信任旧信号」，表象都是「状态角标停留在旧状态、右侧实际已推进」。
- **不是同一处 bug**：
  - 问题二：**后端**在重试进入 RUNNING 时未为主会话重发 `session_tree_status`（漏广播）。
  - 问题三：**前端**在回答后未更新主会话实体自身 `pendingQuestionCount`（后端 registry 与 tree 聚合都正确）。

结论：**同类缺陷的两个实例，触发链路与责任层不同，需分别修复。**

---

## 4. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 终态发布 tree（失败置 treeFailed） | `backend-ts/src/session/task-terminal.service.ts`（`finishExecution`）、`backend-ts/src/harness/approval/session-tree-signal-publisher.ts`（`publishAsync`） |
| 主会话重试未重发 tree | `backend-ts/src/session/ws/streaming-ws-handler.ts`（`runRetryExecution`，约 `:2973`/`:3000`） |
| 前端 treeFailed 存储/更新 | `desktop/src/stores/session/list.ts:376`、`:847`（`updateSessionPhase`） |
| 前端侧栏状态解析/优先级 | `desktop/src/components/task/TaskIndexPanel.vue`（`statusOf` 约 `:1797-1807`）、`desktop/src/components/task/sidebarVisual.ts:331-334` |
| 回答处理（后端） | `backend-ts/src/session/ws/streaming-ws-handler.ts`（`handleAskUserQuestionsResult` 约 `:2536-2558`） |
| 提问注册表（计数正确） | `backend-ts/src/harness/tool/ask-user-questions-registry.ts`（`complete` / `countPendingBySessionIds`） |
| 前端实时提问清理 | `desktop/src/stores/session/messages.ts`（`appendAskQuestion`/`removeAskQuestion`/`clearAskQuestions`）、`desktop/src/composables/useStreamWS.ts:2083-2086`（`ask_user_questions_cancelled`） |
| `syncSideTaskPendingCount` 对主会话 no-op | `desktop/src/stores/session/sideTask.ts:160-177` |
| 待回答信号判定（先查自身） | `desktop/src/utils/sessionPendingSignals.ts`（`hasOwnPendingQuestion` / `hasTreePendingQuestion`）、`backend-ts/src/session/session-vo.ts:891`（VO 赋值来源） |