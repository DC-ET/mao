# 代码审查报告：桌面中心 Tab 双 Pane 分屏 MVP（feat/desktop-tab-split-view）

- 审查日期：2026-12-09
- 审查对象：git worktree `.worktrees/tab-split`（分支 `feat/desktop-tab-split-view`，基线 `1c84de1e`）未提交改动，共 24 个文件（15 修改 + 9 新增）
- 技术方案：`docs/plan/2026-12/2026-12-02-desktop-tab-split-view-technical-design.md`（已通读，重点核对 §4 状态机不变量、§6 拖拽契约、§7.6 订阅引用计数、D18/D19/D20）
- 已复核且**未发现功能性 bug** 的部分（供收敛参考）：
  - `useCenterTabs.ts` Pane 状态机主体：split / move / chat 归属转移 / 空源坍缩 / 单 Pane 归一化 / ratio 钳制 / D18 按 tab.id 去重 / D19 对 chat 与 splitPane、moveTabToPane 的拦截 / 批量关闭 D16 pane 作用域——状态机本身逻辑正确；
  - `useStreamWS.ts` 引用计数：owner 去重、最后一个 owner 才退订、发送失败回滚计数、重连按计数表补订、disconnect 先 MCP 清理再清三集合的顺序（§7.6 规则 6）均实现正确；
  - `center-tab-drag.ts` 模块级载荷：不写 text/plain、drop 不读 getData、MIME 判型互斥（F9/D7/D2 契约保持）；
  - 占位键 `__new_task__` → 真实 sid：实现里并无「逐字段拷贝」的迁移路径（状态始终以 Map key 寻址，新建态整对象由工厂创建），方案担心的字段丢失不成立；
  - `MainChatPane` 的 focus/prefill 按 Pane 登记、`withChatInput` 路由、`registerChatInput` 成对注册（ChatInput setup 注册 / onUnmounted 注销）；
  - 分隔条 pointer 拖拽的 rAF 节流、pointercancel/blur 收尾、键盘步进；边缘落点 `edgeFromPoint` 判定。
- 验证方式：下列每个 bug 均已写入可复现的失败测试（见 §3），先复现后记录，非凭推测。

## 1. 总体结论

**不建议按当前状态合并：5 个已证实 bug（1 阻塞 + 4 重要）。**

分屏核心状态机与 WS 引用计数的主体是正确的，但存在一个会直接破坏核心验收（G7 焦点检查器）的阻塞级 bug，以及若干与方案明确条款（D14、D19、§6.3、§9.2）不符的偏差。

## 2. 问题列表

### BUG-1【阻塞】MainChatPane 把焦点 Pane 的 phase 镜像写进后台 Pane 的私有状态

- 文件:行：`desktop/src/components/chat/MainChatPane.vue:65-69`
- 问题描述：`MainChatPane` 里「宿主 → pane 采纳」的 watch 没有「本 Pane 是焦点时才采纳」的守卫：

  ```ts
  const hostPhase = inject<Ref<TaskPhase>>('currentPhase')!
  watch(hostPhase, (phase) => {
    if (phase !== panePhase.value) panePhase.value = phase
  })
  ```

  `TaskView.currentPhase` 按 §7.1 的设计**只代表焦点 Pane**（`reportPanePhase` 只在 `activePaneId === paneId` 时写入）。主 Pane（焦点）流式时 `currentPhase` 变为 RUNNING，两个 Pane 的 `MainChatPane` 都 inject 同一个宿主 ref，后台 Pane 的 watch 也被触发，把 RUNNING 写进自己的 `panePhase`；`watch(panePhase)` 随即把它 `reportPhase` 上报，`paneChatPhases[secondary]` 被污染为 RUNNING。之后用户把焦点切回 secondary 时，`TaskView` 的镜像 watch（TaskView.vue:511-513）读 `paneChatPhases[secondary]`，右侧检查器的 `inspectorPhase` 显示「执行中」，而该 Pane 的会话实际是空闲的。
- 影响：焦点 Pane 语义（G7 / §8.1「后台 Pane 不抢占检查器」）被破坏，且污染会长期残留（后台 Pane 无人再写回 IDLE，只有该 Pane 自己的 ChatPanel 写 phase 才能纠正）。这与 BUG-2 叠加后影响面更大。
- 修复建议：采纳 watch 加焦点守卫。`MainChatPane` 需要感知「本 Pane 是否焦点」：由宿主经 `paneChatRegistry` 增加 `isFocused(paneId): boolean`（或在 provide 里注入 `activePaneId` ref），`watch(hostPhase)` 中 `if (!registry?.isFocused(props.paneId)) return`。注意不能简单比较 `phase !== panePhase.value` 来跳过——后台 Pane 的合法值恰好等于焦点值时守卫必须依赖归属判定而非值判定。
- 复现：`code-review-verify-mainchatpane.test.ts`（断言切焦点后 `currentPhase` 应为 IDLE，实际 RUNNING）。**该测试当前失败，证实 bug 存在。**

### BUG-2【重要】D19 流式禁移未覆盖 side_task / subagent Tab

- 文件:行：`desktop/src/views/task/TaskView.vue:314`（唯一登记点）、`desktop/src/components/chat/SideChatPanel.vue`（全文无 `setTabSending`）、`desktop/src/components/chat/SubagentChatPanel.vue`（同）
- 问题描述：方案 D19 明确「chat / side_task / subagent 均适用」。实现里只有 `TaskView.syncChatState` 对主会话 chat 登记 `setTabSending('chat', state.sending)`；SideChatPanel 与 SubagentChatPanel 各自持有实例级 `sending`（正是 D19 要保护、remount 即丢失的状态），却从未把 `side:<id>` / `subagent:<id>` 的 tabId 登记进注册表。`isTabIdSending` 因此永远查不到边路/子代理 Tab，`moveTabToPane / splitPane` 在这些 Tab 流式时照常放行。
- 影响：边路任务或子代理正在流式输出时，用户把该 Tab 拖到另一 Pane 或右键「移到另一屏」，跨 Pane remount（key 含 paneId，§5.3）会重置实例级 `sending / startedAt`：输入框解锁、停止按钮消失、耗时清零，边路面板还可能因卸载时 `unsubscribe` 误退订（若 main pane 也在用同 sid）——这正是 D19 立项要防的事故。
- 修复建议：两个面板在 `sending` 变化处登记。`SideChatPanel` 的 tabId = `props.tabId`（占位阶段是 `side:-{ts}`，会话落库后 `updateSideTaskTab` 不改 id，与 D19 注册键一致；注意 owner key 是 `side:<realSid>` 而 tabId 是 `side:<realSid>` 时二者相同，直接 `setTabSending(props.tabId, sending)`）；`SubagentChatPanel` 用 `subagent:<childSessionId>`。watch(`sending`) + `onUnmounted` 兜底清除，避免卸载后残留把 Tab 永久锁死。
- 复现：`code-review-verify-tab-split.test.ts` 两个断言（源码无 `setTabSending` 调用 + `moveTabToPane` 在未登记 sending 时放行返回 true）。**当前失败，证实 bug 存在。**

### BUG-3【重要】跨 Pane 页签级 drop 丢失 before/after 锚点，恒追加到目标 Pane 末尾

- 文件:行：`desktop/src/components/center/CenterTabBar.vue` `onTabDrop`（约 317-338 行）
- 问题描述：§6.3 落点 1 要求「目标 Pane 的某个 Tab：按现有中点算法插入 before/after」。`onTabDragover` 不区分 `sourcePaneId`，跨 Pane 拖到某个页签上时同样显示中点插入指示线（`reorderHint`）；但 `onTabDrop` 的跨 Pane 分支只发 `emit('move-to-pane', { tabId, fromPaneId, toPaneId })`，不带 `targetTabId` / `place`，`moveTabToPane` 无锚点即走 `to.tabIds.push(...)` 追加末尾。用户看到的插入位置与实际落点不一致（拖到第 2 个页签前，结果落在末尾）。
- 影响：功能可用但行为与视觉反馈矛盾，属于可稳定复现的交互错误；长 Tab 栏时错位明显。
- 修复建议：`onTabDrop` 跨 Pane 分支把 `const place = reorderHint.value?.tabId === tab.id ? reorderHint.value.place : 'after'` 与 `targetTabId: tab.id` 一并 emit；`TaskView.onMoveToPane` 与 `moveTabToPane` 的入参类型已支持这两个字段，仅需透传。
- 复现：`code-review-verify-tab-split.test.ts`（断言 `onTabDrop` 跨 Pane 分支应携带 `targetTabId`）。**当前失败，证实 bug 存在。**

### BUG-4【重要】分屏布局偏好持久化（D14）实现后未接线，方向/比例刷新即丢失

- 文件:行：`desktop/src/utils/center-split-layout.ts`（全文，生产代码零调用方）
- 问题描述：方案 D14 / §9.1 要求「仅持久化分屏方向与比例偏好」「刷新后……方向与比例偏好供下次分屏使用」。`center-split-layout.ts` 的 `persistCenterSplitLayout / readCenterSplitLayout` 已实现并有单测（center-tab-drag.test.ts:92-107 覆盖了钳制与坏数据回退），但 grep 全 src 目录：除该文件自身与两个测试文件外，**没有任何生产代码调用**——`TaskView` / `useCenterTabs` 均未读写。分屏方向、比例的持久化只完成了一半（工具函数 + 测试），数据链路未闭环：用户调好 70/30 上下分屏，刷新后再拆分永远回到 horizontal + 0.5。
- 影响：D14 验收不成立；且这是「实现了但忘了接线」型遗漏，后续维护者容易误以为已生效。
- 修复建议：`TaskView` 挂载时 `readCenterSplitLayout()` 初始化一次会话状态的 orientation/ratio（或在 `splitPane` 拆分时读取作为初值）；`setSplitOrientation / setSplitRatio`（或 watch(orientation, ratio)）时 `persistCenterSplitLayout(...)`。注意 §9.1「比例读取后钳制 0.25–0.75，非法值回退 0.5」已由工具函数实现，直接复用。
- 复现：`code-review-verify-tab-split.test.ts`（断言生产代码中必须存在调用方）。**当前失败，证实 bug 存在。**

### BUG-5【重要】窄窗自动收敛未保留焦点 Pane，违反 §9.2 且可能把用户正在看的屏合并掉

- 文件:行：`desktop/src/views/task/TaskView.vue:503-505`
- 问题描述：§9.2 要求「已经分屏的窗口缩到阈值以下时，调用 `collapseToPane(activePaneId)`：保留焦点 Pane 及其激活 Tab」。实现是：

  ```ts
  watch(isMobileViewport, (mobile) => {
    if (mobile && panes.value.length >= 2) collapseToPane(panes.value[0].id)
  })
  ```

  写死收敛到 `panes[0]`（视觉第一 Pane）。当焦点在 `panes[1]`（secondary）时，收敛会把用户**正在看**的 secondary 降级为合并对象：`collapseToPane` 的 keep 激活态是 `panes[0]` 的（通常是 chat），`panes[1]` 的激活 Tab 只是被 append 到 tabIds 尾部，窗口变窄的一瞬间用户眼前的内容被切走。
- 影响：窄窗（≤768px 触发 `isMobileViewport`）下用户当前正在操作/流式的 Pane 被后台化，激活态跳到另一 Pane 的内容，G9「自动收敛不破坏当前查看」的预期落空。
- 修复建议：改为 `collapseToPane(activePaneId.value)`；注意 `collapseToPane` 入参要求 pane 存在（`activePaneId` 恒指向存在的 Pane，安全）。
- 复现：`code-review-verify-tab-split.test.ts`（源码断言 `collapseToPane(activePaneId.value)`）。**当前失败，证实 bug 存在。**

## 3. 复现测试说明

两个验证文件（本次审查新增，位于工作树内，修复后应全部转绿，届时可转正为回归用例或删除重写）：

1. `desktop/src/components/chat/code-review-verify-mainchatpane.test.ts` — BUG-1 组件级复现（mock ChatPanel，复刻 TaskView 宿主逻辑，直接挂载两个 MainChatPane 模拟双 Pane）。运行：`cd desktop && npx vitest run src/components/chat/code-review-verify-mainchatpane.test.ts`
2. `desktop/src/utils/code-review-verify-tab-split.test.ts` — BUG-2/3/4/5（源码级 + 状态机行为断言）。运行：`cd desktop && npx vitest run src/utils/code-review-verify-tab-split.test.ts`

当前两个文件共 6 个断言用例，全部失败（对应上述 5 个 bug；BUG-4 因测试文件引用造成的首次误判已修正口径后失败）。修复时建议将断言改为正向行为断言后转正。

## 4. 审查覆盖范围与未覆盖风险

已逐行读：useCenterTabs.ts（全文 1507 行）、useStreamWS.ts（订阅/重连/disconnect 路径 + 事件分支）、TaskView.vue（分屏接线、检查器、快捷键、withChatInput）、MainChatPane.vue、CenterPane.vue、CenterPaneLayout.vue、CenterTabBar.vue（全文）、CenterTabContainer.vue、center-tab-drag.ts、center-split-layout.ts、useChat.ts / useStreamWS.ts / SideChatPanel / SubagentChatPanel / FileViewer 等 diff 全量、useCenterTabs-pane.test.ts、useStreamWS.test.ts 新增段、center-tab-efficiency.test.ts 相关断言。

未覆盖（列入风险，不作为 bug）：
- 真实浏览器环境的 HTML5 DnD 行为（dragenter/dragleave 抖动、Electron 特性），单测无法替代 E2E；方案中的 `tests/desktop-tab-split.spec.ts` 等 E2E 未在本次 diff 中出现（可能尚未编写，属方案 §12.5 缺口，请实施方确认）。
- SideChatPanel / SubagentChatPanel 的 KeepAlive deactivate/remount 与 owner 订阅的边界时序（依赖挂载顺序，建议实施方在修复 BUG-2 的登记逻辑时一并补 KeepAlive 场景用例）。
- `browser_live` / `workspace_overview` 双 Pane 缓存实例行为的运行期表现（静态审查未发现接线错误，但方案 §5.4 要求补测试，未见新增用例）。
