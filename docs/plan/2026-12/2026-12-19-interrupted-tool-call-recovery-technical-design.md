# 被中断工具调用的崩溃恢复感知与防重复执行技术方案

- 日期：2026-12-19
- 状态：已评审（2026-12-19，结论：问题成立，按方案 A（工具轮两段式落库）+ 方案 B（恢复中断告知）组合实施；deny-list 防呆作为可选伴生项；取消路径评审补充结论为「补取消占位」而非删行，见 §3.2.1-4）。同日复审：确认可行，证据链逐条核对属实；补充修订——事务②回写 summary（§3.2.2-1b）、事务① fail-fast（§3.2.1-6）、方案 B 接入点收敛为 runRecovery 单处且文案中性化（§4.2）、requestCancel 传参清单（§3.2.1-4）。本文只做设计，不含实现或发布
- 关联现状分析：会话内讨论记录（2026-12-19，Agent 重启后重复执行被中断命令 / 自重启死循环场景）

## 1. 问题陈述

Agent 执行任务期间后端被重启（蓝绿部署、手工 restart、崩溃）时，正在执行的耗时工具调用（典型：shell 命令）被强制中断。恢复续跑后 Agent **不知道**之前发起过该调用，大概率重新执行同一操作；若该操作是「重启后端自身」类命令，恢复 → 重发 → 等待中被再次中断 → 再恢复，形成跨重启死循环，最终服务不可用。

### 1.1 现状证据链（核对代码确认）

| # | 事实 | 代码位置 |
|---|---|---|
| 1 | 工具轮（ASSISTANT+tool_calls 与全部 TOOL 消息）在**整轮工具执行完后**才同事务落库；执行中被杀则整轮在 DB 不存在，连「发过什么命令」都不可知 | `agent-loop.ts` executeToolCalls 之后的持久化块（:515-542）；`harness-service.ts` `persistToolRound`（:306-376） |
| 2 | 停机排空刻意停在「工具结果落库之前」再取消循环，与上条同口径 | `app-shutdown.ts` `settleInFlightExecutions`（:92-115 注释明示） |
| 3 | 恢复前的修补机制 `cleanupIncompleteTail` 只能补「**已落库** ASSISTANT 但缺 TOOL 结果」的轮次；对事实 1 的场景扫不到任何东西 | `crash-recovery-runner.ts` :544；`session.service.ts` `cleanupIncompleteTailList`（:1721-1748） |
| 4 | 占位符语义本身正确（「请勿假定已成功」），但当前覆盖不到执行中被中断的轮 | `message-history-normalizer.ts` `MISSING_TOOL_RESULT_PLACEHOLDER`（:6-7） |
| 5 | shell 会话（含 pendingCommand、marker、子进程）纯内存态，重启即全部丢失，无法续读输出 | `shell-session-manager.ts`（无持久化）；`app-shutdown.ts` :142-147 关停清理 |
| 6 | 恢复续跑不向模型注入任何「上次被中断」提示 | `crash-recovery-runner.ts` `runRecovery` 仅 cleanup → 置 phase → 重跑 harness |
| 7 | 无进展止损 `NoProgressGuard` 每次执行新建，计数跨不过重启，拦不住跨重启的重发循环 | `agent-loop.ts` 每轮执行内构造 |
| 8 | deny-list 仅拦 `pkill node` / `killall`，不拦 restart.sh / systemctl restart 类自重启命令 | `shell/command-deny-list.ts` |

### 1.2 死循环场景成立性

成立。恢复是一次全新执行：历史里没有该轮（事实 1）、无中断告知（事实 6）、无跨重启止损（事实 7），Agent 只能按任务目标重新决策，重发 `restart.sh` / `systemctl restart` 完全合理且必发。deny-list（事实 8）不拦。唯一随机因素是「重发时刻恰逢下一次重启」的时序，任务目标是「重启后确认」类时必然反复命中。

## 2. 目标与边界

### 2.1 目标

1. **（方案 A）** 服务中断时，执行中的工具轮已部分持久化：重启恢复后 Agent 能看到「自己调用过什么工具、参数是什么、结果标记为执行中断」，从而具备「先核实状态再决定是否重试」的信息基础；同时杜绝重复执行的信息缺失根因。
2. **（方案 B）** 恢复续跑的首次 LLM 请求注入系统级中断告知，说明占位符含义、shell 会话已失效、非幂等操作先核实再重试。
3. **（可选伴生）** deny-list 增加自重启模式硬拦截。

### 2.2 不改变

- 恢复调度本身：CrashRecoveryRunner 的候选收集、孤儿巡检、蓝绿 defer/补扫、批量失败恢复流程全部不动；
- shell 会话运行时机制（不做会话持久化/跨重启续读输出——输出文件已落盘但 shell 进程不可复活，超出本次范围）；
- 发给模型的消息历史结构：占位符 TOOL 消息与现有 `normalizeChatMessages` 请求期补齐口径一致，无新消息类型；
- 取消、压缩、subagent 投递、LOCAL 执行、审批等既有语义（仅落库时机变化，见 §3.3 逐点核对）。

## 3. 方案 A：工具轮两段式落库

### 3.1 核心思路

把现有「整轮一个事务」（`persistToolRound`）拆成两段：

```text
现状：  LLM 返回 tool_calls ──> 执行全部工具 ──> [事务: ASSISTANT + TOOL×N + subagent 标记 + file changes]
方案：  LLM 返回 tool_calls ──> [事务①: ASSISTANT(toolCalls+content+thinking+usage)]
                              ──> 执行全部工具
                              ──> [事务②: TOOL×N + subagent DELIVERED 标记 + file changes]
```

事务①先落库后，任何时刻被杀，DB 里都留下「ASSISTANT 带 tool_calls 但缺 TOOL 结果」的标准形态——恰好是事实 3 中 `cleanupIncompleteTail` 已支持的输入，恢复时自动补占位符，**占位符文案、补齐机制、请求期归一化三层全部复用现有代码，零新增语义**。

设计取舍：拆两段而非 N+1 段（逐工具落库）。TOOL 消息保持整批一个事务，避免并行工具调用下的部分落库次序问题，改动面最小；执行中被杀丢失的只是「结果」，「调用过什么」已保住。

### 3.2 改动点明细

#### 3.2.1 `agent-loop.ts`

1. **新增持久化回调 `onSaveAssistantRound`**（`MessagePersistenceCallback` 接口，`agent-loop.ts:54-71`）：
   ```ts
   onSaveAssistantRound(
     content: string | null | undefined,
     thinkingContent: string | null | undefined,
     toolCalls: ToolCall[],          // 已脱敏副本
     usage?: ChatUsage,
   ): Promise<number | null>;        // 返回 assistant message id，供事务②/取消删除使用
   ```
   现有 `onSaveToolRound` 三个调用方之外的全部实现/消费面（`MessagePersistenceCallback` 的其他实现 stub 在 `agent-loop.spec.ts`、`agent-loop-background.spec.ts`）实施时同步补齐。
2. **提前落库位置**：`pendingCalls` 判非空之后、`executeToolCalls` 之前（现 `agent-loop.ts:494-496` 处）。入参用已捕获的 `pendingSave / pendingThinking / pendingSaveUsage / pendingSaveToolCalls`（流式结束即捕获，`:387-390`），此处已就绪。此位置在 `isCancelled` 检查（`:499`）之前——若取消发生在这两行之间，事务①已落而工具未执行，取消分支（§3.2.1-4）会为其补取消占位，口径自洽。
   - **落库失败的降级路径（新增）**：事务①抛错（DB 抖动、连接断开）时不能让执行中断——现整轮事务失败会走统一 catch 按失败收尾，拆段后若因提前落库把原本可完成的执行直接打死，是纯回归。约定：事务①失败仅 `harnessLog('warn')` 记录并把本轮标记为「未预落库」，继续 `executeToolCalls`；事务②入口发现无 assistantId 时整体回退到旧 `onSaveToolRound` 单事务口径（ASSISTANT + TOOL×N 一次落）。这样最坏情况退回现状，不劣化。
6. **summary 写回时序（评审补充，关键）**：`tc.summary` 是在 `executeToolCalls` **之后**赋值的（`agent-loop.ts:888/:908`，供反馈展示回退与 IM 卡片用；`feedback.repository.ts:157` 直接 `JSON_EXTRACT(m.tool_calls, '$[0].summary')` 读 DB）。若事务①照 §3.2.1-2 位置提前落库，落的是**无 summary 的 toolCalls JSON**，此后该轮即使正常完成也永远缺 summary——纯回归。约定：事务①落库时 toolCalls 不带 summary（此刻本来就没有）；事务②改为 **UPDATE 事务①那行的 toolCalls JSON 回写带 summary 的副本**（`sharedToolCalls` 后的 `pendingSaveToolCalls` 已被就地赋值 summary，事务②拿到的是最新版）。事务②因此从「只 INSERT TOOL 行」变为「UPDATE assistant.toolCalls + INSERT TOOL 行」，仍在同一事务内。`selectAssistantToolCalls`（run-trace `findRoundTools`）与 `selectLastAssistantMessageId`（`session.repository.ts:1413` 注释依赖 ASSISTANT id < TOOL id 的顺序）两处读法均不受影响：UPDATE 不改 id，行序不变。
3. **脱敏前置**：现 `:515-518` 的 `sharedToolCalls(pendingSaveToolCalls, privateIds)` 必须在事务①之前执行（落库的是脱敏副本）。`privateIds` 记入本轮上下文，事务②阶段沿用现逻辑把对应 TOOL content 改写为 `PRIVATE_SUBAGENT_RESULT`。核对点：`sharedToolCalls` 返回副本不改动 `tc` 对象本身，提前调用不影响本轮真实执行与 summary 生成——实现时以单测锁定。
4. **取消路径改造（评审补充结论：补取消占位，不删行）**：`rollbackIncompleteRound`（`:836-847`）现仅做内存回滚。改造为：内存回滚保留 + 事务①已落的 ASSISTANT 行保留不删，并为其补一条**取消占位** TOOL 消息（占位文案见 §3.2.3），让历史如实呈现「该轮工具被用户停止」：
   - **取消原因区分（关键）**：用户点停止与蓝绿排空/停机共用同一取消标记（都是 `agentLoop.requestCancel`，`handleCancel` → `abortRunningExecution`；`interruptDrainingExecutions` → `requestCancel`，`deploy-interrupt.ts:20-41`），loop 内靠 flag 本身无法区分。给 `AgentLoop.requestCancel(sessionId, reason?: 'USER' | 'DRAIN')` 增加可选原因参数，`AtomicBoolean` 换成轻量的 cancel-state（flag + reason），或旁路一个 `cancelReasons` Map：
     - `USER`（`handleCancel` 路径，`streaming-ws-handler.ts:3010` → `abortRunningExecution :3718-3720`）：取消分支在落库占位时写「调用已被用户停止」文案；
     - `DRAIN` / 未标注（排空路径及旧调用方缺省）：不写用户字样，走「执行被中断」通用文案——排空会话将随 CrashRecoveryRunner 恢复续跑，若误标「用户已取消」会让恢复后的 Agent 误判用户叫停而不敢续做。
     - **传参清单（评审补充）**：`requestCancel` 带 `reason` 的调用点只有两处——`abortRunningExecution`（USER）与 `interruptDrainingExecutions` 经 `app-shutdown.ts:106` 的回调（DRAIN）。其余缺省调用方按通用中断文案处理：`create-app.ts:1423`（dispatch.attach cancel，IM 唤醒中断，语义即中断）、`app-feishu-handler.ts:332`、`dingtalk/runtime.ts:355`（IM 入站重复消息防并发取消，语义同中断）、`streaming-ws-handler.ts:3720` 之外的 `:3777`（子会话级联取消）、`agent-loop.ts:500`（取消自查 `cancelFlag?.set(true)` 不经 requestCancel，天然无 reason）。原则：只有「用户主动点停止」一条链路传 USER，其余一律缺省——误标为通用中断是安全侧（恢复续跑照常），误标为 USER 才有害。
   - **落库去重口径**：取消占位只补「尚未有 TOOL 结果」的 toolCallId（查 DB 或用本轮内存态判断，已有结果的轮不走取消分支，现状同序）。这样排空场景即使 loop 未来得及执行取消分支（`DRAIN_CANCEL_WAIT_MS = 5s` 超时被杀，`deploy-interrupt.ts:2`），恢复时 `cleanupIncompleteTail` 也会按现有逻辑补通用中断占位，两处不会双写；loop 赶上了则直接补好，恢复时 foundIds 命中、跳过。**单一事实源仍是 `cleanupIncompleteTail` 的 foundIds 去重**。
   - **取消时机约束**：现状取消判定（`agent-loop.ts:499-509`）在工具结果落库之前；事务②幂等化后，取消分支改为在事务②判定之前检查——已执行 `persistToolResults` 的轮次不回滚不补占位（结果真实存在，取消只停止后续轮次，与现状口径一致）。
   - 附带影响：取消后历史中会留下「ASSISTANT(toolCalls) + 取消占位 TOOL」的轮次，桌面/admin 轨迹可见该轮调用与占位（此前该轮完全消失）。这是行为变化，属预期改进：用户能看到「停掉的时候 Agent 正在干什么」。桌面端工具展示层已按现有占位符消息渲染，无需新增适配；实施时以桌面取消场景回归确认。
   - `finishCancelledSession` / RESUMING 标记等终态收尾逻辑不受影响：占位补写发生在 loop 内部消息层，不动会话 phase。
5. **异常路径**：`executeToolCalls` 整体抛错时事务①的 ASSISTANT 行保留（不删）——工具确实被派发过，语义上属于「中断」，交给下一轮新消息 / 恢复时的 `cleanupIncompleteTail` 补占位符，与崩溃同口径。现有调用方（ws-handler :2719/:3881、app-utils :267、IM handlers）在新消息路径已普遍调 `cleanupIncompleteTail`，无需新增调用点。

#### 3.2.2 `harness-service.ts`

1. `persistToolRound`（`:306-376`）拆为两个方法：
   - `persistAssistantRound(...)`：事务①，仅 insert ASSISTANT 行（content/thinking/toolCalls/tokenCount=usage.totalTokens/modelId），返回 id；
   - `persistToolResults(sessionId, assistantId, toolCalls, toolMessages, toolResults, privateIds)`：事务②，**UPDATE 事务① ASSISTANT 行的 toolCalls JSON 回写带 summary 的副本**（见 §3.2.1-6）+ insert 全部 TOOL 行 + subagent `PENDING→DELIVERED` 标记（原 `:349-369` 逻辑整体搬入）+ `saveFileChanges`（原 `:373-375`）。
2. **TOOL 落库幂等化（压缩重载竞态防护）**：事务②按 `toolCallId` 先查该会话已有 TOOL 行：已存在（只可能是占位符或上次中断残留）则 UPDATE content/metadata 覆盖，不存在则 INSERT。原因：事务①提前落库后，「工具返回后、送模前发生压缩重载」窗口（`agent-loop.ts:511` 注释所述）扩大——重载路径 `cleanupIncompleteTailAfterId`（`harness-service.ts:521-524`）可能给仍在执行中的轮补了占位 TOOL 行，若事务②直接 INSERT 会同 toolCallId 双行。幂等 upsert 同时天然防重复落库。
   - **assistantId 缺失的整体降级（新增）**：事务②收到的 `assistantId == null`（对应 §3.2.1-2 的事务①失败降级路径）时，回退旧口径：ASSISTANT + TOOL×N 单事务落库（即现 `persistToolRound` 主体），toolCalls 直接用带 summary 的最终副本。该分支即「提前落库失败 → 最坏退回现状」的承接点；`onSaveToolRound` 兼容壳（§3.2.2-3）的保留与否可与该分支合并考虑——保留壳则降级直接调壳。
   - 不加 DB 唯一约束、不做迁移：toolCallId 全局唯一性由模型侧保证，代码层查重即可（与「初版不考虑存量兼容」口径一致）。
3. `createPersistenceCallback`（`:233-235`）装配新回调；`onSaveToolRound` **保留为降级壳**（内部即现 `persistToolRound` 主体，供 §3.2.2-2 的 assistantId 缺失降级与无 db 装配兜底复用，同时免去同步两个 spec stub 的引用面）。
4. `executePrepared` / `execute` 路径不变：早期落库发生在 loop 内部，对执行入口透明。

#### 3.2.3 占位符增强（`session.service.ts` + 取消路径）

`cleanupIncompleteTailList`（`:1721-1748`）补占位符时，从 `msg.toolCalls` JSON 解析 tool name，占位文案按中断原因分两档：

```text
中断/崩溃（现状路径沿用）：
[系统] 工具 shell 的调用没有对应输出（执行被服务重启中断或结果未保存）。请勿假定已成功；
如仍需要请先核实实际状态再决定是否重试。

用户停止（取消分支落库，见 §3.2.1-4）：
[系统] 工具 shell 的调用已被用户主动停止，未产生结果。请勿假定已成功；是否继续由用户决定。
```

两档共用同一落库形态（TOOL 消息 + toolCallId 配对），`normalizeChatMessages` / 压缩 / 导出等读取端零适配。

只带工具名，**不带参数**：参数可能含 token/凭据（shell command、http body），落入历史明文有泄露面扩大风险；「参数是什么」已由事务①的 ASSISTANT.toolCalls 原文承载，占位符无需重复。

#### 3.2.4 附带收益（不额外设计）

- `in-flight-tool-registry.ts` 头注释所述「管理后台只读 DB 看不见执行中工具」的问题自动缓解：ASSISTANT 轮派发即落库，admin 可见「已下发待回结果」的工具卡片。
- LOCAL 模式：持久化始终在服务端（desktop 经 WS 代理回传结果），两段式对 LOCAL 无额外改动；实施时以一条 LOCAL 会话回归验证。

### 3.3 逐点影响核对

| 既有机制 | 影响 | 结论 |
|---|---|---|
| `normalizeChatMessages` 请求期补齐缺失 tool output | 事务①落库后、事务②前正常执行到送模（工具已完成，toolResults 在内存），不受影响 | 不动 |
| 压缩边界判定 `isRealUserMessage` | 边界锚定 user 消息，ASSISTANT 轮落库时机提前无影响 | 不动 |
| 压缩重载 `cleanupIncompleteTailAfterId` | 可能给执行中轮补占位（见 §3.2.2-2），事务②幂等覆盖 | 已防护 |
| subagent 结果账本 `PENDING→DELIVERED` | 搬入事务②；被杀时保持 PENDING，由既有 subagent 恢复协调器重跑，语义不变 | 搬移 |
| `saveFileChanges` | 随事务②，assistantId 由事务①返回 | 搬移 |
| 消息 id 顺序（ASSISTANT < TOOL） | 两段落库仍保序；事务② UPDATE toolCalls 不改 id | 不变 |
| `tc.summary` 落库时序（feedback 回退展示、IM 卡片读 `tool_calls[0].summary`，`feedback.repository.ts:157`） | 事务①落的是无 summary 副本，事务② UPDATE 回写带 summary 版本 | 已防护（§3.2.1-6） |
| run-trace 轮次窗口归属（`run-trace-record.service.ts` `findRoundTools/findRoundMessages` 按 `llm_call.created_at` 窗口找 ASSISTANT 行） | 本轮 ASSISTANT 落库时刻提前（工具执行前），仍晚于本轮 `llm_call.created_at`（调用结束即 record，`C < A` 关系不破）；事务②回写不改变 created_at | 不变（实施时补一条窗口断言单测） |
| session.updated_at | 事务①②各刷一次 | 无害 |
| 蓝绿混合版本窗口 | 旧代码读到「ASSISTANT 缺 TOOL」的行：所有读取路径共用同一 normalizer，自动补占位 | 向后兼容 |
| 管理后台/桌面消息流式展示 | 流式事件不变，落库时机不变的部分无感知；「执行中轮出现在 DB」仅影响只读查询 | 无 UI 回归 |

## 4. 方案 B：恢复续跑注入中断告知

### 4.1 机制选型

复用请求期 notice 注入机制（与 `todoStateNotice`、跨天 `<date-change>` 同族）：**只注入请求副本、不落库、不进压缩边界判定**（`prompt-engine.ts:229-235` 同口径，文案用 `wrapNotice` 包 `<system-notice>`，`no-progress-notice.ts:255`）。选它而非落库消息的原因：通知是「本次执行」的元信息而非对话内容，落库会在压缩/导出/分享中永久残留，且恢复后续轮次不该重复出现。

### 4.2 改动点

1. **`agent-execution-context.ts`**：`AgentExecutionContext` 增加 `interruptionNotice?: string | null`。
2. **`prompt-engine.ts` `buildRequest`**：在 todoStateNotice 注入点旁（`:233-235`）追加：
   ```ts
   if (context.interruptionNotice != null) {
     rendered.push({ role: 'user', content: wrapNotice(context.interruptionNotice) });
     context.interruptionNotice = null;   // 仅恢复后首次请求注入一次，消费即清
   }
   ```
   注入位置在请求尾部、确定性生成、消费即清——`prefix-monitor` 的「尾部追加不告警」约定沿用（`prompt-engine.ts:262-268`）。
3. **`harness-service.ts`**：`execute(...)` 增加可选 `opts?: { resumedAfterInterrupt?: boolean }`（追加在现有 `executionUserId` 之后，保持位置参数兼容或在装配处同步改造，取引用面小者）；`buildContext` 据此设置 `context.interruptionNotice`。
4. **通知文案**（评审修订：中性化基准，实现时可微调）——原文案断言「本次执行是服务中断后的恢复续跑」，但接入点收口到 `runRecovery` 后，批量失败恢复（管理员手动重试历史 FAILED 会话）与子代理父会话恢复不必然是服务重启中断，断言式表述会向模型注入错误事实。改为条件式、与历史痕迹挂钩：

   > 系统提示：本次执行是一次恢复续跑，此前同一任务可能经历过执行中断（服务重启、排空或失败后重试）。历史中若出现「没有对应输出」的工具调用占位，说明该调用在结果保存前被打断，实际执行状态未知；此前发起的 shell 会话与后台任务均已失效，无法续读其输出。对重启服务、部署、发送消息、写入数据等非幂等操作，必须先核实当前实际状态（进程是否已在运行、数据是否已写入、消息是否已发出），再决定是否重试；禁止仅凭任务目标直接重发。

5. **接入点（评审修订：收敛为 `runRecovery` 单处）**：原方案列了三处（`runRecovery`、`runFailedRecovery`、subagent-recovery-coordinator 父会话路径），核对代码后发现后两者**都经由 `runRecovery`**：`runFailedRecovery` 是 `runRecovery(session, sessionId, FAILED_ALLOWED_PHASES)` 的包装（`crash-recovery-runner.ts:494`），父会话恢复经 `subagentCoordinator.schedule((session) => this.recoverSession(session))`（`:283`）最终也进 `runRecovery`。故只需在 `runRecovery` 的 `harnessService.execute` 调用处（`:570`）加 `resumedAfterInterrupt: true` 一个参数，三场景全收口。需补一个文案语义决策：批量失败恢复（FAILED，非排空标记）与子代理父会话恢复可能并非「服务重启中断」——可能是用户手动批量重试历史失败会话。文案因此不用「服务中断后」的断言式表述，改为条件式（见 §4.2-4 修订文案）。
6. **明确不接入**：用户手动重试/重新发送（非中断场景，不注入）；deploy-resume 的排空等待（`deploy-interrupt.ts`）不是 LLM 执行，无关。

### 4.3 与方案 A 的配合

A 落地后，被中断轮在恢复时以「ASSISTANT(toolCalls 原文) + 占位符 TOOL(带工具名)」出现在历史中；B 的通知解释这组痕迹的含义并给出决策约束。两者独立可用（只上 B 时 Agent 至少知道「可能被中断过」；只上 A 时 Agent 能看到具体调用），组合生效。

## 5. 可选伴生：deny-list 自重启防呆

`shell/command-deny-list.ts` 增加模式（正则按实施时实际部署形态定）：

```ts
{ id: 'self-restart', re: /\b(restart-backend\.sh|systemctl\s+restart\s+mao|mao\s+restart)\b/i,
  reason: '禁止 shell 内重启 Mao 后端（会导致执行中断与恢复循环）；请通过部署流程操作' },
```

注意：deny-list 同时作用于 `exec` 与 `write_stdin`（`shell-session-tool.ts:201/:349`），且 `cloud-approval-gate.ts:203-204` 云端审批门对同两 action 复用同一匹配（审批内联拦截免费获得）。**覆盖边界（评审补充）**：该拦截在 CLOUD shell 工具实现层，LOCAL 模式的 shell 在桌面端/agent-cli 本地执行、不经此 gate——但 LOCAL 场景死循环的对象是「重启桌面客户端」而非 Mao 后端（后端自重启循环仅 CLOUD 成立），且 LOCAL 崩溃恢复本就不在本次范围（§2.2），可接受；如后续要管，须在桌面端 shell 工具实现另配同表，不在本方案内。

此项独立于 A/B，可先行单独上线（一行级改动 + 2 个用例）。

## 6. 测试计划

### 6.1 单元测试（backend-ts Vitest）

- **agent-loop**：事务①在 executeToolCalls 前落库且含 toolCalls/usage；privateCalls 脱敏副本提前生效、真实结果仍进本轮上下文；**事务①落库 toolCalls 无 summary、事务②回写后带 summary**（feedback `JSON_EXTRACT` 口径回归断言）；取消路径按 reason 落对应占位（USER 文案 / DRAIN 通用文案）且只补无结果的 toolCallId；executeToolCalls 抛错时 ASSISTANT 行保留；已走 persistToolResults 的轮次取消不回滚不补占位；**事务①抛错时执行不中断、事务②降级走单事务旧口径**。
- **deploy-interrupt**：`requestCancel` 带 reason 后 `interruptDrainingExecutions` 传 DRAIN；缺省调用方（旧签名）行为不变。
- **harness-service**：`persistToolResults` 幂等 upsert（占位行被覆盖、无双行）；subagent DELIVERED 随事务②；saveFileChanges 关联新 assistantId；assistantId 缺失时降级单事务分支。
- **run-trace**：两段式下 `findRoundTools` / `findRoundMessages` 窗口归属不变（ASSISTANT 落库提前后仍满足 `C < A`）。
- **session.service**：占位符带工具名；无 toolCalls 名解析失败回落原文案。
- **crash-recovery-runner**：恢复执行带 `resumedAfterInterrupt`（崩溃恢复、批量失败恢复、子代理父会话恢复三场景经 `runRecovery` 收口后全部带标志）；`interruptionNotice` 仅首次请求出现（buildRequest 消费即清）；普通执行不注入。
- **prompt-engine**：notice 注入位于请求尾部、`<system-notice>` 包裹、不写回 context.messages。

### 6.2 回归

- 现有全量 `cd backend-ts && npm test`（重点：agent-loop / harness-service / streaming-ws / compaction 相关 spec）；
- 根目录 Playwright（桌面/管理后台）确认消息流式展示与恢复 UI 无回归；
- 手工场景验证（联调环境）：① 正在跑长 shell 命令时 kill 后端 → 重启 → 观察恢复后历史含「调用 + 占位」且 Agent 核实后决策；② 执行中取消 → 历史留「调用 + 已被用户停止占位」，桌面轨迹可见该轮；③ 蓝绿排空取消 → 恢复后占位为通用中断文案（非「用户已停止」）；④ 执行中触发压缩重载 → 无双 TOOL 行；⑤ LOCAL 会话中断恢复。

## 7. 风险与回退

| 风险 | 等级 | 缓解 |
|---|---|---|
| 落库时机变化牵动核心链路（取消/压缩/subagent 投递竞态） | 中 | §3.3 逐点核对 + §6.2 场景化回归；事务②幂等 upsert 兜住重载竞态 |
| 事务①提前落库丢 `tc.summary`（feedback/IM 卡片展示回退失效） | 中（若漏做） | 事务② UPDATE 回写带 summary 副本（§3.2.1-6），单测钉住 JSON_EXTRACT 口径 |
| 事务①失败（DB 抖动）把可完成的执行打死 | 低-中（若漏做） | fail-fast 降级：warn + 继续执行，事务②回退单事务旧口径（§3.2.2-2），最坏退回现状 |
| 事务①先落库导致「半轮」对外可见（admin/导出读到缺 TOOL 的轮） | 低 | 各读取端已有占位补齐/normalizer 兜底；展示层补占位文案已存在 |
| 取消路径补占位改变取消后的可见历史（此前该轮完全消失） | 低 | 属预期改进（用户可见「停掉时 Agent 在干什么」）；两档文案区分 USER/DRAIN，防排空恢复误判；桌面取消场景列入回归 |
| 取消原因 USER/DRAIN 依赖调用方正确传参 | 低 | 缺省回落通用中断文案（安全侧：不会误标「用户已取消」）；deploy-interrupt 单测锁定 |
| 中断告知被模型忽略 | 中（固有） | 提示词约束是概率性手段，A 的信息基础（可见调用+占位）才是确定性根因修复；deny-list 作最后硬闸 |
| 方案 B 文案对非中断场景（手动批量失败恢复）表述失真 | 低 | 文案已中性化为条件式（§4.2-4），不断言「是服务中断」 |
| 回退 | — | 无 DB 迁移，回退即回滚代码；已落的「半轮」行对旧代码向后兼容（§3.3），无需数据清理 |

## 8. 实施顺序建议

1. deny-list 防呆（独立、先行，可单独发版）；
2. 方案 A（agent-loop + harness-service 两文件为主体 + spec），单独合入并全量回归；
3. 方案 B（ctx 字段 + prompt-engine 注入 + 三处恢复接入 + 文案），依赖 A 的占位符增强联调验收，但代码上不依赖 A；
4. CHANGELOG：backend-ts 小节新增 unreleased 碎片（用户可见变化：中断恢复后 Agent 不再盲目重发）。

## 9. 待确认事项

1. ~~中断告知文案是否需要区分「崩溃恢复」与「失败会话批量恢复」~~：已定，统一注入，避免两套文案（2026-12-19 评审）。
2. ~~取消路径删行 vs 补占位~~：已定，补取消占位且区分 USER/DRAIN 两档文案（2026-12-19 评审，见 §3.2.1-4）。
3. 事务②幂等 upsert 是否需要日志观测（命中 UPDATE 时打 warn，作为异常竞态的信号灯）——建议加上，量级应为个位数/周。
4. ~~`onSaveToolRound` 兼容壳 vs 直接删除~~：已定，保留为降级壳（复审 2026-12-19，见 §3.2.2-2/3：兼作事务①失败降级承接点，且免去同步两个 spec stub 引用面）。
5. （复审新增，待确认）方案 B 的 `interruptionNotice` 注入点若与本轮 midway 压缩同请求：`buildRequest` 消费即清发生在压缩重建 preparedRequest 之后，重建的下一请求将不含 notice——符合「仅首次注入」预期，但需在 prompt-engine 单测中钉住「压缩重建请求不再注入」这一行为，避免未来有人改成「未消费前持续注入」。

