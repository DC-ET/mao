# 会话切换提速与快速连点竞态防护技术方案

- 日期：2026-12-29 · 状态：设计（已评审修订，评审结论与修正点见 §10）
- 评审基线：2026-12-29 14:12 工作区 HEAD `main@5248584d`（切换链代码与 `6ba79b8` 一致，本文行号已按该版本复核）。
- 背景：任务列表点会话切换，界面要等 `PUT read`（仅未读）→ `GET /sessions/:id` → `GET /sessions/:id/messages` 三个**串行**请求全部返回才切过去（左栏高亮、中间内容都读 `activeSessionId`，详情返回前没有任何界面反馈）。线上各接口尾延迟在高峰时段能到 0.5~1.5s，叠起来就是「有时候卡 2 秒」。同时，切会话时前端会并发打十几条附属接口，其中 `workspace-git-repos` 今天 p90 2.4s、`GET /sessions/:id` 同一秒被拉 3 次。
- 关联代码（行号对应 `main@6ba79b8`，2026-12-29 13:31 拉取，已在 `5248584d` 复核；线上运行 `1d1c1fb2`（12-25 部署），切换链两版一致）：
  - `desktop/src/components/task/TaskIndexPanel.vue:2436` `selectSession`（`:2451` `await markAsRead`、`:2455` `router.push`）
  - `desktop/src/views/task/TaskView.vue:2077` `watch(getRouteWatchState)` → `:1657` `loadSession` → `:1667` `api.get('/sessions/'+sid)` → `:1714` `setActiveSession`；`:1721` `agentStore.fetchAgent`；`:1762` 起 `restoreSessionTabs`
  - `desktop/src/components/chat/ChatPanel.vue:559` `restoreForActiveSession`、`:583` `watch(activeSessionId)`、`:452` `historyLoading`
  - `desktop/src/composables/useChat.ts:1034` `restoreSession`、`:1052` `runRestoreSession`、`:1135` `await fetchMessages`、`:256` `fetchMessages`
  - `desktop/src/stores/session/list.ts:726` `fetchSession`、`:977` `setActiveSession`、`:1159` `updateSessionFromSnapshot`、`:1334` `markAsRead`
  - `desktop/src/stores/session/sideTask.ts:22` `refreshSideTasks`
  - `desktop/src/composables/useStreamWS.ts:1556`（`session_status` → 活跃会话 markAsRead）、`:1975-1987`（`session_tree_status` → `fetchSession` + `refreshSideTasks`）
  - `desktop/src/stores/session/messages.ts:590` `applyFetchedMessages`、`:753` `clearMessagePageState`、`:767` `historyAnchorEpochOf`
- 数据依据：`/data/mao/backend-ts/logs/backend-ts-9080.log` 的 `responseTime`（4 天窗口 + 今天 09:00–13:35）、`/var/log/nginx/access.log*` 响应体大小、`/data/mysql/slow.log`。

## 0. 结论与拟定决策

本期只改 desktop 前端，做两件事：**① 打断点击到内容切换的串行等待**（点击即乐观提交 + detail/messages 并行 + `markAsRead` 不阻塞 + 切换瞬间请求去重）；**② 把「快速连点不串数据」的不变量写死并补齐现有守卫缺口**（当前态写点必须过「代次 + 目标 sid」双校验；按 sid 的缓存随便写；同 sid 并发 latest-wins）。

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 范围 | 只改 desktop：`TaskIndexPanel.vue`、`TaskView.vue`、`stores/session/list.ts`、`stores/session/sideTask.ts`、`composables/useChat.ts`、`utils/sessionPreview.ts`（新增纯函数，§6.1）+ 单测。不改后端、DB、WS 协议；不做列表虚拟滚动与消息渲染优化。 |
| D2 | 事实源 | 用户意图 = 路由 `/tasks/:sessionId`（`sessionIdParam`）。`sessionStore.activeSessionId` = 已提交的当前会话，只允许由「路由目标 + 当前代次」改写；任何迟到响应不得改写它（现有删除/失效场景除外）。 |
| D3 | 乐观提交（预提交） | `loadSession(sid)` 开头同步执行 `previewSession(sid)`：需同时满足 `sid !== activeSessionId`（同会话重试不预填）、列表实体存在、`sessionType` 非子会话、身份字段 `executionMode / agentId / permissionLevel` 齐全；用同一实体**先写齐 refs 再** `setActiveSession(sid)`（字段：`agentId / executionMode / permissionLevel / projectKey / workspace / currentPhase`，六字段整组覆盖，缺失的身份字段直接放弃预提交而不是保留旧会话值）。条件不满足则跳过、走现状（等 detail）。 |
| D4 | 对账 | detail 返回后仍按现有逻辑 `updateSessionFromSnapshot` + 覆盖 refs（以 detail 为准）；沿用 `loadGeneration` 守卫丢弃过期响应。detail 的 workspace 与预填不同则覆盖（触发 provider 重建，与现状一致）。 |
| D5 | markAsRead | `selectSession` 去掉 `await`（改 `void`），不再挡 `router.push`；本地未读仍在 API 成功后清除（服务端权威口径不变）；`loadSession` 的 `if (data.unread) void markAsRead(sid)` 保留作兜底，但兜底条件改为「合并后的快照仍为未读」——并发读下 detail 可能带回旧 `unread: true`，本地实体已是 `unread === false` 时不得写回 true、也不再补发 read（见 D14、§3.3）。 |
| D6 | 请求去重 | 按 sid 的 in-flight 复用：`fetchSessionDetail`（`loadSession` 与 WS 触发的 `fetchSession` 共用）、`refreshSideTasks`（in-flight + dirty 补取一次）、`markAsRead`。 |
| D7 | 当前态守卫 | 凡写「当前态」（refs、`activeSessionId`、`loadError`、`lastViewedSession`、tabs/panes 恢复、useChat 的 `sessionId/sending/sendingSessionId/订阅`）的异步回调，必须满足「代次未变 && sid === 当前目标」。补齐缺口：loadSession catch、`lastViewedSession`、`restoreSession` 入口、`restoreSessionTabs` 的 `loadGeneration` 参数是值拷贝（见 §1.4）。 |
| D8 | 按 sid 缓存 | `messages / fileChanges / compactionEvents / progressNotes / todos / queue / sideTasks / subagents` 等按 sid 存放：迟到旧响应**可以写自己 sid 的缓存**，但不得触发任何当前态写入；同一 sid 的并发 `fetchMessages` 用 per-sid 序号 latest-wins。 |
| D9 | 失败语义 | 当前代次的 detail 失败：`loadError=true`，`activeSessionId` 保持目标 sid（已是）；**过期代次的失败静默丢弃**，不动 `loadError` / `activeSessionId`。 |
| D10 | 子会话 / 重定向 | 子会话（`SIDE_TASK` / `SUBAGENT`）不参与乐观提交；等 detail 后走现有 `resolveSessionOpenTarget` → `router.replace(root)`。 |
| D11 | 切换期发送 | `switchingSession` 语义不变（乐观提交后 ChatPanel watcher 立即进入 restore → true；restore 完 → false）；发送入口 `requireCurrentSession` 照旧拦截「会话正在切换」。 |
| D12 | 不做 | 不做「保留旧会话内容直到新消息到达」的视觉过渡；不改 `historyLoading` 文案与骨架样式细节；不改边路/子代理 Tab 还原策略；不做后端接口改动；不加功能开关（回滚走 revert）。 |
| D13 | 二期（本次不做） | 切会话附属重请求按需化/延后（`workspace-git-repos/status`、`scheduled-tasks`、`signal-watchers`、`browser-live/replays`）；后端 `GET /sessions/:id` / `/messages` 查询并行化、MySQL 慢写治理。 |
| D14 | 并行读一致性 | 点击触发的 `PUT /sessions/:id/read` 与 `GET /sessions/:id` 并行后，detail 快照可能早于 read 提交而带旧 `unread: true`：`loadSession` 合并快照时以本地实体 `unread === false` 为准（强制 `snapshot.unread = false`），且不再补发 `PUT read`；本地仍为未读时才走兜底 `markAsRead`（in-flight 去重吸收并发）。`fetchSession` 现有 `unread: local?.unread ?? data.unread` 已是同口径。 |

## 1. 现状与问题

### 1.1 当前切换链路（时序）

1. 点击列表行 → `TaskSidebarSessionRow.onRowClick` → `TaskIndexPanel.selectSession`（`TaskIndexPanel.vue:2436`）：
   - 若 `session.unread`：`await sessionStore.markAsRead(id)` → `PUT /api/v1/sessions/:id/read`（`:2451`，**阻塞导航**）；
   - `router.push('/tasks/' + id)`（`:2455`）。
2. 路由变化 → `TaskView.vue:2077` 的 `watch(getRouteWatchState)` → `loadSession(sid)`（`:1657`）：
   - `await GET /api/v1/sessions/:id`（`:1667`）；
   - 返回后才 `updateSessionFromSnapshot` + 写 `agentId / executionMode / currentPhase / projectKey / permissionLevel / workspace` refs + `setActiveSession(sid)`（`:1714`）；
   - 之后 `await agentStore.fetchAgent(...)`、`refreshSideTasks`、`/subagents` 等恢复链（`:1721 / :1773 / :1796`）。
3. `activeSessionId` 变化 → `ChatPanel.vue:583` → `restoreForActiveSession`（`:559`）→ `useChat.restoreSession`（`:1034`）→ `runRestoreSession`（`:1052`）：
   - `await connect()` → subscribe → `await fetchMessages()`（`:1135`）→ `GET /api/v1/sessions/:id/messages?roundLimit=5&fileChangeMode=summary`（`:256`）；
   - 期间 `switchingSession=true`，`historyLoading`（`ChatPanel.vue:452`）显示「正在加载历史对话…」。
4. 同时 Git/自动化/回放等面板各发一轮附属请求（同一秒日志里可数到 11 条，其中 `GET /sessions/:id` 重复 3 次、`side-tasks` 2 次）。

**关键点**：左侧高亮与中间内容都读 `activeSessionId`，而它要等 `GET /sessions/:id` 返回才设置 —— 点击后在 detail 返回前界面完全没反应（URL 已变）。`ChatPanel` 的 `fetchMessages` 又要等 `activeSessionId` 变了才开始 → detail 与 messages 是**串行**的。

### 1.2 线上耗时（近 4 天 / 今天 09:00–13:35，backend-ts-9080 日志 responseTime）

| 接口 | p50 | p90 | p99 | max |
|---|---|---|---|---|
| `GET /sessions/:id` | 7.9ms | 614ms | 949ms | 1375ms |
| `GET /sessions/:id/messages` | 45ms | 533ms | 1108ms | 1236ms |
| `PUT /sessions/:id/read` | 17ms | 532ms | 712ms | 712ms |
| `side-tasks` | 8ms | 392ms | 784ms | 1105ms |
| `workspace-git-repos` | 138ms | 2415ms | 3195ms | 3668ms |
| `workspace-git-status` | 232ms | 353ms | 1905ms | 2218ms |
| `agent detail` | 5.5ms | 304ms | 804ms | 1016ms |

- 近 4 天汇总口径相近：detail p90 224ms / p99 948ms / max 1728ms；messages p90 560ms / p99 1200ms / max 1932ms；read p90 507ms / p99 853ms。
- 12-28 09:34:23~26 一次典型抖动：未读 4812 的 `PUT read` 1424ms（24.251→25.675），返回后 26.010 才发 `GET /sessions/4812`；并行的 `/sessions/4828/messages` 1932ms、`/agents/5` 1971ms 同在 25.673 返回；`workspace-git-repos` 2455/2649ms、`browser-live/replays` 2389ms 同在 26.0~26.1 返回 —— 一整个批次被卡 ~2s 后一起回（服务端高峰期排队），不是单个接口。
- 结论：普通时段三跳合计 ~70ms 无感；碰上 `p90~p99` 就 1.3~2.5s。触发条件 = 未读（多一跳 read）+ 后端繁忙 + 目标会话较大。

### 1.3 现有竞态防护盘点

| 守卫 | 位置 | 保护范围 |
|---|---|---|
| `loadGeneration` | `TaskView.vue:1655` | `loadSession` detail 返回后的 apply（`if (gen !== loadGeneration) return`）；`initialLoading` 收尾 |
| `restoreGeneration` | `useChat.ts:1034/1052` | `restoreSession` 的 connect / subscribe / fetchMessages / 发送态（`generation !== restoreGeneration \|\| sessionId.value !== sessionIdVal`） |
| 按 sid 存储 | `stores/session/messages.ts` 等 | 消息/文件变更/待办/队列/边路/子代理都按 sid 存，迟到响应写自己的桶 |
| `historyAnchorEpoch` | `messages.ts:767` | 历史锚定后拒写 |
| `requireCurrentSession` | `useChat.ts` | 发送入口拦截「会话正在切换 / 已切换」 |
| `useGitRepos.requestSeq` / `useSessionAutomation` 代次 | 各 composable | 附属请求丢老响应 |
| `fetchSessionsSeq` / `standardListEpoch` | `list.ts` | 列表刷新与分页竞态 |

### 1.4 现存缺口（本次必须补，都是快速连点会踩的）

1. **`loadSession` 的 catch 没有 gen 校验**（`:1737-1741`）：过期请求失败会 `loadError.value = true` 并 `sessionStore.setActiveSession(sid)` —— 把当前会话拉回旧会话、并给新会话弹「会话加载失败」覆盖层。
2. **`lastViewedSession` 写在 `await agentStore.fetchAgent()` 之后、无 gen 校验**（`:1721-1732`）：慢的旧会话会覆盖「上次查看会话」（影响新建态预填 / 回落）。
3. **`restoreSessionTabs` 的 `loadGeneration` 参数是值拷贝**（`:1751` 调用 `restoreSessionTabs(sid, gen, loadGeneration, persistedActive)` + `:1762-1768` 签名）：函数内所有 `if (gen !== loadGeneration) return` 比的是**发起时的旧值**。在 `await refreshSideTasks(sid)` / `await api.get('/subagents')` 期间用户切走（`loadGeneration` 已 +1），这里仍然判等 → 继续执行 `restoreSideTaskTabs` / `restoreActiveTab` / `applyPersistedPanes(sid)`，把旧会话的 Tab / 分屏还原到新会话上。
4. **树信号回执放大**：`PUT read` → 服务端 `session_tree_status` 广播 → `useStreamWS.ts:1986-1987` 若 `treeRunning === false` 又发 `fetchSession` + `refreshSideTasks`，与 `loadSession` 重复（实测同一秒 `GET /sessions/1059` 3 次、`side-tasks` 2 次）。
5. **`selectSession` 的 `await markAsRead` 在 `router.push` 之前**（`:2451`）：未读会话白白把一跳（p90 532ms）加进导航关键路径。

## 2. 目标与非目标

### 2.1 做什么

1. **点击即反馈**：乐观提交后侧栏高亮、中间区（已缓存消息或加载态）立即切到目标会话，不等 detail。
2. **并行化**：`GET /sessions/:id` 与 `GET /sessions/:id/messages` 并行发出（乐观提交让 ChatPanel 立即 restore），去掉一次串行等待。
3. **`markAsRead` 不阻塞**：移出导航关键路径，请求仍在后台发。
4. **请求去重**：切换瞬间重复的 detail / side-tasks / read 只发一次。
5. **快速连点不串数据**：任何乱序、迟到、失败的响应都不改写当前态；补齐 §1.4 的五处缺口。

### 2.2 明确不做

- 不做「保留旧会话内容、等新消息到了再换」的视觉过渡（会掩盖切错/串数据的信号，且与乐观提交冲突）。
- 不改 `historyLoading` 文案、不改骨架样式细节、不做消息列表虚拟化。
- 不改边路任务 / 子代理 Tab 的还原口径（只修 §1.4-3 的守卫失效）。
- 不改后端接口、DB、WS 协议；不加功能开关。
- 不做二期事项（D13，见 §9）。

## 3. 方案设计

### 3.1 状态模型与不变量

- **目标会话 `targetSid`**：`sessionIdParam`（路由 `/tasks/:sessionId`），唯一事实源。
- **已提交会话 `activeSessionId`**：store 里的当前会话；只有「路由变化 + 当前代次」能改它（`previewSession` 或 detail 对账）。
- **代次**：TaskView 的 `loadGeneration`（每次 `loadSession` 开头 `++`）；useChat 的 `restoreGeneration`（每次 `restoreSession` 开头 `++`）。
- **不变量**：
  - **I1 · 当前态守卫**：凡写「当前态」的异步回调，执行前必须满足「代次未变 && sid === 当前目标」。当前态 = TaskView 的一组 refs（`agentId / executionMode / currentPhase / projectKey / permissionLevel / workspace`）、`activeSessionId`、`loadError`、`lastViewedSession`、边路/子代理 Tab 与 Pane 恢复、useChat 的 `sessionId / sending / sendingSessionId / startedAt / WS 订阅`。
  - **I2 · 按 sid 缓存随便写**：`messages / fileChanges / compactionEvents / progressNotes / todos / queue / sideTasks / subagents / unread` 等按 sid 存放的数据，迟到的旧响应只写自己 sid 的桶，不碰当前态。
  - **I3 · 同 sid latest-wins**：同一 sid 的同类请求，后发起的覆盖先发起的（per-sid seq），或复用 in-flight 不再发第二条。

### 3.2 点击入口：`selectSession` 去掉阻塞

`TaskIndexPanel.vue:2451`：

```ts
// 现在：未读会话要等一次 PUT 往返才导航
if (session.unread) { await sessionStore.markAsRead(session.id) }
router.push(`/tasks/${session.id}`)

// 之后：后台发，导航不等
if (session.unread) { void sessionStore.markAsRead(session.id) }
router.push(`/tasks/${session.id}`)
```

- 本地未读仍在 API 成功后清除（`list.ts:1334` 口径不变），失败由下次 `fetchSessions` 同步；`loadSession` 里的 `if (snapshot.unread) void markAsRead(sid)` 保留兜底（本地已读优先，见 §3.3 D14）。
- 连点当前会话：路由未变不触发 `watch`，无新请求。

### 3.3 TaskView：乐观提交 + 对账

**`previewSession(sid)`（新增，同步）**

```ts
function previewSession(sid: string): boolean {
  if (sid === sessionStore.activeSessionId) return false     // 同会话重试 / 重复进入：不预填（避免用列表实体回写 detail 已确认字段）
  const entity = sessionStore.getSessionEntity(sid)
  if (!entity) return false                       // 深链/通知跳转/过滤旁路命中：主实体表还没有 → 退回现状
  if (isChildSessionType(entity.sessionType)) return false   // 子会话不预提交
  if (!entity.executionMode || !entity.agentId || !entity.permissionLevel) return false
  // 身份字段不全 → 不预提交（不能按字段逐个 if 写入，否则会把旧会话的 permissionLevel 带过来）
  // 顺序：先写齐 refs，再 setActiveSession（ChatPanel watcher 要读到正确的 workspace/executionMode）
  agentId.value = String(entity.agentId)
  executionMode.value = entity.executionMode
  permissionLevel.value = entity.permissionLevel
  projectKey.value = entity.projectKey || ''
  workspace.value = entity.workspace || ''
  currentPhase.value = sessionStore.getSessionPhase(sid) ?? (entity.phase as TaskPhase) ?? 'IDLE'
  sessionStore.setActiveSession(sid)
  return true
}
```

- 所有字段取自**同一个** `Session` 实体：列表（`GET /v1/sessions/groups`，`session.routes.ts:576`）与详情（`GET /v1/sessions/:id`，`session.routes.ts:793`）都走 `enrichSessions → toSessionVO`（`session-vo.ts:320`），含 `executionMode / workspace / permissionLevel / projectKey / agentId / phase / modelId / sessionType`，同构且都有 `sessionType`，不会重现 2026-08「新 sessionId 配旧 workspace provider」的混搭；实体可能短暂过期（<1 个 RTT），detail 返回即覆盖。
- 六字段整组覆盖：`workspace / projectKey` 为空也写空串；`permissionLevel` 等身份字段缺失时整次放弃预提交，**不得**退回「有就写、没有保留旧值」——那会把上一个会话的权限级别混到新会话上。
- `currentPhase` 取 `sessionStore.getSessionPhase(sid)`（WS 实时相位水位优先）→ 实体 phase → `IDLE`，与 `updateSessionFromSnapshot` 的 livePhase 优先口径一致。
- 仅当 `sid !== sessionStore.activeSessionId` 时预提交：同一会话的重试（`retryLoadSession`）/ 重复进入不重复预填，避免用列表实体回写 detail 已确认的字段；`retryLoadSession` 时 refs 保留上一轮已写入值，detail 返回仍会覆盖。
- 实体缺失或字段不全（深链、刷新首屏前、通知跳转未进列表、搜索/过滤旁路表命中但主实体表没有）→ 不预提交，走现状（等 detail 才 `setActiveSession`），不影响正确性。
- 列表实体 `sessionType` 与详情同源（`toSessionVO` 固定回填 `NORMAL`），正常路径不存在「列表 NORMAL、详情 SIDE_TASK」的错判窗口。

**`loadSession(sid)` 改造点**

```ts
async function loadSession(sid: string) {
  const gen = ++loadGeneration
  ...（原有重置：newTaskAgentId / indexError / loadError / loadErrorDismissed）
  const phaseAtRequest = sessionStore.getSessionEntity(sid)?.phase
  previewSession(sid)                                   // ★ 新增：同步乐观提交（条件不满足 no-op）

  try {
    const data = await sessionStore.fetchSessionDetail(sid)   // ★ 走 in-flight 去重（§3.5）
    if (gen !== loadGeneration) return                  // 已有
    if (data) {
      ...（子会话解析 / title 保留）
      // ★ 并行读一致性（D14）：本地点开时已 markAsRead 成功清过未读，旧 detail 快照不得把 unread 写回 true
      const localUnread = sessionStore.getSessionEntity(sid)?.unread
      const snapshot = localUnread === false ? { ...data, unread: false } : data
      const effectivePhase = sessionStore.updateSessionFromSnapshot(sid, snapshot, phaseAtRequest)
      sessionStore.ensureSessionInStandardProjection(sid)
      ...（写 refs / setActiveSession）
      if (snapshot.unread) void sessionStore.markAsRead(sid)   // ★ 兜底只在快照仍未读时触发
      await agentStore.fetchAgent(normalizedAgentId).catch(() => null)
      if (gen !== loadGeneration) return                // ★ 新增
      lastViewedSession.value = { ... }
    } else {
      sessionStore.setActiveSession(sid)
    }
  } catch {
    if (gen !== loadGeneration) return                  // ★ 新增：过期失败静默丢弃
    loadError.value = true
    sessionStore.setActiveSession(sid)                  // 当前代次失败才处理（与现状一致）
  }

  ... // 还原链
  await restoreSessionTabs(sid, gen, persistedActive)   // ★ 去掉值拷贝的 loadGeneration 参数（§1.4-3）
}
```

- **未读竞态（D14）**：`selectSession` 不再等 `markAsRead`，`PUT read` 与 detail 并行。若 detail 读到 read 提交前的快照（`unread: true`）且晚于 PUT 成功返回，原逻辑会先 `updateSessionFromSnapshot` 把 `unread=true` 写回实体（圆点闪回）、再 `if (data.unread) markAsRead` 在 in-flight 已清空后再发第二条 PUT。改为：合并前取本地实体 `unread`，本地已明确为 `false` 时快照强制 `unread: false`，兜底 `markAsRead` 以 `snapshot.unread` 为准；本地仍为 `true` 时明细确认未读 → 兜底调用与点击发出的 PUT 由 in-flight 去重合并（若点击 PUT 已失败，则这次兜底相当于重试一次，符合预期）。`fetchSession` 现有 `normalizeSession({ ...data, unread: local?.unread ?? data.unread })`（`list.ts:731`）已是同一口径。
- `restoreSessionTabs`：删掉第三个参数，函数内所有 `if (gen !== loadGeneration) return` 直接读外层 `let loadGeneration`（setup 闭包取当前值，不是发起时拷贝）。其余步骤与顺序不变。
- detail 的 `workspace`/`executionMode` 等与预填不同 → 覆盖 refs（provider 重建，与现状一致）。
- 子会话分支（`isChildSessionType(data.sessionType)`）→ `resolveSessionOpenTarget` → `router.replace(root)` 现状不变；因为 preview 已跳过子会话，不存在先提交子会话再跳转的窗口。

### 3.4 ChatPanel / useChat restore 链路

- `watch(activeSessionId)` → `restoreForActiveSession`（`ChatPanel.vue:559`）不变：乐观提交会让它在下一个 flush 立刻触发 `restoreSession`，`fetchMessages` 与 `loadSessions` 的 detail **并行**。
- `restoreSession` 入口加校验（`useChat.ts:1034`）：

```ts
async function restoreSession(sessionIdVal: string, mode: string, initialWorkspace?: string) {
  // ★ 已被更晚的点击顶掉：入口直接返回。必须放在 ++restoreGeneration / switchingSession=true 之前，
  //   否则过期调用会顶掉新代次并让新代次的 finally 不再复位 switchingSession
  if (String(sessionStore.activeSessionId ?? '') !== String(sessionIdVal)) return
  const generation = ++restoreGeneration
  switchingSession.value = true
  ...
}
```

  - 生产路径只有 `ChatPanel.restoreForActiveSession` 调 `restoreSession`（由 `watch(activeSessionId)` / `onMounted` 触发，`activeSessionId` 恒等于传入 sid），守卫不改变正常路径；显式早退不置 `switchingSession`。
  - **既有单测适配**：`useChat.test.ts` 多处直接 `chat.restoreSession('X', ...)` 而未先 `store.setActiveSession('X')`（§6.1-11），加入守卫后会直接 return，需要补前置。

- `runRestoreSession` 的 `restoreGeneration` 守卫不变（connect / subscribe / fetchMessages / sending 均已有 `generation !== restoreGeneration || sessionId.value !== sessionIdVal` 检查）。
- `fetchMessages`（`useChat.ts:256`）两处改动：
  1. `runRestoreSession` 调用时显式传 sid：`fetchMessages({ sessionId: sessionIdVal, preserveLiveStream: active })`（不再依赖函数入口读 `sessionId.value`）。
  2. 加 per-sid 序号 latest-wins：`const messageFetchSeq = new Map<string, number>()`（useChat 实例闭包即可，同 sid 单调递增，跨切换仍有效，无需清理）；入口取 `seq = (map.get(sid) ?? 0) + 1` 写入，**成功与失败两条分支都要校验**后再写：

```ts
const seq = (messageFetchSeq.get(sid) ?? 0) + 1
messageFetchSeq.set(sid, seq)
try {
  const { data } = await fetchSessionMessagePage(sid, { roundLimit: 5 })
  if (messageFetchSeq.get(sid) !== seq) return      // ★ 先于 historyLoadError 清理与 applyFetchedMessages
  ...
} catch (e) {
  // ★ 失败分支同样按 seq 丢弃：A→B→A 时第一次 A 的迟到失败不得把 historyLoadError 记到当前 A 上
  if (messageFetchSeq.get(sid) !== seq) return
  if (!isBusinessRejection(e) && sessionId.value === sid) {
    historyLoadError.value = { sessionId: sid }
  }
}
```

  防「A→B→A 同一 sid 两次 fetch 并发、后发先至」时先发结果覆盖后发；成功分支原有的 `historyAnchorEpoch` 检查保留在 seq 检查之后。
- `fetchTodos()` / `fetchQueue()` 调用点已在 guard 之后（`useChat.ts:1142-1143`），内部按调用时 sid 写 per-sid 缓存，现状安全（可选顺手显式传 sid）。
- `switchingSession` / `historyLoading` 语义与文案不变：进入 restore → true（「正在加载历史对话…」），restore 完 → false。
- **预提交快照与 detail 对账的 workspace / agentName 同步**（评审补充）：`restoreForActiveSession` / `runRestoreSession` 会先用列表实体快照写 `useChat.workspace / agentName`；detail 返回更新实体后，`useChat` 监听 `activeSession.workspace / agentName`（仅 `sessionId.value === activeSessionId` 时同步），避免 restore 收尾 `syncToTaskView` 把 detail 已覆盖的 `TaskView.workspace` 写回旧快照（保证 D4「detail 返回即覆盖」不被反写）。

### 3.5 请求去重（按 sid 的 in-flight）

1. **`fetchSessionDetail(sid)`（`stores/session/list.ts` 新增，`fetchSession` 复用）**

```ts
const detailInflight = new Map<string, Promise<any>>()
function fetchSessionDetail(id: string): Promise<any> {
  const key = String(id)
  const cur = detailInflight.get(key)
  if (cur) return cur
  const p = api.get(`/sessions/${key}`)
    .then(({ data }) => data ?? null)
    .finally(() => { if (detailInflight.get(key) === p) detailInflight.delete(key) })
  detailInflight.set(key, p)
  return p
}
```

- `loadSession` 改成 `await sessionStore.fetchSessionDetail(sid)`，拿到 data 后仍自己走 `updateSessionFromSnapshot`（保留「列表顺序保持 + 实时 WS phase 优先」），**不**调用 `fetchSession` 的 normalize/updateSession 路径，避免两套合并语义打架。
- `fetchSession(id)`（WS `session_tree_status` 等触发的）也改成 `await fetchSessionDetail(id)` 再做原来的 normalize/updateSession 逻辑；失败仍返回 `null`。
- WS 回执与 `loadSession` 撞车时复用同一个 in-flight promise → `GET /sessions/:id` 从 3 次/切换降到 1 次；promise 的 reject 由各 await 方各自处理（`loadSession` 的 catch 有 gen 守卫）；`finally` 在 reject 时同样清空 map，下次可重新发起。
- **时效说明**：共享的是「发起时刻」的响应。典型场景 A→B→A 时，第二次 A 的 `loadSession` 若命中第一次 A 仍在途的 detail，会直接复用该响应而不是重发（同 sid 数据有效；字段读取时刻最多早一个 RTT，phase 有 `livePhase` 优先守卫、unread 有本地已读优先守卫，其余字段由 WS 帧/下次刷新收敛）。若实测认为需要严格按新代次重拉，可仅在 `loadSession` 侧跳过复用（`fetchSessionDetail(sid, { reuse: false })`），默认复用即可。

2. **`refreshSideTasks(parentSessionId)`（`stores/session/sideTask.ts:22`）**

```ts
const inflight = new Map<string, Promise<void>>()
const dirty = new Set<string>()
async function refreshSideTasks(parentSessionId: string): Promise<void> {
  const key = String(parentSessionId)
  const cur = inflight.get(key)
  if (cur) { dirty.add(key); return cur }        // 在途期间的刷新信号记为 dirty
  const p = (async () => {
    try { ...原逻辑（含 agentRevision 本地优先）... }
    finally {
      // 必须先删再补取：若先 refreshSideTasks 会命中自己这条 inflight，只记 dirty 不发起新请求，信号丢失
      inflight.delete(key)
      if (dirty.delete(key)) void refreshSideTasks(key)   // 结束后补一次，不丢信号
    }
  })()
  inflight.set(key, p)
  return p
}
```

- 语义：不丢「在途期间又有边路任务变化」的刷新信号；最多多一次幂等 GET。
- dirty 补取是后台 `void`，不延长本轮已等待调用方的 promise（`restoreSessionTabs` 以本轮结果还原 Tab，补齐的任务由补取后的缓存/再次进入可见）；与原实现「两请求并发、后到覆盖」的最坏情况一致，不会更差。
- 原逻辑内部 catch 保留现有缓存，失败不会抛给调用方；补取再失败只在 dirty 清除后自然停止，不会循环。

3. **`markAsRead(sessionId, options?: { fresh?: boolean })`（`list.ts:1334`）**：同 sid in-flight 复用（点击、`loadSession` 兜底同批触发只发一条 PUT）。实现要点：

```ts
const readInflight = new Map<string, Promise<void>>()
const readSeq = new Map<string, number>()
function markAsRead(sessionId: string, options?: { fresh?: boolean }): Promise<void> {
  const key = String(sessionId)
  const cur = readInflight.get(key)
  if (cur && !options?.fresh) return cur
  const seq = (readSeq.get(key) ?? 0) + 1
  readSeq.set(key, seq)
  const p = (async () => {
    try {
      await api.put(`/sessions/${key}/read`)
      const entity = sessionEntities.value.get(key)
      if (entity?.unread) upsertSessionEntity({ ...entity, unread: false })
    } catch {
      // 保留本地未读，由下次 fetchSessions / 兜底重试同步
    } finally {
      if (readSeq.get(key) === seq) readInflight.delete(key)
    }
  })()
  readInflight.set(key, p)
  return p
}
```

- 内层沿用「不 reject」口径（`void` 调用点无需 catch）；本地未读只在成功后清除；失败后 in-flight 释放，`loadSession` 兜底若判定仍未读会再试一次。
- **WS 新的未读信号（评审补充）**：`useStreamWS` 的活跃会话 `session_status` 若带 `unread === true`，调用 `markAsRead(sessionId, { fresh: true })`——不能复用此前在途的旧 PUT（它可能早于这条消息提交，服务端仍保持未读）；`unread === false` 仍走复用。`readSeq` token 保证 fresh 替换后旧 promise 收尾不会误删新条目。
- `reset()`（登出/换号）清空 `detailInflight / detailSeq / readInflight / readSeq`（sideTask 同步清空 `refreshInflight / refreshDirty / refreshSeq`），旧在途 promise 的收尾由 seq token 挡住，不会误删新账号条目或补发请求。

### 3.6 失败与降级

- **detail 失败（当前代次）**：`loadError=true` → 现有覆盖层（`TaskView.vue:74`，重试 `retryLoadSession()` 重新 `loadSession` / 关闭提示看缓存）；`activeSessionId` 保持目标 sid（preview 已设；没有 preview 时 catch 里的 `setActiveSession(sid)` 与现状一致）。
- **detail 失败（过期代次）**：静默丢弃——不置 `loadError`、不改 `activeSessionId`、不跑还原链（axios 拦截器的 toast 属既有行为，不在本方案处理）。
- **preview 条件不满足**：不预提交，等 detail；detail 失败路径同现状。
- **404 / 已删除**：错误覆盖层 + 「重试 / 关闭提示」现状；可选在 404 时 `forgetLastSession()`（避免下次启动回落失败，非本期必须）。

## 4. 快速连点场景推演（竞态矩阵）

| # | 场景 | 最终期望 | 依赖的守卫 / 代码点 |
|---|---|---|---|
| R1 | A→B→C 连点（间隔 < 一个 RTT），detail 乱序：C 先回、A 后回 | 最终 active=C、refs=C；A/B 的 detail 被丢弃 | `loadSession` 的 `if (gen !== loadGeneration) return`（已有） |
| R2 | A→B 后，A 的 detail reject（超时/断网） | 不弹会话加载失败、`loadError` 不被旧请求置 true、active 仍是 B | `loadSession` catch 新增的 gen 守卫（§1.4-1） |
| R3 | A→B→A 往返，第一次 A 的 detail / messages 仍在途 | 以第二次 A 为准；第一次 A 的 detail 若仍在途则被第二次 A 复用同一 in-flight 响应（同 sid，phase/unread 有实时与本地优先守卫；若已落地则重新请求）；第一次 A 的 fetchMessages 只写 A 的缓存、不碰当前态；同 sid 两次 fetchMessages 只认最新（成功与失败分支都按 seq 丢弃） | 双代次 + per-sid `messageFetchSeq`（含 catch）+ per-sid 缓存 + `fetchSessionDetail` in-flight |
| R4 | 未读 A 点击后立刻点 B | 导航不等 read；`markAsRead(A)` 后台只改 A 的 unread；B 不受影响 | `void markAsRead`、按 id 写、in-flight 去重 |
| R5 | 切换瞬间 WS `session_status` / `session_tree_status` 到达 | 只更新对应 sid 的实体/缓存；`fetchSession` 与 loadSession 共用 in-flight，不重复拉；不切 active | keyed 更新 + `fetchSessionDetail` 去重 |
| R6 | 切到正在执行的会话再切走（`awaitExecutionSettled`） | 旧会话 settle 回调因 `sessionId.value !== sessionIdVal` 提前 return，不会把新会话 `sending` 打回 false | 现有 useChat 守卫（`:1068-1125`） |
| R7 | 快速连点后立刻点发送 | 被 `requireCurrentSession` 拦截提示「会话正在切换」；消息不会发到旧/错会话 | 现有 `switchingSession` + `requireCurrentSession`（乐观提交在下一 flush 即置 true） |
| R8 | preview 条件不满足（深链 / 通知 / 列表无实体 / 子会话） | 不乐观提交，等 detail 后走现状 | `previewSession` 的 false 分支 |
| R9 | 详情 404 / 5xx / 断网 | 当前代次：错误覆盖层，重试可恢复；过期代次：静默丢弃，不影响当前会话 | `loadSession` catch 的 gen 分支 |
| R10 | 点击边路任务 / 子代理会话 | 不预提交子会话；detail 后 `router.replace(root)`，由 root 触发新一轮 `loadSession`（gen 递增） | `previewSession` 的 `isChildSessionType` 检查 + 现有 `resolveSessionOpenTarget` |
| R11 | 重复点击当前会话 | 路由未变不触发 watch；无请求、无闪烁 | vue-router 同路由 + watch 条件 |
| R12 | A→B 后 A 的 `side-tasks` / `subagents` 返回 | 写 A 的 per-sid 缓存（正确）；不修改 tabs / panes | `restoreSessionTabs` 修好的实时 gen 守卫（§1.4-3） |
| R13 | 切换中删除当前会话 / 归档邻行导致的列表刷新 | 列表刷新走现有 `fetchSessionsSeq` / `standardListEpoch`，不覆盖当前 active | 现有 store 守卫；本次不改 |
| R14 | 点未读 A：`PUT read` 与 detail 并行，detail 晚到且带旧 `unread: true` | 本地未读保持已清（圆点不闪回）、不再补发第二条 read；若点击的 read 失败，兜底重试一次 | D14：`snapshot.unread` 本地已读优先 + `markAsRead` in-flight 去重 |

## 5. 写点清单（当前态 vs 按 sid 缓存）

| 写点 | 位置 | 归属 | 守卫要求 |
|---|---|---|---|
| 一组 refs（`agentId / executionMode / currentPhase / projectKey / permissionLevel / workspace`） | `TaskView.vue:1707-1712` + 新增 `previewSession` | 当前态 | `gen === loadGeneration` |
| `sessionStore.setActiveSession` | `:1714 / :1733 / :1739` + `previewSession` | 当前态 | `gen === loadGeneration`（catch ★补） |
| `loadError` | `:1657` 起 / `:1738` | 当前态 | `gen === loadGeneration`（★补） |
| `lastViewedSession` | `:1722-1731` | 当前态 | `gen === loadGeneration`（★补） |
| `lastViewedSession.modelId` watcher | `:2082-2093` | 当前态 | 仅当 `activeSessionId === lastViewedSession.sessionId` 时更新（★评审补：防止预提交后把目标会话 modelId 混进上一个会话的预填） |
| detail 快照合并（含 `unread`） | `:1702` `updateSessionFromSnapshot` | 按 sid（实体） | 本地实体 `unread === false` 时快照 `unread` 强制为 false，不复活已清未读、不触发第二轮 read（★评审补，D14） |
| 边路 / 子代理 Tab、Pane 恢复 | `restoreSessionTabs` | 当前态 | 读**实时** `loadGeneration`（★修） |
| `initialLoading` | `:1756` | 当前态 | `gen === loadGeneration`（已有） |
| useChat `sessionId / sending / sendingSessionId / startedAt / 订阅` | `useChat.ts:1052-1125` | 当前态 | `restoreGeneration` + `sessionId` + 入口 `activeSessionId === sid`（★补） |
| `fetchMessages` 写消息 / 文件变更 / 压缩事件 / 播报 / 分页态 | `useChat.ts:256-302` | 按 sid | per-sid 写（已有）+ `messageFetchSeq` latest-wins（★补）+ `historyAnchorEpoch`（已有） |
| `fetchTodos` / `fetchQueue` | `useChat.ts:374`、`useChatQueue.ts` | 按 sid | 调用点在 guard 之后（已有） |
| `sessionStore.fetchSession` | `list.ts:726` | 按 sid（实体） | 按 id 写 + `fetchSessionDetail` in-flight 去重（★） |
| `markAsRead` | `list.ts:1334` | 按 sid（unread） | 按 id 写 + in-flight 去重（`finally` 释放；内层不 reject）（★） |
| `refreshSideTasks` | `sideTask.ts:22` | 按 sid | 按 id 写 + in-flight / dirty 补取（★） |
| `useGitRepos` / `useGitStatus` | `TaskInspector.vue` | 按 sid（provider） | 现有 `requestSeq`（不变；二期再延后） |

## 6. 测试方案

### 6.1 单测（vitest）

- `task-index-panel-interaction.test.ts` 增补：
  1. 点击未读会话：`markAsRead` 已调用但**未 resolve** 时 `router.push` 已执行（不再 await）。（该文件 store mock 目前没有 `markAsRead`，需补 `markAsRead: vi.fn(async () => {})` 并让行数据带 `unread: true`。）
- 新增 `views/task/task-view-session-switch.test.ts`：TaskView 没有挂载级单测（现有用例为 `task-view-session-load-error.test.ts` 的源码断言风格），因此**可测逻辑抽纯函数**放 `desktop/src/utils/sessionPreview.ts`，TaskView 只做赋值 + `setActiveSession`；源码断言配合验证调用顺序：
  2. `sessionPreviewFromEntity(entity, activeSessionId)`：有实体、`sid !== activeSessionId`、非子会话、`executionMode / agentId / permissionLevel` 齐全 → 返回六字段完整补丁（`workspace / projectKey` 空串也覆盖、`phase` 取传入 livePhase 优先）；无实体 / 子会话 / 任一身份字段缺失 / 同 sid → 返回 `null`。
  3. `detailSnapshotForMerge(data, localUnread)`：`localUnread === false` → `unread` 强制 false、其余字段原样；`localUnread` 为 true / undefined → 保留 `data.unread`（配 §3.3 兜底触发条件）。
  4. 源码断言：`loadSession` 内 `previewSession(sid)` 在 `await fetchSessionDetail` 之前；catch 的 `if (gen !== loadGeneration) return` 在 `loadError.value = true` 之前；`lastViewedSession` 写入前有 gen 校验；`restoreSessionTabs` 签名不再接收 `loadGeneration` 参数，函数内 `gen !== loadGeneration` 读外部实时变量（防值拷贝回归）。
  5. A→B 快速切换 + detail 乱序（B 先、A 后）→ A 响应被丢弃，active/refs 为 B（现有 gen 守卫逻辑；若抽 `applyDetail` 纯函数则直接单测，否则源码断言）。
  6. 过期代次的 detail reject → 不置 `loadError`、不回滚 `activeSessionId`（同 4/5 的断言口径）。
  7. detail 返回的 `workspace` 与预填不同 → refs 被 detail 覆盖（纯函数/源码断言）。
  8. `restoreSessionTabs` 守卫：`refreshSideTasks` 在途时切走（`loadGeneration` +1）→ 不再执行 `restoreSideTaskTabs` / `restoreSubagentTabs` / `applyPersistedPanes`（源码断言 + 可抽 `isLoadGenerationCurrent` 或直接断言读实时变量）。
- `useChat.test.ts` 增补：
  9. `restoreSession` 入口校验：`activeSessionId` 已不是该 sid → 直接 return，不写 `sessionId` / 不订阅 / 不置 `switchingSession`。
  10. 同 sid 并发 `fetchMessages`（A→B→A 场景）→ 后发起的才生效（per-sid seq）；旧请求 reject 也不得写 `historyLoadError`（catch 分支同样按 seq 丢弃）。
  11. **既有用例适配**：本文件多处直接 `chat.restoreSession('X', ...)` 但未先 `store.setActiveSession('X')`（如第 43/65/80 行及多组快速切换用例）——加入口守卫后这些调用会直接 return，需在调用前置 `store.setActiveSession(sid)`（或封装 helper 统一），属测试前置条件变化、非行为回归。
- `stores/session.test.ts`（或新增 `stores/session/dedupe.test.ts`）：
  12. `fetchSessionDetail` / `fetchSession` 共用 in-flight：并发两次只发 1 次请求；settle（含 reject）后 map 清空可再发。
  13. `refreshSideTasks` 在途时再调 → 复用同一 promise；结束后 dirty 补取一次且最终列表为最新（先 `inflight.delete` 再补取，不能命中自己）。
  14. `markAsRead` 同 sid 并发调用 → 只发 1 条 PUT；失败后 in-flight 释放、本地未读保留；成功后本地未读清除。
  15. 未读竞态（纯函数/合并逻辑）：本地点开 `markAsRead` 已清本地未读后，detail 返回旧 `unread: true` → 合并后实体仍 `unread=false`，且不再触发第二轮 PUT。

### 6.2 手工验证（Chrome DevTools → Network 设 Slow 3G）

1. 连点 A→B→C（间隔 50–100ms）：最终停在 C；左栏高亮 C；消息 / 待办 / 边路 / 分屏 Tab 都是 C 的，无 B/A 内容混入。
2. 点未读会话：Network 里 `read`、`sessions/:id`、`messages` 三者在同一时刻发出（不再串行）；左栏高亮即时变化；未读圆点在 read 成功后熄灭且**不闪回**，同一次点击只发一条 `PUT read`。
3. A→B→A：最终 A 正确，无重复消息 / 无错位。
4. 切到执行中的会话再切走：输入框状态、run indicator 不串。
5. 切 B 时断网 / 让 detail 失败：显示「会话加载失败」覆盖层，重试可恢复；期间切 C，B 的失败不影响 C。
6. 点边路任务 / 子代理会话：正常跳到根会话，不闪子会话内容。
7. 回归：发送消息、待办、队列、边路 Tab 恢复、分屏恢复、`historyLoading` 文案。

### 6.3 观测指标（上线对比）

- 后端日志：每次切换触发的 `GET /sessions/:id` 次数（应 ≈1，原 3 次）；`GET /sessions/:id` 与 `/messages` 起始时间差（应 ≈0）。
- 前端临时 `performance.mark`：点击 → `activeSessionId` 变更 → 消息渲染完成，统计 p50 / p90。

## 7. 改动清单与实施顺序

| 步 | 文件 | 改动 |
|---|---|---|
| 1 | `desktop/src/views/task/TaskView.vue` | `restoreSessionTabs` 去掉值拷贝参数，改读实时 `loadGeneration`；`loadSession` catch / `lastViewedSession` 补 gen 守卫（**先修缺口，行为不变**） |
| 2 | `desktop/src/components/task/TaskIndexPanel.vue` | `selectSession`：`await markAsRead` → `void markAsRead`；同步更新其下「活跃会话由 TaskView 在详情及 workspace/executionMode 同步完成后切换」的过时注释（现在是乐观预提交 + detail 对账） |
| 3 | `desktop/src/views/task/TaskView.vue` + `desktop/src/utils/sessionPreview.ts` | 新增 `previewSession` / `sessionPreviewFromEntity` / `detailSnapshotForMerge`，`loadSession` 开头调用；detail 合并加 unread 本地已读优先守卫（D14） |
| 4 | `desktop/src/stores/session/list.ts` | 新增 `fetchSessionDetail`（in-flight），`fetchSession` 复用；`markAsRead` in-flight 去重（finally 释放、不 reject）；`loadSession` 改走 `fetchSessionDetail` |
| 5 | `desktop/src/stores/session/sideTask.ts` | `refreshSideTasks` in-flight + dirty 补取（先删 inflight 再补取） |
| 6 | `desktop/src/composables/useChat.ts` | `restoreSession` 入口校验（置于 `++restoreGeneration` 之前）；`fetchMessages` 显式 sid + per-sid `messageFetchSeq`（成功与 catch 分支都校验）；同步调整 `useChat.test.ts` 既有用例前置（§6.1-11） |
| 7 | 测试 | §6.1 用例（含新增 `task-view-session-switch.test.ts`） |

依赖：1、2 可独立先发（无行为风险）；3 依赖 1；4/5/6 依赖 3 的链路；7 随对应步骤补齐（step 6 的既有用例适配并入本步提交）。

## 8. 风险、回滚与上线

- **乐观提交字段短暂过期（< 1 个 RTT）**：列表实体不是最新（另一设备改了 workspace / model / permission）。只影响短暂展示，detail 返回即覆盖；不写库。workspace 过期时 file/git provider 短暂指向「同一会话的旧 workspace」，不会串到其它会话（字段与 sessionId 同源）。
- **实体缺失**：深链 / 刷新 / 通知跳转 / 搜索过滤旁路命中但主实体表没有 → 不预提交，行为与现状一致。
- **in-flight 复用的时效**：`fetchSessionDetail` 共享「发起时刻」的响应，A→B→A 或写后同步（`useChat` / `chatSessionActions` 的 `fetchSession`）可能命中同 sid 更早一次请求的快照（最多早一个 RTT）。phase 由 `upsertSessionEntities` 的 `livePhase` 优先守卫、`fetchSession` 的本地 unread 保留（`local?.unread ?? data.unread`）与 `loadSession` 的 localUnread 守卫兜底，其余字段由 WS 帧 / 下次刷新收敛；如实测有异常可把复用限定在 WS 侧（`loadSession` 传 `{ reuse: false }`）。
- **`refreshSideTasks` dirty 补取语义**：补取是后台 `void`，不延长当前等待方；Tab 还原以本轮结果为准（与旧实现两请求并发最坏情况一致）。必须 `inflight.delete` 先于调用补取，否则补取命中自己、信号丢失。
- **未读竞态**：不做 D14 守卫会在「未读会话点开」场景出现圆点闪回 + 第二条 `PUT read`（§3.3、§4 R14），实现时按步骤 3 一并提交。
- **既有单测适配**：`useChat.test.ts` 直接调 `restoreSession` 的用例需补 `setActiveSession` 前置（§6.1-11），不改生产语义。
- **测试环境**：`desktop` 跑 `npm run build`（`vue-tsc -b` + `vite build`）与单测；**不跑** `npx vue-tsc --noEmit`（假通过）。
- **上线**：纯前端改动；按既有流程提交 push → `bash scripts/deploy-desktop.sh`（无需重启后端）；`changelog/unreleased/2026-12-29-*.md` 记 `desktop 共用 UI` 小节；同步 `skills/mao-cli/` 若涉及使用说明（预计不需要）。
- **回滚**：无 DB / 接口变更，`git revert` 对应提交即可恢复现状；不新增开关。

## 9. 相关但不属于本期（另案）

- **后端接口尾延迟**：`GET /sessions/:id`（`session.routes.ts:793` → `enrichSessions` 里 agents / models / dispatch / descendants / previews 串行 await）与 `GET /sessions/:id/messages`（`:1037` → `getMessagesByRounds` 多次串行查询）今天 p90 614ms / 533ms、p99 ~1s。
- **MySQL 慢写**：慢日志反复出现 0.5~0.7s 的 `UPDATE session SET runtime_status_json = ...` / `COMMIT`（含 0.56s 锁等待）；12-28 17:50 一次 `[db] 连接池已满，请求正在排队等待连接`。每 2s 一次的 `llmWaiting` 心跳写库可减频或改走内存 + WS。
- **前端二期·附属请求按需化**：切会话瞬间并发十几条接口，最贵的是 `workspace-git-repos`（今天 p90 2.4s，要 spawn 多个 git 子进程）、`workspace-git-status`（p90 353ms）、`browser-live/replays`（p90 745ms），另有 `scheduled-tasks` / `signal-watchers` 各一条。可延迟 300ms + `activeSessionId` 校验 + 短 TTL 缓存，或打开面板才拉。

## 10. 评审记录（2026-12-29）

**评审结论：需求可行、方案可行。** 纯前端改动，不涉及后端/DB/WS 协议；列表与详情的会话 VO 同源（`enrichSessions → toSessionVO`），乐观提交可用列表实体安全预填；现有代次守卫足以承载并行化，只需按 §1.4 补齐缺口。以下为本次评审发现并已直接修订进正文的点（均对应上文 ★ 标注）：

1. **未读竞态（D14）**：`selectSession` 不再 `await markAsRead` 后，`PUT read` 与 `GET /sessions/:id` 并行，detail 可能返回旧 `unread: true`，原逻辑会把它写回实体（圆点闪回）并发起第二条 PUT → D5/D14、§3.3 `loadSession`、§4 R14、§5、§6.1-15、§7 步骤 3。
2. **`fetchMessages` latest-wins 覆盖 catch**：同 sid 旧请求的迟到失败也不能写 `historyLoadError`，原方案只写了成功分支 → §3.4。
3. **`restoreSession` 入口守卫的落地前提与单测影响**：守卫必须放在 `++restoreGeneration` / `switchingSession=true` 之前；既有 `useChat.test.ts` 多处未 `setActiveSession` 就直调 `restoreSession`，加守卫后会直接 return → §3.4、§6.1-9/11、§7 步骤 6、§8。
4. **`fetchSessionDetail` 在途复用的时效**：A→B→A 时第二次 A 会复用第一次 A 仍在途的响应（不是原 R3 写的「旧 A detail 被丢弃」）；补充了响应快照时效、已有实时字段守卫与必要时 `reuse: false` 出口 → §3.5-1、§4 R3、§8。
5. **`previewSession` 条件与字段完整性**：原伪代码漏了 `sid !== activeSessionId` 短路；`if (entity.permissionLevel)` 会保留旧会话权限值（跨会话混搭）；且需 `agentId/permissionLevel` 必填、六字段整组覆盖、phase 取 live 优先 → D3、§3.3、§6.1-2。
6. **`refreshSideTasks` dirty 补取顺序**：必须先 `inflight.delete` 再补取，否则补取命中自己只记 dirty；补取是后台 `void`、不延长等待方，写清语义 → §3.5-2、§5、§8。
7. **`markAsRead` in-flight 实现要点**：`finally` 释放（失败后可重试）、内层不 reject、本地未读只在成功后清除 → §3.5-3、§5、§6.1-14。
8. **可测性与文档准确性**：TaskView 无挂载级单测，明确抽纯函数（`utils/sessionPreview.ts`）+ 源码断言；测试编号扩充并列出既有用例适配；`TaskIndexPanel.selectSession` 过时注释同步更新 → §6.1、§7。

**评审后（实现自检 / 二次 review）补丁**：

9. `lastViewedSession.modelId` watcher 增加 `sessionId` 匹配守卫（预提交后 active 先切目标，避免把目标会话 modelId 拼进上一会话的 lastViewedSession 预填）→ §5。
10. `useChat` 监听 `activeSession.workspace / agentName`（仅当前会话）同步回本地 ref，保证 detail 对账后不被 restore 收尾的 `syncToTaskView` 用预填快照反写 → §3.4。
11. `permissionLevel` 保持 OD-17 不兜底（`data.permissionLevel as string`），与注释/原行为一致。
12. `markAsRead` 增加 `{ fresh: true }`（仅 WS `session_status` 的 `unread === true` 新信号使用，避免被旧在途 PUT 吞掉）+ `readSeq` token；`reset()` 清空 in-flight/dirty 容器（detail / read / sideTask），旧在途收尾不误删新条目 → §3.5-3。
13. 修正 `task-view-session-switch.test.ts` 的 catch 守卫源码断言（改为取外层 catch，避免命中内层 `resolveSessionOpenTarget` 回调的 catch 造成假阳性）。
