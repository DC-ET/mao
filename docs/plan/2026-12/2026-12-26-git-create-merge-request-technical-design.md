# Git 面板「新建合并请求」技术方案

- 日期：2026-12-26（设计）
- 状态：已评审（设计稿，未实施）
- 评审：2026-12-26 可行。需求与方案均可行；评审发现的 8 处问题已修正并合入本文，明细见 §9
- 关联提案：[docs/proposals/2026-12/2026-12-26-git-create-merge-request.md](../../proposals/2026-12/2026-12-26-git-create-merge-request.md)
- 关联代码：
  - `desktop/src/components/git/GitManagerPanel.vue`（状态条 `git-status-actions` :60-86、`useGitManager` 解构 :362-371、`runOperation` :436-438、`syncState` 与两个 `*DisabledReason` :545-560、图标导入 :237）
  - `desktop/src/utils/git-manager.ts`（`sanitizeRemoteUrl` :133-137、`isValidBranchName` :145-151、`GitSyncState` :162-175、三个 `git*DisabledReason` :178-204）
  - `desktop/src/composables/useGitManager.ts`（`applyCompareDefaults` :124-135、`loadBranches` :232-251、`loadRemotes` :308-323、`refreshLoadedViews` :326-334、返回值 :368-403）
  - `desktop/src/types/git.ts`（`GitBranchInfo` :106-115、`GitRemoteInfo` :126-130）
  - `desktop/src/composables/workspace-git-provider.ts`（`getRemotes` :54 / :323 / :615）
  - `desktop/src/utils/capacitor.ts:19-63`（`openExternalUrl`：async，返回 `Promise<boolean>`）、`desktop/src/utils/clipboard.ts:7`（`copyText`：返回 `Promise<boolean>`）、`desktop/src/utils/safe-storage.ts:6/:14`
  - `desktop/src/components/common/DownloadLinkDialog.vue`（弹窗写法范本）
  - 只读参照：`backend-ts/src/file/workspace-git.service.ts:141-146`（远端地址脱敏，只覆盖 `http(s)://`）、`:792-814`（`getRemotes`）、`desktop/electron/gitStatus.cjs:464`（`sanitizeRemoteError`，任意 scheme）、`:1192-1199`、`:1254-1255`、`desktop/electron/main.cjs:1710-1718`（`open-external`）、`desktop/README.md:22-28` 与 `desktop/src/compat/polyfills.ts`（旧内核约束）

## 0. 结论与拟定决策

在 Git 面板状态条的「推送」旁边加一个「新建合并请求」图标按钮，点开一个确认弹窗：确认源分支、选目标分支、看一眼将打开的地址，然后交给系统浏览器。链接由前端纯函数拼出，不调托管平台 API、不存令牌、不改任何 Git 执行路径。认不出的托管平台可以让用户指定平台类型或填一次模板（按主机记在本机），或者只复制分支名。

以下取值随评审一并确认：

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 入口 | 状态条 `git-status-actions` 里、推送按钮之后、刷新之前，**只此一处**；五个视图都可见。图标按钮带 `aria-label="新建合并请求"`，提示文案「新建合并请求（在浏览器打开托管平台的创建页）」。 |
| D2 | 可用条件 | 新增纯函数 `gitMergeRequestDisabledReason(state)`：沿用拉取 / 推送的共用条件（操作进行中、读取中、detached HEAD、无远端、远端状态未确认），额外要求当前分支有**远端跟踪分支**，否则置灰并提示「当前分支未配置远端跟踪分支，请先推送后再新建合并请求」。 |
| D3 | 源分支与远端 | 源分支 = upstream 去掉远端前缀后的分支名（`origin/feature/x` → `feature/x`）；远端 = upstream 的远端名，**只读、不可切换**（理由见 §2.2）。地址取该远端的 `fetchUrl`，为空再用 `pushUrl`。本地分支名与远端分支名不同名时以远端名为准，弹窗里把本地名一并列出。 |
| D4 | 默认目标分支 | 新增纯函数 `inferDefaultTargetBranch`：在同一远端的远端分支里按 `main → master → develop → dev → trunk → development` 取第一个存在的；都没命中则**留空由用户选择**。源分支自己永远不当默认目标。 |
| D5 | 链接构造 | 新增 `utils/mergeRequestUrl.ts`：`parseGitRemoteUrl` 把远端地址归一为 `{ scheme, host, path }`；内置 GitHub / GitLab / Gitea / Bitbucket Cloud 四类模板，公网域名**精确匹配**自动识别；占位符统一 `encodeURIComponent`。**网页协议沿用远端**：远端是 `http://` 或 `https://` 时用同一协议与端口（内网自建实例常走 HTTP），`ssh://` / `git://` / scp 形态用 `https://`；不产出其它协议。 |
| D6 | 识别不了的主机 | 弹窗内可指定平台类型或填自定义模板（占位符 `{host}` `{path}` `{source}` `{target}`，协议由用户写全，只许 `http://` / `https://`），勾选「记住此主机的设置」后按主机存 localStorage；也可以什么都不选，只用「复制分支名」。 |
| D7 | 弹窗 | 新增 `components/git/CreateMergeRequestDialog.vue`，写法对齐 `DownloadLinkDialog.vue`（`el-dialog` + `visible` 属性 + `close` 事件），不加 `append-to-body`（理由见 §4.4）。 |
| D8 | 打开方式 | 统一经 `openExternalUrl`（async，返回 `Promise<boolean>`）：Electron 走既有带校验的 `open-external`，安卓走 `OpenUrl` 插件，Web 走新窗口。返回 `false` 或抛错都提示复制地址。Web 分支在首个 `await` 之前就调用 `window.open`，所以必须在点击回调的第一时间调用。 |
| D9 | 不动的东西 | Git provider、`useGitOperations`、对比视图、分支视图、后端、`@mao/contracts` 全部不改；`useGitManager.ts` 只新增 `remotesLoading` / `remotesError` 两个 ref（现实现把远端读取失败静默置空，弹窗分不清「没有远端」和「读失败」）。没有远端跟踪分支时界面与现状逐像素一致（按钮置灰）。 |
| D10 | 旧内核兼容 | 桌面 Web 要兼容 Chromium 61–63（`desktop/README.md` §「浏览器兼容」）：新代码只用原生 `URL` / `URLSearchParams` / `encodeURIComponent` 与 `compat/polyfills.ts` 已补的 API；正则不用 `\p{…}` 与后行断言。 |

**与提案的差异**（以本方案为准）：

1. **入口由两处改为一处**。提案要在「变更」视图工具行和「分支」视图当前分支行各放一个。状态条上方已有明确约定「同步操作统一收敛到状态条……变更工具栏不再重复放」（`GitManagerPanel.vue:59`），再往变更工具行加按钮与它相悖；状态条五个视图常驻，一个入口已覆盖。
2. **默认目标分支口径修正**。提案写「默认值与对比视图同口径」。对比视图的默认基准是当前分支自己的 upstream（`useGitManager.ts:124-135`，注释 :246-247），拿它当合并请求的目标等于「自己合并进自己」。改为推断主干分支（D4）。对比视图的 `applyCompareDefaults` 本期不改。
3. **文档落点修正**。`skills/mao-cli/reference/git.md` 是「Git 凭证模块」的 CLI 文档；面板说明在 `reference/desktop.md` §「Git 管理器（中央 Tab）」。
4. **远端地址在前端拿到之前已经脱敏**。后端 `CREDENTIAL_URL`（`workspace-git.service.ts:141-146`）与 Electron `sanitizeRemoteError`（`gitStatus.cjs:464`、`:1254-1255`）已把 `user:token@` 换成 `***@`，所以解析函数的输入可能是 `https://***@host/...`。解析按已脱敏形态设计并兼容未脱敏输入（丢弃 userinfo 仅作防御）。
5. **网页协议不再固定 `https://`**。提案写「只生成 https:// 地址」。内网自建实例的远端常是 `http://host:3000/...`，强行换成 https 会得到打不开的地址，而自定义模板又只许 https，无路可走。改为沿用远端协议与端口（D5）。

## 1. 需求背景

### 1.1 现状

| 能力 | 现状 | 证据 |
|---|---|---|
| Git 面板视图 | 变更 / 历史 / 分支 / stash / 对比，子导航分段切换 | `GitManagerPanel.vue:90-101` |
| 同步操作 | 拉取 / 推送 / 刷新收敛在状态条；禁用原因由 `gitPullDisabledReason` / `gitPushDisabledReason` 统一给出 | `GitManagerPanel.vue:59-86`、`:545-560`、`git-manager.ts:178-204` |
| 远端列表 | `GitRemoteInfo{name, fetchUrl, pushUrl}`，Electron 与 REST 两条实现同口径（`fetchUrl` / `pushUrl` 互为兜底）；provider 变化时加载一次，写操作后随 `refreshLoadedViews` 刷新。**读取失败被吞掉：只把列表置空，没有 loading / error 状态** | `types/git.ts:126-130`、`workspace-git-provider.ts:54/:323/:615`、`useGitManager.ts:308-323/:326-334` |
| 分支列表 | `GitBranchInfo{name, isCurrent, isRemote, upstream, ahead, behind, …}`；远端分支名为 `origin/main` 形态；`origin/HEAD` 符号行被跳过；不截断 | `types/git.ts:106-115`、`workspace-git.service.ts:758-766`、`gitStatus.cjs:1192-1199` |
| 对比视图默认值 | 目标 = 当前分支，基准 = 当前分支的 upstream（是「本地 vs 自己的远端」，不是主干） | `useGitManager.ts:124-135` |
| 推送建立跟踪 | Electron 与后端推送都带 `--set-upstream`，所以「先推送」之后当前分支一定有 upstream | `electron/gitOperations.cjs:376`、`git-write-operation.service.ts:213` |
| 分支名校验 | `isValidBranchName` 只放行 `[A-Za-z0-9._/-]`（防命令行 option 注入，前端 / Electron / 后端三份实现对拍）；中文等合法分支名会被拒 | `git-manager.ts:145-151`、`git-manager.branch-name-parity.test.ts` |
| 新建 PR / MR | 无入口、无链接构造 | `desktop/src` 与 `backend-ts/src` 搜索 `merge_requests`、`/compare/`、`pulls/new`、「合并请求」仅命中 `git-graph.ts:151`（合并提交标题解析） |
| Git 视图内的弹窗 | 五个视图都不含弹窗，分支的创建 / 切换是行内交互 | `components/git/` 下 `el-dialog` 零命中、`GitBranchesView.vue:100-109` |
| 既有弹窗范本 | `DownloadLinkDialog.vue`：`el-dialog` + 只读地址输入 + 复制按钮；同容器的 `GitChangeList` 已内联挂载它 | `components/common/DownloadLinkDialog.vue`、`components/task/GitChangeList.vue:128` |
| 外链打开 | `openExternalUrl` 是 async，返回 `Promise<boolean>`。Electron 通道 `open-external` 校验失败会抛错；Web 分支在首个 `await` 之前同步调用 `window.open` | `utils/capacitor.ts:19-63`、`electron/main.cjs:1710-1718` |
| 复制 | `copyText` 返回 `Promise<boolean>` | `utils/clipboard.ts:7` |
| 旧内核 | 桌面 Web 兼容 Chromium 61–63：`@vitejs/plugin-legacy` + `compat/polyfills.ts`，构建期改写 `\p{…}` 正则 | `desktop/README.md:22-28`、`desktop/vite.config.ts` |
| 文档 | 面板说明在 `desktop.md` §「Git 管理器（中央 Tab）」，状态条按钮描述为「依次为拉取 / 推送 / 刷新」 | `reference/desktop.md:389-406` |

### 1.2 为什么是现在

面板把「提交 → 拉取 → 推送」做完了，流程在推送之后断开：用户要自己复制分支名、打开托管平台、手填源 / 目标分支。拼这条链接所需的数据（远端地址、upstream、远端分支列表、三端外链打开）都已经在前端，缺的只是一个入口和一条纯函数。

## 2. 需求描述

### 2.1 要做的

| # | 内容 |
|---|---|
| P1 | `utils/mergeRequestUrl.ts`：远端地址解析、四类平台模板、分支名的 URL 安全校验、按主机的覆盖存取与模板校验 |
| P2 | `utils/git-manager.ts`：`gitMergeRequestDisabledReason`、`splitUpstream`、`inferDefaultTargetBranch` |
| P3 | `useGitManager.ts`：新增 `remotesLoading` / `remotesError`，`loadRemotes` 失败时写入错误而不是只置空列表 |
| P4 | `GitManagerPanel.vue`：状态条新增一个按钮；打开弹窗时触发 `loadBranches()` 与 `loadRemotes()`；解构补 `loadRemotes` 与两个新 ref（`loadBranches` 已解构） |
| P5 | `components/git/CreateMergeRequestDialog.vue`：远端（只读）、源分支、目标分支、地址预览、未推送提示与「先推送」、平台 / 模板覆盖、「复制分支名」「在浏览器中打开」 |
| P6 | 测试：纯函数、弹窗、`useGitManager`、面板入口四处用例 |
| P7 | 文档：`reference/desktop.md` §「Git 管理器（中央 Tab）」与变更碎片 |

### 2.2 明确不做

- 不调托管平台 API 创建 PR / MR；不存平台令牌；不做 OAuth。
- 不展示 PR / MR 列表、评审状态、CI 结果；不解析已有 PR 链接。
- 不把本能力开放为 Agent 工具；Agent 无法触发入口。
- 不改 push / pull / switch / commit / stash / compare 任何既有路径；不新增后端端点、迁移、契约；admin 与 mao-agent 无改动。
- 不处理 fork 仓库跨仓库 PR 的源仓库归属（源分支按当前仓库同名分支处理，fork 场景由用户在平台页面调整）。
- 不提供远端切换。远端固定取 upstream 的远端名：换一个远端后，源分支未必存在于那个仓库，拼出来的地址会指向一个不存在的分支；fork 场景（`origin` 是 fork、`upstream` 是上游）本就属于上一条的跨仓库 PR。
- 不做 PR 标题 / 描述模板与预填（`?title=` / `?body=` 一概不加），描述留空由用户在平台填写。
- 不为 Gitee、Bitbucket Server / Data Center、Azure DevOps 内置预填格式：未查到官方公开的预填链接格式或路径形态不同（Azure DevOps 远端路径多一段 `v3/`），走自定义模板或「复制分支名」。Bitbucket 只内置 Cloud（`bitbucket.org`）。
- 不预填指派人、标签、里程碑、是否删除源分支。
- 不改动对比视图的默认预选（`applyCompareDefaults`）。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| 当前分支有 upstream、远端状态已确认 | 「推送」右侧出现「新建合并请求」按钮，可点击 |
| 当前分支没有 upstream | 按钮置灰，悬停提示「当前分支未配置远端跟踪分支，请先推送后再新建合并请求」 |
| Git 操作进行中 / 读取中 / detached HEAD / 无远端 / 远端状态未确认 | 按钮置灰，提示与拉取 / 推送同口径 |
| 打开弹窗（远端 `git@github.com:org/repo.git`，当前 `feature/login` 跟踪 `origin/feature/login`，远端有 `origin/main`） | 源分支 `feature/login`、目标默认 `main`、预览 `https://github.com/org/repo/compare/main...feature%2Flogin?expand=1` |
| 远端为 `ssh://git@gitlab.corp.local:2222/group/repo.git` | SSH 端口不进入地址，预览 `https://gitlab.corp.local/group/repo/-/merge_requests/new?...`（主机未内置，需先指定 GitLab） |
| 远端为 `http://gitea.corp.local:3000/team/repo.git` | 预览地址以 `http://gitea.corp.local:3000/` 开头（沿用远端协议与端口） |
| 源 / 目标分支含 `/` 或中文 | 地址里对应部分已做 URL 编码；弹窗显示原始分支名 |
| 手动输入的目标分支含空白、控制字符、`..` 或首尾 `/` | 校验不通过并说明原因，「在浏览器中打开」禁用 |
| 本地领先远端 N 个提交 | 弹窗顶部提示「当前分支有 N 个提交尚未推送，页面上的差异可能不完整」并提供「先推送」；推送进行中「先推送」禁用；推送并刷新后提示消失 |
| 自建 GitLab（`https://***@git.corp.local/team/repo.git`） | 提示「未识别该托管平台」，可指定「GitLab」或填模板；勾选记住后下次直接给出地址 |
| 远端列表读取中 / 读取失败 | 显示「读取远端列表中…」/ 失败原因 +「重试」；不显示「当前仓库没有可识别的远端地址」 |
| 点击「在浏览器中打开」 | 系统浏览器打开预览地址；弹窗不自动关闭 |
| 打开被拦截或外链通道报错 | 提示「无法自动打开浏览器，请复制地址后手动打开」并全选地址；不抛未处理异常 |
| 点击「复制分支名」 | 剪贴板为源分支名，toast「分支名已复制」；复制失败时 toast 提示失败 |
| 目标为空或与源分支相同 | 「在浏览器中打开」禁用并说明原因 |
| 远端地址是本地路径 / `file://` | 弹窗显示「当前仓库没有可识别的远端地址」，只提供「复制分支名」 |
| 多仓库工作区切换仓库 | 按钮、弹窗数据随所选仓库变化 |
| 回归 | 拉取 / 推送 / 刷新按钮位置、禁用条件、事件不变；对比视图默认预选不变；历史视图 refs 着色不变；`cd desktop && npm run test:unit && npm run build` 通过 |

## 3. 技术选型

- **纯函数 + 薄弹窗**：地址拼装与分支推断全部是无状态纯函数，输入只有 provider 已经下发的 `GitRemoteInfo` / `GitBranchInfo` / 仓库状态；弹窗只负责收集选择与展示。便于穷举测试，也让 LOCAL 与 CLOUD 天然同口径（前端不另算）。
- **网页协议沿用远端、复用既有外链通道**：远端是 `http(s)://` 时沿用其协议与端口，其余形态用 `https://`；不新增打开方式，Electron 主进程的 `open-external` 本就只放行 http / https。
- **主机与路径白名单校验后再拼模板**：`host`、`path` 只允许受限字符集，分支名走 `encodeURIComponent`，结果再过一遍 `new URL()` 且协议必须是 `http:` 或 `https:`。不把任何用户输入直接拼进地址。
- **分支名按 URL 安全口径校验**：这里的分支名不进任何命令行，编码后只放进地址。套用 `isValidBranchName` 会把中文等合法分支名挡成「无法构造地址」，所以只拦会破坏地址结构的形态（空白、控制字符、`..`、首尾 `/`）。
- **默认值用显式列表而不是猜**：仓库列表里没有「默认分支」标记，`origin/HEAD` 也被列表跳过；按主干候选名取第一个存在的，取不到就留空，避免把合并请求默认指向一个不相干的分支。
- **覆盖表存 localStorage、按主机隔离**：自建实例的模板只对本机本浏览器生效，不进入账号数据，也不需要后端。
- **旧内核可用**：Chromium 61–63 的约束见 D10；弹窗只用 `el-dialog` / `el-select` / `el-input` 与原生按钮。

## 4. 详细设计

### 4.1 `desktop/src/utils/mergeRequestUrl.ts`（新增）

#### 4.1.1 远端地址解析

```ts
export interface ParsedGitRemote { scheme: 'http' | 'https'; host: string; path: string }

/** 远端地址 → { scheme, host, path }；不是可识别的网络远端时返回 null。 */
export function parseGitRemoteUrl(url: string | null | undefined): ParsedGitRemote | null
```

规则：

1. 去首尾空白；空串返回 `null`。
2. 带 scheme（`https://`、`http://`、`ssh://`、`git://`）时用 `URL` 解析：其它 scheme（含 `file:`）返回 `null`。丢弃用户信息（兼容已脱敏的 `***@` 与漏网的 `user:token@`）。`http` / `https` 保留非默认端口（自建 Gitea 常用 3000）并记下 scheme；`ssh` / `git` 丢弃端口、scheme 记为 `https`（那是 SSH 端口，不是网页端口）。不读非特殊 scheme 的 `URL.port`（新旧内核返回不一致），按 scheme 决定是否取端口。
3. 不带 scheme 时按 scp 形态 `git@host:owner/repo.git` 解析（`^(?:[^@/:]+@)?([^:/@]+):(.+)$`），scheme 记为 `https`。
4. 路径去掉开头的 `/`、结尾的 `/` 与 `.git`，按 `/` 切段；至少两段，每段只允许 `[A-Za-z0-9._-]` 且不能是 `.` / `..`。主机转小写，只允许 `[a-z0-9.-]`（可带 `:端口`），单字母主机视为盘符。
5. 任一步不满足即返回 `null`。

| 输入 | 结果 |
|---|---|
| `git@github.com:org/repo.git` | `{ scheme: 'https', host: 'github.com', path: 'org/repo' }` |
| `ssh://git@gitlab.corp.local:2222/group/sub/repo.git` | `{ scheme: 'https', host: 'gitlab.corp.local', path: 'group/sub/repo' }` |
| `https://github.com/org/repo` | `{ scheme: 'https', host: 'github.com', path: 'org/repo' }` |
| `https://***@git.corp.local/team/repo.git`（已脱敏） | `{ scheme: 'https', host: 'git.corp.local', path: 'team/repo' }` |
| `http://gitea.corp.local:3000/team/repo.git` | `{ scheme: 'http', host: 'gitea.corp.local:3000', path: 'team/repo' }` |
| `file:///srv/git/repo.git` | `null` |
| `C:/work/repo`、`/srv/git/repo.git`、`D:\work\repo`、`git@host:org/../repo.git` | `null` |

#### 4.1.2 平台模板与链接构造

```ts
export type MergeRequestHostKind = 'github' | 'gitlab' | 'gitea' | 'bitbucket'
export type MergeRequestHostOverride = { kind: MergeRequestHostKind } | { template: string }

/** 仅这几个公网域名内置，按 host 精确匹配；自建实例一律走覆盖表。 */
export function detectMergeRequestKind(host: string): MergeRequestHostKind | null

/** 返回 http / https 地址；远端不可识别、分支非法或主机既不内置也无覆盖时返回 null。 */
export function buildMergeRequestUrl(input: {
  remoteUrl: string
  source: string
  target: string
  override?: MergeRequestHostOverride | null
}): string | null
```

| 平台 | 内置域名 | 模板 |
|---|---|---|
| GitHub | `github.com` | `{scheme}://{host}/{path}/compare/{target}...{source}?expand=1` |
| Gitea | —（`gitea.com` 是否内置见 §8） | `{scheme}://{host}/{path}/compare/{target}...{source}` |
| GitLab | `gitlab.com` | `{scheme}://{host}/{path}/-/merge_requests/new?merge_request[source_branch]={source}&merge_request[target_branch]={target}` |
| Bitbucket Cloud | `bitbucket.org` | `{scheme}://{host}/{path}/pull-requests/new?source={source}&dest={target}` |

- `{scheme}`、`{host}`、`{path}` 取 4.1.1 校验后的值；`{source}`、`{target}` 取 `encodeURIComponent` 后的值，`encodeURIComponent` 抛错（孤立代理项）按非法处理。查询串用 `URL.searchParams.set` 生成，不手拼。
- 内置域名做精确匹配，不做后缀匹配：`github.com.evil.example` 不算 GitHub。
- 生成后 `new URL(result)` 再校验一次，协议不是 `http:` / `https:` 则返回 `null`（防御）。
- 源 / 目标分支先过 `isUrlSafeRefName`，不合法直接返回 `null`。

```ts
/**
 * 分支名的 URL 安全口径：非空、长度 ≤ 200、不含空白与控制字符、无 `..` / `//` / 首尾 `/`、
 * 没有 `.` 段。有意比 isValidBranchName 宽——分支名只进地址不进命令行，
 * 中文、`#` 等合法分支名交给 encodeURIComponent 兜住。
 */
export function isUrlSafeRefName(name: string): boolean
```

#### 4.1.3 按主机的覆盖

```ts
const OVERRIDE_KEY = 'aw-git-mr-host-overrides'

export function loadMergeRequestOverrides(storage?: StorageLike): Record<string, MergeRequestHostOverride>
export function saveMergeRequestOverride(host: string, override: MergeRequestHostOverride, storage?: StorageLike): void
export function clearMergeRequestOverride(host: string, storage?: StorageLike): void
/** 返回空串表示模板合法。 */
export function validateMergeRequestTemplate(template: string): string
```

- 存储（`localStorage`）通过参数注入，默认取 `window.localStorage`；写入走 `safeSetItem`，清除走 `safeRemoveItem`；读取失败或 JSON 损坏一律按空表处理并清掉坏值。
- 模板校验：必须以 `http://` 或 `https://` 开头、不含空白；至少包含 `{source}` 与 `{target}`；除 `{host}` `{path}` `{source}` `{target}` 之外的占位符视为非法。自定义模板没有 `{scheme}`，协议由用户写全。
- 查找顺序：覆盖表（按 host，含端口的主机与不带端口的同一主机不互相覆盖）→ 内置域名 → 无。

### 4.2 `desktop/src/utils/git-manager.ts`（新增三个纯函数）

```ts
/** 新建合并请求：共用条件之外还需远端跟踪分支（没有它就没有可对比的源分支）。 */
export function gitMergeRequestDisabledReason(state: GitSyncState): string {
  const common = gitSyncDisabledReason(state)
  if (common) return common
  if (!splitUpstream(state.upstream)) return '当前分支未配置远端跟踪分支，请先推送后再新建合并请求'
  return ''
}

/**
 * `origin/feature/x` → { remote: 'origin', branch: 'feature/x' }。
 * 没有 `/`（跟踪本地分支等）或分支段为 `HEAD`（跟踪 `origin/HEAD`）返回 null。
 */
export function splitUpstream(upstream: string | null | undefined): { remote: string; branch: string } | null

/**
 * 新建合并请求的默认目标分支。入参是同一远端的远端分支名（已去掉远端前缀）。
 * main → master → develop → dev → trunk → development 取第一个存在的；都没有返回空串。
 */
export function inferDefaultTargetBranch(remoteBranches: readonly string[], source: string): string
```

- 紧跟 `gitPushDisabledReason`（:198-204）之后放置，风格与注释口径一致。
- `inferDefaultTargetBranch` 先剔除源分支自己；候选全部未命中时返回 `''`，由弹窗把目标下拉置为「请选择」。

### 4.3 状态条入口（`GitManagerPanel.vue`）与远端状态（`useGitManager.ts`）

**`useGitManager.ts`**：远端列表补齐可观测状态，其余加载逻辑、竞态序号、`refreshLoadedViews` 口径不变。

```ts
const remotesLoading = ref(false)
const remotesError = ref('')

async function loadRemotes(force = false) {
  if (remotesLoaded.value && !force) return
  const p = provider.value
  if (!p) return
  const seq = ++remotesSeq
  remotesLoading.value = true
  remotesError.value = ''
  try {
    const list = await p.getRemotes()
    if (seq !== remotesSeq) return
    remotes.value = list
    remotesLoaded.value = true
  } catch (e: any) {
    if (seq !== remotesSeq) return
    // 历史视图的 refs 着色仍按「为空」降级，不受影响
    remotes.value = []
    remotesError.value = e?.message || '读取远端列表失败'
  } finally {
    if (seq === remotesSeq) remotesLoading.value = false
  }
}
```

`resetAll()` 里同步重置这两个值，返回值里一并导出。

**`GitManagerPanel.vue`**：

- 解构（:362-371）补 `loadRemotes`、`remotesLoading`、`remotesError`。
- 新增：

```ts
const mergeRequestDisabledReason = computed(() => gitMergeRequestDisabledReason(syncState.value))
const showMergeRequestDialog = ref(false)

/** 打开前补齐弹窗要用的两份懒加载数据；两者内部吞错，不必 catch。 */
function openMergeRequestDialog() {
  if (mergeRequestDisabledReason.value) return
  void loadBranches()
  void loadRemotes()
  showMergeRequestDialog.value = true
}
```

- 模板：在推送按钮所在的 `<el-tooltip>`（:69-75）之后、同一 `<template v-if="gitStatus?.isGit">` 内追加同构的一段：

```vue
<el-tooltip :content="mergeRequestDisabledReason || '新建合并请求（在浏览器打开托管平台的创建页）'" placement="top" :show-after="300">
  <span>
    <button
      class="git-status-btn"
      :disabled="!!mergeRequestDisabledReason"
      aria-label="新建合并请求"
      @click="openMergeRequestDialog"
    >
      <el-icon :size="14"><Share /></el-icon>
    </button>
  </span>
</el-tooltip>
```

- 图标从 `@element-plus/icons-vue` 直接导入（与 :237 同一方式），在 `Share` / `Position` 中实现时取一个与现有图标不混淆的。
- `.git-remote-badge` 的注释写的是「状态条右侧有三个图标按钮」（:832），改按钮时顺手改成四个。
- 模板末尾挂载弹窗：

```vue
<CreateMergeRequestDialog
  :visible="showMergeRequestDialog"
  :current-branch="gitStatus?.branch"
  :upstream="gitStatus?.upstream"
  :ahead-count="gitStatus?.aheadCount"
  :push-disabled-reason="pushDisabledReason"
  :branches="branches"
  :branches-loading="branchesLoading"
  :branches-error="branchesError"
  :remotes="remotes"
  :remotes-loading="remotesLoading"
  :remotes-error="remotesError"
  @close="showMergeRequestDialog = false"
  @push="runOperation('push')"
  @retry-branches="loadBranches"
  @retry-remotes="loadRemotes(true)"
/>
```

- `remotes` / `branches` / `gitStatus` 都跟随当前选中的仓库（provider 绑定，多仓库见 :320-346 的 `selectedRepoPath`），弹窗无需自己处理仓库切换。
- 既有按钮的模板、事件、禁用条件一行不动。

### 4.4 弹窗 `desktop/src/components/git/CreateMergeRequestDialog.vue`（新增）

写法对齐 `DownloadLinkDialog.vue`：`el-dialog`、`:model-value="visible"`、`:close-on-click-modal="false"`、`@close` 发 `close`；宽度 `min(520px, calc(100vw - 32px))`。

不加 `append-to-body`：`CenterTabContainer.vue:219` 只有 `overflow: hidden`，没有 transform / contain，fixed 遮罩不会被裁；同容器里的 `GitChangeList` 已内联挂 `DownloadLinkDialog`。内联渲染还让弹窗随 KeepAlive 停用一起隐藏；若日后改成 `append-to-body`，须在 `onDeactivated` 里关闭它。

内容自上而下：

1. **未推送提示**（仅 `aheadCount > 0`）：「当前分支有 N 个提交尚未推送，页面上的差异可能不完整」+「先推送」→ 发 `push`（父组件走既有 `runOperation('push')` 并刷新；弹窗保持打开，刷新后 `aheadCount` 归零则提示消失）。「先推送」的禁用原因直接用父组件传入的 `pushDisabledReason`（与状态条推送按钮同口径：`Git 操作进行中`、`正在读取 Git 状态` 等），非空时禁用并把原因放进 `title`。`run()` 不可重入，操作在途时不响应点击。
2. **远端**：只读，显示 upstream 的远端名。`remotesLoading` 时显示「读取远端列表中…」；`remotesError` 显示原因与「重试」→ 发 `retryRemotes`；加载完成但列表里没有该远端时显示「未找到远端 xxx 的地址」，只提供「复制分支名」。
3. **源分支**：只读。显示远端分支名；与本地分支名不同名时附「本地：xxx」；右侧「复制分支名」→ `await copyText(source)`，成功 toast「分支名已复制」，失败 toast「复制失败，请手动选择复制」。
4. **目标分支**：下拉，候选为该远端的远端分支去掉前缀（`branches` 中 `isRemote` 且以 `${remote}/` 开头）；默认 `inferDefaultTargetBranch`。提供「手动输入」切换到文本框（trim 后校验 `isUrlSafeRefName`），用于远端分支列表里没有目标分支的情况。`branchesLoading` 显示「读取分支列表中…」；`branchesError` 显示原因与「重试」→ 发 `retryBranches`。
5. **地址**：可解析时显示只读地址输入（点击全选）；不可解析时显示原因——「当前仓库没有可识别的远端地址」或「未识别该托管平台」。远端列表加载中或读取失败时不在这里下结论，等第 2 项的状态。
6. **托管平台**（仅未识别时展开）：单选「GitHub / GitLab / Gitea / Bitbucket / 自定义模板」+ 模板文本框（附占位符说明与一个 GitLab 示例）+ 实时校验文案；勾选「记住此主机的设置」（默认勾选）。已记住时显示「已按本机设置识别为 GitLab · 清除」。
7. **底部**：「关闭」；「在浏览器中打开」（主按钮，`url` 为空时禁用并说明原因）。

打开动作：

```ts
async function openInBrowser() {
  if (!url.value) return
  let ok = false
  try {
    ok = await openExternalUrl(url.value)
  } catch {
    ok = false
  }
  if (!ok) {
    ElMessage.warning('无法自动打开浏览器，请复制地址后手动打开')
    selectUrl()
  }
}
```

- `openExternalUrl` 的 Web 分支在首个 `await` 之前就调用 `window.open`。`url` 是现成的计算值，点击回调里必须第一时间调用它，前面不能 `await` 别的东西，否则会被浏览器拦截。
- Electron 通道对非 http / https 的地址抛错，这里按失败处理（构造阶段已保证不会出现，仅防御）。
- 弹窗不自动关闭，用户可能还要复制分支名。

状态复位：`watch(() => props.visible, …)` 变为 `true` 时按当前 props 重算默认值；`upstream` 变化（切仓库）时重算远端与源分支；目标分支候选变化时重算默认值。

### 4.5 测试

| 文件 | 覆盖 |
|---|---|
| `utils/mergeRequestUrl.test.ts`（新增） | 解析全表（4.1.1）与非法输入（含 Windows 盘符、`file://`、`.` / `..` 段）；四类模板各一条；远端为 `http://` 时沿用协议与端口；分支名含 `/`、中文、`#`；`isUrlSafeRefName` 拒绝空白 / 控制字符 / `..` / 首尾 `/`；主机精确匹配（`github.com.evil.example` 不命中）；覆盖表优先于内置、清除后回落；模板校验的每条规则；存储损坏按空表处理 |
| `utils/git-manager.test.ts`（追加） | `gitMergeRequestDisabledReason` 逐条件；`splitUpstream`（正常 / 无斜杠 / 首尾斜杠 / `origin/HEAD` / 空）；`inferDefaultTargetBranch`（main 优先于 master、只有 master、候选全无返回空、源分支是 main 时不选自己） |
| `composables/useGitManager.test.ts`（追加） | `loadRemotes` 失败写入 `remotesError` 且列表为空；成功后清空错误；加载中 `remotesLoading` 为真；`resetAll` 重置两个新值 |
| `components/git/CreateMergeRequestDialog.test.ts`（新增） | §2.3 的弹窗各场景；`openExternalUrl`（resolve true / resolve false / reject）、`copyText`、`ElMessage` 均 mock 后断言调用参数；`ElDialog` 桩渲染默认与 `footer` 插槽（桩法参照 `components/task/GitChangeList.discard.test.ts:10-14`） |
| `components/git/GitManagerPanel.test.ts`（追加） | 把弹窗 mock 成记录 `visible` 的桩（与既有子视图桩同一写法），`useGitManager` 的 mock 补两个新 ref：有 upstream 可点并打开；无 upstream 置灰且 tooltip 文案正确；点击后 `loadBranches` / `loadRemotes` 被调用一次；既有拉取 / 推送 / 刷新断言不变 |

### 4.6 文档与变更碎片

- `skills/mao-cli/reference/desktop.md` §「Git 管理器（中央 Tab）」（:406）：状态条按钮顺序改为「拉取 / 推送 / 新建合并请求 / 刷新」；在视图列表之后补一段「新建合并请求」——可用条件、弹窗内容、默认目标分支规则、四类内置平台与自建实例的模板写法、不创建 PR 只打开页面。
- `changelog/unreleased/2026-12-26-git-create-merge-request.md`：一节 `### 前端（桌面 / Web / 安卓）`。

## 5. 实现步骤

1. 纯函数（约 0.3 人日）：`mergeRequestUrl.ts` 与 `git-manager.ts` 三个函数 + 对应单测。
2. 弹窗（约 0.5 人日）：`CreateMergeRequestDialog.vue` + 组件测试。
3. 入口与远端状态（约 0.3 人日）：`useGitManager.ts` 两个 ref + 测试；`GitManagerPanel.vue` 按钮、挂载、两个懒加载调用 + 面板测试追加。
4. 验证与文档（约 0.3 人日）：按 §2.3 在 GitHub / GitLab / 自建 Gitea 各走一遍；`cd desktop && npm run test:unit && npm run build`；文档与变更碎片。

## 6. 落地清单

### 6.1 代码文件

| 文件 | 改动 |
|---|---|
| `desktop/src/utils/mergeRequestUrl.ts` | 新增（解析、模板、URL 安全分支名校验、覆盖存取、模板校验） |
| `desktop/src/utils/mergeRequestUrl.test.ts` | 新增 |
| `desktop/src/utils/git-manager.ts` | 新增三个纯函数 |
| `desktop/src/utils/git-manager.test.ts` | 追加用例 |
| `desktop/src/composables/useGitManager.ts` | 新增 `remotesLoading` / `remotesError`，`loadRemotes` 失败时写入错误 |
| `desktop/src/composables/useGitManager.test.ts` | 追加用例 |
| `desktop/src/components/git/CreateMergeRequestDialog.vue` | 新增 |
| `desktop/src/components/git/CreateMergeRequestDialog.test.ts` | 新增 |
| `desktop/src/components/git/GitManagerPanel.vue` | 状态条一个按钮、弹窗挂载、两个懒加载调用、解构三项、一处 CSS 注释 |
| `desktop/src/components/git/GitManagerPanel.test.ts` | 追加入口用例与弹窗桩 |

### 6.2 文档与发布

见 §4.6。纯前端改动，随 desktop 部署生效（Web / Electron / 安卓同源），不需要发新安装包。

### 6.3 明确不动的文件与行为（回归护栏）

- `desktop/src/composables/workspace-git-provider.ts`、`useGitOperations.ts`、后端 `workspace-git.service.ts` / `git-write-operation.service.ts`：不改。
- `useGitManager.ts`：除 §4.3 列出的两个 ref 与 `loadRemotes` 的三处赋值外不改；`branches` / stash / 历史 / 对比的加载逻辑与竞态序号不变。
- `components/git/GitCompareView.vue`、`GitBranchesView.vue`、`GitHistoryView.vue`、`GitStashView.vue`、侧边栏 `GitChangeList`：不改。
- 拉取 / 推送 / 刷新按钮的位置、顺序、禁用条件与事件不变。
- `electron/main.cjs` 的 `open-external` 校验不变。

### 6.4 完成定义

- §2.3 全部场景通过；§4.5 的用例全绿；`cd desktop && npm run test:unit && npm run build` 通过。
- §8 的核对项逐条勾掉；在至少一个内置平台与一个自建实例上实测「打开的页面已预填源 / 目标分支」。

## 7. 风险与回退

| 风险 | 对策 |
|---|---|
| 托管平台改版或版本差异导致地址不符 | 弹窗先展示将打开的地址；平台类型与模板可按主机手动指定并清除；内置模板的格式在落地前对照各平台官方文档逐条核对（§8） |
| 分支名含 `/` 时路径编码不被某平台接受 | GitHub 已实测 `%2F` 与原始斜杠都可接受（§8）；其余平台落地时验证。编码集中在一处（`{source}` / `{target}` 的取值函数），必要时可对路径段改用「只编码非安全字符」的变体，不改调用方 |
| 内网 HTTP 自建实例仍打不开 | 沿用远端协议与端口；协议或端口对不上时用自定义模板 |
| 远端列表读取失败 | 显式错误态 + 重试，不再显示成「没有可识别的远端地址」 |
| 旧内核（Chromium 61–63）下新代码报错 | 只用原生 `URL` / `URLSearchParams` 与 polyfill 清单内的 API；回归时在 legacy chunk 下打开一次弹窗 |
| 默认目标分支猜错 | 只在命中主干候选名时给默认值，否则留空必选；地址预览始终显示完整目标分支 |
| 让人误以为 PR 已创建 | 入口与弹窗统一用「新建合并请求」，提示写明「在浏览器打开托管平台的创建页」；不显示「已创建」类文案 |
| 自定义模板被用来打开非预期站点 | 模板强制 `http://` / `https://` 开头、无空白、占位符白名单；只存本机 localStorage；清除入口与设置入口同处 |
| 远端地址里残留凭证 | 到达前端前已脱敏；解析丢弃 userinfo（后端脱敏只覆盖 `http(s)://`，`ssh://user:token@` 形态靠这一步）；弹窗只展示主机、路径与生成的地址，不回显原始远端地址 |
| 回退 | 全部为新增代码与一处模板挂载。回退后状态条恢复三个按钮，无数据迁移、无后端依赖；localStorage 里的覆盖表无副作用 |

## 8. 实现前需核对的事项

以下结论来自各平台在 `git push` 输出里打印的「创建合并请求」地址与社区惯例，并非官方承诺的稳定接口，落地第一步先核对：

1. **四类内置模板**：对照 GitHub（`compare/{base}...{head}?expand=1`）、GitLab（`merge_request[source_branch]` / `[target_branch]`）、Gitea（`compare/{base}...{head}`）、Bitbucket Cloud（`pull-requests/new?source=&dest=`）的官方文档与实际页面逐条确认。
2. **分支名含 `/` 时的编码**：GitHub 已于 2026-12-26 匿名实测——`compare/main...release%2F1.99?expand=1` 与原始斜杠形态均返回 200、伪造分支返回 404，可定稿。Gitea（gitea.com、codeberg.org）、GitLab、Bitbucket、Gitee 的匿名探测都被登录墙或 404 挡住，无法下结论，落地时登录实测。
3. **`gitea.com` 是否纳入内置域名**：它是公网 Gitea 实例，核对后可加入 `detectMergeRequestKind`。
4. **Bitbucket 仓库路径**：其 `{path}` 为 `workspace/repo_slug` 两段，校验规则天然兼容，需实测带子分组的地址不会被误判。

## 9. 评审记录（2026-12-26）

**结论**：需求可行——只是拼一条托管平台的创建页链接，所需数据（远端地址、upstream、远端分支列表、三端外链打开）前端都已具备，不触碰 Git 执行路径与后端；方案可行。评审发现并修正的问题如下，均已合入上文：

| # | 问题 | 证据 | 修正 |
|---|---|---|---|
| 1 | 方案自相矛盾：§4.1.2 用 `isValidBranchName` 拦分支名，验收却要求「目标分支含中文」可编码。`isValidBranchName` 只放行 `[A-Za-z0-9._/-]`；「空格」则根本不是合法分支名 | `git-manager.ts:145-151` | 改为 URL 安全口径 `isUrlSafeRefName`（§4.1.2、§3）；验收拆成「`/`、中文可编码」与「空白、控制字符拒绝」 |
| 2 | `openExternalUrl` 是 async，返回 `Promise<boolean>`；Electron 通道校验失败会 reject。方案按同步布尔使用且只处理 `false` | `capacitor.ts:19`、`main.cjs:1710-1718` | §4.4 改为 `await` + try / catch，两种失败都提示复制地址；明确须在点击回调里第一时间调用（D8） |
| 3 | 远端为 `http://` 的自建实例被强制成 `https://`，方案自己的示例 `http://gitea.corp.local:3000` 会得到打不开的地址；自定义模板又只许 `https://`，无路可走 | §4.1.1 示例表 | 解析结果带 `scheme`，沿用远端协议与端口；模板校验放开 `http://`（D5、§4.1.3） |
| 4 | 远端列表读取失败被吞掉、没有 loading / error 状态；弹窗的「退回 origin，再退回第一项」把未加载、读失败、为空混成「没有可识别的远端地址」 | `useGitManager.ts:308-323` | `useGitManager` 新增 `remotesLoading` / `remotesError`，弹窗给出加载中与失败重试（§4.3、§4.4） |
| 5 | 弹窗允许切换远端，但源分支固定取 upstream 的分支名：换远端后地址指向一个未必有该分支的仓库 | 原 §4.4 第 2 条 | 远端改为只读，切换列入不做（D3、§2.2） |
| 6 | 「先推送」没有定义进行中状态；`run()` 不可重入，操作在途时点击静默返回 | `useGitOperations.ts:57` | 透传 `pushDisabledReason`，与状态条推送按钮同口径禁用（§4.4） |
| 7 | 缺旧内核约束：桌面 Web 当天刚合入 Chromium 61–63 兼容 | 提交 `2e5bfbe8`、`desktop/README.md:22-28` | 新增 D10、§3 一条选型与一条风险 |
| 8 | 零散缺口：路径段放行 `.` / `..`；`origin/HEAD` 会被当成源分支；行号偏差；「解构增加 `loadBranches`」有误（已解构）；`copyText` 未 await | — | §4.1.1 规则 4、§4.2 `splitUpstream`、关联代码行号、§4.3、§4.4 第 3 条 |

**核实过、无需修改的断言**：推送会建立 upstream（`--set-upstream`），置灰提示「请先推送」成立；`gitSyncDisabledReason` 与 `GitSyncState.upstream` 存在，新函数可直接复用；远端地址到达前端前已脱敏（后端只覆盖 `http(s)://`，Electron 任意 scheme）；分支列表不截断；localStorage 键名沿用 `aw-` 前缀；Web 端 `window.open` 在点击调用栈内同步执行，不会被拦截。
