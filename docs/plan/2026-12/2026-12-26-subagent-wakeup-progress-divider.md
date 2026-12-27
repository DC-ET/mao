# 后台子代理结果唤醒：桌面端实时进度与唤醒分隔条（修订版）

- 日期：2026-12-26 · 状态：评审通过（2026-12-27 三轮评审修订，仅做设计，未实施）
- 前置：`docs/plan/2026-12/2026-12-15-async-subagent-wakeup-technical-design.md`（异步唤醒调度与账本）、`docs/plan/2026-12/2026-12-19-channel-trigger-progress-card-technical-design.md`（IM 触发进度卡，仅飞书/钉钉）

> 修订要点：旧稿“唤醒成功已有 `session_status COMPLETED` 终态帧”“中间工具轮写 `triggerSource` metadata 能在执行期被前端看到”均不成立。本稿改为：唤醒 run 自建完整 RUNNING/终态广播与清理；触发来源随现有 `session_status` / `session_snapshot` 载荷下发；不再写中间轮 metadata；修正 Composite `onRoundStart` 遮蔽；重试路径实时分隔条移出范围。
>
> 二轮评审补充：①纠正失败路径现状（现有 `onFailed` 已发 error+status+list 三帧，但仅属主级、无 executionId/fanout，且不清 registry/树信号）；②站内唤醒接入实时 listener 后，实时气泡与落库回复/`assistant_message_saved` 会并存重复，补充“实时气泡→REST 接管”规则（§3.3）；③触发来源在 `WAITING_APPROVAL`/审批恢复期间必须保留（审批帧无 executionId），不能被空字段 RUNNING/快照清空；④~~执行期预览 trigger 与 `consume()` 同筛选/同预算~~（**三轮已修正为「尽力近似、不共用 payload 预算」，见下**）；⑤`releaseExecution` 守卫覆盖用户取消已由 TTS 先清 execution 的路径；⑥`onFailed` 新旧路径拆分，失败错误帧只发一次。
>
> 三轮评审修订（对照 `session-dispatch-coordinator.ts`、`subagent-result-ledger.ts`、`subagent-result-inputs.ts`、`approval-registry.ts`、`useMessageRounds.ts`、`sessionRunState.ts` 复核）：
> - **解除二轮头号怀疑（P0 不成立）**：唤醒 run 由 coordinator `reconcile` 先 `tryStart`（置 `active_run_id`/`dispatch_kind=RESULT_WAKE`）再 `await wake()`、`finally finish`，执行期 `active_run_id` 非空 → dispatch `mainState='RUNNING'`，桌面 `isMainBusy`/`agentRunning`/`activeRound` 的 `!sending` 门禁不会挡实时回合。`WAKE_RESERVED` 只是 `queuePausedReason` 文案，与忙闲独立。该依赖仍隐式，补测试/登记前提（§3.2、§5）。
> - **预览口径降级（修正二轮④的过度承诺）**：启动预览是“尽力而为近似列表”，**不**与 `consume()` 严格同筛选/同 32000 预算——预览截展示名、`consume` 截完整 payload，度量不同；且预览在 `executePrepared`/`consume()` 之前的无锁快照，存在状态窗口。权威集合始终以 `persist()` 的 `loadSeenSubagentTriggers`（CLAIMED+seen）为准（§3.2-1）。
> - **live trigger 清空改按 executionId 归属切换**：不再用“带 id 但无 trigger 字段就清空”，避免同 run 的 RESUMING/恢复/重复相位帧缺字段时误清；仅当帧 id 与记录归属 id **不同**（新执行）才清空，同 id 非终态缺字段保留，终态才清（§3.2-3）。
> - **共享工作区非属主成员接管一致性**：`assistant_message_saved` 现状仅 `wsRegistry.send(owner)` 不 fanout，非属主成员收不到、只能靠 COMPLETED 补偿；改为该帧按 session audience + fanout 下发，或放宽终态补偿条件（§3.3）。
> - **release/早退表述订正**：`current===undefined` 不是整体 no-op，仍清 tool/thinking/heartbeat/按 id trigger，仅不重复 `clearSessionExecution`；`started=false` 早退有意不发相位帧，收口依赖 dispatch release 而非 `session_status`（§3.1 终态表）。

## 1. 问题与现状

后台子代理执行结束触发主会话继续执行（RESULT_WAKE，`BackgroundReviewRunner.run`）时，桌面/Web/安卓存在两个体验缺陷。

**问题 1：进度卡死在“正在处理子代理结果”，刷新后才看到进度。**

- `backend-ts/src/session/background-review-runner.ts:180` 用 `NoopAgentEventListener` 执行唤醒 run；进度卡 listener 只在飞书/钉钉 `progressBegin` 成功时挂载（`:152-184`），站内会话拿不到 content/thinking delta、tool_call_start/result、message_end。
- 唤醒 run 没有 `session_status RUNNING` 广播；`runIndicatorStatus` 只能停在 `WAKE_RESERVED` 兜底文案。中间工具轮落库也没有 `assistant_message_saved` 广播（全仓只有最终回复 `onSaved` 与子代理完成通知两处）。
- 成功收尾同样没有终态帧：`persist()` 事务直接写 DB `phase='COMPLETED'`（`:363`），`dispatch.finish` 对 `COMPLETED` 走 `signal → notify → broadcastDispatch`（`session-dispatch-coordinator.ts:128`；reconcile 可继续起下一轮，但全程不发 `session_status`/`session_list_update`），也不经过 `TaskTerminalService`（没有 `clearSessionExecution`、树信号、未读收口）。失败路径现状：`onFailed` 经 `wsRegistry.send(owner, ...)` **已发** `error + session_status FAILED + session_list_update FAILED` 三帧，但仅属主连接、不带 `executionId`/共享 workspace fanout，也不清 registry 执行与触发来源、不发树信号；内部 cancel 不发任何帧（用户取消由 `handleCancel → finishCancelledSession → TTS` 发）。
- 旧稿对陈旧帧门禁的描述不准确：`isStaleExecution` 仅在 `suppressedStreamSessions` 命中或与 active executionId 不一致时丢弃（`desktop/src/composables/useStreamWS.ts:217-236`）；上一轮终态已 `clearActiveExecution` 把会话放入 suppressed，需要 `session_status RUNNING` 的 `rebindActiveExecution` 才能解除。

**问题 2：唤醒轮与前面内容之间缺少分隔条（执行期间）。**

- `SubagentWakeupDivider` 只消费 `message.metadata.triggerSource`（`desktop/src/utils/messageTriggerSource.ts:31`），该 metadata 只在 `persist` 落库最终回复时写入。
- 执行期间客户端只有本地流式气泡（临时 id、无 metadata）；中间工具轮写库但不广播；`session_status RUNNING` 分支也不 `fetchMessages`。因此给中间轮写 DB metadata 到不了实时前端列表。

## 2. 目标 / 非目标

**做什么：**

1. 站内（非 IM 会话，`target == null`）唤醒 run 实时可见：流式正文、思考、工具调用行、round 事件与终态收口，与普通执行同构。
2. 唤醒 run 执行期间即显示「子代理已回传结果 · 自动唤醒主代理」分隔条；结束/刷新后由持久化 metadata 接管，位置一致。
3. 成功/失败/取消都广播对应相位并清理流关联状态，不重复、不残留。

**不做什么：**

- 不改调度/账本：`RESULT_WAKE` 抢占、结果事件领取/确认、`WAKE_RESERVED` 快照、失败暂停与重试规则保持。
- 不给 IM（飞书/钉钉/微信）换实现；IM 会话仍走进度卡/投递路径，不建 WS 流 listener（即使该会话在桌面端被打开）。
- 不给中间工具轮写 `triggerSource` metadata；不改 `AgentExecutionContext`、`HarnessService` 持久化签名、`SessionService.saveAssistantRound`。
- 不做手动重试后台唤醒失败（`failedKind=background_review`）的**实时**分隔条：保留既有 `attachBackgroundReviewTriggerMetadata` 结束后补最终回复 metadata 的行为，不改 `executeFromEvent`。
- 不新增 WS 帧类型（复用 `session_status` / `session_snapshot` 载荷）；不改 `unread` 计算（唤醒终态帧不下发 `unread`）。
- 不改审批流程/审批帧：唤醒 run 进入 `WAITING_APPROVAL` 与审批后恢复 `RUNNING` 仍由 `ApprovalRegistry.publishPhase` 发（不带 `executionId`），桌面端不得因此清空 live trigger（§3.2）。
- 不解决跨设备 owner 不在线时唤醒帧无人收的问题（属既有边界）。

## 3. 方案

### 3.1 唤醒 run 的实时进度与终态收口（问题 1）

**核心改动：站内唤醒 run 装配 `WsStreamingEventListener`；RUNNING / 终态广播对齐普通执行入口；按归属清理 registry。**

**准入条件：** `streamEnabled = target === null && deps.ws != null`。IM/weixin 的 `target != null` 不启用；未注入 deps（测试/无 WS 环境）退化为现 Noop 行为。不要按 `progressHandle == null` 判断，否则有 target 但无进度卡的 weixin 会误接 WS listener。

**依赖注入（`BackgroundReviewDeps` 新增可选 `ws`）：**

- `registry`、`activityService`、`activityHeartbeat`、`sessionTodoMapper`、`sessionService`、`resolveSupportsVision(session)`：构造 `WsStreamingEventListener` 所需，由 `create-app.ts` 与 `streaming-ws-handler` 同源注入（把 handler 现有 `resolveSessionModel/resolveSupportsVision` 提升为公开方法或抽共享 helper，避免两套模型回落口径）。
- `broadcastBackgroundReviewStatus({ sessionId, ownerId, executionId, phase, sessionType, fanout, wakeupTrigger?, errorMessage? })`（§4 同一命名）：由 `StreamingWsHandler` 新增公开方法实现。内部与 `runExecution` 同口径，经 `sendToSessionAudienceCompat(..., fanout)` 发 `session_status` + `session_list_update`；RUNNING 时调 `publishTreeSignalsOnRunning`（非 SUBAGENT），终态时调 `treeSignalPublisher.publish(sid)`；不经过 `TaskTerminalService`（不改未读/任务通知/记忆提取语义）。`fanout = parent.sharedWorkspaceId != null`，fallback userId 用 `parent.userId`（站内路径已校验 `uid === parent.userId`）。载荷统一带 `phase`、`sessionType`；RUNNING 与终态都带 `executionId: runId`（客户端陈旧帧门禁与重绑依赖它）；终态不带 `unread`；FAILED 时同一方法内先发 `error` 帧（`message`、`executionId: runId`，同一受众 fanout，使共享 workspace 成员也拿到错误横幅）再发相位帧。整个广播 best-effort（内部 try/catch，失败只记日志，不得把已提交的 COMPLETED 改判失败或阻断后续清理）。
- `releaseBackgroundReviewExecution(sessionId, runId)`（§4 同一命名）：由 `StreamingWsHandler` 新增公开方法实现。读取 `current = registry.getSessionExecution(sid)`：若 `current` 存在且 `current !== runId`（已被下一轮接管）**整体直接返回、什么都不清**；否则（`current === runId` 或 `current === undefined`）执行清理 `clearActiveToolCalls(sid)`、`setSessionThinking(sid, false)`、`clearSessionWakeupTrigger(sid, runId)`、`activityHeartbeat.clear(sid)`，并仅当 `current === runId` 时额外 `clearSessionExecution(sid)`。注意 `current === undefined`（含「`handleCancel → TTS` 已先 `clearSessionExecution`」的用户取消路径，以及 `started=false` 从未登记 execution 的早退）**不是整体 no-op**：tool/thinking/heartbeat/按 runId 归属 trigger 的清理仍会执行（这些 Map 在早退路径大概率本就为空，调用是幂等兜底），真正跳过的只有 `clearSessionExecution`（无 execution 可清）与按归属删 trigger 中不匹配的部分。归属守卫只认 id：`current===runId` 但本次 listener 实际未成功登记（如 phase CAS 早退后重复调度）的窄重入，仍会按同 id 清残留——由 runner 侧「仅在成功构造并登记 wsListener 后才在 finally 调 release」兜底，`started=false` 且未构造 listener 的路径可不调 release（无本 run 残留），或调用亦幂等无害。

**启动顺序（`run` 内、DB 相位 `UPDATE ... phase='RUNNING'` 成功 `started = true` 之后）：**

1. 计算触发预览 `wakeupTrigger`（§3.2；查询失败/空数组退化仍下发带空 `subagents` 的 trigger，不阻断执行）；构造 `WsStreamingEventListener({ registry, activityService, activityHeartbeat, sessionTodoMapper, sessionService }, sid, parent.userId, runId, await resolveSupportsVision(parent), parent.sharedWorkspaceId != null)`（构造即 `setSessionExecution`）；随后 `registry.setSessionWakeupTrigger(sid, runId, wakeupTrigger)`。
2. `broadcastBackgroundReviewStatus({ phase: 'RUNNING', executionId: runId, sessionType, fanout, wakeupTrigger })`，必须在 `buildContext` / `executePrepared` 之前调用；同一 registry 队列入队有序，RUNNING 帧先于首批 delta，前端 `rebindActiveExecution` 解除 `suppressedStreamSessions`。
3. `buildContext(sid, listener, flag, false, uid)` → `executePrepared`；`buildContext` 失败或执行抛错仍由 finally 走 FAILED 收口。
4. `listener` 在 try 外声明、finally 中 `dispose()`（flush 尾部 delta、清定时器；`buildContext` 抛错也执行）；随后做 persist / 清理 / 终态广播。dispose 自身异常只记日志。

**listener 组装（修复 Composite `onRoundStart` 遮蔽）：** IM 路径维持 `Composite(noop, progressHandle.listener)`，站内路径 `Composite(noop, wsListener)`；但**不要** `Object.assign(listener, { onRoundStart })`（会覆盖 `CompositeAgentEventListener.prototype.onRoundStart`，内层收不到 `round_start` 却收到 `round_end`）。新增显式转发包装（helper/包装类）：全部 `AgentEventListener` 方法原样转发给内层；`onRoundStart(round)` 先记录 `beforeRound = context.totalUsage.totalTokens` 再调用 `inner.onRoundStart?.(round)`，`onRoundEnd` 照常转发。IM 路径一并使用该包装。站内路径外层仍用 `Composite(noop, wsListener)`，保留 Composite 的逐 listener 异常隔离。

**终态广播（各出口只发一次；清理在终态广播前完成，与 `TaskTerminalService`「先清 execution 再发终态」一致，避免重连快照回放已结束 run）：**

| 出口 | 判定 | 动作 |
|---|---|---|
| 成功 | `persist()` 事务成功（本入口把 DB 置 COMPLETED） | `onSaved`（`assistant_message_saved`，try/catch 包裹）→ `releaseExecution` → `session_list_update COMPLETED` + `session_status COMPLETED`（`executionId: runId`、`sessionType`、不带 `unread`）+ 树信号；失败只记日志，outcome 仍为 COMPLETED |
| 失败 | finally 相位清理 `UPDATE ... SET phase='FAILED', runtime_status_json=... WHERE phase IN ('RUNNING','WAITING_APPROVAL')` 且 `affectedRows > 0`、未取消 | `releaseExecution` → `broadcastBackgroundReviewStatus`：先发唯一 `error` 帧（`runtime_status_json` 仍写 `{ executionError, failedKind: 'background_review' }`，保留重试路由）→ `session_list_update FAILED` + `session_status FAILED`（含 `executionId`/`sessionType`，不带 `unread`）+ 树信号 |
| 取消 | 同一清理 UPDATE 命中且 `flag.get()` 为真 | `releaseExecution` → `session_list_update CANCELLED` + `session_status CANCELLED`（含 `executionId`/`sessionType`，不带 `unread`）+ 树信号 |
| 用户取消已由 `handleCancel → finishCancelledSession` 写 CANCELLED | 清理 UPDATE `affectedRows = 0` 且 `started = true`、`flag.get()` 为真 | 不广播（避免与 handleCancel/TTS 双发）；**仍调 `releaseExecution`**：`current===undefined`（TTS 已先清 execution）时清 tool/thinking/心跳与按 runId 归属 trigger，仅不重复 `clearSessionExecution`（见上，非整体 no-op） |
| 早退未置 RUNNING（授权/budget/LOCAL 离线/phase 不允许/配置变化等，`started = false`） | 启动顺序在 RUNNING 广播**之前** return/throw，或 phase CAS `affectedRows=0` 且非取消 | **有意不发任何 `session_status`/error 帧**：前端从未收到本 run 的 RUNNING，没有「RUNNING 等终态」配对，不构成漏发；忙闲与 `WAKE_RESERVED` 收口由 coordinator `finish→release` 清 `active_run_id` 的 dispatch notify 完成（`mainState` 回 IDLE）。若已构造 listener/登记 execution 则调 `releaseExecution` 幂等清残留；未构造则无本 run 残留、可不调。注意：这些非取消失败出口现状也**不**走 `onFailed`（`started=false` 时 finally 的 `if (started)` 块整体跳过），保持现状，不新增错误横幅 |

- **`onFailed` 拆分（保证 FAILED 只发一次）**：`streamEnabled` 路径不调用 `onFailed`，error 帧与相位帧统一由 `broadcastBackgroundReviewStatus` 发；IM/未注入（`!streamEnabled`）路径保留现有 `onFailed` 三帧行为（error + session_status FAILED + session_list_update FAILED，owner 级投递）不改。**不要**把 `create-app.ts` 的 `onFailed` 直接改成只发 error，否则 IM 失败路径会丢状态帧。判定由 runner 持有 `streamEnabled`，无需给 `BackgroundReviewFailedEvent` 新增字段。
- `handleSubscribe` 组装 `session_snapshot` 时，若当前活动执行匹配且带 wakeup trigger 则带回 `wakeupTrigger`（活动相位不限 RUNNING，见 §3.2），终态/无匹配不带。
- 副作用（明确接受）：唤醒轮的 `recordActivity` / `pushTodos` / `pushFileChange` / `updateContextTokens` / `updateRuntimeStatus` 与普通执行同源单 listener，只落一份；`USER_HIDDEN_TOOL_NAMES`、`maskCloudApprovalDenial`、图片处理等过滤原样生效。`onProgressNote` 在 `reviewing` 模式本就关闭，不产生播报。

### 3.2 唤醒分隔条执行期提前出现（问题 2）

**核心改动：触发来源随现有 `session_status RUNNING` / `session_snapshot` 载荷下发；桌面端存会话级实时 trigger，`useMessageRounds` 在 active round 上兜底使用。**

1. **后端预览 trigger（尽力而为的近似列表，非领取集合的精确预测）**：`background-review.ts` 新增 `loadPendingSubagentTriggers(db, { parentSessionId, parentEpoch, runtimeUserId })`，筛选条件对齐 `SubagentResultLedger.consume()` 的可领取谓词：`state='PENDING' AND (next_retry_at IS NULL OR next_retry_at <= NOW(3))`，`parent_epoch` / `runtime_user_id` 对齐，`ORDER BY id ASC LIMIT 32`。复用 `resolveSubagentDisplayName` 产出 `SubagentResultTriggerItem[]`；用 `buildSubagentWakeupMetadata(runId, subagents).triggerSource` 得到 `wakeupTrigger`。查询失败或为空时退化为空数组，仍下发 `{ type:'subagent_result_wakeup', runId, subagents: [] }`（前端通用文案），不阻断唤醒 run。

   **不承诺与 `consume()` 严格同口径/同预算/同集合**（三轮评审修正二轮④）：
   - **度量不同，不共用 32000 字符预算 helper**：预览截的是展示名 item（`eventId/executionId/name/outcome`，每条几十字节），而 `consume()` 的 32000 预算按**完整 payload JSON** 长度扣减（`subagent-result-ledger.ts` 的 `snapshot()` 单条结果可达约 12000 字符）。名称列表的条数边界与 payload 截断后的实际领取边界天然不同；`consume()` 循环还有「首条无论多大都放入」的特判（`budget < value.length && budget < 32000` 首次恒 false），不可抽成通用截断复用。预览只需一个**独立的、按名称 item 条数/长度的保守上限**（如沿用 `LIMIT 32`，名称本身已在 `resolveSubagentDisplayName` 截到 40 字），目的是防止异常多结果撑大 RUNNING 帧，而非模拟领取预算。
   - **筛选是近似对齐，非事务内同一快照**：`consume()` 在 `lockParent` 行锁事务内查询，并额外 JOIN/校验 `session` 的 `deleted=0`、`task_epoch`、`subagent_hold_reason IS NULL`、`runtime_user_id = COALESCE(last_runtime_user_id,user_id)`、`active_run_id<>stopped_run_id` 等；预览是 runner 启动顺序第 1 步、`buildContext`/`executePrepared` **之前**的无锁只读查询（此时结果行确为 PENDING——`consume()` 的 PENDING→CLAIMED 发生在 `executePrepared` 内第一轮 `SubagentResultInputs.collect()`，故不会因已被认领而查空），但预览与随后 `consume()` 之间存在窗口：新结果到达、`next_retry_at` 到期、hold/身份/epoch 变化、并发调度都可能让实际领取集合与预览不同。runner 更早的前置校验（`background-review-runner.ts` 授权/epoch/hold/uid）已挡掉大部分会话级不一致，预览查询自身也带 epoch+uid+PENDING+retry 谓词，残余窗口仅影响执行期名称展示。
   - **权威以落库 metadata 为准**：预览只用于执行期分隔条/文案；最终回复由 `persist()` 的 `loadSeenSubagentTriggers`（`state='CLAIMED' AND claimed_run_id=? AND seen_at IS NOT NULL`，即模型实际领取且送模确认的集合）生成权威 `triggerSource` metadata。期间新增结果、预算/并发导致未领取的事件保持 PENDING/后续另起唤醒，均由最终 metadata 与后续唤醒自然纠正，**不要求预览与最终一致**；执行期可能多列/少列名称，落库刷新后归位。
2. **后端存储与下发**：
   - `StreamingWsRegistry` 增加 `sessionWakeupTriggers: Map<sid, { executionId, trigger }>`，提供 `setSessionWakeupTrigger(sid, executionId, trigger)` / `getSessionWakeupTrigger(sid)` / `clearSessionWakeupTrigger(sid, executionId?)`（带 executionId 时仅匹配归属才删）。`setSessionExecution` 变更 executionId 时清旧 trigger；`clearSessionExecution` 先读当前 executionId 再删对应 trigger（避免陈旧清理误删新执行的 trigger）。
   - `broadcastBackgroundReviewStatus RUNNING` 的 `session_status` data 增加 `wakeupTrigger`；终态帧与普通执行帧不带。`session_snapshot` 在 `currentExecutionId(sid)` 与 trigger 记录的 executionId 一致、且会话处于活动相位（`RUNNING` / `WAITING_APPROVAL` / `RESUMING` / `CANCELLING`）时带回同字段；**不要只限 RUNNING**——唤醒 run 的工具审批会经 `ApprovalRegistry` 发 `WAITING_APPROVAL` / 恢复 `RUNNING`（均不带 executionId）。
   - 最终回复 metadata 仍由 `persist` 写 `message.metadata.triggerSource`；中间工具轮不写 metadata。
3. **桌面端消费**：
   - `desktop/src/utils/messageTriggerSource.ts` 抽出并导出 `parseSubagentWakeupTrigger(raw)`，`getSubagentWakeupTrigger` 与 WS 载荷共用同一严格校验（`type === 'subagent_result_wakeup'`、items 合法，保持现有 metadata 容错语义），不按正文猜测。
   - `desktop/src/stores/session/messages.ts` 增加响应式 `sessionWakeupTriggers` map（key 统一 `String(sessionId)`，与既有 store 一致）与 `setWakeupTrigger(sessionId, trigger | null)` / `getWakeupTrigger(sessionId)`，随会话删除 purge 与 `reset` 清理；另导出「是否仍有未接管的实时/临时 assistant 气泡」判定 helper（§3.3）。
   - `desktop/src/composables/useStreamWS.ts` 按 **executionId 归属切换 + 终态**处理 live trigger，而不是「帧里有没有 trigger 字段」：
     * 终态（`COMPLETED`/`FAILED`/`CANCELLED`/`IDLE`）→ 先记下此前是否有 live trigger（`hadWakeupTrigger`，供 §3.3 COMPLETED 接管拉取）再清空（连同归属 id）。
     * 非终态 `session_status` **带 executionId**：
       - 帧带合法 `data.wakeupTrigger` → 写入，并把归属 id 记为该 `data.executionId`；
       - 帧**无/非法 trigger 字段**时，**仅当本地 live trigger 的归属 id 存在且与帧 `executionId` 不同**（即 executionId 切换＝新执行绑定：普通发送/手动重试/其它端发起/崩溃恢复后的新 run）才清空——保证旧唤醒 trigger 不残留；
       - 若归属 id 与帧 `executionId` **相同**（同一唤醒 run 的后续相位帧：`RESUMING`、`CANCELLING`、重复/恢复 `RUNNING`、其它端对同 run 的相位广播等），即使该帧不带 trigger 字段也**保留现值**，不清空。
     * 非终态 `session_status` **不带 executionId**：一律不动 live trigger——已核实 `ApprovalRegistry.publishPhase` 的 `WAITING_APPROVAL` 与审批后恢复 `RUNNING` 均只发 `{phase, sessionType}`、不带 executionId（`approval-registry.ts`），清空会让分隔条在审批期间消失；这类帧本就不是新执行。
     * 判据要点：**「缺字段」不等于「新执行」**，只有 executionId 归属变化才是清空/覆盖信号。这样不再依赖「唤醒 run 中间帧恰好都不带 id」这一未完全锁死的前提（`RESUMING`/LOCAL 重连恢复等带 id 相位也不会误清）。
     * `session_snapshot`（重连/订阅全量）：终态清空；活动相位带 `executionId` 时——与本地 trigger 归属 id **不同**（重连到另一个执行/新 run）则用快照值覆盖（合法 trigger 设置、无则清空）；**相同**（同一唤醒执行的刷新/重连）则合法 trigger 校正写入、快照未带回 trigger 也**保留**本地现值（审批/恢复窗口或快照时序下后端可能暂未带回，全量快照不应清掉同执行的有效 trigger）；活动快照不带 executionId 时保留现值（初连本地为空，无需清）。
   - `desktop/src/composables/useMessageRounds.ts` 新增可选第 4 参数 `liveTriggerSource?: Ref<SubagentResultWakeupTrigger | null>`：`activeRound` 保留原有「持久化 finalReply 且无 live 气泡则返回 null」判定后，若 round 自身 `triggerSource` 为空且 live trigger 存在，返回带 live trigger 的副本；持久化 trigger 始终优先；`historyRounds` 与历史 round 仍只认消息 metadata（`reply → steps → trailingMessages` 链不变）。
   - `desktop/src/components/chat/ChatRoundList.vue` 传入 `sessionStore.getWakeupTrigger(sessionId)` 计算值（store map 需响应式，`useMessageRounds` 的 computed 才能跟随更新），现有 `v-if="activeRound.triggerSource"` 的 `SubagentWakeupDivider` 自动生效。
   - 时机：唤醒轮首个流式内容/工具事件产生 active round 时即显示（初始模型等待空窗由 run indicator 承载；审批等待期间 live trigger 保留，分隔条不消失）。成功终态后由 §3.3 的 REST 接管与持久化 metadata 接管；失败/取消无最终回复，终态清 live trigger 后不显示。

**边界与影响：** 旧消息无 metadata、普通执行无 `wakeupTrigger` → 不出现假分隔条；IM 会话不建 WS listener；中间工具轮不改 metadata，历史回放/搜索/导出/引用等既有消费方零影响；最终回复 metadata 与现行一致。

### 3.3 实时气泡与持久化回复接管（评审补充）

站内唤醒 run 接入 `WsStreamingEventListener` 后同时存在两条呈现：实时气泡（临时 id），以及 `persist()` 落库后 `onSaved` 发来的 `assistant_message_saved`。不处理会冲突：

- 现有 `insertPersistedAssistantMessage` 会插在实时气泡**之前**；`useMessageRounds` 据此拆成两个连续回合 → 重复正文 + **两个分隔条**（持久化回合按 metadata、active 回合按 live trigger 各画一次）。
- 队列非空时 `shouldRefetchMessagesAfterTurn` 为 false，终态 phase watcher 可能不重拉消息，重复会留到手动刷新。

规则：

1. **成功收尾顺序**：`persist()` 事务提交 → `onSaved`（`assistant_message_saved`）→ `releaseExecution` → `broadcastBackgroundReviewStatus COMPLETED`（与 §3.1 表一致）。保证任何由 `assistant_message_saved` 触发的 REST 拉取都能读到最终回复 + metadata。
2. **`assistant_message_saved` 受众与不重复插入**：
   - **受众前提（三轮 P2-3）**：现状 `onSaved` 在 `create-app.ts` 是 `wsRegistry.send(owner, ...)`，**只发属主 `parent.userId`**；而唤醒 run 的 delta/tool/RUNNING/COMPLETED 经 listener 与 `broadcastBackgroundReviewStatus` 是 `fanout = parent.sharedWorkspaceId != null` 发给共享工作区全部订阅成员。若不改，非属主在线成员能收到实时 delta 与 COMPLETED、各自建临时气泡，却**收不到 `assistant_message_saved`**，走不到下面的「不插入 + 接管拉取」，只能依赖规则 3 的 COMPLETED 补偿；而补偿以 `hadWakeupTrigger===true` 为必要条件，晚加入/错过 RUNNING 或 trigger 已被 release 清掉时该条件不满足，临时气泡会留到手动刷新。**故本方案把唤醒回复的 `assistant_message_saved` 也改为经 `sendToSessionAudienceCompat(registry, sid, parent.userId, event, fanout)` 下发**（与状态帧同受众、同 fallback userId、同一关键队列 FIFO），属主单聊 fanout=false 时行为与现状 `send(owner)` 完全一致；事件体不变，仅投递受众扩大。备选（若不愿扩大 saved 帧受众）：放宽规则 3 终态补偿条件为「`hadWakeupTrigger` 或存在未接管临时/流式 assistant 气泡」，但这会让每个共享成员在每次唤醒完成时都可能全量 REST 拉取，带宽与抖动大于 fanout saved，**推荐前者**。
   - **不重复插入**：桌面端 `isWakeupReply` 分支先判断是否已有未接管的实时/临时气泡（`streamingAssistantMessageIds` / `finishedStreamingAssistantMessageIds` 命中，或末尾 assistant 是 `msg_*` 等非持久化 id 且未被标 interrupted/superseded）。有则**不调用** `insertPersistedAssistantMessage`，改为触发 `mao:background-review-saved` 接管拉取（**不再等 `hasToolRounds`**；`useStreamWS` 对带实时气泡的唤醒回复一律派发该事件，detail 带 `sessionId`；`ChatPanel.vue` / `SideChatPanel.vue` 现有监听器去掉 `!detail.hasToolRounds` 早退，匹配当前会话就 `fetchMessages()`；若新一轮已开始流式，拉取需带 `preserveLiveStream` 以免吞掉下一轮实时气泡）。无实时气泡（IM/未注入、未订阅、断线补齐、或该成员确实没有本地临时气泡）时才保留原插入逻辑（按 messageId 去重，已存在 no-op）。
3. **终态补偿拉取**：`session_status` 终态分支在清空 live trigger 前，若 phase 为 `COMPLETED` 且（`hadWakeupTrigger` 为真 **或** 本会话存在未接管的实时/临时 assistant 气泡——`streamingAssistantMessageIds`/`finishedStreamingAssistantMessageIds` 命中或末尾为非持久化 `msg_*` id），同样派发一次上述接管事件。这覆盖：`assistant_message_saved` 丢失（含共享工作区非属主成员在 fanout 改造前/丢帧时收不到该帧）、队列非空导致 phase watcher 跳过 fetch、成员晚加入错过 RUNNING 致 `hadWakeupTrigger=false`、或回复与实时气泡并存等情况。REST 替换临时气泡后，最终回复的持久化 metadata 接管分隔条，无重复、不跳动；拉取带 `preserveLiveStream`，若下一轮已开始流式不吞新气泡。
4. **失败/取消**：没有持久化最终回复；终态 `finishInterruptedStreamingMessage` 把实时气泡标为 interrupted 作为唯一副本保留，live trigger 清空后不画分隔条；不触发 COMPLETED 接管拉取。
5. **兜底**：`activeRound` fallback 只兜底「已处于 active 且 round 自身无持久化 trigger」；持久化 metadata 始终优先。

**边界：** 接管拉取失败时保留实时气泡正文（无 metadata），下次会话切换/刷新由 REST 归位；不影响服务端落库结果。

### 3.4 手动重试路径（明确不做）

`isBackgroundReviewRetry` 的实时分隔条不纳入本次：重试 run 的已见触发列表只有在模型消费结果（`markSeen`）后才确定，且 `runRetryExecution` 走自建 context 的 `executeFromEvent`（`streaming-ws-handler.ts:3089`）。保留既有结束后 `attachBackgroundReviewTriggerMetadata`（`:4585`）补最终回复 metadata；不改 `executeFromEvent` 签名，不写中间轮 metadata。

## 4. 改动清单

| 文件 | 改动 |
|---|---|
| `backend-ts/src/session/background-review-runner.ts` | 新增可选 `ws` deps；站内路径装配 `WsStreamingEventListener`、登记 wakeup trigger、先发 RUNNING 再执行；显式转发 listener（`onRoundStart` 记录 `beforeRound` 后再转发，不覆盖 Composite）；listener 在 finally dispose；成功顺序 `onSaved → release → 广播`，失败/取消/用户取消按表收口并调用 `releaseExecution`；streamEnabled 路径失败走 `ws.broadcastBackgroundReviewStatus`（error 只发一次），不调 `onFailed`；保留 IM/未注入旧路径 |
| `backend-ts/src/harness/core/background-review.ts` | 新增 `loadPendingSubagentTriggers`（启动时**尽力近似**预览：对齐可领取谓词 PENDING+retry+epoch+uid、`ORDER BY id LIMIT 32`，名称侧独立保守上限，**不**复用/模拟 `consume()` 的 payload 32000 预算；无锁只读、在 `consume()` 认领前执行；失败/空退化空数组，复用名称解析；权威集合仍以 persist 的 CLAIMED+seen 为准） |
| `backend-ts/src/session/ws/streaming-ws-registry.ts` | 新增 `sessionWakeupTriggers`（`{ executionId, trigger }`）存取/按归属清理；`setSessionExecution` 切换时清旧 trigger；`clearSessionExecution` 仅清与当前 execution 匹配的 trigger |
| `backend-ts/src/session/ws/streaming-ws-handler.ts` | 新增公开 `broadcastBackgroundReviewStatus`（RUNNING：`session_status`+`session_list_update`+树信号+`wakeupTrigger`；终态：`session_list_update`+`session_status`，均带 `executionId`/`sessionType`、不带 `unread`，FAILED 先发 fanout `error`，全程 best-effort；按会话受众+共享 fanout）与 `releaseBackgroundReviewExecution`（`current === undefined || current === runId` 清理残留，`current` 为更新执行则 no-op）；`session_snapshot` 在活动相位且 executionId 匹配时带 `wakeupTrigger` |
| `backend-ts/src/create-app.ts` | 装配 `BackgroundReviewRunner` 时注入 ws deps（`wsHandler` 的 registry/listener 依赖、模型解析、两个公开方法）；`onFailed` 保留给 `!streamEnabled` 的 IM/未注入路径，不全局删帧；**`onSaved` 的 `assistant_message_saved` 由 `wsRegistry.send(owner)` 改为 `sendToSessionAudienceCompat(registry, sid, owner, event, parent.sharedWorkspaceId != null)`**，使共享工作区非属主成员也能收到并走同一接管/去重路径（单聊 fanout=false 时等同现状） |
| `desktop/src/utils/messageTriggerSource.ts` | 导出 `parseSubagentWakeupTrigger`，metadata 与 WS 载荷共用 |
| `desktop/src/stores/session/messages.ts` | 响应式 `sessionWakeupTriggers`（key=`String(sessionId)`）+ set/get，纳入 reset/purge；未接管实时/临时气泡判定 helper |
| `desktop/src/composables/useStreamWS.ts` | live trigger 按 **executionId 归属切换 + 终态**处理：带合法 trigger 的帧写入并记归属 id；带 id 但无/非法 trigger 时**仅当归属 id 与帧 id 不同（新执行）才清空**，同 id 非终态缺字段保留；无 executionId 的 `WAITING_APPROVAL`/恢复 `RUNNING` 一律不动；终态清空并记 `hadWakeupTrigger`；snapshot 活动相位按归属 id 覆盖/保留/清空；`assistant_message_saved` 在存在实时气泡时不重复插入并触发接管拉取；COMPLETED 且（`hadWakeupTrigger` 或存在未接管临时气泡）触发接管拉取 |
| `desktop/src/composables/useMessageRounds.ts` | 可选 `liveTriggerSource` 参数，`activeRound` 无持久 trigger 时兜底；持久 metadata 优先 |
| `desktop/src/components/chat/ChatRoundList.vue` | 传入 `sessionStore.getWakeupTrigger(sessionId)` 响应式计算值 |
| `desktop/src/components/chat/ChatPanel.vue`、`SideChatPanel.vue` | `mao:background-review-saved` 监听器去掉 `hasToolRounds` 门槛，匹配会话即 `fetchMessages()`；新一轮已流式时带 `preserveLiveStream` |
| `shared/contracts/src/session.ts` | 无破坏性变更（复用 `SubagentResultWakeupTrigger`，WS 字段名 `wakeupTrigger` 仅文档化） |

不涉及：`agent-execution-context.ts`、`harness-service.ts`、`session.service.ts`、IM 进度卡模块、`ApprovalRegistry`（不改审批帧/语义）、调度/账本。

## 5. 测试计划

- **后端 Vitest**
  - `background-review-runner.spec.ts`：站内 + ws deps 时 RUNNING（含 `wakeupTrigger`、fanout、`executionId`）先于 listener 首事件发出；IM（feishu/dingtalk）与 weixin 不建 ws listener、不发 RUNNING；未注入 deps 退化为现行为；`onRoundStart` 包装同时触发 `beforeRound` 记录与内层 `onRoundStart`/`onRoundEnd`；成功/失败/内部取消各广播一次终态（均带 `executionId`/`sessionType`、不带 `unread`）；失败 error 帧经 audience fanout 只发一次，且 `!streamEnabled` 仍走旧 `onFailed` 三帧；用户 `handleCancel` 已写 `CANCELLED`（`started=true`、清理 UPDATE affectedRows=0、flag 真）时 runner 不重复广播但仍调用 release 清残留（`current === undefined` 时清 toolCalls/thinking/heartbeat/trigger，仅不重复 clearSessionExecution，非整体 no-op）；`started=false` 早退（授权/budget/LOCAL 离线/phase CAS 失败）不发任何 RUNNING/终态/error 帧、不调 `onFailed`（finally 的 `if(started)` 块跳过），已构造 listener 时 release 幂等、未构造则无本 run 残留，忙闲收口由 dispatch release 负责；`releaseExecution` 归属守卫：`current` 为更新 runId 时整体 no-op 不误清新执行，`current===runId`/`undefined` 才清；`buildContext` 失败也 dispose listener。
  - `background-review.spec.ts`：预览 `loadPendingSubagentTriggers` 对齐可领取谓词（PENDING、`next_retry_at` 到期/为空、epoch+runtimeUserId、按 id ASC、`LIMIT 32`）、名称侧独立保守上限与 40 字截断、查询失败/空数组退化空 `subagents`、名称回退；**不**断言与 `consume()` 的 payload 32000 预算同一边界（度量不同）；补一条「预览为 PENDING 近似、最终权威来自 CLAIMED+seen 的 `loadSeenSubagentTriggers`」的说明性/集成用例（预览多列不影响最终 metadata）。
  - 调度租约回归（锁三轮 P0 结论）：RESULT_WAKE 经 coordinator `tryStart` 置 `active_run_id`/`dispatch_kind=RESULT_WAKE` 后、`wake()` 执行期间，`composeSnapshot.mainState==='RUNNING'`（有等待时 `WAITING_SUBAGENTS`）、`canSendNow=false`；`finish/release` 后回 IDLE——保证桌面 `isMainBusy`/`agentRunning`/`activeRound` 的 `!sending` 门禁在唤醒执行期为真，不静默失效。
  - `streaming-ws-registry.spec.ts` / handler spec：wakeup trigger 存取与执行切换清理（按 executionId 匹配，陈旧 `clearSessionExecution` 不删新 trigger）；`session_snapshot` 在 RUNNING 与 WAITING_APPROVAL 且 executionId 匹配时带回 `wakeupTrigger`，终态/清理/不匹配不带；`releaseBackgroundReviewExecution` 在 `current === runId` 与 `current === undefined` 两种情形清理一致；`broadcastBackgroundReviewStatus` 各相位载荷（executionId/sessionType/无 unread）、fanout、FAILED error 先于 list/status 且只一次；广播异常不改写 outcome。
  - 回归：重试路径 `attachBackgroundReviewTriggerMetadata` 保持（结束后最终回复带 metadata）。
- **桌面单测**
  - `messageTriggerSource.test.ts`：WS 载荷解析与 metadata 解析规则一致，非法形状返回 null。
  - `useStreamWS.test.ts`：带合法 trigger 的 RUNNING 写入并记归属 id；**同 executionId 的非终态帧（RESUMING/重复 RUNNING/恢复）即使不带 trigger 也保留不清空**；仅当帧 executionId 与归属 id **不同**（新执行）且无/非法 trigger 时才清空；**不带 executionId 的 WAITING_APPROVAL / 恢复 RUNNING 一律不动**；终态清空并在 COMPLETED 且（`hadWakeupTrigger` 或有未接管临时气泡）时触发接管拉取；snapshot 活动相位按归属 id 覆盖/同 id 保留/异 id 清空、终态清空、无 executionId 保留；`session_status COMPLETED` 后 `suppressedStreamSessions`/active execution 正常收口。
  - `useMessageRounds.test.ts`：仅 live trigger（无 metadata、有流式气泡）时 `activeRound.triggerSource` 命中；持久化 metadata 优先；普通执行不显示；审批等待（live trigger 保留）仍显示。
  - `assistant_message_saved` / 接管测试：存在实时气泡时不插入第二条消息并发出接管事件；无实时气泡时保留原插入；消息已含 `messageId` 时 no-op；COMPLETED 且（`hadWakeupTrigger` 或存在未接管临时气泡）触发接管拉取，`hadWakeupTrigger=false` 但末尾是未持久化 `msg_*` 气泡时也拉取（覆盖共享工作区非属主成员错过 saved/RUNNING）；队列非空情形也拉取；下一轮已开跑时拉取保留新实时气泡（`preserveLiveStream`）；`ChatPanel`/`SideChatPanel` 监听器对无工具轮唤醒回复也拉取。
  - 后端 fanout：`onSaved` 的 `assistant_message_saved` 在 `sharedWorkspaceId != null` 时经 session audience 发给全部订阅成员（非仅 owner），单聊 fanout=false 时仅 owner、与现状 `send(owner)` 等价；事件体/去重 messageId 不变；非属主成员收到后同样走「有临时气泡→不插入+接管拉取」。
  - 组件测试：`session_status RUNNING` + `content_delta` + `tool_call_start`（带 `wakeupTrigger`）驱动 activeRound 分隔条渲染在步骤之前，无需预置持久化步骤消息；审批期间不消失。
- **验证命令**：`cd backend-ts && npm run build && npm test`（落盘后 grep 摘要）；`cd desktop && npm run build`；E2E 手动链路：spawn 后台子代理 → 完成唤醒 → 观察桌面实时步骤 + 分隔条 → 终态后历史折叠归位、无重复回复、输入框/指示器复位；有工具轮与无工具轮各验一次，并验运行中刷新快照恢复、队列非空与审批等待场景。

