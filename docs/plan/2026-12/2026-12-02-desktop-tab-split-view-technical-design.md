# 桌面中心 Tab 双 Pane 分屏技术方案（MVP）

- 状态：已实施（2026-12-10，实现 commit `2c8724b8` 及后续修正；原状态：待实施）。实施偏差：D19 流式禁移同日撤销（`333994b4`）、分隔条方向切换/关闭按钮移除（`3a4cdf34`）、窄屏收口改按 768px 断点；§7.4 要求的两份 E2E spec 未建立
- 日期：2026-12-02（复核 2026-12-09；实施 2026-12-10）
- 需求来源：客户端中心 Tab 支持类似 VS Code 的左右 / 上下分屏；仅允许两个不同 Tab 分屏，不支持同一 Tab 复制双开；支持拖动 Tab 标题到新 Pane 或另一个 Pane
- 规模：中（核心状态机、双 Pane 布局、Tab 拖拽、焦点语义与 WS 订阅生命周期改造；预计 8–10 人日，WS 订阅重构与 E2E 双流 mock 是主要不确定项）
- 关联代码（均指工作区 `mao/` 下路径，统一按「文件 + 符号」定位，不再标行号）：
  - 状态与 API：`desktop/src/types/file-browser.ts`（`Tab`、`SessionTabState`）、`desktop/src/composables/useCenterTabs.ts`（模块级 `sessionTabsMap`、`NEW_TASK_TABS_KEY`、`notifyTabsChanged`、模块级 `open*For` 入口、`useCenterTabs`）
  - 布局与拖拽：`desktop/src/components/center/CenterTabBar.vue`、`desktop/src/components/center/CenterTabContainer.vue`、`desktop/src/utils/center-tab-drag.ts`（新增）
  - 宿主与焦点：`desktop/src/views/task/TaskView.vue`（provide 清单、`withChatInput`、`inspectorTarget`）、`desktop/src/utils/inspector-target.ts`
  - 聊天与流：`desktop/src/components/chat/ChatPanel.vue`、`desktop/src/components/chat/ChatInput.vue`（`registerKey` / `draftKey`）、`desktop/src/composables/useChat.ts`、`desktop/src/composables/useStreamWS.ts`
  - 母方案：`docs/plan/2026-11/2026-11-08-center-tab-efficiency-technical-design.md`（拖拽契约 D2 与 F1/F2/F9，本方案 amend 而非推翻）
- 后端影响：无。现有 WebSocket 已支持同一连接按 `sessionId` 订阅多个会话，不需要新增协议、表结构或迁移

## 0. 结论

本需求可行，适合作为桌面端中心区的一次中型前端重构实施。

MVP 采用“共享 Tab 集合 + 最多两个 Pane”的模型：

1. 单 Pane 时，拖动非重复 Tab 到内容区左 / 右 / 上 / 下边缘，创建第二 Pane；方向由落点决定。
2. 双 Pane 时，拖动 Tab 到另一 Pane 的 Tab 栏或内容区，完成移动；同一 Pane 内保持现有排序行为。
3. 只允许移动，不允许复制；同一个 Tab 在同一父会话中始终只属于一个 Pane。
4. 支持左右、上下两种布局，支持拖动分隔条调整比例（分隔条工具按钮已于 2026-12-10 移除；方向切换 / 关闭分屏暂无其他入口，见 §8.3 备注）。
5. 两个 Pane 都属于同一个父会话 / 工作区；不支持同时查看左侧任务列表中的两个不同父会话。
6. 主会话 Tab 可以作为两个不同 Tab 之一移动，但全局仍只有一个主会话 Tab，不可复制、不可关闭。
7. 主会话 Tab 全局唯一，分屏下仍只有一个 `ChatPanel` 实例；它继续跟随父会话，不需要按 Pane 复制会话绑定（见 §7.2 的范围修正）。
8. WebSocket 继续使用模块级单例连接，但订阅改为按 owner 引用计数，避免一个面板卸载时误退订另一个面板共享的会话；主会话 owner 固定为 `main:chat`（不含 paneId），跨 Pane 移动 chat 不产生退订 / 重订抖动。
9. 移动端和安卓 Capacitor 不开放分屏；窄桌面窗口自动收起为单 Pane。
10. MVP 不持久化 Pane 成员和顺序；刷新后沿用现有单 Pane 恢复逻辑。仅持久化分屏方向与比例偏好。
11. 拖拽载荷不落 `dataTransfer`：沿用 2026-11-08 排序方案的 F9 结论，跨 Pane 载荷放 `center-tab-drag.ts` 的模块级状态，`setData` 只用于让 `dragover` 判型。
12. 模块级 Tab 入口（顶栏、画中画放大、搜索结果、会话删除等）必须显式解析目标 Pane，不允许再直接写 `state.activeTabId`。
13. 全局去重按 `tab.id` 判定（`file:${workspaceRoot}:${filePath}` / `delivery:*` / `git-diff:*` 等），命中去重时 `gitRepoFocus.nonce`、`browserLiveSessionId` 等覆写仍生效，并连带聚焦该 Tab 所属 Pane。
14. 流式进行中（对应面板 `sending === true`）的 Tab 禁止拖动 / 拆分 / 跨 Pane 移动：跨 Pane 移动必然 remount，会重置实例级流式状态（输入框解锁、停止按钮消失、耗时丢失）。

## 1. 需求背景与现状

### 1.1 当前实现

中心区目前是单活跃 Tab 工作区：

- `Tab` 定义在 `desktop/src/types/file-browser.ts` 的 `Tab` 接口，类型集合为 `chat / file / diff / side_task / subagent / trace / file_manager / git / workspace_overview / browser_live`。除 `id / type / title` 外还带 `filePath / fileChange / quoteRevision / version / sideSessionId / traceSessionId / browserLiveSessionId / contextMode / forkFrom / sourceSessionId / workspaceRoot / deliveryUrl / deliveryMime / deliveryBytes / deliveryFileId / gitRepoFocus`。
- `SessionTabState` 只有 `tabs` 与 `activeTabId`，主会话 `chat` 是隐式 Tab（同一文件 `SessionTabState`）。
- `useCenterTabs` 使用模块级 `sessionTabsMap: Map<sessionId, SessionTabState>` 保存状态，`currentSessionId` 由各实例的 `watch(activeSessionId)` 同步；新建态（会话未创建）落到占位键 `NEW_TASK_TABS_KEY = '__new_task__'`，由 `resetNewTaskTabs()` 在进入新建态 / 切换工作区时作废。
- 除 composable 以外还有一组**模块级 Tab 入口**，直接读写 `sessionTabsMap`：`openSideTaskTabFor`、`updateSideTaskTabTitleFor`、`removeSessionTabsFor`、`resetCenterTabs`、`openWorkspaceOverviewTabFor`、`openBrowserLiveTabFor`、`resetNewTaskTabs`。它们供顶栏、画中画放大、搜索结果等脱离 `TaskView` 的调用方使用，均直接写 `state.tabs` 与 `state.activeTabId`。
- 中心区只渲染一个 `CenterTabBar` 和一个 `CenterTabContainer`：`desktop/src/views/task/TaskView.vue` 的 `.task-container`。
- `CenterTabContainer` 只根据唯一 `activeTabId` 渲染一个分支，用 `KeepAlive :max="20"` 缓存；props 已含 `tabs / activeTabId / sessionId / fileProvider / gitProvider / executionMode / workspace / agentRunning`，FileManager / Git / Trace 分支的 key 已按 `sessionId` 区分。
- 现有 Tab 拖拽是原生 HTML5 DnD，私有 MIME 为 `application/x-mao-tab-reorder`（`CenterTabBar.vue` 的 `TAB_REORDER_MIME`）。
- 拖拽 id 走**组件状态 `draggingTabId` ref**（dragstart 写入、drop/dragend 清除），`drop` 阶段刻意不读 `dataTransfer.getData`（2026-11-08 方案 F9）；`dragover` 处于 protected mode，只能查 `dataTransfer.types`。
- `chat` Tab 当前 `:draggable="tab.type !== 'chat'"`，不可拖拽、不可关闭，也不能作为排序落点（`CenterTabBar` 的 `onTabDragstart / onTabDragover / onTabDrop` 首行早退）。
- 打开类 API 都是「同会话内去重后激活」：`openFileTab / openDeliveryFileTab / openDiffTab / openSideTaskTab / openSubagentTab / openTraceTab / openFileManagerTab / openWorkspaceFileManagerTab / openGitTab / openBrowserLiveTab`，全部写同一个 `state.activeTabId`；`openGitTab` 命中已存在 Tab 时还会写 `gitRepoFocus.nonce`，`openBrowserLiveTab` 会写或清 `browserLiveSessionId`。
- 持久化只记录当前会话最后激活的 Tab，不记录 Tab 集合、顺序或 Pane：`desktop/src/utils/center-active-tab.ts` 的 `PersistedActiveTab / getPersistedActiveTab / persistActiveTab / clearAllPersistedActiveTabs`。

### 1.2 分屏的主要阻塞点

不能只复制一个 `CenterTabContainer`，原因如下：

1. `useChat` 只接受 `agentId / executionMode / selectedModelId / permissionLevel` 四个参数，没有会话绑定入参；消息、todos、activities、contextWindow 全部读全局 `active*` 投影（`useChat.ts` 的 `messages / todos / activities / contextWindow`），`sending / sendingSessionId / startedAt / switchingSession` 也是实例级单值。当前只有主会话 `ChatPanel` 一个消费方（边路 / 子代理面板走自己的实现），所以「两屏两实例」并不会立刻串台，但这是 `useChat` 的绑定边界，扩场景前必须显式化。
2. `ChatPanel` 通过**单组 inject** 与 `TaskView` 双向耦合：`agentId / executionMode / permissionLevel / currentPhase / syncChatState / chatFocusInput / chatPrefillInput / openSideTask / openBrowserLive / taskIndexError` 加 12 个 `newTask*`，共 20+ 个 key；其中 `syncChatState` 会把 `workspace / agentName / todos / contextWindow / sending / pendingApprovals` 回写到 `TaskView`，右侧检查器的 `inspectorTodos / inspectorContextWindow / inspectorPhase` 正是吃这份回写。
3. `useStreamWS` 的 socket 与 `subscribedSessionIds` 是模块级单例，`subscribe / unsubscribe` 只接受一个 `sessionId`、没有 owner 与引用计数；重连时 `handleAuthenticated` 先 `subscribedSessionIds.clear()` 再按「已订阅集合 + 当前会话」重建。事件分支还会隐式订阅新会话。
4. 检查器、Tab 快捷键、添加到聊天、文件打开等行为都跟随唯一活动 Tab。`withChatInput` 按 `activeTabId` 从 `chatInputHandles` 取输入框 handle，取不到就 `activateTab('chat')` 兜底。
5. 多个 `useCenterTabs()` 实例共享模块级 Map，但默认都跟随同一个 `currentSessionId`；必须增加 Pane 级目标解析。Pane 内组件（`FileViewer / FileDiffViewer / FileChangePanel / ToolCallCard / MessageBubble`）目前各自 `useCenterTabs(activeSessionIdRef)`，拿到的是同一份全局激活态。
6. 模块级 `open*For` 入口不知道 Pane 存在（见 §1.1 最后几条），分屏后这些入口写入的激活态没有归属。

### 1.3 后端已具备的能力

后端单条 WebSocket 已支持多会话订阅：

- 服务端订阅结构为 `Map<userId, Set<sessionId>>`：`backend-ts/src/session/ws/streaming-ws-registry.ts` 的 `userSubscriptions` 与 `subscribe / unsubscribe / isSubscribed`。
- 订阅、快照和回放按 `sessionId` 分发：`backend-ts/src/session/ws/streaming-ws-handler.ts` 的 `handleSubscribe / handleUnsubscribe`；另有若干服务端内部代订阅点（直播、子代理、队列），与本方案无关。
- 普通流式事件按用户连接广播，前端已有按帧 `sessionId` 写入 Store 的逻辑。

因此本方案不需要修改后端。需要保证的是：两个 Pane 都保持订阅，退订一个 Pane 不影响另一个 Pane。订阅集合本身按 `sessionId` 去重，**重复订阅同一 sid 是幂等的，但退订不是**——这正是 §7.6 要加引用计数的原因。

## 2. 目标与非目标

### 2.1 目标

| # | 优先级 | 目标 | 验收摘要 |
|---|---|---|---|
| G1 | P0 | 最多两个 Pane，支持左右和上下布局 | 两个不同 Tab 可同时可见 |
| G2 | P0 | 拖动 Tab 标题到边缘创建新 Pane | 单 Pane 拖到左 / 右 / 上 / 下边缘均可拆分 |
| G3 | P0 | 拖动 Tab 标题到另一 Pane 完成移动 | 跨 Pane 后源 Pane 不再保留该 Tab |
| G4 | P0 | 禁止同一 Tab 复制双开 | 同一 Tab 在同一父会话中只有一个归属 Pane |
| G5 | P0 | 主会话与边路 / 子代理面板同时流式输出不串状态 | 消息、草稿、滚动、发送、审批互不影响 |
| G6 | P1 | 分隔条拖动与方向切换 | 比例有边界，方向切换不丢失 Tab |
| G7 | P1 | 焦点 Pane 语义 | 检查器、快捷键、打开 Tab、添加到聊天跟随正确目标 |
| G8 | P1 | 关闭与回退规则完整 | 关闭最后 Tab、关闭分屏、源 Pane 为空均可收敛 |
| G9 | P1 | 移动端与窄窗口安全降级 | 不破坏现有左侧抽屉和单 Tab 行为 |
| G10 | P1 | 回归测试覆盖状态机与双面板生命周期 | 单测、组件接线测试、E2E 均通过 |

### 2.2 非目标

- 不支持同一 Tab 复制双开。
- 不支持两个 Pane 分属不同父会话 / 工作区。
- 不支持三个及以上 Pane、嵌套分屏、拖出独立窗口、跨窗口拖拽。
- 不支持将 Tab 拖到独立浏览器窗口或 Electron 新窗口。
- 不支持触屏拖拽排序；移动端本身不开放分屏。
- 不在 MVP 持久化 Pane 成员、顺序和激活 Tab；刷新后回到现有单 Pane 恢复逻辑。
- 不重构文件 / Diff / Git 等 Tab 的内部状态模型。
- 不增加第三方拖拽库，不修改数据库、REST API、WS 协议或安卓原生壳。

## 3. 关键决策

| 编号 | 决策点 | 定案 | 理由 |
|---|---|---|---|
| D1 | Pane 数量 | 最多两个 | 匹配当前需求，避免完整工作区状态机复杂度 |
| D2 | Tab 归属 | 一个 Tab 同一时刻只属于一个 Pane | 天然禁止复制双开，简化消息、订阅和生命周期 |
| D3 | 父会话范围 | 两个 Pane 共享同一个父会话 / 工作区 | 当前 Tab 状态以父会话为 key，不引入跨会话工作区 |
| D4 | 主会话 Tab | 全局唯一，可跨 Pane 移动，不可复制 / 关闭 | 满足“两个不同 Tab”而不破坏主会话语义 |
| D5 | 新建态 | 父会话尚未创建时不开放分屏 | 新建态已有稳定占位键 `__new_task__`（`resetNewTaskTabs` 负责作废），不是「无处存」；真正的问题是首发消息时 `useChat` 会 `sessionStore.setActiveSession` 把 Tab 状态从占位键迁到真实 sid，双 Pane 归属会在这一刻失去锚点 |
| D6 | 拖拽技术 | 复用原生 HTML5 DnD 与现有私有 MIME | 零新依赖，并与工作区文件拖入保持 MIME 互斥 |
| D7 | 跨 Pane 载荷 | 模块级拖拽状态承载 `{ tabId, sourcePaneId, sessionKey }`；`dataTransfer` 只用于 MIME 判型 | 沿用 2026-11-08 排序方案 F9（`drop` 不依赖 `getData`、`dragover` 处 protected mode 读不到数据）；跨 Pane 落在同一页面/同一模块，共享 ref 天然可读，无需改造拖拽契约 |
| D8 | KeepAlive | 每个 Pane 独立 `CenterTabContainer` 与 `KeepAlive :max="20"` | 改动最小；跨 Pane 移动允许 remount，不承诺组件临时状态保留 |
| D9 | 聊天绑定 | `TaskView` 继续 provide 全量上下文；`MainChatPane` 只覆盖 pane 相关的键：`currentPhase`、`syncChatState`、`chatFocusInput`（+ `registerChatInput` 的 pane 归属）。`useChat` 保持现有全局绑定，不新增 `options.sessionId` | 20+ 个 inject 全量下沉的成本远高于收益；`chat` Tab 全局唯一（D4）意味着只有一个 `ChatPanel` 实例，全局绑定不会串台。范围修正见 §7.2 |
| D10 | WS 生命周期 | 单连接 + 按 owner 引用计数订阅 | 复用后端多会话能力，避免重复连接；退订幂等性缺口见 §7.6 |
| D11 | 焦点模型 | 每会话共享 `activePaneId`，所有全局入口默认跟随焦点 Pane | TopNav 等模块级入口无需感知布局细节 |
| D12 | 添加到聊天 | 目标为唯一拥有主会话 Tab 的 Pane，并聚焦该 Pane；实现入口是 `TaskView.withChatInput`，需改为按焦点 Pane 的激活 Tab 取 handle，兜底切到 chat 所属 Pane | 文件可能在另一 Pane，但聊天目标始终明确；现有实现取不到 handle 时会 `activateTab('chat')` 到错误 Pane |
| D13 | 关闭分屏 | 保留视觉第一个 Pane，按顺序合并第二个 Pane 的 Tab；转移主会话归属；最终归一化为 main | 行为确定，不要求用户选择保留哪一屏，并保证单 Pane 身份稳定 |
| D14 | 持久化 | 仅持久化方向与比例；Pane 成员不持久化（2026-12-10 修订：方向/比例仍走全局 key；Pane 归属改为按会话持久化并经 applyPersistedPanes 还原，见 §9.1.1 与 `docs/plan/2026-12/2026-12-10-center-pane-persistence-technical-design.md`） | 与现有“文件类 Tab 刷新不重建”机制一致，控制 MVP 范围 |
| D15 | 移动降级 | 安卓 Capacitor 禁用；中心区小于 960×560 时收起分屏 | 避免双栏被侧栏、键盘和窄视口挤压到不可用 |
| D16 | 批量关闭 | 双 Pane 下仅作用于当前 Pane，并在菜单文案中明确“此屏” | 避免误关另一 Pane 的 Tab |
| D17 | 模块级入口 | `open*For` / `removeSessionTabsFor` / `resetNewTaskTabs` 一律显式传目标 Pane（缺省 = 当前焦点 Pane）；`state.activeTabId` 的写入点必须收敛到状态机内部 | 这些函数在 `useCenterTabs` 之外直接改模块级 Map，Pane 模型下不补规则就会写出没有归属的激活态 |
| D18 | 去重口径 | 「已存在」只按 `tab.id` 判定，不按 path / title；命中时保留既有次要字段覆写（`gitRepoFocus`、`browserLiveSessionId`、`version`），并聚焦所属 Pane | `file:${workspaceRoot}:${filePath}` 与 `delivery:*` 让同一路径可对应多个 Tab，按 path 去重会误合并 |
| D19 | 流式禁移 | 面板 `sending === true` 期间禁止拖动 / 拆分 / 跨 Pane 移动该 Tab（chat / side_task / subagent 均适用） | 跨 Pane 移动必然 remount（D8），`useChat` / 边路面板的 `sending / startedAt / switchingSession` 是实例级状态，remount 即丢失；与其造「移动恢复流式状态」机制，不如禁止。非流式状态（滚动位置等）D8 已声明不承诺 |
| D20 | 主会话订阅 owner | 主会话面板 owner 固定为 `main:chat`，不含 paneId；`side:<sid>` / `subagent:<sid>` 维持带 sid | D4 下主会话 Tab 全局唯一，owner 无需 pane 维度；带 paneId 会在 chat 跨 Pane 移动时产生「退订旧 owner → 订阅新 owner」的引用计数抖动。主会话 + 边路面板共享同 sid 场景靠 owner 集合去重覆盖，不受影响 |

## 4. 状态模型与 API

### 4.1 目标类型

保留现有 `Tab` 不变，重构 `SessionTabState` 为 Pane 模型。为主会话保留显式归属字段，避免把 `chat` 强行塞进文件 Tab 数组后大面积改动现有打开 / 关闭逻辑。

```ts
export type CenterPaneId = 'main' | 'secondary'
export type CenterSplitOrientation = 'horizontal' | 'vertical'

export interface CenterPaneState {
  id: CenterPaneId
  /** 不含隐式 chat；chat 归属由 chatPaneId 表达 */
  tabIds: string[]
  /** 'chat' 或 tabIds 中的某个 id */
  activeTabId: string
}

export interface SessionCenterTabsState {
  /** 当前会话的完整非 chat Tab 集合；pane.tabIds 只保存归属与顺序 */
  tabs: Tab[]
  panes: CenterPaneState[]
  chatPaneId: CenterPaneId
  activePaneId: CenterPaneId
  orientation: CenterSplitOrientation
  /** 第一个 Pane 占总空间的比例，范围 0.25–0.75 */
  ratio: number
}
```

兼容旧状态时，新增的纯函数 `normalizeSessionTabState` 负责把旧结构：

```ts
{ tabs: Tab[], activeTabId: string }
```

迁移为：

```ts
{
  tabs,
  panes: [{ id: 'main', tabIds: tabs.map(t => t.id), activeTabId }],
  chatPaneId: 'main',
  activePaneId: 'main',
  orientation: 'horizontal',
  ratio: 0.5,
}
```

Tab 状态只在内存，没有历史持久化数据要迁移，但**所有 `{ tabs: [], activeTabId: 'chat' }` 字面量初始化点都要收敛到工厂** `createSessionCenterTabsState()`（`getSessionState`、`openSideTaskTabFor`、`openWorkspaceOverviewTabFor`、`openBrowserLiveTabFor`、`restoreSideTaskTabs`、`restoreSubagentTabs` 等处各有一份），否则漏一处就会在运行期拿到缺 `panes` 的对象。

### 4.2 状态不变量

`useCenterTabs` 的所有写操作必须保持以下不变量，并由单测覆盖：

1. `panes.length` 只能为 1 或 2。
2. 每个非 chat Tab 恰好出现在一个 Pane 的 `tabIds` 中。
3. `chatPaneId` 必须指向存在的 Pane。
4. Pane 的 `activeTabId` 必须是 `chat` 且该 Pane 拥有 chat，或者属于该 Pane 的 `tabIds`。
5. `activePaneId` 必须指向存在的 Pane。
6. Pane 不为空的条件：拥有 chat，或 `tabIds.length > 0`。源 Pane 在移动后变空时自动删除。
7. 移动主会话 Tab 时只更新 `chatPaneId`，不创建第二个 chat。
8. 同一 Pane 内 chat 始终视觉上排第一，不参与普通排序。
9. `ratio` 始终在 `0.25–0.75`，非法持久化值回退到 `0.5`。
10. 任何双 Pane 收敛为单 Pane 后，剩余 Pane 必须归一化为 `main`；`panes` 数组顺序始终等于视觉顺序。
11. `splitPane` 拆分时源 Pane 保持原 ID，新 Pane 固定为 `secondary`；左 / 上边缘拆分时把新 Pane 插入源 Pane 之前，右 / 下边缘拆分时插入之后。`ratio` 始终表示数组第一项占总空间的比例。
12. 所有会改动「当前激活 Tab」的写入点（composable 内部与模块级 `open*For`）都必须经过同一个 `activateInPane(paneId, tabId)`，不再有直接写 `state.activeTabId` 的分支（D17）。

### 4.3 Composable 接口

保留现有工厂签名兼容性，增加可选 `paneId`：

```ts
useCenterTabs(activeSessionId: Ref<string | null>, paneId?: CenterPaneId)
```

行为：

- 传 `paneId`：固定操作该 Pane，适用于 Pane 内组件。
- 不传：跟随当前会话的 `activePaneId`，适用于 TopNav 等全局入口。
- 新增 `allTabs`、`panes`、`activePaneId`、`chatPaneId`、`orientation`、`ratio` 等只读状态。
- 现有 `tabs / activeTabId / activeTab` 在 Pane 实例上返回该 Pane 视图；全局实例返回焦点 Pane 视图。

建议新增 API：

```ts
setActivePane(paneId: CenterPaneId): void
splitPane(tabId: string, edge: 'left' | 'right' | 'top' | 'bottom'): void
moveTabToPane(input: {
  tabId: string
  fromPaneId: CenterPaneId
  toPaneId: CenterPaneId
  targetTabId?: string
  place?: 'before' | 'after'
}): void
collapseToPane(paneId: CenterPaneId): void
closeSplit(): void
setSplitOrientation(orientation: CenterSplitOrientation): void
setSplitRatio(ratio: number): void
```

现有打开 API 需要补充三条规则：

1. **全局去重（按 `tab.id`）**：如果 Tab 已在另一 Pane 打开，则聚焦该 Pane 并激活现有 Tab，不新建重复 Tab。判定只看 `tab.id`，不看 `filePath`——`file:${workspaceRoot}:${filePath}`、`delivery:*`、`git-diff:*` 让同一路径可以对应多个合法 Tab（D18）。
2. **默认落点**：新 Tab 进入焦点 Pane；焦点 Pane 不存在时回退主 Pane。
3. **去重时的副作用保留**：命中已存在 Tab 时，`openFileTab` 继续 `version++` 强制重挂载、`openGitTab` 继续写 `gitRepoFocus.nonce`、`openBrowserLiveTab` 继续写或清 `browserLiveSessionId`。这些写入会连带把焦点切到该 Tab 所属 Pane——跨 Pane 打开 = 「聚焦另一屏并刷新内容」，不要为了「不打扰用户」而静默更新另一屏。`openSideTaskTab` 复用占位 Tab 时覆写 `contextMode / forkFrom` 的既有语义保持不变。

### 4.4 打开、关闭、移动的原子操作

#### 打开

```text
解析目标 Pane → 全局查找是否已存在 → 存在则跨 Pane 激活 → 不存在则创建并插入目标 Pane → 更新激活态 → notifyTabsChanged
```

> 注意：`__new_task__` 占位键 → 真实 sid 的整包迁移（首发消息落库后）是现有代码里另一个会改写 `SessionTabState` 的路径。实施步骤 1 收敛初始化点时必须一并核实：迁移必须是「整个状态对象引用搬迁 / 经工厂重建」，不能逐字段拷贝，否则新增的 `panes / chatPaneId / orientation / ratio` 会在此处丢失。

#### 关闭

- `chat` 不可关闭。
- 从所属 Pane 移除 Tab。
- 若关闭的是激活 Tab，按现有策略回退到同索引相邻 Tab，否则回退该 Pane 的 chat；若该 Pane 不拥有 chat，则回退到另一 Pane。
- 若 Pane 变空，删除 Pane 并聚焦剩余 Pane。
- `side_task` 关闭必须继续调用 `markSideTaskClosed`。

#### 跨 Pane 移动

`moveTabToPane` 必须一次原子完成：

1. 校验源、目标 Pane 和 Tab 存在，且源 Pane 确实是 Tab 当前归属。
2. 校验流式守卫（D19）：被移动 Tab 对应面板 `sending === true` 时拒绝移动并返回失败（调用方保持无副作用，不弹通知）；拖拽链路在 source 校验阶段即拦截，给禁止光标。
2. 从源 Pane 的 `tabIds` 移除。
3. 若移动 chat，更新 `chatPaneId`。
4. 按 `targetTabId + place` 插入目标 Pane；无目标时追加。
5. 目标 Pane 激活移动 Tab，`activePaneId` 指向目标 Pane。
6. 修复源 Pane 的 `activeTabId`。
7. 源 Pane 变空时删除源 Pane；若源 Pane 被删除，焦点保持目标 Pane。
8. 只调用一次 `notifyTabsChanged`。
9. **不得调用 `closeTab`**，否则会误写 side_task 关闭标记或触发错误回退。

#### 关闭分屏与窄窗收敛

`closeSplit()` 与 `collapseToPane(paneId)` 都必须保留全部 Tab，不得通过删除另一 Pane 来完成收敛：

- `closeSplit()`：保留视觉第一个 Pane，将第二个 Pane 的 `tabIds` 按原顺序追加；若第二个 Pane 拥有 chat，则转移 `chatPaneId`；激活态优先保留视觉第一个 Pane 当前激活 Tab；最终剩余 Pane 归一化为 `main`。
- `collapseToPane(paneId)`：保留指定焦点 Pane 及其激活 Tab，将另一 Pane 的非 chat Tab 按原顺序追加到焦点 Pane；必要时转移 `chatPaneId`；最终剩余 Pane 归一化为 `main`。
- 两个 API 都只调用一次 `notifyTabsChanged`，不触发 `markSideTaskClosed`。
- 单 Pane 归一化后，所有缓存中的 paneId、焦点引用和拖拽状态必须同步失效或更新，不能继续引用 `secondary`。

### 4.5 批量关闭的作用域

双 Pane 下，Tab 右键菜单的批量操作仅作用于当前 Pane：

- 关闭此屏所有文件
- 关闭此屏其他文件
- 关闭此屏右侧文件

单 Pane 时保持现有文案与行为。`side_task / subagent` 是否跳过继续沿用现有 `closeOtherTabs / closeRightTabs` 口径。

### 4.6 模块级入口与外部写入点

`useCenterTabs` 之外还有一组模块级函数会直接写 `sessionTabsMap`。Pane 改造必须逐个处理，不能留「默认写 main Pane」的裂缝：

| 入口 | 现状 | Pane 改造后 |
|---|---|---|
| `openSideTaskTabFor(parentSessionId, sideSessionId, title)` | 顶栏搜索等入口，显式按父会话写表 | 追加 `paneId?`，缺省 = 该会话焦点 Pane；去重按 `tab.id = side:{sid}` |
| `updateSideTaskTabTitleFor(parentSessionId, sideSessionId, title)` | 只改标题 | 无需 pane 参数（按会话 + tab 唯一命中） |
| `openWorkspaceOverviewTabFor(sessionKey?)` | 无会话时落 `__new_task__` | 落点改为传入的 `paneId`；新建态本身禁用分屏，等价于 main |
| `openBrowserLiveTabFor(sessionId, liveSessionId?)` | 画中画放大入口，按 sid 写表 | 追加 `paneId?`；命中已存在 `browser-live` 时同样覆写 `browserLiveSessionId` |
| `removeSessionTabsFor(sessionId)` / `resetCenterTabs()` | 整会话清理 | 无需改（清的是整个会话的 Pane 状态） |
| `resetNewTaskTabs()` | 只清占位键 | 无需改 |

> 占位键 → 真实 sid 的整包迁移（见 §4.4「打开」注）不属于本表入口，但同属「绕过状态机写 `sessionTabsMap`」的路径，实施时与初始化点同批收敛。

`TaskView` 一侧的外部写入点还有两个，必须一起收敛：

- `withChatInput`（添加到聊天 / 引用）按 `activeTabId` 取 `chatInputHandles`，取不到就 `activateTab('chat')`；分屏后要按焦点 Pane 取，兜底切到 chat 所属 Pane。
- `syncChatState` 回写 `todos / contextWindow / sending / pendingApprovals`；分屏后回写必须带 `paneId`，否则后台 Pane 的 `ChatPanel` 会覆盖焦点 Pane 的检查器数据。

## 5. 布局与组件改造

### 5.1 组件结构

```text
TaskView
└── task-container
    └── CenterPaneLayout
        ├── CenterPane (main)
        │   ├── CenterTabBar(paneId)
        │   └── CenterTabContainer(paneId)
        └── CenterPane (secondary，仅双 Pane 时)
            ├── CenterTabBar(paneId)
            └── CenterTabContainer(paneId)
```

建议新增：

- `desktop/src/components/center/CenterPaneLayout.vue`
- `desktop/src/components/center/CenterPane.vue`
- `desktop/src/utils/center-tab-drag.ts`
- `desktop/src/utils/center-split-layout.ts`

分隔条不新建 `useColumnResize.ts`：工作区已有三处同类实现可直接照抄手法——`TaskIndexPanel.vue`（`col-resize`）、`TaskInspector.vue`（`col-resize`）、`TerminalPanel.vue`（`row-resize`），都是「pointerdown 记起点 + pointermove 更新 + `document.body.style.cursor` + pointerup/blur 复位」。分屏只有一根分隔条，先在 `CenterPaneLayout.vue` 内实现即可，重复第三次再抽取。

### 5.2 TaskView 布局

保留 `.task-layout` 的左栏 / 中央 / 右栏结构，只替换中央区内部：

```html
<div class="task-container">
  <CenterPaneLayout
    :panes="panes"
    :active-pane-id="activePaneId"
    :orientation="orientation"
    :ratio="ratio"
    @focus-pane="setActivePane"
    @ratio-change="setSplitRatio"
    @orientation-change="setSplitOrientation"
    @close-split="closeSplit"
  >
    <!-- 两个 Pane 的 TabBar + Container -->
  </CenterPaneLayout>
</div>
```

CSS 要求：

- 左右布局：`flex-direction: row`。
- 上下布局：`flex-direction: column`。
- 分隔条尺寸：视觉为 2px 细线（左右布局宽 2px，上下布局高 2px；2026-12-10 由 6px 改细），可拖拽热区由透明伪元素沿主轴外扩至约 10px。
- Pane 必须设置 `min-width: 0; min-height: 0; overflow: hidden`。
- 分隔条使用 `cursor: col-resize / row-resize`，拖动期间临时设置 `user-select: none`。
- 比例更新使用 `requestAnimationFrame` 节流；`pointerup / pointercancel / blur` 必须结束拖动。
- 分隔条支持键盘方向键调整比例，并带 `role="separator"`、`aria-orientation`、`aria-valuenow`。

### 5.3 CenterTabBar 与 CenterTabContainer

单 Pane 时保留现有 `tabs.length > 1` 才显示 Tab 栏的条件；进入双 Pane 后，每个 Pane 都始终渲染自己的 Tab 栏，即使该 Pane 当前只有一个 Tab，也必须保留标题作为拖拽与移动入口。

`CenterTabContainer` 现有 props 已含 `tabs / activeTabId / sessionId / fileProvider / gitProvider / executionMode / workspace / agentRunning`，改造时只需新增 `paneId`，并把**尚未带 pane 维度的分支 key** 补齐（`ChatPanel` 分支目前无 key，`FileViewer / FileDiffViewer / SideChatPanel / SubagentChatPanel` 用的是 `activeTabId`）：

```ts
paneId: CenterPaneId   // 新增，其余 props 保持不变
```

保留现有 `KeepAlive :max="20"`。为防止跨 Pane 移动后复用陈旧缓存实例：

- 所有分支 key 统一为 `${paneId}:${tab.id}:${tab.viewVersion ?? 0}`；`FileManagerPanel / GitManagerPanel / RunTracePanel` 现有的 `sessionId` / `workspaceRoot` 维度保留，不要用 paneId 顶掉。
- Tab 增加可选 `viewVersion`，跨 Pane 移动时递增；`FileViewer` 现有的 `version` 语义保持不变，用于重复打开时强制刷新。
- 跨 Pane 移动允许 remount；草稿等需要保留的状态必须进入按 sessionId 存储的状态层，不能依赖组件实例。`ChatInput` 的草稿键已经是会话维度（`s:${sid}` / `side:${sid}` / `new`），无需加 pane 维度。
- **流式与 remount 的冲突由 D19 消解**：key 含 paneId 意味着跨 Pane 移动必然换实例，而 `useChat` / 边路面板的 `sending / startedAt / switchingSession` 是实例级状态——流式中禁止移动（D19），非流式状态丢失（滚动位置等）按 D8 不承诺。实施时不得以「移动后恢复流式状态」为由给 useChat 加绑定入参（§7.2 范围修正依然成立）。

### 5.4 单例 Tab 类型风险

以下类型需要额外验证双实例安全：

| 类型 | 风险 | MVP 处理 |
|---|---|---|
| `chat` | 全局 active 状态、`syncChatState` 回写、输入 focus handle | 不新增 `MainChatPane` 全量私有上下文，只覆盖 pane 相关的 4 个键，见 §7.1 |
| `browser_live` | `onActivated / onDeactivated` 管理直播意图，缓存实例可能重复；`browserLiveSessionId` 被另一屏的清空 | key 带 paneId；仅焦点 Pane 的激活实例持有意图；`openBrowserLiveTab` 的清空/覆写只作用于自己命中的 Tab |
| `workspace_overview` | 激活时重复加载 | 允许两个不同 Tab，但同一 Tab 不双开；重复加载可接受，补测试 |
| `file_manager / git` | key 已带 sessionId / workspaceRoot，但 Pane 内可能调用全局 Tab API | 所有 Pane 内调用必须携带 paneId；`gitRepoFocus.nonce` 递增会聚焦所属 Pane |
| `side_task / subagent` | 父会话来源与已读状态 | 显式传父 sessionId 与 paneId，已读跟随焦点 Pane |

## 6. Tab 拖拽详细设计

### 6.1 拖拽载荷

继续使用现有 MIME（只用于判型与光标效果，不承载数据）：

```text
application/x-mao-tab-reorder
```

跨 Pane 载荷放在 `desktop/src/utils/center-tab-drag.ts` 的**模块级状态**：

```ts
interface CenterTabDragState {
  v: 1
  tabId: string
  sourcePaneId: CenterPaneId
  sessionKey: string
  /** drop 一次性消费后置空，避免陈旧载荷参与下一次判定 */
  active: boolean
}
```

约束（与 2026-11-08 排序方案 D2 / F9 一致）：

- `dragstart` 前置校验（D19）：源 Tab 对应面板 `sending === true` 时不写拖拽状态、不进入拖拽（`draggable` 同步置否，呈现禁止光标）；chat / side_task / subagent 面板均适用。
- `dragstart`：写模块级状态 + `setData(TAB_REORDER_MIME, tabId)` + `effectAllowed = 'move'`；`dataTransfer` 里的值只用于让 `dragover` 的 `types.includes` 判型通过，读不读得到不影响业务。
- 不写 `text/plain`，避免拖进输入框时被当成文本粘贴。
- `dragover` 处于 protected mode，只检查 `dataTransfer.types`，从模块级状态读 `sourcePaneId` 决定「同 Pane 排序」还是「跨 Pane 移动」的视觉反馈。
- `drop` **不调用 `getData`**：直接读模块级状态，校验 `active === true`、`sessionKey` 匹配当前父会话、`tabId` 仍在源 Pane 的 `tabIds` 中。
- 校验失败、`dragend / dragleave / Esc / window blur` 都要清空模块级状态（复用现有 `onTabDragend`、`onWindowDragEnd` 兜底）。
- `sessionKey` 使用父会话 ID 字符串；新建态不参与分屏，也不生成跨 Pane 载荷。
- 工作区文件拖入继续使用 `application/x-mao-entries / application/x-mao-paths`，两类 MIME 判型互斥。

`center-tab-drag.ts` 集中：

- MIME 常量与模块级 `dragState`
- `beginCenterTabDrag / readCenterTabDrag / clearCenterTabDrag`
- `hasCenterTabDragPayload(dataTransfer)`（只查 types，供 dragover 用）
- `edgeFromPoint(rect, x, y, threshold)`

> 不要按旧稿改成「JSON 载荷 + drop 阶段 `getData`」：F9 已明确 `drop` 不依赖 `getData`，且 `CenterTabBar` 的 F1/F2 源码级断言锁定了现有早退顺序，改契约会连带推翻已验收的排序链路。

### 6.2 单 Pane：拖到边缘创建第二 Pane

`CenterPaneLayout` 在单 Pane 内容区显示四个边缘落点：

- 左、右：创建左右分屏。
- 上、下：创建上下分屏。

交互规则：

1. 只有当前会话至少有两个不同 Tab 时才允许创建分屏。
2. ~~被拖动 Tab 的面板未处于流式（D19）；流式中边缘落点不显示。~~（2026-12-10 完全放开：流式连续性不依赖面板实例——WS 事件走模块级单例直达 Pinia store、订阅 owner 按会话固定（D20）、审批队列模块级；remount 只丢实例级 UI 状态（startedAt 计时 / 滚动位置），重挂载由 useChat 会话 watcher 从 store 相位恢复 sending。D19 注册表已删除。）
2. 边缘触发带宽按容器主轴 1/3 比例（左右按宽度、上下按高度各自换算；2026-12-10 由固定 28px 改为比例触发，用户反馈固定窄条触发区过小）；避免与 Tab 栏排序区域重叠。
3. `dragover` 命中边缘后显示对应方向的高亮浮层。
4. `drop` 调用 `splitPane(tabId, edge)`。
5. 新 Pane 激活被拖动 Tab；源 Pane 激活剩余 Tab 或 chat。
6. 如果被拖动的是唯一非 chat Tab 且源 Pane 不拥有 chat，源 Pane 变空，分屏不成立；此时按无效落点处理。
7. `dragleave / dragend / Esc` 清除所有边缘高亮。

### 6.3 双 Pane：移动到另一 Pane

目标落点：

1. 目标 Pane 的某个 Tab：按现有中点算法插入 `before / after`。
2. 目标 Pane Tab 栏空白：追加到末尾。
3. 目标 Pane 内容区：追加到末尾并激活。

目标 Pane 只有 chat 时也是合法落点。`CenterTabBar` 的栏根 drop 对 Tab MIME 先读模块级拖拽状态并校验（`active`、`sessionKey`、源归属）；当 `sourcePaneId !== targetPaneId` 时，即使 `lastNonChatTabId()` 为 `null` 也必须接受并追加，不能复用“同 Pane 排序找不到末位非 chat Tab 就拒绝”的早退条件。同 Pane 排序继续沿用现有非 chat 末位锚点。

另外两处 `chat` 早退要区分「作为排序落点」与「作为拖动源」：

- `onTabDragover / onTabDrop` 的 `tab.type === 'chat'` 早退（2026-11-08 F2）保持不动——chat 仍不是排序落点。
- `onTabDragstart` 的 chat 早退要放开（`draggable` 条件同步改为「非新建态且可移动」），否则 D4 的「chat 可跨 Pane 移动」无法实现。

行为：

- 跨 Pane 移动一律使用 `move` 光标效果。
- 目标 Pane 高亮边框；插入位置显示 2px 指示线。
- 移动后焦点切换到目标 Pane。
- 不允许把 Tab 拖到自己所在 Pane 后产生复制；同 Pane 仍走现有 `reorderTab`。
- chat 可拖动到另一 Pane，但同 Pane 内不参与排序；chat 仍不可作为普通重排目标。

### 6.4 最后一个 Tab 被拖走

空 Pane 判断必须包含 chat 归属：

```text
pane 为空 = pane 不拥有 chat 且 pane.tabIds.length === 0
```

- 源 Pane 为空时，`moveTabToPane` 删除源 Pane。
- 若源 Pane 是当前焦点 Pane，焦点转到目标 Pane。
- UI 根据 `panes.length === 1` 自动收起分屏，不需要额外“关闭空 Pane”事件。

### 6.5 右键菜单与可访问性

拖拽是主交互，同时提供可发现性和键盘替代入口：

- 非 chat Tab 右键菜单在双 Pane 时增加“移到另一屏”。
- 单 Pane 时增加“向右拆分 / 向下拆分”；当前方向不允许的拆分项禁用。
- ~~工具栏提供「切换上下 / 左右布局」和「关闭分屏」图标按钮。~~（2026-12-10 移除：用户反馈分隔条中部图标遮挡内容、突兀；方向切换 / 关闭分屏暂无替代入口，若需恢复建议改放 Tab 栏右键菜单）
- 所有新增图标按钮必须带 `aria-label` 或 `title`，文案与实际行为一致。
- chat 仍不提供关闭操作；如提供拆分菜单，只能包含移动 / 拆分，不能包含关闭。

## 7. 聊天会话与 WebSocket 隔离

### 7.1 宿主与上下文：只覆盖 pane 相关键，不全量下沉

现状是 `TaskView` 单向 provide + `ChatPanel` 20+ 个 inject，并且 `syncChatState` 反向回写。把整套上下文下沉进 `MainChatPane` 的收益不足以抵消漏项风险（漏传任一 `newTask*` 键，`ChatPanel` 的 `inject(...)!` 会直接运行时报错），因此改为「`TaskView` 继续 provide 全量，`MainChatPane` 只覆盖必须按 Pane 隔离的键」：

| 键 | 现状 | 分屏后归属 |
|---|---|---|
| `currentPhase` | `TaskView` ref，`ChatPanel` 直接写 | Pane 私有；`TaskView` 的 `currentPhase` 只代表焦点 Pane |
| `syncChatState` | 回写 `workspace / agentName / todos / contextWindow / sending / pendingApprovals` | **直接采纳，不过滤**：chat 全局唯一（D4）→ 全程只有一个 `ChatPanel` 实例 → `syncChatState` 只有一个调用方，不存在「后台 Pane 覆盖检查器」的场景；且 §8.2 已将检查器投影改为先读 Store，不依赖这份回写。无需 paneId 上报 |
| `chatFocusInput` / `chatPrefillInput` | 单例 ref | 按 Pane 存 handle，全局入口取焦点 Pane |
| `registerChatInput` / `unregisterChatInput` | 按 tabId 注册（`'chat'` / `'side:123'`，全局唯一） | 注册表增加 `paneId` 归属，供 `withChatInput` 路由 |
| 其余（`agentId` / `executionMode` / `permissionLevel` / 12 个 `newTask*` / `initialLoading` / `taskIndexError` / `openSideTask` / `openBrowserLive`） | `TaskView` provide | 不动，两个 Pane 共享（D3：同一父会话） |

`MainChatPane.vue` 因此是个**薄壳**：持有 `paneId`，用 `provide` 覆盖上表 pane 相关键（`currentPhase` / `chatFocusInput` / `chatPrefillInput`，外加输入注册表的 pane 归属），其余透传。它的职责是「让同一份 `ChatPanel` 知道自己属于哪一屏」，不是重建一套上下文。

检查器不再依赖「最后哪个聊天面板同步过全局状态」：`TaskView` 的 `inspectorTodos / inspectorContextWindow / inspectorPhase` 改为按 `inspectorTarget.sessionId` 优先读 session Store，缺省才回退焦点 Pane 的 `syncChatState` 快照。

`TaskView` 保留：Pane 布局与焦点、检查器目标解析、文件 / Diff / 边路任务打开回调、工作区级导航、`withChatInput` 路由。

### 7.2 useChat 的会话绑定边界（范围修正）

原文要求给 `useChat` 增加 `options.sessionId` 并消除所有全局 `activeSessionId` 读取。按当前代码复核，这项改造 MVP **不需要**：

- 主会话 Tab 全局唯一（D4），`ChatPanel` 只有一个实例；`SideChatPanel / SubagentChatPanel` 不走 `useChat`，各有自己的 `sending` 与订阅。
- 两个 Pane 共享同一父会话（D3），`sessionStore.activeSessionId` 始终等于父会话，分屏不改变它。
- 唯一会改活动会话的路径是新建态首发落库（`useChat` 内 `sessionStore.setActiveSession`），而 D5 已禁用新建态分屏。

所以 MVP 采用「`useChat` 保持现有全局绑定 + 下列硬约束」，把预算留给 §7.6：

1. 分屏期间不得调用 `sessionStore.setActiveSession(null)`，也不得切换到另一个父会话；工作区级导航前先 `closeSplit()`（§7.3）。
2. `sending` 是实例级单值，注释已自述「shared by all sessions」；分屏后仍只有一个实例，保持现状，不引入按 sid 的 Map。
3. 残留风险：后台 Pane 的 `ChatPanel` 若仍持有 `chatFocusInput`，全局「聚焦输入框」会聚焦到非焦点屏。由 §7.1 的按 Pane handle 解决，不改 `useChat`。

若将来放开「两个主会话同时可见」或让边路面板复用 `useChat`，需一并改造（本次不做，列在此处避免重复调研）：`sessionId / sending / sendingSessionId / startedAt / switchingSession / historyLoadError / olderLoadError`、`fetchMessages / retryHistoryLoad / loadOlderMessages / loadNewerMessages / fetchTodos`、发送 / 停止 / 重试 / 编辑重发、保存确认与耗时、入队、问题回答、清理。

### 7.3 工作区级新建会话

两个 Pane 不引入各自独立的父会话。以下操作仍是工作区级操作：

- 左侧“新建任务”
- 切换到另一个左侧会话
- 删除当前会话

执行这些操作前先收起分屏，再走现有路由 / 会话切换流程，避免两个 Pane 分属不同父会话。

普通发送、恢复会话、加载历史不得改变全局活动会话。

### 7.4 ChatPanel 私有状态

真需要按 Pane 隔离的只有「由任务栏 / 顶栏等全局入口触发」的几项，其余按会话或按 tab 隔离的现状已经够用：

| 状态 | 现状键 | 分屏后 |
|---|---|---|
| 输入注册 key | `ChatInput.registerKey`：主会话缺省 `'chat'`，边路传 `tabId`（`side:123`） | **不变**。tab 全局唯一，不需要 pane 维度 |
| 草稿键 | 主会话 `s:<sessionId>` / 新建 `new`；边路 `side:<sideSessionId>` | **不变**。会话维度天然隔离 |
| `chatFocusInput / chatPrefillInput` | 单例 ref | 改为按 Pane 存 handle |
| `currentPhase` | `TaskView` ref | Pane 私有（紧跟本 Pane 的 chat 状态），`TaskView` 只镜像焦点 Pane |
| compaction、progress note、streaming、LLM retry、pending question、execution error | `ChatPanel` 实例内 state | **流式中不变（D19 禁移兜底）；非流式跨 Pane 移动允许丢失**。chat 唯一 → 平时单实例；但跨 Pane 移动会 remount（key 含 paneId），实例级状态（`sending / startedAt / switchingSession`、滚动游标）不承诺恢复——这正是 D19 在流式期间禁止移动的原因。边路面板（各有自己的 `sending`）同理适用 D19 |
| 自动滚动与历史加载游标 | `useChatScroll` 实例内 state | **不变**，同上 |
| `QueuePanel` 的 `sessionId` | 已支持 prop | 传绑定 sid 即可，无需 pane |

### 7.5 SideChatPanel / SubagentChatPanel

- `SideChatPanel` 显式接收父会话来源与 `paneId`；父会话来源用于「fork / 新建边路」的归属，`paneId` 用于打开 Tab 与焦点。
- `SubagentChatPanel` 继续使用显式 `childSessionId`，补充 `paneId` 用于焦点与打开 Tab 路由。
- 边路任务已读状态跟随“焦点 Pane 的激活 Tab”，不再通过全局唯一 `activeTabId` 推断。
- 后台 Pane 的边路任务完成时仍标记未读；用户切到对应 Pane 并激活 Tab 时清除。
- 两者各自的 `subscribe / unsubscribe` 调用点都要迁移到 §7.6 的 owner 版本（含占位 Tab 升级为真实 sid 后的一次性迁移）。

### 7.6 WebSocket 订阅引用计数

保留模块级单例 socket，将订阅集合改为：

```ts
const subscriptionRefCounts = new Map<string, number>()
const sessionOwners = new Map<string, Set<string>>()
const subscribedSessionIds = new Set<string>()
```

接口：

```ts
subscribe(sessionId: string, ownerId: string): Promise<boolean>
unsubscribe(sessionId: string, ownerId: string): Promise<boolean>
```

`ownerId` 示例（**主会话 owner 不含 paneId**（D20）：chat 全局唯一，若 owner 带 paneId，跨 Pane 移动 chat 会触发「退订旧 owner → 订阅新 owner」的引用计数抖动；主会话与边路面板共享同 sid 的场景靠 owner 集合去重覆盖）：

- `main:chat`：主会话面板（固定，跨 Pane 移动不变）
- `side:<sideSessionId>`：边路任务面板
- `subagent:<childSessionId>`：子代理面板

系统级订阅策略：

- 删除 `useStreamWS` 在 `side_session_created`、`subagent_session_created`、`subagent_followup_created` 事件分支中的隐式 `subscribe(...)`，由 `SideChatPanel / SubagentChatPanel` 的 owner 全权负责订阅生命周期。
- 占位 Tab 的 `sideSessionId <= 0` 时不订阅；占位 Tab 更新为真实 sid 后，由面板 owner 订阅真实 sid。
- 当前 `subscribe / unsubscribe` 调用点共 11 处，改造时必须逐个带 owner：
  - `useChat`：`subscribe(sid)` 3 处、`unsubscribe` 2 处 → 主会话面板 owner。
  - `SideChatPanel`：建会话后 1 处、`onActivated` 后 1 处、卸载 1 处。
  - `SubagentChatPanel`：挂载 1 处、卸载 1 处。
  - `useStreamWS` 事件分支 3 处（见上条，全部删除）。
- 面板卸载、Tab 关闭、会话删除时，通过对应 owner 退订；不得在事件分支中直接操作无 owner 的全局订阅。

规则：

1. 同一 owner 对同一 sid 只计一次（`Set<ownerId>` 去重）。
2. 引用计数 `0 → 1` 时才向服务端发送 subscribe。
3. `1 → 0` 时才发送 unsubscribe。
4. 重连时遍历 `subscribedSessionIds`，每个 sid 只补订一次；`handleAuthenticated` 现在的实现是「`subscribedSessionIds` + 当前 activeSessionId 重建」，改造后要改为「按 `subscriptionRefCounts` 的 key 重建」，否则重连会丢掉边路面板的订阅。
5. 发送失败不得提前提交不可恢复的计数：`subscribe` 目前先 `set` 再 `sendReliable`，实现口径统一为 **await `sendReliable`，最终失败时回滚计数**，由重连补订兜底（规则 4）；不另造 pending 状态或第二套重试队列（与规则 8 的 `sendReliable` 复用一致）。
6. `disconnect` / 登出清理要同时清空 `subscriptionRefCounts`、`sessionOwners`、`subscribedSessionIds`；注意现有清理路径会用 `subscribedSessionIds` 关闭 Electron 端 MCP 连接，清空顺序要保留这一行为。
7. 主面板与边路面板可能共享同一个 sid（例如边路会话与其轨迹面板、占位 Tab 迁移前后），引用计数必须覆盖这种情况；不能靠「一类面板只会开一个」来简化退订。
8. `sendReliable` 已具备重试语义，优先复用它而不是新造一条重试队列（与规则 5 的统一口径配套）。

前端继续按帧 `sessionId` 写入 Store。Store 已按 sessionId 分 Map，面板只读取绑定 sid 的投影。

## 8. 焦点、检查器与全局入口

### 8.1 焦点 Pane

- 点击 Tab、点击 Pane 内容、拖动分隔条、跨 Pane 移动成功后，更新 `activePaneId`。
- 焦点变化不改变任何 Pane 的会话绑定。
- `notifyTabsChanged` 持久化焦点 Pane 的激活 Tab。
- 窗口失焦或拖动结束时清临时高亮，不改变 Pane 归属。

### 8.2 检查器

`inspectorTarget` 改为从焦点 Pane 的激活 Tab 解析，函数签名保持现有 `resolveInspectorTarget(tab, scope)`（`scope` 为 `mainSessionId / sideTasks / subagents`），只把入参换成焦点 Pane 的 `activeTab`：

```ts
resolveInspectorTarget(focusedPane.activeTab, sessionContext)
```

文件 / Diff Tab 展示文件目标；主会话 / 边路 / 子代理 / 轨迹 Tab 展示对应会话目标（现有 `inspector-target.ts` 已覆盖这些类型，不需要重写判定）。后台 Pane 不抢占检查器。

同时把检查器的 4 个投影改为「先 Store、后回退」：`inspectorPhase / inspectorTodos / inspectorContextWindow` 按 `inspectorTarget.sessionId` 从 session Store 读取，缺省才回退焦点 Pane 的 `syncChatState` 快照；`sending / pendingApprovals` 不再参与检查器渲染。

### 8.3 快捷键

- 现有 `Ctrl/Cmd+Alt+←/→` Tab 循环仅在焦点 Pane 内执行。
- 输入焦点守卫、`e.repeat` 守卫、空 Pane 守卫保持不变；`isTypingTarget` 口径（含 `contenteditable`）已有三处一致性断言，不要另起口径。
- 分隔条键盘事件不冒泡为 Tab 切换。
- MVP 不新增全局分屏快捷键，避免浏览器 / 系统 / Electron 快捷键冲突。

### 8.4 添加到聊天

“添加到聊天”的目标不是任意焦点 Pane，而是唯一拥有主会话 Tab 的 Pane。入口是 `TaskView` 的 `withChatInput(apply)`：

```ts
// 现状：按全局 activeTabId 取 handle，取不到就 activateTab('chat')
const handle = chatInputHandles.value[activeTabId.value]
```

分屏后改为：

1. 先取焦点 Pane 的激活 Tab handle；
2. 取不到则取 chat 所属 Pane 的 `'chat'` handle；
3. 需要切 Tab 时只在 chat 所属 Pane 内切，并先 `setActivePane(chatPaneId)`。

若当前 Pane 已经是聊天 Pane，则直接聚焦输入框（`chatFocusInput` 取焦点 Pane 的 handle）。

### 8.5 其他全局入口

- TopNav 的 `paletteCenterTabs = useCenterTabs(...)` 不传 `paneId`，默认跟随焦点 Pane；命令面板里的「打开 / 关闭 Tab」因此作用于焦点屏。
- Pane 内的 `FileViewer / FileDiffViewer / ToolCallCard / MessageBubble / FileChangePanel / GitManagerPanel` 等组件不得直接使用全局默认 Pane；必须从 Pane 上下文注入 `paneId` 并传给 `useCenterTabs`。当前调用点共 6 处（上述文件 + `TopNav`），改造时按此清单逐个带 `paneId`。
- 工作区文件拖入 Tab 栏时，文件进入该 Tab 栏所属 Pane。

## 9. 持久化、移动端与窄窗口

### 9.1 持久化

MVP 新增 `center-split-layout.ts`，仅保存：

```ts
interface PersistedCenterSplitLayout {
  v: 1
  orientation: 'horizontal' | 'vertical'
  ratio: number
}
```

存储 key 建议：

```text
mao:center-split-layout:v1
```

规则：

- 使用现有 `safeSetItem / safeRemoveItem`（`desktop/src/utils/safe-storage.ts`）。
- 不保存 Tab 成员、顺序、`activePaneId`、会话内容、delivery URL 或 token。
- 比例读取后钳制到 `0.25–0.75`，非法值回退 `0.5`。
- 刷新后默认单 Pane，方向与比例偏好供下次分屏使用。
- 现有 `center-active-tab.ts` 与 `PersistedActiveTab` 格式不变：`notifyTabsChanged` 继续只记录「焦点 Pane 的激活 Tab」，`recordActiveTabFor` 的占位键 / 边路锚点口径不变。
- 登出 / 换号调用 `resetCenterTabs()` 清内存 Pane 状态；同时保留现有的 `clearAllPersistedActiveTabs()`（激活态 key 不含用户维度，不清会在换号后激活同 ID Tab）。设备级布局偏好可保留，但不包含账号数据。

#### 9.1.1 Pane 归属持久化（2026-12-10 修订，取代 D14「Pane 成员不持久化」）

方案 `docs/plan/2026-12/2026-12-10-center-pane-persistence-technical-design.md`：新增按会话 key `mao:center-panes:{sid}`（`center-panes.ts`），保存双 Pane 的可还原 Tab 归属（side / subagent / trace；chat 不进 tabIds，归属由 `chatPaneId` 表达）、各 Pane 激活态与焦点 Pane。刷新 / 冷启动后经 `applyPersistedPanes` 统一套用；文件类 Tab 仍不重建、不参与还原。还原链执行期间打开「还原窗口」抑制中间态落盘。`notifyTabsChanged` 非窗口期随写点收敛落盘；secondary 过滤后无 Tab 且不拥有 chat 时删 key。`removeSessionTabsFor` 删会话时同步删该 key（在 `has()` 判断之前），登出 / 换号经 `clearAllPersistedCenterPanes()` 清理。窄窗（≤768 移动断点）刷新仍收敛单屏，拉宽不自动恢复。

### 9.2 分屏可用条件

同时满足以下条件才允许分屏：

- 非安卓 Capacitor：`!isAndroidCapacitor()`。
- 非新建态：父会话已存在。
- 中央区域宽度至少 960px。
- 中央区域高度至少 560px。
- 当前会话至少两个不同 Tab。

条件不满足时：

- 隐藏或禁用分屏菜单项与工具栏按钮。
- 边缘拖拽不显示分屏落点。
- 已经分屏的窗口缩到阈值以下时，调用 `collapseToPane(activePaneId)`：保留焦点 Pane 及其激活 Tab，将另一 Pane 的非 chat Tab 按原顺序追加到焦点 Pane，必要时转移 `chatPaneId`，最后归一化为 `main`；不得删除另一 Pane 的 Tab。
- 收敛后清空拖动状态、边缘高亮和分隔条临时样式。
- 重新拉宽后不自动恢复分屏，由用户显式触发。

### 9.3 移动端

- `≤768px` 继续使用左侧任务栏抽屉，默认收起。
- 安卓 Capacitor 即使横屏或连接外接键盘也不开放 MVP 分屏。
- 保留 `100dvh`、软键盘避让、顶栏显示等现有行为。
- 单 Tab 点击、中键关闭、右键菜单、命令面板行为不变。

## 10. 改动文件清单

| 文件 | 改动 | 必须 |
|---|---|---|
| `desktop/src/types/file-browser.ts` | 新增 Pane 状态类型，重构 `SessionTabState`，Tab 增加 `viewVersion` | 是 |
| `desktop/src/composables/useCenterTabs.ts` | Pane 状态机、按 `tab.id` 全局去重、拆分 / 移动 / 关闭、焦点解析、`notifyTabsChanged` 收尾；模块级 `open*For` 入口补 `paneId` | 是 |
| `desktop/src/components/center/CenterPaneLayout.vue` | 新增：双 Pane 布局、边缘落点、分隔条、方向切换、关闭分屏 | 是 |
| `desktop/src/components/center/CenterPane.vue` | 新增：单 Pane 组合与焦点包装 | 是 |
| `desktop/src/components/center/CenterTabBar.vue` | Pane 感知、模块级拖拽状态、跨 Pane drop、右键移动菜单、chat 可拖不可关（保留 F1/F2 早退顺序） | 是 |
| `desktop/src/components/center/CenterTabContainer.vue` | 接收 paneId，分支 key 带 paneId/viewVersion，保持每 Pane KeepAlive | 是 |
| `desktop/src/views/task/TaskView.vue` | 替换中央区、焦点 Pane 接线、检查器 / 快捷键 / `withChatInput` / 文件打开路由 | 是 |
| `desktop/src/utils/inspector-target.ts` | 入参换为焦点 Pane 的激活 Tab；判定逻辑不动 | 是 |
| `desktop/src/utils/center-tab-drag.ts` | 新增：MIME、模块级拖拽状态、边缘判定 | 是 |
| `desktop/src/utils/center-split-layout.ts` | 新增：方向 / 比例持久化与校验 | 是 |
| `desktop/src/components/chat/MainChatPane.vue` | 新增：薄壳宿主，只覆盖 `currentPhase / syncChatState / chatFocusInput / chatPrefillInput` | 是 |
| `desktop/src/components/chat/ChatPanel.vue` | 按 paneId 上报 `syncChatState`、按 paneId 注册 focus handle；不改会话绑定 | 是 |
| `desktop/src/composables/useChat.ts` | 保持全局绑定，仅补「分屏期间不得切父会话」的守卫（D9 / §7.2）；不改实例级状态、不恢复流式状态（D19 禁移兜底） | 否（守卫可选） |
| `desktop/src/composables/useStreamWS.ts` | 订阅引用计数、失败重置、重连补订、删除事件分支隐式订阅 | 是 |
| `desktop/src/components/chat/ChatInput.vue` | 无需改（`registerKey` 已全局唯一），仅在 `TaskView` 注册表补 `paneId` 归属 | 否 |
| `desktop/src/components/chat/SideChatPanel.vue` | 显式父会话与 paneId、订阅迁移到 owner 版 | 是 |
| `desktop/src/components/chat/SubagentChatPanel.vue` | 显式 paneId、订阅迁移到 owner 版 | 是 |
| `desktop/src/components/center/FileViewer.vue`、`FileDiffViewer.vue`、`chat/ToolCallCard.vue`、`chat/MessageBubble.vue`、`chat/FileChangePanel.vue`、`common/TopNav.vue` | 6 处 `useCenterTabs` 调用携带 paneId | 是 |
| `desktop/src/composables/useCenterTabs.test.ts` | 现有测试（closeOtherTabs / 激活持久化 / 新建态占位 / 轨迹 / git id 隔离）是回归基线，在此基础上补 Pane 状态机用例 | 是 |
| `desktop/src/components/center/center-tab-efficiency.test.ts` | 更新 F1/F2/F9 源码级断言（早退顺序、`draggingTabId` → 模块级状态），保留 MIME 互斥断言 | 是 |
| `desktop/src/composables/useChat.test.ts` | 现有测试保持通过；MVP 不新增双实例用例（§7.2） | 否 |
| `desktop/src/composables/useStreamWS.test.ts` | 引用计数、owner 去重、重连补订、隐式订阅移除 | 是 |
| `tests/desktop-tab-split.spec.ts` | 桌面分屏 E2E | 是 |
| `tests/desktop-tab-split-mobile.spec.ts` | 移动降级 E2E | 是 |
| `tests/playwright.layout.config.ts` | 扩 `testMatch`，把纯几何用例（分隔条比例、最小宽高）挂到不连后端的布局配置 | 按需 |

通常不需要修改：

- `backend-ts/**`
- 数据库迁移
- `desktop/electron/**`
- `android/**`
- `desktop/src/utils/center-active-tab.ts`
- `desktop/src/utils/safe-storage.ts`
- `desktop/src/composables/usePanelLayout.ts`（`isMobileDevice()` 的 768 断点继续复用）
- `desktop/src/types/chat.ts` 与各 Tab 内部状态模型

## 11. 实施顺序

### 步骤 1：状态机与纯逻辑

0. **前置 spike（半天内）**：验证 `desktop-visual` 页面级 mock 能否模拟同一页面双面板同时收流（「同时流式」「滚动隔离」两条 E2E 依赖它）；mock 不通则改走连隔离后端的 desktop project（注意共享种子库、串行 worker），并在实施前确定 E2E 归属，避免写到一半发现放不进任何 project。
1. 新增 Pane 类型与旧状态迁移函数。
2. 改造 `useCenterTabs` 的状态读写，保持单 Pane 行为不变；**先跑现有 `useCenterTabs.test.ts` 全绿**再往下做。
3. 核实 `__new_task__` 占位键 → 真实 sid 的整包迁移路径（§4.4「打开」注）：确保迁移经工厂 / 整对象搬迁，不逐字段拷贝。
4. 实现 `splitPane / moveTabToPane / collapseToPane / closeSplit / setActivePane`。
5. 实现按 `tab.id` 全局去重、空 Pane 自动删除与单 Pane 归一化。
6. 实现流式守卫（D19）：`moveTabToPane / splitPane` 与拖拽 source 校验接入 `sending` 检查。
7. 给模块级 `open*For` 入口补 `paneId` 解析（§4.6）。
8. 补齐状态机单测（含流式禁移、占位键迁移保留 Pane 状态）。

### 步骤 2：拖拽契约与布局

1. 新增 `center-tab-drag.ts`（模块级拖拽状态，不引入 JSON 载荷）。
2. 新增 `CenterPaneLayout / CenterPane`。
3. 改造 `CenterTabBar`：Pane 感知、放开 chat 的 `draggable` 与 dragstart 早退、跨 Pane drop 与菜单；保留 F1/F2 早退顺序。
4. 在 `TaskView` 接入双 Pane 布局。
5. 实现分隔条、方向切换、关闭分屏和窄窗口降级。

### 步骤 3：聊天面板隔离

1. 新增 `MainChatPane` 薄壳，只覆盖 `currentPhase / chatFocusInput / chatPrefillInput`（`syncChatState` 直接采纳，不做 paneId 包装，见 §7.1）。
2. 改造 `ChatPanel` 注册 handle 时带 pane 归属（不改 `useChat` 会话绑定，`syncChatState` 不改）。
3. 改造 SideChatPanel / SubagentChatPanel 的父会话与 paneId 传递。
4. 实现 WS 订阅引用计数（主会话 owner 固定 `main:chat`，D20），并同批改造事件分支隐式订阅、占位 Tab 迁移与 `handleAuthenticated` 重连重建。

### 步骤 4：焦点语义与全局入口

1. 检查器、Tab 快捷键、`withChatInput`、文件打开跟随焦点 Pane。
2. Pane 内组件统一注入 paneId（6 处调用点）。
3. TopNav 等全局入口保持默认跟随焦点 Pane。
4. 边路任务已读逻辑改为跟随焦点 Pane。

### 步骤 5：测试、文档与发布准备

1. 运行定向单测与完整前端单测。
2. 运行新增桌面 / 移动 E2E。
3. 运行 `desktop npm run build`。
4. 同步 `skills/mao-cli/reference/desktop.md`，按需同步 `android.md`。
5. 实施时新增 `changelog/unreleased/2026-12-02-desktop-tab-split-view.md`。
6. 纯前端部署 `desktop/dist`，不需要重启后端或重打 APK。

## 12. 测试与验收

### 12.1 状态机单测

`desktop/src/composables/useCenterTabs.test.ts` 现有 979 行、覆盖 closeOtherTabs / 激活持久化 / 新建态占位 / 轨迹 / git id 隔离，改造前先跑通作为基线；在此之上至少覆盖：

1. 旧状态迁移为单 Pane。
2. 两个不同 Tab 拆分到左右 / 上下。
3. 同 Tab 重复打开只激活原所属 Pane（按 `tab.id` 判定，含 `workspaceRoot` / `delivery` 变体）。
4. 同 Pane 排序保持现有行为。
5. 跨 Pane 移动 before / after / 追加。
6. chat 移动只转移 `chatPaneId`，不产生第二个 chat。
7. 源 Pane 变空自动删除，并将剩余 Pane 归一化为 `main`。
8. 左 / 上拆分时新 Pane 在数组首位，右 / 下拆分时在末位。
9. 关闭激活 Tab 的回退。
10. `closeSplit` 合并顺序、chat 归属与单 Pane 归一化。
11. `collapseToPane` 保留焦点 Pane 激活态，合并且不丢失另一 Pane 的 Tab。
12. 焦点 Pane 切换与激活 Tab 持久化。
13. 比例钳制与非法持久化值回退。
14. 会话删除、登出和新建态清理；`removeSessionTabsFor / resetCenterTabs / resetNewTaskTabs` 不残留 Pane。
15. 模块级 `open*For` 入口在双 Pane 下落到指定 Pane，不写出无归属激活态。
16. 流式禁移（D19）：`sending === true` 时 `moveTabToPane / splitPane` 拒绝且无副作用；面板未流式时正常放行。
17. 占位键 → 真实 sid 整包迁移后 `panes / chatPaneId / orientation / ratio` 不丢失。

### 12.2 拖拽与组件测试

`center-tab-efficiency.test.ts` 与 `workspaceDrag.test.ts` 至少覆盖：

1. 模块级拖拽状态承载 `tabId / sourcePaneId / sessionKey`，`drop` 不读 `getData`（F9）。
2. `dragover` 只检查 types；判型通过后才 `preventDefault`（F1/F2 顺序不变）。
3. 工作区文件拖入 MIME 与 Tab MIME 互斥、页签 handler 对文件拖拽照常冒泡。
4. 同 Pane 排序与跨 Pane 移动使用不同分支；跨 Pane 不产生复制。
5. chat 可拖但不可关闭、不可作为普通排序落点。
6. 流式中（`sending === true`）拖动源被拦截，呈现禁止光标（D19）。
7. 边缘落点方向判定与 28px 边界。
7. `dragleave / dragend / window dragend` 清理高亮与模块级状态。
8. 右键“移到另一屏”与拖拽等价。
9. 目标 Pane 只有 chat 时，栏根空白 drop 仍接受跨 Pane 追加。
10. 工具栏按钮具备可访问名称。

### 12.3 useChat 双实例测试（MVP 不做）

MVP 只有一个 `useChat` 实例（§7.2），原「A/B 双实例互不串扰」用例降级为将来放开多主会话时的验收清单，本次不新增：

1. A/B 绑定不同 sid，A 完成发送不重置 B 的 `sending`。
2. A 失败回滚不删除 B 的乐观消息；A 的陈旧 executionId 不影响 B。
3. A/B 交错 delta / tool_start / tool_result / message_end 不串消息。
4. A 取消不影响 B 的 pending callback、审批与工具状态。
5. A/B 历史请求乱序返回，各自更新缓存；`startedAt` 与耗时写入各自会话。
6. 审批只在所属 Pane 展示。

本次改为验证现有 `useChat.test.ts` 全绿，并补「分屏期间不得切换父会话」的守卫用例（若实现守卫）。

### 12.4 WebSocket 测试

1. 同一 WS 同时订阅 A/B，重连后两者都补订。
2. 退订 A 后 B 继续更新。
3. 同 sid 两个 owner 时退订一个仍保留订阅。
4. 最后一个 owner 退出才发送 unsubscribe。
5. subscribe 发送失败（`sendReliable` 最终失败）后计数回滚，重连能补订。
6. 跨 Pane 移动 chat 期间不产生任何 unsubscribe 帧（D20：owner 固定 `main:chat`）。
7. A 的 snapshot 不唤醒 B 的等待者。
7. 广播 A/B 都进入 Store，但面板读取不串。
8. 工具执行帧只回传帧中 sid。
9. `side_session_created / subagent_session_created / subagent_followup_created` 不再产生无 owner 的隐式订阅。
10. 占位 Tab 更新为真实 sid 后，由面板 owner 完成订阅迁移，卸载时正确退订。
11. 登出 / disconnect 清空 counts、owners、Set，且 MCP 连接清理仍按原集合执行。

### 12.5 E2E 验收矩阵

| 场景 | 操作 | 预期 |
|---|---|---|
| 左右分屏 | 拖动文件 Tab 到右边缘 | 左 chat、右文件同时可见 |
| 上下分屏 | 拖动 Tab 到下边缘 | 上下两个 Pane 同时可见 |
| 移动到另一屏 | 双 Pane 拖 Tab 到另一 Pane | 源 Pane 移除，目标 Pane 激活 |
| 同屏排序 | 双 Pane 内拖动 Tab | 只改变当前 Pane 顺序 |
| 禁止复制 | 尝试把 Tab 放到已有同 Tab 的 Pane | 不产生重复 Tab |
| 同时流式 | 主会话与边路 / 子代理面板同时输出 | 消息、工具卡、耗时互不串扰 |
| 滚动隔离 | A 上滑读历史，B 继续贴底 | 互不重置滚动 |
| 分隔条 | 拖动比例后继续聊天 | 比例变化不重置双方状态 |
| 焦点检查器 | 点击不同 Pane | 检查器跟随焦点 Pane |
| 添加到聊天 | 从文件 Pane 添加文件 | 唯一聊天 Pane 接收并聚焦 |
| 关闭分屏 | 点击关闭分屏 | Tab 合并，chat 归属正确 |
| 移动降级 | 375px 视口 | 单 Pane，左侧抽屉行为不变 |
| 窄桌面 | 中央区小于阈值 | 自动收敛到焦点 Pane，另一屏 Tab 合并且不丢失 |

### 12.6 验证命令

工作区根为 `mao/`（不要再写本机绝对路径）。定向单测与构建：

```bash
cd mao/desktop
npm run build
npm run test:unit -- src/composables/useCenterTabs.test.ts src/components/center/center-tab-efficiency.test.ts src/composables/useChat.test.ts src/composables/useStreamWS.test.ts
```

> `test:unit` 的脚本是 `vitest run && node --test "electron/*.test.cjs"`：传文件过滤时 vitest 只跑指定用例，但后面的 electron 用例仍会全跑，属预期。

完整前端单测：

```bash
cd mao/desktop
npm run test:unit
```

首次 E2E 前准备隔离环境：

```bash
cd mao
bash scripts/e2e-setup.sh
```

新增 E2E：

```bash
cd mao
npx playwright test --config=tests/playwright.config.ts --project=desktop-visual tests/desktop-tab-split.spec.ts tests/desktop-tab-split-mobile.spec.ts
```

纯布局几何用例（不连后端、不跑 global-setup，适合分隔条比例 / 最小宽高）：

```bash
cd mao
npx playwright test --config=tests/playwright.layout.config.ts
```

> 该配置的 `testMatch` 目前只放行 `workspace-file-dialog-(height|css).spec.ts`；新增分屏几何用例要先把它加进去。

桌面回归：

```bash
cd mao
npm run test:desktop
```

长输出命令按 `AGENTS.md` 要求先落盘，再提取 `Test Files / Tests / FAIL` 摘要。

## 13. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 上下文只下沉一半 | `ChatPanel` 的 `inject(...)!` 漏键直接运行时报错 | 只覆盖 pane 相关键（D9 / §7.1：`currentPhase / chatFocusInput / chatPrefillInput` + 输入注册表归属，`syncChatState` 直接采纳），其余继续由 `TaskView` provide |
| 拖拽契约被改成 JSON + `getData` | 推翻 F9 已验收链路，`center-tab-efficiency` 的 F1/F2 断言失败 | 模块级拖拽状态承载载荷，`dataTransfer` 只判型（D7） |
| 模块级 `open*For` 无 Pane 归属 | 顶栏 / 画中画打开的 Tab 落错屏或写出非法激活态 | D17：入口显式传 `paneId`，缺省焦点 Pane，单测覆盖 |
| WS unsubscribe 无引用计数 | 关闭一屏导致另一屏断流 | 按 owner 引用计数，只在最后一个 owner 退出时退订；主会话 owner 固定 `main:chat`（D20），chat 跨 Pane 移动零抖动 |
| 跨 Pane 移动 remount 重置流式状态 | 移动中的会话面板 `sending` 丢失：输入框解锁、停止按钮消失、耗时错误 | D19：`sending === true` 期间禁止拖动 / 拆分 / 移动该 Tab，拖拽 source 校验即拦截；不用「移动恢复状态」机制（§7.2 范围修正依然成立） |
| 占位键 → 真实 sid 迁移逐字段拷贝 | 新增 `panes / chatPaneId / orientation / ratio` 在首发消息落库时丢失，运行期拿到缺 `panes` 的对象 | 步骤 1 第 3 条：迁移收敛为整对象搬迁 / 经工厂重建，并加单测（§12.1 用例 17） |
| E2E 双流 mock 不可行 | 「同时流式」「滚动隔离」用例写到一半发现放不进任何 Playwright project | 步骤 1 第 0 条 spike 前置：先验证 `desktop-visual` 页面级 mock 能否模拟同页双流，不通则改连隔离后端的 desktop project |
| 重连重建只按 activeSessionId | 边路面板订阅在重连后丢失 | `handleAuthenticated` 改按计数表重建（§7.6 规则 4） |
| 跨 Pane 移动误用 closeTab | side_task 被标记关闭、回退错误 | 移动使用独立原子 API，明确禁止调用 closeTab |
| 同 Tab 被重复打开 | 重复订阅、重复实例 | 打开 API 按 `tab.id` 全局去重，跨 Pane 激活已有 Tab（D18） |
| KeepAlive 陈旧实例 | 移回 Pane 后状态复活 | key 带 paneId/viewVersion，跨 Pane 强制新实例 |
| BrowserLive 缓存实例重复 / 抢 Tab | 直播意图冲突、另一屏画面被清空 | 仅焦点 Pane 的激活实例持有意图；`browserLiveSessionId` 只覆写命中 Tab |
| Git Tab `gitRepoFocus.nonce` | 跨 Pane「已打开」会把另一屏选中仓库抢走 | 命中即聚焦所属 Pane，并在文案 / 交互上体现「跳到另一屏」 |
| 文件拖入与 Tab 拖拽冲突 | 文件 drop 被误判为 Tab | MIME 判型互斥，保留裸 drop 与命令式拦截 |
| 检查器仍跟随全局 activeTab | 显示错误 Pane 内容 | 所有目标解析统一经过焦点 Pane |
| 添加到聊天落入错误 Pane | 用户看不到插入结果 | `withChatInput` 按焦点 Pane 取 handle，兜底切到 chat Pane |
| 窄窗口 / 安卓键盘挤压 | 双 Pane 不可用 | 阈值降级、Capacitor 禁用、不自动恢复 |
| 新建会话导致双 Pane 归属歧义 | 两屏父会话不一致 | 新建态禁用分屏，工作区级导航前收起 |
| 两个长会话 DOM 压力 | 滚动卡顿 | MVP 保持现有渲染；E2E 增加长历史场景，必要时后续再上虚拟列表 |

## 14. 文档与发布同步

实施功能时同步：

1. `skills/mao-cli/reference/desktop.md`
   - 分屏入口、拖拽规则、左右 / 上下切换、分隔条、关闭分屏。
   - 明确“只移动、不复制”“两个 Pane 属同一父会话”“刷新后回单 Pane”。
2. `skills/mao-cli/reference/android.md`
   - 明确安卓 Capacitor 不开放 MVP 分屏。
3. `changelog/unreleased/2026-12-02-desktop-tab-split-view.md`
   - 使用 `### 前端（桌面 / Web / 安卓）` 小节。
4. 如实现新增快捷键，必须同步 `desktop/src/utils/shortcutRows.ts`；本 MVP 不新增全局快捷键。
5. 同步修订 `docs/plan/2026-11/2026-11-08-center-tab-efficiency-technical-design.md` 的 D2 / F9 条目，注明「跨 Pane 载荷走模块级状态，`drop` 仍不读 `getData`」，避免两份方案对打。

通常无需修改：

- `README.md`：除非产品介绍需要增加分屏卖点。
- `DEPLOY.md`：纯前端部署，无新环境变量、端口或 Nginx 配置。
- `AGENTS.md`：保持极简，不写功能操作细节。

## 15. 最终验收标准

满足以下条件视为 MVP 完成：

1. 两个不同 Tab 可以左右或上下同时展示。
2. 拖动 Tab 标题到边缘可以创建第二 Pane。
3. 拖动 Tab 标题到另一 Pane 可以完成移动，不产生副本。
4. 同一 Tab 在同一父会话中始终只有一个归属 Pane。
5. 主会话 Tab 可移动但不可复制、不可关闭；流式进行中的 Tab（含边路 / 子代理）不可移动。
6. 主会话与边路 / 子代理面板同时流式输出时，消息、草稿、滚动、发送、审批互不串扰。
7. 关闭一屏不会导致另一屏 WS 退订；跨 Pane 移动 chat 不产生退订 / 重订帧（D20）。
8. 检查器、Tab 快捷键、添加到聊天和文件打开均遵循焦点 / chat Pane 规则。
9. 关闭最后一个 Tab、关闭分屏、窄窗口降级均不留下空 Pane 或非法状态。
10. 安卓与 `≤768px` 保持现有单 Pane + 左侧抽屉体验。
11. `desktop npm run build`、定向单测、完整前端单测和新增 E2E 全部通过。
