# E2E 稳定性治理（Playwright）

> 适用：`mao/tests/**` 的 Playwright 全量回归。关键词：E2E flaky、mao_e2e 残留、菜单一闪而过、revalActiveSession 关菜单、retries、trace、全量回归。

## 1. 全量回归的固定动作

```bash
cd /opt/mao/mao            # 或当前 worktree 根
bash scripts/e2e-setup.sh --force   # 必须：重建隔离库 mao_e2e（迁移 + 最小种子）
npm test                            # playwright：自动拉起 :9180 后端 / :5200 admin / :5201 desktop
```

- **不要连续两轮复用同一个 `mao_e2e`**：用例会写库（归档、改分组别名、定时任务等），第二轮起
  种子状态被上一轮改过，`desktop.spec.ts` 的分组改名、`desktop-new-session-reveal.spec.ts`
  的滚动断言这类「依赖种子初始形态」的用例会假失败。已在 2026-12-22 复现并在全新库上验证通过。
- 只有单条用例排查时才允许不重建；此时先跑一条、失败再用 `--force` 复核。
- `--force` 会 DROP `mao_e2e`。它是 E2E 专用库，不承载任何真实数据；动手前仍建议
  `mysqldump -umao_e2e -p mao_e2e > /tmp/mao_e2e_backup.sql` 留底。

## 2. 可靠性旋钮（已在 `tests/playwright.config.ts` 固化）

- `retries`：本地 1 次、CI 2 次。重试通过会在报告里记为 **flaky**，不是「通过」——出现过 flaky
  的用例要按 §3 分诊，不能靠重试长期兜。
- `trace: 'retain-on-failure'` + `screenshot: 'only-on-failure'`：失败现场在
  `test-results/`（已 gitignore）。看时间线用 `npx playwright show-trace <trace.zip>`。
- `workers: 1`：E2E 共用种子库与单套后端，并行会互相污染，不要调大。

## 3. 失败分诊四步

1. **单跑**：`npx playwright test tests/<file>.spec.ts --project=<项目> --grep "<用例名>"`。
   单跑通过 → 时序或跨轮次状态问题，不是功能回归。
2. **换基线**：同一命令在主工作区（改动前代码）再跑一次。两边都失败 → 既有问题，与本次改动无关。
3. **看现场**：`error-context.md` 里有可访问性快照，先确认「元素不存在」还是「元素存在但被盖住」。
4. **定位关闭源**：浮层类（右键菜单 / 下拉）一闪而过时，用 `page.evaluate` 挂
   `MutationObserver`（记录 `menu-add` / `menu-remove` 时间戳）配合 `scroll` / `click` / `mousedown`
   捕获监听，能直接看出是被哪类事件关掉的。

## 4. 已知时序陷阱：首屏自动导航未落定时交互

`/` 进入任务面板会 `resolveInitialRoute → navigateToLatestSession`，随后
`watch(activeSessionId)` 触发 `revealActiveSession`（滚动定位 + **关闭所有已打开浮层**）。
如果用例在恢复流程没收尾时右键，菜单会「打开 10ms 后消失」，表现为右键点不到菜单项。

- 用例侧：先等 `openTaskPanel` 落定（`.pane-detail .session-item.active` 就位），需要进分组二层
  时走「回第一层 → 点分组头」的显式导航（`tests/desktop-session-list-navigation.spec.ts` 的
  `openWorkspaceGroupDetail`），不要直接依赖自动恢复落到的二级页。
- 产品侧保持现状：导航落定后关闭浮层是正确行为，不需要为此改组件。

## 5. 写新用例的约定

- 断言优先用**可见性 / 数量 / 文案**这类稳定条件（`expect(locator).toHaveCount(2)`），
  不用 `waitForTimeout` 猜时间。
- 右键 / 悬浮类交互前，确认目标处于「稳定可交互」状态（面板已渲染、导航已落定、无过渡动画）。
- **直达深链（`/tasks/:id`）先等应用壳（`.top-nav`）挂载再断言业务容器**：会话数据未就绪时路由守卫
  可能把地址改回 `/`，`.chat-panel` 就永远不出现（与超时长短无关）。`openChatPanel` 里已做「壳就绪后
  地址被改走则再直达一次」的自愈，新用例沿用即可，不要各自重写。
- 依赖种子数据形态的用例（分组名、归档态、条数），要么自建数据，要么在用例内先断言初态，
  不要假设上一轮没改过库。
- 新增 `data-testid` 优先于复用的结构类名；但不要在本次改动里大规模替换既有选择器。