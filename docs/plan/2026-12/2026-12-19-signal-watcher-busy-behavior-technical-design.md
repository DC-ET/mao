# 信号哨兵忙时行为（排队 / 插队纠偏）技术方案

- 日期：2026-12-19
- 状态：待实施，本文只做设计，不含实现或发布
- 关联方案：[信号哨兵排队合并](./2026-12-15-signal-watcher-queue-merge-technical-design.md)、[指定执行会话](../2026-11/2026-11-17-signal-watcher-specified-session-technical-design.md)

## 1. 目标与边界

信号哨兵触发时，目标会话可能正在执行一个长任务。给每个哨兵增加「忙时行为」配置，控制触发在此时的行为：

- **排队**（`QUEUE`，默认）：保持现状，会话忙则进入 `message_queue`，同一哨兵的相邻排队触发仍按 2026-12-15 方案合并。
- **插队纠偏**（`INTERRUPT`）：会话忙则打断当前主执行，哨兵消息立刻作为下一轮开跑；原有队列顺序不动，被打断的原任务不自动续跑。

仅对已有会话的触发有意义的两种模式（`REUSE_SESSION`、`SPECIFIED_SESSION`）提供该配置；`NEW_SESSION` 每次新建空会话，恒为排队语义。配置按哨兵独立保存，默认 `QUEUE`，现有哨兵行为完全不变。

不改变：

- 哨兵的探测、判定、基线、失败退避、连续失败自动停用、触发频次限制与预算闸门；
- 非哨兵来源（API / Webhook / 定时任务）的准入与排队行为；
- 「立即发送」本身的行为与权限；插队纠偏复用其打断与消费机制，不新增另一套打断语义；
- 队列自动消费门禁、调度器状态机与子代理调度规则。

## 2. 行为口径

| 触发时会话状态 | `QUEUE` | `INTERRUPT` |
| --- | --- | --- |
| 目标会话空闲 / 新建会话 | 直接执行（不变） | 直接执行（不变） |
| 目标会话忙碌（有主执行在跑） | 入队；命中同源队尾则合并 | 入队到队首（标记为插队），随后立刻打断当前主执行并在其收尾后运行 |
| 空闲但预约 `tryStart` 被拒 | 按忙碌入队 | 按忙碌走插队流程 |
| 空闲但队尾仍有同源排队消息 | 并入同源队尾，不启动新一轮（不变） | 不再做同源队尾探测，直接执行新一轮 |

补充约定：

- 插队触发**不参与**同源合并，每次触发各自独立成条、独立记录；同源合并仍只作用于 `QUEUE` 模式的排队消息。
- 插队消息抢占的只是「下一轮」，原队列消息保持原顺序，后到的插队消息按到达顺序排在前一条插队消息之后、普通队列之前；插队消息自身仍显示在队列里（与立即发送一致），可被用户删除。
- 打断沿用现有「立即发送」(`handleInsertMessage`) 的边界：只打断当前主执行（置取消标记并关闭其 shell 等），不取消后台子任务、不推进 epoch、不清空原队列；被打断的轮次按现有取消收尾落库，不自动重跑。
- 打断后等待主执行交还的窗口沿用现有 30 秒（`awaitExecutionRelease`）。超时不丢消息：消息留在队首等当前执行自然结束，之后由队列消费；触发结果仍记为已触发（`queued: true`），不记哨兵失败，也不计入连败/退避。
- 仅「主执行实际被打断」时表现不同；若会话忙的原因是外部通道在途执行，按现有立即发送同口径处理，不额外放宽或收紧。

## 3. 配置、契约与迁移

### 3.1 契约与存储

- `shared/contracts/src/signal.ts` 新增 `SignalBusyMode = 'QUEUE' | 'INTERRUPT'`，`src/index.ts` 导出；跨端穷尽汉化用 `Record<SignalBusyMode, string>`。
- 新增 Flyway 迁移 `backend-ts/db/migration/V242__signal_watcher_busy_mode.sql`（实施时若编号已占用则顺延）：
  - `signal_watcher.busy_mode VARCHAR(16) NOT NULL DEFAULT 'QUEUE'`，历史行默认即排队，无需回填；
  - `message_queue.signal_interrupt TINYINT(1) NOT NULL DEFAULT 0`，标记插队哨兵消息（内部字段，不暴露到 REST/WS/CLI 请求体）。仅传正文和哨兵身份无法区分「排队触发」与「插队触发」，标记用于排序插入与回补，也防止排队合并误匹配插队行。
- `backend-ts/src/signal/types.ts` 的 `SignalWatcher`、`signal.repository.ts` 的 insert/update 映射补 `busyMode`；`backend-ts/src/session/types.ts` 的 `MessageQueue` 补 `signalInterrupt`。

### 3.2 输入归一化与校验

`backend-ts/src/signal/watcher.routes.ts` 的 `toInput` 按 `triggerMode` 同口径解析 `busyMode`（字符串透传，缺省 `undefined` = 未下发）。`watcher.service.ts` 的 `normalizeInput` 做白名单与合并：

- 缺省/未下发：新建按 `QUEUE`，编辑沿用库值；
- 非 `QUEUE`/`INTERRUPT` 值：参数错误；
- 最终 `triggerMode === 'NEW_SESSION'`：显式提交 `INTERRUPT` 拒绝（`PARAM_INVALID`，提示建会话模式无忙时冲突）；`QUEUE` 或缺省直接落 `QUEUE`。编辑把触发方式从复用/指定切到新建且未下发 `busyMode` 时自动归 `QUEUE`，避免库里残留无效组合；
- 其它字段不因 `busyMode` 变化重置基线（它不影响探测值与判定）。

`copyFrom` 复制时 `busyMode` 随源哨兵继承（与 `triggerMode` 同口径），源为新建模式时归一化为 `QUEUE`。视图 `SignalWatcherView` / 管理后台详情透出 `busyMode`。

### 3.3 触发时读取口径

`watcher.service.ts` 的 `runCheck` 仍在探针结束后重读 `fresh` 行，`busyMode` 取 `fresh.busyMode`（探针在途期间的编辑立即生效，与 `triggerMode` 一致），随内部身份传给 `OpenRunService.run`：

```ts
signal: { watcherId, triggeredAt, busyMode: fresh.busyMode }
```

`OpenRunSignal` 增加 `busyMode` 字段并做白名单归一化（缺省按 `QUEUE`，兼容旧调用与测试桩）。外部请求体仍不能指定该对象。

## 4. 触发路径（OpenRunService）

`backend-ts/src/openapi/open-run.service.ts` 的 `run` 在既有会话锁内分流向：

1. 会话空闲：走现有准入；`signal.busyMode === 'INTERRUPT'` 时跳过「空闲探测同源队尾」的 `onlyIfMatching` 分支（不把新触发并入旧排队消息），`tryStart` 成功则正常执行。
2. 会话忙碌或预约被拒：
   - `QUEUE`：现有 `enqueueBusy` → `enqueueSignal(..., 'always')`，合并规则不变；
   - `INTERRUPT`：调用新的 `enqueueSignalInterrupt` 在锁内把消息插到队首（见 §5.1），提交后调用注入的 `interruptQueued` 启动打断流程，返回既有的 `queuedResult(sessionId)`（`queued: true, messageId: null`）。
3. 插队提交并启动打断后立即返回，不在 `runTrigger` 的 60 秒窗口里等待旧任务收尾；`checkRepo.markTriggered`、限流、基线推进与失败退避口径不变。

`OpenRunDeps` 新增可选依赖：

```ts
enqueueSignalInterrupt: (input: SignalQueueInput) => Promise<{ queueId: number }>;
interruptQueued?: (sessionId: number, userId: number, queueId: number) => void;
```

装配在 `app-openapi-services.ts`：前者接 `messageQueueService`，后者接 `wsHandler` 新的公有入口。未装配（精简测试桩）或启动打断抛错时只记录日志，消息仍留在队首由队列消费，不判触发失败、不丢消息。

## 5. 插队执行链路

### 5.1 队首入队

`message-queue.service.ts` 新增 `enqueueSignalInterrupt(input)`，复用 `enqueueSignal` 的锁序（事务内 `lockSession` → 锁待处理行 → 插入 → `bumpRevision`）：

- 写入 `sourceType='SIGNAL'`、`signalWatcherId`、`signalSingleTriggeredAt`（保留原触发时间）、`signalInterrupt=1`；不触发现有合并逻辑，也不修改任何已有行；
- 排序规则：已有待处理插队哨兵消息时，新条目排在最后一条插队消息之后、第一条普通消息之前；没有插队消息时取队首 `sortOrder - 1` 并排在所有现有消息之前。实现可沿用 `moveToIndex` 的小队列全量重排思路，避免插入中段时 `sort_order` 冲突；
- 队列规模小，重排与原行更新都在同一事务内完成；提交后由调用方触发队列快照刷新（复用 `onQueueChanged` / `sendQueueUpdated`）。

同时调整 `isMergeableSignalTail`：只有 `signalInterrupt=0` 的普通哨兵队尾可合并，插队行永不被合并。

### 5.2 打断与消费

`backend-ts/src/session/ws/streaming-ws-handler.ts` 把 `handleInsertMessage` 中「取队列项 → 抑制自动消费 → 等待执行交还 → `consumeQueued(manual=true)`」的逻辑抽取为私有方法（例如 `runQueuedImmediately(sessionId, userId, queueId)`），WS 的 `insert_message` 与新公有入口 `interruptQueued(sessionId, userId, queueId)` 共用：

- 新入口复用 `agentExecutor` 异步提交、`suppressAutoConsumeSend` / `cancelledInserts` 抑制与取消、`awaitExecutionRelease` 的打断与 30 秒等待、`consumeQueued(..., true)` 的手动认领；消息正文、哨兵身份、触发时间与 `signalInterrupt` 标记随 `takeById`/回补链路原样保留。
- 前置校验：队列项存在、属于该会话、仍为 `PENDING`、`signalInterrupt=1`；否则视为已被删除/已消费，只刷新队列快照后返回。
- 打断失败或超时：沿用立即发送口径，记录错误日志（Web 场景无用户连接可发 error 帧，仅日志与队列刷新），消息保留在队首，后续按普通队列消费；不重算触发、不重复入队。
- 回滚：`consumeQueued` 失败回补/恢复时保留 `signalWatcherId`、`signalSingleTriggeredAt`、`signalInterrupt`，恢复后的插队项仍在队首；`enqueueHead` 签名补 `signalInterrupt` 参数（缺省 0，旧调用不变）。

### 5.3 并发与恢复

- 同一会话的多个插队触发各自成条并按 §5.1 顺序排列；第一条被独立消费后，剩下的插队项仍是队首，后续由下一次打断流程或自动消费按序执行，不并发启动两轮执行（`executionClaims` 与调度预约保证单执行）。
- 若插队唤醒与自动出队竞争，仍以现有认领为准：任一方先认领，另一方拿不到该行；已认领正文不会被后续追加修改。
- 进程重启或打断线程丢失时，消息仍在 `message_queue` 队首（`PENDING`），由现有队列恢复与自动消费机制在会话空闲时消费，不会丢消息；不承诺重启后再次主动打断正在运行的任务（保持保守，避免重启即杀任务）。

## 6. 界面与 CLI

- 桌面端 `desktop/src/views/settings/signal-watcher-form.ts`：表单 `SignalWatcherForm` 增加 `busyMode`，新增穷尽的 `BUSY_MODE_LABELS`（`QUEUE: '排队'`、`INTERRUPT: '插队纠偏'`）；提交请求体按同样「显式下发才更新」口径处理。`SignalWatchersView.vue` 仅在 `REUSE_SESSION` / `SPECIFIED_SESSION` 下展示该单选项，切到 `NEW_SESSION` 时归回 `QUEUE` 并隐藏；列表/详情可展示当前非默认值；复制预填继承源值。
- 管理后台 `admin/src/views/signal/SignalWatcherListView.vue` 详情只读补充「忙时行为」展示，复用同一中文文案。
- CLI `skills/mao-cli/lib/commands/signal-watcher.js`：`create`/`update` 增加 `--busy-mode QUEUE|INTERRUPT`，本地白名单校验；`--busy-mode INTERRUPT` 在最终触发方式为 `NEW_SESSION` 时报错（与 `--session-id` 的前置拦截同风格），update 未传时不下发。
- `skills/mao-cli/reference/signal-watcher.md`、`DEPLOY.md`（迁移说明）同步更新；新增 `changelog/unreleased/2026-12-19-signal-watcher-busy-mode.md`，写明后端/前端/终端 CLI 三节。

## 7. 验证计划

| 层级 | 关键验收 |
| --- | --- |
| 服务与路由单测 | `busyMode` 缺省/非法值/新建模式拒绝 INTERRUPT/编辑切换归一化/复制继承；视图透出；`runCheck` 用探针后重读的 `fresh.busyMode`；`QUEUE` 路径与合并行为逐例不变 |
| OpenRun 单测 | `QUEUE` 忙则入队合并；`INTERRUPT` 空闲不探测队尾直接执行、忙或预约被拒走插队入队并立即返回 `queued:true`；`interruptQueued` 缺失/抛错不判失败且不丢消息 |
| 队列服务单测 | 插队项写入队首且不改已有行；两条插队按到达顺序排在普通队列之前；插队行不参与同源合并；删除/认领/回补保留 `signalInterrupt` 与哨兵身份；`enqueueHead` 旧调用行为不变 |
| WS 打断单测 | 插队项触发打断主执行后按 `manual` 路径运行；子任务不取消、原队列明序不变；等待超时消息留队首、无错误帧依赖；`insert_message` 原有行为不回归 |
| 隔离 MySQL 并发测试 | 两次插队与用户排队消息交错时顺序正确、无重复项；插队追加/认领竞争不丢正文；打断超时后自动消费取到队首插队项 |
| 客户端与 CLI | 桌面表单仅复用/指定模式显示选项、切换隐藏归位、复制继承；管理后台详情展示；CLI 参数校验与请求体快照回归 |
| 构建与文档 | `cd backend-ts && npm run build && npm test`；`cd desktop && npm run build`；`cd admin && npm run build`；`cd agent-cli && npm run build && npm test`；文档与 changelog 同步 |

## 8. 兼容、回退与风险

- 先加可空/带默认值列再切后端，旧版后端忽略新列；新字段缺省即 `QUEUE`，所有存量哨兵行为不变，无需数据回填。
- 回退时先停用插队配置（改回 `QUEUE` 或回滚前端），再切回旧版后端；已入队的插队项就是普通 `message_queue` 行，旧版按普通队列消费，正文正常执行，不丢任务；`signal_interrupt` 列保留无害。
- 风险与限制：插队依赖立即发送的「取消—交还」窗口，若主执行在工具调用内部不响应取消，等待 30 秒后转为排队而非强杀；被打断任务不自动续跑，用户如需继续需自行重发或将其排队；后台子任务未处理时强行插队可能与现有门禁让行，表现为留在队首等待，不绕过调度暂停/子任务结果等待规则。
