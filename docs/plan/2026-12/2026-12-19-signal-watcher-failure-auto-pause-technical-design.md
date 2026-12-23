# 信号哨兵连续失败自动暂停与排查会话技术方案

- 日期：2026-12-19
- 状态：已实施（2026-12-19 按代码核实，迁移号 `V243`）；原状态：待实施。实施取 §4.1「不写 `signal_watcher_id` 合并身份」路线（未引入 `mergeable` 字段）；忙时行为已由 `V244`（`351aa81e`，2026-12-19）落地，CHECK/诊断触发按 `busyMode` 路由
- 关联方案：[信号哨兵忙时行为（排队 / 插队纠偏）](./2026-12-19-signal-watcher-busy-behavior-technical-design.md)、[排队合并](./2026-12-15-signal-watcher-queue-merge-technical-design.md)

## 1. 目标与边界

现在信号哨兵连续失败 5 次会被静默自动停用（`WATCHER_DISABLE_AFTER_FAILURES = 5` 写死在 `watcher.service.ts` 与仓储的条件更新里），只发一条收件箱站内信（`WATCHER_DISABLED`），用户平时几乎感知不到。本方案改为：

1. 阈值改成每个哨兵独立配置，**默认关闭**：不开启时无论连续失败多少次都不自动停用，只按现有退避继续轮询；
2. 开启阈值后，连续失败达到阈值时照旧把哨兵置为系统停用，但不再静默：**沿用该哨兵自己的会话目标，发起一次排查任务会话**，让 Agent 检查失败原因并汇报；原有站内信保留，并带上会话链接或启动失败原因作为兜底。

不改变：

- 哨兵探测、变化判定、基线推进、失败退避公式（`间隔 × min(2^失败次数, 32)`）与连续失败计数累加；
- 状态枚举 `ACTIVE / PAUSED / DISABLED`。达阈值仍落 `DISABLED`（系统终态），不混用用户的 `PAUSED`；重新启用仍走现有 `setStatus('ACTIVE')` 清零失败并重置基线；
- 哨兵手动启停、立即测试、轮询记录、触发限流（每小时 4 次）、预算闸门；
- 管理后台只读视图与现有 `WATCHER_DISABLED` 收件箱 kind。

## 2. 行为口径

| 场景 | 行为 |
| --- | --- |
| `autoPauseThreshold = NULL`（默认，关闭） | 失败只累加计数、按现有公式退避；哨兵保持 `ACTIVE`，永不自动停用。失败次数多了退避封顶 `32 × 间隔`，不会无限高频探测 |
| 开启阈值 `N`，失败次数未达 `N` | 与现状一致：写失败轮询记录、累加失败、退避 |
| 开启阈值 `N`，本次失败后累计达到 `N`（含超过） | 同一次原子更新把状态置 `DISABLED`；随后发起一次排查会话（见 §4），并写带结果的站内信 |
| 已开启阈值但改大阈值 | 后续失败按新阈值判定（阈值在库内实时比较，不用探针前读到的旧快照）；失败数已达新阈值时下一次失败即停用 |
| 阈值关闭期间失败数已超过后来才开启的阈值 | 下一次失败原子更新时直接达到条件并停用（不追溯、不主动扫描） |
| 排查会话启动失败（预算拦截、Agent 停用、指定会话失效等） | 哨兵保持 `DISABLED`，不重新启用、不自动重试；原因写入 `WATCHER_DISABLED` 站内信兜底并记日志 |

额外约定：

- 达阈值后的状态变更是单条条件更新，只有从 `ACTIVE` 更新成功并变为 `DISABLED` 的那一次才触发排查会话，天然一次；不存在多次触发或重复通知。
- 排查消息是独立的系统消息，**不是**该哨兵的一次变化触发：不占每小时 4 次触发限流、不写 `signal_watcher_check` 轮询记录、不推进探测基线、不改变失败次数；之后哨兵重新启用也不受这条消息影响。
- 排查会话不再触发新的排查，避免递归；排查 Agent 只做检查与汇报，**不自动重新启用或修改哨兵配置**，是否恢复由用户决定。

## 3. 配置、契约与迁移

### 3.1 字段与存储

- 契约 `shared/contracts/src/signal.ts` 增加哨兵配置字段 `autoPauseThreshold: number | null`（`SignalWatcherView` / 前端 API 类型同步；无需新增联合枚举）。
- 新增 Flyway 迁移（按实施时最大编号 +1；`V242` 已被触发进度卡占用，实际实施编号 `V243`）：
  ```sql
  ALTER TABLE signal_watcher
    ADD COLUMN auto_pause_threshold INT NULL DEFAULT NULL
      COMMENT '连续失败自动停用阈值；NULL=关闭（永不自动停用）';
  ```
  历史行默认 `NULL` = 关闭，不做回填：上线后所有存量哨兵不再自动停用；想恢复旧行为由用户自己填 `5`。`backend-ts/src/signal/types.ts` 的 `SignalWatcher`、`signal.repository.ts` 的 insert/update 映射补该列。
- 常量 `WATCHER_DISABLE_AFTER_FAILURES = 5` 在 `watcher.service.ts` 中删除或不再参与运行判定；测试里需要引用默认值时改用局部常量。

### 3.2 输入归一化与校验

`watcher.routes.ts` 的 `toInput` 按三态解析 `autoPauseThreshold`：键缺省 `undefined`（编辑沿用库值）、显式 `null`（关闭）、正整数（开启）。`watcher.service.ts` 的 `normalizeInput` 校验：正整数，范围 `1~100`（越界、0、负数、小数、非数字拒绝）；新建缺省落 `NULL`（关闭）。编辑未下发时沿用 `existing.autoPauseThreshold`。`copyFrom` 复制时继承该字段（与其它非敏感配置同口径）。视图 `SignalWatcherView` 与管理后台详情透出 `autoPauseThreshold`。

### 3.3 失败判定改造

`signal.repository.ts` 的 `recordFailure(id, backoffMinutes)` 去掉 `threshold` 参数，在同一条条件更新里直接比较库内列，避免用探针开始前的旧快照：

```sql
UPDATE signal_watcher
SET consecutive_failures = consecutive_failures + 1,
    last_checked_at = ?,
    status = IF(auto_pause_threshold IS NOT NULL AND consecutive_failures >= auto_pause_threshold,
                'DISABLED', status)
WHERE id = ? AND status = 'ACTIVE'
```

MySQL 的 `SET` 从左到右求值，第一项已经把 `consecutive_failures` 加成新值，因此判断直接与阈值比较（沿用原「多算一次」注释的防坑口径）。`WHERE status = 'ACTIVE'` 保证返回行此前一定是活动状态：只要返回行 `status === 'DISABLED'`，就是本次失败的停用转换（`auto_pause_threshold IS NULL` 时 `IF` 恒取原值，返回行必为 `ACTIVE`，不会误判）。`watcher.service.ts` 的 `recordFailure` 据此判断：转换时进入 §4 的停用后续流程，否则维持原逻辑。仓储签名去掉 `threshold` 后，`signal.repository.spec.ts` 的「recordFailure 停用阈值（BUG-I 回归）」用例需重写为按 `auto_pause_threshold` 列判定的等价回归（第 5 次失败转换、第 4 次不转换、非 ACTIVE 行不转换），勿直接删除。

## 4. 停用后续流程

停用转换后按顺序执行两步（都在 `runCheck` 的失败路径内，任何异常都不上抛给调度器）：

### 4.1 沿用哨兵会话目标发起排查会话

`WatcherService` 复用现有 `openRun.run` 触发入口，构造一次 `source: 'SIGNAL'` 的检查触发：

- **会话目标**沿用该哨兵当前配置（`triggerMode` + 指针）：
  - `NEW_SESSION`：`sessionId = null`，由 OpenRun 新建会话，与日常触发一致；
  - `REUSE_SESSION`：`reuseSessionId` 仍有效则用它（校验规则与日常触发同源 `isReusableSession`）；指针为空或失效则清指针，按新建处理，并在准入成功后像日常触发一样回写复用指针；
  - `SPECIFIED_SESSION`：校验 `specifiedSessionId`（同 `assertSpecifiedSession`：存在、归属、主会话、CLOUD、Agent 匹配、未归档）；缺失或失效按「排查会话未能启动」处理，不降级新建（与日常触发不静默改道同口径）。
- **忙时行为**：取停用后重读行的 `busyMode`，按 [忙时行为方案](./2026-12-19-signal-watcher-busy-behavior-technical-design.md) 走同一路由：会话忙时 `QUEUE` 则入队，`INTERRUPT` 则插队打断即时开跑；会话空闲直接执行。若忙时行为方案尚未实施，则按现有路径（空闲直跑、忙则入队）运行。
- **不参与合并**：内部 `signal` 增加 `kind: 'CHECK'`（普通变化触发为 `'CHANGE'` / 缺省）；`kind === 'CHECK'` 时跳过空闲同源队尾探测，排队路径使用不合并的插入分支（不写 `signal_watcher_id` 合并身份或显式 `mergeable=false`，其判定条件排除 CHECK），插队路径仍带 `signalInterrupt` 标记走队首插入。这样同一哨兵的 CHECK 消息不会和排队的变化触发拼成一条，恢复回补时也只是普通待执行项。
- **触发身份与记录**：OpenRun 仍做原有归属/Agent/会话校验与预算闸门（`budgetCheck`）；来源记 `SIGNAL`，不新增来源枚举或准入分支。不写 `signal_watcher_check` 行、不计每小时限流、不动 `lastValueHash` / 基线 / 失败计数。OpenRun 返回的 `sessionId` 仅用于本次站内信与日志，不写回 check 表。
- **准入回执**：`OpenRunResult.queued` 只说明「已入队待消费」，且直跑路径是 `openRun.run` 内联整轮执行完才返回——两种路径都无法在「落 USER 消息、进入长执行前」给出结论，现有返回值不满足「拿到准入结论就发站内信」的需求。`OpenRunInput` 增加仅内部构造使用的可选回调 `onAdmitted?: (sessionId: number) => void`：直跑路径在会话锁释放、`prepareExecution` 完成后、`completeExecution` 进入长执行前调用一次；入队路径（忙则排队 / 预约被拒）在队列提交并启动消费后调用一次；执行失败/取消不回退为启动失败（执行本身走既有终态）。回调异常只记日志、不影响触发结果。

`runCheck` 不等待整个排查会话跑完：停用转换后异步发起检查触发（fire-and-forget，异常全部兜在 `runCheck` 内不上抛调度器），用与普通触发相同的准入等待上限（`WATCHER_TRIGGER_TIMEOUT_MS`，60 秒）包装「是否拿到准入结论」，不阻塞哨兵调度器的单飞标记与后续到期扫描。

注意：现有 `runTrigger` 的 60 秒包装语义是「超时即抛异常、走触发失败路径」；排查触发超时（60 秒内未拿到 `onAdmitted` 回调）不得误判为「准入失败」后重试或改判，只按 §4.3 的「未能启动」口径写站内信兜底。实现上应把 `onAdmitted` 回调与超时包装成 `Promise<{ sessionId } | { error }>` 风格的准入结论源，而不是复用 `runTrigger` 的「结果即终态」返回值——直跑路径 `openRun.run` 要等整轮执行完才 resolve，直接 await 它会卡满整轮。

### 4.2 排查提示词

由 `WatcherService` 生成固定模板（不读取、不解密、不拼接请求头与请求体明文，凭据只说明已隐藏），交给上述 OpenRun 作为 USER 消息落库：

```text
信号哨兵「{name}」连续失败 {N} 次（自动停用阈值 {M}），已自动停用，请排查原因并汇报。

哨兵信息：
- ID：{id}
- Agent：{agent 名称 / id}
- 探针：{HTTP 方法 + URL 或 脚本路径}
- 轮询间隔：{intervalMinutes} 分钟

最近失败记录（时间 / 状态码或退出码 / 错误摘要）：
- {最近若干条失败轮询记录，最多 10 条，error 已按库内截断}

请检查目标接口/脚本是否可达、鉴权或凭据是否过期、返回内容/脚本输出是否异常，给出原因判断和修复建议。不要自动修改哨兵配置或重新启用哨兵，等待用户决定。
```

最近失败记录取 `checkRepo.listByWatcher(watcherId, 1, 10)` 中 `error IS NOT NULL` 的行（或等价仓储查询），按时间倒序，包含本轮刚写入的失败行。若不足 10 条则只列现有条数（如阈值 2 的哨兵首次停用只有 2 条），列表为空时写「无历史失败记录」。提示词首行即会话标题来源，新建会话时用户能在会话列表直接看到「信号哨兵「xxx」连续失败已自动停用」类标题。提示词长度受 `OPEN_RUN_MESSAGE_MAX_LENGTH` 约束，拼接前按该上限截断失败记录条数（超出截断而非报错）。

### 4.3 站内信兜底

`WatcherDisableNotifier.notifyWatcherDisabled` 与 `InboxService.recordWatcherDisabled` 扩展入参：`threshold: number | null`（关闭自动停用的旧版后端不会走到停用流程，通知必然伴随阈值开启，但契约上仍允许 null 以兼容未来只发停用不带排查的场景）、`sessionId: number | null`、`checkError: string | null`（`kind` 仍为 `WATCHER_DISABLED`，`tail` 含时间戳保持可重复通知；`sessionId` 写入收件箱条目，payload 同步带上供非跳转场景使用）：

- 排查会话准入成功：`title` 为 `信号哨兵已自动暂停：{name}`，`content` 为 `连续失败 {failures} 次（阈值 {threshold}），已自动暂停；已发起排查会话 #{sessionId}`，并把 `sessionId` 写入收件箱条目，桌面端可点击跳到该会话；
- 准入失败或 60 秒超时：`content` 为 `连续失败 {failures} 次（阈值 {threshold}），已自动暂停；排查会话未能启动：{原因}`，`sessionId` 为 `null`。

站内信在拿到准入结论（成功 / 失败 / 超时）后写入，且仅在准入结论链上写一次。等待期间用户仍能在哨兵列表直接看到状态已变为 `DISABLED`（现有状态展示），不会出现「状态已停、通知没来却完全无感」的窗口。桌面端 `InboxDrawer.vue` 已按 `item.sessionId` 通用跳转会话（`openSession`），本方案不新增前端跳转逻辑，只需确认 `WATCHER_DISABLED` 条目走同一分支即可。

## 5. 界面与 CLI

- 桌面端 `desktop/src/views/settings/signal-watcher-form.ts`：`SignalWatcherForm` 增加 `autoPauseThreshold: number | null`；表单用「连续失败自动暂停」开关（默认关）+ 开启后显示次数输入（1~100，默认建议提示 5）；关闭时提交 `null`，开启时提交正整数。`copyFormFromView` 继承源值；`SignalWatchersView.vue` 列表/详情展示当前阈值（关闭不展示或显示「不自动暂停」）。
- 管理后台 `admin/src/views/signal/SignalWatcherListView.vue` 详情只读增加「连续失败自动暂停」展示（关闭 / N 次）。
- CLI `skills/mao-cli/lib/commands/signal-watcher.js`：`create` / `update` 增加 `--auto-pause-threshold <1-100|off>`（`off` 显式下发 `null` 关闭；update 未传不下发沿用库值），本地做范围校验。`skills/mao-cli/reference/signal-watcher.md` 同步说明默认关闭与新行为。
- 收件箱跳转：`WATCHER_DISABLED` 条目复用 `InboxDrawer.vue` 现有 `sessionId` 跳转分支，无需改前端；标题文案「信号哨兵已自动暂停：{name}」与 §4.3 一致。
- `DEPLOY.md` 补充新迁移列说明；新增 `changelog/unreleased/2026-12-19-signal-watcher-failure-auto-pause.md`（后端 / 前端 / 终端 CLI 三节）。

## 6. 验证计划

| 层级 | 关键验收 |
| --- | --- |
| 服务与路由单测 | `autoPauseThreshold` 三态解析、1~100 校验、新建默认 `NULL`、编辑未下发沿用、复制继承、视图透出；非法值拒绝且不落库 |
| 仓储失败单测 | 关闭时失败只累加与退避、状态始终 `ACTIVE`；从未达阈值到等于阈值到超过阈值，均在达到当次原子置 `DISABLED`；阈值实时比较不受旧快照影响；并发/已非 ACTIVE 行返回 null 不触发副作用 |
| 停用后续单测 | 只在 `ACTIVE → DISABLED` 转换触发一次排查会话与一次站内信；排查触发沿用 NEW / REUSE / SPECIFIED 三种会话目标（含复用指针失效清空、指定会话失效失败）；不写 check 行、不占限流、不动基线与失败计数；忙时 `QUEUE` / `INTERRUPT` 路由生效；准入成功/失败/60 秒超时对应站内信内容与 `sessionId`；排查触发异常不向调度器上抛、不重试、不复活哨兵 |
| OpenRun / 队列单测 | `onAdmitted` 在直跑准入后与入队/插队提交后各调用一次、准入失败不调用；`kind='CHECK'` 不参与同源合并、空闲不探测队尾、插队仍带标记；CHECK 消息恢复回补不变成可合并项 |
| 客户端与 CLI | 表单默认关闭、开关显隐与提交值、验证范围、复制继承；管理后台详情；CLI `--auto-pause-threshold` 校验与 `off` 清空语义回归 |
| 构建与文档 | `cd backend-ts && npm run build && npm test`；`cd desktop && npm run build`；`cd admin && npm run build`；`cd agent-cli && npm run build && npm test`；文档与 changelog 同步 |

## 7. 兼容、回退与风险

- 迁移新列带默认 `NULL`，旧版后端忽略该列；上线后行为变化是「默认不再自动停用」，属明确约定的新默认；用户要旧行为需自己给哨兵配置阈值 5。无需数据回填。
- 回退时把代码切回旧版即可恢复固定 5 次停用判定；已停在 `DISABLED` 的哨兵与已产生的排查会话、站内信不受影响，用户重新启用走原有流程。
- 风险与限制：排查会话依赖用户当前预算与 Agent 可用性，启动失败时只通过站内信兜底；服务在停用与异步启动/通知之间重启可能丢失这一次排查与站内信（哨兵列表仍显示 `DISABLED`），不引入持久化重试队列；排查提示词不含凭据明文，不自动修复或重启哨兵。
- 测试适配提示：`watcher.service.spec.ts` 现有的假 `recordFailure` 按 `WATCHER_DISABLE_AFTER_FAILURES` 判定停用，需同步改为按 `auto_pause_threshold` 判定；`watcher.logic.spec.ts` / `watcher.routes.spec.ts` 中引用该常量的断言一并调整。`notifyDisabled` 改为异步链后，相关单测需等待准入结论再断言通知内容（微任务 flush 或注入短超时），勿用同步断言导致假失败。
