# 提案：Git 面板补「新建合并请求」 —— 推送后直达托管平台的 PR / MR 创建页

> Git 管理器已经覆盖变更 / 历史 / 分支 / stash / 对比五个视图，拉取、推送、一步提交、分支对比、撤销改动齐备，但流程在「推送」之后断开：面板里没有任何发起评审的入口（在 `desktop/src` 与 `backend-ts/src` 搜索 `merge_requests`、`/compare/`、`pulls/new`、「合并请求」，只命中 `git-graph.ts` 对合并提交标题的解析）。Agent 在工作区改完代码、用户审过 Diff、提交并推送之后，得自己复制分支名、打开托管平台、手填源 / 目标分支。拼这条链接所需的数据其实已经全在前端：远端地址、分支与 upstream、对比视图的默认基准分支推断、三端统一的外链打开。本提案纯前端补一个入口、一个确认弹窗和一个链接构造纯函数，不碰任何 Git 执行路径，不调托管平台 API。

- 状态：待评审
- 日期：2026-12-26
- 技术方案（草案，待评审）：[docs/plan/2026-12/2026-12-26-git-create-merge-request-technical-design.md](../../plan/2026-12/2026-12-26-git-create-merge-request-technical-design.md) —— 设计阶段修正了本提案 5 处口径（入口收敛为状态条一处、默认目标分支不再沿用对比视图口径、网页协议沿用远端而非固定 https 等），见该文档 §0「与提案的差异」；技术方案已于 2026-12-26 评审为可行，修正明细见其 §9
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：小（约 1-1.5 人日；0 迁移；0 后端；desktop 新增 1 个纯函数 + 单测、1 个弹窗组件、2 处入口按钮；Web / Electron / 安卓同源生效）
- 关联：`desktop/src/types/git.ts`（`GitBranchInfo` :106-115、`GitRemoteInfo` :126-130）、`desktop/src/composables/useGitManager.ts`（视图枚举 :7、默认基准分支推断 :124-135）、`desktop/src/components/git/GitManagerPanel.vue`（拉取 :64、推送 :71、刷新 :81）、`desktop/src/utils/capacitor.ts`（`openExternalUrl` :19-47）

## 1. 背景与现状

| 能力 | 现状 | 代码证据 |
|---|---|---|
| Git 面板视图与操作 | 变更 / 历史 / 分支 / stash / 对比；拉取、推送、刷新、撤销全部 | `composables/useGitManager.ts:7`、`components/git/GitManagerPanel.vue:64/:71/:81` |
| 远端信息 | `GitRemoteInfo{name, fetchUrl, pushUrl}` 已下发，Electron（LOCAL）与 REST（CLOUD）两条实现同口径 | `types/git.ts:126-130`、`composables/workspace-git-provider.ts:54/:323/:615` |
| 分支信息 | `GitBranchInfo{name, isCurrent, isRemote, upstream, ahead, behind}`；没有「默认分支」标记 | `types/git.ts:106-115` |
| 默认基准分支推断 | 对比视图：目标 = 当前分支；基准 = upstream → `origin/<当前分支>` → 任一远端同名跟踪分支 | `composables/useGitManager.ts:124-135`（`applyCompareDefaults`） |
| 新建 PR / MR | 无入口、无链接构造、无「在托管平台打开」类动作 | `utils/git-graph.ts:151` 仅解析 `Merge pull request #N` 标题 |
| 外链打开 | Electron 经 `open-external`（主进程校验后交系统浏览器）；Web / 安卓走 `openExternalUrl` | `electron/main.cjs:1161-1162/:1710-1718`、`utils/capacitor.ts:19-47` |

## 2. 目标 / 非目标

**目标**

1. **入口**：「变更」视图工具行（拉取 / 推送旁）与「分支」视图当前分支行各加一个「新建合并请求」图标按钮（带 `aria-label` 与 `title`，文案说明「将在浏览器打开托管平台的创建页」）。当前分支没有远端跟踪分支时置灰，悬停说明「请先推送当前分支」。
2. **确认弹窗**：源分支（当前分支，只读）、目标分支（下拉，候选为远端分支，默认值与对比视图同口径）、将打开的地址（只读预览）、「复制分支名」「在浏览器中打开」。`ahead > 0` 时顶部提示「当前分支有 N 个提交尚未推送，页面上的差异可能不完整」，并提供「先推送」（调用既有推送流程）。
3. **链接构造纯函数** `buildMergeRequestUrl(remoteUrl, source, target, override?)`：先把远端地址归一为 `{ host, path }`（支持 `git@host:path.git`、`ssh://git@host[:port]/path.git`、`https://host/path.git`，丢弃用户名密码，保留子分组路径），再按平台套模板。内置只收录格式稳定的平台：GitHub / GitLab / Gitea / Bitbucket（GitHub、Gitea 为 `compare/{target}...{source}` 形态，GitLab 为 `-/merge_requests/new?merge_request[source_branch]=…&merge_request[target_branch]=…`，Bitbucket 为 `pull-requests/new?source=…&dest=…`）。
4. **识别不了的主机**：按钮仍可用。弹窗里可指定平台类型或填自定义模板（占位符 `{host}` `{path}` `{source}` `{target}`），按主机记在浏览器本地；也可以只点「复制分支名」。公网域名（`github.com` / `gitlab.com` / `bitbucket.org`）自动识别，自建实例走这一步。

**非目标**

- 不调托管平台 API 创建 PR / MR，不存平台令牌，不做平台 OAuth。
- 不展示 PR / MR 列表、评审状态、CI 结果。
- 不把 Git 面板能力开放成 Agent 工具；Agent 无法触发本入口。
- 不改 push / pull / switch / commit / stash / compare 任何既有路径；不新增后端端点、迁移、契约。
- 不处理 fork 仓库跨仓库 PR 的源仓库归属（源分支按当前仓库同名分支处理，fork 场景由用户在平台页面调整）。
- 不做 PR 标题 / 描述模板，描述留空由用户在平台填写。
- 不为 Gitee 内置预填格式：未查到官方公开的预填链接格式，不臆造，走自定义模板或「复制分支名」。

## 3. 与已落地 / 已否决方向的边界

| 方向 | 本提案为何不是它 |
|---|---|
| 工作区文件预览与 Git 细节打磨（批次 20 已落地）、分支对比（2026-10-29 方案） | 那些是本地只读视图；本提案是它们之后的出站一步，并沿用对比视图的默认基准口径 |
| Agent 结构化 Git 工具链（批次 8 否决） | 否决的是把面板服务层开放给 Agent；本提案只有用户手动点击，不产生任何 Agent 可调用能力 |
| 任务模板 / Runbook（批次 8 否决） | 不做任何模板资产；自定义链接模板只是本机的一个地址拼法 |
| 任务检查点与工作区回滚（批次 3 否决） | 不涉及任何 Git 写操作与回滚 |

## 4. 方案设计

- **远端解析**：`parseGitRemoteUrl(url)` 纯函数 → `{ host, path } | null`。只接受上述三种形态；`file://`、相对路径、本地裸仓库返回 `null`，此时按钮置灰并说明「当前仓库没有可识别的远端」。远端地址带用户名 / 令牌时在归一化阶段丢弃，不进入链接、弹窗文案与日志。
- **目标分支默认值**：新增 `inferDefaultBaseBranch(branches, current)` 纯函数，口径与 `applyCompareDefaults` 一致并补单测；本期**不改**对比视图现有实现，避免动到已定稿行为。
- **模板**：`MERGE_REQUEST_TEMPLATES` 按 `{ host, path, source, target }` 取值，占位符统一 `encodeURIComponent`（分支名含 `/`、中文时不出错）。主机识别顺序：本地覆盖表 → 公网域名内置表 → 无（只给复制分支名）。
- **打开方式**：只生成 `https://` 地址，统一经 `openExternalUrl` 打开（Electron 走既有带校验的 `open-external`）。
- **回归控制**：不触碰 Git provider、`useGitOperations`、对比视图；两处按钮为纯新增挂载点，其余操作行的既有按钮位置、禁用条件与事件不变。

## 5. 改动面

| 端 | 改动 |
|---|---|
| desktop | 新增 `utils/mergeRequestUrl.ts`（远端解析 + 模板 + 默认基准推断 + 单测）、`components/git/CreateMergeRequestDialog.vue`；`GitManagerPanel.vue` 两处入口按钮；按主机的平台 / 模板覆盖存 localStorage |
| backend-ts / admin / agent-cli | 无 |
| 文档 | `skills/mao-cli/reference/git.md`、`desktop.md` 补入口说明；`changelog/unreleased/` 碎片 |

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 托管平台版本差异，模板地址与实际页面不符 | 弹窗先展示将打开的地址；平台类型与模板可按主机手动指定；落地前对照各平台官方文档逐条核对内置模板 |
| 分支名含 `/`、中文、空格 | 占位符统一 `encodeURIComponent`，单测覆盖 |
| 让人误以为 PR 已创建 | 入口与弹窗文案统一为「新建合并请求」，`title` 写明「将在浏览器打开托管平台的创建页」 |
| LOCAL 与 CLOUD 的远端口径不一致 | 只消费 provider 返回的 `GitRemoteInfo`，前端不另算 |
| 回归 | 不改任何 Git 执行路径与对比视图；纯新增挂载点 |

## 7. 测试要点

1. 远端解析：https / `ssh://` 带端口 / scp 形态 / 带 `.git` / 带用户名令牌 / 子分组路径 / 非法输入。
2. 模板：四类平台各一条；分支名含斜杠与中文；本地覆盖表命中与未命中；未知主机只返回复制分支名。
3. 入口：无远端跟踪分支时置灰且有 `title` 说明；有 upstream 时可点；弹窗默认目标分支与对比视图口径一致。
4. `ahead > 0` 时提示出现，「先推送」走既有推送流程并刷新状态。
5. 回归：`cd desktop && npm run build`；`GitManagerPanel.test.ts` 既有用例全绿。
