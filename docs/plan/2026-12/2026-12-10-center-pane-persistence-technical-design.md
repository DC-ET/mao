# 中心 Tab Pane 归属持久化技术方案

- 日期：2026-12-10
- 状态：已实施（2026-12-10，实现 commit `593ce087`；原状态：评审通过并已修订）。实施偏差：视口守卫按 `window.innerWidth > 768` 而非设计的 960×560，清理函数为 `clearAllPersistedCenterPanes`，`applyPersistedPanes` 补记 `recordActiveTabFor`
- 触发：用户反馈「分屏状态下刷新页面，回来后合并成了单屏」。现行 D14 决策为「仅持久化方向与比例，Pane 成员不持久化」，刷新后一律收敛单屏；本方案在不动该全局 key 的前提下补齐按会话的 Pane 归属持久化。
- 关联文档：`docs/plan/2026-12/2026-12-02-desktop-tab-split-view-technical-design.md`（D14 行、§9.1 持久化小节，实施时同步修订）
- 关联代码：
  - `desktop/src/composables/useCenterTabs.ts`（状态机 + notifyTabsChanged + restore 系）
  - `desktop/src/views/task/TaskView.vue`（loadSession 还原链）
  - `desktop/src/utils/center-split-layout.ts`（既有全局布局 key，不动）
  - `desktop/src/utils/center-active-tab.ts`（既有激活态 key，不动）
  - `desktop/src/stores/auth.ts`（logout 清理链）

## 0. 结论

分屏状态下刷新页面，恢复「两个 Pane + 各自 Tab 归属 + 焦点 Pane」。

重建范围采用方案 A（推荐第一期）：只对刷新后本就能重建的 Tab 参与 Pane 归属还原——可还原类型为边路任务 `side:{sid}`、子代理 `subagent:{sid}`、轨迹 `trace`；file / diff / file-manager / delivery / git / browser-live 等文件类 Tab 刷新即丢、不参与还原（与既有「文件类 Tab 刷新不重建」口径一致）。主会话 `chat` 的归属由 `chatPaneId` 表达并持久化，始终参与还原。两侧均为边路任务 / 子代理的典型分屏场景可完整恢复；`[主会话 | 文件]` 类分屏刷新仍回单屏，属既有行为。方案 B（持久化文件 Tab 描述符以完整重建）列为可选扩展，不在本期。

## 1. 现状

- Tab 状态纯内存：`sessionTabsMap`（useCenterTabs.ts 模块级 ref）刷新即空。
- `center-split-layout.ts`：key `mao:center-split-layout:v1`，全局非按会话，存 `{v:1, orientation, ratio}`；写点在 splitPane / setSplitRatio，读点仅 splitPane 恢复初值。D14 依据此 key 实现「刷新回单屏、方向/比例作下次分屏初值」。
- `center-active-tab.ts`：key `mao:center-active-tab:{sid}`，存焦点 Pane 的激活 Tab（边路/子代理按 sideSessionId 锚定，不用占位 id）；`clearAllPersistedActiveTabs` 在 logout 清理。
- `side-task-tabs.ts`：key `mao:closed-side-tasks:{sid}`，closeTab 打标防还原。
- 刷新还原链（TaskView.loadSession）：`getPersistedActiveTab` → `restoreSideTaskTabs`（直接子级默认重建、深层点名，硬编码落 panes[0]）→ `restoreActiveTab`（仅焦点 Pane activeTabId==='chat' 时生效）→ 子代理点名重建 → `restoreTraceTab` → initialLoading=false。文件类 Tab 完全不重建。
- 关键约束：
  - D11/D17 焦点模型：activePaneId 每会话共享，状态写入必须走状态机（activateInPane 等），还原不得绕过直改。
  - §9.2 分屏可用条件：非 Capacitor、非新建态、中区 ≥960×560、≥2 Tab；窗口缩小 watch 调 `collapseToPane`，重新拉宽不自动恢复分屏（既有文档口径）。
  - 占位边路 Tab（sideSessionId<=0，id `side:-{ts}`）未落库，刷新后不存在；还原匹配必须按真实 `side:{realId}` 锚定。
  - 视图层 KeepAlive key 含 paneId（第一轮修复）：还原后 pane 归属正确才不会出现假页签。

## 2. 存储设计

新 key：`mao:center-panes:{sid}`（按会话，与 `mao:center-active-tab:{sid}` 同模式）：

```ts
{
  v: 1,
  panes: [
    { id: 'main',      tabIds: ['side:12'], activeTabId: 'side:12' },
    { id: 'secondary', tabIds: ['side:34'], activeTabId: 'side:34' },
  ],
  chatPaneId: 'main',
  activePaneId: 'secondary',
  ts: 1765320000000,
}
```

- `orientation` / `ratio` 维持现有全局 key `mao:center-split-layout:v1` 不动，最小改动。
- 写入前过滤：`tabIds` 只保留可还原 Tab（side_task / subagent / trace）；文件类 id 直接剔除。`chat` 不写入任何 pane 的 `tabIds`（不变量 1/7），归属只由 `chatPaneId` 表达。（评审修订：原示例误把 `'chat'` 写进 `tabIds`——`repairStateInvariants` 会把不在 `state.tabs` 里的 id 静默剔除，照抄错误示例会引入隐性偏差，示例已修正。）
- 过滤后只剩单 Pane 时删除该 key，不留脏数据。
- 占位会话 `__new_task__` 不写（同 `recordActiveTabFor` 现有守卫）。
- 占位边路 Tab（`side:-{ts}`）天然被过滤剔除。

### 写点

收敛在 `notifyTabsChanged`（非 syncOnly 分支），与 `recordActiveTabFor` 同点位、同「按本次变更涉及的会话写入」规则（`changedSessionId` 优先）。`splitPane` / `moveTabToPane` / `closeTab` / `closeSplit` / `collapseToPane` / `activateInPane` / `open*` 系列等全部汇经 `notifyTabsChanged`，天然全覆盖。

**还原窗口抑制（评审修订）**：还原链上除 syncOnly 的 `restoreSideTaskTabs` / `restoreSubagentTabs` 外，还有非 syncOnly 写点——`restoreActiveTab` 命中时的 `notifyTabsChanged(sid)`（还原链上至多 3 次：边路还原块、子代理还原块、`restoreTraceTab` 内部）与 `restoreTraceTab` 内部 `openTraceTab` 的写点。若不抑制，`applyPersistedPanes` 执行前持久化记录已被覆盖为单 Pane 中间态，双 Pane 还原在主路径失效。因此 `notifyTabsChanged` 增加模块级「还原窗口」开关：`loadSession` 进入还原链前置位、`applyPersistedPanes` 完成后清除（try/finally 保证异常路径也会清除），窗口内跳过 panes 落盘；激活态 `recordActiveTabFor` 不受影响，维持现有行为。窗口期间的真实用户交互（极端竞态）不落盘，由下一次正常 notify 兜底，不影响正确性。

### 清理链

| 时机 | 动作 |
|---|---|
| `removeSessionTabsFor`（删会话 Tab） | 同步删 `mao:center-panes:{sid}`；删除必须放在 `has()` 判断**之前**（与该函数里 `persistActiveTab(sessionId, null)` 同位），否则「内存无 Tab 但 localStorage 有记录」的会话会残留 |
| logout（auth.ts 清理链） | 新增 `clearAllCenterPanes()`，与 `clearAllPersistedActiveTabs` / `clearAllClosedSideTasks` 并列 |
| 关闭边路任务 | 无需处理：closeTab 后 notifyTabsChanged 重写，已关 id 自然不再出现 |

## 3. 还原时序（TaskView.loadSession）

在现有链路上插两步，其余不动：

```
getPersistedActiveTab(sid)                    ← 现有
refreshSideTasks → restoreSideTaskTabs        ← 现有（Tab 重建，落 panes[0]）
子代理点名还原 restoreSubagentTabs            ← 现有
restoreTraceTab(sid)                          ← 现有
★ applyPersistedPanes(sid)                    ← 新增：套用持久化 Pane 归属与焦点
★ 还原窗口关闭（§2 写点：开关清除，恢复正常落盘，与 apply 是否生效无关）← 新增
initialLoading = false
```

### applyPersistedPanes（新增，收口在 useCenterTabs 内部）

1. 读 `mao:center-panes:{sid}`；无记录 / 版本不符 / 只有一个 pane → 直接返回（维持现状单屏）。
2. 视口守卫：中区宽 ≥960 且高 ≥560 才套用（§9.2 分屏可用条件的宽高两项；「≥2 Tab」一项由第 3 步过滤天然满足）——不满足时跳过，拉宽后不自动恢复分屏，与既有文档口径一致。
3. 以持久化 `panes[].tabIds` 为蓝本，剔除「本次没重建出来的 id」（含已关闭的边路任务），`chat` 强制归入 `chatPaneId`；写入后过 `repairStateInvariants` 兜底（tab 去重、悬空 activeTabId 回退 chat）。
4. 收敛检查：某 Pane 过滤后为空且不拥有 chat → `normalizeToSinglePane` 合并回单屏并删除持久化记录（例：右侧只有一个子代理 Tab 且子代理列表拉取失败）。
5. 生效时按持久化 `activePaneId` / 各 `pane.activeTabId` 完整落焦点，是焦点还原的唯一收口（评审修订：不再在 apply 之后补调 `restoreActiveTab`——apply 已按双 Pane 各自激活态落焦点；`restoreActiveTab` 只持有一条全局记录，还原不了双 Pane 各自的激活态，且其守卫「焦点 Pane activeTabId === 'chat'」在 apply 落焦点后必然短路成 no-op，保留只会引入两套焦点语义）；`viewVersion++` 触发视图重算（KeepAlive key 含 paneId，归属正确即不出现假页签）。

时序理由：必须等 `restoreSideTaskTabs` / `restoreSubagentTabs` / `restoreTraceTab` 把 Tab 重建完，归属映射才找得到目标；中途的 `restoreActiveTab` 在单屏态激活会把焦点落到 main，最终由第 5 步按持久化焦点覆盖，语义正确。还原链中途这些非 syncOnly 写点一律不落 panes（还原窗口抑制，§2 写点），最终归属与焦点由 apply 一次写全。焦点语义（D11/D17）不绕过 `activateInPane` 直改——apply 函数本身是 useCenterTabs 内部状态机的还原入口，对外仍走既有 API。

## 4. 涉及文件

| 文件 | 改动 |
|---|---|
| `desktop/src/utils/center-panes.ts`（新） | key 规则、read/write/clearAll、v 校验（对齐 center-active-tab 写法） |
| `desktop/src/composables/useCenterTabs.ts` | notifyTabsChanged 写点 + 还原窗口开关（try/finally 保证清除）+ `applyPersistedPanes` 还原入口；更新 restore 处「分屏不持久化」注释 |
| `desktop/src/views/task/TaskView.vue` | loadSession 尾部接线（第 3 节时序）+ 还原窗口置位 |
| `docs/plan/2026-12/2026-12-02-desktop-tab-split-view-technical-design.md` | D14 决策行改写、§9.1 持久化小节更新 |
| `changelog/unreleased/2026-12-10-center-pane-persistence.md`（新） | 用户可见行为变更碎片 |

预计实现约 170 行 + 测试约 300 行，工作量 0.5~1 天。

## 5. 测试清单

- `center-panes.test.ts`（新）：过滤规则（含「chat 不进 tabIds」断言）、v 版本兼容、clearAll、占位会话不写。
- `useCenterTabs.split-layout.test.ts` 增补：
  - 写点：split / move / close / activate 各触发一次且内容正确；收敛单屏后 key 被删（`closeTab` / `collapseToPane` / `closeSplit` 三条路径并列显式断言）。
  - 还原窗口抑制（评审修订新增）：模拟还原链中途 `restoreActiveTab` / `openTraceTab` 命中（多次非 syncOnly notify）后，持久化记录仍保持刷新前的双 Pane 归属；窗口关闭后恢复正常落盘。
  - `applyPersistedPanes`：双 Pane 完整还原（含各自激活态与焦点）；未重建 id 剔除；secondary 空且无 chat → 收敛单屏并删 key；小视口跳过；closed side task 剔除；跨会话隔离（会话 A 的记录不影响会话 B 的还原与落盘）。
- 回归：现有 `restoreSideTaskTabs` / `restoreActiveTab` 用例全部保持通过（还原主链路未被改写）。

## 6. 边界与风险

- 子代理 Tab 还原口径不变：仍只有「上次正停在的那个」被点名重建；若它持久化在 secondary，applyPersistedPanes 会把它移过去，其余子代理不重建的既有口径不动。
- 含边路 / 子代理轨迹 Tab（`trace:{sid}`）的分屏刷新后会静默退化单屏（该类 Tab 不重建，归属映射剔除后空 Pane 收敛单屏），属预期行为，QA 不按缺陷报。（评审修订补充）
- 中途 API 失败（边路列表拉取失败）：Tab 重建不全 → 归属映射自动剔除 → 空屏收敛单屏，不会白屏或假页签。
- localStorage 容量：每会话一条、仅 id 数组，量级忽略不计。
- 风险最大点是还原时序与焦点语义（D11/D17），已通过「还原窗口抑制 + 最后统一 apply 落焦点」规避。
- 方案 B（可选扩展，不在本期）：额外持久化 file Tab 描述符（filePath/workspaceRoot/title）与单例 Tab（git / file-manager / browser-live 按 type 重建），diff / delivery 不重建；需处理工作区失效等边界，工作量约翻倍，届时另开方案。
