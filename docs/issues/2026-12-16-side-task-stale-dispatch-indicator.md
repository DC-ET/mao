# 【前端】边路任务首轮结束后 Tab 卡在「正在等待模型响应」

> 发现时间：2026-12-16 约 10:05
> 现象载体：桌面端 / Web 聊天 UI（`desktop/`）的边路任务 Tab；现场会话 `#4223`（父会话 `#4038`）
> 严重程度：中（假运行态：输入框提示「消息将进入队列」，用户无法判断任务是否已结束；不丢数据、不写坏库，刷新自愈）
> 当前状态：根因已定位，**未修复**
> 现场截图：https://ai-agent-mao.obs.cn-east-3.myhuaweicloud.com/uploads/2/1797386817317_image.png

---

## 1. 现象

边路任务 `#4223` 的回复已完整输出（末尾是「要我直接按上面的方案把后端脚本口径改掉…吗？」），Tab 内仍持续显示「正在等待模型响应」，输入框显示「正在运行，消息将进入队列…」。

同一时刻，右侧「边路任务」列表里同一条任务显示「已完成 · 3 分前完成」，顶部状态也是「已完成」——同一任务的两处状态互相矛盾。刷新页面后恢复正常。

## 2. 现场证据（生产只读核对）

| 时间（2026-12-16） | 事实 |
| --- | --- |
| 09:59:44 | 会话创建，**同秒**落库首条 USER 消息 → 这是边路任务的**首轮**（fork 首发，`handleCreateSideSession`） |
| 10:01:52 → 10:02:09 | 最后一次 LLM 调用（17.9s）结束，assistant 正文落库；日志 `Closed 0 shell sessions for conversation: 4223` |
| 10:02:09 | `phase` 写为 `COMPLETED`；前端随后回拉 `/sessions/4223/messages?roundLimit=5`（终态 watch 的正常行为） |
| 10:02:10 → 10:07:35 | **无 message、无 llm_call、无 session_activity** —— 会话实际空闲 5.5 分钟，UI 却一直显示运行中 |
| 10:07:35 | 才出现下一条 USER 消息（刷新后重发），这是第二轮，走正常 `runExecution` 路径，表现正常 |

## 3. 根因

**边路任务的「首轮执行」不经过 `SessionDispatchCoordinator`，收尾时不广播调度快照；而前端边路 Tab 的运行态优先读调度快照，于是停在 RUNNING。**

链路：

1. `backend-ts/src/session/ws/streaming-ws-handler.ts:2350` `handleCreateSideSession` 创建 `SIDE_TASK` 会话并直接 `executeSideFirstMessage`：不 `tryStart` / `finish`，`active_run_id` 始终为空。
2. 收尾 `finishCompletedSession` → `TaskTerminalService.finishExecution`（`backend-ts/src/session/task-terminal.service.ts:121`）只写 `phase` 并下发 `session_list_update`（`:176`）/ `session_status`（`:180`），**不发 `session_dispatch_updated`**。
3. 前端 `desktop/src/components/chat/SideChatPanel.vue:674-675`：
   ```ts
   const dispatch = computed(() => sessionStore.getSessionDispatch(String(realSessionId.value)))
   const mainRunning = computed(() => dispatch.value ? dispatch.value.mainState !== 'IDLE' : sending.value)
   ```
   快照来自打开 Tab 时的 `GET /sessions/:id`（`:837`）或订阅时的 `session_snapshot` + `broadcastDispatch`（`streaming-ws-handler.ts:1628/1636`）。那一刻 phase=RUNNING，`snapshot()` 按 `busy = !!active_run_id || isActivePhase(phase)` 判为 `RUNNING`。
4. 终态事件只更新相位：`desktop/src/composables/useStreamWS.ts:1412` 终态分支复位 `sending`、刷新队列、释放审批，**不动 dispatch**；`session_list_update`（`:1460`）同理。
5. 于是 `mainRunning` 恒为 true（输入框 `:loading`，`SideChatPanel.vue:178`）；`runIndicatorStatus()`（`desktop/src/components/chat/runIndicator.ts:71`）此时没有流式、思考、活跃工具、待审批/待回答信号，落到最后一档兜底 `waiting-model`（`:89`）→ 显示「正在等待模型响应…」。

**刷新为什么恢复**：重新订阅时服务端重发 `session_snapshot` 并 `broadcastDispatch()`（`streaming-ws-handler.ts:1628/1636`），按库里 `phase=COMPLETED`、`active_run_id=NULL` 重算，直接得到 `IDLE`。

## 4. 影响范围

- 本次只有「边路任务首轮」命中；同一会话第二轮起走 `runExecution`（有 `tryStart`/`finish` + 广播），表现正常。
- `streaming-ws-handler.ts:2551` `handleCancelSideTask` 同样没有 `broadcastDispatch`：运行中停止边路任务会留下同样的假运行态（代码同构，未实测）。
- 主会话不受影响；子代理面板用 `sending`（phase 驱动，`SubagentChatPanel.vue:161`），不读 dispatch。

## 5. 修复建议

1. **后端最小修复**：`handleCreateSideSession` 的 `finally` 补 `await this.broadcastDispatch(sideSessionId)`；`handleCancelSideTask` 结束处补一次。
2. **后端彻底修复（建议后续）**：让边路首轮也接 `dispatch.tryStart` / `finish`，顺带补上它当前缺失的执行权占位（现在首轮 `active_run_id` 为空，与其他入口并发启动时存在竞态）。
3. **前端兜底**：`session_status` / `session_snapshot` 到终态时，若本地 dispatch 仍非 `IDLE` 且没有 `activeChildren` / `unhandledResults`，清掉该会话 dispatch（或重新拉一次详情），让任何漏广播场景都能自愈，不必靠手动刷新。
4. **用例**：后端断言边路首轮收尾会广播 dispatch；前端断言终态时陈旧 dispatch 被清理。

## 6. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 边路首轮执行（缺陷点，无 dispatch） | `backend-ts/src/session/ws/streaming-ws-handler.ts:2350`（`finally` 在 `:2516-2534`） |
| 边路任务停止（同类缺口） | `backend-ts/src/session/ws/streaming-ws-handler.ts:2551` |
| 调度快照广播 | `backend-ts/src/session/ws/streaming-ws-handler.ts:586`（订阅重放 `:1628/1636`） |
| 终态事件（不含 dispatch） | `backend-ts/src/session/task-terminal.service.ts:121`、`:176`、`:180` |
| 快照生成与忙判定 | `backend-ts/src/session/session-dispatch-coordinator.ts`（`snapshot()`） |
| 前端运行态取值 | `desktop/src/components/chat/SideChatPanel.vue:674-675`、输入框 `:178`、详情回填 `:837` |
| 兜底文案 | `desktop/src/components/chat/runIndicator.ts:71`、`:89`（`'waiting-model': '正在等待模型响应…'`，`:49`） |
| 终态事件处理（未收敛 dispatch） | `desktop/src/composables/useStreamWS.ts:1365`、`:1412`、`:1460` |
| dispatch 版本守卫 | `desktop/src/stores/session/list.ts:55-65`（`applySessionDispatch`） |
