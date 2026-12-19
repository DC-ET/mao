# 飞书/钉钉触发类任务进度卡片技术方案

- 日期：2026-12-19
- 状态：已实现（2026-12-19，feat/triggered-progress-card 分支；前序评审补入的现状断点已随实施落地）。实施与设计差异：① 旧结果推送出口只有 sessionId（无 executionId），去重闸门按「会话最新账本行」判定（同会话执行串行，`claimFinalFallbackBySession`）；② 触发来源名称经装配层注入的 `setTriggerNameResolver` 按 refId 回查 DB；③ 钉钉适配器由 runtime 暴露 `createRunProgressAdapter` 工厂复用内部凭据/模板依赖；④ 重试沿用失败卡原卡与现有 retry 链路，未新增独立账本分支。本文不含发布
- 需求文档：[飞书与钉钉触发类任务从开始展示进度卡片需求](../../requirements/2026-12-19-feishu-dingtalk-triggered-progress-card-requirements.md)
- 关联方案：[异步子代理唤醒](../../plan/2026-12/2026-12-15-async-subagent-wakeup-technical-design.md)、[子代理结果回传页面反馈](../../requirements/2026-12-18-subagent-result-wakeup-feedback-requirements.md)

## 1. 目标与边界

为飞书、钉钉通道会话的三类系统触发补上「开始即发卡片 → 执行中持续更新 → 终态原地收口」的完整进度体验：

| 触发来源 | 触发标识 | 当前路径 |
|---|---|---|
| 定时任务 | `SCHEDULED` + 任务 id/名称 | `ScheduledTaskService` → `createScheduledLiveExecution` → WS `runExecution` |
| 信号哨兵 | `SIGNAL` + watcher id/名称 | `WatcherService` → `OpenRunService` → `createScheduledLiveExecution` → WS `runExecution`（或排队后执行） |
| 子代理结果唤醒 | `BACKGROUND_REVIEW` + 子代理名称列表/runId | `SessionDispatchCoordinator` → `BackgroundReviewRunner` |

不改变：

- 定时任务、信号哨兵的触发、合并、排队、重试、预算、权限和入队规则；
- 子代理异步调度、结果账本、任务代次、队列准入和唤醒语义；
- 用户主动发消息的飞书/钉钉进度卡逻辑、微信通道现有行为；
- 飞书/钉钉卡片模板协议。飞书新增字段须兼容已发布模板；钉钉通过现有 `cardParamMap` 拼装正文。

## 2. 现状与差距

### 2.1 已具备的能力

- 飞书：`feishu-cards.ts` 的 `createFeishuProgressCardHelper`、`createPatchedProgressHelper`，`progress-card.ts` 的 `buildFeishuProgressCard`，`card-progress-listener.ts` 的 `FeishuCardProgressListener`，`feishu_progress_card` 活跃映射和 `feishu_card_snapshot` 终态快照。
- 钉钉：`dingtalk/runtime.ts` 的 `createProgress`、`cardProgress`，`dingtalk/card-body.ts` 的 `progressCardParams`，`card-client.ts` 的 `createAndDeliverCard` / `updateCard`，`dingtalk_progress_card` 活跃映射。钉钉复用了同一个 `FeishuCardProgressListener` 监听 Agent 事件。
- 定时任务/信号哨兵最终都进入 `StreamingWsHandler.runExecution` / `executePersistedUserPrompt`，调用 `harnessService.executeFromEvent`，AgentLoop 事件来源一致。
- `BackgroundReviewRunner.run` 已经调用 `harness.executePrepared`，但使用 `NoopAgentEventListener`，只在成功后通过 `background-review-im` 发最终回复。

### 2.2 缺口

1. `runExecution` 仅对用户入站路径创建了通道进度卡；定时任务/信号哨兵只走 WS 事件监听，没有创建通道卡片。
   - 注意：`executePersistedUserPrompt` 同时服务用户入站与 live 执行两条路径，普通用户消息路径内已有 `createFeishuProgressCard` / 钉钉 `createProgress`；接入点必须区分「本次执行是否带 TriggeredRunContext」，带则走 `progressService.begin` 且**跳过**原入站建卡逻辑，避免同一执行双卡。
2. 定时任务终态后走 `ScheduledTaskService.pushFinalReplyIfApplicable`；信号哨兵走 `TaskTerminalService.pushSignalChannelReply → pushFinalReply`；后台唤醒走 `background-review-im`。三处都只处理最终结果，且是独立去重逻辑，没有“进度卡已呈现最终结果”的共享事实。
3. `feishu_progress_card` / `dingtalk_progress_card` 只有 `session_id` 唯一映射，未绑定 `executionId/runId`，无法识别迟到事件或恢复时区分旧执行；传给通道的结果卡没有统一执行账本。
4. 定时任务/信号哨兵的排队行虽然有 `source_type`、`scheduled_task_id`、`signal_watcher_id` 等字段，但 live 执行入口没有把完整触发元数据传到进度卡服务。

## 3. 总体架构

新增三层，但**不把通道 SDK 代码放进 schedule/signal 域**：

```text
ScheduledTaskService / WatcherService / BackgroundReviewRunner
                    │ TriggerContext
                    ▼
       ChannelRunProgressService（session 域，通道无关）
   ┌────────────────┼────────────────┐
   ▼                ▼                ▼
FeishuProgressAdapter DingtalkProgressAdapter  ProgressLedger（DB）
   │                │                │
 buildFeishuProgressCard  progressCardParams   channel_run_progress
 FeishuCardProgressListener FeishuCardProgressListener
 create/patch feishu card  create/update dingtalk card
   │
   └── 结果推送去重 / 恢复扫描 / 回退 final push
```

### 3.1 新增模块（建议）

| 文件 | 职责 |
|---|---|
| `backend-ts/src/session/channel-run-progress.ts` | 定义 `TriggeredRunContext`、`ChannelProgressAdapter`、`ChannelProgressHandle`，实现 `ChannelRunProgressService` 调度、账本、去重和恢复扫描 |
| `backend-ts/src/feishu/run-progress-adapter.ts` | 用现有 `buildFeishuProgressCard` / patched progress 适配飞书创建、PATCH、终态、目标路由和回调参数 |
| `backend-ts/src/dingtalk/run-progress-adapter.ts` | 用现有 `progressCardParams` / `createAndDeliverCard` / `updateCard` 适配钉钉创建、更新、终态和模板降级 |
| `backend-ts/src/session/progress-card-listener.ts`（或复用） | 把现有 `FeishuCardProgressListener` 抽象为通用进度卡监听器；保留旧导出别名避免大范围 import 改动 |
| 新 Flyway 迁移（按实施时最大编号 +1，当前参考 `V242`） | `channel_run_progress` 账本表；现有两通道 active 映射表增加 `execution_id`、`trigger_kind`、`trigger_label` |

### 3.2 核心类型（提案）

```ts
type TriggerKind = 'SCHEDULED' | 'SIGNAL' | 'BACKGROUND_REVIEW';

interface TriggeredRunContext {
  sessionId: number;
  executionId: string;             // runExecution 的 executionId；后台唤醒用 runId
  userId: number;                  // 会话/执行授权主体
  runtimeUserId: number;
  source: 'feishu' | 'dingtalk';
  trigger: {
    kind: TriggerKind;
    refId: string | null;          // taskId / watcherId / review runId
    names: string[];               // 定时任务名 / 哨兵名 / 子代理任务名
    label?: string;                // 已解析的展示文案，名称缺失时用通用文案
  };
  targetSnapshot: string;          // 渠道目标绑定指纹
  queuedCardId?: string | null;    // 已有排队卡 messageId/outTrackId
}

interface ChannelProgressHandle {
  channel: 'feishu' | 'dingtalk';
  cardId: string;
  listener: AgentEventListener;     // 复用 FeishuCardProgressListener
  completed: Promise<boolean>;     // 或者由 finish 方法统一驱动
  complete(text: string, messageId?: number): Promise<boolean>;
  fail(reason: string): Promise<boolean>;
  cancel(interrupted?: boolean): Promise<boolean>;
  updateRunning(...): Promise<void>;
  finishFallback(terminal: ...): Promise<void>;
}
```

`ChannelRunProgressService.begin(ctx)`：仅在通道 adapter 可创建且授权通过时返回 handle；否则返回 `null`，调用方继续执行并走原最终推送。`finish` 负责调用 handle 终态更新并 CAS 更新账本，返回值告诉调用方是否仍需旧结果推送。

## 4. 触发元数据传播

### 4.1 定时任务 / 信号哨兵（liveExecution）

- 扩展 `createScheduledLiveExecution` 的入参为一个结构化对象（或在现有位置参数后追加可选 `triggerMeta`，内部封装，避免再继续堆位置参数）：
  ```ts
  interface LiveTriggerMeta {
    kind: 'SCHEDULED' | 'SIGNAL';
    refId: number;
    name?: string;
  }
  ```
- 定时任务 `ScheduledTaskService` 在 `executeTask` / 忙时入队解码路径都已有 `task.id` 与任务名；首次执行透传 `scheduledTaskId` 和名称，队列消费时从 `message_queue.scheduled_task_id` 读取并回查任务名。信号哨兵从 `OpenRunService` 的 `signal.watcherId` 和 watcher 名称读取；`WatcherService` 传给 `runInput.signal` 已包含 `watcherId`，补充 watcher name（或由 progress service 按 id 查询，二者择一，统一走 DB 查询避免提示词解析）。
- 现状断点（SIGNAL 直跑）：`OpenRunService` 直跑调用 `liveExecution(session, userId, executionId, savedMessage, startedAt, null, input.source)`（open-run.service.ts），watcherId 目前**未透传**；须在该调用点把 `signal.watcherId` 作为 `LiveTriggerMeta.refId` 一并传出，否则哨兵直跑只有 kind 没有名称。
- 队列执行：`message_queue` 现有 `source_type`、`scheduled_task_id`、`signal_watcher_id`、`open_trigger_id` 字段是触发元数据来源；在 `runExecution` 的入参增加 `triggerContext`（由 `executePersistedUserPrompt` / 自动消费队列入参透传），**不能从 `savedMessage.content` 的文本头解析来源**。旧队列行缺字段时退化为无来源行（不建卡或仅按 source 建普通卡），不影响执行。
  - 现状断点（队列消费元数据传递）：自动消费队列当前只经 `adoptQueueSettlement` 把 `scheduledTaskId/source/openTriggerId/openCallLogId` 写入 `queueSettlements`（V133 口径，`signal_watcher_id` **不在 settlement 中**，`queueSettlementOf` 未读取该列）；`executePersistedUserPrompt` 只接收 `scheduledTaskId`/`source` 两个标量。须扩展 `QueueSettlement` 增加 `signalWatcherId`，并把 `runExecution` → `executePersistedUserPrompt` 的 `triggerContext` 从 settlement 构造（而不是继续加位置参数）。
  - 现状断点（WEBHOOK/API 来源）：队列 settlement 的 `source_type` 还可能是 `WEBHOOK`/`API`（开放触发器）。本次三类触发不含这两种，`triggerContext` 构造时须显式排除，不建触发卡、保持现有收件箱来源徽标行为。
- `TriggeredRunContext.names` 为空时显示「定时任务触发」「信号哨兵触发」，不阻塞执行。

### 4.2 子代理结果回传（BackgroundReviewRunner）

- `BackgroundReviewRunner` 在 `authorizeIm` 通过后、`harness.executePrepared` 前调用 `progress.begin({... executionId: runId, trigger: { kind: 'BACKGROUND_REVIEW', names: subagentNames, label } })`。
- 现状断点（重试路径）：失败后台唤醒重试走 `runRetryExecution`（带 `retryTaskId`/attemptNo），同样使用 `NoopAgentEventListener` 且终态仍经 `background-review-im`；重试成功时不得为同一 runId 重复建卡——账本 `UNIQUE(channel, session_id, execution_id)` 已按 runId 挡住，但须明确重试路径也调用 `progress.begin` 并处理「账本行已存在且已 `CARD_FINAL`」的情形（直接复用旧终态卡，不重复投递）。
- 子代理名称从本次唤醒对应 `subagent_result_event` 已声明的 `childSessionId` / 子代理标题读取；如果结果被合并，收集该 run 已领取结果对应的名称，去重后展示，例如「子代理「风险检查」「资料整理」结果回传触发」；读取失败用「子代理结果回传触发」。
- 初卡可在结果正式领取前一并展示通用来源，随后 progress 更新为完整名称；不能在领取前读取未授权的历史子代理结果正文，名称查询仅限当前 run 的待处理/已领取事件。

## 5. 执行流程接入

### 5.1 `runExecution` 接入点

在 `StreamingWsHandler` / `executePersistedUserPrompt` 路径：

1. 取得执行权、写入 `RUNNING`、登记 `cancelFlag` / `executionId` 后，但调用 `harnessService.executeFromEvent` 前，调用 `progressService.begin(triggeredRunContext)`。仅 `SCHEDULED` / `SIGNAL` 的触发器执行走这里；普通用户消息保持原 `createFeishuProgressCard` / DingTalk 现有入站路径，不重复建卡。
2. 成功返回 `handle` 时，用 `CompositeAgentEventListener.of(wsListener, handle.listener)` 传入 `harnessService.executeFromEvent`；没有 handle 时沿用原监听器。
3. 取消、失败、正常完成分支调用对应 `handle.cancel(...)` / `handle.fail(...)` / `handle.complete(finalText, messageId)`，并在终态落库后通过账本记录 `CARD_FINAL` 或 `FALLBACK_REQUIRED`。不再让 `ScheduledTaskService` 的最终 pusher 同时发送成功结果。
4. 卡片结束或成功回退后，清理原有 `feishu_progress_card` / `dingtalk_progress_card` 活跃映射；保留账本和终态快照用于去重/恢复。

`runRetryExecution`（针对失败卡片的重试）也使用同一个 progress service，复用原卡的 `cardId` / `outTrackId`，用新的 `executionId` 写一条新账本记录并绑定原 `progressCardMessageId` / `progressCardOutTrackId`；旧执行记录不可被新执行更新覆盖。

### 5.2 定时任务 / 信号哨兵终态回退

- `ScheduledTaskService` 当前 `sendFeishuReplyIfApplicable(sessionId)` / `sendDingtalkReplyIfApplicable(sessionId)` 与 `TaskTerminalService.pushSignalChannelReply(session, phase, notifySource)` 增加 `executionId` 参数（由已有 executionId 透传）。
- 这些函数在发最终结果前调用 `ChannelRunProgressService.claimFinalFallback(sessionId, executionId, channel)`：
  - 账本状态 `CARD_FINAL`：跳过最终结果推送；
  - `FALLBACK_REQUIRED`：CAS 到 `FALLBACK_SENDING` 后走现有 `pushFinalReplyIfApplicable` / `deliverScheduledDingtalkReply` / Feishu scheduled pusher；成功后 `FALLBACK_SENT`，失败释放并退避；
  - 没有账本记录（普通消息/旧触发）：保持原有发送；
  - 账本仍在 `RUNNING`：不再发最终结果，防止终态更新中重复发送，交由终态/恢复流程处理。
- `pushFinalReplyIfApplicable` 需按 `executionId` 查账本，不能只按 `sessionId` 猜最近一条；调用方缺少 executionId 时保持原行为并记录兼容日志，实施时补齐所有触发调用点。

### 5.3 子代理结果唤醒与 `background-review-im` 互斥

现有 `background_review_delivery` 是后台结果的持久化授权/投递账本，保留其地址授权和最终重试机制，只扩展状态对接进度卡：

1. `authorizeIm` 仍负责校验原目标、生成 `targetHash`、写 `background_review_delivery`（`AUTHORIZED`）。
2. `BackgroundReviewRunner` 在获得授权并进入执行前，用同一 `ReviewTarget` / `targetHash` 创建进度卡，并写 `channel_run_progress`（`RUNNING`）。
3. `persist` 事务仍保存最终 ASSISTANT 消息和 `background_review_delivery`，但状态改为 `CARD_ACTIVE`（不再在 `enqueueIm` 时无条件设为 `PENDING`），事务提交后再调用 `progress.finish(COMPLETED, text, messageId)`：
   - 终态卡片成功：`background_review_delivery` CAS `CARD_ACTIVE → CARD_SENT`，账本 `CARD_FINAL`；
   - 终态卡失败：`background_review_delivery` 回到 `PENDING` 并记录 backoff，沿用现有 `retryDeliveries` 文本兜底；
   - 卡片创建失败（`begin` 返回 null）：不写 `CARD_ACTIVE`，直接沿旧 `enqueueIm → deliverIm` 路径，等于旧逻辑。
4. 崩溃窗口：`persist` 已提交但卡片未更新时，`background_review_delivery` 留 `CARD_ACTIVE`，由启动/周期对账根据账本和已保存消息尝试补终态；补失败则转 `PENDING` 走旧投递，不再重跑模型。
5. `onFailed` / 取消分支更新卡片为 FAILED/CANCELLED，不产生 PENDING 最终投递；若该 run 无进度卡则维持现有行为。
6. 明确禁止双发：进度卡成功终态后 `background_review_im.deliverIm` 不得再发送同一文本；只有 `PENDING` 状态才允许走旧文本/markdown 兜底。

## 6. 通道适配器设计

### 6.1 公共接口

```ts
interface ChannelProgressAdapter {
  channel: 'feishu' | 'dingtalk';
  resolveTarget(ctx: TriggeredRunContext): Promise<ProgressTarget | null>;
  create(target: ProgressTarget, card: CardInit): Promise<ProgressHandle | null>;
  resume?(row: ActiveCardRow, ctx: TriggeredRunContext): Promise<ProgressHandle | null>;
}

interface ProgressHandle {
  cardId: string;
  listener: AgentEventListener;        // 复用 FeishuCardProgressListener
  complete(text: string, messageId?: number): Promise<boolean>;
  fail(reason: string): Promise<boolean>;
  cancel(interrupted?: boolean): Promise<boolean>;
  dispose(): void;
}
```

`ProgressHandle` 的 `complete/fail/cancel` 与现有 `FeishuCardProgress` 语义一致：成功返回 `true` 才表示卡片已承担可见结果；`false` 表示应走最终结果兜底。卡片内容构建函数负责把 `trigger.label` 注入顶部；事件监听器持续调用 `update('RUNNING', round, content, tools)`。

### 6.2 飞书适配器

- 把 `createFeishuProgressCardHelper` 的入参从 `FeishuInboundContext` 抽象为 `FeishuProgressTarget`：
  ```ts
  interface FeishuProgressTarget {
    botId: number; appId: string; chatType: 'p2p' | 'group';
    chatId: string; senderOpenId?: string; senderUnionId?: string;
    threadRootMessageId?: string | null;
    progressCardMessageId?: string | null;
  }
  ```
  用户入站路径从 `FeishuInboundContext` 构造该对象；触发路径从 `feishu_session_channel`、`feishu_binding`、`feishu_thread_session` 解析，复用与 `background-review-im.resolveRoute` 相同的目标/权限校验逻辑，避免两套路由漂移。
- 触发路径不回复用户消息，也没有入站 `messageId`：话题会话回复到话题根消息（`threadRootMessageId`），普通群/私聊用 `message.create` 发到原 `chat_id` / `open_id`；发送成功返回 `message_id` 后写 active 映射并记录 `feishu_progress_card.execution_id`、`trigger_kind`、`trigger_label`。私聊卡片发送写入 `recordP2pMessage(..., 'OUT')`，与现有进度卡行为一致。
- 卡片构建：`buildFeishuProgressCard` 增加可选 `triggerLabel` 参数（放在状态行之前/之后作为系统来源 markdown 区块），默认 `undefined` 不影响普通用户卡；`createPatchedProgressHelper` 的 `buildCard` 闭包传入 `triggerLabel`，所以所有 running/terminal PATCH 都保留来源。
- `FeishuCardProgressListener` 作为共享 listener 直接使用；终态成功写 `feishu_card_snapshot` 时现有 `persistTerminal` 逻辑继续复用，`messageId` 使用最终 ASSISTANT 消息 id。`FeishuActiveProgressRegistry` 句柄按 `sessionId` 绑定路径维持；新增执行 ID 校验放在 `channel_run_progress` 和 adapter 的 `complete/fail/cancel` 中，防止旧 run 的迟到回调改写新卡。
- 失败卡重试/取消按钮：在 card action value 中扩展 `executionId`（或通过 active 账本反查 cardId 对应当前 execution），`card-action.service` 在原来的 sender/session 校验后增加「cardId 属于当前活跃账本且 executionId 匹配」校验；旧卡对已终结/被新 run 占用的会话返回过期提示，不取消/重试新任务。触发卡的 `senderOpenId` 从原绑定用户解析，不取最近一条群发言。

### 6.3 钉钉适配器

- 抽出 `createDingtalkTriggeredProgress(target, ctx)`，复用 `dingtalk/runtime.ts` 的 `credentialsOf`、`templateOf`、`cardProgress`、`createAndDeliverCard`、`updateCard`；把 `createProgress` 中的「从 context 构造」与「从目标构造」共用一段内部实现，避免复制逻辑。
- 目标解析复用 `resolveSendTarget(sessionId)` 的 `dingtalk_chat` + bot + conversation 逻辑，并校验 `session.userId` / runtime user 的绑定；私聊和群聊都使用原 conversation，不因最近发言变化改投。`senderUserid` 取原授权用户的钉钉 userid，用于卡片按钮鉴权和会话详情。
- 卡片内容：`progressCardParams` 增加 `triggerLabel?: string`（无模板兼容问题，作为已有 `detail`/状态行前的纯文本拼接），保留现有 `canCancel/canRetry/canFeedback/canOpenSession` 变量。钉钉没有飞书独立子代理区块，子代理名称/运行数量先拼入正文摘要（最多受现有 `CARD_BODY_MAX` 截断），后续若模板增加字段再扩展参数，不要求本次改模板。
- `createAndDeliverCard` 成功记录 `outTrackId`，`dingtalk_progress_card` 写 `execution_id/trigger_kind/trigger_label`；无进度卡模板时返回 `null` 并使用现有 `deliverScheduledDingtalkReply`/文本推送兜底；排队卡存在时沿用「升级不新建」逻辑。
- 终态复用 `cardProgress.update('COMPLETED'|'FAILED'|'CANCELLED', ...)`；`FeishuCardProgressListener` 可继续跨通道复用（其名称保留，内部不依赖飞书 SDK）。钉钉回调的 `senderUserid/sessionId` 校验沿用现有逻辑，并增加 outTrackId 对应活跃 executionId 的校验，避免旧卡操作新任务。

### 6.4 卡片内容与刷新

- 初始卡：状态行「执行中 · 第 0 轮」+ 来源行（如「定时任务「每日巡检」触发」）+ 「任务已接收，正在准备执行。」+ 取消/会话详情按钮。
- 运行中：沿用 `FeishuCardProgressListener` 的节流队列（轮次、正文 delta、工具 start/result、在途工具耗时 tick、子代理摘要、待回答/审批）。飞书继续展示后台子代理区块；钉钉把后台子代理数量/名称摘要放在正文；工具列表仍为「本轮工具」。
- 终态：COMPLETED 显示最终回复、轮次和耗时；FAILED 显示原因；CANCELLED 显示取消。终态文本统一经 `clipCardText` / 飞书 `clipCardText` 截断，不展示模型隐藏思考和敏感参数。
- 触发来源文案：
  - `SCHEDULED`：「定时任务「{任务名}」触发」，名称缺失为「定时任务触发」；
  - `SIGNAL`：「信号哨兵「{名称}」触发」，缺失为「信号哨兵触发」；
  - `BACKGROUND_REVIEW`：一个结果「子代理「{名称}」结果回传触发」，多个结果「子代理「{A}」「{B}」结果回传触发」，名称缺失为「N 个子代理结果回传触发」。
- 监听器改造约束（现状核对）：`FeishuCardProgressListener` 构造依赖 `FeishuCardProgress` 接口（progress 更新句柄）而非通道 SDK，跨通道复用成立；但「触发来源行」是卡片内容的一部分，listener 只产出 `update(state, content, tools, round)`，**来源行必须由 adapter 注入卡片 body 构建层**（飞书 `buildFeishuProgressCard` / 钉钉 `progressCardParams`），不能改 listener 的更新签名，否则普通用户消息路径的卡也会带上来源行。

## 7. 持久化与数据模型

建议新增统一账本表（名称实施时可微调，字段按下表）：

```sql
CREATE TABLE channel_run_progress (
  id BIGINT NOT NULL AUTO_INCREMENT,
  channel VARCHAR(16) NOT NULL,               -- feishu / dingtalk
  session_id BIGINT NOT NULL,
  execution_id VARCHAR(64) NOT NULL,          -- runExecution executionId / background review runId
  trigger_kind VARCHAR(24) NOT NULL,          -- SCHEDULED / SIGNAL / BACKGROUND_REVIEW
  trigger_ref VARCHAR(128) NULL,              -- task id / watcher id / review run id
  trigger_label VARCHAR(255) NOT NULL DEFAULT '',
  bot_id BIGINT NULL,
  card_id VARCHAR(128) NULL,                  -- feishu message_id / dingtalk outTrackId
  target_hash CHAR(64) NOT NULL,              -- 绑定/目标指纹，防漂移
  owner_user_id BIGINT NULL,
  state VARCHAR(24) NOT NULL,                  -- CREATING/RUNNING/CARD_FINAL/FALLBACK_REQUIRED/FALLBACK_SENDING/FALLBACK_SENT/FAILED/CANCELLED
  message_id BIGINT NULL,                     -- 对应最终 ASSISTANT message id
  error VARCHAR(500) NULL,
  attempts INT NOT NULL DEFAULT 0,
  next_retry_at DATETIME(3) NULL,
  started_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_channel_run_progress_exec (channel, session_id, execution_id),
  KEY idx_channel_run_progress_due (state, next_retry_at),
  KEY idx_channel_run_progress_session (session_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

- 现有 `feishu_progress_card`、`dingtalk_progress_card` 增加 `execution_id VARCHAR(64) NULL`、`trigger_kind VARCHAR(24) NULL`、`trigger_label VARCHAR(255) NULL`（保留按 `session_id` 唯一约束作为「一会话一张活跃卡」；终态删除活跃行，账本保留历史）。
- 状态机：
  ```text
  CREATING ──创建成功──> RUNNING ──终态卡成功──> CARD_FINAL
     │                      │
     └─创建失败─────────────┴─终态卡失败/无法创建──> FALLBACK_REQUIRED
                                                     │ claim
                                                     ▼
                                              FALLBACK_SENDING
                                                 │        │
                                                成功      失败 → FALLBACK_REQUIRED(backoff)
                                                 ▼
                                             FALLBACK_SENT
  RUNNING/终态分支遇到执行失败、取消 → FAILED/CANCELLED（终态卡成功或失败原因已记录）
  ```
- 写入时机：
  1. `begin` 前插入/尝试 `CREATING` 行（`UNIQUE(channel, session_id, execution_id)` 杜绝同一执行重复建卡）；
  2. 卡片 API 返回 cardId 后 `RUNNING`，写 active 映射；
  3. 终态：`complete/fail/cancel` 结果 CAS 更新 `CARD_FINAL` / `FAILED` / `CANCELLED`；若终态卡调用失败写 `FALLBACK_REQUIRED` 并设置 `next_retry_at`；
  4. 旧通道结果 pusher 调 `claimFinalFallback`，按状态 CAS 保证同一执行至多一次最终兜底。
- `background_review_delivery` 扩展状态（无需新表）：`AUTHORIZED`（原有）、`PENDING`（旧文本兜底待发）、`SENDING`、`SENT`、新增 `CARD_ACTIVE`、`CARD_SENT`。状态迁移和 `channel_run_progress` 在同一执行生命周期内对齐；`background_review_delivery` 仍保存原渠道地址授权与 `target_hash`，作为后台结果最终兜底的唯一来源。
- `message_queue` 已有 `source_type/scheduled_task_id/signal_watcher_id/open_trigger_id` 保持；必要时补 `trigger_name` 不必须（按 ref id 查名称即可）。

## 8. 权限、目标与重复防护

- 目标解析统一放在 adapter 的 `resolveTarget`，与现有结果推送共用路由函数：
  - 飞书：`feishu_session_channel` + `feishu_bot` + `feishu_binding` + `feishu_thread_session`；私聊 `chat_type=p2p`、群聊 `group`、话题 `threadRootMessageId`。bot 停用/绑定失效/非成员/会话删除返回 `null`。
  - 钉钉：`dingtalk_chat` + `dingtalk_bot` + `dingtalk_binding`；私聊/群必须有 bot 与合法 conversation，机器人被禁用/模板缺失按降级策略处理。
- 触发卡的 `target_hash` 在创建时写入账本，终态回退/恢复/回调均重算并匹配；目标漂移不发送卡片或转换 `FALLBACK_REQUIRED` 后按现有安全规则处理。
- 所有最终结果出口（`ScheduledTaskService.pushChannelResult`、`TaskTerminalService.pushSignalChannelReply`、`background_review_im.deliverIm`）都先经过账本去重：`CARD_FINAL/CARD_SENT` 不发送，`FALLBACK_REQUIRED/PENDING` 才允许走旧结果通道；同一 executionId 的最终推送用 CAS 抢占，重试最多一次成功发送。
- 触发卡创建与排队卡：已有 `progressCardMessageId/progressCardOutTrackId` 直接原位升级（钉钉现有逻辑保留，飞书同理 PATCH 既有 message_id），此时复用同一个 `card_id`；新执行只有在新卡创建成功后才更新 active 映射，避免覆盖上一张卡的旧映射。

## 9. 恢复、重试与异常处理

### 9.1 启动/崩溃恢复

- 启动恢复顺序：先由现有 `CrashRecoveryRunner` 恢复活跃会话执行；`createFeishuRecoveryProgress` / `dingtalk.recoverProgress` 从 active 映射读取 `card_message_id/outTrackId` 和新增的 `execution_id/trigger_label`，只对当前执行 id 匹配的卡继续更新；找不到对应账本或 execution 已终结时不再绑定旧卡，走终态补齐/清理。
- 新增 `ChannelRunProgressService.recover()`（启动及周期扫描，参照 `SessionDispatchCoordinator.sweep` 节流）：
  - `RUNNING` 且对应 `session` 无活跃执行/崩溃恢复已结束：尝试用账本对应 `message_id` 的最终回复补终态卡；补成功 `CARD_FINAL`，失败转 `FALLBACK_REQUIRED`，**不重跑模型**；同时清理 active 映射。
  - `FALLBACK_REQUIRED` 到期：只负责允许原结果 pusher 接手（或调用注入的 fallback 发送回调）；不重复生成内容。
  - `CREATING` 超时（API 无响应/进程中断）：记录异常并转 `FALLBACK_REQUIRED`；active 映射无 cardId，不生成新卡，避免孤儿卡，后续按原结果推送兜底。
  - `background_review_delivery` 为 `CARD_ACTIVE` 的行与 `channel_run_progress` 对账，补卡或转 `PENDING` 文本兜底。
- 卡片 API 瞬时失败（429/5xx/网络超时）：复用现有 `patchTerminalWithRetry` 退避；最终仍失败写 `FALLBACK_REQUIRED`。4xx 模板/权限错误不无限重试，直接兜底并告警。

### 9.2 取消、重试与晚到事件

- 触发执行期间的取消：沿用 `AgentLoop.requestCancel` 和现有 `pendingCancel` 机制；进度 listener `cancel()` 将卡更新为 CANCELLED，账本终态 `CANCELLED`，不发送成功结果。
- 失败卡重试：复用现有飞书/钉钉 retry callback 与 `runRetryExecution`；通过 active 映射/账本核对 `executionId` 归属，旧卡只允许触发其对应会话的当前重试；重试生成新的 executionId 账本记录并沿用同一 `card_id`（`progressCardMessageId`/`outTrackId`），触发来源 label 从旧账本复制；旧执行的事件/迟到耗时更新通过 executionId 校验丢弃。
- 同一会话新执行开始时若旧活跃映射仍在：先按终态/失败关闭旧映射才可创建新卡；不得两张运行中卡并存。旧 `progressCard` callback 发现 executionId 不是当前持卡执行时返回「任务已更新」，不做取消/重试。

## 10. 可观测性、测试与发布

### 10.1 日志与指标

- 日志字段：`sessionId`、`channel`、`executionId`、`triggerKind`、`refId`、`cardId`、`state`、`durationMs`、`errorType`；不打印卡片正文、模型隐藏思考或通道凭据。
- 指标：触发卡创建成功率、首个进度更新时间、终态卡成功/兜底率、重复结果拦截数、恢复补发数、卡片 PATCH 重试次数、各 triggerKind 分布。避免以 `cardId/executionId` 作为高基数指标 tag。

### 10.2 测试计划

- 后端单测：`ChannelRunProgressService`（begin 成功/授权失败/模板缺失/API 异常、状态机 CAS、fallback claim 只一次、入口去重）；两个 adapter（目标解析、卡片构建包含来源行、终态 complete/fail/cancel、同卡 PATCH、旧 execution 数据拒绝）。
- 事件/执行测试：`runExecution` 挂载 Composite listener 后轮次/正文/工具/子代理更新卡；正常完成走 `CARD_FINAL`、无 `pushFinalReplyIfApplicable` 二次发送；失败/取消更新对应状态；排队中不建卡，队列开始后创建或升级排队卡。
- 后台唤醒测试：`BackgroundReviewRunner` 在 `authorizeIm` 通过后建卡，成功/失败/无 handle 三路径；`background_review_delivery` 的 `CARD_ACTIVE → CARD_SENT/PENDING` 状态迁移与重复投递防护；崩溃在 persist 后补齐终态。
- 通道适配集成：飞书私聊/群/话题目标，钉钉私聊/群目标与无模板降级，回调取消/重试鉴权、旧卡不操作新执行。
- 恢复与并发测试：执行中重启续更原卡；PROCESS 重启后 recovery sweep；并发触发同 session 不双卡；API 5xx/429 退避与最终兜底；旧 run 迟到事件不覆盖新卡。
- 构建/回归：按既有 CI 跑 backend-ts `npm run build && npm test`、飞书/钉钉相关 spec；新增迁移在隔离 MySQL 从零执行；涉及前端时不改 UI 行为并跑 desktop build/test。

### 10.3 发布与回退

- 迁移仅加表/加列，不做存量回填；旧会话无 `execution_id` 的 active 映射按旧逻辑处理。
- 增加按通道开关（建议 `channel.triggeredProgressCard.feishu/dingtalk.enabled`，可在配置或现有配置项中扩展，默认先灰度飞书=开、钉钉=开需观察；关闭时走原最终结果推送，不影响执行）。开关读取一次执行生命周期内保持一致，避免同一任务中途切换。
- 发布顺序：后端迁移 + 服务代码 → 观察定时任务/哨兵/后台唤醒各一条 → 打开默认开关；若出现异常可直接关闭开关回退到原最终推送，无需回滚 DB。清理遗留 active 映射后旧流程可继续恢复。

### 10.4 待确认事项

1. 钉钉若当前 bot 未配置进度卡模板，是否接受「仅发最终文本」作为降级，还是要求灰度前补齐模板？
2. 群聊触发卡取消按钮的授权范围：沿用「原触发主体/会话拥有者」，是否允许群内其他绑定的会话成员取消？
3. 触发来源名称在历史任务改名后展示旧名还是当前名：建议以触发时快照写入 `trigger_label`，不随改名回刷。
4. 后台子代理结果与进度卡终态同时到达时，允许卡片短暂显示 RUNNING 后终态 patch，不引入额外延迟；无需新增等待窗口。
