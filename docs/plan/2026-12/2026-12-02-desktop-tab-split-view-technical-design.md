# 桌面中心 Tab 双 Pane 分屏技术方案（MVP）

- 状态：待实施（2026-12-02 定稿）
- 日期：2026-12-02
- 需求来源：客户端中心 Tab 支持类似 VS Code 的左右 / 上下分屏；仅允许两个不同 Tab 分屏，不支持同一 Tab 复制双开；支持拖动 Tab 标题到新 Pane 或另一个 Pane
- 规模：中（核心状态机、双 Pane 布局、Tab 拖拽、聊天面板会话隔离与 WS 订阅生命周期改造；预计 5–8 人日）
- 关联代码：`desktop/src/types/file-browser.ts`、`desktop/src/composables/useCenterTabs.ts`、`desktop/src/components/center/CenterTabBar.vue`、`desktop/src/components/center/CenterTabContainer.vue`、`desktop/src/views/task/TaskView.vue`、`desktop/src/components/chat/ChatPanel.vue`、`desktop/src/composables/useChat.ts`、`desktop/src/composables/useStreamWS.ts`
- 后端影响：无。现有 WebSocket 已支持同一连接按 `sessionId` 订阅多个会话，不需要新增协议、表结构或迁移

## 0. 结论

本需求可行，适合作为桌面端中心区的一次中型前端重构实施。

MVP 采用“共享 Tab 集合 + 最多两个 Pane”的模型：

1. 单 Pane 时，拖动非重复 Tab 到内容区左 / 右 / 上 / 下边缘，创建第二 Pane；方向由落点决定。
2. 双 Pane 时，拖动 Tab 到另一 Pane 的 Tab 栏或内容区，完成移动；同一 Pane 内保持现有排序行为。
3. 只允许移动，不允许复制；同一个 Tab 在同一父会话中始终只属于一个 Pane。
4. 支持左右、上下两种布局，支持拖动分隔条调整比例，支持工具栏切换方向和关闭分屏。
5. 两个 Pane 都属于同一个父会话 / 工作区；不支持同时查看左侧任务列表中的两个不同父会话。
6. 主会话 Tab 可以作为两个不同 Tab 之一移动，但全局仍只有一个主会话 Tab，不可复制、不可关闭。
7. 分屏下的 `ChatPanel` 必须显式绑定 `sessionId` 与 `paneId`，不能继续依赖全局 `activeSessionId`。
8. WebSocket 继续使用模块级单例连接，但订阅卸载改为引用计数，避免一个面板卸载时误退订另一个面板的会话。
9. 移动端和安卓 Capacitor 不开放分屏；窄桌面窗口自动收起为单 Pane。
10. MVP 不持久化 Pane 成员和顺序；刷新后沿用现有单 Pane 恢复逻辑。仅持久化分屏方向与比例偏好。

## 1. 需求背景与现状

### 1.1 当前实现

中心区目前是单活跃 Tab 工作区：

- `Tab` 类型定义在 `desktop/src/types/file-browser.ts:33-76`，包含 `chat / file / diff / side_task / subagent / trace / file_manager / git / workspace_overview / browser_live`。
- `SessionTabState` 只有 `tabs` 与 `activeTabId`，主会话 `chat` 是隐式 Tab：`desktop/src/types/file-browser.ts:78-81`。
- `useCenterTabs` 使用模块级 `Map<sessionId, SessionTabState>` 保存状态：`desktop/src/composables/useCenterTabs.ts:19-23`。
- 中心区只渲染一个 `CenterTabBar` 和一个 `CenterTabContainer`：`desktop/src/views/task/TaskView.vue:30-65`。
- `CenterTabContainer` 只根据唯一 `activeTabId` 渲染一个分支，并用 `KeepAlive :max="20"` 缓存：`desktop/src/components/center/CenterTabContainer.vue:2-86`。
- 现有 Tab 拖拽是原生 HTML5 DnD，私有 MIME 为 `application/x-mao-tab-reorder`：`desktop/src/components/center/CenterTabBar.vue:183-292`。
- 当前 `chat` Tab 不可拖拽、不可关闭，也不能作为排序落点。
- 持久化只记录当前会话最后激活的 Tab，不记录 Tab 集合、顺序或 Pane：`desktop/src/utils/center-active-tab.ts:3-43`。

### 1.2 分屏的主要阻塞点

不能只复制一个 `CenterTabContainer`，原因如下：

1. `useChat` 的消息、todos、activities、contextWindow 仍读取全局 `active*` 投影：`desktop/src/composables/useChat.ts:237-241`。
2. `ChatPanel` 直接监听全局 `activeSessionId`，并通过单组 inject / 同步回调操作 `TaskView`：`desktop/src/components/chat/ChatPanel.vue:300-335, 475-493, 530-575`。
3. `useStreamWS` 的 socket 与订阅集合是模块级单例，`unsubscribe` 没有引用计数：`desktop/src/composables/useStreamWS.ts:154-156, 857-873`。
4. 检查器、Tab 快捷键、添加到聊天、文件打开等行为都跟随唯一活动 Tab。
5. 多个 `useCenterTabs()` 实例共享模块级 Map，但默认都跟随同一个 `currentSessionId`；必须增加 Pane 级目标解析。

### 1.3 后端已具备的能力

后端单条 WebSocket 已支持多会话订阅：

- 服务端订阅结构为 `Map<userId, Set<sessionId>>`：`backend-ts/src/session/ws/streaming-ws-registry.ts:377-391`。
- 订阅、快照和回放按 `sessionId` 分发：`backend-ts/src/session/ws/streaming-ws-handler.ts:1478-1543`。
- 普通流式事件按用户连接广播，前端已有按帧 `sessionId` 写入 Store 的逻辑。

因此本方案不需要修改后端。需要保证的是：两个 Pane 都保持订阅，退订一个 Pane 不影响另一个 Pane。

## 2. 目标与非目标

### 2.1 目标

| # | 优先级 | 目标 | 验收摘要 |
|---|---|---|---|
| G1 | P0 | 最多两个 Pane，支持左右和上下布局 | 两个不同 Tab 可同时可见 |
| G2 | P0 | 拖动 Tab 标题到边缘创建新 Pane | 单 Pane 拖到左 / 右 / 上 / 下边缘均可拆分 |
| G3 | P0 | 拖动 Tab 标题到另一 Pane 完成移动 | 跨 Pane 后源 Pane 不再保留该 Tab |
| G4 | P0 | 禁止同一 Tab 复制双开 | 同一 Tab 在同一父会话中只有一个归属 Pane |
| G5 | P0 | 两个聊天面板同时流式输出不串状态 | 消息、草稿、滚动、发送、审批互不影响 |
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
| D5 | 新建态 | 父会话尚未创建时不开放分屏 | 避免 `__new_task__` 与真实 sessionId 迁移时出现双 Pane 归属歧义 |
| D6 | 拖拽技术 | 复用原生 HTML5 DnD 与现有私有 MIME | 零新依赖，并与工作区文件拖入保持 MIME 互斥 |
| D7 | 跨 Pane 载荷 | `drop` 阶段读取 JSON 载荷 | 目标组件无法读取源组件临时 ref，必须从 `dataTransfer.getData` 获取 |
| D8 | KeepAlive | 每个 Pane 独立 `CenterTabContainer` 与 `KeepAlive :max="20"` | 改动最小；跨 Pane 移动允许 remount，不承诺组件临时状态保留 |
| D9 | 聊天绑定 | `MainChatPane` 提供面板私有上下文，`useChat` 显式绑定 sid | 消除全局 `activeSessionId` 与单组 inject 的串扰 |
| D10 | WS 生命周期 | 单连接 + 按 sessionId 引用计数订阅 | 复用后端多会话能力，避免重复连接 |
| D11 | 焦点模型 | 每会话共享 `activePaneId`，所有全局入口默认跟随焦点 Pane | TopNav 等模块级入口无需感知布局细节 |
| D12 | 添加到聊天 | 目标为唯一拥有主会话 Tab 的 Pane，并聚焦该 Pane | 文件可能在另一 Pane，但聊天目标始终明确 |
| D13 | 关闭分屏 | 保留视觉第一个 Pane，按顺序合并第二个 Pane 的 Tab；转移主会话归属；最终归一化为 main | 行为确定，不要求用户选择保留哪一屏，并保证单 Pane 身份稳定 |
| D14 | 持久化 | 仅持久化方向与比例；Pane 成员不持久化 | 与现有“文件类 Tab 刷新不重建”机制一致，控制 MVP 范围 |
| D15 | 移动降级 | 安卓 Capacitor 禁用；中心区小于 960×560 时收起分屏 | 避免双栏被侧栏、键盘和窄视口挤压到不可用 |
| D16 | 批量关闭 | 双 Pane 下仅作用于当前 Pane，并在菜单文案中明确“此屏” | 避免误关另一 Pane 的 Tab |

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

兼容旧状态时，`normalizeSessionTabState` 将旧结构：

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

现有打开 API 需要补充两条规则：

1. **全局去重**：如果 Tab 已在另一 Pane 打开，则聚焦该 Pane 并激活现有 Tab，不新建重复 Tab。
2. **默认落点**：新 Tab 进入焦点 Pane；焦点 Pane 不存在时回退主 Pane。

### 4.4 打开、关闭、移动的原子操作

#### 打开

```text
解析目标 Pane → 全局查找是否已存在 → 存在则跨 Pane 激活 → 不存在则创建并插入目标 Pane → 更新激活态 → notifyTabsChanged
```

#### 关闭

- `chat` 不可关闭。
- 从所属 Pane 移除 Tab。
- 若关闭的是激活 Tab，按现有策略回退到同索引相邻 Tab，否则回退该 Pane 的 chat；若该 Pane 不拥有 chat，则回退到另一 Pane。
- 若 Pane 变空，删除 Pane 并聚焦剩余 Pane。
- `side_task` 关闭必须继续调用 `markSideTaskClosed`。

#### 跨 Pane 移动

`moveTabToPane` 必须一次原子完成：

1. 校验源、目标 Pane 和 Tab 存在，且源 Pane 确实是 Tab 当前归属。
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
- `desktop/src/composables/useColumnResize.ts`（如现有左右栏拖拽逻辑可顺手抽取；否则先在组件内实现）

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
- 分隔条尺寸：左右布局宽 6px，上下布局高 6px。
- Pane 必须设置 `min-width: 0; min-height: 0; overflow: hidden`。
- 分隔条使用 `cursor: col-resize / row-resize`，拖动期间临时设置 `user-select: none`。
- 比例更新使用 `requestAnimationFrame` 节流；`pointerup / pointercancel / blur` 必须结束拖动。
- 分隔条支持键盘方向键调整比例，并带 `role="separator"`、`aria-orientation`、`aria-valuenow`。

### 5.3 CenterTabBar 与 CenterTabContainer

单 Pane 时保留现有 `tabs.length > 1` 才显示 Tab 栏的条件；进入双 Pane 后，每个 Pane 都始终渲染自己的 Tab 栏，即使该 Pane 当前只有一个 Tab，也必须保留标题作为拖拽与移动入口。

每个 Pane 独立挂载一个容器，容器新增：

```ts
paneId: CenterPaneId
sessionId: string
tabs: Tab[]
activeTabId: string
```

保留现有 `KeepAlive :max="20"`。为防止跨 Pane 移动后复用陈旧缓存实例：

- 给容器内各分支 key 增加 `paneId`。
- Tab 增加可选 `viewVersion`，跨 Pane 移动时递增；key 使用 `${paneId}:${tab.id}:${tab.viewVersion ?? 0}`。
- 文件 Tab 现有 `version` 语义保持不变，用于重复打开时强制刷新。
- 跨 Pane 移动允许 remount；草稿等需要保留的状态必须进入按 sessionId 存储的状态层，不能依赖组件实例。

### 5.4 单例 Tab 类型风险

以下类型需要额外验证双实例安全：

| 类型 | 风险 | MVP 处理 |
|---|---|---|
| `chat` | 全局 active 状态、输入注册 key、TaskView 注入串扰 | 新增 `MainChatPane` 私有上下文，见 §7 |
| `browser_live` | `onActivated / onDeactivated` 管理直播意图，缓存实例可能重复 | key 带 paneId；仅当前激活实例持有意图，补双 Pane 测试 |
| `workspace_overview` | 激活时重复加载 | 允许两个不同 Tab，但同一 Tab 不双开；重复加载可接受，补测试 |
| `file_manager / git` | key 已带 sessionId，但 Pane 内可能调用全局 Tab API | 所有 Pane 内调用必须携带 paneId |
| `side_task / subagent` | 父会话来源与已读状态 | 显式传父 sessionId 与 paneId，已读跟随焦点 Pane |

## 6. Tab 拖拽详细设计

### 6.1 拖拽载荷

继续使用现有 MIME：

```text
application/x-mao-tab-reorder
```

载荷从裸 `tabId` 升级为 JSON：

```ts
interface CenterTabDragPayload {
  v: 1
  tabId: string
  sourcePaneId: CenterPaneId
  sessionKey: string
}
```

约束：

- `dragstart` 设置 `effectAllowed = 'move'`。
- 不写 `text/plain`，避免拖进输入框时被当成文本粘贴。
- `dragover` 处于 protected mode，只能检查 `dataTransfer.types`。
- `drop` 必须通过 `getData(TAB_REORDER_MIME)` 读取并解析载荷。
- 解析失败、`sessionKey` 不匹配、Tab 不存在或源 Pane 不一致时忽略本次 drop。
- `sessionKey` 使用父会话 ID 字符串；新建态不参与分屏，也不生成跨 Pane 载荷。
- 工作区文件拖入继续使用 `application/x-mao-entries / application/x-mao-paths`，两类 MIME 判型互斥。

建议在 `center-tab-drag.ts` 中集中：

- MIME 常量
- `setCenterTabDragPayload`
- `parseCenterTabDragPayload`
- `hasCenterTabDragPayload`
- `edgeFromPoint(rect, x, y, threshold)`

### 6.2 单 Pane：拖到边缘创建第二 Pane

`CenterPaneLayout` 在单 Pane 内容区显示四个边缘落点：

- 左、右：创建左右分屏。
- 上、下：创建上下分屏。

交互规则：

1. 只有当前会话至少有两个不同 Tab 时才允许创建分屏。
2. 边缘触发带宽 28px；避免与 Tab 栏排序区域重叠。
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

目标 Pane 只有 chat 时也是合法落点。`CenterTabBar` 的栏根 drop 对 Tab MIME 必须先解析并校验载荷；当 `sourcePaneId !== targetPaneId` 时，即使 `lastNonChatTabId()` 为 `null` 也必须接受并追加，不能复用“同 Pane 排序找不到末位非 chat Tab 就拒绝”的早退条件。同 Pane 排序继续沿用现有非 chat 末位锚点。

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
- 工具栏提供“切换上下 / 左右布局”和“关闭分屏”图标按钮。
- 所有新增图标按钮必须带 `aria-label` 或 `title`，文案与实际行为一致。
- chat 仍不提供关闭操作；如提供拆分菜单，只能包含移动 / 拆分，不能包含关闭。

## 7. 聊天会话与 WebSocket 隔离

### 7.1 MainChatPane 宿主

新增 `MainChatPane.vue`，每个拥有主会话 Tab 的 Pane 一个实例，提供面板私有上下文：

```ts
interface MainChatPaneContext {
  paneId: CenterPaneId
  boundSessionId: Ref<string | null>
  agentId: string | null
  executionMode: string
  permissionLevel: string
  workspace: string
  currentPhase: Ref<TaskPhase>
  registerKey: string // `main:${paneId}:${sessionId ?? 'new'}`
  newTaskConfig: unknown
  onSessionCreated?: (sid: string) => void
}
```

`ChatPanel` 通过 inject 获取该上下文，不再直接读取 `TaskView` 的单组共享注入。`currentPhase` 由 `MainChatPane` 创建并私有持有；`ChatPanel` 不再通过 `syncChatState` 回写 `TaskView` 的共享 `currentPhase`。

检查器统一按 `inspectorTarget.sessionId` 从 session Store 读取 phase、todos 和 contextWindow，不依赖“最后哪个聊天面板同步过全局状态”。

`TaskView` 只保留：

- Pane 布局与焦点。
- 检查器目标解析。
- 文件 / Diff / 边路任务打开回调。
- 工作区级导航。
- 单 Pane 兼容适配器。

### 7.2 useChat 显式绑定 sessionId

扩展签名：

```ts
useChat(
  agentId,
  executionMode,
  selectedModelId?,
  permissionLevel?,
  options?: {
    paneId: CenterPaneId
    sessionId: () => string | null
    onSessionCreated?: (sid: string) => void
  },
)
```

单 Pane 兼容场景下，`options.sessionId` 默认返回 `sessionStore.activeSessionId`。双 Pane 场景必须显式传入。

必须改为读取绑定 sid 的状态：

- `sessionId`
- `sending`
- `sendingSessionId`
- `startedAt`
- `switchingSession`
- `historyLoadError / olderLoadError`
- workspace、cloudProject、agentName 等面板上下文

必须改为使用绑定 sid 的动作：

- `fetchMessages / retryHistoryLoad`
- `loadOlderMessages / loadNewerMessages`
- `fetchTodos`
- 发送、停止、重试、编辑重发
- 发送完成刷新、保存确认与耗时
- 入队
- 问题回答
- 清理

双 Pane 模式下，`useChat` 不得再调用：

```ts
sessionStore.setActiveSession(...)
sessionStore.setActiveSession(null)
```

`activeSessionId` 仅保留给路由、左侧任务列表和单 Pane 兼容逻辑。

### 7.3 工作区级新建会话

两个 Pane 不引入各自独立的父会话。以下操作仍是工作区级操作：

- 左侧“新建任务”
- 切换到另一个左侧会话
- 删除当前会话

执行这些操作前先收起分屏，再走现有路由 / 会话切换流程，避免两个 Pane 分属不同父会话。

普通发送、恢复会话、加载历史不得改变全局活动会话。

### 7.4 ChatPanel 私有状态

以下状态必须按 `paneId + sessionId` 隔离：

- 输入注册 key：`main:${paneId}:${sessionId ?? 'new'}`
- `chatFocusInput / chatPrefillInput`
- `currentPhase`
- compaction、progress note、streaming、LLM retry、pending question、execution error
- 草稿键
- 自动滚动与历史加载游标
- QueuePanel 的 `sessionId`

`QueuePanel` 已支持 `sessionId` prop，直接传入绑定 sid。

### 7.5 SideChatPanel / SubagentChatPanel

- `SideChatPanel` 显式接收父会话来源与 `paneId`。
- `SubagentChatPanel` 继续使用显式 `childSessionId`，补充 `paneId` 用于焦点与打开 Tab 路由。
- 边路任务已读状态跟随“焦点 Pane 的激活 Tab”，不再通过全局唯一 `activeTabId` 推断。
- 后台 Pane 的边路任务完成时仍标记未读；用户切到对应 Pane 并激活 Tab 时清除。

### 7.6 WebSocket 订阅引用计数

保留模块级单例 socket，将订阅集合改为：

```ts
const subscriptionRefCounts = new Map<string, number>()
const subscribedSessionIds = new Set<string>()
```

接口：

```ts
subscribe(sessionId: string, ownerId: string): Promise<boolean>
unsubscribe(sessionId: string, ownerId: string): Promise<boolean>
```

`ownerId` 示例：

- `main:main:<sessionId>`
- `main:secondary:<sessionId>`
- `side:<sideSessionId>`

系统级订阅策略：

- 删除 `useStreamWS` 在 `side_session_created`、`subagent_session_created`、`subagent_followup_created` 事件分支中的隐式 `subscribe(...)`，由 `SideChatPanel / SubagentChatPanel` 的 owner 全权负责订阅生命周期。
- 占位 Tab 的 `sideSessionId <= 0` 时不订阅；占位 Tab 更新为真实 sid 后，由面板 owner 订阅真实 sid。
- 同批审计所有 `subscribe / unsubscribe` 调用点，避免遗漏旧单参调用或产生永久 `system:<sid>` 订阅。
- 面板卸载、Tab 关闭、会话删除时，通过对应 owner 退订；不得在事件分支中直接操作无 owner 的全局订阅。

规则：

1. 同一 owner 对同一 sid 只计一次。
2. 引用计数 `0 → 1` 时才向服务端发送 subscribe。
3. `1 → 0` 时才发送 unsubscribe。
4. 重连时遍历 `subscribedSessionIds`，每个 sid 只补订一次。
5. 发送失败不得提前提交不可恢复的计数；需要 pending 状态，重连时重试。
6. `disconnect` 同时清空 counts、owners 和 Set。
7. 两个不同主会话 Tab 天然使用不同 sid；引用计数同时覆盖主面板 / 边路面板共享 sid 的情况。

前端继续按帧 `sessionId` 写入 Store。Store 已按 sessionId 分 Map，面板只读取绑定 sid 的投影。

## 8. 焦点、检查器与全局入口

### 8.1 焦点 Pane

- 点击 Tab、点击 Pane 内容、拖动分隔条、跨 Pane 移动成功后，更新 `activePaneId`。
- 焦点变化不改变任何 Pane 的会话绑定。
- `notifyTabsChanged` 持久化焦点 Pane 的激活 Tab。
- 窗口失焦或拖动结束时清临时高亮，不改变 Pane 归属。

### 8.2 检查器

`inspectorTarget` 改为从焦点 Pane 的激活 Tab 解析：

```ts
resolveInspectorTarget(activePane, activeTab, sessionContext)
```

文件 / Diff Tab 展示文件目标；主会话 / 边路 Tab 展示对应会话目标。后台 Pane 不抢占检查器。

### 8.3 快捷键

- 现有 `Ctrl/Cmd+Alt+←/→` Tab 循环仅在焦点 Pane 内执行。
- 输入焦点守卫、`e.repeat` 守卫、空 Pane 守卫保持不变。
- 分隔条键盘事件不冒泡为 Tab 切换。
- MVP 不新增全局分屏快捷键，避免浏览器 / 系统 / Electron 快捷键冲突。

### 8.4 添加到聊天

“添加到聊天”的目标不是任意焦点 Pane，而是唯一拥有主会话 Tab 的 Pane：

```ts
const targetPaneId = resolveChatPaneId()
prefillChat(targetPaneId, text)
setActivePane(targetPaneId)
```

如果当前 Pane 已经是聊天 Pane，则直接聚焦输入框。

### 8.5 其他全局入口

- TopNav 的 `useCenterTabs()` 不传 `paneId`，默认跟随焦点 Pane。
- Pane 内的 `FileViewer / FileDiffViewer / ToolCallCard / MessageBubble / FileChangePanel / GitManagerPanel` 等组件不得直接使用全局默认 Pane；必须从 Pane 上下文注入 `paneId` 并传给 `useCenterTabs`。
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

- 使用现有 `safeSetItem / safeRemoveItem`。
- 不保存 Tab 成员、顺序、`activePaneId`、会话内容、delivery URL 或 token。
- 比例读取后钳制到 `0.25–0.75`，非法值回退 `0.5`。
- 刷新后默认单 Pane，方向与比例偏好供下次分屏使用。
- 现有 `center-active-tab.ts` 格式不变；`notifyTabsChanged` 只记录焦点 Pane 的激活 Tab。
- 登出 / 换号调用 `resetCenterTabs()`，清内存 Pane 状态；设备级布局偏好可保留，但不包含账号数据。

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
| `desktop/src/composables/useCenterTabs.ts` | Pane 状态机、全局去重、拆分 / 移动 / 关闭、焦点解析、持久化收尾 | 是 |
| `desktop/src/components/center/CenterPaneLayout.vue` | 新增：双 Pane 布局、边缘落点、分隔条、方向切换、关闭分屏 | 是 |
| `desktop/src/components/center/CenterPane.vue` | 新增：单 Pane 组合与焦点包装 | 是 |
| `desktop/src/components/center/CenterTabBar.vue` | Pane 感知、JSON 拖拽载荷、跨 Pane drop、右键移动菜单、chat 可拖不可关 | 是 |
| `desktop/src/components/center/CenterTabContainer.vue` | 接收 paneId，key 带 paneId/viewVersion，保持每 Pane KeepAlive | 是 |
| `desktop/src/views/task/TaskView.vue` | 替换中央区、焦点 Pane 接线、检查器 / 快捷键 / 添加到聊天 / 文件打开路由 | 是 |
| `desktop/src/utils/center-tab-drag.ts` | 新增：MIME、载荷解析、边缘判定 | 是 |
| `desktop/src/utils/center-split-layout.ts` | 新增：方向 / 比例持久化与校验 | 是 |
| `desktop/src/components/chat/MainChatPane.vue` | 新增：主聊天 Pane 私有 provide 宿主 | 是 |
| `desktop/src/components/chat/ChatPanel.vue` | 显式 paneId/sessionId，移除全局 active 依赖，隔离输入与草稿 | 是 |
| `desktop/src/composables/useChat.ts` | 支持 options 绑定 sid，移除双 Pane 下的全局 setActiveSession | 是 |
| `desktop/src/composables/useStreamWS.ts` | 订阅引用计数、失败重试、重连补订 | 是 |
| `desktop/src/components/chat/ChatInput.vue` | 支持 Pane 级 registerKey | 是 |
| `desktop/src/components/chat/SideChatPanel.vue` | 显式父会话与 paneId | 是 |
| `desktop/src/components/chat/SubagentChatPanel.vue` | 显式 paneId | 是 |
| `desktop/src/components/center/FileViewer.vue` 等 Pane 内组件 | `useCenterTabs` 调用携带 paneId | 按审计结果 |
| `desktop/src/composables/useCenterTabs.test.ts` | 状态机与 API 单测 | 是 |
| `desktop/src/components/center/center-tab-efficiency.test.ts` | 拖拽、MIME、菜单、接线断言 | 是 |
| `desktop/src/composables/useChat.test.ts` | 双实例会话隔离 | 是 |
| `desktop/src/composables/useStreamWS.test.ts` | 引用计数与重连补订 | 是 |
| `tests/desktop-tab-split.spec.ts` | 桌面分屏 E2E | 是 |
| `tests/desktop-tab-split-mobile.spec.ts` | 移动降级 E2E | 是 |

通常不需要修改：

- `backend-ts/**`
- 数据库迁移
- `desktop/electron/**`
- `android/**`
- `desktop/src/utils/center-active-tab.ts`
- `desktop/src/utils/safe-storage.ts`
- `desktop/src/composables/usePanelLayout.ts`

## 11. 实施顺序

### 步骤 1：状态机与纯逻辑

1. 新增 Pane 类型与旧状态迁移函数。
2. 改造 `useCenterTabs` 的状态读写，保持单 Pane 行为不变。
3. 实现 `splitPane / moveTabToPane / collapseToPane / closeSplit / setActivePane`。
4. 实现全局去重、空 Pane 自动删除与单 Pane 归一化。
5. 补齐状态机单测。

### 步骤 2：拖拽契约与布局

1. 新增 `center-tab-drag.ts`。
2. 新增 `CenterPaneLayout / CenterPane`。
3. 改造 `CenterTabBar` 的载荷、跨 Pane drop 和菜单。
4. 在 `TaskView` 接入双 Pane 布局。
5. 实现分隔条、方向切换、关闭分屏和窄窗口降级。

### 步骤 3：聊天面板隔离

1. 新增 `MainChatPane`。
2. 改造 `useChat` 显式 sid 绑定。
3. 改造 `ChatPanel / ChatInput` 的 Pane 私有状态。
4. 改造 SideChatPanel / SubagentChatPanel 的父会话与 paneId 传递。
5. 实现 WS 订阅引用计数，并同批改造事件分支中的隐式订阅与占位 Tab 的真实 sid 迁移。

### 步骤 4：焦点语义与全局入口

1. 检查器、Tab 快捷键、添加到聊天、文件打开跟随焦点 Pane。
2. Pane 内组件统一注入 paneId。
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

`desktop/src/composables/useCenterTabs.test.ts` 至少覆盖：

1. 旧状态迁移为单 Pane。
2. 两个不同 Tab 拆分到左右 / 上下。
3. 同 Tab 重复打开只激活原所属 Pane。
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
14. 会话删除、登出和新建态清理。

### 12.2 拖拽与组件测试

`center-tab-efficiency.test.ts` 与 `workspaceDrag.test.ts` 至少覆盖：

1. Tab MIME 载荷为 JSON，包含 `tabId / sourcePaneId / sessionKey`。
2. `dragover` 只检查 types，`drop` 才读取 getData。
3. 工作区文件拖入 MIME 与 Tab MIME 互斥。
4. 同 Pane 排序与跨 Pane 移动使用不同事件契约。
5. chat 可拖但不可关闭、不可普通排序。
6. 边缘落点方向判定与 28px 边界。
7. `dragleave / dragend` 清理高亮。
8. 右键“移到另一屏”与拖拽等价。
9. 目标 Pane 只有 chat 时，栏根空白 drop 仍接受跨 Pane 追加。
10. 工具栏按钮具备可访问名称。

### 12.3 useChat 双实例测试

1. A/B 两个实例绑定不同 sid。
2. A 完成发送不重置 B 的 `sending`。
3. A 失败回滚不删除 B 的乐观消息或流式气泡。
4. A/B 交错 delta、tool_start、tool_result、message_end 不串消息。
5. A 的陈旧 executionId 不影响 B。
6. A 取消不影响 B 的 pending callback、审批和工具状态。
7. A/B 历史请求乱序返回，各自更新自己的缓存。
8. `startedAt` 与耗时写入各自会话。
9. 两个新建态草稿独立。
10. `currentPhase` 按 Pane 私有更新，检查器按目标 sessionId 从 Store 读取。
11. 审批只在所属 Pane 展示，确认 A 不影响 B。

### 12.4 WebSocket 测试

1. 同一 WS 同时订阅 A/B，重连后两者都补订。
2. 退订 A 后 B 继续更新。
3. 同 sid 两个 owner 时退订一个仍保留订阅。
4. 最后一个 owner 退出才发送 unsubscribe。
5. subscribe 发送失败后重连能重试。
6. A 的 snapshot 不唤醒 B 的等待者。
7. 广播 A/B 都进入 Store，但面板读取不串。
8. 工具执行帧只回传帧中 sid。
9. `side_session_created / subagent_session_created / subagent_followup_created` 不再产生无 owner 的隐式订阅。
10. 占位 Tab 更新为真实 sid 后，由面板 owner 完成订阅迁移，卸载时正确退订。

### 12.5 E2E 验收矩阵

| 场景 | 操作 | 预期 |
|---|---|---|
| 左右分屏 | 拖动文件 Tab 到右边缘 | 左 chat、右文件同时可见 |
| 上下分屏 | 拖动 Tab 到下边缘 | 上下两个 Pane 同时可见 |
| 移动到另一屏 | 双 Pane 拖 Tab 到另一 Pane | 源 Pane 移除，目标 Pane 激活 |
| 同屏排序 | 双 Pane 内拖动 Tab | 只改变当前 Pane 顺序 |
| 禁止复制 | 尝试把 Tab 放到已有同 Tab 的 Pane | 不产生重复 Tab |
| 同时流式 | 两个聊天 Tab 同时输出 | 消息、工具卡、耗时互不串扰 |
| 滚动隔离 | A 上滑读历史，B 继续贴底 | 互不重置滚动 |
| 分隔条 | 拖动比例后继续聊天 | 比例变化不重置双方状态 |
| 焦点检查器 | 点击不同 Pane | 检查器跟随焦点 Pane |
| 添加到聊天 | 从文件 Pane 添加文件 | 唯一聊天 Pane 接收并聚焦 |
| 关闭分屏 | 点击关闭分屏 | Tab 合并，chat 归属正确 |
| 移动降级 | 375px 视口 | 单 Pane，左侧抽屉行为不变 |
| 窄桌面 | 中央区小于阈值 | 自动收敛到焦点 Pane，另一屏 Tab 合并且不丢失 |

### 12.6 验证命令

```bash
cd /Users/yangjiayi/AiProjects/mao/desktop
npm run build

npm run test:unit -- src/composables/useCenterTabs.test.ts src/components/center/center-tab-efficiency.test.ts src/composables/useChat.test.ts src/composables/useStreamWS.test.ts
```

完整前端单测：

```bash
cd /Users/yangjiayi/AiProjects/mao/desktop
npm run test:unit
```

首次 E2E 前准备隔离环境：

```bash
cd /Users/yangjiayi/AiProjects/mao
bash scripts/e2e-setup.sh
```

新增 E2E：

```bash
cd /Users/yangjiayi/AiProjects/mao
npx playwright test --config=tests/playwright.config.ts --project=desktop-visual tests/desktop-tab-split.spec.ts tests/desktop-tab-split-mobile.spec.ts
```

桌面回归：

```bash
cd /Users/yangjiayi/AiProjects/mao
npm run test:desktop
```

长输出命令按 `AGENTS.md` 要求先落盘，再提取 `Test Files / Tests / FAIL` 摘要。

## 13. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 双 ChatPanel 继续读取全局 active 状态 | 消息、发送、审批串扰 | `MainChatPane` + `useChat` 显式 sid，单测覆盖双实例 |
| WS unsubscribe 无引用计数 | 关闭一屏导致另一屏断流 | 按 owner 引用计数，只在最后一个 owner 退出时退订 |
| 跨 Pane 移动误用 closeTab | side_task 被标记关闭、回退错误 | 移动使用独立原子 API，明确禁止调用 closeTab |
| 同 Tab 被重复打开 | 重复订阅、重复实例 | 打开 API 全局去重，跨 Pane 激活已有 Tab |
| KeepAlive 陈旧实例 | 移回 Pane 后状态复活 | key 带 paneId/viewVersion，跨 Pane 强制新实例 |
| BrowserLive 缓存实例重复 | 直播意图冲突 | 仅激活实例持有意图，补双 Pane 测试 |
| 文件拖入与 Tab 拖拽冲突 | 文件 drop 被误判为 Tab | MIME 判型互斥，保留裸 drop 与命令式拦截 |
| 检查器仍跟随全局 activeTab | 显示错误 Pane 内容 | 所有目标解析统一经过焦点 Pane |
| 添加到聊天落入错误 Pane | 用户看不到插入结果 | 固定定位唯一 chat Pane，并切换焦点 |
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
5. 主会话 Tab 可移动但不可复制、不可关闭。
6. 两个聊天 Pane 同时流式输出时，消息、草稿、滚动、发送、审批互不串扰。
7. 关闭一屏不会导致另一屏 WS 退订。
8. 检查器、Tab 快捷键、添加到聊天和文件打开均遵循焦点 / chat Pane 规则。
9. 关闭最后一个 Tab、关闭分屏、窄窗口降级均不留下空 Pane 或非法状态。
10. 安卓与 `≤768px` 保持现有单 Pane + 左侧抽屉体验。
11. `desktop npm run build`、定向单测、完整前端单测和新增 E2E 全部通过。
