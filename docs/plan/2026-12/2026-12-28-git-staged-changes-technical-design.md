# Git 面板暂存区（Staged Changes / Changes）技术方案

- 日期：2026-12-28（设计）
- 状态：已评审修订（设计稿，未实施；评审日期 2026-12-28）
- 一句话：把 Git 面板的变更模型从「HEAD ↔ 工作区」两态升级为「HEAD / 暂存区 index / 工作区」三态，变更页拆成「暂存的更改」「更改」两个分区，提供暂存 / 取消暂存、按分区看 diff、提交只提交暂存区；对齐 VSCode 的 Git 心智，LOCAL（Electron）与 CLOUD（后端）两端语义一致。
- 关联方案：
  - [2026-11-23 Git 管理器撤销改动](../2026-11/2026-11-23-git-discard-changes-technical-design.md)
  - [2026-10-28 Git 管理器 Tab](../2026-10/2026-10-28-git-manager-tab-technical-design.md)
- 关联代码（撰写时已核实的当前工作区）：
  - 状态采集：`desktop/electron/gitStatus.cjs`（`collectChangedFiles` :144、`getGitStatus` :410、`getGitFileDiff` :569）、`backend-ts/src/file/workspace-git.service.ts`（DTO :35-64、`getStatus` :217、`getFileDiff` :286、`collectChangedFiles` :952）
  - 写操作：`desktop/electron/gitOperations.cjs`（`buildCommitInput` :188、`buildFileDiff` :170、`commit` :246、`add -A` :258、`pendingOperationError` :646、`discard` :673）、`backend-ts/src/file/git-write-operation.service.ts`（`LOCAL_ACTIVITY_OPERATIONS` :32、`commit` :93、`generateCommitMessage` :129、`discard` :328、`recordLocalActivity` :424、`requireNoPendingOperation` :408）
  - Electron 桥：`desktop/electron/gitIpc.cjs`（:72、:179）、`desktop/electron/preload.cjs`（:43、:62）、`desktop/src/types/electron.d.ts`（:370、:438）
  - 路由：`backend-ts/src/file/file.routes.ts`（:403-470）
  - 前端类型与 provider：`desktop/src/types/git.ts`（`GitChangedFile` :26、`GitStatusResult` :41、`GitFileDiff` :58）、`desktop/src/composables/workspace-git-provider.ts`、`desktop/src/composables/useGitStatus.ts`、`desktop/src/composables/useGitOperations.ts`
  - 面板 UI：`desktop/src/components/task/GitChangeList.vue`（props :164、emit :206）、`desktop/src/components/task/GitChangeTreeNode.vue`（props :91、emit :106）、`desktop/src/components/task/GitContextMenu.vue`、`desktop/src/components/git/GitManagerPanel.vue`（:141-180、多仓库包装 :350-375、`handleGenerateCommitMessage`/`handleCommitWithMessage` :474-500）、`desktop/src/components/task/TaskInspector.vue`（:711-737、:1140-1160、`confirmSidebarCommit` :1227）
  - diff 打开：`desktop/src/views/task/TaskView.vue`（`handleOpenGitDiff` :1164）、`desktop/src/composables/useCenterTabs.ts`（`openDiffTab` :1027）
  - 纯函数：`desktop/src/utils/git-manager.ts`（`gitDiscardDigest` :285、`buildGitTree` :311、`collectTreeFilePaths` :275）

## 0. 结论与拟定决策

当前实现只有「HEAD ↔ 工作区」一份变更清单，提交前一律 `git add -A` 全量暂存，**没有 index 概念**。本方案引入真暂存区，改动跨 Electron 与后端两套 Git 实现、`WorkspaceGitProvider`、两个共用 `GitChangeList` 的入口（中央 Git 管理器与侧边栏）以及 diff 打开的 scope。为对齐 VSCode 心智，diff 的分区语义（暂存 diff / 未暂存 diff）纳入一期；行级（hunk）暂存不做。

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 模型与分区 | 真 git index，不用“勾选文件临时 add”。变更页拆两个分区：暂存的更改（HEAD → index）、更改（index → 工作区 + 未跟踪）。同一文件可同时出现在两区，各自独立成条（`GitChangedFile.staged` 标记），不合并。 |
| D2 | 状态契约 | `GitStatusResult` / 后端 `GitStatusDTO` 新增 `stagedFiles`、`unstagedFiles`、`stagingSupported`；保留 `files` = 原有 HEAD ↔ 工作区清单（供旧前端兼容）。`changedFileCount` 改为两区路径并集去重数；顶层 `insertions` / `deletions` 沿用既有「工作区相对 HEAD + 未跟踪」聚合口径（保证侧边栏汇总不因两层相加虚高）。 |
| D3 | 分区判定与命令 | Staged：`git diff --cached --name-status` / `--numstat`（HEAD → index，空仓库同样可用，已实测）；Changes：`git diff --name-status` / `--numstat`（index → 工作区）+ `git ls-files --others --exclude-standard`（未跟踪归 Changes，`changeType: CREATED`、`untracked: true`）。每条文件行数来自各自分区的 numstat，不再跨区合并。注意 `git diff`（index → 工作区）不包含未跟踪文件，因此不改名检测：工作区改名表现为 `D old` + 未跟踪 `A new`；带 `oldPath` 的 `R old new` 只来自暂存清单（`--cached`）。 |
| D4 | diff 口径 | 新增 `scope: 'staged' \| 'unstaged'`（仅这两个字面量有效，缺省或其他值按旧口径 HEAD ↔ 工作区，兼容旧端忽略参数）。`staged`：before = `HEAD:<oldPath ?? path>`、after = `:<path>`（index 快照，`git show :<path>`）；`unstaged`：before = `:<path>`（index；未跟踪为空）、after = 工作区文件。暂存与未暂存各自独立 diff Tab：staged 用前缀 `git-staged-diff:`，unstaged 沿用 `git-diff:`，标题区分「(Git · 已暂存)」/「(Git)」。提交 / 生成仅在 `stagingSupported === true` 时传 scope；diff 由 `file.staged` 决定（旧端忽略未知参数，行为等价旧口径）。 |
| D5 | 暂存 / 取消暂存 | 新写操作 `stage` / `unstage`：入参 `paths: string[] \| null`（`null` = 全部；`undefined`、非数组与空数组一律拒绝，避免漏参退化成「全部」）。显式路径上限 1000、每批 ≤ 200，走 `GIT_LITERAL_PATHSPECS=1` 且放在 `--` 之后。`stage` 用 `git add -A -- <paths>`（统一覆盖修改 / 删除 / 未跟踪），`unstage` 用 `git reset -q -- <paths>`（有 HEAD 与未出生 HEAD 均实测可用；传入的 staged 重命名条目同时带 `oldPath` 一起 reset）。无锁外写入；`null` 全部：`git add -A` / `git reset -q`。多批执行中途失败不回滚已执行批次（与 discard 一致），返回错误并由前端刷新。 |
| D6 | 提交规则 | 对齐 VSCode：暂存区非空 → 只提交暂存区（`scope: 'staged'`，不做 `git add -A`），剩余未暂存留在 Changes；暂存区为空、Changes 非空 → 弹确认「没有已暂存的更改，是否暂存全部更改并提交？」，确认后 `scope: 'all'`（`git add -A` + commit）；两边都空 → 禁用。新增可选 `scope: 'staged' \| 'all'`，**缺省 `all` 保持旧客户端行为**；新端在 `stagingSupported === true` 时显式传 scope（降级路径不传）。`scope: 'staged'` 的空清单判断必须基于 `git diff --cached` 的暂存清单，不能用 `git status --porcelain`（未暂存改动存在时它仍非空），且判断须在任何 git 写命令之前；`scope !== 'staged'`（含缺省）仍执行 `git add -A`。 |
| D7 | 生成提交信息 | `generateCommitMessage` 增加可选 `scope`：`staged` 取暂存区清单与 diff（`git diff --cached -- <path>`，改名条目同时带 `oldPath`，即 `-- <oldPath> <path>`，避免只传新路径被渲染成整份新增），`all`/缺省沿用旧清单与 HEAD diff。前端口径：有暂存 → `staged`，无暂存 → `all`。侧边栏与中央 Tab 同一规则。 |
| D8 | 中央 Tab UI | 两个分区头（标题 + 各自计数 + 「全部暂存 / 取消暂存」图标按钮），分区内各自复用 `buildGitTree` 树，折叠状态按分区隔离。文件行 hover 出现行内暂存（`+`）/ 取消暂存（`−`）按钮，目录行不放进行内按钮（右键菜单提供「暂存此目录的更改 / 取消暂存此目录的更改」）。所有无文本按钮带 `aria-label` 与 `title`，`@media (hover: none)` 下常显。 |
| D9 | 侧边栏 | `TaskInspector` 的 Git 页签仍复用 `GitChangeList`，同样按两个分区展示，**只读**（不出现暂存 / 取消暂存按钮与全部暂存动作），引导用户到中央 Tab 操作；一步提交按 D6 自动判断（有暂存只交暂存、无暂存全量），沿用原确认框并改文案，不追加“是否暂存全部”二次确认。 |
| D10 | 撤销口径 | 现有 discard 命令 `git restore --source=HEAD --staged --worktree` 本来同时清暂存与工作区。两分区都能触发撤销且含义一致：撤销该路径的全部未提交改动（两区一起清），确认文案注明作用范围；`discard(null)` 的“当前改动集”改为两区路径并集（`gitDiscardDigest` 按并集计算，算法不变），覆盖「只暂存后又改回 HEAD」等旧清单漏项。 |
| D11 | 合并 / 变基中行为 | `stage` / `unstage` 与 `discard` 同口径：存在 MERGE_HEAD / REBASE_HEAD / CHERRY_PICK_HEAD / REVERT_HEAD / rebase-merge / rebase-apply / sequencer 或索引有未合并条目（`diff --diff-filter=U`）时拒绝，错误文案由现有 `requireNoPendingOperation` / `pendingOperationError` 泛化（去掉“再撤销”字样，两端口径一致）。本期不做冲突解决 UI。 |
| D12 | 兼容与门控 | 状态响应带 `stagingSupported: true`（新 Electron / 新后端才有）。前端 `normalizeStatus`：缺失或非 true → `stagingSupported = false`、`stagedFiles = []`、`unstagedFiles = files`（标 `staged: false`），界面退回现有单列表、无暂存按钮、提交不带 scope；旧后端 / 旧 Electron 忽略新增可选参数，`scope` 缺省 `all`、diff 缺省旧口径。发布顺序：先后端 + Electron 主进程，再桌面前端。 |
| D13 | 审计与锁 | `GitOperationType` 增加 `stage` / `unstage`，活动类型由现有 `GIT_${operation.toUpperCase()}` 推导为 `GIT_STAGE` / `GIT_UNSTAGE`；`LOCAL_ACTIVITY_OPERATIONS` 加入 `stage`、`unstage`。写路径各自复用 CLOUD `locked` / LOCAL `withWriteLock`。不新增权限码、不改 DB。 |
| D14 | 性能与旧内核 | 一次状态读取的新命令：staged 2 条 + unrestricted 2 条 + 旧 `files` 聚合（已有 2 条）+ untracked（已有 1 条），单仓库约 7 条本地 git 命令；`GitRepos` 轻量统计（porcelain 计数）不改。前端只用 Vue 3 现有语法与现有 Element Plus 图标，不加依赖，兼容桌面 Chromium 61-63 约束。 |
| D15 | 不做 | 行级 / hunk 级暂存与撤销；冲突解决 UI；`commit --amend` / fixup；暂存区独立历史、stash staged 一类操作；Agent 内置工具与 mao-cli 命令；admin / 安卓 / `@mao/contracts` 改动；推送 / 拉取 / 切换分支行为（pull / switch 自动 stash 已带 `--index`，暂存状态不丢，无需改）。 |

## 1. 需求背景

### 1.1 现状

| 能力 | 现状 | 证据 |
|---|---|---|
| 变更清单 | 一次 `git diff --name-status HEAD` + `--numstat HEAD` + `ls-files --others`，HEAD ↔ 工作区扁平清单，无 index 信息 | `desktop/electron/gitStatus.cjs:144`、`backend-ts/src/file/workspace-git.service.ts:952` |
| 提交 | 无论本地还是云端都是 `git add -A` 后 `git commit`，没有“只提交一部分”路径 | `desktop/electron/gitOperations.cjs:258`、`backend-ts/src/file/git-write-operation.service.ts:104` |
| 两步提交 | 中央 Tab 输入框 + LLM 生成提交信息，第二步调用 `commit-with-message`，提交仍全量 | `GitManagerPanel.vue:474-500`、`useGitOperations.ts` |
| 侧边栏提交 | 一步提交（LLM 生成消息），确认框文案「将提交全部 N 个文件的改动」 | `TaskInspector.vue:1227` |
| diff 预览 | `getFileDiff` 固定 HEAD ↔ 工作区；diff Tab id 默认 `git-diff:<path>` | `gitStatus.cjs:569`、`workspace-git.service.ts:286`、`useCenterTabs.ts:1027` |
| 变更列表组件 | `GitChangeList` 同时服务中央 Git 管理器与侧边栏，单树 + 单提交按钮 | `GitManagerPanel.vue:141`、`TaskInspector.vue:711` |
| 写操作链路 | CLOUD `locked` + `GIT_*` 活动；LOCAL `withWriteLock` + `recordLocalActivity`；合并/变基/冲突中拒写 | `git-write-operation.service.ts:32/:328/:408/:424`、`gitOperations.cjs:646/:673` |
| 暂存区 | 全仓 Git 代码搜索「暂存」零命中；`GitChangedFile` 只有单一 `changeType` | `desktop/src/types/git.ts:26` |

### 1.2 为什么现在做

用户在 VSCode 里已经习惯「先把要提交的挑进暂存区，再提交暂存区」，到 Mao 的 Git 面板只有“一个列表 + 全部提交”，没法把不相关的改动拆成两次提交，也没法先只提交能跑的那部分。Mao 的 `git discard` 方案曾明确把「暂存区勾选、部分暂存」列为非目标（`2026-11-23` 方案 §2.2），现在补上这一块。

## 2. 需求描述

### 2.1 要做的

| # | 内容 |
|---|---|
| P1 | 双端状态采集：拆出暂存区与未暂存两组清单（含各自 changeType、增删行数、oldPath、untracked），保留旧 `files` 聚合与顶层增删统计口径；新增 `stagingSupported`。 |
| P2 | 双端 diff：`getFileDiff` 支持 `scope: 'staged' \| 'unstaged'`，分别读取 index 快照与工作区文件；缺省保持旧口径。 |
| P3 | 双端写操作：`stage` / `unstage`（文件级、目录级由前端收齐路径、全部），路径校验与批处理、重命名 oldPath 展开、未出生 HEAD、合并/变基中拒绝、活动记录、写锁。 |
| P4 | 双端提交与生成提交信息：新增可选 `scope`（`staged` / `all`，缺省 `all`），`staged` 不执行 `git add -A`；LLM 生成按范围取 diff。 |
| P5 | 前端 Provider：`GitStatusResult` / `GitChangedFile` 类型扩展，`WorkspaceGitProvider` 新增 `stage` / `unstage`、`commit` / `generateCommitMessage` / `commitWithMessage` / `getFileDiff` 增加 scope 参数；LOCAL、CLOUD、未就绪桩与两处多仓库包装同步。 |
| P6 | `useGitStatus` 暴露 `stagedFiles` / `unstagedFiles` / `stagingSupported`；`useGitOperations` 增加 `stage` / `unstage`，写操作禁用条件与旋转态同步。 |
| P7 | `GitChangeList` 两个分区渲染、分组头全部暂存 / 取消暂存、行内暂存 / 取消暂存按钮、右键菜单项、提交按钮禁用与确认逻辑、空状态与计数。`GitChangeTreeNode` 行内按钮与事件透传；`GitContextMenu` 新菜单项。 |
| P8 | 中央 `GitManagerPanel`：子导航「变更 N」按并集计数、两分区接线、提交 / 生成 / 撤销的新口径、多仓库包装把 scope 与 repoPath 正确拼回 provider。 |
| P9 | 侧边栏 `TaskInspector`：两分区只读展示；一步提交按 D6/D9 更新确认文案与 scope 选择；`gitOperationDisplay` 与总线同步。 |
| P10 | `TaskView.handleOpenGitDiff` 按来源分区传 `scope`，暂存 diff 用独立 id 前缀与标题，避免同文件两区互相顶掉 Tab。 |
| P11 | 测试（后端 / Electron / 前端）与文档（`skills/mao-cli/reference/desktop.md` Git 管理器章节、`changelog/unreleased/2026-12-28-git-staged-changes.md`）。 |

### 2.2 明确不做

- 不做行级 / hunk 级暂存（`git add -p` 同类的鼠标选行操作）；不做行级撤销。
- 不做冲突解决 UI，不提供 `merge --abort` / `rebase --abort`；合并、变基、冲突进行中直接拒绝暂存类写操作。
- 不改提交信息校验规则，不做 `--amend` / fixup / squash；不改推送、拉取、切换分支、stash、分支对比、历史视图。
- 不做暂存区独立历史、按 staging 分组的 stash 操作、staged 单独推送。
- 不给 Agent 加内置工具，不加 mao-cli 命令；不改 admin、安卓壳、`@mao/contracts`、数据库（零迁移、零新权限码）。
- 不删除或覆盖用户终端里已经存在的 index 状态：面板只忠实展示并操作真 index。
- 不把 `git status --porcelain` 轻量统计（`GitRepos` / `summarizeRepoDir`）改为三态；仓库列表的变更数口径不变。
- 不改 `useGitManager` 的历史 / 分支 / stash / 对比加载逻辑。
- 不做自动刷新轮询；index 在面板外被修改后仍靠刷新或写操作后重读（沿用现有刷新策略）。

### 2.3 行为矩阵

| 场景 | 暂存区 | Changes | 提交行为 |
|---|---|---|---|
| 只有未暂存改动 | 空 | N 项 | 点提交 → 确认「没有已暂存的更改，是否暂存全部更改并提交？」→ 确认后 `scope: 'all'`（add -A + commit）；取消不发请求 |
| 只有已暂存改动 | N 项 | 空 | 点提交 → 直接 `scope: 'staged'`，不弹确认 |
| 暂存区与 Changes 都有 | N 项 | M 项 | 点提交 → 只提交暂存区，不弹确认；未暂存的 M 项留在 Changes；提示后刷新仍能看到 |
| 同文件两边都有（先 add 后又改） | 文件 A 条目 | 文件 A 条目 | 两边各显示各自增删行数；两区点击 diff 看到不同 scope；提交后 Changes 仍剩该文件的未暂存改动 |
| 只有暂存的新文件，随后工作区又删除 | A（CREATED） | D（DELETED） | 提交暂存区后文件进入历史；Changes 侧的删除留在工作区（提交后该条变为 Changes 未暂存删除） |
| 工作区全干净 | 空 | 空 | 提交按钮禁用，提示「没有待提交的变更」 |
| 未出生 HEAD（空仓库） | 暂存后的 A 条目 | 未跟踪 / 修改条目 | `stage` / `unstage` 均可用（`git reset -q` 实测未出生 HEAD 可用）；`GET` diff 的 before 为空 |
| 未跟踪文件 | 空 | CREATED + `untracked: true` | 行内 `+` 暂存后进入 Staged（变成 A、`untracked` 消失），Changes 移出；`−` 取消暂存回到 Changes（`git reset` 保留工作区文件） |
| 已暂存重命名 | RENAMED + oldPath | 可能为空或 M | 取消暂存时服务端同时 reset 新路径与 oldPath；diff staged 的 before 取 `HEAD:<oldPath>`；取消暂存后 Changes 侧表现为 `D old` + 未跟踪 `A new` |
| 工作区改名（未暂存） | 空 | `D old` + 未跟踪 `A new` | 未暂存清单不做改名检测（`git diff` 不含未跟踪文件）；分别暂存旧路径删除与新路径新增，提交时由 git 检测改名；对两条分别取消暂存互不影响 |
| 合并 / 变基 / 冲突进行中 | 任意 | 任意 | 暂存 / 取消暂存拒绝并给出现有同口径提示；提交 / 撤销行为保持不变（同样已有拒绝） |
| 旧后端 / 旧 Electron | 不可用→单列表回退 | `files` 合并列表 | 不显示暂存按钮与两分区，提交不带 scope（旧全量行为） |

### 2.4 验收口径

| 场景 | 期望 |
|---|---|
| 暂存区为空且有未暂存文件，在中央 Tab 点「提交」 | 弹确认；确认后全部改动入库且 toast 成功；取消则无请求、清单不变 |
| 暂存区有 1 个文件、未暂存有 2 个文件，点「提交」 | 只提交那 1 个文件；提交后该文件从 Staged 消失，另 2 个仍在 Changes |
| 点某未暂存文件的 `+` | 调 `stage`，成功后刷新，该文件移到 Staged；不弹确认 |
| 点某已暂存文件的 `−` | 调 `unstage`，成功后回到 Changes，工作区内容不变 |
| 点分组头「全部暂存」/「全部取消暂存」 | 分别调 `stage(null)` / `unstage(null)`；操作中按钮旋转、其它写操作禁用 |
| 同一文件同时出现在两区，分别点开 diff | 两个不同 Tab：暂存 Tab 预览 HEAD→index，未暂存 Tab 预览 index→工作区；标题带「已暂存」区分 |
| 暂存区文件点「撤销」 | 确认后该文件全部未提交改动被清（两区都消失）；确认文案说明撤销的是该文件全部未提交改动 |
| 「撤销全部」 | 摘要按两区路径并集计算；服务端不一致时拒绝并提示刷新 |
| 侧边栏 Git 页签 | 展示两分区但没有暂存 / 取消暂存按钮；有暂存时点提交只提交暂存，确认文案写「已暂存」与未提交数量 |
| 合并 / 变基 / 冲突中存在时点暂存 | 不执行，toast 提示先处理完进行中的操作 |
| 空仓库 | `stage` / 取消暂存 / `staged` diff 均正常，无报错 |
| `stagingSupported=false`（模拟旧端） | 界面与现状一致（单列表、无暂存按钮、提交不带 scope）；不报未定义方法 |
| 回归 | 拉取 / 推送 / 刷新 / 历史 / 分支 / stash / 对比 / 文件变更面板 / 模型生成提交信息 / 撤销全部既有测试全过；`backend-ts` 与 `desktop` build 通过 |

## 3. 技术选型

- **以真 index 为唯一事实源**：暂存 / 取消暂存只调用 `git add` / `git reset`，不在前端维护“勾选态”。同文件两区并存是 index 的天然结果，不需要额外状态机。
- **两套清单分别采集，不从旧清单裁剪**：旧 `collectChangedFiles` 是 HEAD ↔ 工作区，会漏掉「暂存后又把工作区改回 HEAD」的文件（工作区与 HEAD 相同、index 仍不同），也不能给出两侧各自的增删行数。因此状态采集保留旧 `files`（兼容用），另按 `git diff --cached` 与 `git diff` 各采一套。
- **可选参数 + 能力标记做版本兼容**：`scope` 缺省保持旧行为（提交全量 / diff 旧口径），新端在 `stagingSupported === true` 时显式传（降级路径不传）；`stagingSupported` 由新端返回，旧端缺省即退回单列表。避免前后端 / Electron 主进程与前端错版本时出现半套能力。
- **命令与安全边界复用现有设施**：双端沿用各自的 `runGit` 封装（60s 超时、`GIT_TERMINAL_PROMPT=0`、`-c core.quotepath=false`）、写锁、`GIT_LITERAL_PATHSPECS=1`、路径校验与批次上限；不拼 shell、不新增 npm 依赖。
- **diff 快照仍走文本前后内容**：不引入 patch 解析或虚拟滚动；`staged` / `unstaged` 只是取 before / after 的来源不同，复用现有二进制检测与截断逻辑。
- **共享列表组件用 prop 开关分区行为**：`GitChangeList` 被两处复用，通过 `stagedFiles`、`stagingSupported`、`showStageActions` 区分中央可操作与侧边栏只读，避免复制组件。
- **旧内核可用**：桌面 Web 兼容 Chromium 61–63（`desktop/README.md`），新代码只用现有 Vue 3 / Element Plus 写法与图标，不引入 `Array.prototype.at`、`String.replaceAll` 等。

## 4. 详细设计

### 4.1 数据模型

`desktop/src/types/git.ts`：

```ts
export interface GitChangedFile {
  path: string
  oldPath?: string
  changeType: GitChangeType | string
  untracked?: boolean
  insertions: number
  deletions: number
  binary?: boolean
  /** 所属分区：暂存区清单恒为 true，未暂存清单恒为 false；旧端兜底清单为 false。 */
  staged?: boolean
}

export interface GitStatusResult extends GitStatusSummary {
  /** 兼容旧前端的两区并集列表（新前端不再用于渲染）。 */
  files: GitChangedFile[]
  /** 暂存的更改（HEAD → index），staged: true。 */
  stagedFiles?: GitChangedFile[]
  /** 更改（index → 工作区 + 未跟踪），staged: false。 */
  unstagedFiles?: GitChangedFile[]
  /** 新端是否支持暂存区能力；旧后端 / 旧 Electron 缺失按 false。 */
  stagingSupported?: boolean
}

export type GitDiffScope = 'staged' | 'unstaged'
export type GitCommitScope = 'staged' | 'all'
```

后端 `workspace-git.service.ts` 的 `GitChangedFileDTO` 增加 `staged?: boolean`，`GitStatusDTO` 增加 `stagedFiles?: GitChangedFileDTO[]`、`unstagedFiles?: GitChangedFileDTO[]`、`stagingSupported?: boolean`。

**顶层层级口径**（两端一致）：

- `stagedFiles` / `unstagedFiles`：两条独立列表，条目按各自路径去重，互不合并；同一路径可同时在两条里。`staged` 标记由服务端 / Electron 在采集时写入，前端 `normalizeStatus` 兜底按所在列表补写，不信任端上缺省值。
- `changedFileCount`：两区路径并集去重后的数量（含未跟踪；`RENAMED` 只按新路径计）。旧 `files` 的长度不再作为计数来源；侧边栏「工作区干净」判定的边界（只暂存后改回 HEAD）因此能正确非零。
- `insertions` / `deletions`：**保持既有口径**——`git diff --numstat HEAD`（无 HEAD 回退 `--cached`）+ 未跟踪文件行数（即旧 `collectChangedFiles` 口径），不改成两区相加（同文件两边同时修改会重复统计同一行）。两分区各自展示的行数取各自 numstat，不参与顶层汇总。
- `files`：继续由现有 `collectChangedFiles` 产出（HEAD ↔ 工作区 + 未跟踪），供旧前端展示、旧 diff 调用；新前端只在 `stagingSupported !== true` 的降级路径把它映射为 `unstagedFiles`。

`normalizeStatus`（`workspace-git-provider.ts`）：

1. `const stagingSupported = data?.stagingSupported === true`；
2. `stagedFiles = stagingSupported ? mapList(data.stagedFiles, true) : []`（数组缺失按 `[]`）；
3. `unstagedFiles = stagingSupported ? mapList(data.unstagedFiles, false) : mapList(data.files, false)`（数组缺失按 `[]`）；
4. `files = mapList(data.files, false)`（保留字段，旧测试与旧调用不受影响）。

规范化结果始终写出 `stagingSupported`（布尔，缺省 `false`）、`stagedFiles` / `unstagedFiles`（数组）：`!isGit`、错误与空状态（`emptyStatus`）也显式带 `false` / `[]`。`GitStatusResult` 上声明为可选只是兼容旧测试 fixture 与裸 DTO（旧端响应没有这三项）；内部消费以规范化后的值为准，`useGitStatus` 不会把 `undefined` 写进 ref。切换 provider / 清空状态时，`files`、`stagedFiles`、`unstagedFiles` 与 `stagingSupported` 一起清空（`TaskInspector` 里现有的 `watch(statusProviderRef, () => { gitFiles.value = [] })` 同步补清三个新 ref，避免切仓库瞬间闪出上一仓库的暂存清单）。

### 4.2 双端状态采集

两端各自在 `collectChangedFiles` 旁新增三态采集，不改变现有 `collectChangedFiles`（继续服务旧 `files`、`discard` 以外逻辑与仓库列表统计）。

| 清单 | name-status | numstat | 说明 |
|---|---|---|---|
| 暂存（HEAD → index） | `git diff --cached --name-status` | `git diff --cached --numstat` | 空仓库（未出生 HEAD）同样可用；不额外回退；可检测改名，`R old new` 带 `oldPath` |
| 未暂存（index → 工作区） | `git diff --name-status` | `git diff --numstat` | 只含 index 中已有条目的变动，未跟踪文件不在其中；两端路径一致、不产生跨路径改名（工作区改名 → `D old` + 未跟踪 `A new`） |
| 未跟踪 | `git ls-files --others --exclude-standard` | 读文件内容计数（沿用现逻辑） | 并入未暂存清单：`changeType: 'CREATED'`、`untracked: true`、`staged: false` |

- 每条目的 `changeType` / `oldPath` / `insertions` / `deletions` / `binary` 解析复用现有 `parseNameStatusLine` 与 `numstatNewPath`，保证与旧清单同口径（`-M` 由 git 默认 rename 检测给出；与旧清单保持一致，不额外加 `-M` 参数）。两套清单各自用 `Map<path, ...>` 去重，保留 `stagedFiles` / `unstagedFiles` 两套独立结果；同一路径可同时在两个 Map 里。
- 未暂存清单里，被暂存的文件被工作区再次修改时出现 `M`；未跟踪文件在暂存后会从 `ls-files --others` 消失并由暂存清单以 `A` 返回。带 `oldPath` 的 `RENAMED` 条目只可能出现在暂存清单；工作区改名（`mv old new` 且未暂存）在 Changes 侧显示为 `D old` 与未跟踪 `A new`。
- `getGitStatus` / `getStatus` 组装：新增两列表与 `stagingSupported: true`；`remoteStatus` 刷新路径（Electron `refreshGitStatus` 展开 status、后端 `refreshRemoteStatus` 复用 `getStatus`）自动带上新字段。
- 对外数据接口：后端 `WorkspaceGitService` 现有 `changedFiles(repoRoot)` 之外新增 `stagedChanges(repoRoot)`、`unstagedChanges(repoRoot)`（各自 `Map<path, GitChangedFileDTO>`，与私有采集同源）与 `pendingChanges(repoRoot)`（discard 用并集，见 §4.5.4），供 `GitWriteOperationService` 的 commit / generate / discard 调用；Electron `gitStatus.cjs` 对应导出 `collectStagedFiles(repoRoot)`、`collectUnstagedFiles(repoRoot)`、`collectPendingFiles(repoRoot)`（或等价命名），供 `gitOperations.cjs` 的 commit input / commit / discard 使用，避免两处各写一份采集。
- `getFileDiff` 确定 `changeType`：`scope === 'staged'` 取暂存清单条目，`scope === 'unstaged'` 取未暂存清单条目，缺省沿用旧 `files` 清单（见 §4.3）。
- 新增命令带来的耗时：单仓库约多 4 条本地 git 调用（原本 3 条变 7 条）；60s 单命令超时与并发语义不变。
- 两端各写一份，不抽公共包；用同组 fixture 单测对拍（见 §5）。

### 4.3 diff（`getFileDiff` 增加 scope）

签名（两个 provider 保持同样参数顺序，旧调用不传 scope 仍成立）：

```ts
// WorkspaceGitProvider
getFileDiff(relativePath: string, repoPath?: string, scope?: GitDiffScope): Promise<GitFileDiff>

// CLOUD：GET /v1/files/workspace-git-diff?sessionId=&repoPath=&path=&scope=staged|unstaged（缺省不传）
// LOCAL：ipcRenderer.invoke('git-file-diff', { workspace, repoPath, path, scope })
//        gitStatus.cjs getGitFileDiff(workspace, repoPath, relativePath, scope)
```

| scope | before | after | changeType 来源 |
|---|---|---|---|
| `staged` | `show HEAD:<oldPath ?? path>`（`HEAD` 不存在 → 不存在内容按空串） | `git show :<path>`（index 快照） | 暂存清单条目；缺失时用 head/index 存在性推断（CREATED / DELETED / MODIFIED） |
| `unstaged` | `git show :<path>`（未跟踪或不在 index → 空串） | 工作区文件读取（缺失 = 空串） | 未暂存清单条目（未跟踪为 CREATED）；缺失时按 index / 工作区存在性推断 |
| 缺省（旧） | `show HEAD:<oldPath ?? path>` | 工作区文件读取 | 现有逻辑完全不变 |

- `scope` 取值为严格的 `'staged' | 'unstaged'`；缺省或其他任意值按旧口径（HEAD ↔ 工作区）处理（HTTP query 层校验只识别这两个字面量，IPC 同规则）。旧端收到未知 `scope` 参数会忽略（返回旧 HEAD ↔ 工作区 diff），不会报错；新端按上表返回。
- `staged` 分支只从 git 对象取内容：after 恒为 `git show :<path>`，**不读取工作区文件、也不用工作区存在性推断类型 / 二进制 / 截断**（例如暂存新文件后工作区又删除，staged diff 的 after 仍是 index 内容）；changeType 缺失时按 `HEAD:<path>` 与 `:<path>` 的存在性推断（无 HEAD 视为不存在）。`unstaged` 分支 before 只取 index，after 才读工作区。
- `git show :<path>` 对 index 中的路径需经过同样的路径校验（去 `./`、拒绝 `..`、限制在仓库根内），非零退出视为空内容；二进制检测（含 `\0`）与 `truncateText` 截断规则与旧实现一致，`unavailableReason` 文案沿用。
- staged 新增文件 before 为空；staged 删除文件 after 为空；staged 重命名 before 取 `oldPath`、after 取新路径 index 内容（与提交 diff 的 before/after 口径一致）。unstaged 里工作区未跟踪文件的 `after` 为文件内容，`before` 空。
- **diff Tab 隔离**（`TaskView.handleOpenGitDiff`）：根据 `file.staged === true` 选 `scope = 'staged'`，否则 `'unstaged'`（旧端忽略该参数，行为等价旧口径）；`openDiffTab` 的 `idPrefix`：staged 传 `git-staged-diff:`，unstaged 继续用默认 `git-diff:`（含多仓库 `change.path = ${repoPath}/${diff.path}` 逻辑不变）。标题：staged 用 `${fileName} (Git · 已暂存)`（多仓库前缀保持 `${repoPath} · `），unstaged 沿用 `${fileName} (Git)`。`GitChangedFile` 的 `staged` 标记随事件透传，`TaskInspector` / `GitManagerPanel` 的 `open-diff` 事件签名不变。
- 调用方只改 `getFileDiff` 的第三参：`TaskView` 直接用原始 `gitProvider` 传 `(file.path, repoPath, scope)`（`TaskView` 没有多仓库 provider 包装）；`GitManagerPanel` / `TaskInspector` 的多仓库包装必须继续透传 `scope`（展开写法漏传不会报 tsc，由包装方法显式写第三参并补测试）。

### 4.4 `stage` / `unstage`

#### 4.4.1 接口

CLOUD（`file.routes.ts`，与 `workspace-git-discard` 同样的会话归属校验）：

```
POST /v1/files/workspace-git-stage
POST /v1/files/workspace-git-unstage
{ "sessionId": 1, "repoPath": "可选，一级子目录", "paths": ["a.ts", "dir/b.ts"] | null }
```

LOCAL（`gitIpc.cjs` / `preload.cjs` / `electron.d.ts`）：

```
gitStage(workspace, repoPath, paths): Promise<GitOperationResult>
gitUnstage(workspace, repoPath, paths): Promise<GitOperationResult>
IPC: git-stage / git-unstage
```

返回 `GitOperationResult`，`operation` 为 `'stage'` / `'unstage'`，`branch` 为当前分支；成功文案：`null` 全部 →「已暂存全部更改」/「已取消暂存全部更改」，显式 N 条 →「已暂存 N 个文件」/「已取消暂存 N 个文件」；无可操作项 →「没有可暂存的更改」/「没有可取消暂存的更改」（按错误返回，不产生成功 toast）。

Provider 与 `useGitOperations`：

```ts
stage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
unstage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
// GitWriteOperation: 'stage' | 'unstage'；args: stage/unstage: [paths: string[] | null]
// GitOperationType 增加 'stage' | 'unstage'
```

#### 4.4.2 校验与路径

- 复用 `normalizeDiscardPaths` 同款规则，抽出可复用路径列表校验（`normalizePathList`）：`null` = 全部；`undefined`、非数组、空数组一律拒绝；去重；每条去首部 `./`、反斜杠转 `/`，拒绝绝对路径、盘符、空段、`.`、`..`、NUL / 换行；上限 1000；每批 ≤ 200，`--` 之后并带 `GIT_LITERAL_PATHSPECS=1`。`normalizeDiscardPaths` 对 discard 的既有错误文案与上限保持不变（现有测试直接断言「撤销路径无效」「未指定要撤销的文件」「一次最多撤销 1000 个文件，请使用撤销全部」）；stage / unstage 使用自己的动作文案（如「暂存路径无效」「未指定要暂存的文件」）或在保持 discard 不变的前提下参数化消息。路由 / IPC 层不把缺省 `paths` 兜底成 `null`（`gitDiscard` 的 `paths ?? null` 做法不套用到 stage / unstage）。
- **执行时重算归属集合，不信任前端**：
  - `stage`：显式路径必须在当前未暂存清单里（含未跟踪文件）；不在则「「<path>」不在当前未暂存更改中，请刷新后重试」，什么都不动。
  - `unstage`：显式路径必须在当前暂存清单里；含 rename 条目时额外把 `oldPath` 加入 reset 路径集合（`git diff --cached -M` 对重命名只给一条 R 行，只 reset 新路径会留下旧路径的暂存删除）。取消暂存后工作区文件保留，重命名条目变为 Changes 侧的 `D old` + 未跟踪 `A new`（已实测）。
  - 校验在写锁内执行，与写操作防重入；发现合并 / 变基 / 冲突中按 D11 拒绝（`requireNoPendingOperation` / `pendingOperationError` 文案泛化为「请先处理完再执行 Git 操作」；新增测试断言新文案，旧 discard 测试同步更新）。
- 多批执行中途失败（如第 2 批 git 退出非 0）不回滚第 1 批已生效的路径，返回错误后前端刷新展示真实 index 状态即可（与 discard 的分批写语义一致，用户可重试幂等操作）。
- 嵌套仓库目录项（未跟踪清单中以 `/` 结尾的 `nested/`）：沿用现有 `git add -A` 的行为（会被暂存为 gitlink），不新增跳过规则；discard 的 gitlink / 嵌套仓库跳过规则保持不变。side bar 不触发暂存。
- 不做确认框（暂存 / 取消暂存可逆、不丢内容，和 VSCode 一致）。

#### 4.4.3 git 命令

| 操作 | 命令 | 说明 |
|---|---|---|
| 暂存指定路径 | `git add -A -- <paths>`（每批 ≤ 200） | `-A` 覆盖修改、删除、未跟踪新文件；路径传仓库内相对路径；不改工作区内容 |
| 暂存全部 | `git add -A` | 等价现有提交前暂存；不需要 pathspec |
| 取消暂存指定路径 | `git reset -q -- <paths>`（rename 时把 oldPath 一并加入） | 有 HEAD：index 恢复为 HEAD；未出生 HEAD：从 index 移除（实测 `git reset -q -- a.txt` 可用），工作区文件保留 |
| 取消暂存全部 | `git reset -q` | 有 HEAD：index 回到 HEAD；未出生 HEAD：清空 index 条目；不动工作区（未跟踪文件仍在） |

- 锁：CLOUD `locked(session, repoPath, 'stage' | 'unstage', ...)`；LOCAL `withWriteLock(..., 'stage' | 'unstage', ...)`，遇锁返回「Git 操作进行中」（与现有写操作一致）。
- 活动：CLOUD `locked` 统一 `recordOperation` → `GIT_STAGE` / `GIT_UNSTAGE`；LOCAL 结果回到前端后 `recordLocalActivity`（`LOCAL_ACTIVITY_OPERATIONS` 增加 `stage`、`unstage`，`recordLocalActivity` 的类型推导随之生效）。活动只记操作名、成功与否、分支、路径（不记文件内容）。

### 4.5 提交与生成提交信息

#### 4.5.1 契约

`commit` / `commitWithMessage` / `generateCommitMessage` 增加**可选** `scope?: 'staged' | 'all'`，缺省 `all`（旧行为）：

- CLOUD：`POST /v1/files/workspace-git-commit` body 增加 `scope`；`POST /v1/files/workspace-git-commit-message` body 增加 `scope`。`GitWriteOperationService.commit(session, repoPath, message?, scope?)`、`generateCommitMessage(session, repoPath, operatorUserId?, scope?)`。
- LOCAL：`gitCommit(workspace, repoPath, message, scope)`、`gitCommitInput(workspace, repoPath, scope)`；IPC 参数对象带 `scope`；provider 的 `commit(repoPath?, scope?)`、`commitWithMessage(message, repoPath?, scope?)`、`generateCommitMessage(repoPath?, scope?)` 透传（缺省 `all`）。
- 旧端忽略多余字段 / 参数：`scope` 缺省时仍执行 `git add -A` 后提交；旧 Electron 的 `gitCommit` 只取 3 个参数，新前端在 `stagingSupported=false` 时不会传 scope。

#### 4.5.2 服务端 / Electron 行为

`commit(scope)`：

1. 取当前清单：`scope === 'staged'` 取暂存清单（`git diff --cached` 集合）；`all` 取旧 `changedFiles`（HEAD ↔ 工作区 + 未跟踪）。
2. `staged` 且暂存清单为空 → `「没有已暂存的更改」`（不执行任何 git 写命令）；`all` 且旧清单为空 → 现有「没有待提交的变更」。Electron `commit` 现有实现用 `git status --porcelain` 判断非空，`scope === 'staged'` 必须改用暂存清单判断（只看未暂存改动时 porcelain 仍会让它误判为可提交）。空清单判断须早于任何 `git add` / `git commit` 写命令；消息校验的先后顺序沿用两端现有实现（Electron 先校验消息、后端先查变更集），不为一处改动破坏既有错误优先级。
3. 提交信息：传了 `message` 则沿用现有校验（`validateCommitMessage`）；未传（侧边栏一步提交 / 旧调用）则按同一 scope 生成提交信息（见下）。
4. 仅 `scope !== 'staged'`（`all` 或缺省）执行 `git add -A`（`暂存变更失败` 错误文案沿用）；`staged` **不执行** `git add -A`。
5. `git commit --no-verify -m <message>` 及后续 hash / branch / 成功文案沿用现有实现。`staged` 提交后未暂存的后续修改留在工作区（不产生额外 git 操作）。

`generateCommitMessage(scope)` / `buildCommitInput(scope)`：

- `staged`：输入取暂存清单条目；每个非二进制非敏感文件的 diff 改用 `git diff --cached --no-ext-diff --no-textconv -- <path>`，**改名（RENAMED）或复制（COPIED）条目要同时传 `oldPath` 与新路径（`-- <oldPath> <path>`）**——已实测只传新路径时 `git diff --cached` 会把改名渲染成「整份新增」，丢失旧路径删除语义；两端都按此实现（Electron `buildFileDiff` 增加 `scope === 'staged'` 分支；后端 `readDiff` 同样按 scope 切命令）。未暂存清单为空时 `staged` 也按当前暂存清单生成；无任何暂存变更时返回 `没有已暂存的更改`。
- `all` / 缺省：完全沿用现有 `collectChangedFiles` 与 HEAD diff 逻辑（含未出生 HEAD 回退与未跟踪文件手工拼 diff）。
- 两端同样保留现有 diff 预算（`MAX_DIFF_BYTES` / `fairlyTruncateDiffs`）与敏感路径跳过逻辑，只换取数范围。

#### 4.5.3 前端流程

- **中央 Tab 两步提交（`GitManagerPanel.handleCommitWithMessage`）**：
  1. 暂存区非空：直接 `run('commit-with-message', message, undefined, 'staged')`，无确认；成功后清空输入框、`handleRefreshAll`。
  2. 暂存为空、未暂存非空：`ElMessageBox.confirm('没有已暂存的更改，是否暂存全部更改并提交？', '提交', { type: 'warning', confirmButtonText: '提交', cancelButtonText: '取消' })`；确认后 `scope: 'all'`；取消不发请求。
  3. 两边都空：按钮禁用。
  4. 仓库切换时草稿清空逻辑不变；成功后刷新并 `emit('git-changed')`（沿用 `handleRefreshAll`）。
- **中央 Tab 生成提交信息（`handleGenerateCommitMessage`）**：`scope = stagingSupported ? (暂存非空 ? 'staged' : 'all') : undefined`，传 `p.generateCommitMessage(repoPath, scope)`；生成中 / 提交中 / 撤销中 / 暂存中按钮禁用文案与现有一致。
- **侧边栏一步提交（`TaskInspector.confirmSidebarCommit`）**：`stagedCount = stagedFiles.length`、`unstagedCount = unstagedFiles.length`；
  - 有暂存：确认文案「将提交已暂存的 N 个文件的改动，提交信息由系统自动生成。」（有未暂存时追加「未暂存的 M 个文件不会被提交。」），确认后 `runGitOperation('commit', undefined, 'staged')`；
  - 无暂存：沿用「将提交全部 N 个文件的改动，提交信息由系统自动生成。」，确认后按 `scope: stagingSupported ? 'all' : undefined` 调用；不追加二次确认。
  - `runGitOperation(operation, scope?)` 不要把 scope 作为元组第三参透传给 union 类型的 `runGitOperationBase`（`GitWriteOperationArgs['pull']` 只允许 1 个参数，TS 会报参数个数错误）：按 operation 分支调用 `commit` 时 `runGitOperationBase('commit', undefined, scope)`，`pull` / `push` 时 `runGitOperationBase(operation)`；或为 `runGitOperation` 声明重载。
  - `GitChangeList` 提交按钮（侧边栏工具栏 ✓）禁用条件改为：加载中 / 错误 / 操作中 / 两区都空（不再只看旧 `files.length`）。
- **`useGitOperations` 参数顺序**：`commit: [repoPath?: string, scope?: GitCommitScope]`、`commit-with-message: [message: string, repoPath?: string, scope?: GitCommitScope]`。调用方一律带 `undefined` 占位再传 scope（`run('commit-with-message', message, undefined, 'staged')`）；多仓库包装 `commit: (_repoPath?: string, scope?) => p.commit(repoPath, scope)` / `commitWithMessage: (message, _repoPath?, scope?) => p.commitWithMessage(message, repoPath, scope)`，显式保留第三参；单仓库直连时 raw provider 收到 `(undefined, scope)`，与签名一致。
- **能力门控**：`stagingSupported !== true` 时不传 scope（走旧全量语义），两分区退化为单列表（§4.1）。

#### 4.5.4 撤销（discard）的集合口径

- 现有 discard 命令（`restore --source=HEAD --staged --worktree` / `rm --cached` / 删除未跟踪文件）不变，天然一次清掉该路径的暂存与工作区改动；单文件撤销对两分区同一路径的条目等价。
- 目标集合由旧 `changedFiles`（HEAD ↔ 工作区）改为**两区路径并集**：后端 `WorkspaceGitService` 新增 `pendingChanges(repo)`（暂存清单条目优先作为元数据：`changeType` / `oldPath` / `untracked`；未暂存条目补缺），`discard` 的 `changes` 改用该集合；Electron `discard` 同口径复用三态采集合并。这样「只暂存后又把工作区改回 HEAD」的文件不再从并集中消失。
- `discard(null)` 的 `expectedDigest` 仍按排序去重后的路径列表做 SHA-256（算法不变）；前端 `GitChangeList.handleDiscardAll` 改用 `collectPendingPaths(stagedFiles, files)` 计算，两端口径一致。`planDiscard` 按并集条目执行（staged 重命名条目带 oldPath 时仍走原 restore oldPath + remove new 规则）；既有未跟踪 / 嵌套仓库 / 子模块跳过规则不变。
- `changedFiles` 仍保留给旧 `files` 状态与 `scope: 'all'` / 旧 `generateCommitMessage` 使用，避免影响 `scope: 'all'` 的 `git add -A` 语义。
- 并集里同一路径两区都有时以暂存条目的元数据为准（例如暂存新增后工作区又删除：CREATED + D 合并为 CREATED，按新增路径 `rm` + 删工作区文件处理），未暂存条目仅补缺；`pendingChanges` 只供 discard 使用，不影响状态采集的 `files` 返回。

### 4.6 Provider、composables 与多仓库包装

`desktop/src/composables/workspace-git-provider.ts`（接口 + `createLocalGitProvider` + `createCloudGitProvider` + 未就绪桩四处同步）：

```ts
export interface WorkspaceGitProvider {
  getStatus(repoPath?: string): Promise<GitStatusResult>          // 响应新增三字段，签名不变
  refreshStatus(repoPath?: string): Promise<GitStatusResult>
  getFileDiff(relativePath: string, repoPath?: string, scope?: GitDiffScope): Promise<GitFileDiff>
  commit(repoPath?: string, scope?: GitCommitScope): Promise<GitOperationResult>
  generateCommitMessage(repoPath?: string, scope?: GitCommitScope): Promise<GitCommitMessage>
  commitWithMessage(message: string, repoPath?: string, scope?: GitCommitScope): Promise<GitOperationResult>
  stage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
  unstage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
}
```

- `normalizeStatus` 按 §4.1 兜底；`normalizeDiff` 不改（scope 只影响服务端 / Electron 的输入来源）。
- LOCAL：`electronApi().gitStatus` 的响应已带新字段；`getFileDiff` 透传 scope 给 `git-file-diff`；`commit` 把 `scope` 传给 `gitCommitInput` / `gitCommit`；`stage` / `unstage` 调 `electronApi().gitStage/gitUnstage` 并按现有模式 `recordLocalActivity`（失败也记）。
- Electron 桥要同步的具体点（漏改会导致运行时静默忽略参数）：`gitIpc.cjs` 的 `git-file-diff` 读 `scope` 传入 `getGitFileDiff`；`git-commit-input` / `git-commit` 读 `scope` 传入 `buildCommitInput` / `commit`；新增 `git-stage` / `git-unstage`，**原样透传 `paths`（不做 `paths ?? null`，让 `undefined` 走到校验拒绝）**；`preload.cjs` 的 `gitFileDiff(workspace, repoPath, path, scope)`、`gitCommitInput(workspace, repoPath, scope)`、`gitCommit(workspace, repoPath, message, scope)`、`gitStage(workspace, repoPath, paths)`、`gitUnstage(workspace, repoPath, paths)`；`electron.d.ts` 的 `gitFileDiff` / `gitCommitInput` / `gitCommit` 补可选 scope、新增 `gitStage` / `gitUnstage`、`GitStatusResult` 补 `stagedFiles` / `unstagedFiles` / `stagingSupported`、`GitOperationResult.operation` 联合补 `'discard' | 'stage' | 'unstage'`（现 union 漏了 `discard`，顺手对齐）；`types/git.ts` 的 `GitOperationType` 补 `'stage' | 'unstage'`。
- CLOUD：status 响应直接来自后端；`getFileDiff` 增加 `params.scope`；commit / commit-message 请求体加 `scope`（仅传非空值）；`stage` / `unstage` POST 对应路由，`paths` 缺省不兜底成 `null`，失败走 `failedOperation`。
- 未就绪桩（`createCloudGitProvider` 的无效 session 分支）：新增方法返回 `failedOperation('stage' | 'unstage', new Error('会话未就绪'))`，diff/commit 保持现行为。
- **两处多仓库包装必须显式覆盖新增 / 改签名的方法**（实际只有 `GitManagerPanel.vue:347-376` 与 `TaskInspector.vue:1146-1165` 两处；`TaskView.vue` 没有多仓库 provider 包装，`handleOpenGitDiff` 直接使用原始 `gitProvider`。展开 `...p` 漏写不会被 tsc 发现，靠测试兜底）：
  - `GitManagerPanel.vue`：`getFileDiff: (relativePath, _repoPath?, scope?) => p.getFileDiff(relativePath, repoPath, scope)`；`commit: (_repoPath?, scope?) => p.commit(repoPath, scope)`；`generateCommitMessage: (_repoPath?, scope?) => p.generateCommitMessage(repoPath, scope)`；`commitWithMessage: (message, _repoPath?, scope?) => p.commitWithMessage(message, repoPath, scope)`；新增 `stage: (paths) => p.stage(paths, repoPath)`、`unstage: (paths) => p.unstage(paths, repoPath)`。注意 `handleGenerateCommitMessage` 调用包装时第一参传 `multiRepoMode ? selectedRepoPath : undefined` 会被包装的 `_repoPath` 忽略、第二参 `scope` 才是有效参数；单仓库直连时 raw provider 收到 `(undefined, scope)`。
  - `TaskInspector.vue`：侧边栏包装现有只覆盖 `getStatus` / `refreshStatus` / `getFileDiff` / `commit` / `pull` / `push`（`generateCommitMessage` / `commitWithMessage` 在侧边栏未走包装，展开的 raw 版本无 repoPath 但侧边栏不用它们）；本次只需改 `getFileDiff` 与 `commit` 的 scope 透传并新增 `stage` / `unstage` 的 repoPath 绑定（不要求补齐未使用的 generate/commitWithMessage，避免无意义改动）。

`useGitStatus.ts`：

- 新增 `stagedFiles`、`unstagedFiles`、`stagingSupported`（`Ref`），与 `files` 一起在 `load()` 与 `loadWithRemoteConfirmation()` 两处写入；provider 为空 / 错误时把 `files` / `stagedFiles` / `unstagedFiles` 清空为 `[]`、`stagingSupported` 置 `false`。`files` 继续等于 `result.files`（兼容既有消费者）；新增的 `unstagedFiles` 是新前端渲染来源（旧端回退时 `normalizeStatus` 已将 `files` 映射进去）。
- 竞态序号 / 远端确认丢弃逻辑不动。
- 调用方清空逻辑同步：`TaskInspector` 现有 `watch(statusProviderRef, () => { gitFiles.value = [] })` 要一并清 `stagedFiles` / `unstagedFiles`，并确保 `GitManagerPanel` 切仓库时不会把上一仓库的暂存列表短暂带到新仓库（`normalizeStatus` 始终给数组，不出现 undefined）。

`useGitOperations.ts`：

- `GitWriteOperation` 增加 `'stage' | 'unstage'`，`GitWriteOperationArgs` 增加 `stage/unstage: [paths: string[] | null]`，`OPERATION_LABELS` 增加 `stage: '暂存'`、`unstage: '取消暂存'`；`run` 分发 `p.stage(...)` / `p.unstage(...)`；成功文案走现有的 `result.message`（服务端给「已暂存 N 个文件」）。
- `commit` / `commit-with-message` 的 args 改为带 `scope`（§4.5.3），`run` 的转发保持 `p.commit(...args)` 原位展开。全局互斥 `operation` 不变：暂存 / 取消暂存 / 提交 / 撤销 / 拉取 / 推送任意一个进行中，其余操作按钮禁用（禁用原因文案统一用现有「Git 操作进行中」）。

`utils/git-manager.ts`：

- 新增 `collectPendingPaths(staged: GitChangedFile[], unstaged: GitChangedFile[]): string[]`（并集去重、排序，供 `gitDiscardDigest` 与「撤销全部」禁用判断；降级时 `staged` 为空数组、结果等于 `unstaged`）；`gitDiscardDigest` 算法不变，调用方改传并集路径。
- 新增 `gitStageDisabledReason(state, action)`：入参含 `loading` / `error` / `operation` / `stagingSupported` / 目标分区是否有文件，返回禁用原因（读取中 / 错误 / 其它操作中 / 不支持暂存 / 本区无可暂存或取消暂存的文件）；分区头按钮、行内按钮与右键菜单共用这一口径（与 `gitDiscardDisabledReason` 同构）。
- `gitPushDisabledReason` / `gitPullDisabledReason` / `gitMergeRequestDisabledReason` / `buildGitTree` / `collectTreeFilePaths` 不改。

### 4.7 界面

#### 4.7.1 `GitChangeList.vue`

新增 props：

```ts
files: GitChangedFile[]                 // 未暂存清单（新端 = unstagedFiles；旧端兜底仍为 files）
stagedFiles?: GitChangedFile[]          // 暂存清单，默认 []
stagingSupported?: boolean              // 旧端缺失默认 false（单列表降级）
showStageActions?: boolean              // 只有中央 Tab 传 true；侧边栏只读
```

新增 emits：`stage: [paths: string[] | null]`、`unstage: [paths: string[] | null]`（`open-diff` / `commit` / `discard` 等既有签名不变；`open-diff` 携带的 `file` 已带 `staged` 标记）。

渲染：

1. **降级模式**（`stagingSupported !== true`）：与现状完全一致——单树、原标题栏（`!hideToolbar` 时，侧边栏保留）、原按钮。不渲染分区头与暂存按钮。
2. **新模型模式**：
   - 统一派生 `totalPendingCount = stagingSupported === true ? collectPendingPaths(stagedFiles, files).length : files.length`（降级态 `stagedFiles` 为空数组，两者等价）；空态、加载中判定、提交 / 生成 / 撤销全部按钮的出现与禁用原因都按它判断，不再直接用 `props.files.length`。
   - 工具栏（仅在 `!hideToolbar` 时渲染，即侧边栏）：保留原标题栏与提交 / 拉取 / 推送 / 刷新按钮，标题计数换成 `totalPendingCount`；中央 Tab 传 `hide-toolbar` 仍不渲染整行。
   - 两区皆空 → 现有「工作区很干净 / 没有待提交的变更」空态（`loading && totalPendingCount === 0` 才显示加载中）；任一边非空 → 按「暂存的更改」在前、「更改」在后的顺序渲染非空分区的标题行与树（空区不渲染标题行；只有一边非空时该区仍显示标题行）。
   - 分区标题行：左侧标题 + 计数胶囊（`stagedFiles.length` / `files.length`）；右侧图标按钮（仅在 `showStageActions` 时渲染）：暂存区为「取消暂存全部更改」（`Minus` / `Remove` 图标，`@click="$emit('unstage', null)"`），未暂存区为「暂存全部更改」（`Plus` 图标，`@click="$emit('stage', null)"`）；`aria-label` 与 `title` 文案一致，禁用原因走 §4.6 的 `gitStageDisabledReason`（加载中 / 错误 / 任意写操作进行中 / 降级 / 本区为空）；操作进行中图标旋转（`spinning`）。
   - 树：`buildGitTree` 分别对两区建树，**折叠集合按分区各自持有**（`collapsedStaged` / `collapsedUnstaged`，避免同目录名在两区联动）；清理失效路径的 watch 同样分两份。
   - 行内按钮：`GitChangeTreeNode` 新增 `stageAction?: 'stage' | 'unstage' | null`（null / 不传时不渲染），在丢弃按钮之前渲染暂存 / 取消暂存按钮（仅文件行；`aria-label="暂存 <path>"` / `"取消暂存 <path>"`，`title` 写禁用原因或同一文案）；hover 显隐与丢弃按钮同款，`@media (hover: none)` 常显。目录行不放行内按钮（避免窄栏挤压，操作走右键与分组头）。两区树都照旧传 `showDiscard` / `discardDisabledReason`（中央 Tab 的 `allowDiscard` 开启时两区文件行都有撤销，按 D10 含义相同）；侧边栏不传 `allowDiscard`，两区都没有撤销与暂存按钮。
   - 事件透传：`GitChangeTreeNode` 新增 `stage: [node: GitTreeNode]` / `unstage: [node: GitTreeNode]`，递归向下透传；`GitChangeList` 收到文件节点直接发 `[node.file.path]`；目录节点不经过行内事件。
   - 右键菜单需记录来源分区：`ctxMenu` 状态增加 `stageAction` / `section` 字段，分别由暂存区树与未暂存树的 `@contextmenu` 处理器写入（同一节点对象在两组树里各自触发，不能只用 `node` 推断），再传给 `GitContextMenu :stage-action` 与 `handleContextStage`；只读 / 降级模式传 `null`。
   - 卡片提交区（`twoStepCommit`）与工具栏禁用条件：把 `props.files.length === 0` 的判定统一换成 `totalPendingCount === 0`（含模板 `v-if="twoStepCommit && !error && totalPendingCount > 0"`、`allowDiscard && totalPendingCount > 0`、`commitDisabledReason` / `generateDisabledReason` / `commitWithMessageDisabledReason` / `discardDisabledReason` 的 `fileCount`）。文案：有暂存且未暂存非空时提交按钮仍可点（按 D6 只提交暂存）；`commitWithMessageDisabledReason` 仅消息为空 / 操作中 / 无任何变更时禁用。生成按钮 / 提交按钮的 tooltip 保持口径。旧 `stagingSupported=false` 的单列表模式天然等价（`stagedFiles=[]`），快照不变。
   - 「撤销全部」按钮（中央 `GitManagerPanel` 子导航行）与 `handleDiscardAll`：`v-if` 与禁用原因按并集计数；`handleDiscardAll` 快照 `collectPendingPaths(stagedFiles, files)` 计算 digest 并提交 `discard(null, digest)`；确认文案「将撤销全部 N 个文件的未提交改动…」的 N 为并集去重数（现有文案保留，副作用说明不变）。
3. **右键菜单**（`GitContextMenu.vue`）：新增 props `stageAction?: 'stage' | 'unstage' | null`（缺省不渲染，文件变更面板与其它调用方不受影响）与对应的 `stage` emit；在「添加到聊天」与撤销项之间加一条分隔线 + 菜单项，文案按节点类型：文件「暂存此改动」/「取消暂存此改动」，目录「暂存此目录的更改」/「取消暂存此目录的更改」。`GitChangeList.handleContextStage`：文件节点 → 对应路径；目录节点 → `collectTreeFilePaths(node)` 收齐路径（超过 1000 条提示「该目录改动过多，请使用全部暂存 / 全部取消暂存」），按当前分区发 `stage` / `unstage`。菜单项仅在 `showStageActions` 且 `stagingSupported` 为 true 时展示（侧边栏与降级模式不出现）。

#### 4.7.2 `GitManagerPanel.vue`（中央 Tab）

- 解构 `useGitStatus` 增加 `stagedFiles` / `unstagedFiles` / `stagingSupported`；模板往 `GitChangeList` 传 `:files="unstagedFiles"`、`:staged-files="stagedFiles"`、`:staging-supported="stagingSupported"`、`show-stage-actions`、`@stage="handleStage"`、`@unstage="handleUnstage"`。
- `handleStage(paths)` / `handleUnstage(paths)`：`void run('stage', paths).then(() => handleRefreshAll())` / `run('unstage', paths)`；成功失败都刷新（与其他写操作一致），并 `emit('git-changed')`（`handleRefreshAll` 已含）。
- 子导航计数「变更 N」与 `showDiscardAll`：`gitStatus?.changedFileCount ?? 总并集`（新后端给并集数；旧端 `changedFileCount` 即旧口径；同时响应式依赖 `stagedFiles`/`unstagedFiles` 变化）；`showDiscardAll` 条件改为两区并集 > 0；`discardAllDisabledReason` 的 `fileCount` 用并集数，`changeListRef.discardAll()` 内部仍按并集快照 digest。
- `changesOperation` 现有 computed 只保留 `commit` / `pull` / `push` / `discard`，需增加 `'stage' | 'unstage'` 透传给 `GitChangeList :operation`，保证旋转态与互斥禁用；`allowDiscard` 保持仅中央 Tab。
- 提交 / 生成 / 多仓库包装按 §4.5.3、§4.6 修改；`handleGenerateCommitMessage` 传 `statusProviderRef.value.generateCommitMessage(multiRepoMode ? selectedRepoPath : undefined, scope)`（多仓库包装 `_repoPath` 会被忽略、内部绑定 `repoPath`；单仓库 raw provider 第一参为 `undefined`、第二参为 scope）。

#### 4.7.3 `TaskInspector.vue`（侧边栏）

- 解构新 refs 并传给 `GitChangeList`：`:files="unstagedFiles"`、`:staged-files="stagedFiles"`、`:staging-supported="stagingSupported"`；**不传 `show-stage-actions`**（只读展示两分区）。"引导到中央 Tab"沿用侧边栏既有的 `show-expand` 展开按钮，不新增额外横幅或提示条。侧边栏的 `watch(statusProviderRef)` 清空时把 `stagedFiles` / `unstagedFiles` 一起清空（`stagingSupported` 由 `useGitStatus` 管理）。
- `confirmSidebarCommit` 按 §4.5.3 更新（计数用两区并集，界面两区都空时按钮禁用；有暂存只提交暂存并更换确认文案）；`runGitOperation` 增加可选 `scope?: GitCommitScope` 参数但按 §4.5.3 分支调用（`commit` 才传 scope，`pull`/`push` 不传第三参），`gitOperationDisplay` 保持 commit/pull/push 三态映射（侧边栏不触发暂存；若其它入口触发，按钮由 `operation` 通用禁用）。`refreshGitStatus` / `refreshAll` 不变。
- 多仓库包装按 §4.6 更新（含 `getFileDiff` / `commit` 的 scope 透传与新增 `stage` / `unstage` 绑定 repoPath）。

#### 4.7.4 diff 打开链路

- `TaskInspector` / `GitManagerPanel` 的 `open-diff` 事件不变，参数 `file` 自带 `staged`；`TaskView.handleOpenGitDiff(file, repoPath)`：`const scope = file.staged === true ? 'staged' : 'unstaged'`（降级只发生在旧端，旧端会忽略这个额外参数，行为等价旧口径；新端总是按正确分区取 diff），`provider.getFileDiff(file.path, repoPath, scope)`；`openDiffTab(change, title, { source: 'git', idPrefix: scope === 'staged' ? 'git-staged-diff:' : undefined })`；标题按 §4.3 区分（旧端仍显示 `(Git)`）。
- `TaskView` 直接使用原始 `gitProvider`（没有 `statusProviderRef` 包装），也不持有 `stagingSupported`；`handleOpenGitDiff` 只依赖 `file` 上的 `staged` 标记。
- `FileDiffViewer` 不改（`SNAPSHOT` 模式的前后文本渲染）。已经打开的 diff Tab 不会因后续暂存 / 取消暂存自动重载（与现有“变更清单刷新、diff 是快照”一致）。

### 4.8 兼容、发布顺序与回滚

| 组合 | 状态响应 | 界面 / 提交 |
|---|---|---|
| 新前端 + 新后端 / 新 Electron | 两区清单 + `stagingSupported: true` | 全功能：两分区 + 暂存按钮 + scope diff + scope 提交 |
| 新前端 + 旧后端 / 旧 Electron 主进程 | 无 `stagingSupported` 与两区字段 | 降级单列表（不显示暂存按钮），提交 / 生成不带 scope（旧全量语义），diff 虽可能带 scope 也会被旧端忽略（等价旧 HEAD↔工作区） |
| 旧前端 + 新后端 / 新 Electron | 旧前端只读 `files`（保留旧聚合清单） | 提交不带 scope → 后端按缺省 `all` 执行 `git add -A` + commit，行为与旧版一致；diff 不带 scope → 旧口径 |
| 旧前端 + 旧后端 / 旧 Electron | 现状 | 现状 |

- 发布顺序建议：先部署后端（`scripts/deploy-*` 需后端先启动）并发布桌面前端 dist，再发 Electron 新包（含 preload 新方法）。由于新前端对旧端全部走 capability 降级，顺序颠倒不会出现“按钮点了报 404”或“只提交了一半以为全提交了”。
- 回滚：后端回滚到旧版后，用户已暂存的 index 内容仍留在磁盘（不会被删）；前端只要仍是新版会因 `stagingSupported` 缺失降级单列表，旧全量提交 `git add -A` 会把 index 内容一并提交（与旧行为一致）；随后重新升级即可恢复两分区且既有 index 状态仍在。前端回滚不影响新后端（旧前端不传 scope，缺省 all）。
- Electron 更新是原生包 OTA，不跟随后端即时更新；降级门控保证旧 Electron 下仍是旧行为。新 Electron 与旧前端组合按上表兼容。
- 交叉组合补充：新 Electron 主进程 + 旧后端（LOCAL 模式）时，状态 / diff / stage / unstage / 本地提交都在 Electron 内完成，可用；一步提交的提交信息由 Electron 组装暂存 `changes` 后请求旧后端 `/files/git-commit-message`，该接口只消费 `changes`、不依赖 scope，`/files/workspace-git-commit-message` 的 scope 只用于 CLOUD。

### 4.9 安全

- 所有 git 命令用参数数组执行（`execFile` / `spawn` 参数列表），不拼 shell；`GIT_LITERAL_PATHSPECS=1` 防文件名被当 pathspec / 通配符；路径严格限定在仓库根内且为相对路径（复用 discard 的规范化规则），拒绝 `..`、绝对路径、盘符、NUL / 换行。
- `paths` 必须显式是数组或 `null`，缺省字段不当作「全部」；`scope` 只识别 `'staged' | 'unstaged'`（diff）与 `'staged' | 'all'`（提交 / 生成），其他值忽略并按缺省处理。
- 显式路径必须属于执行时重算的对应变更集（stage 查未暂存集，unstage 查暂存集 + `oldPath`），不信任前端传入的 changeType 或摘要之外的元数据。
- 写锁与现有 commit / pull / push / discard 互斥；合并 / 变基 / 冲突中与 discard 同样拒绝，不破坏冲突现场（stage 的 `git add -A` 在冲突中会误标已解决，所以必须整体拒绝）。
- 错误文案走现有 `classify` / `sanitize`，不回传凭证 URL；活动只记操作名、分支、成功与否、耗时与路径列表（不含文件内容）。
- `git show :<path>` / `HEAD:<path>` 读 index / HEAD 对象前经过同样的仓库边界与路径校验；不把任意文件系统路径交给 git 读取。

## 5. 测试与文档

### 5.1 后端（`backend-ts`，真实临时仓库）

- 新增 `workspace-git.staged.spec.ts`（或并入 `workspace-git.status-log.spec.ts`）：未暂存 / 已暂存各半；同一文件两区并存（先 `git add` 再改）；未跟踪只进未暂存；已缓存重命名带 oldPath；空仓库（`git diff --cached`）；`changedFileCount` 并集去重；顶层 insertions/deletions 维持旧口径；`stagingSupported: true`。
- 新增 `workspace-git-staged-diff` 测试：`staged` before/after（新增、删除、修改、rename、二进制、空仓库 before 为空；暂存后工作区误删时 staged after 仍取 index）；`unstaged` before 取 index、after 取工作区（未跟踪 before 空、已暂存后又改）；缺省 scope 与非法 scope 都回归旧结果。
- 新增 `git-write-operation.stage.spec.ts`：stage 单文件 / 目录路径集合 / null 全部 / untracked；unstage 单文件 / 全部 / 未出生 HEAD（`git reset -q`）/ 已暂存重命名同时 reset oldPath 且取消暂存后呈 `D old` + 未跟踪 `A new`；路径校验（`../`、空数组、`undefined`、非数组、不在集合、超 1000、重复）与 discard 既有错误文案仍通过；合并中与冲突中拒绝；锁；活动 `GIT_STAGE` / `GIT_UNSTAGE`；`LOCAL_ACTIVITY_OPERATIONS` 接受两者。
- `git-write-operation.commit.spec.ts` 扩展：`scope: 'staged'` 只提交暂存区且未暂存修改留在工作区；`staged` 空拒绝（即使 `status --porcelain` 非空）；`scope: 'all'` 与缺省回归旧行为（`add -A`）；`generateCommitMessage` staged 输入取 `git diff --cached`（重命名条目含 oldPath 与新路径，diff 不表现为整份新增）；旧调用（无 scope）行为不变。
- `git-write-operation.discard.spec.ts` 扩展：并集集合包含「只暂存后改回 HEAD」路径；staged-only 目标撤销后 index 与工作区一致；digest 用并集计算一致；既有全部用例回归。
- `file.routes.spec.ts`：新路由透传 `paths` / `repoPath` / `scope`；`requireOwnedCloudGitSession` 校验与 `workspace-git-discard` 一致（LOCAL 会话返回本地模式错误、无权会话拒绝）；`paths` 缺省原样传入 service（不兜底 `null`）。
- `workspace-git.status-log.spec.ts` 既有断言更新（`files` 仍为旧清单，不破坏）。

### 5.2 Electron（`desktop/electron`）

- `gitStatus.test.cjs`：同 §5.1 状态两组用例；`getGitFileDiff` 三 scope；`stagingSupported` 在 `getGitStatus` / `refreshGitStatus` 均存在。
- `gitOperations.test.cjs`：`stage` / `unstage` 同 §5.1 写操作组（含 `undefined` paths 拒绝、分批失败行为）；`commit(scope)`（未暂存改动存在但暂存为空时拒绝；只提交暂存）/ `buildCommitInput(scope)`（含 staged rename 的 oldPath 双路径 diff）；pending 提示文案泛化后 discard 旧断言更新。
- `gitIpc.test.cjs`：通道表补 `git-stage` / `git-unstage` 与 `git-commit` / `git-file-diff` / `git-commit-input` 的新参数；`paths` 原样透传不兜底 `null`；preload 签名与 `electron.d.ts` 同步（`GitStatusResult` 新字段、`GitOperationResult.operation` 新联合）。

### 5.3 前端（`desktop`）

- `useGitStatus.test.ts`：两区 refs 写入、provider 切换清空、远端确认路径同步、旧端响应降级。
- `useGitOperations.test.ts`：`stage` / `unstage` 分发、参数、成功/失败 toast；`commit` / `commit-with-message` 第二/第三参 scope 透传；互斥。
- `workspace-git-provider.test.ts`：LOCAL 调 `gitStage` / `gitUnstage` 并记活动、scope 传 electron；CLOUD 打新接口与 body/query scope；未就绪桩；`normalizeStatus` 降级字段。
- `GitChangeList.test.ts` / `toolbar.test.ts` / `discard.test.ts`：两分区标题与计数、分组头全部暂存/取消暂存发出 `null`、行内按钮发出 `[path]`、只读模式（不传 `showStageActions`）无暂存按钮、空态、提交按钮禁用条件按并集、撤销全部 digest 用并集、旧 `stagingSupported=false` 渲染与旧快照一致。
- `GitChangeTreeNode.test.ts`（若现有无独立测试则并入 `GitChangeList.test.ts`）：行内按钮 `aria-label` / `title`、目录行无行内按钮、事件透传。
- `GitContextMenu.test.ts`：`stageAction` 控制菜单项与文案、`stage` emit。
- `GitManagerPanel.test.ts`：多仓库包装覆盖 `stage` / `unstage` / scope 参数（漏写会打到根仓库）；子导航并集计数；提交空暂存弹确认 / 取消不发请求 / 确认传 `scope: 'all'`；有暂存直接 `'staged'` 不弹确认；生成 scope 选择。
- `TaskInspector` 相关（现有 inspect/commit 测试如无则在 `TaskInspector` 新增或 `GitChangeList` 覆盖）：一步提交有暂存走 `staged` 且文案含未提交数、无暂存走 `all`；切仓库清空 `stagedFiles` / `unstagedFiles`；`runGitOperation('pull'/'push')` 不传多余 scope 参数。
- `TaskView` diff 打开：`handleOpenGitDiff` 按 `file.staged` 传 scope 与 `idPrefix`（可在现有 TaskView 测试或新增用例）；`staged` 与 `unstaged` 同路径各开独立 Tab；`file.staged` 缺失（旧端兜底）时走 `unstaged` scope 且旧端忽略。
- `useCenterTabs.test.ts`（如存在）：`idPrefix` 覆盖行为不变（无需改，回归）。

### 5.4 命令

- `cd backend-ts && npm test > /tmp/backend-test.log 2>&1`（grep `Test Files|Tests|FAIL`）与 `npm run build`。
- Electron + 前端单测：`cd desktop && npm run test:unit > /tmp/desktop-test.log 2>&1`（内部先 `vitest run` 再 `node --test "electron/*.test.cjs"`）；只跑 Electron 用 `node --test "electron/*.test.cjs"`。
- `cd desktop && npm run build`（并行跑 vue-tsc -b 与 vite build）。
- 无 Playwright 新增（遵循仓库约定）。

### 5.5 文档与变更碎片

- 同任务新增 `changelog/unreleased/2026-12-28-git-staged-changes.md`（`### 后端`、`### 前端`、`### 桌面 Electron` 三节，描述暂存区、分区、scope diff、提交口径与旧端降级）。
- 更新 `skills/mao-cli/reference/desktop.md` §「Git 管理器（中央 Tab）」：变更页描述改为两分区、暂存 / 取消暂存、按分区 diff，提交规则说明；侧边栏只读两分区说明。
- 不改 `README.md` / `DEPLOY.md`（无部署/配置变化）；零 DB 迁移、零权限码、零依赖。

## 6. 实施顺序（建议）

1. 后端状态采集（staged / unstaged 两列表 + `stagingSupported` + 旧 `files` 保留）+ 后端 state spec。
2. 后端 diff scope + `stage` / `unstage` + commit / generate scope + 活动记录 + 路由 + spec。
3. Electron 与后端逐条同实现：`gitStatus.cjs`、`gitOperations.cjs`、`gitIpc.cjs`、`preload.cjs`、`electron.d.ts` + cjs 测试。
4. 前端类型 / provider / `useGitStatus` / `useGitOperations` / 两处多仓库包装 + 单测。
5. UI：`GitChangeList` / `GitChangeTreeNode` / `GitContextMenu` / `GitManagerPanel` / `TaskInspector` / `TaskView` diff 打开 + 组件测试。
6. 回归既有 git 测试、build、changelog 与 `desktop.md` 更新；人工在 LOCAL / CLOUD / 多仓库 / 空仓库各跑一遍暂存相关验收口径。

## 7. 评审结论与修订（2026-12-28）

**结论：需求与方案可行，无阻塞项。** 真 git index 作为唯一事实源、`git add -A -- <paths>` / `git reset -q -- <paths>`、未出生 HEAD、rename 双路径 reset、`git diff --cached` 等关键命令均已在本机 git 2.43 上实测通过；`scope` + `stagingSupported` 的能力降级可覆盖前后端 / Electron 交叉版本。评审修订集中在以下实现细节：

- **未暂存清单不做改名检测**：`git diff`（index → 工作区）不含未跟踪文件，工作区改名只能表现为 `D old` + 未跟踪 `A new`；`R old new` + `oldPath` 仅来自 `--cached`。修正了 §0 D3、§2.3 行为矩阵与 §4.2。
- **暂存 diff 不读工作区**：`scope=staged` 的 after / changeType 只取 git index 与 HEAD，暂存新文件后工作区被删时 staged diff 不能误判为空；补在 §4.3。
- **提交信息生成补 oldPath**：`generateCommitMessage(scope=staged)` 对改名 / 复制条目必须向 `git diff --cached` 同时传 oldPath 与新路径，否则会被渲染成整份新增；补在 §0 D7 与 §4.5.2。
- **提交空清单判断与 `scope` 缺省**：`scope=staged` 不能用 `git status --porcelain` 判断可提交（未暂存改动会让它非空），必须用暂存清单；`scope !== 'staged'`（含缺省）仍走 `git add -A`；补在 §0 D6 与 §4.5.2。
- **stage / unstage 入参收紧**：`paths` 必须显式数组或 `null`，缺省不兜底为「全部」；复用 discard 路径校验时保留既有错误文案与上限；多批失败不回滚已生效批次；`unstage` 重命名后 Changes 侧表现为 `D old` + 未跟踪 `A new`；补在 §4.4.2。
- **多仓库包装实际是两处**：只有 `GitManagerPanel` 与 `TaskInspector` 有包装，`TaskView` 直接用原始 provider；更正 §4.6 与实施顺序；`TaskInspector` 未使用的 generate / commitWithMessage 不强制补包装。修正 `runGitOperation` 的 union 元组传参问题（按 operation 分支或重载），补在 §4.5.3 / §4.7.3。
- **Electron 桥 / 类型同步清单具体化**：`gitIpc` / `preload` / `electron.d.ts` / `types/git.ts` 的 scope 参数、新通道、`GitStatusResult` 新字段、`GitOperationResult.operation` 联合（含补齐遗漏的 `discard`）、`GitOperationType` 新成员；补在 §4.6。
- **前端状态与渲染细节**：`normalizeStatus` / `emptyStatus` 始终输出三字段（含 `!isGit` / 错误 / 降级）；切仓库清理新 refs；`GitChangeList` 所有 `files.length` 判定改用 `totalPendingCount`，工具栏保留在 `!hideToolbar`（侧边栏）；右键菜单需记录来源分区；两区树都继承 `showDiscard`（按 D10）；补在 §4.1、§4.7.1。
- **`pendingChanges` 并集优先级**：同一路径两区并存时以暂存条目元数据为准；明确 `WorkspaceGitService` / `gitStatus.cjs` 对外暴露 staged / unstaged / pending 采集供写服务复用；`pendingChanges` 只供 discard；补在 §4.2、§4.5.4。
- **兼容与测试**：补充新 Electron + 旧后端（LOCAL）交叉组合、`file.routes` 路由校验与 LOCAL 会话拒绝、`npm run test:unit` 实际命令、staged rename / 空暂存 / `paths` 缺省 / 旧端清理等回归用例；补在 §4.8、§5。

