# 信号哨兵忙时行为（排队 / 插队纠偏）技术方案

- 日期：2026-12-19
- 状态：已实施（2026-12-19，实现 commit `351aa81e`，迁移 `V244`；原状态：已评审修订、待实施）
- 关联方案：[信号哨兵排队合并](./2026-12-15-signal-watcher-queue-merge-technical-design.md)、[指定执行会话](../2026-11/2026-11-17-signal-watcher-specified-session-technical-design.md)、[连续失败自动暂停与排查会话](./2026-12-19-signal-watcher-failure-auto-pause-technical-design.md)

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
- 打断沿用现有「立即发送」(`handleInsertMessage`) 的边界：只打断当前主执行（置取消标记并关闭其 shell 等），不取消后台子任务、不推进 epoch、不清空原队列；被打断的轮次按现有取消收尾落库，不自动重跑。取消原因记 `SIGNAL` 而非 `USER`，工具占位文案用通用中断档（「执行被中断或结果未保存」），不谎称用户主动停止。
- 打断后等待主执行交还的窗口沿用现有 30 秒（`awaitExecutionRelease`）。超时不丢消息：消息留在队首等当前执行自然结束，之后由队列消费；触发结果仍记为已触发（`queued: true`），不记哨兵失败，也不计入连败/退避。
- 仅「主执行实际被打断」时表现不同；若会话忙的原因是外部通道在途执行，按现有立即发送同口径处理，不额外放宽或收紧。

## 3. 配置、契约与迁移

### 3.1 契约与存储

- `shared/contracts/src/signal.ts` 新增 `SignalBusyMode = 'QUEUE' | 'INTERRUPT'`，`src/index.ts` 导出；`backend-ts/src/signal/types.ts` 按 `SIGNAL_TRIGGER_MODES` 同款补 `SIGNAL_BUSY_MODES` 闭集、`isSignalBusyMode` 与编译期穷尽断言；跨端穷尽汉化用 `Record<SignalBusyMode, string>`。
- 新增 Flyway 迁移 `backend-ts/db/migration/V244__signal_watcher_busy_mode.sql`（V242/V243 已分别被 `channel_run_progress`、`signal_watcher_auto_pause_threshold` 占用；实施时仍按当时最大编号 +1 复核）：
  - `signal_watcher.busy_mode VARCHAR(16) NOT NULL DEFAULT 'QUEUE' COMMENT '忙时行为：QUEUE=排队 / INTERRUPT=插队纠偏'`，历史行默认即排队，无需回填；
  - `message_queue.signal_interrupt TINYINT(1) NOT NULL DEFAULT 0`，标记插队哨兵消息（内部字段，不暴露到 REST/WS/CLI 请求体）。仅传正文和哨兵身份无法区分「排队触发」与「插队触发」，标记用于排序插入与回补，也防止排队合并误匹配插队行。
- `backend-ts/src/signal/types.ts` 的 `SignalWatcher`、`signal.repository.ts` 的 insert/update 映射补 `busyMode`；`backend-ts/src/session/types.ts` 的 `MessageQueue` 与 `backend-ts/src/domain/types.ts` 的 `MessageQueueItem` 都补 `signalInterrupt`（后者才是 WS 消费/回补链路实际使用的行类型，漏改会丢标记）；`message-queue.repository.ts` 的 `insert` 显式映射该列。
- 队列 REST 走 `toQueueMessageVO`、WS 走 `pushQueueSnapshot` 的显式字段映射，均不新增 `signalInterrupt`，内部字段不会外泄。

### 3.2 输入归一化与校验

`watcher.routes.ts` 的 `toInput` 三态解析 `busyMode`：键缺省或 `null` → `undefined`（未下发）；字符串 → 原样透传（`normalizeInput` 再 trim/大写并白名单校验）；数字/布尔/对象等其它类型 → `PARAM_INVALID`。不能照抄 `triggerMode` 的 `typeof body.x === 'string' ? ... : undefined`——那会把 `busyMode: 123` 静默当成未下发，与「非法值必须报错」冲突。

`normalizeInput` 不能先与库值合并再校验：`update` 现有写法会把 `existing.busyMode` 并进 `merged`，那样「复用 + INTERRUPT 的哨兵切到 NEW_SESSION 且未下发 busyMode」会被当成显式 INTERRUPT 而误拒。正确口径是 `update` 的 `merged` 里 `busyMode` 只取 `input.busyMode`（不并库值，其余字段照旧），让 `normalizeInput` 只看到本次请求实际下发的 `busyMode`，库值合并在归一化之后做：

- `normalizeInput` 产出 `busyMode?: SignalBusyMode`（未下发时不产出该键）：
  - 非 `QUEUE`/`INTERRUPT` 值（含空串）→ `PARAM_INVALID`；
  - 最终 `triggerMode === 'NEW_SESSION'` 且显式下发 `INTERRUPT` → `PARAM_INVALID`（建会话模式无忙时冲突）；显式 `QUEUE` → `QUEUE`；缺省 → 不产出，由 `create`/`update` 兜底；
- `create`：`normalized.busyMode ?? 'QUEUE'`；
- `update`：`normalized.busyMode ?? (normalized.triggerMode === 'NEW_SESSION' ? 'QUEUE' : existing.busyMode ?? 'QUEUE')`。即编辑未下发时沿用库值，但切到 `NEW_SESSION` 时自动归 `QUEUE`；显式非法组合由 `normalizeInput` 拒绝；
- 其它字段不因 `busyMode` 变化重置基线（它不影响探测值与判定，也不在 `AFFECTS_BASELINE`）。

`copyFrom`：后端 `applyCopyInheritance` 继承源行 `busyMode`（与 `autoPauseThreshold` 同口径；不要写成「与 `triggerMode` 同口径」——`triggerMode` 实际由前端/CLI 随请求体下发，服务端并不继承）。继承时按 `normalizeInput` 同口径（`trim().toUpperCase()`）算出有效 `triggerMode`：最终为 `NEW_SESSION` 就不继承、落 `QUEUE`，否则「只传 copyFrom、不传 triggerMode」或传小写 `new_session` 时会继承出 `INTERRUPT + NEW_SESSION` 的非法组合。桌面复制预填 `copyFormFromView` 也带上源值，双保险。

视图 `SignalWatcherView` / 管理后台详情透出 `busyMode`；`toView` 是详情数据源，管理后台列表 `signal-admin.routes.ts` 若也要展示需单独补映射（本方案只要求详情）。

### 3.3 触发时读取口径

`watcher.service.ts` 的 `runCheck` 仍在探针结束后重读 `fresh` 行，`busyMode` 取 `fresh.busyMode`（探针在途期间的编辑立即生效，与 `triggerMode` 一致），随内部身份传给 `OpenRunService.run`：

```ts
signal: { watcherId, triggeredAt, busyMode: fresh.busyMode }
```

自动停用后的排查触发 `startDiagnosisSession` 已在 `watcher.service.ts` 存在，同样要传 `busyMode: fresh.busyMode`（与自动暂停方案 §4.1 的约定一致）；`kind: 'CHECK'` 只影响合并与空闲队尾探测，不影响忙时路由。

`OpenRunSignal` 增加 `busyMode` 字段；`normalizeSignal` 对它做白名单归一化：只有 `'INTERRUPT'` 保留，其它（含缺省、非法值）一律归一为 `'QUEUE'`，且不得因为 `busyMode` 非法而把整个 signal 判成 `null`（否则会丢掉合并身份与忙时路由）。外部请求体仍不能指定该对象。

## 4. 触发路径（OpenRunService）

`backend-ts/src/openapi/open-run.service.ts` 的 `run` 在既有会话锁内分流向：

1. 会话空闲：走现有准入；`signal.busyMode === 'INTERRUPT'` 时跳过「空闲探测同源队尾」的 `onlyIfMatching` 分支（不把新触发并入旧排队消息），`tryStart` 成功则正常执行。
2. 会话忙碌或预约被拒：
   - `QUEUE`：现有 `enqueueBusy` → `enqueueSignal(..., 'always')`，合并规则不变；
   - `INTERRUPT`：调用新的 `enqueueSignalInterrupt` 在锁内把消息插到队首（见 §5.1），提交后刷新队列快照、调用 `admitOnce(sessionId)`，再调用注入的 `interruptQueued` 启动打断流程，返回既有的 `queuedResult(sessionId)`（`queued: true, messageId: null`）。
   - `admitOnce` 不能漏：普通变化触发不依赖它，但排查触发走 `runTriggerForAdmission`，只认 `onAdmitted`；漏调会让排查会话在 60 秒后误判「未能启动」。
3. 插队提交并启动打断后立即返回，不在 `runTrigger` 的 60 秒窗口里等待旧任务收尾；`checkRepo.markTriggered`、限流、基线推进与失败退避口径不变。`interruptQueued` 只做内存标记与异步提交，必须同步返回，不得在会话锁内 await 打断/消费流程。

`OpenRunDeps` 的 `messageQueueService` 子接口增加可选方法（生产装配传的是整个 `MessageQueueService` 实例，方法自动可见；精简测试桩可不实现）：

```ts
enqueueSignalInterrupt?: (input: SignalQueueInput) => Promise<{ queueId: number }>;
```

`OpenRunDeps` 顶层新增可选回调：

```ts
interruptQueued?: (sessionId: number, userId: number, queueId: number) => void;
```

装配在 `app-openapi-services.ts`：`interruptQueued` 接 `wsHandler` 新的公有入口。`enqueueSignalInterrupt` 缺失时降级为 `enqueueSignal(input, 'always')`（按排队处理并记 warning，触发不失败、消息不丢，且此时没有 `queueId`、不再调 `interruptQueued`）；`interruptQueued` 缺失或同步抛错时只记录日志，消息已插在队首，由队列后续消费，不判触发失败、不丢消息。

## 5. 插队执行链路

### 5.1 队首入队

`message-queue.service.ts` 新增 `enqueueSignalInterrupt(input: SignalQueueInput): Promise<{ queueId: number }>`：

- 事务内锁序：`lockSession(sessionId)` → `listPendingForUpdate(sessionId)`（锁全部待处理行，与 `moveToIndex` 一致；只锁队尾不够，因为要插到插队带末尾/普通队列之前并重排 `sort_order`）→ 计算插入位 → `insert` → 重排已有行 → `bumpRevision`；
- 写入 `sourceType='SIGNAL'`、`signalInterrupt=1`；`kind !== 'CHECK'` 时保留 `signalWatcherId` 与 `signalSingleTriggeredAt`（触发时间原样），`kind === 'CHECK'` 时两列置 `null`（与 `enqueueSignal` 的 CHECK 口径一致，回补后也不会变成可合并项）；
- 排序：待处理行按 `sort_order, id` 排序后，插到「最后一条 `signalInterrupt=1` 的行之后、第一条普通行之前」；没有插队行时插到 0 号位。插入后全量重排为 `1..n`，只更新 `sortOrder` 变化的行（`updateById` 只写 content/images/sortOrder/status，不会碰哨兵列）。沿用 `moveToIndex` 的 `isLockConflictError` 有限重试（全量行锁与并发入队交叉可能死锁）；
- 不触发现有合并逻辑，也不修改任何已有行的正文/来源/标记；
- 提交后由调用方（OpenRun）复用 `onQueueChanged` / `sendQueueUpdated` 刷新快照。

同时调整 `isMergeableSignalTail`：只有 `(tail.signalInterrupt ?? 0) === 0` 的普通哨兵队尾可合并，插队行永不被合并；`updateSignalContent` 的条件 SQL 也加 `AND signal_interrupt = 0` 作双保险。

### 5.2 打断与消费

`backend-ts/src/session/ws/streaming-ws-handler.ts` 把 `handleInsertMessage` 中「取队列项 → 抑制自动消费 → 等待执行交还 → `consumeQueued(manual=true)`」的逻辑抽取为私有方法（例如 `runQueuedImmediately(sessionId, userId, queueId, opts)`），WS 的 `insert_message` 与新公有入口 `interruptQueued(sessionId, userId, queueId)` 共用：

- 公有入口必须**同步**完成 `suppressAutoConsumeSend` / `stopping` 判断与标记，再提交 `agentExecutor` 任务（与 `handleInsertMessage` 一致）。标记若放到异步任务里，旧执行收尾时可能先自动消费掉队首插队项，打断窗口被绕过；同步抛错（线程池满）要 `release()` 并只记日志。
- 共享逻辑复用 `agentExecutor` 异步提交、`suppressAutoConsumeSend` / `cancelledInserts` 抑制与取消、`awaitExecutionRelease` 的打断与 30 秒等待、`consumeQueued(..., true)` 的手动认领；消息正文、哨兵身份、触发时间与 `signalInterrupt` 标记随 `takeById`/回补链路原样保留。
- 打断原因不能写死 `'USER'`：`abortRunningExecution` 目前固定 `requestCancel(sessionId, 'USER')`，会让插队打断的工具占位文案写成「已被用户主动停止」，与事实不符。给 `abortRunningExecution(sessionId, reason: CancelReason = 'USER')` 加参数，并把 `reason` 从共享入口经 `awaitExecutionRelease(sessionId, timeoutMillis, reason)` 透传下去；`CancelReason` 增加 `'SIGNAL'`（`stoppedByUser = reason === 'USER'` 的现有判定自动落到通用中断文案「执行被中断或结果未保存」，无需改占位逻辑）；`handleInsertMessage` 继续传 `'USER'`，`handleCancel` 不传（默认 `'USER'`）。
- 前置校验只在 `interruptQueued` 入口加严：队列项存在、属于该会话、仍为 `PENDING`、`signalInterrupt=1`，否则视为已被删除/已消费，只刷新队列快照后返回。`insert_message` 保持原有「存在/归属/PENDING」校验，**不要求**该标记（用户立即发送的是普通队列行）。共享私有方法用 `opts` 区分这两档（例如 `requireSignalInterrupt` / `reportTimeoutFrame`），内部入口不调 `requireOwnedSession`（OpenRun 已校验会话归属，WS 归属校验只会在无连接时静默发错误帧）。
- 打断失败或超时：沿用立即发送口径，记录错误日志（内部入口没有可靠的用户连接可发 error 帧，仅日志与队列刷新），消息保留在队首，后续按普通队列消费；不重算触发、不重复入队。`interruptQueued` 与用户「立即发送」同时发生时，`suppressAutoConsumeSend` 的同步标记保证只有一方进入打断窗口，另一方直接返回、消息留在队列，不会双消费。
- 回滚：`consumeQueued` 失败回补/恢复时保留 `signalWatcherId`、`signalSingleTriggeredAt`、`signalInterrupt`，恢复后的插队项仍在队首；`enqueueHead` 签名补 `signalInterrupt` 参数（缺省 0，旧调用不变），`WsHandlerDeps.messageQueueService.enqueueHead` 同步加参数，回补调用传 `removed.signalInterrupt ?? 0`。

### 5.3 并发与恢复

- 同一会话的多个插队触发各自成条并按 §5.1 顺序排列；第一条被独立消费后，剩下的插队项仍是队首，后续由下一次打断流程或自动消费按序执行，不并发启动两轮执行（`executionClaims` 与调度预约保证单执行）。若第二个 `interruptQueued` 落在第一个的抑制窗口内，它会直接返回，对应插队项留在队首，等第一轮结束后的自动消费按序取走，不丢消息。
- 若插队唤醒与自动出队竞争，仍以现有认领为准：任一方先认领，另一方拿不到该行；已认领正文不会被后续追加修改。
- 进程重启或打断线程丢失时，消息仍在 `message_queue` 队首（`PENDING`），由现有队列恢复与自动消费机制在会话空闲时消费，不会丢消息；不承诺重启后再次主动打断正在运行的任务（保持保守，避免重启即杀任务）。

## 6. 界面与 CLI

- 桌面端 `desktop/src/api/index.ts` 的 `SignalWatcherView` 与 `SignalWatcherInput` 增加 `busyMode`；`desktop/src/views/settings/signal-watcher-form.ts` 的 `SignalWatcherForm` 增加 `busyMode`，新增穷尽的 `BUSY_MODE_LABELS`（`QUEUE: '排队'`、`INTERRUPT: '插队纠偏'`），`copyFormFromView` 继承源值，`buildWatcherPayload` 恒权威下发 `busyMode`（与 `triggerMode`/`autoPauseThreshold` 同口径；`NEW_SESSION` 时按 `QUEUE` 下发，避免隐藏后残留 `INTERRUPT`）。`SignalWatchersView.vue` 仅在 `REUSE_SESSION` / `SPECIFIED_SESSION` 下展示该单选项，触发方式切到 `NEW_SESSION` 时把 `form.busyMode` 归回 `QUEUE` 并隐藏；列表/详情可展示当前非默认值。
- 管理后台 `admin/src/views/signal/SignalWatcherListView.vue` 详情只读补充「忙时行为」展示（详情接口走 `toView`，已含 `busyMode`；该视图内的 detail 类型同步加字段），复用同一中文文案。
- CLI `skills/mao-cli/lib/commands/signal-watcher.js`：`create`/`update` 增加 `--busy-mode QUEUE|INTERRUPT`，本地白名单校验；create 在最终触发方式为 `NEW_SESSION`（含未传时默认/`MAO_SESSION_ID` 回落结果）且 `--busy-mode INTERRUPT` 时报错；update 只在显式 `--trigger-mode NEW_SESSION` 时本地拦截，未传 `--trigger-mode` 时无法得知库内触发方式，交由后端 `normalizeInput` 判非法组合（后端是权威）。update 未传 `--busy-mode` 时不下发。命令帮助与「至少一个待修改字段」提示同步补 `--busy-mode`。
- `skills/mao-cli/reference/signal-watcher.md`、`DEPLOY.md`（迁移说明）同步更新；新增 `changelog/unreleased/2026-12-19-signal-watcher-busy-mode.md`，写明后端/前端/终端 CLI 三节。

## 7. 验证计划

| 层级 | 关键验收 |
| --- | --- |
| 服务与路由单测 | `busyMode` 缺省/非法值/非字符串类型拒绝/新建模式拒绝 INTERRUPT/编辑切到新建自动归 QUEUE/复制继承（含源为 INTERRUPT 但目标为 NEW_SESSION 时不继承）；视图透出；`runCheck` 与 `startDiagnosisSession` 都用探针后重读的 `fresh.busyMode`；`QUEUE` 路径与合并行为逐例不变 |
| OpenRun 单测 | `QUEUE` 忙则入队合并；`INTERRUPT` 空闲不探测队尾直接执行、忙或预约被拒走插队入队并立即返回 `queued:true`；插队路径调用 `admitOnce` 一次（排查触发依赖它拿到准入结论）；`enqueueSignalInterrupt` 缺失时降级排队、不调 `interruptQueued`；`interruptQueued` 缺失/抛错不判失败且不丢消息；`normalizeSignal` 非法 `busyMode` 归一为 QUEUE 且不丢整条身份 |
| 队列服务单测 | 插队项写入队首且不改已有行；两条插队按到达顺序排在普通队列之前；CHECK 插队不写哨兵身份；插队行不参与同源合并（`isMergeableSignalTail`/`updateSignalContent` 双保险）；全量重排后旧行 sortOrder 正确；删除/认领/回补（`restore` 与 `enqueueHead` 两条路径）保留 `signalInterrupt` 与哨兵身份；`enqueueHead` 旧调用行为不变；死锁重试不产生重复行 |
| WS 打断单测 | 插队项触发打断主执行后按 `manual` 路径运行；打断原因为 `SIGNAL` 时工具占位走通用中断文案而非「用户主动停止」；子任务不取消、原队列顺序不变；等待超时消息留队首、无错误帧依赖；用户立即发送与插队并发时只有一方进入打断窗口；`insert_message` 原有行为不回归 |
| 隔离 MySQL 并发测试 | 两次插队与用户排队消息交错时顺序正确、无重复项；插队追加/认领竞争不丢正文；打断超时后自动消费取到队首插队项 |
| 客户端与 CLI | 桌面表单仅复用/指定模式显示选项、切换隐藏归位、复制继承、提交体快照；管理后台详情展示；CLI 参数校验、create 的 NEW_SESSION 拦截、update 交由后端判非法组合、请求体快照回归 |
| 构建与文档 | `cd backend-ts && npm run build && npm test`；`cd desktop && npm run build`；`cd admin && npm run build`；文档与 changelog 同步 |

## 8. 兼容、回退与风险

- 先加带默认值列再切后端，旧版后端忽略新列；新字段缺省即 `QUEUE`，所有存量哨兵行为不变，无需数据回填。
- 回退时先停用插队配置（改回 `QUEUE` 或回滚前端），再切回旧版后端；已入队的插队项就是普通 `message_queue` 行，旧版按普通队列消费，正文正常执行，不丢任务；`signal_interrupt` 列保留无害。
- 风险与限制：
  - 插队依赖立即发送的「取消—交还」窗口，若主执行在工具调用内部不响应取消，等待 30 秒后转为排队而非强杀；被打断任务不自动续跑，用户如需继续需自行重发或将其排队。
  - `interruptQueued` 是 fire-and-forget 且占一个 `agentExecutor` 工作线程：线程池被长任务占满时打断任务可能延迟启动或被拒绝，此时消息留在队首按普通队列消费，不会丢，但可能不在预期时刻打断。打断只能取消本进程内的执行；跨进程/跨实例持有的调度预约只能等其自然释放（30 秒后转排队）。
  - 后台子任务未处理时强行插队可能与现有门禁让行，表现为留在队首等待，不绕过调度暂停/子任务结果等待规则。
  - 排查触发（`CHECK`）按自动暂停方案同样走 `busyMode`：`INTERRUPT` 哨兵在连续失败自动停用时会打断目标会话当前任务去跑排查。这是该哨兵配置的既定语义，但对用户来说是「系统诊断打断我的任务」，需在 CLI/表单文案里说明；若产品上不希望诊断打断，应单独把 CHECK 固定为 `QUEUE`，不要改日常触发口径。
  - 插队行在队首仍可被用户删除或拖动；`interruptQueued` 按 ID 消费，若用户在打断任务启动前把它拖到别处，仍会被按 ID 取走（窗口极窄），不额外做位置校验。
