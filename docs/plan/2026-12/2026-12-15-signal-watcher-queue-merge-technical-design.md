# 信号哨兵相邻排队消息追加合并技术方案

日期：2026-12-15　｜　源码基线：`mao/main@27b98a1d`　｜　状态：已实施（feat/signal-watcher-queue-merge）

**目标：同一哨兵的连续触发如果还在队尾排队，就交给 Agent 一次处理。** 每次触发的完整提示词、时间和触发记录都保留。不等待凑批，不修改运行中的消息。

## 1. 用户能看到什么

所有哨兵默认生效，无开关。假设 A、B 是不同哨兵，U 是用户消息，以下各次触发都通过现有限流和准入检查，且示例中的队列尚未被消费：

| 到达顺序 | 最终排队消息（方括号为一条） | 原因 |
| --- | --- | --- |
| A₁、A₂、A₃ | [A₁＋A₂＋A₃] | 三条触发记录，正常消费时只执行一轮 |
| A₁、U、A₂ | [A₁] [U] [A₂] | 不跨越用户消息 |
| A₁、B₁、A₂、A₃ | [A₁] [B₁] [A₂＋A₃] | 只看当前队尾，不向前找 A |
| A₁、A₂、A₃，前两次合并超长 | [A₁] [A₂＋A₃] | A₂ 另起一条，若容量允许，A₃ 追加到 A₂ |

合并后的队列项沿用首条的 ID、位置、创建时间。列表仍是一条，内容实时更新；删除、拖动、立即发送都以整条为单位。不加次数徽标、折叠或逐段操作。删除或重排使已有两条相邻时，不主动合并，只在下次触发时检查当时的队尾。

这里的队列是会话的 `message_queue`。不合并不同会话、不同用户的消息，不合并飞书或钉钉独立入站队列。`REUSE_SESSION` 和 `SPECIFIED_SESSION` 可命中；`NEW_SESSION` 每次新建会话，自然不会跨会话命中。

## 2. 源码现状与设计取舍

以下后端路径相对 `backend-ts/src/`。

| 位置 | 现状 | 拟调整 |
| --- | --- | --- |
| `signal/watcher.service.ts` | 生成完整 prompt，调用 `openRun.run` 时只标记 `SIGNAL`，成功后按 check 写触发记录 | 传入内部哨兵 ID 和本次触发时间，记录逻辑不变 |
| `openapi/open-run.service.ts` | 校验原文长度、预算、会话归属等；会话忙或预约失败时入队 | 对已有会话检查可合并队尾；未命中沿用原准入逻辑 |
| `session/message-queue.service.ts`、`message-queue.repository.ts` | 入队已在事务里锁会话、锁最后一条待处理消息，再插入 | 复用锁顺序，在同一事务内决定更新还是插入 |
| `session/ws/streaming-ws-handler.ts` | 自动出队返回锁内读取的行；手动立即发送先读正文再单独认领；队列刷新方法为私有 | 手动认领也返回锁内最新行；提供提交后的刷新入口 |

**为什么不能只在 `enqueue` 里改？** `session-dispatch-coordinator.ts` 的 `tryStart('FRESH_SIGNAL')` 不检查待处理队尾。上轮执行刚结束、队列尚未取走时，新触发可能直接启动，错过仍在等待的同源消息。方案只优先处理已匹配的同源队尾；其他情况不改变调度优先级，不将所有新触发强制排队。

## 3. 身份、时间与正文

### 3.1 可靠识别同一个哨兵

在 `backend-ts/db/migration/` 按实施时的下一个可用版本新增 Flyway 迁移：

```sql
ALTER TABLE message_queue
  ADD COLUMN signal_watcher_id BIGINT NULL,
  ADD COLUMN signal_single_triggered_at DATETIME NULL;
```

- `signal_watcher_id` 是稳定的哨兵主键。同名、同模板、同 Agent 均不能代替 ID。不要复用 Webhook 的 `open_trigger_id`。不加索引：仍按会话和状态取唯一队尾，再比 ID，不按哨兵检索。
- `signal_single_triggered_at` 仅为尚未合并的单条哨兵消息保存原始触发时间。首次合并时把首条时间写入正文并清空此列；后续只追加新段。这样单次排队不改变原文，也无需解析提示词判断是否已有时间头。无哨兵 ID 的历史行不合并，不回填猜测值。
- 扩展 `session/types.ts` 的 `MessageQueue` 和仓储插入映射。`OpenRunInput` 增加仅供内部调用的 `signal` 对象 `{ watcherId, triggeredAt }`，由 `WatcherService` 在实际发起触发时生成，时间使用 `common/json.ts` 的 `formatDateTime`（上海时间，秒精度），不使用消费时间。外部请求体不能指定该对象。
- 仅 `source === 'SIGNAL'` 且有有效内部身份的纯文本触发参与。非哨兵、缺身份、携带图片或其他任务/调用绑定的消息保持原逻辑。两列只供后端使用，不扩展 REST、WS 或 CLI 参数。

### 3.2 文本格式和上限

单条直接执行或单独入队时保持原文。第一次合并时，两段都加时间头；每多一次触发，追加两个换行、时间头、换行和完整 prompt。例如：

```text
--- 哨兵触发 2026-12-15 10:00:00 ---
请检查服务状态并记录变化。检测结果：服务 A 异常。

--- 哨兵触发 2026-12-15 10:05:00 ---
请检查服务状态并记录变化。检测结果：服务 A 恢复。
```

按事务成功入队的先后追加，不按时间重新排序。保留首尾空白、重复指令和模板变更，不去重、不摘要、不解析分隔线。正文是 Agent 的实际输入，不是仅供界面展示的摘要。

统一复用 `OPEN_RUN_MESSAGE_MAX_LENGTH = 32000`，将常量下沉至无依赖公共模块，避免队列反向依赖 OpenRun。沿用 JS `string.length`（UTF-16 码元），**用最终拼好的字符串判断**，含首段时间头、分隔线和换行。等于上限可合并；超过则原行完全不动，新提示词原样另排一条，记录自己的时间。原始单次输入超限仍由 OpenRun 拒绝。`V190` 已将 `content` 扩为 `MEDIUMTEXT`，不需再扩容。

## 4. 写入与消费必须看到同一份正文

### 4.1 两个入口，共用一个事务决策

建议给 `MessageQueueService` 增加具名方法 `enqueueSignal(input, mode)`，在 `OpenRunDeps` 同步声明。原通用 `enqueue` 的调用约定保持不变。两种模式共用下列逻辑：

```text
事务开始 → lockSession(sessionId) → findLastPendingForUpdate(sessionId)
  只取 deleted=0、PENDING、按 sort_order DESC, id DESC 排第一的行
  若队尾为同用户、同会话、同 watcherId 的纯文本 SIGNAL：
    构造候选正文
    若长度 ≤ 32000：原位更新正文、清空单条时间，返回 merged
    否则：在队尾插入新的单条消息，返回 inserted
  否则若 mode = onlyIfMatching：返回 miss，不写任何数据
  否则：按现有 maxOrder + 1 插入带哨兵身份的单条消息，返回 inserted
  发生写入时在事务内 bumpRevision 一次，提交后才向调用方返回
```

更新用专用条件 SQL，仅改 `content` 和 `signal_single_triggered_at`，约束行 ID、会话、用户、哨兵 ID、来源、`PENDING` 和 `deleted=0`。受影响行数必须为 1；异常回滚并走现有触发失败路径，不盲目再插一条。所有读写走同一事务连接，锁序与出队、删除、拖动一致。锁内不发 WS、不调用 Agent。

`OpenRunService.run` 保留原有授权、预算、会话检查和 `withSessionLock`：

1. 已判忙：使用 `enqueueSignal(..., 'always')`，一次事务完成合并或插入。
2. 已有会话且看似空闲：先走 `onlyIfMatching`。命中就追加或超长另排；未命中再按原逻辑申请 `FRESH_SIGNAL`。新建会话跳过此探测。实施补充：探测前先确认队列接下来确实会被自动消费（复用调度器 `canAutoDrain`：失败暂停 / 调度暂停 / 子任务结果在等时都为否），否则保持原「直接执行」——避免触发记为成功却滞留队列。
3. 预约被拒时使用 `always`，必须重新在锁内读取队尾，不复用探测结果。预约成功则沿用直接执行路径。空闲探测的 `miss` 只表示当时没有可合并队尾，不冻结后续调度。
4. `merged`、`inserted` 均返回现有 `queued: true, messageId: null` 的成功结果，不再启动一轮。队列继续由原调度器消费，不强行解除暂停或越过子任务等待。无论合并几次，`markTriggered(checkId, sessionId)` 按触发逐次执行，限流、基线、失败退避及预算规则不变。

### 4.2 并发边界：以认领为准

| 先获得会话锁的操作 | 后续行为 |
| --- | --- |
| 追加 | 自动出队或手动发送必须取得追加后的完整正文 |
| 认领 | 原行成为 `CLAIMED`，不再是候选；后续触发不改已认领正文 |
| 删除、清空、拖动 | 以操作后的实际待处理队尾判断，不能恢复已删行或跨行追加 |
| 两次追加竞争 | 后一个事务读取前一个提交的新正文，重新计算容量，不覆盖前一段 |

**手动发送的必要改动**：`consumeQueued` 当前手动分支先 `getById`，再 `delete(id, runId)` 认领，最后使用之前读到的 `latest`。若追加恰好在读与认领之间提交，旧快照会漏掉新段。新增 `takeById(sessionId, queueId, runId?)`：在事务内锁会话、按 ID 锁行、复核归属和状态、认领并返回该行的最新内容。保留取消检查和权限校验，预读只用于判断能否发起操作。自动分支继续使用 `dequeue` 返回值。两者都用实际取出的同一份内容写 USER 消息、发消费事件和交给 Agent。

**失败恢复**：带 `runId` 时沿用 `restore` / `recoverQueueClaim` 归还原行。无预约的路径按原约定删除后由 `enqueueHead` 回补；从取出的行直接带回哨兵 ID、单条时间及正文，不仅依赖 `queueSettlementOf`，也不在回补时再次合并。恢复不重新计触发。此设计不承诺 Agent 对每段指令分别执行或外部操作恰好一次。

## 5. 界面同步

`app-openapi-services.ts` 已有 `wsHandler`。为 OpenRun 注入队列刷新回调，复用 `StreamingWsHandler.sendQueueUpdated` 的完整快照与调度状态广播。哨兵新增或合并均在事务提交后触发一次，即使 ID 和排队条数没变也推送。按会话串行刷新、执行刷新时重读最新队列，避免旧快照晚到覆盖新内容；所有本地队列刷新复用同一入口。推送失败只记录会话及错误，不打印正文，不回滚已提交的触发。

`desktop/src/composables/useStreamWS.ts` 已处理 `queue_updated`，`stores/session/messages.ts` 的 `setQueueMessages` 整体替换列表。沿用 `QueuePanel.vue` 的现有预览、详情和操作；重新进入会话可通过 `GET /v1/sessions/:id/queue` 读取最新正文。验收时专门检查同 ID 更新、队列条数不变、消费后无旧项回闪。

## 6. 实施验证与回退

下表为实施阶段的验证计划，不代表已经执行。

| 层级 | 关键验收 |
| --- | --- |
| Watcher / OpenRun 单测 | 同一哨兵连续 3 次，各有独立记录、各记一条轮询记录（超频只打 warning，仍照常触发）。忙碌、预约失败、空闲但同源队尾仍在、新建会话、空闲未命中、失败暂停态不并入队列分别覆盖 |
| 队列服务及仓储单测 | 覆盖第 1 节所有排序例子、同名不同 ID、历史空 ID、其他来源、已认领、拖动、清空。两次与三次拼接逐字比较，中文、emoji、原文含分隔线，最终长度 31999 / 32000 / 32001 都要验证 |
| 隔离 MySQL 并发测试 | 两连接控制提交先后：追加与追加、自动认领、手动认领、删除竞争。尤其在手动预读后插入追加，断言消费正文没有漏段，且不会同时残留重复项 |
| WS 与失败恢复 | 首次插入及同 ID 追加均刷新；推送失败不误报触发失败；预算阻断、保存异常、认领恢复、无预约回补后身份和正文完整 |
| 客户端联调 | 占用测试会话，连续触发 A₁、A₂、U、A₃，观察 3 条队列项。释放后依次收到 [A₁＋A₂]、[U]、[A₃]，会话历史与 Agent 实际输入一致；另测整条删除、移动和立即发送 |

实施时先补竞态回归用例，再完成迁移与读写、消费和刷新，运行后端相关 Vitest 及构建。同步用户文档、`skills/mao-cli/` 与 `changelog/unreleased/`。本文不执行迁移、不变更运行逻辑。

上线顺序：先加可空列，再切换后端。旧版手动发送不具备锁内取最新正文的保证，新版开始合并前应排空旧版消费进程；回退时同样先停止新版追加、完成在途事务，再切回旧版。保留新增列，已合并的正文仍是普通文本，可整体消费，不拆分重放。
