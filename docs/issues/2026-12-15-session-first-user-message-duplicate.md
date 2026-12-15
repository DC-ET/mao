# 【前端】切换会话后，会话首条用户消息在时间线末尾重复渲染

> 发现时间：2026-12-15 17:55
> 现象载体：桌面端 / Web / 安卓共用聊天 UI（`desktop/`）；现场为飞书入站会话 `#4204`
> 严重程度：中（视觉错乱、容易被误解为"最后又发了一句"，但不丢消息、不写坏数据）
> 当前状态：根因已定位，**未修复**（待确认改法）
> 现场截图：https://ai-agent-mao.obs.cn-east-3.myhuaweicloud.com/uploads/2/1797328648842_image.png

---

## 1. 现象

从任务列表切进一个已有会话，消息流的**最末尾**多出一条右对齐的用户气泡，内容是该会话的**第 1 条用户消息**（截图：`17:18 你看下这个会话：4192是不是触发了什么Redis的请求…`）。此时该会话最后一轮回复（"要按这个顺序先做灰度那 3 个用户吗？"）已经渲染完毕，气泡挂在它下面，像是刚刚又发了一条提问。

- 页面刷新后消失，非必现。
- 服务端数据正常：`message` 表里这条消息只有一行（`id=1584512`），会话 8 条 USER 行，每轮一条。
- 只有"掉出首屏分页窗口"的那一轮会被重复；本例只有第 1 轮。

## 2. 复现条件

要同时满足三条（所以偶现）：

1. 该消息**不是本端输入的**——飞书 / 钉钉入站。这两条通道的 `user_message_saved` 广播**不带真实 `messageId`**（桌面端发送 `messageId: saved.id`、微信 `saved.id`，都不受影响），前端只能按内容"回显"并生成一个本地 id `msg_<ts>_user` 的用户消息。
2. 这条消息落进缓存时，本端**没有打开**这个会话（WS 广播不按订阅过滤，非活跃会话的缓存照样被写入本地副本）。
3. 之后第一次打开该会话时，这一轮已经**掉出"最新 5 轮"分页窗口**（会话已有 ≥6 轮）。

如果中途在该轮还在窗口内时打开过会话，本地副本会被 REST 版本按内容去重替换掉，就不会复现。

手工复现：让某个飞书群会话连续来回 6 轮以上、期间不打开桌面端该会话，最后从任务列表切进去 → 首条提问出现在末尾；刷新即消失。

## 3. 根因

**`applyFetchedMessages` 的尾部合并规则假设"本地缓存与本次 REST 分页有交集"。当两者完全没有交集时，缓存里所有非 assistant 消息都会被当成"比窗口更新"追加到 REST 结果之后。**

链路：

1. 后端入站广播 `user_message_saved` 时 `messageId: null`（`backend-ts/src/feishu/agent-inbound-handler.ts:1244`，`messageId: null` 在 `:1248`；钉钉同款 `backend-ts/src/dingtalk/agent-inbound-handler.ts:813/817`）。真实 id 不回传，前端拿不到。
2. 前端 `user_message_saved` 分支：本地没有可匹配的乐观消息 → 走"远端回显"，`addUserMessage(sid, { id: 'msg_<ts>_user', ... })`（`desktop/src/composables/useStreamWS.ts:1622`，落库在 `:1661`，随后 `:1668` 建流式占位气泡）。WS 广播是该用户全部连接（`backend-ts/src/session/ws/streaming-ws-registry.ts` 的 `send → enqueue(..., 'ALL')`），所以**没打开的会话也会攒下这份本地副本**。
3. 切进会话 → `fetchMessages()` 拉最新 5 轮（`desktop/src/composables/useChat.ts:258`，`roundLimit: 5`）→ `applyFetchedMessages()`（`desktop/src/stores/session/messages.ts:485`）。
4. 分页口径：后端取"最近 N 条 USER 消息"作为页起点（`backend-ts/src/session/session.service.ts:1456-1459` + `session.repository.ts:1204` `selectUserStarts` `ORDER BY id DESC LIMIT ?`）。所以第 1 轮不在响应里。
5. 合并时：
   - `newlyFetchedUsers` 只包含**本页**的用户消息；`isOptimisticEchoOf` 按内容比对，第 2~N 轮的本地副本能匹配上被丢弃（`messages.ts:1288`）。
   - 第 1 轮的本地副本匹配不到任何本页消息 → 不满足 `isReplacedOptimisticUser` → 命中尾部规则 `message.role !== 'assistant'` → `tail.unshift(message)`（`messages.ts:510-527`，关键判定在 `:523`）。
   - `firstFetchedIndex === -1`（本页 id 与本地 id 无交集），`earlier` 也为空 → 最终 `merged = [...fetched, ...tail]`，第 1 轮的用户副本被放到**末尾**。
6. 渲染：`useMessageRounds` 按 user 消息切轮（`desktop/src/composables/useMessageRounds.ts:206-222`），末尾多出一个"只有提问、没有回复"的轮次 → `ChatRoundList.vue:3` 照常渲染该轮的用户气泡。

## 4. 证据

### 4.1 服务端数据无重复（只读核对）

```sql
-- 口令取 /root/.mao-db-credentials（见 docs/agents/mao-db-access.md，勿明文）
select id, role, created_at from message where session_id = 4204 and role = 'USER' order by id;
-- 8 行，首条 1584512 / 2026-12-15 17:18:58，只出现一次；后续 17:33 / 17:43 / 17:46 / 17:50 / 17:52 / 17:59 / 18:02
```

消息正文都是 `【用户消息】\n杨佳毅：…` 形态（飞书群入站包装），即会话内所有提问均来自 IM 入站，全部命中"`messageId` 为空"的广播路径。

### 4.2 store 级确定性复现（当前代码）

```ts
// 缓存 = 首轮本地副本 + 第二轮本地副本（模拟入站回显，未打开会话时写入）
store.setMessages('4204', [
  { id: 'msg_1_user', role: 'user', content: '【用户消息】\n杨佳毅：首条问题', createdAt: '2026-12-15 17:18:58' },
  { id: 'msg_1_assistant', role: 'assistant', content: '首条回复', createdAt: '2026-12-15 17:19:20' },
  { id: 'msg_2_user', role: 'user', content: '【用户消息】\n杨佳毅：第二轮', createdAt: '2026-12-15 17:33:31' },
])
// REST 只返回最新 N 轮（此处以"第二轮起"模拟窗口外只剩首轮）
store.applyFetchedMessages('4204', [
  { id: '12', role: 'user', content: '【用户消息】\n杨佳毅：第二轮', createdAt: '2026-12-15 17:33:31' },
  { id: '13', role: 'assistant', content: '第二轮回复', createdAt: '2026-12-15 17:34:00' },
])
// 实际结果（当前 main）：['12:user', '13:assistant', 'msg_1_user:user']  ← 首条提问被追加到末尾
```

### 4.3 与现象吻合的时间线

17:55 截图时该会话已有 6 轮，最新 5 轮 = 17:33 / 17:43 / 17:46 / 17:50 / 17:52，17:18 的第一轮恰好被挤出窗口 —— 于是"被顶到末尾的正好是我这个会话的第 1 条用户消息"。刷新会重建 `sessionMessages`（Pinia 内存 Map，无本地持久化），副本不复存在，所以一刷就好。

## 5. 修复建议

### 方案 A（最小改动，建议先上）：尾部规则加"窗口外"边界

在 `applyFetchedMessages` 里，本地**乐观用户消息**若早于 REST 返回的最后一条消息，说明它已落库、只是不在本页，应直接丢弃（向上翻页会正常加载），不能当"比窗口更新"追加到尾部。

```ts
const newestFetchedAt = messages.length > 0 ? parseDateTime(messages[messages.length - 1].createdAt) : null
// ...
const isOlderThanFetchedWindow = message.role === 'user'
  && isOptimisticUserId(String(message.id))
  && newestFetchedAt != null
  && (parseDateTime(message.createdAt)?.getTime() ?? Number.POSITIVE_INFINITY) < newestFetchedAt.getTime()
if (!isReplacedOptimisticUser && !isOlderThanFetchedWindow && (/* 原条件 */)) tail.unshift(message)
```

要点：
- `createdAt` 缺失/不可解析时保持现行为（不误删）。
- 只作用于乐观 id（`msg_` / `side_user_` / `subagent-user-`），不碰真实 id 的历史消息。
- 中断中的 assistant 气泡保留逻辑不变（那是服务端永不落库的唯一副本）。

回归用例（`desktop/src/stores/session.test.ts` 现有 `applyFetchedMessages` 用例组内追加）：缓存含"窗口外本地副本"→ 期望 `['12','13']`；当前会得到 `['12','13','msg_1_user']`。

### 方案 B（根治，改动面较大）：入站广播带上真实 messageId

`echoUserMessageSaved` 目前只回传正文（`app-feishu-handler.ts:199` 的 `saveUserMessage` 返回 `void`）。若把该端口改为返回 `savedMessage.id` 并写进 `messageId`，前端回显就会带真实 id 落缓存（`addUserMessage` 按 id 去重、REST 重拉时 `fetchedIds` 命中原位替换），不再产生孤儿副本。代价：`AgentFeishuInboundHandlerOptions.saveUserMessage` 与钉钉同款端口/实现及相关 spec 同步改。

建议先落 A（前端一处 + 用例，当天可验证），B 作为后续收敛。

## 6. 影响与风险

- 用户会把重复气泡误读成"刚发出去的新问题"，尤其在长会话里；不丢消息、不影响执行。
- 同类风险不限于首条：任何"落库后掉出分页窗口、且缓存里仍留着本地副本"的轮次都会以同样方式出现在末尾。
- 固定方式验证仍未做：现场 DOM/缓存未留存（刷新即恢复）。下一例可在 `applyFetchedMessages` 尾部临时打印 `tail` 的 id 列表确认（仅本地调试，勿提交）。

## 7. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 入站广播（无 id） | `backend-ts/src/feishu/agent-inbound-handler.ts:1244`；`backend-ts/src/dingtalk/agent-inbound-handler.ts:813` |
| 前端远端回显 | `desktop/src/composables/useStreamWS.ts:1622`（`:1661` `addUserMessage`） |
| 拉历史（窗口 5 轮） | `desktop/src/composables/useChat.ts:258` |
| 合并逻辑（缺陷点） | `desktop/src/stores/session/messages.ts:485`，尾部规则 `:510-527` |
| 内容去重 | `desktop/src/stores/session/messages.ts:1288`（`isOptimisticEchoOf`）、`:1277`（乐观 id 前缀） |
| 分页口径 | `backend-ts/src/session/session.service.ts:1456`、`session.repository.ts:1204` |
| 轮次切分/渲染 | `desktop/src/composables/useMessageRounds.ts:206`、`desktop/src/components/chat/ChatRoundList.vue:3` |
