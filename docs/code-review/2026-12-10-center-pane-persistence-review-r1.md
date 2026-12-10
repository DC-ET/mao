# 代码审查报告：桌面端分屏 Pane 归属持久化（center-pane-persistence）

- 日期：2026-12-10
- 审查范围：worktree `feat/center-pane-persistence` 未提交改动（desktop/src/utils/center-panes.ts 新增、useCenterTabs.ts、TaskView.vue、stores/auth.ts 及测试）。
- 审查方式：逐行走读 + 在 desktop 下用临时 vitest 复现（复现用例已验证，报告后清理，不在工作区遗留）。验证时基线 `npx vitest run src/utils/center-panes.test.ts src/composables/useCenterTabs.split-layout.test.ts` 35 用例全绿；全量 `npx vitest run` 288 文件 / 3148 用例全绿。
- 结论：**有阻塞项 1 个、重要项 2 个**。阻塞项修复前不建议合并。

---

## 阻塞（功能不可用级）

### B1. applyPersistedPanes 收敛检查只看 secondary：main 过滤后变空且不拥有 chat 时，留下一个完全空白的 main Pane

- 位置：`desktop/src/composables/useCenterTabs.ts:491-497`（`applyPersistedPanes` 内收敛检查段）
- 问题描述：收敛条件写成

  ```ts
  const secondary = otherPane.id === 'secondary' ? otherPane : chatPane
  if (secondary.tabIds.length === 0 && persisted.chatPaneId !== secondary.id) { ...收敛单屏... }
  ```

  只检查 secondary。但 chat 归属 secondary（`[xxx | chat]` 分屏）时，**main（otherPane）**同样可能过滤后变空且不拥有 chat——此时两个条件都不命中，函数继续把 `[空 main, chatPane(secondary)]` 写进 state 并落盘，产生「左屏既没有 chat 也没有任何 Tab」的永久空白 Pane。
- 触发场景（高频）：
  1. 用户把 chat 分到右屏（`moveTabToPane('chat', …)` 或 `splitPane('chat', …)`），左屏只放文件 Tab（`[main=file | secondary=chat]`，看代码+看聊天是常见布局）。刷新后文件 Tab 按「刷新即丢」口径剔除 → main 空。
  2. 左屏只有轨迹 Tab（`[main=trace | secondary=chat]`），用户停在右屏 chat（激活记录=null），还原链 `restoreTraceTab` 因 `persisted?.type !== 'trace'` 短路不重建 trace → main 空。
- 设计文档口径：`docs/plan/2026-12/2026-12-10-...design.md` §6 明确「空 Pane 收敛单屏，属预期行为，QA 不按缺陷报」；且状态机所有其他产生空 Pane 的路径（closeTab、moveTabToPane、splitPane 的源空守卫、closeSplit）都会删除空 Pane 并归一化（§4.2 不变量）。apply 这里是唯一漏网点。
- 复现（已验证，`desktop` 下 vitest 实测输出）：

  ```ts
  // 预写记录：[main=file:/w/a.ts | secondary=chat]，chatPaneId='secondary'
  resetCenterTabs(); openPaneRestoreWindow()
  const tabs = useCenterTabs(ref('100'))
  void tabs.tabs.value              // 触发 getSessionState 建 state（真实 UI 渲染必经）
  tabs.restoreSideTaskTabs('100', [])
  const applied = tabs.applyPersistedPanes('100')
  // 实测：applied === true；panes.length === 2；paneView('main') === []
  // 期望：applied === false；panes.length === 1（收敛单屏，记录删除）
  ```

- 影响：用户刷新后看到左半屏完全空白（无 Tab 栏、无内容），且无 TabBar 入口可以关闭或操作该屏；每次刷新/apply 都会把空双屏记录写回（`persistSessionCenterPanes` 落盘），不会自愈。焦点还原到空 main 时（activePaneId='main'）用户首屏直接是空白屏。
- 修复建议：收敛检查应覆盖两个 Pane——对「过滤后 tabIds 为空且不拥有 chat」的那个 Pane 做收敛（main 空则收敛到 chatPane 单屏并删记录；secondary 空按现逻辑）。注意 main 空 ≠ secondary 空时的合并方向不同（保留 chatPane 的归属）。

---

## 重要

### I1. 还原窗口是全局布尔，并发 loadSession（刷新后快速点另一个会话）时窗口被先完成的一方提前关闭，后完成一方的分屏记录被单屏中间态覆盖

- 位置：`desktop/src/composables/useCenterTabs.ts:60-69`（模块级 `let restoreWindowOpen = false` + 开/关函数）；`desktop/src/views/task/TaskView.vue:1657-1662`
- 问题描述：TaskView 的路由 watcher 回调是 async 且不互斥，`loadSession(A)` 与 `loadSession(B)` 可以并发（A 的还原链停在 `await refreshSideTasks` / `await api.get(.../subagents)` 网络在途时用户点击会话 B）。还原窗口是**全局布尔**：
  - B 先完成：`applyPersistedPanes(B)` 后 `finally closePaneRestoreWindow()` 把布尔置 false；
  - A 恢复执行：还原链上 `restoreActiveTab(A)` / `restoreTraceTab(A)` 命中时走非 syncOnly `notifyTabsChanged(A)`，此时窗口已关，A 的单屏中间态（重建 Tab 全在 panes[0]）按正常写点落盘，把 A 的双屏记录覆盖成单屏（通常直接触发 `persistCenterPanes` 删 key）；
  - 随后 `applyPersistedPanes(A)` 读到已被覆盖的记录 → 返回 false → A 的分屏还原失效，记录不恢复。
- 复现（已验证，模拟真实交错：A open → B open/apply/finally close → A 链上 restoreActiveTab 命中 → apply(A)）：

  ```ts
  // 预写 A(100) 双屏记录 + A 的激活记录(side:12)，resetCenterTabs 后：
  openPaneRestoreWindow()                 // loadSession(A)
  // ...loadSession(B) 全程：open（无效果）→ apply(B) → finally close
  closePaneRestoreWindow()
  // A 的 await 返回，gen 未过期，还原链继续：
  tabsA.restoreSideTaskTabs('100', [{id:11},{id:12}])
  tabsA.restoreActiveTab('100')           // 命中 → notify 落盘
  // 实测：store.get('mao:center-panes:100') === undefined（记录被删）
  //      applyPersistedPanes('100') === false（A 分屏丢失）
  ```

- 影响：触发条件是「刷新/进入会话后还原链未完成时切换会话」，实际操作中不难发生（还原链含两次网络请求）。后果是该会话的分屏归属丢失（下次刷新回单屏），不丢业务数据、无崩溃，但正是本需求要保的行为。反向交错（B 慢于 A）同样成立：A 的 finally 提前关窗，B 的还原链写点失去抑制。
- 修复建议：窗口语义应按会话作用域而非全局布尔。最小改法：把 `restoreWindowOpen: boolean` 换成 `Set<string>`（记录处于还原窗口的会话 id），`notifyTabsChanged` 抑制条件改为「窗口集合包含本 sid」；`openPaneRestoreWindow(sid)` / `closePaneRestoreWindow(sid)` 带会话参数。或者简单点：窗口内抑制仍全局，但 `loadSession` 在 open 之前先关闭上一个未决窗口不再可能——按 sid 集合是最直接的。

### I2. applyPersistedPanes 落焦点后不重写「激活态记录」（recordActiveTabFor），窗口关闭后若还原链上的写点恰好是链上最后一次 notify，激活记录与还原后的焦点 Pane 不一致

- 位置：`desktop/src/composables/useCenterTabs.ts:446-508`（apply 内只调 `persistSessionCenterPanes`，未同步 `recordActiveTabFor`）；配合 `notifyTabsChanged:378-388`
- 问题描述：还原链上的 `restoreActiveTab` 命中时会把激活记录写成「中间态焦点（main）视角」的值；`applyPersistedPanes` 之后焦点 Pane / 各 Pane 激活态按持久化记录重落，但激活记录不再刷新（apply 直接写 panes key，不走 notify）。多数情况下二者碰巧一致（见下），但存在真实不一致的交错：
  - 刷新前用户停在 secondary 的 side:12 → 激活记录={side_task,12}、panes 记录 activePaneId='secondary'。还原链 `restoreActiveTab` 命中后激活记录仍是 12——一致，无害。
  - 刷新前用户焦点在 main 的 chat（激活记录=null）但 secondary 激活过 side tab…… 还原链 restoreActiveTab 短路，激活记录=null，apply 后焦点=main chat——一致。
  - **不一致场景**：还原链中途某次非 syncOnly notify（如窗口泄漏路径 I1 中 restoreTraceTab→openTraceTab 命中，或还原窗口关闭后还原链尚未走完的任何写点）把激活记录写成中间态视角值；或者 `applyPersistedPanes` 按记录把焦点落到 secondary 后，用户下次刷新 `restoreActiveTab` 读到的激活记录与 panes 记录视角不同——由于 apply 每次都按 panes 记录重落焦点，激活记录漂移目前会被 panes 记录「掩盖」，但两条记录的写点时机不同（激活记录在窗口内正常写、panes 记录被抑制），一旦二者对「焦点 Pane 激活 Tab」的判断分叉（例如激活记录指向一个 panes 记录中不存在/归属不同的 Tab），`restoreActiveTab` 与 `applyPersistedPanes` 的焦点语义会来回跳。
- 复现（机制已验证）：apply 后 `store.get('mao:center-active-tab:100')` 保持 apply 前的值（probe 实测为还原链中间态写入值），与 apply 后的 `activePaneId` / `paneActiveTabId` 无同步。
- 影响：当前主路径下被 panes 记录兜住（二次刷新实测还原正确），属于低概率但真实存在的双记录源漂移；是 I1 的伴生问题（I1 修复为按会话窗口后，本问题在「还原链提前结束」路径仍会暴露）。
- 修复建议：`applyPersistedPanes` 成功路径末尾按还原后的焦点 Pane 调用一次 `recordActiveTabFor(sid, 焦点Pane激活Tab)`（或复用 notifyTabsChanged 的激活态写入逻辑），保证两条记录一致。此项可与 I1 一并修。

---

## 已排查、确认不是问题（避免后续误报）

以下候选点均写测试验证过，行为符合设计口径，不列入 bug：

1. **`[side | chat]` 分屏（chat 在 secondary、secondary.tabIds 为空）**的持久化与还原均正确，不收敛单屏（既有用例已覆盖）。
2. **记录外的轨迹 Tab（还原链重建）保留在 main 中间态**，chatPane=main / =secondary 两种落点都验证正确（extraMainIds 逻辑无误）。
3. **未重建 id 剔除、激活悬空回退**：secondary 激活悬空回退 tabIds[0]、chatPane 激活悬空回退 chat，均正确（既有用例覆盖 + 补充验证焦点在 main 的悬空场景）。
4. **子代理点名还原**：subagent:34 落在中间态 main 后，apply 能正确搬回 secondary 并恢复激活与焦点（实测通过）。
5. **还原窗口内抑制**：单会话串行还原链上（真实主路径）窗口开/关平衡，中途 restoreActiveTab / openTraceTab 写点不会覆盖待还原记录（既有用例覆盖）。
6. **清理链**：`removeSessionTabsFor` 在 `has()` 前清 panes 记录、logout 清全部、坏记录（v≠2 / 悬空 chatPaneId / 重复 pane id / 坏 JSON）读取回退 null——均验证通过。
7. **窄窗 ≤768 跳过还原、文件类 Tab 刷新即丢（secondary 只含文件类时收敛单屏）**：口径内行为，非 bug。
8. **写点过滤**（占位边路 Tab 剔除、文件类剔除、chat 不进 tabIds、非 restorable 激活态写 'chat'）：与读侧 apply 的悬空处理配套，实测一致。

## 备注

- 复现测试均为临时文件（/tmp 起草、desktop 下运行后已删除），未在工作区遗留；B1 / I1 的复现代码已摘录在报告内，可直接改写为正式回归用例。
- 全量回归（288 文件 / 3148 用例）在审查时点全绿，上述问题均为既有测试未覆盖的分支。
