# 代码审查报告（第 2 轮）：桌面中心 Tab 双 Pane 分屏 MVP —— 修复回归复查

- 审查日期：2026-12-10
- 审查对象：git worktree `.worktrees/tab-split`（分支 `feat/desktop-tab-split-view`）未提交改动（第 1 轮审查后的修复版本）
- 第 1 轮报告：`2026-12-09-desktop-tab-split-view-review.md`（5 个 bug，已标注全部修复收敛）

## 1. 第 1 轮 5 个 bug 的修复核对结论

| # | 修复核对 | 结论 |
|---|---|---|
| BUG-1 | MainChatPane hostPhase 采纳 watch 加 `registry.isFocused(props.paneId)` 守卫（MainChatPane.vue:66-71），TaskView provide `isFocused: (paneId) => activePaneId.value === paneId`（TaskView.vue:540）。守卫依赖归属判定而非值判定，符合修复建议 | ✅ 修复正确 |
| BUG-2 | SideChatPanel watch `sending` → `setTabSending(props.tabId, isSending)`（SideChatPanel.vue:519-521）、SubagentChatPanel watch `sending`（computed，源自 phase）→ `setTabSending('subagent:<id>', ...)`（SubagentChatPanel.vue:133-135）；两者 onUnmounted 均有 `setTabSending(..., false)` 兜底。但发现**两个新缺口**，见下文 BUG-N1 / BUG-N2 | ⚠️ 部分修复 |
| BUG-3 | `onTabDrop` 跨 Pane 分支带 `targetTabId: tab.id` + `place`（CenterTabBar.vue:328-334，place 从 reorderHint 读），emits 与 TaskView `onMoveToPane` 类型同步透传给 `moveTabToPane` | ✅ 修复正确 |
| BUG-4 | TaskView watch `[orientation, ratio]` → `persistCenterSplitLayout`（TaskView.vue:507-509）；`splitPane.commitSplit` 从 `readCenterSplitLayout()` 读比例偏好（useCenterTabs.ts:594）。但发现**新缺口**，见 BUG-N3 | ⚠️ 部分修复 |
| BUG-5 | 窄窗收敛改为 `collapseToPane(activePaneId.value)`（TaskView.vue:513-515） | ✅ 修复正确 |

转正后的回归用例（`code-review-verify-mainchatpane.test.ts` / `code-review-verify-tab-split.test.ts`）6 用例全绿，本轮回跑确认。

## 2. 总体结论

**不建议按当前状态合并：2 个已证实的新 bug（1 重要 + 1 建议）。** 5 个第 1 轮 bug 修复本身方向正确，但 D19 登记时序存在两个缺口（其一有功能影响，其一为健壮性加固），D14 持久化读写闭环上有一个会破坏「偏好供下次分屏使用」的回归。

## 3. 新问题列表

### BUG-N1【重要】子代理面板挂载时会话已在 RUNNING：D19 未登记，流式 Tab 可被移动（remount 丢流式状态）

- 文件:行：`desktop/src/components/chat/SubagentChatPanel.vue:125-135`
- 问题描述：SubagentChatPanel 的 `sending` 是 computed（`phase ∈ ACTIVE_PHASES`），D19 登记用非 immediate 的 `watch(sending, ...)`。watch 只在**值发生变化**时触发；子代理是后台任务，最常见的打开路径就是「主会话跑着、spawn 出子代理、用户中途点开它的 Tab」——面板挂载时 `phase` 已经是 RUNNING，`sending` 初值即 true 且从不变化，watch 永远不触发，注册表里没有 `subagent:<sid>`。此时用户拖动该 Tab 或右键「移到另一屏」，`moveTabToPane / splitPane` 照常放行，跨 Pane remount 丢流式状态——正是 BUG-2 要堵的场景，只是换了入口时序。
- 影响：D19 验收「流式进行中的 Tab（含子代理）不可移动」存在稳定复现的绕过路径；边路 SideChatPanel 无此问题（`sending` 是 ref，phase watcher 会在挂载后的 REST 快照写入 `sending.value = ACTIVE_PHASES.has(effectivePhase)`（SideChatPanel.vue:791），即使值不变也只是「恰好不触发」，但 ref 从 false→true 的常规路径都会触发；挂载即 RUNNING 的窗口期（fetchMessages 返回前）同样可能漏登记，概率低，主要缺口在 SubagentChatPanel）。
- 修复建议：两个面板的登记 watch 都加 `{ immediate: true }`（值不变时也登记一次），或把登记改为在 `onMounted` 里直接 `setTabSending(tabId, sending.value)`；immediate watch 最简单，且天然覆盖 props.tabId 变化前的初值。注意 immediate 回调里 `props.childSessionId` 已可用（setup 期），无时序风险。
- 复现：`code-review-verify-r2.test.ts` 的「挂载时子代理会话已在 RUNNING」用例（挂载后断言 `hasSendingTab` 应为 true，实际 false）。**当前失败，证实 bug 存在。**

### BUG-N2【建议】子代理面板卸载兜底依赖「watch 先把 sending 清为 false」的时序，后台 RUNNING 时卸载会残留登记、全局分屏永久禁用

- 文件:行：`desktop/src/components/chat/SubagentChatPanel.vue:133-135`（登记 watch）与 `:344-345`（卸载兜底）
- 问题描述：卸载兜底 `setTabSending(key, false)` 写的是**无条件清除**，这条路是对的；但存在一条与之冲突的残留路径——面板进入 KeepAlive 缓存（`onDeactivated`，不触发 onUnmounted）时，若会话此后转 RUNNING（后台子代理被主会话重新驱动），watch 触发 `setTabSending(key, true)`；随后用户**关闭该 Tab**，容器卸载触发 `onUnmounted` 清除——此时若 watch 因组件已停而**仍活跃**（KeepAlive deact 只停子树激活、watcher 默认不停止），卸载后的一次迟到 `sending` 变化（如 REST 竞态把 phase 写回 RUNNING）会在 `onUnmounted` 清除**之后**把 key 重新登记进注册表，且再无人清除：全局 `hasSendingTab` 恒为 true，分屏入口/边缘落点被永久禁用，直到刷新页面。
- 影响：低概率但不可自愈的全局分屏锁死。行为级复现（用例 2）目前通过，说明「常规卸载路径」清除正确；本条基于对 watcher 生命周期的静态分析，风险在于「卸载后迟到一次 sending=true」的竞态窗口。
- 修复建议：登记时把「key → 卸载标志」闭包化（`let disposed = false`，onUnmounted 置 true 并清除），watch 回调首行 `if (disposed) return`；或改用 `watchEffect` + `onCleanup`。属于加固性质，非阻塞。
- 复现：`code-review-verify-r2.test.ts` 用例 2 覆盖常规路径（已通过，作为回归锚点保留）；竞态路径建议修复后补「卸载后再变 RUNNING 不登记」的用例。

### BUG-N3【建议】切换会话把分屏比例偏好覆盖回工厂默认，D14「供下次分屏使用」失效

- 文件:行：`desktop/src/views/task/TaskView.vue:507-509`（写路径 watch）
- 问题描述：写路径 `watch([orientation, ratio], ...)` 没有区分「用户操作」与「会话状态初始化」。`orientation / ratio` 是按会话的 `SessionCenterTabsState` 投影：切换到一个从未分屏过的会话时，`getSessionState()` 按工厂建出 `horizontal / 0.5`，watch 立即把已保存的用户偏好（例如上会话调好的 `vertical / 0.65`）覆盖成 `horizontal / 0.5`；同时该会话读路径只在 `splitPane` 时读一次偏好，之后被覆盖的偏好永久丢失——用户在每个新会话里第一次拆分都回到 0.5 对半，调好的比例只对当前会话有效。
- 影响：与 D14「仅持久化方向与比例偏好……供下次分屏使用」的语义不符；用户设置的偏好实际只存活到下一次会话切换。属于持久化闭环缺口，不影响核心交互正确性，故列为建议。
- 修复建议：写路径加「值真实变化才持久化」的去噪——例如 watch 加 `{ flush: 'post' }` 并比较 `readCenterSplitLayout()` 已有值，或把持久化点收敛到 `setSplitOrientation / setSplitRatio / splitPane`（用户操作出口）里显式调用，而不是监听状态投影。
- 复现：`code-review-verify-r2.test.ts` 的「会话 A 拆分并调好 0.65 → 切到从未分屏的会话 B」用例（断言 `readCenterSplitLayout()` 应保持 0.65，实际被覆盖回 0.5）。**当前失败，证实 bug 存在。**

## 4. 复现测试说明

新增验证文件（本次审查新增，位于工作树内）：`desktop/src/components/chat/code-review-verify-r2.test.ts`

- 运行：`cd desktop && npx vitest run src/components/chat/code-review-verify-r2.test.ts`
- 当前 3 用例：2 失败（BUG-N1、BUG-N3）+ 1 通过（BUG-N2 的常规卸载回归锚点，保留作回归）。
- 修复建议落地后：N1/N3 的断言应转绿；N2 补「卸载后迟到 sending=true 不登记」用例。

## 5. 审查覆盖范围与未覆盖风险

已核对：5 个修复点的全部 diff；MainChatPane 焦点守卫与 TaskView registry provide；SideChatPanel / SubagentChatPanel 的 sending 登记与卸载清除时序（含 phase watcher、loadMeta/fetchMessages 写入路径、KeepAlive activate/deactivate）；CenterTabBar BUG-3 锚点透传链（drop → emit → TaskView → moveTabToPane）；splitPane 读偏好与 TaskView 写偏好 watch；转正回归用例 6 用例重跑全绿。

未覆盖（列入风险）：真实浏览器 DnD 与 KeepAlive 双面板运行期时序仍依赖 E2E（方案 §12.5 的 `tests/desktop-tab-split.spec.ts` 等仍未出现在 diff 中，需实施方确认）；BUG-N2 的竞态窗口（KeepAlive deactivate 后迟到 phase 写入）建议修复后以定向用例固化。
