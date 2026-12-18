# 【前端】对话页绝大多数「整理上下文」分隔线不显示：压缩标记锚在 TOOL 行上，而 TOOL 行在聊天区不作为独立气泡渲染

> 发现时间：2026-12-18
> 现象载体：桌面端 / Web / 安卓共用聊天 UI（`desktop/`）；`CompactionMarker` 分隔线（「执行中整理上下文 / 回复前整理上下文 / 手动整理上下文」）
> 典型会话：`session_id = 4223`（用户反馈「触发过很多次压缩，但对话记录页看不到在哪里触发的压缩」）
> 严重程度：**中低**（可观测性 / 展示缺陷；压缩执行与落库完全正常、数据无缺失，但用户无法在对话页看到绝大多数压缩发生的位置）
> 当前状态：**待修复**（根因已定位，见第 3 节；修复建议见第 7 节）

---

## 1. 现象

用户反馈：某个会话（`session_id = 4223`）已经触发过很多次上下文压缩，但在对话记录页里**看不到任何「整理上下文」的分隔线**，无法判断压缩是在哪一步发生的。

核查确认这是**真实的展示缺陷**，不是「功能没做」：

- 后端本就有完整的压缩事件落库（`session_compaction_event` 表，每张表结构都把 `boundary_msg_id` 注释成「压缩后边界消息 ID（**标记锚点**）」，见 `backend-ts/db/migration/V071__session_compaction_event.sql:8`）。
- 首屏消息接口 `GET /v1/sessions/:id/messages` 会把整个会话的 `compactionEvents` 一起下发（`backend-ts/src/session/session.routes.ts:775`）。
- 前端有 `CompactionMarker.vue` 分隔线组件，并有按消息 id 内联渲染的逻辑（`desktop/src/components/chat/ChatRoundList.vue`）。

功能链路是通的，但**标记锚点选错**，导致绝大多数压缩画不出来。

## 2. 设计预期（为什么这是 bug）

「整理上下文」分隔线的设计意图是：压缩成功并落库后，在对话时间线上「被压缩覆盖到的最后一条消息」之后画一条分隔线，标注此处发生了一次压缩（`CompactionMarker` 依 `triggerMode` 显示「执行中 / 回复前 / 手动」整理上下文，见 `desktop/src/components/chat/CompactionMarker.vue`）。

也就是说，`session_compaction_event.boundary_msg_id` 就是这条分隔线的**锚点消息 id**（DB 注释原文「标记锚点」）。前端 `ChatRoundList.markersAfter(msgId)` 用 `event.boundaryMsgId` 去**精确匹配某条可见消息的 id**，匹配上才渲染（`desktop/src/components/chat/ChatRoundList.vue:368-372`）。

问题在于：这个锚点是一个**原始消息 id**，而对话页并不会把每条原始消息都当作可见气泡渲染。

## 3. 根因

### 3.1 主因：`mid_loop` 压缩的边界几乎总是 TOOL 行，而 TOOL 行在聊天区被合并丢弃

- 中段压缩（`mid_loop`）在 Agent 执行过程中触发，压缩边界是「本批被压缩覆盖到的最后一条消息」，绝大多数时候是**一串工具结果的最后一条 TOOL 行**（压缩发生在工具调用/工具结果之后、下一轮 LLM 请求之前）。
- 前端 `mapApiMessagesToChat`（`desktop/src/utils/chatMessage.ts:537` 起）在把接口消息转成聊天 UI 消息时，会把所有 `role in ('tool','function')` 的消息**合并进对应 assistant 消息的工具卡片，并直接 `continue` 丢弃、不作为独立气泡**（`desktop/src/utils/chatMessage.ts:545-571`）。
- 结果：`boundaryMsgId` 指向的那条 TOOL 消息，在聊天区**根本不是一个可见消息**，`markersAfter(boundaryMsgId)` 永远匹配不到 → 分隔线不画。

> 这条链路对**历史回放**（REST 首屏 `compactionEvents`）与**实时流**（WS `compaction_marker`）同时成立：
> 实时分支 `useStreamWS.ts:1531-1537` 把 `compaction_marker` 的 `boundaryMsgId` 原样加入 store，后续仍走同一个 `markersAfter` 匹配，同样匹配不到 TOOL 行。

### 3.2 次因（叠加）：即使锚点是 assistant 消息，被相邻工具轮合并后 id 变成 `mergedSourceIds`，marker 匹配也不看它

- 连续「纯工具」assistant 消息会被 `mergeAdjacentToolMessages` 折叠成一个气泡，被折叠消息的 id 记到存活消息的 `mergedSourceIds` 上（`desktop/src/composables/useMessageRounds.ts:39-79`，`mergedSourceIds` 赋值见 `:72`）。
- 执行进展播报（progress note）已经正确处理了这种情况：`notesForMessage` 会用 `[message.id, ...message.mergedSourceIds]` 匹配置信（`desktop/src/components/chat/ChatRoundList.vue:381-386`）。
- 但压缩分隔线的 `markersAfter` / `markersInMessages` **只做 `id` 精确匹配，不查 `mergedSourceIds`**（`ChatRoundList.vue:368-372`、`:387-390`）。所以就算把 TOOL 锚点翻译成它所属的 assistant 消息 id，只要那条 assistant 消息本身也被折叠，marker 依然会丢。

结论：这是**功能实现时的锚点/匹配缺陷**（漏考虑「边界是 TOOL 行」「边界消息被折叠」两种真实形态），不是功能遗漏。既有单测也只用 assistant 回复 id 当边界（`desktop/src/components/chat/ChatRoundList.test.ts` 的 `compaction('2')`），未覆盖上述两种形态。

## 4. 证据（session 4223，生产库 `workbench_mao`）

该会话在 `session_compaction_event` 里共 **13 条**压缩事件。把每条事件的 `boundary_msg_id` 关联 `message` 表看其角色：

| event_id | trigger_mode | boundary_msg_id | 边界消息角色 |
| --- | --- | --- | --- |
| 1282 | request_start | 1600224 | USER |
| 1286 | mid_loop | 1604488 | **TOOL** |
| 1288 | mid_loop | 1606225 | **TOOL** |
| 1306 | mid_loop | 1619560 | **TOOL** |
| 1320 | mid_loop | 1627941 | **TOOL** |
| 1331 | mid_loop | 1636399 | **TOOL** |
| 1334 | mid_loop | 1638913 | **TOOL** |
| 1335 | mid_loop | 1639407 | **TOOL** |
| 1337 | mid_loop | 1641414 | **TOOL** |
| 1338 | mid_loop | 1641954 | **TOOL** |
| 1340 | request_start | 1644057 | USER |
| 1367 | mid_loop | 1666669 | **TOOL** |
| 1371 | mid_loop | 1672220 | **TOOL** |

统计：**`boundary_role = TOOL` 有 11 条、`USER` 2 条、`ASSISTANT` 0 条。**

- 11 条 TOOL 边界的压缩：因为边界是 TOOL 行，聊天区不渲染该行，**任何情况下都不会显示分隔线**。
- 2 条 USER 边界的压缩（`1600224`、`1644057`）：只有把对应轮次加载进来才会显示；但 `1600224` 是**第一轮**的用户消息，`1644057` 之后还有 **14 条**用户消息，对话页首屏默认只加载最近 **5 轮**（`SideChatPanel.vue:919` 的 `roundLimit: 5`）。所以首屏同样一条都看不到。

> 例：`1604488` 是紧跟 assistant `1604482` 的一批工具结果的最后一条（`1604483`~`1604488` 均为 `TOOL`）。它对应用户在对话区能看到的只有 assistant `1604482` 这条工具卡气泡，`1604488` 这个 id 在聊天区不存在，`markersAfter('1604488')` 恒为空。

复现 SQL（只读）：

```sql
SELECT e.id AS event_id, e.trigger_mode, e.boundary_msg_id, m.role AS boundary_role
FROM session_compaction_event e
LEFT JOIN message m ON m.id = e.boundary_msg_id
WHERE e.session_id = 4223
ORDER BY e.id ASC;
```

## 5. 组件级复现 / 验证链

在当前 `main`（`364e5a99`）上按下述链路即可观察到丢失：

1. 后端压缩成功 → `SessionCompactionOrchestrator.compact` 里 `sessionCompactionEventService.record(...)`，第三个业务参数即 `result.newLastCompactedMessageId` 作为 `boundary_msg_id`（`backend-ts/src/harness/core/session-compaction-orchestrator.ts:133-142`），并同步 `onCompactionPersisted(..., newLastCompactedMessageId, ...)` 下发实时事件。
2. `boundary_msg_id` 落的是本批压缩覆盖的**最后一条原始消息 id**——`mid_loop` 场景下就是最后一条 TOOL 行（见 4 节）。
3. 前端首屏 `mapMessagesWithFileChanges` → `mapApiMessagesToChat` 丢弃 TOOL 行（`chatMessage.ts:545-571`）；`mapCompactionEvents` 正常解析出 `boundaryMsgId`（`chatMessage.ts:520-534`）。
4. `ChatRoundList` 用 `markersAfter(msg.id)` 精确匹配 `boundaryMsgId`（`ChatRoundList.vue:368-372`），TOOL 边界匹配不到任何可见消息 → 不渲染。

> 验证要点（修复后）：
> - 边界为 TOOL 行的压缩事件，其分隔线应出现在「该 TOOL 所属的 assistant 执行段 / 本轮」对应的可见位置。
> - 边界 assistant 消息即使被相邻工具轮折叠，分隔线仍应出现（走 `mergedSourceIds` 兜底）。
> - 边界恰为 USER 消息且该轮已加载时，行为与现状一致（分隔线显示在该用户气泡之后）。

## 6. 影响范围与排除项

- 影响：所有端（聊天 UI 共用 `desktop/`）的对话页与分享页（均走 `ChatRoundList` + `CompactionMarker`）；`GET /messages` 与 `GET /fork-preview` 两条都下发 `compactionEvents` 的接口一并受影响（`session.routes.ts:775`、`:853-855`）。
- 触发概率：**以 `mid_loop`（执行中整理上下文）为主，几乎必现**；`request_start` 的边界是上一条 USER 消息，只有在对应轮次被加载时才显示。
- 不影响：压缩执行本身、`session_compaction` 现值、上下文水位下降、摘要生成与「查看上次摘要」面板，均正常。
- 与以下情况区分：
  - **`session_compaction_event` 无记录**：那是压缩没成功落库，另一类问题，不在本报告范围。
  - **首屏只加载最近 5 轮**：即使修好锚点，早于首屏的压缩也需要向上翻页加载对应轮次后才可见——这是分页预期行为，不是缺陷。

## 7. 修复建议

> 待实施。倾向方案 A（纯前端兜底，改动集中、覆盖历史 + 实时两条通道）。

**方案 A（推荐）：前端把压缩锚点解析成「可见消息 id」再匹配，并对齐 `mergedSourceIds` 兜底**

1. `mapApiMessagesToChat`（`chatMessage.ts:537`）在把 TOOL 行合并进 assistant 工具卡时，顺便记录 `toolMsgId → 所属 assistant 消息` 的关系，例如给该 assistant `ChatMessage` 增加可选字段 `absorbedToolMsgIds?: string[]`（与既有 `mergedSourceIds?: string[]` 同型，见 `desktop/src/types/chat.ts:136`）。
2. `mergeAdjacentToolMessages`（`useMessageRounds.ts:39-79`）在折叠时，把被折叠消息的 `absorbedToolMsgIds` 一并上卷到存活消息（与 `mergedSourceIds` 的处理保持一致）。
3. `ChatRoundList` 的 `markersAfter` / `markersInMessages` 改为按「可见消息的身份集合」匹配：`[message.id, ...message.mergedSourceIds, ...message.absorbedToolMsgIds]` 是否包含 `boundaryMsgId`（参照 `notesForMessage` 已有的 `mergedSourceIds` 写法，`ChatRoundList.vue:381-386`）。
4. `preservedIds`（`ChatRoundList.vue:344-352`）把压缩锚点解析后的**可见消息 id** 也纳入保护，避免锚点消息又被相邻工具轮吸收导致移位（当前只放了 `boundaryMsgId` 原始 id，对 TOOL 行无效）。
5. 回归用例：
   - 「边界是 TOOL 行」→ 分隔线渲染到所属 assistant 执行段之后；
   - 「边界 assistant 消息被折叠」→ 通过 `mergedSourceIds` 仍能渲染；
   - 「边界 USER 消息」→ 维持现有行为。

**方案 B（备选）：后端额外下发「可见锚点」字段**

- 在 `CompactionEventVO` 增加 `anchorMsgId`：后端在 `mid_loop` 边界为 TOOL 行时，先解析出声明该工具调用的 assistant 消息 id 再下发（`session-vo.ts:655-671` / `161-165`）。
- 缺点：后端并不感知前端 `mergeAdjacentToolMessages` 的折叠结果，前端仍须按 `mergedSourceIds` 兜底匹配，本质上仍要改前端渲染层；且新增接口字段、牵动面更大，故不如方案 A 直接。

## 8. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 压缩事件落库（boundary = 本批最后一条消息 id） | `backend-ts/src/harness/core/session-compaction-orchestrator.ts:133-142` |
| `boundary_msg_id` 注释为「标记锚点」 | `backend-ts/db/migration/V071__session_compaction_event.sql:8` |
| 事件查询（按 boundary 升序） | `backend-ts/src/session/session-compaction.repository.ts:96` |
| 事件 VO（`boundaryMsgId` 透传） | `backend-ts/src/session/session-vo.ts:161-165`、`:655-671` |
| 首屏 `/messages` 下发 compactionEvents | `backend-ts/src/session/session.routes.ts:775` |
| `/fork-preview` 下发 compactionEvents | `backend-ts/src/session/session.routes.ts:853-855` |
| TOOL 行合并丢弃（根因主点） | `desktop/src/utils/chatMessage.ts:537`（`mapApiMessagesToChat`）、`:545-571`（tool 分支 `continue`） |
| compactionEvents 映射 | `desktop/src/utils/chatMessage.ts:520-534`（`mapCompactionEvents`） |
| 消息映射入口 | `desktop/src/utils/chatMessage.ts:471`（`mapMessagesWithFileChanges`） |
| marker 精确匹配（根因） | `desktop/src/components/chat/ChatRoundList.vue:368-372`（`markersAfter`）、`:387-390`（`markersInMessages`） |
| `preservedIds`（锚点保护） | `desktop/src/components/chat/ChatRoundList.vue:344-352` |
| 正确的 `mergedSourceIds` 兜底范式（可参照） | `desktop/src/components/chat/ChatRoundList.vue:381-386`（`notesForMessage`） |
| marker 模板挂载点 | `desktop/src/components/chat/ChatRoundList.vue:20/59/74/103/137/158/181/204/245` |
| 相邻工具轮折叠、`mergedSourceIds` 赋值 | `desktop/src/composables/useMessageRounds.ts:39-79`（`:72`） |
| 实时通道 `compaction_marker` | `desktop/src/composables/useStreamWS.ts:1531-1537` |
| `ChatMessage` / `CompactionEvent` 类型 | `desktop/src/types/chat.ts:103`、`:136`（`mergedSourceIds`）、`:171-175`（`CompactionEvent.boundaryMsgId`） |
| 分隔线 UI（文案） | `desktop/src/components/chat/CompactionMarker.vue` |

