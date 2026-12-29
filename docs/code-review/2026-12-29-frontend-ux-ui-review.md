# 2026-12-29 前端 UI / 交互 / 可访问性代码评审

- 日期：2026-12-29
- 范围：`desktop/src`（桌面端 / Web / 分享页）、`admin/src`（管理后台）
- 方法：静态读码，逐条核对调用链与 Element Plus 行为；未在真实浏览器 / 读屏环境跑 E2E
- 复核：同日逐条对照当前工作区源码确认存在性与修复价值，只保留确实存在且有明确修复收益的条目
- 去重：不复述 `docs/code-review/2026-12-*.md` 中已记录并修复的逻辑 BUG（Esc 全局回退双消费、标签页裸 `navigator.clipboard`、`fetchMyDevices` 清空、`toolDisplay` 截断 emoji 等）
- 严重度：P1（高，易误操作或主要状态错误）/ P2（中，特定路径下可见错误或明显体验损耗）/ P3（中低，可访问性与细节打磨）

## 结论摘要

| 编号 | 类型 | 严重度 | 模块 | 位置 | 问题 |
|---|---|---|---|---|---|
| F-1 | 交互逻辑 | P1 | 桌面文件管理 | `FileManagerList.vue:48-49`、`FileManagerGrid.vue:43-44` | 重命名输入框按 Esc 提交改名而非取消 |
| F-2 | 功能模块 | P1 | 分享页 | `views/share/ShareView.vue:3-4,23-25,100-128,32` | 网络错误被说成「链接已撤销」；加载更多旧消息 prepend 到顶部且失败静默 |
| F-3 | 全局请求 | P1 | admin API | `admin/src/api/index.ts:105-112` | `skipErrorToast` 只在有响应分支生效，断网轮询仍每轮弹红条 |
| F-4 | 交互逻辑 | P2 | 桌面审批规则 | `ApprovalRulesView.vue:353-370,394-406` | 切换筛选/类型 tab 无请求序号，旧响应覆盖新条件数据 |
| F-5 | 交互逻辑 | P2 | admin 列表 | `FeedbackView.vue:440`、`HttpToolListView.vue:542,556`、`SignalWatcherListView.vue:446,368`、`useExperienceLibrary.ts:242` | 4 处列表/统计请求无竞态防护 |
| F-6 | 列表分页 | P2 | admin 列表 | `SystemCommandListView.vue:705`、`HttpToolListView.vue:720`、`useExperienceLibrary.ts:585` | 删除最后一页最后一条后停在空页 |
| F-7 | 表单弹窗 | P2 | desktop / admin | `SignalWatchersView.vue:113`、`ResponsiveDialog.vue:2-11` | 长表单弹窗点遮罩 / Esc 直接关闭，已填内容静默丢失 |
| F-8 | 状态展示 | P2 | desktop 设置页 | `SignalWatchersView.vue:670-678`、`EnvVariablesView.vue:237-245`、`ScriptPathPickerDialog.vue:102-131` | 加载失败被渲染成「暂无数据 / 空目录」，无错误态与重试 |
| F-9 | 交互逻辑 | P2 | 桌面脚本选择器 | `ScriptPathPickerDialog.vue:102-131` | 快速切换项目/目录竞态；失败落到空目录，可能写错脚本路径 |
| F-10 | 全局提示 | P2 | admin 表单 | `ShellEnvVarsPanel.vue:210-228`、`ContainerRebuildPanel.vue:297-320`、`UserDetailDrawer.vue:279-291` | 拦截器 + catch 双重错误提示，批量操作弹 N 条 |
| F-11 | UI 样式 | P2 | 桌面暗色主题 | `ServerSettingsView.vue:422-431,457-476,596-604`、`ProjectPicker.vue:558-568`、`PermissionLevelSwitcher.vue:119-127` | 硬编码亮色模式颜色，暗色下对比度不足 |
| F-12 | UI 响应式 | P2 | admin 移动端 | `UserDetailDrawer.vue:2-5`、`HttpToolListView.vue:39,258`、`styles/responsive.css` | 抽屉宽 70% / 560px 无 `isMobile` 兜底；表格无移动端降级；`responsive.css` 无 `el-drawer` 规则 |
| F-13 | 交互细节 | P2 | 桌面输入区 | `ChatInput.vue:82-85,1106-1121`、`chat-input.css:340-347` | 拖拽经子元素离开时高亮卡死；非文件拖拽也会点亮落区 |
| A-1 | 可访问性 | P2 | 桌面顶栏 | `TopNav.vue` 顶栏操作按钮 | `el-tooltip` / `el-popover` 包裹的操作为 `div role="button"`，无 `tabindex`/键盘事件 |
| A-2 | 可访问性 | P2 | desktop / admin | `SkillManager.vue:57,91,94,100,107,190`、`SignalWatchersView.vue:192`、`NotificationSettingsView.vue:71`；admin 13 处刷新按钮 | 图标按钮缺 `aria-label`/`title`，仅靠 `el-tooltip` 包装不等于可访问名称 |
| A-3 | 可访问性 | P3 | 桌面页签栏 | `CenterTabBar.vue:92-121,442-447,494` | 页签右键菜单项 `tabindex=-1` 且无焦点转移/方向键；键盘唤起菜单定位到左上角 |
| A-4 | 可访问性 | P3 | desktop 弹层 | `CommandPalette.vue:2-24`、`SessionSearchPopover.vue:14-36`、`ImageAnnotatorDialog.vue:2-15`、`DocsView.vue:106-118`、`WorkspaceChip.vue:87-94` | 自定义 header 未绑定 `titleId` / 无标题抽屉，读屏只读出「dialog」 |
| A-5 | 可访问性 | P3 | 桌面新手引导 | `OnboardingOverlay.vue:2,7` | `role="dialog"` 无 `aria-modal`、焦点管理、背板隔离与 Esc；步骤点无语义 |
| A-6 | 可访问性 | P3 | desktop / admin | `GitHistoryView.vue:43,55,70,84,93`、`FileManagerList.vue:4-16`、`FileManagerPanel.vue:58,61,82`、`QuestionPanel.vue:15-29,45-66`、`Layout.vue:20-24` 等 | `div`/`span`/`el-icon` 当按钮：不可聚焦、无键盘触发、缺 `aria-expanded`/`aria-pressed` |

---

## 一、功能与交互逻辑

### F-1【P1】文件管理器重命名输入框：Esc 提交改名而非取消

- 位置：`desktop/src/components/file-browser/FileManagerList.vue:48-49`，同构两处 `FileManagerGrid.vue:43-44`
- 证据：

```html
@keydown.enter.stop="commitRename(($event.target as HTMLInputElement).value)"
@keydown.esc.stop="commitRename(($event.target as HTMLInputElement).value)"  <!-- Esc 也提交 -->
```

- 同文件「新建」输入框 Esc 是 `@emit('cancel-edit')`（List `:73` / Grid `:65`），`FileManagerPanel` 的全局 Escape 分支也做 `cancelDraft()`，`FileTree` / `FileTreeNode` 的 Esc 都是取消，唯独重命名反向。
- 触发路径：列表/图标视图对文件按 F2 或右键「重命名」→ 输入新名称 → 按 Esc 期望放弃 → 实际发出 `renameWorkspacePath` 改名请求；`.stop` 还阻止了面板的兜底取消。
- 建议：两处改为 `@keydown.esc.stop="$emit('cancel-edit')"`，并补回归用例断言 Esc 不触发 `commit-rename`。

### F-2【P1】分享页把网络/服务错误说成「链接不存在或已撤销」，「加载更多」方向与位置矛盾且失败静默

- 位置：`desktop/src/views/share/ShareView.vue:3-4`、`:23-25`、`:100-128`、`:32`
- 证据：

```ts
try { resp = await fetch(`${apiBaseUrl()}${path}`, { headers }) }
catch { if (!append) missing.value = true; return }          // 断网/超时 → 链接失效
if (resp.status === 404) { if (!append) missing.value = true; return }
if (!body || body.code === SHARE_NOT_FOUND || body.code !== 0 || !body.data) {
  if (!append) missing.value = true; return                 // 5xx/畸形响应/其他业务错误也 → 链接失效
}
...
messages.value = append ? [...mapped.messages, ...messages.value] : mapped.messages  // 旧消息 prepend 到顶部
```

- 触发路径与影响：
  1. 断网、502 或响应 JSON 异常时，整页固定显示「链接不存在或已撤销」，无重试入口；需要登录的非公开分享 token 失效时也被误导为链接被撤销。
  2. 「加载更多」按钮位于 `ChatRoundList` **之后**（`:23-25`），但请求带 `beforeMessageId` 拉的是**更早轮次**并 `prepend` 到顶部；用户滚到底点按钮，新内容出现在视口上方、阅读位置被顶走，看起来像没反应。
  3. `append=true` 失败时 `load()` 直接 `return`，既无 toast 也无重试态；`:32` 直接渲染 `change.type`（`CREATED/MODIFIED`）未做中文映射。
- 建议：拆成 `loading / notFound / error` 三态（仅 404 或 `SHARE_NOT_FOUND` 才显示失效，其他显示「加载失败，请重试」+ 按钮）；把「加载更早的消息」按钮移到列表顶部，或 prepend 后做滚动锚点补偿；append 失败给出错误提示；`change.type` 走中文标签。

### F-3【P1】admin 拦截器 `skipErrorToast` 只覆盖有响应分支，断网/超时仍每轮弹红条

- 位置：`admin/src/api/index.ts:105-112`
- 证据：

```ts
} else if (!(config as AxiosRequestConfig | undefined)?.skipErrorToast) {
  ElMessage.error(data?.message || '请求失败')
}
} else {
  ElMessage.error('网络错误')          // 未判断 skipErrorToast
}
```

- 调用方：`views/statistics/OnlineDevicesView.vue:283` 每 15s 轮询 `apiGet('/statistics/online-devices', { skipErrorToast: true })`，注释明确写「避免每 15s 弹红条」；`HostStatusView.vue:302,317` 周期拉取；`ReleasePublishView.vue:334` 批量循环逐条带 `skipErrorToast`。
- 影响：断网或请求超时（`error.response` 为空）时走 `else` 分支，轮询页每轮弹一次、批量场景每条弹一次「网络错误」，与约定相反。
- 建议：`else if (!(config as AxiosRequestConfig | undefined)?.skipErrorToast) ElMessage.error('网络错误')`，补拦截器单测（无 response + `skipErrorToast: true` 不弹出）。

### F-4【P2】审批规则页切换「级别 / 类型」tab 无请求序号，旧响应覆盖新条件数据

- 位置：`desktop/src/views/settings/ApprovalRulesView.vue:353-370`（`fetchList`）、`:394-406`（`changeScope` / `changeType`）
- 证据：`fetchList()` 无 `seq`/`generation`，`await listApprovalRules(...)` 后直接 `items.value = ...` + `finally { loading.value = false }`；`changeScope`、`changeType` 立即 `void fetchList()`。
- 影响：弱网下先切「会话级」再切类型筛选，先发的慢响应后到达会覆盖 `items/total`，而 tab 与 `aria-selected` 显示新条件；先完成的请求还会提前关掉 `loading`。对照同仓 `WorkspaceOverviewPanel.vue:200-215`、`UsageDrawer.vue:140-153` 的 `fetchSeq/generation` 做法。
- 建议：`const seq = ++listSeq`，响应后 `if (seq !== listSeq) return`，`finally` 仅当前序号关 loading。

### F-5【P2】admin 4 处列表/统计请求无竞态防护，快速切筛选/分页会被旧响应覆盖

- 位置：
  - `admin/src/views/feedback/FeedbackView.vue:440-452`（`fetchList`，`fetchSummary` `:422` 同无守卫；分页 `@current-change="fetchList"`、筛选 `@change="handleSearch"`）
  - `admin/src/views/http-tool/HttpToolListView.vue:542-554`（`loadRecords`）、`:556+`（`loadStats`）
  - `admin/src/views/signal/SignalWatcherListView.vue:446-456`（`loadRecords`）、`:368-379`（`loadChecks`）
  - `admin/src/views/experience/composables/useExperienceLibrary.ts:242-290`（`loadDocs`）
- 影响：连点两次筛选 / 翻页后立刻改筛选，后返回的旧条件和 `total` 覆盖当前状态，列表与筛选器显示不一致；同文件 `searchTags` 已有 `tagSearchSeq`，列表反而没做。
- 建议：统一加 `seq` 守卫（或 `AbortController`），`finally` 只在当前序号关 loading。

### F-6【P2】删除最后一页最后一条后停留在空白页（3 处缺页码回退）

- 位置：
  - `admin/src/views/system-commands/SystemCommandListView.vue:705-712`：个人指令 tab 删除后只 `await loadPersonal()`，未收敛 `currentPage`；同文件 `applyFilter` 对系统指令 tab 有 `maxPage` 回退。
  - `admin/src/views/http-tool/HttpToolListView.vue:720-726`：`confirmDelete` 后 `await loadRecords()`，全程无回退。
  - `admin/src/views/experience/composables/useExperienceLibrary.ts:585-600`：`deleteDoc` 后 `loadDocs()`，`page` 来自 URL query 不会回落。
- 影响：分页在最后一页且只剩 1 条时删除，列表显示「暂无数据」，分页条仍停在第 2 页且 `total > 0`，需手动点回上一页。对照 `ModelListView.vue:600` 附近的 `maxPage` 收敛。
- 建议：取到新 `total` 后统一做 `Math.max(1, Math.ceil(total / pageSize))` 收敛并重取，或下沉到公共分页 hook。

### F-7【P2】长表单弹窗默认「点遮罩 / Esc 即关闭」，编辑内容静默丢失

- 位置：
  - 桌面：`desktop/src/views/settings/SignalWatchersView.vue:113-118`（`el-dialog` 未设 `close-on-click-modal` / `before-close`，关闭直接 `closeDialog()` `:780` 置 `dialogVisible = false`）；表单含名称、探测地址、请求体、请求头、模板等十余项。
  - 管理后台：`admin/src/components/ResponsiveDialog.vue:2-11` 直接 `v-bind="$attrs"` 透传给 `el-dialog`，Element Plus 默认 `closeOnClickModal: true` / `closeOnPressEscape: true`，未做 dirty 校验；典型受害者 `AgentFormDialog.vue`（多 Tab + 提示词编辑）、`ModelFormDialog.vue`、MCP 服务器表单。
- 影响：改完内容后点到遮罩或误触 Esc，下次打开被重新拉取/重置，全部修改丢失且无确认。同仓 `McpServersView.vue:199`、`WorkspaceOverviewPanel.vue:72`、`CreateMergeRequestDialog.vue:6` 已显式 `:close-on-click-modal="false"`。
- 建议：危险表单补 `:close-on-click-modal="false"`；`ResponsiveDialog` 增加 `dirty` / `before-close` 确认；提交中禁止关闭。

### F-8【P2】加载失败被渲染成「暂无数据 / 空目录」，且没有错误态与重试

- 位置：
  - `desktop/src/views/settings/SignalWatchersView.vue:670-678`：`catch { watchers.value = [] }` → 模板 `:19` 显示「暂无哨兵，点击右上角新建」。
  - `desktop/src/views/settings/EnvVariablesView.vue:237-245`：`fetchVariables` 无 `catch`，失败变 unhandled rejection 且 `variables` 保持 `[]` → 模板显示「暂无环境变量」+「新增变量」。
  - `desktop/src/views/settings/ScriptPathPickerDialog.vue:102-131`：`fetchEntries` / `fetchProjects` 失败都落到 `[]` → 界面显示「目录为空」。
- 影响：接口 5xx / 断网时用户误以为数据全部丢失，会重复新建；无重试入口必须刷新整页。对照 `MemoryView.vue:60-61` 的「加载失败 + 重试」。
- 建议：加 `loadError` 状态，模板优先渲染错误态与重试按钮；不要把 catch 结果复用为合法空数组。

### F-9【P2】脚本路径选择器竞态：旧目录响应覆盖新目录，且可能拼错路径写回哨兵

- 位置：`desktop/src/views/settings/ScriptPathPickerDialog.vue:102-131`、`enterProject` / `enterDir` / `selectFile`
- 证据：`fetchEntries` 直接赋值 `entries.value` 无 seq；`enterDir` / `enterProject` 立即再次请求。
- 影响：快速在面包屑/项目间切换时，旧请求后返回会把列表刷回旧目录，而 `currentProject/currentDir` 已是新值；此时 `selectFile` 用 `${currentProject.value}/${entry.path}` 生成错误脚本路径保存到哨兵，运行后持续失败。
- 建议：加请求序号丢弃过期响应（或 `AbortController`）；失败区分错误态（见 F-8）。

### F-10【P2】admin 错误提示双弹：拦截器弹一次、catch 再弹一次，批量场景弹 N 次

- 位置：
  - `admin/src/views/settings/components/ShellEnvVarsPanel.vue:210-228`：`api.post/put` 未传 `skipErrorToast`，`catch` 又 `ElMessage.error(...)`。
  - `admin/src/views/settings/components/ContainerRebuildPanel.vue:297-320`：`callRecycle` 请求未禁用拦截器提示，`catch:319` 再弹；`:323-380` 的 `rebuildAll` 循环中每条失败都会各弹一次。
  - `admin/src/views/user/UserDetailDrawer.vue:279-291`：`recycleContainer` 同样双弹。
- 影响：4xx/5xx 时用户看到两条相同红条；批量重建 20 台会连续刷 20 条。对照 `EcpConfigPanel.vue:115-116` 已正确使用 `{ skipErrorToast: true }`。
- 建议：请求传 `skipErrorToast: true` 后只由 catch 汇总提示一次；或去掉 catch 的 toast，以汇总结果展示。

### F-11【P2】暗色主题下硬编码亮色模式颜色，对比度不足且绕开设计令牌

- 位置：
  - `desktop/src/views/settings/ServerSettingsView.vue:422-431`（`.warn-banner` `color: #b26a00`）、`:596-604`（`.badge-http` 10px `#b26a00` + 橙底）、`:457-476`（状态圆点 `#2e7d32 / #c62828 / #e6a23c` 无暗色覆写）
  - `desktop/src/components/chat/ProjectPicker.vue:558-568`（`.pp-msg.warn #b37400`、`.pp-msg.ok #1a7f37`）
  - `desktop/src/components/chat/PermissionLevelSwitcher.vue:119-127`（`.smart` 用 `var(--aw-warning)`，相邻 `.proxy` 写死 `#d97706`）
- 影响：暗色底 `--aw-surface: #26262a` 上 `#b26a00` 约 3.5:1、橙底小字约 2.9:1，低于 WCAG AA；`#1a7f37` 暗底上更难辨认。`desktop/src/style.css` 已配对 `--panel-amber/-soft`（`:184` / `:536`）、`--panel-green`（`:190`）、`--panel-red`（`:188`），可直接改用。
- 建议：统一替换成语义令牌（`--panel-amber`、`--panel-green`、`--panel-red`、`--aw-warning`、`--aw-diff-add`）。

### F-12【P2】admin 抽屉与宽表缺移动端兜底，`responsive.css` 也没有 `el-drawer` 规则

- 位置：
  - `admin/src/views/user/UserDetailDrawer.vue:2-5`：`<el-drawer size="70%">`，未用 `useBreakpoint`；`:11` `<el-descriptions :column="3">`，抽屉内 6~7 列宽表带 `fixed="right"`。
  - `admin/src/views/http-tool/HttpToolListView.vue:258`：`<el-drawer ... size="560px">`，该文件未引入 `useBreakpoint`，375px 视口下抽屉左溢；主表格 `:39-84` 合计约 1420px 列宽且无 `isMobile` 卡片降级。
  - `admin/src/styles/responsive.css:60`：只有 `.el-dialog` 窄屏覆盖，没有 `.el-drawer { max-width: 100vw }` 兜底。
- 对照：`AgentReportListView.vue:138`、`SignalWatcherListView.vue:100`、`BrowserReplayListView.vue:208` 已有 `:size="isMobile ? '100%' : ..."`；`ModelListView` / `AuditLogView` 等有 `mobile-card-list` 分支。
- 建议：两处抽屉按 `isMobile` 设 `'100%'`；`HttpToolListView` 补移动端卡片或 `hide-on-mobile` 次要列；`responsive.css` 增加 `.el-drawer { max-width: 100vw; }`；`el-descriptions` 改 `:column="isMobile ? 1 : 3"`。

### F-13【P2】输入区拖拽高亮会卡死：`dragleave` 只在 `target === currentTarget` 复位

- 位置：`desktop/src/components/chat/ChatInput.vue:82-85,1106-1121`，样式 `desktop/src/components/chat/chat-input.css:340-347`
- 证据：

```ts
function handleDragOver() { if (props.disabled) return; draggingFile.value = true }  // 未校验是文件拖拽
function handleDragLeave(e: DragEvent) {
  if (props.disabled) return
  if (e.target === e.currentTarget) { draggingFile.value = false }
}
```

- 触发路径：文件拖入后悬停在 ProseMirror 子元素上，再从子元素直接拖出（或 Esc 取消拖拽），`dragleave` 的 `target` 是子元素而非外层容器，`draggingFile` 保持 `true`，主色底 + 内描边高亮一直残留到下一次成功 drop；拖选文字/链接经过输入区也会触发 `dragover` 点亮落区。
- 建议：`handleDragOver` 校验 `e.dataTransfer?.types.includes('Files')`；`dragleave` 用 `relatedTarget` 判断 `!e.currentTarget.contains(next)`（同 `CenterTabBar.vue` 的离开判定）；补全局 `dragend` 兜底（参考 `CenterTabBar.onWindowDragEnd`）。

---

## 二、可访问性与语义细节

### A-1【P2】顶栏部分操作是 `div role="button"`，无 `tabindex` 与键盘事件

- 位置：`desktop/src/components/common/TopNav.vue:15,60,115,125,149,160,179,192,202`（应用菜单、左侧面板、右侧面板、我的指令、终端、更新、设置、主题、单选项下载客户端）
- 证据：`<div class="theme-toggle" role="button" aria-label="右侧面板" @click="toggleRight">`；这些操作由 `el-tooltip` / `el-popover` 包裹，Element Plus 只附加 `aria-*` 与事件监听，不注入 `tabindex`，源码中亦无 `@keydown.enter/space`。仅「用户菜单」与多选项下载入口在 `el-dropdown` 内，Element Plus 会为触发器注入 `tabindex="0"` 并处理 Enter/Space，不在本项范围。对照 `SessionSearchPopover.vue:2-10` 的 `role="button" tabindex="0" @keydown.enter/@keydown.space` 已按可访问方式写。
- 影响：Tab 焦点序列会跳过这些顶栏操作，键盘用户无法打开应用菜单、切换左右面板、打开我的指令/终端/设置、触发更新或切换主题；读屏只能读到名但无法激活。
- 建议：统一改为 `<button type="button">`（复用 `.theme-toggle` 样式）；若受布局限制保留 `div`，补 `tabindex="0"`、Enter/Space 处理与 `:focus-visible` 样式。

### A-2【P2】图标按钮缺 `aria-label`/`title`，违反项目规范

- 位置：
  - 桌面：`desktop/src/components/skill/SkillManager.vue:57,91,94,100,107,190`（查看/确认/取消/删除按钮，`:91/:94` 连 `el-tooltip` 都没有；`:5/:10` 的 `.upload-zone` 是 `div @click` 无 `role/tabindex`）；`desktop/src/views/settings/SignalWatchersView.vue:192`（删除请求头行）；`desktop/src/views/settings/NotificationSettingsView.vue:71`（Webhook 显示/隐藏，仅 `el-tooltip`，tooltip 不提供可访问名）。
  - 管理后台：13 个纯图标刷新 `<el-button>` 无文本也无 `aria-label/title`——`AuditLogView.vue:12-14`、`OpenApiCallView.vue:35`、`FeedbackView.vue:69-71`、`OnlineDevicesView.vue:10-12`、`SystemSettingsView.vue:11-13`、`ApprovalRuleView.vue:7-9`、`BudgetView.vue:10-12`、`SessionDetailView.vue:10-12`、`AgentReportListView.vue:25-27`、`SignalWatcherListView.vue:7`、`HttpToolListView.vue:12,102`、`LlmCallView.vue:9`。对照已规范写法：`HostStatusView.vue:34`、`AnalyticsView.vue:39`。
- 影响：读屏只播报「按钮」，无法分辨刷新/删除/查看；与 `AGENTS.md`「无可见文本图标按钮必须带 aria-label 或 title」不一致。
- 建议：统一补 `aria-label`（必要时加 `title`）；`SkillManager` 的 `upload-zone` 改原生 `<button>` 或补 `role="button" tabindex="0"` 与 Enter/Space；`NotificationSettingsView` 的按钮加 `:aria-label`。

### A-3【P3】页签右键菜单对键盘不可操作，键盘唤起时定位到左上角

- 位置：`desktop/src/components/center/CenterTabBar.vue:92-121`（菜单项全部 `role="menuitem" tabindex="-1"`）、`:442-447`（`onContextMenu` 直接取 `e.clientX/Y`）、`:494`（全局键盘只处理 Esc）
- 触发路径：键盘用户在页签按 Shift+F10 / 菜单键触发 `contextmenu`，事件坐标通常为 `0,0`，菜单出现在页面左上角而非页签旁；菜单项永不获得焦点，方向键、Enter/Space 无效，只能 Esc 退出，无法执行「关闭其他 / 移到另一屏 / 关闭当前」。
- 建议：`clientX/clientY === 0` 时用触发页签的 `getBoundingClientRect()` 定位；打开后 `nextTick` 聚焦首个菜单项；菜单项用 roving tabindex + ↑↓ 循环 + Enter/Space 触发 + Tab 关闭并回焦页签。

### A-4【P3】自定义 header / 无标题抽屉的弹层缺可访问名称

- 位置：
  - `desktop/src/components/palette/CommandPalette.vue:2-24`（`el-dialog` 无 `title`，`#header` 里 `<h2>命令面板</h2>` 未绑定 slot 的 `titleId`）
  - `desktop/src/components/search/SessionSearchPopover.vue:14-36`（同上「搜索会话」）
  - `desktop/src/components/chat/ImageAnnotatorDialog.vue:2-15`（同上「标注图片」）
  - `desktop/src/views/docs/DocsView.vue:106-118`、`desktop/src/components/chat/WorkspaceChip.vue:87-94`（`<el-drawer :with-header="false">` 无 `title` / `aria-label`）
- 依据：Element Plus `dialog` 在无 `title` 时输出 `aria-labelledby=titleId`（`dialog.vue...mjs:76`），要求 `#header` 插槽把 `titleId` 绑到标题上；`drawer` 以 `title` 作为 `aria-label`（`drawer...mjs:89`）。当前 DOM 中不存在对应 id/名称。
- 影响：读屏用户打开这些弹层只听到「dialog」，无法分辨内容；与 `RunTraceRecordDrawer.vue:5` 的正确写法不一致。
- 建议：给 `el-dialog` 补 `title="..."` 或 `<template #header="{ titleId }"><h2 :id="titleId">…`；`el-drawer` 传 `title`（即使 `with-header=false` 也用于 `aria-label`）。

### A-5【P3】新手引导浮层声明了 `role="dialog"`，但无 `aria-modal`、焦点管理和背板隔离

- 位置：`desktop/src/components/onboarding/OnboardingOverlay.vue:2`（`role="dialog" aria-label="新手引导"`）、`:7`（步骤点）
- 影响：浮层 `position:absolute; inset:0; z-index:60` 盖住主界面，但没有 `aria-modal="true"`、不把背后内容 `inert/aria-hidden`、挂载时不聚焦、无 Esc 关闭。键盘用户按 Tab 会先在背后任务栏/会话区游走；步骤点只是视觉圆点，读屏不知当前是「第 2 步，共 3 步」。
- 建议：补 `aria-modal="true"`、`tabindex="-1"` 并在挂载/切步时聚焦卡片或做焦点循环；对背板加 `inert`/`aria-hidden`；步骤条加 `role="group" aria-label="第 {step} 步，共 3 步"`；补 Esc 处理（等同跳过）。

### A-6【P3】`div`/`span`/`el-icon` 当按钮：不可聚焦、无键盘触发、缺展开/选中语义

- 位置（摘录已确认的典型）：
  - `desktop/src/components/git/GitHistoryView.vue:43,55,70,84,93`：提交行展开、复制 hash、加入对话、文件行打开 diff 全是 `div`/`span @click`；键盘只能到筛选框与加载更多。
  - `desktop/src/components/file-browser/FileManagerList.vue:4-16`：三个排序表头 `div @click`，无 `aria-sort`；`FileManagerPanel.vue:58,61` 面包屑 `span @click`、`:82` 搜索结果行 `div @click`。
  - `desktop/src/components/chat/QuestionPanel.vue:15-29,45-66`：问题 tab 无 `role=tab/aria-selected`，选项按钮选中态只靠 `.selected` 与视觉圆点，无 `aria-pressed`/`role=radio/aria-checked`。
  - `desktop/src/components/chat/FileChangePanel.vue:3` `.file-change-header @click` 无 `aria-expanded`；`ToolGrepView.vue:13` `.match-file @click`。
  - `desktop/src/components/chat/ChatPendingFileList.vue:5,9-18`：`img` 缺 `alt`；标注/移除用 `el-icon role="button"`（渲染为 `<i>`，不进 Tab 序列、无 `@keydown`）。
  - 管理后台：`admin/src/components/Layout.vue:20-24` 侧栏折叠/移动端菜单用 `el-icon @click`（无 role/tabindex/aria-label）；`GitDefaultCredentialsPanel.vue:67-75` Token 显隐 `el-icon @click`（已有 title/aria-label，但 `<i>` 不可聚焦、无键盘触发）；`ModelFormDialog.vue:265-270` 模型列表项 `div @click`；`SignalCheckList.vue:34,68-72` 卡片头部/预览行 `div @click`。
- 建议：能改原生 `<button type="button">` 的优先改；不能改的补 `role="button" tabindex="0"` + Enter/Space 处理 + `:focus-visible`；可折叠头加 `aria-expanded`，选项加 `aria-pressed` 或 radiogroup 语义，图片补 `alt=""` 或描述。

---

## 三、修复优先级建议

1. **先修会改错数据/状态的三项**：F-1（Esc 提交改名）、F-2（分享页错误分类与加载更多）、F-3（轮询断网刷红条）。
2. **随后修竞态与空白页**：F-4、F-5、F-9、F-6；统一抽象请求序号守卫与分页收敛逻辑，避免逐页重复。
3. **表单保护与错误态**：F-7、F-8、F-10；统一弹窗 dirty 关闭确认与错误态组件。
4. **主题与响应式**：F-11、F-12、F-13；暗色令牌可顺手加静态检查（禁止硬编码语义色），移动端补齐 `el-drawer` 兜底。
5. **可访问性批量清理**：A-1 ~ A-6；建议一次性补 `aria-label`、原生 `button` 化，并加一条静态断言测试（无可见文本按钮必须有 `aria-label|title`）。

## 四、边界与未覆盖项

- 本次为静态读码评审，未启动浏览器/Electron 做交互复现；涉及 Element Plus 默认行为的判断已对照 `admin/node_modules/element-plus` 源码（dialog `aria-labelledby`、drawer `aria-label`、dialog 默认 `closeOnClickModal/closeOnPressEscape`、tooltip/popover/dropdown 的 `tabindex` 注入差异）。
- 行号基于当前工作区；个别文件可能在修复后位移，改动时以符号名（函数名/组件名）为准。
- 未纳入本次清单的既有结论：`docs/code-review/2026-12-26-verified-logic-bugs.md` 的 Tab 栏 Esc 回退双消费、标签页复制裸 `navigator.clipboard`；`2026-12-24-verified-logic-bugs.md` 的 `fetchMyDevices` 错误覆盖；`2026-12-20` 的 `toolDisplay` slice 截断等均不重复。
