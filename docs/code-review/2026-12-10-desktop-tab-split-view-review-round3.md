# 代码审查报告（第 3 轮）：桌面中心 Tab 双 Pane 分屏 MVP —— 修复收敛确认

- 审查日期：2026-12-10
- 审查对象：git worktree `.worktrees/tab-split`（分支 `feat/desktop-tab-split-view`）未提交改动（第 2 轮审查后的修复版本）
- 历史报告：第 1 轮 `2026-12-09-desktop-tab-split-view-review.md`（5 bug）、第 2 轮 `2026-12-09-desktop-tab-split-view-review-round2.md`（3 缺口）

## 1. 总体结论

**✅ 无 bug，审查收敛。** 第 1 轮 5 个 bug 与第 2 轮 3 个缺口（N1/N2/N3）全部修复正确且未引入新回归；累计 8 个问题均已用测试证实闭环。建议合并。

## 2. 第 2 轮 3 个缺口的修复核对

| # | 修复核对 | 结论 |
|---|---|---|
| BUG-N1 | 两个面板的 sending 登记 watch 均加 `{ immediate: true }`（SubagentChatPanel.vue:138-141、SideChatPanel.vue:523-526）：挂载即 RUNNING 时初值直接登记，无时序缺口。immediate 回调执行点在 setup 内，`props.childSessionId / props.tabId` 已可用，无前向引用风险 | ✅ 修复正确 |
| BUG-N2 | `sendingDisposed` 闭包标志：watch 回调首行守卫（迟到的 sending=true 不再登记），onUnmounted 先置位再兜底清除，封死竞态窗口。新增竞态固化用例（r2 文件「卸载后再出现迟到 phase 写回 RUNNING」）覆盖 KeepAlive deactivate 期间 watcher 仍活跃的场景。 disposed 守卫不会引入「正常流式期间漏登记」的窗口：置位仅发生在 onUnmounted（组件即将销毁，注册表同时被无条件清除），行为自洽 | ✅ 修复正确 |
| BUG-N3 | 持久化写点收敛到用户操作出口：`splitPane.commitSplit`（useCenterTabs.ts:596-597，拆分方向+恢复的偏好比例即写入）、`setSplitOrientation`（:742）、`setSplitRatio`（:752）；TaskView 的 watch 写点与 import 已移除。会话切换/工厂初始化不触发写，偏好不再被覆盖 | ✅ 修复正确 |

## 3. 本轮验证（全部通过，无失败用例）

新增 `desktop/src/composables/code-review-verify-r3.test.ts`（3 用例，正向闭环核验）：

1. **N3 闭环正向断言**：会话 A 调好 `vertical/0.65` → 切到从未分屏的会话 B → B 拆分后 `ratio` 为 0.65、方向为 vertical（修复前回退 0.5）；方向切换作为用户出口落偏好后，新会话拆分同样取到偏好。
2. **N2 加固不误伤**：卸载兜底清除只作用于自身 key，其他 Tab 的 D19 登记不受影响（A 登记 side:55 后，B 清除 side:66，moveTabToPane 对 side:55 仍拒绝；注销后放行）。
3. 配合既有回归：4 个验证文件（r3 / r2 / BUG-1 / tab-split）合计 **13 用例全绿**，其中 r2 的 N1/N2 竞态固化用例（挂载即 RUNNING 登记、卸载清除、迟到 phase 不重登记）全部通过。

## 4. 覆盖范围与残留风险（非 bug，供知悉）

- 已核对：N1/N2/N3 修复的全部 diff；immediate 登记时序（setup 期 props 可用性、phase computed 初值路径）；disposed 置位/清除顺序与 KeepAlive 场景；持久化出口收敛后各用户操作（拆分、方向切换、比例拖动）均落偏好、会话切换不落；三轮修复叠加区域（MainChatPane 守卫 × D19 注册表 × 持久化出口）无交叉影响。
- 残留风险（不构成 bug，不阻塞合并）：
  1. 真实浏览器 DnD 行为与 KeepAlive 双面板运行期时序仍依赖 E2E；技术方案 §12.5 承诺的 `tests/desktop-tab-split.spec.ts` / `desktop-tab-split-mobile.spec.ts` 未出现在本次 diff 中，建议实施方合并前补齐或在 issue 中记录为后续工作。
  2. `persistCenterSplitLayout` 在 `splitPane` 内同步调用 `readCenterSplitLayout`（每次拆分读写 localStorage 各一次）：频率极低（用户显式拆分才触发），无性能影响，仅记录口径。

## 5. 收敛判定

三轮累计 8 个问题（5 + 3）全部修复并经测试证实；第 3 轮未发现新问题，无需再开新一轮。验证文件清单（工作树内，可随本分支合入作为回归资产）：

- `desktop/src/composables/code-review-verify-r3.test.ts`（本轮新增，3 用例）
- `desktop/src/components/chat/code-review-verify-r2.test.ts`（4 用例，含 N2 竞态固化）
- `desktop/src/components/chat/code-review-verify-mainchatpane.test.ts`（1 用例，BUG-1）
- `desktop/src/utils/code-review-verify-tab-split.test.ts`（5 用例，BUG-2/3/4/5 + D19 行为回归）
