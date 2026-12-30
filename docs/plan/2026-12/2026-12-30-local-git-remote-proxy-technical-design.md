# LOCAL 会话远程 Git 能力技术方案（浏览器 / 非执行端查看与操作本地 Git）

- 状态：已实施（2026-12-30）
- 日期：2026-12-30
- 关联方案：
  - [2026-11-17-local-file-tree-remote-proxy-technical-design.md](../2026-11/2026-11-17-local-file-tree-remote-proxy-technical-design.md)（`file_op_request / file_op_result` 通道、能力分层投递、`sendToFileCapableDevice`）
  - [2026-12-28-local-workspace-file-write-technical-design.md](2026-12-28-local-workspace-file-write-technical-design.md)（同一通道上的写 op / 能力位 / 服务端分流 / 活动记录先例）
  - [2026-12-29-local-attachment-browser-relay-technical-design.md](2026-12-29-local-attachment-browser-relay-technical-design.md)（同一通道上的 `attachment_upload` 先例）
  - [2026-12-26-git-create-merge-request-technical-design.md](2026-12-26-git-create-merge-request-technical-design.md)
- 本方案定位：让 **LOCAL 会话的右侧边栏 Git Tab、工作区 Git 摘要行、Git 管理器 Tab** 在 **浏览器 / 安卓 / 非执行端的桌面客户端** 上也能用。Git 命令仍在用户设备上执行（与现在执行端 Electron 直连 IPC 一致），只是把调用链从「发起端直接 IPC」扩成「服务端按 `executionMode` 分流，经既有 `file_op_request / file_op_result` WS 通道定向委托给会话绑定的执行端设备」。

## 评审结论（2026-12-30）

**结论：需求与方案均可行**。传输复用 `file_op_request / file_op_result`、设备端复用既有 preload git 桥、服务端按 `executionMode` 分流三条主线与 2026-11-17 / 12-28 / 12-29 的既有演进方式一致；设备端 git 实现（`gitStatus.cjs` / `gitOperations.cjs` / preload 22 个 git 桥）与 CLOUD DTO 同形且已在直连 IPC 验证，改动面可控。

评审中在正文就修正/补充了以下不完善点（按重要度排序）：

1. **CLI 执行端文案会判错（§4.3.3）**：现行 `agent-cli` 已声明 `FILE_OP_CAPABILITIES = ['file_op', 'file_op_write', 'attachment_upload']`，走通用「未声明能力才算 `cliOnly`」规则会判成 `noCapable`（提示升级桌面客户端），而不是「由终端 CLI 执行」文案。改为 `git_op` 专属判定：有 electron 连接（旧壳）→ `noCapable`；无 electron 仅 CLI 连接 → `cliOnly`。
2. **写操作结果会被 `{error}` 规则误转成失败帧（§4.3.1）**：`GitOperationResult(success:false)` 同样带 `error: string`，通用 `{error}` 转失败帧会丢掉 `conflict` / `stashRef`。明确按 `success` 布尔字段先判写结果。
3. **空变更判定不足（§4.1.3）**：`scope !== 'staged'` 且无变更时设备 `gitCommitInput` 返回 `{ files: [], truncated: false, diffBytes: 0 }`（不报错），必须由服务端判 `files.length === 0` 并抛 `没有待提交的变更`，否则落到 LLM 校验的「变更摘要不能为空」。
4. **超时预算表不完整 / 有等式边界（§4.2 / §4.4.3）**：`repos`（服务端 30s = 前端默认 30s）、`refresh`（150s = 前端 150s）、`stash` / `stage` / `unstage` / `discard`（服务端 60s/30s，但前端未设 timeout 仍是默认 30s）不满足「服务端 < 前端」；`commit-message` / 一步提交需按「`commit_input` + LLM 最坏 2×60s + `commit`」求和（150s / 240s 正好等于前端 150s / 240s）。已统一重排预算表。
5. **`repoPath` 校验口径（§4.1.2）**：工作区本身是 git 仓库时 `repoPath` 为空，前置校验必须允许空值（= 工作区根），不能要求「必须是一级子目录名」。
6. **提交信息：消息判定与失败审计（§4.1.3）**：按 `typeof body.message === 'string'` 区分「自动生成 / 直接提交」（与 CLOUD `commit` 同口径）；LLM 生成失败时补记失败 `GIT_COMMIT` 审计，与直连 IPC 的 catch → `recordLocalActivity` 对齐。

## 0. 名词约定

沿用 2026-11-05 / 11-17 方案：「执行端 / 设备」「发起端」「设备委托」「定向发送」。新增：

| 名词 | 含义 |
|---|---|
| Git op | `file_op_request` 上新增的一组 `git_*` 操作（读 + 写，见 §4.2 映射表） |
| Git 代理 provider | 前端 `createCloudGitProvider`（HTTP `/v1/files/workspace-git-*`）在 LOCAL 会话上的复用：请求打到服务端，由服务端再 WS 委托给绑定设备 |
| 本机直连 provider | 前端现有的 `createLocalGitProvider`（Electron IPC），仅用于「发起端就是绑定执行端设备」的场景，保持不变 |

## 1. 需求背景

### 1.1 现象

用户的工作区 `D:\Projects\workspace` 本身不是 git 仓库，一级子目录 `mao` 是 git 仓库（多仓库工作区）。在 **非执行端**（浏览器，或另一台机器的客户端）打开绑定「家里Windows」的 LOCAL 会话时：

- 右侧边栏「文件」页签能看到工作区目录树（读类文件端点已走 WS 代理，2026-11-17 已落地）；
- 但 **右侧边栏的 Git Tab 图标不渲染**，「工作区」模块里本应出现的 **Git 摘要行（仓库 / 分支 / 变更数）也不渲染**；
- 在 **执行端本机的 Electron 桌面客户端** 上打开同一会话，Git Tab 与摘要行正常（`listGitRepos('D:\\Projects\\workspace')` 返回 `{ isRootGit: false, repos: [{ name: 'mao', branch: 'main', changedFileCount: 0 }] }`）。

### 1.2 原因（代码路径）

1. 渲染开关取决于 `gitProvider` 是否存在：`TaskView.vue:977` `const gitProvider = useWorkspaceGitProvider(executionMode, workspace, activeSessionIdRef)`；`TaskInspector.vue:1190-1197`（`showGitTab`）与 `:1209-1217`（`gitSummaryVisible`）首行都是 `if (!props.gitProvider) return false`。
2. `useWorkspaceGitProvider`（`desktop/src/composables/workspace-git-provider.ts:741-755`）只放行两条路：
   - **CLOUD**：`createCloudGitProvider(sessionId)` → HTTP `/v1/files/workspace-git-*`；
   - **LOCAL**：必须 `canUseLocalGit()`（`window.electronAPI?.gitStatus`，即发起端是 Electron 桌面壳）→ `createLocalGitProvider(workspace, sessionId)` 走本机 IPC。
3. 浏览器 / 安卓 / 非执行端桌面没有（或不应对应）本机 Electron 能力 → `gitProvider = null` → Git Tab 与摘要行都不渲染；`localProxySessionId`（文件侧，`TaskView.vue:968-975`）只接入了 `useWorkspaceFileProvider`，Git 没接。
4. 后端也明确挡着：`backend-ts/src/file/file.routes.ts:194-202` `requireOwnedCloudGitSession` 对 `executionMode === 'LOCAL'` 抛 `本地模式不支持服务端 Git 管理`；`workspace-git-log / commit-file-diff / branches / stashes / remotes / branch-compare* / fetch / switch-branch / stash / discard / stage / unstage / commit-message` 都走它。老端点（`workspace-git-repos / status / diff / refresh / commit / pull / push`、`git-commit-message`、`workspace-git-activity`）用 `requireOwnedSession`，LOCAL 调用时会落到服务端给 `session.workspace`（设备上的绝对路径）解析仓库——服务端机器上没有该目录，最坏情况还会误在服务端同路径目录执行 Git。
5. 设备端 Electron 已有完整 git 实现（`desktop/electron/gitStatus.cjs`、`gitOperations.cjs`、`gitIpc.cjs` 22 个 IPC 通道，preload 全部暴露），只是没有经 WS 通道暴露给服务端。

### 1.3 问题

1. LOCAL 会话的 Git 能力与文件能力不对等：文件在浏览器能看，Git 看不见也操作不了。
2. 非执行端 Electron（例如双机互看）还会用**本机** IPC 去跑远程设备的路径（`createLocalGitProvider` 拿到的是 `D:\Projects\workspace`），路径不存在时同样空白。
3. 服务端老 git 端点在 LOCAL 上未分流，存在「在服务端 FS 上跑远程设备路径」的正确性 / 安全隐患。

## 2. 需求描述

### 2.1 要做的

1. **扩展 WS 设备通道**：`RemoteFileOp` 增加 `git_*` 操作（读 + 写共 22 个，见 §4.2）；新增能力位 `git_op`（无 legacy 回退，读写共用同一能力位）；`RemoteFileProxyService` 扩展超时档 / 分发文案 / 结果透传（git 结果不做文件 op 的归一化）。
2. **设备端 Electron 执行器**：`desktop/src/utils/local-file-op.ts` 增加 `git_*` 分发，直接调用既有 preload git 桥（`gitRepos` / `gitStatus` / `gitFileDiff` / `gitLog` / `gitCommitInput` / `gitCommit` / `gitPull` / `gitPush` / `gitFetch` / `gitSwitchBranch` / `gitStashOp` / `gitDiscard` / `gitStage` / `gitUnstage` / `gitBranches` / `gitStashes` / `gitRemotes` / `gitCommitFiles` / `gitCommitFileDiff` / `gitBranchCompare` / `gitBranchCompareFileDiff` / `refreshGitStatus`），不新增 IPC、不改 `gitStatus.cjs` / `gitOperations.cjs` 语义；统一接入帧大小预算与 diff 截断（§4.3.2）。
3. **能力声明**：`desktop/src/composables/useStreamWS.ts:672-682` 的 auth `capabilities` 仅在 Electron 且 preload 具备全部 git 桥时追加 `git_op`；旧壳 + 新 dist 不声明 → 服务端立即返回升级文案。
4. **服务端分流**：`file/file.routes.ts` 全部 `workspace-git-*`（老端点与 Git 管理器端点共 22 个，含 `workspace-git-commit-message`）在 `executionMode === 'LOCAL'` 时走新 `LocalWorkspaceGitService`（`file/local-workspace-git.service.ts`），由它通过 `RemoteFileProxyService` 委托绑定设备执行；CLOUD 分支原样不动。`/files/git-commit-message`（LLM 纯生成）与 `/files/workspace-git-activity`（直连 IPC 活动补记）保留。
5. **提交编排在服务端做**（不把 LLM 调用搬设备端）：无 `message` 的一步提交与「两步提交第一步」走 `git_commit_input`（设备收集变更）→ 服务端 `GitCommitMessageService.generate(session, changes, userId)` → `git_commit`（带 message）；带 `message` 的两步第二步直接 `git_commit`。复用现成 LLM 调用与 prompt，零改动。
6. **活动记录**：服务端在设备返回写操作结果后复用 `gitWriteOperationService.recordLocalActivity` 口径记录 `GIT_<OP>`（commit 只在提交落成记一次；`commit_input` / 生成提交信息 / 纯读不记）；直连 IPC 路径仍走 `/files/workspace-git-activity`。
7. **前端 provider 选择**：`useWorkspaceGitProvider` 增加 `localProxySessionId` 与「本机设备身份已解析」入参：LOCAL 且发起端不是绑定执行端（浏览器 / 安卓 / 另一台机器）→ 复用 `createCloudGitProvider(sessionId)`（HTTP → 服务端代理）；执行端本机 Electron → 保持 `createLocalGitProvider`；身份未解析完成前返回 `null`，避免先用本机 IPC 跑远程路径。
8. **测试、CHANGELOG、文档**：见 §7 / §8。

### 2.2 不做的（本期明确排除）

- **不做 CLI（mao-agent）执行端 Git**：`agent-cli` 不实现 `git_*` op、不声明 `git_op`；仅 CLI 连接的设备返回明确文案（§4.5）。列为后续按需项（§9-1）。**（2026-12-30 已由 [2026-12-30-local-git-cli-executor-technical-design.md](2026-12-30-local-git-cli-executor-technical-design.md) 落地：新版 `mao-agent` 声明 `git_op` 并 vendor 桌面 Git 引擎；旧版 CLI 仍走本文案。）**
- **不改 CLOUD 分支**：`WorkspaceGitService`、`GitWriteOperationService` 的 CLOUD 行为、`/v1/files/workspace-git-*` 的 CLOUD 调用链零改动；仅在路由入口按 `executionMode` 分流。
- **不改 Electron main 的 Git 实现**：不新增 IPC、不改 `gitStatus.cjs` / `gitOperations.cjs` 的语义与超时；也不新增安装包（前提见 §8-1）。
- **不做服务端直跑 LOCAL 的 Git**：服务端永不在 `session.workspace`（LOCAL）上调用 `WorkspaceGitService` / `GitWriteOperationService` 的仓库方法；老端点也必须先分流。
- **不把 LLM 提交信息生成放设备端**：设备只回 `gitCommitInput` 的变更摘要，模型调用仍在服务端（与直连 IPC 现状同构）。
- **不做未绑定会话的广播猜测执行端**：沿用 2026-11-17 D4，`target_device_id` 为空 → 桌面上 Electron 仍走本机 IPC（现状），浏览器返回不使用 Git（provider 为 null，现状口径）；不新增引导文案。
- **不做 Git 信息的实时推送 / Agent 写后自动刷新**：沿用现有按需拉取 + 手动刷新；`file_change` 自动刷新留待独立提案。
- **不做「新任务」页（无会话 id）的 Git**：`sessionId` 为空仍无 provider（现状）。
- **不做跨执行端迁移、不做服务端 Git 锁**：并发保护沿用设备端 `gitOperations.cjs` 的 `writeLocks` 与 git 自身 `index.lock` 错误透传。

## 3. 关键决策（拟定，待评审确认）

| # | 决策点 | 拟定 | 落选项与理由 |
|---|---|---|---|
| D1 | 通道 | **复用 `file_op_request / file_op_result`**，扩展 `git_*` op | 请求-响应 + pending + 超时 + `failAllForSocket` + 归属校验 + capability 分层投递全部现成；与 12-28 写 op / 12-29 attachment_upload 同一演进方式；不新建 WS 事件类型，handler / useStreamWS 只加 op 分支 |
| D2 | 能力位 | 新增 **`git_op`** 单一能力位（读 + 写共用，无 legacy 回退） | 设备端 git 桥是同一套（读写都在 `gitIpc.cjs`）；历史版本从未支持过经 WS 的 git op，不存在「有 handler 但没声明」的 legacy 端；统一一个能力位避免读/写两套档位 |
| D3 | 设备端实现 | 直接复用 preload 既有 git 桥，新逻辑只在 renderer `local-file-op.ts` | 设备端 git 语义、凭证、脱敏、锁已全部实现且已在直连 IPC 路径验证；不重复造轮子、不碰 main 进程（风险面最小） |
| D4 | 服务端分流 | 复用既有 URL，路由入口按 `executionMode` 分流到新 `LocalWorkspaceGitService` | 前端 `createCloudGitProvider` 的请求 URL / 参数 / DTO 一字不改即可服务 LOCAL；同时把老端点对 LOCAL 的「服务端误跑」补齐为分流 |
| D5 | 提交编排 | 服务端两段式：`git_commit_input` → `CommitMessageService.generate` → `git_commit`（有 message 则跳过前两步） | 与直连 IPC 的三段式（`gitCommitInput` → `/files/git-commit-message` → `gitCommit`）完全同构，LLM 侧零改动、prompt 与用量记录口径一致 |
| D6 | 前端 provider | CLOUD 与 LOCAL 代理共用 `createCloudGitProvider`；执行端本机 Electron 保留 `createLocalGitProvider` | 少一套 provider 代码与测试；本机直连免去一次服务端往返且不依赖服务端可达；非执行端 Electron 不再误用本机 IPC |
| D7 | 活动记录 | 服务端统一记（复用 `recordLocalActivity` 的类型 / 明细 / 脱敏口径） | 与 CLOUD `locked()` 的 `recordOperation` 及直连 IPC 的 `/workspace-git-activity` 同表同 `GIT_*` 类型；设备端不落库 |
| D8 | 超时与客户端预算 | 每 op 独立超时档（§4.2 / §4.4.3）；前端对慢端点显式放宽 axios timeout | 设备端单条 git 命令上限 60s（`gitStatus.cjs` / `gitOperations.cjs`），refresh 并行多远端最坏 ≈60s+；commit 含 `commit_input` + LLM（最坏 2×60s）+ `commit` ≈240s。硬约束：**服务端每档（同请求串联多段 op 时按各段之和）严格小于前端对应端点 timeout**；axios 默认 30s 必须按端点覆盖 |
| D9 | 回帧大小 | `GIT_OP_MAX_FRAME_BYTES = 3MB`；diff 类 op 超限按 UTF-8 安全截断并置 `truncated: true`，其余超限回失败帧 | 服务端入站 `maxPayload` 4MB（`attach-websocket.ts`）；沿用 `GitFileDiff.truncated` 既有语义，与 CLOUD 的 `MAX_DIFF_BYTES=512KB` 截断表现一致 |
| D10 | 错误契约 | 设备写操作结果（含 `{success:false,error}`）原样 HTTP 200 透传；传输 / 离线 / 旧版本 / 未绑定走 `BusinessException(2001, 中文)`；读接口的 `{error}` 由设备执行器转失败帧 | LOCAL 直连契约即「操作结果对象 + success」；前端 `createCloudGitProvider` 的 `catch → failedOperation/emptyStatus/unavailableReason` 正好承接异常路径 |
| D11 | 凭证 | LOCAL 一律用**设备本机**的 git 凭证（credential helper / SSH / 本机配置），服务端不注入 token | 与 LOCAL 直连 IPC 现状一致；`gitStatus.cjs` / `gitOperations.cjs` 已设 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never` 与错误脱敏；推拉能力受设备本机 git 配置约束（与今天一样） |
| D12 | 发布顺序 | `backend-ts` → `desktop/dist`（Electron / Web / 安卓共用）；`mao-agent` 不变 | 新后端先支持 LOCAL 分流（旧执行端被 `git_op` 能力位挡住给升级文案）；新 dist 连旧后端仍按现状（本机 IPC / 无 provider） |
| D13 | 明确不做 | CLI 执行端 Git、CLOUD 改动、main 进程改动、服务端直跑 LOCAL、自动刷新、Git 锁 | 见 §2.2（CLI 执行端 Git 已由 [2026-12-30-local-git-cli-executor-technical-design.md](2026-12-30-local-git-cli-executor-technical-design.md) 落地） |

## 4. 详细设计

### 4.1 服务端（backend-ts）

#### 4.1.1 路由分流

在 `file/file.routes.ts` 现有 git 端点入口统一先解析会话、再按 `executionMode` 分流（`LOCAL` → 新服务；`CLOUD` → 原有 `workspaceGitService` / `gitWriteOperationService`，调用代码原样保留）。推荐抽一个显式分支或按端点分组写：

```ts
// 读端点（原 requireOwnedCloudGitSession）：LOCAL 走代理，CLOUD 保持原调用
const session = await requireOwnedSession(userId, requireQueryLong(request, 'sessionId'));
if (session.executionMode === 'LOCAL') {
  return sendOk(reply, await localWorkspaceGitService.getLog(session, queryOptStr(request, 'repoPath'), {
    limit: queryOptInt(request, 'limit'), offset: queryOptInt(request, 'offset'),
    path: queryOptStr(request, 'path'), keyword: queryOptStr(request, 'keyword'),
    allBranches: ['true', '1'].includes(queryOptStr(request, 'allBranches') ?? ''),
  }));
}
return sendOk(reply, await workspaceGitService.getLog(session.workspace!, /* 原参数 */));
```

- **迁移范围**：`workspace-git-repos`、`workspace-git-status`、`workspace-git-diff`、`workspace-git-refresh`、`workspace-git-commit`、`workspace-git-commit-message`、`workspace-git-pull`、`workspace-git-push`、`workspace-git-log`、GET `workspace-git-commit`（单提交清单）、`workspace-git-commit-file-diff`、`workspace-git-branches`、`workspace-git-stashes`、`workspace-git-remotes`、`workspace-git-branch-compare`、`workspace-git-branch-compare-file-diff`、`workspace-git-fetch`、`workspace-git-switch-branch`、`workspace-git-stash`、`workspace-git-discard`、`workspace-git-stage`、`workspace-git-unstage`。**这 22 个入口全部在 LOCAL 上分流**（含此前用 `requireOwnedSession` 的老端点，修复其服务端误跑）；`requireOwnedCloudGitSession` 可保留给其它未来端点或删除（同步改 `file.routes.spec.ts:509` 的「LOCAL 一律拒绝」用例为「LOCAL 走 localWorkspaceGitService」）。
- **保留原样的两个端点**：`POST /v1/files/git-commit-message`（纯 LLM：给直连 IPC 的 Electron 用，`requireOwnedSession` 已兼容 LOCAL）与 `POST /v1/files/workspace-git-activity`（直连 IPC 操作后的审计补记，仍只服务 LOCAL 直连路径；不参与代理，也不会被代理路径调用）。
- **CLOUD 分支不得改变**：每条路由的 CLOUD 调用参数与返回结构保持逐字一致；spec 用「LOCAL 走新服务且 `workspaceGitService` / `gitWriteOperationService` 不被调用」「CLOUD 走原服务」双向断言。
- **注入**：`app-routes.ts:798-810` 的 `registerFileRoutes(api, {...})` 增加 `localWorkspaceGitService`；`FileRouteDeps` 增加对应字段。新服务构造注入 `remoteFileProxyService`、`gitCommitMessageService`、`gitWriteOperationService`（只为复用 `recordLocalActivity` 的审计口径；不注入 `workspaceGitService`、不注入 `pathSandbox`，从构造上杜绝服务端碰 LOCAL 路径）。

#### 4.1.2 新服务 `LocalWorkspaceGitService`（`file/local-workspace-git.service.ts`）

方法名与签名镜像 `WorkspaceGitService` / `GitWriteOperationService`，路由侧一眼可读；内部**只做「参数整形 → 设备 op → 结果校验 → 审计」**，不重写任何 Git 语义：

```ts
private async call(session: Session, op: RemoteGitOp, params: Record<string, unknown>): Promise<unknown> {
  // 未绑定 / 离线 / 旧版 / CLI 文案全部由 RemoteFileProxyService.execute 统一抛出 BusinessException
  return this.remoteFileProxy.execute(session, op, params);
}
```

- 职责边界：
  - 服务端**前置校验**：仅做轻量类型与范围检查（`repoPath` **允许空值 = 工作区根**（工作区本身就是 git 仓库的场景），非空时须为单段一级子目录名，禁 `/`、`\`、`..`、盘符与绝对路径、长度受限；`branch` / `hash` / `path` 为字符串且长度受限；`scope` 枚举；`paths` 为 `string[] | null`；`message` 为字符串；`expectedDigest` 透传），防止把畸形载荷转发给设备；不复制设备端完整的 ref / 路径规则（设备端 `resolveRepoDir`、`isValidBranchName`、`resolveSwitchTarget` 是权威校验）。
  - `paths` 缺省语义严格分开：`stage` / `unstage` 的 `undefined` 必须原样透传（设备端 `normalizeStagePaths` 拒绝缺省，**绝不兜底成 `null`**，`null` 表示「全部」，误兜底会把缺参放大成暂存/取消暂存全部）；`discard` 沿用路由既有 `body.paths ?? null`（`null` = 全部，须带 `expectedDigest`）。
  - **结果**：读 DTO 与 CLOUD 同名方法同形（直接返回设备返回对象；`gitStatus` / `gitFileDiff` / `getLog` 等前端 `createCloudGitProvider` 已有 `normalize*` 兜底）；写结果直接返回设备返回的 `GitOperationResult`（含 `success:false` 的业务失败也走 `code=0` 信封，前端 `failedOperation` 只在 HTTP 异常时产出——与 `createCloudGitProvider` 现有 `return data` 一致）。
  - **审计**：写 op（`commit / pull / push / fetch / switch / stash / discard / stage / unstage`）拿到结果后调用 `gitWriteOperationService.recordLocalActivity(session, { ...result, repoPath, durationMs })`（已有白名单把 `operation` 映射到 `GIT_<OP>`；`success:false` 也记 `ERROR`，与直连 IPC 的 `recordLocalActivity` 一致；审计失败吞错不改变返回）。`refreshRemoteStatus`（status_refresh）与直连 IPC 一样**不记**审计（`refreshGitStatus` 在直连路径未调用 `recordLocalActivity`）。

#### 4.1.3 提交编排（`commit` / `commitWithMessage` / `generateCommitMessage`）

| 场景 | 路由 | `LocalWorkspaceGitService` 行为 |
|---|---|---|
| 侧边栏一步提交（无 message） | `POST workspace-git-commit` body 无 `message` | ① `call(session,'git_commit_input',{repoPath,scope})` 取设备 `changes` → ② `gitCommitMessageService.generate(session, changes, userId)` 得 `{title,message}` → ③ `call(session,'git_commit',{repoPath,message,scope})` → ④ 记审计（用 ③ 的结果） |
| 两步提交第一步（只生成） | `POST workspace-git-commit-message` | ① `git_commit_input` → ② `generate(session, changes, userId)` → 返回 `{title, message}`（不提交、不记审计） |
| 两步提交第二步（用户消息） | `POST workspace-git-commit` body 带 `message` | 直接 `call(session,'git_commit',{repoPath,message,scope})` → 记审计 |
| 直连 IPC 的两步第一步 | `POST /v1/files/git-commit-message` | 不变（前端直连 provider 自己发 changes，服务端只调 LLM） |

- 变更摘要来源：设备 `git_commit_input` 的返回（即 `gitCommitInput` IPC 的 `changes`，返回 `{ files, truncated, diffBytes }`，与直连路径发送给 `/files/git-commit-message` 的 body 同形、与 `GitCommitMessageService.generate` 的 `CommitGenerationInput` 同型）。**空变更须由服务端显式判**：设备 `buildCommitInput` 在 `scope === 'staged'` 且无暂存变更时返回 `{ error: '没有已暂存的更改' }`（失败帧），但 `scope !== 'staged'` 且无变更时返回 `{ files: [], truncated: false, diffBytes: 0 }`（不报错）。因此服务端校验 `changes` 为对象、`Array.isArray(changes.files)` 且 `changes.files.length > 0`，否则 `BusinessException(2001, scope === 'staged' ? '没有已暂存的更改' : '没有待提交的变更')`（与 CLOUD `commit` / `generateCommitMessage` 同文案）；不能只判「非空对象」，否则会落到 `validateInput` 的「变更摘要不能为空」。
- 消息判定：LOCAL 分支按 `typeof body.message === 'string'` 决定「自动生成 + 提交」还是直接 `git_commit`（与 CLOUD `gitWriteOperationService.commit` 的 `typeof message === 'string'` 同口径）：`message` 缺省 / `undefined` 才自动生成；`''` 等空串直接下发设备，由设备 `validateCommitMessage` 返回 `success:false` 业务结果（HTTP 200 结果对象，前端按业务失败提示，不抛 HTTP 错）。
- 失败审计对齐：直连 IPC 的 `commit()` 在 LLM 生成抛错时经 catch → `recordLocalActivity` 记一条失败 `GIT_COMMIT`；代理路径 LLM 抛 `BusinessException` 前也补记一次失败审计（`operation: 'commit', success: false, error`，吞错）再抛出，保持同口径。`git_commit_input` 返回 `{ error }`（如「没有已暂存的更改」）与空变更不记审计（与直连 `changes.error` 早返回一致）。
- 不并发加锁：设备端 `gitOperations.cjs` 的 `writeLocks`（进程内）与 git 自身 `index.lock` 负责并发；服务端不复制 CLOUD 的 `withRepoLock`（服务端锁保护的是服务端 FS 仓库，对设备仓库无效）。
- scope：`scope === 'staged' ? 'staged' : 'all'`，路由原有归一逻辑不变，透传给 `git_commit_input` 与 `git_commit`。

### 4.2 Git op 映射表（`file_op_request` 新增 op 全集）

> `params` 中 `workspace` 由服务端按会话取（`session.workspace`，同文件 op），其余字段即下表；设备端调 preload 桥时显式传 `workspace`，不得落到 IPC 的 `getWorkspace()` 缺省分支。

| op | 类型 | 设备桥（preload / IPC） | params | 服务端路由 | 超时档 |
|---|---|---|---|---|---|
| `git_repos` | 读 | `gitRepos(workspace)` | `{}` | GET `workspace-git-repos` | 45s |
| `git_status` | 读 | `gitStatus(workspace, repoPath)` | `{ repoPath? }` | GET `workspace-git-status` | 20s |
| `git_status_refresh` | 读（含网络） | `refreshGitStatus(workspace, repoPath)` | `{ repoPath? }` | POST `workspace-git-refresh` | 140s |
| `git_file_diff` | 读 | `gitFileDiff(workspace, repoPath, path, scope)` | `{ repoPath?, path, scope? }` | GET `workspace-git-diff` | 20s |
| `git_log` | 读 | `gitLog(workspace, repoPath, options)` | `{ repoPath?, options }` | GET `workspace-git-log` | 20s |
| `git_commit_files` | 读 | `gitCommitFiles(workspace, repoPath, hash)` | `{ repoPath?, hash }` | GET `workspace-git-commit`(清单) | 20s |
| `git_commit_file_diff` | 读 | `gitCommitFileDiff(workspace, repoPath, hash, path, oldPath)` | `{ repoPath?, hash, path, oldPath? }` | GET `workspace-git-commit-file-diff` | 20s |
| `git_branch_compare` | 读 | `gitBranchCompare(workspace, repoPath, base, target)` | `{ repoPath?, base, target }` | GET `workspace-git-branch-compare` | 25s |
| `git_branch_compare_file_diff` | 读 | `gitBranchCompareFileDiff(workspace, repoPath, base, target, path, oldPath)` | `{ repoPath?, base, target, path, oldPath? }` | GET `workspace-git-branch-compare-file-diff` | 20s |
| `git_branches` | 读 | `gitBranches(workspace, repoPath)` | `{ repoPath? }` | GET `workspace-git-branches` | 20s |
| `git_stashes` | 读 | `gitStashes(workspace, repoPath)` | `{ repoPath? }` | GET `workspace-git-stashes` | 20s |
| `git_remotes` | 读 | `gitRemotes(workspace, repoPath)` | `{ repoPath? }` | GET `workspace-git-remotes` | 20s |
| `git_commit_input` | 写前置（只读） | `gitCommitInput(workspace, repoPath, scope)` | `{ repoPath?, scope? }` | 内部（§4.1.3） | 30s |
| `git_commit` | 写 | `gitCommit(workspace, repoPath, message, scope)` | `{ repoPath?, message, scope? }` | POST `workspace-git-commit` | 90s |
| `git_pull` | 写（含网络） | `gitPull(workspace, repoPath)` | `{ repoPath? }` | POST `workspace-git-pull` | 120s |
| `git_push` | 写（含网络） | `gitPush(workspace, repoPath)` | `{ repoPath? }` | POST `workspace-git-push` | 120s |
| `git_fetch` | 写（含网络） | `gitFetch(workspace, repoPath)` | `{ repoPath? }` | POST `workspace-git-fetch` | 120s |
| `git_switch_branch` | 写 | `gitSwitchBranch(workspace, repoPath, branch, create)` | `{ repoPath?, branch, create? }` | POST `workspace-git-switch-branch` | 90s |
| `git_stash_op` | 写 | `gitStashOp(workspace, repoPath, action, ref)` | `{ repoPath?, action, ref }` | POST `workspace-git-stash` | 60s |
| `git_discard` | 写 | `gitDiscard(workspace, repoPath, paths, expectedDigest)` | `{ repoPath?, paths, expectedDigest? }` | POST `workspace-git-discard` | 60s |
| `git_stage` | 写 | `gitStage(workspace, repoPath, paths)` | `{ repoPath?, paths }` | POST `workspace-git-stage` | 45s |
| `git_unstage` | 写 | `gitUnstage(workspace, repoPath, paths)` | `{ repoPath?, paths }` | POST `workspace-git-unstage` | 45s |

- 命名统一 `git_` 前缀，与 `file_op` 既有 14 个 op 不冲突；`RemoteGitOp` 单独联合类型，`RemoteFileOp = RemoteFileReadOp | RemoteFileWriteOp | RemoteAttachmentOp | RemoteGitOp`。
- `requiredFileCapability(op)`：`git_*` → `'git_op'`；`isWriteRemoteFileOp` 仍只认文件写 / 上传，`git_*` 不参与文件 op 的错误码白名单与 normalize（结果原样透传）。
- 超时档由 `OP_TIMEOUT_MS` 统一维护；均为服务端等回包上限，必须**严格小于**前端 axios 对应端点的 timeout（§4.4.3 预算表）。档位推导与边界：`git_repos` 对每个仓库并发跑 `git status`（`summarizeRepoDir`，单条 60s 上限 + numstat），取 45s 并给前端 60s；`git_status_refresh` 取 140s 而非 150s（设备端 `refreshGitStatus` 并行 fetch 各远端、各自 60s 上限 + 二次 status，最坏 ≈60s+），前端保持 150s；`git_commit_input` 需逐文件取 diff（`buildFileDiff`，见 `gitOperations.cjs`），仓库变更文件多时秒级到十秒级，取 30s；`git_commit` 90s / `git_pull·push·fetch` 120s 为含网络与多命令串联档；`git_stage` / `git_unstage` / `git_discard` 支持最多 1000 条路径分批调用，各取 45s / 45s / 60s；写 op 与含网络 op 的前端 timeout 必须逐一覆盖（下表）。

### 4.3 设备端执行器（desktop renderer，Electron）

#### 4.3.1 `local-file-op.ts` 扩展

- 类型：`LocalFileOp` 增加 `RemoteGitOp` 同名单（建议从服务端 / 两端共享清单保持逐字一致；在 `agent-cli/src/local/file-ops.ts` 的 `LocalFileOp` **不加入** git op，CLI 端不接受）。
- 分发：`runOp(request)` 在 `attachment_upload` 之后、文件读 / 写分支之前判定 `op.startsWith('git_')`：
  1. 校验 `workspace` 为非空字符串（与文件 op 同口径；`params` 缺省 `{}`）；
  2. `const api = window.electronAPI`，按 §4.2 表调用对应桥；若该桥不是函数 → 抛 `当前客户端不支持远程 Git 操作`（旧壳兜底；正常情况下能力位已拦截）；
  3. 参数按表逐项取值并做基本类型校验（字符串 / 可选字符串 / 布尔 / 数组 / 对象），非法 → 抛中文错误；
  4. **返回值语义**：
     - **先判写操作结果**：对象含布尔字段 `success` 且含字符串 `operation` → **数据原样成功帧透传**（`success:false` 也一样；前端按结果对象展示 `error` / `conflict` 冲突条 / `stashRef`，与直连路径一致）。这条必须**先于**通用 `{ error }` 规则：`GitOperationResult` 同样带 `error: string`，若被通用规则命中会转成失败帧并丢掉 `conflict` / `stashRef` / `branch`。
     - **读类失败**：对象带字符串 `error` 且**没有** `success` 字段（`gitRepos` / `gitStatus` / `refreshGitStatus` / `gitLog` / `gitCommitFiles` / `gitBranches` / `gitStashes` / `gitRemotes` / `gitBranchCompare` 的失败形态，如 `{ error }`、`{ isGit:false, ..., error }`、`{ isRootGit:false, repos:[], error }`）→ 与文件 op 一样转成失败帧（`ok:false, error`），不再外抛；服务端转 `BusinessException(2001, error)`，由前端 `getRepos` / `getStatus` 的 catch 与 `getLog` 等的抛错路径承接；
     - 返回 `{ unavailableReason }` 的 diff 形态（`gitCommitFileDiff` / `gitBranchCompareFileDiff` 失败降级）→ **视为成功数据**透传（前端 `normalizeDiff` 会用 `unavailableReason` 展示原因，直连路径同款）；
     - 设备桥以异常形式失败（`ipcRenderer.invoke` reject，如 `gitCommitInput` handler 无 try/catch）→ 走 `executeLocalFileOp` 的 catch → 失败帧；只有 IPC 正常返回的对象才按上面规则判定；
     - 其余数组 / DTO 对象原样透传。
  5. `workspace` 校验失败 / 抛错 → 统一失败帧（沿用 `executeLocalFileOp` 的 catch 路径）。

#### 4.3.2 帧大小预算与 diff 截断

- `executeLocalFileOp` 末尾现有 `FILE_OP_MAX_FRAME_BYTES = 700KB` 预检仅针对文件 op；git 结果数据量上限远高（diff 单边已截断到 512KB，before+after 加 JSON 转义可超 700KB）。新增 `GIT_OP_MAX_FRAME_BYTES = 3 * 1024 * 1024`（服务端入站 `maxPayload` 4MB，留信封 / 转义余量）：
  - `git_file_diff` / `git_commit_file_diff` / `git_branch_compare_file_diff`：若整帧超 3MB，对 `beforeContent` / `afterContent` 做 **UTF-8 安全的从尾部截断**（按码点递减，镜像 `gitStatus.cjs` 的 `truncateContent`）直到整帧 ≤ 3MB，同时置 `truncated: true`；两侧截完仍超（极端）→ 失败帧 `Git 差异内容过大，请在桌面客户端查看`；
  - 其他 git op 超限 → 失败帧 `Git 返回数据过大（${op}），请缩小查询范围后重试`；
  - 不触碰文件 op 既有 700KB 与文案。
- 日志 / 分支等：设备端已有页大小上限（`gitLog` limit ≤200、`gitBranches` 等），正常远低于 3MB。

#### 4.3.3 能力声明与投递

- `useStreamWS.ts:672-682` auth `capabilities`：Electron 且**全部 git 桥为函数**时追加 `'git_op'`（用一个桥存在性探测函数列出 `gitRepos / gitStatus / refreshGitStatus / gitFileDiff / gitLog / gitCommitInput / gitCommit / gitPull / gitPush / gitFetch / gitSwitchBranch / gitStashOp / gitDiscard / gitStage / gitUnstage / gitBranches / gitStashes / gitRemotes / gitCommitFiles / gitCommitFileDiff / gitBranchCompare / gitBranchCompareFileDiff`，缺任一不声明——旧壳 + 新 dist 不会误声明；新壳 + 旧 dist 的 capabilities 列表本来就没有 `git_op`）。
- 服务端 `sendToFileCapableDevice`：`capability` 参数联合类型加入 `'git_op'`；投递候选仍按「无 legacy 档」：优先 `electron` 且声明 `git_op` 的连接，其次 `cli` 且声明 `git_op`（当前不会有）。
  - **无命中时的状态判定不能沿用通用规则**：现行 CLI（`agent-cli/src/local/file-ops.ts` 的 `FILE_OP_CAPABILITIES = ['file_op', 'file_op_write', 'attachment_upload']`）是「已声明能力」的连接，通用分支 `connections.some(s => typeOf(s) === 'cli' && !declared(s))` 为 false，会落到 `noCapable`，用户看到的是「升级桌面客户端」而不是「由终端 CLI 执行」文案。`git_op` 改为专属判定（置前于通用分支，不影响 `file_op_write` / `attachment_upload`）：
    - 存在 **electron 连接**（旧壳，只声明了 `file_op` 等、未声明 `git_op`）→ `noCapable`（升级桌面客户端；设备同时有 electron 与 CLI 连接时也走此档，优先提示桌面升级）；
    - 不存在 electron 连接、存在 **cli 连接**（无论是否声明能力）→ `cliOnly`（「该任务由终端 CLI（mao-agent）执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务」）；
    - 其余 → `noCapable`（防御性兜底）。
  - `FileCapableDelivery` 注释同步补充：`cliOnly` 在 `git_op` 档含义是「该设备无 electron 连接、仅有 CLI 连接」。
- `RemoteFileProxyService`：
  - `requiredFileCapability('git_*')` → `'git_op'`；
  - `OP_TIMEOUT_MS` 按 §4.2 表补齐；`DISPATCH_MESSAGES` 新增 `git` 档文案（§4.5）；
  - `normalizeResult`：git op 直接 `return data`（不做 list/files 归一）；
  - `complete(requestId, ok, data)`: `ok=false` 的字符串错误 → `BusinessException(PARAM_INVALID, message)`（git 不使用 3045/1002 等白名单码，设备端不传 `code`）；
  - 其余（pending、`failAllForSocket` 断线失败、超时文案）原样复用。

### 4.4 前端 provider 接线（desktop，Web / Electron / 安卓共用）

#### 4.4.1 设备身份「已解析」标志

`useCurrentDevice`（`composables/useCurrentDevice.ts`）当前只返回 `deviceId`（`onMounted` 异步回填；浏览器恒 `null`）。增加 `resolved: Ref<boolean>`（`onMounted` 的 IPC 返回后置 `true`，失败也置 `true`）。用途：Electron 启动最初几毫秒 `deviceId === null` 与浏览器无法区分，若此时按「≠ targetDeviceId」直接走代理会多做一轮无效代理；若直接走本机 IPC 又可能用本机跑远程路径。`resolved` 前对绑定会话返回 `null`（Git Tab 稍晚出现，毫秒级）。

#### 4.4.2 `useWorkspaceGitProvider` 解析矩阵

签名扩展为 `useWorkspaceGitProvider(executionMode, workspace, sessionId, localProxySessionId, deviceResolved)`；`TaskView.vue:977` 调用处传入已有的 `localProxySessionId`（`TaskView.vue:968-975`，与文件侧同一事实源，不改其计算）与 `deviceResolved`：

```ts
return computed<WorkspaceGitProvider | null>(() => {
  if (executionMode.value === 'CLOUD' && sessionId.value) {
    return createCloudGitProvider(sessionId.value)          // H：HTTP，行为不变
  }
  if (executionMode.value !== 'LOCAL' || !workspace.value || !sessionId.value) return null
  if (!deviceResolved.value) return null                    // I：身份未定，不冒险选通道
  if (localProxySessionId.value) {
    return createCloudGitProvider(localProxySessionId.value) // P：非执行端 → HTTP → 服务端 WS 代理到绑定设备
  }
  if (canUseLocalGit()) {
    return createLocalGitProvider(workspace.value, sessionId.value) // L：执行端本机 Electron 直连 IPC，行为不变
  }
  return null                                                // B：无本地 IPC（如未绑定历史会话的浏览器）→ 现状
})
```

| 场景 | `localProxySessionId` | 结果 |
|---|---|---|
| CLOUD 会话（任意端） | `null` | H：`createCloudGitProvider`（不变） |
| LOCAL，浏览器 / 安卓 / 另一台机器的 Electron | 会话 id（`currentDeviceId !== targetDeviceId`，浏览器 `currentDeviceId === null`） | P：HTTP（服务端分流 → WS 代理） |
| LOCAL，执行端本机 Electron（`currentDeviceId === targetDeviceId`） | `null` | L：本机 IPC（不变） |
| LOCAL，未绑定设备的存量会话（`targetDeviceId == null`） | `null` | Electron 本机仍 L（现状）；浏览器 null（现状） |
| LOCAL，Electron 设备身份尚未回填 | 初始可能为 sid | `resolved === false` → null，回填后落到 L 或 P |

- **不再出现「Electron 双机互看时用本机 IPC 跑远程路径」**：非执行端的 Electron 现在走 P（`localProxySessionId !== null`）。
- `createLocalGitProvider` / `createCloudGitProvider` 代码不改；仅给 `createCloudGitProvider` 注释补充「CLOUD 与 LOCAL 代理共用」。`getRepos` / 读接口的 `catch → {error}/emptyStatus/unavailableReason` 与写接口的 `catch → failedOperation` 正好承接服务端的 `BusinessException`。
- `TaskView` 的 `provide('gitProvider', …)` / 传参（`CenterPane`、`TaskInspector`、`GitManagerPanel`）零改动；`TaskInspector.showGitTab` / `gitSummaryVisible` / `useGitRepos` 零改动——provider 非空即自动走原有 `getRepos`、多仓库判定与仓库下拉。

#### 4.4.3 前端 axios timeout 调整（仅慢端点）

`desktop/src/api/index.ts:33` 默认 `timeout: 30000`。`createCloudGitProvider` 中为代理同样生效的慢端点显式加 timeout（CLOUD 同享更宽裕预算，无行为回退）：

| 端点 | 前端 timeout | 说明 |
|---|---|---|
| `workspace-git-refresh` | 已有 `150_000` → 保持 | 服务端 `git_status_refresh` 档 140s（< 150s）；设备端并行 fetch 多远端，单远端 60s |
| `workspace-git-commit` | 已有 `150_000` → 调整 `270_000`（`commit` / `commitWithMessage`） | 服务端最坏 = `git_commit_input` 30s + LLM 120s（单次调用超时 60s，格式不合规会二次调用）+ `git_commit` 90s = 240s（< 270s）；带 `message` 时仅 `git_commit` 90s |
| `workspace-git-commit-message` | 已有 `150_000` → 调整 `180_000` | 服务端最坏 = `git_commit_input` 30s + LLM 120s = 150s（等于原 150s、无余量，故放宽到 180s） |
| `workspace-git-pull` / `push` / `fetch` | `pull` / `push` 新增 `180_000`；`fetch` 已有 `150_000` → 调整 `180_000` | 服务端各 120s（< 180s）；含网络，设备命令 60s × 可能多段（pull 自动 stash + pull + stash 恢复） |
| `workspace-git-switch-branch` | 新增 `150_000` | 服务端 `git_switch_branch` 90s（< 150s）；本地改动自动 stash + switch + 恢复 |
| `workspace-git-repos` | 新增 `60_000` | 服务端 `git_repos` 45s（< 60s）；多仓库逐仓库 `git status` + numstat，最坏可达数十秒 |
| `workspace-git-stash` | 新增 `90_000` | 服务端 `git_stash_op` 60s（< 90s）；原默认 30s 会先于服务端超时 |
| `workspace-git-discard` | 新增 `90_000` | 服务端 `git_discard` 60s（< 90s）；最多 1000 路径分批删除 |
| `workspace-git-stage` / `unstage` | 新增 `60_000` | 服务端 `git_stage` / `git_unstage` 45s（< 60s）；最多 1000 路径分批 |
| 其余读 / 结构操作（status / diff / log / commit 清单 / commit-file-diff / branches / stashes / remotes / branch-compare*） | 沿用默认 `30_000` | 服务端档位 20~25s（全部严格 < 30s）；超时保底显示 `读取失败` |

- 预算规则：**前端 timeout 必须严格大于服务端该请求的最坏等待**（同请求串联多段 op 时按各段之和），否则浏览器 / axios 先超时显示「超时」而服务端仍在等设备回包。LLM 生成（`GitCommitMessageService.generate`）单次调用超时 60s，格式不合规会二次调用（最坏 2×60s = 120s，见 `git-commit-message.service.ts`），这是 `commit` / `commit-message` 预算的组成部分。
- 注意 `fetch` 当前已有 `timeout: 150_000`（不是默认 30s）；`pull` / `push` / `stage` / `unstage` / `stash` / `discard` / `switch-branch` / `repos` 当前均无显式 timeout，本次必须逐个补上，不能只改表里的几行。

### 4.5 错误契约与用户文案

| 情形 | 服务端返回 | 前端表现 |
|---|---|---|
| 设备业务失败（`{success:false, error, conflict?}`） | `code=0`，`data` 为结果对象（同直连 IPC） | 操作结果弹提示 / 冲突条（现有 UI），与执行端本机一致 |
| 读接口设备返回 `{error: string}`（如 log / branches / commit files 失败） | `BusinessException(2001, error)` | `getLog` 等抛错 → 视图内错误 + 重试（现有逻辑） |
| diff 类 IPC 降级 `{unavailableReason}` | `code=0` 原样 DTO | 文件 diff 视图显示 `unavailableReason`（现有逻辑） |
| diff 类因帧上限被截断 | `code=0`，`truncated: true` | 现有「已截断」提示 |
| 设备离线 | `BusinessException(2001, '执行端设备「{deviceName}」已离线，无法查看本地 Git 信息')` | `getRepos` → `{error}`、summary 行 `reposError` 显示；操作类 `failedOperation` 展示 |
| 执行端为旧版 Electron（无 `git_op`） | `BusinessException(2001, '执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试')` | 同上 |
| 执行端只有 CLI 连接（CLI 未实现 git） | `BusinessException(2001, '该任务由终端 CLI（mao-agent）执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务')` | 同上（判定：设备无 electron 连接、仅有 CLI 连接，**含已声明 `file_op` 能力的现行 CLI**，见 §4.3.3） |
| 设备同时有旧版 Electron（无 `git_op`）与 CLI 连接 | `BusinessException(2001, '执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试')`（`noCapable`，优先提示桌面升级） | 同上 |
| 会话未绑定设备 | 沿用 `REMOTE_FILE_UNBOUND_MESSAGE`（仅理论路径：浏览器未绑定会话 provider 为 null 不发起请求） | — |
| 等待回包超时 | `BusinessException(2001, '执行端设备响应超时（N 秒），请稍后重试')`（`RemoteFileProxyService` 现成文案） | 同上 |
| 请求在途连接断开 | `failAllForSocket` → `执行端设备连接已断开，请稍后重试` | 同上 |

- `DISPATCH_MESSAGES` 新增 `git` 档：`cliOnly` / `noCapable` / `offline` 文案按上表；`sendToFileCapableDevice` 对 `capability !== 'file_op'` 已无 legacy 回退，直接按 `hasCapability(s) → type 优先 electron → cli` 选择；**无命中状态判定走 §4.3.3 的 `git_op` 专属规则**（有 electron 连接 → `noCapable`；无 electron 仅 CLI 连接 → `cliOnly`），`RemoteFileProxyService.execute` 按 op 前缀选 `DISPATCH_MESSAGES.git`。
- 错误文案统一中文、可行动；不在设备消息里叠加服务端脱敏（设备端 `sanitizeError` / `sanitizeRemoteError` 已完成 URL 脱敏，服务端可再兜一层 `sanitizeCredentialUrl` 后返回）。

### 4.6 安全与边界

| 风险面 | 防护 |
|---|---|
| 服务端在 LOCAL 路径上执行 git（老端点遗留） | 路由入口先按 `executionMode` 分流；`LocalWorkspaceGitService` 不持有 `WorkspaceGitService` / `pathSandbox`；spec 断言 LOCAL 时 `workspaceGitService` / `gitWriteOperationService`（除 `recordLocalActivity`）不被调用 |
| 越出工作区 / 非一级子目录的 `repoPath` | 服务端轻量校验（允许空值 = 工作区根；非空时禁止 `/`、`\`、`..`、绝对路径、盘符）；设备端 `resolveRepoDir`（`gitStatus.cjs`）再次校验路径必须是一级子目录且目录存在 |
| 分支 / ref / hash 参数注入（`-x` 当选项） | 设备端 `isValidBranchName` / `isValidBranchRefName` / `resolveSwitchTarget` / hash 正则与 `exitCode` 处理全部复用（与直连 IPC 同防线）；`git` 均用参数数组 + `windowsHide` + `GIT_TERMINAL_PROMPT=0` |
| 路径列表（discard / stage / unstage）越权或超大 | 设备端 `MAX_PATH_LIST=1000`、`GIT_LITERAL_PATHSPECS=1`、`expectedDigest` 校验；`stage` / `unstage` 的 `paths: undefined` 原样透传（不兜底成 null，避免误变「全部」）；`discard` 沿用路由 `body.paths ?? null`（null = 全部，须带 `expectedDigest`） |
| 凭据泄露 | LOCAL 使用设备本机凭据，服务端不注入 token；设备输出脱敏（`https://user:pass@` → `***`）；commit message / branch 名称按设备端 `validateCommitMessage` 校验 |
| 帧超限断连 | 设备端 git 帧预算 3MB + diff 截断；远小于服务端入站 4MB；超限回失败帧而不是让 WS 断连 |
| 并发操作同一仓库 | 设备端 `gitOperations.cjs` 的 `writeLocks` + git `index.lock`；忙时错误文案原样透传；不做跨设备 / 跨浏览器互斥（与直连 IPC 现状一致） |
| 恶意客户端伪造 service 请求 | `requireUserId` + `requireOwnedSession` 必过；设备端回帧 `handleFileOpResult` 已有归属校验；git op 不引入新的免鉴权入口 |
| 旧例外风险：`/files/workspace-git-activity` | 保留但仅直连 IPC 路径使用；不参与代理；仍要求会话归属，白名单 `LOCAL_ACTIVITY_OPERATIONS`（现状） |
| 审批 | 不走工具审批（与文件写 / 远程终端一致：本人登录 + 自己设备 + 用户主动 UI 操作）；破坏性操作（discard / stash drop / push 等）沿用现有前端确认框 |

## 5. 落地清单

**后端（backend-ts）**

| 文件 | 类型 | 内容 |
|---|---|---|
| `src/file/remote-file-proxy.service.ts` | 改 | `RemoteGitOp` 联合类型 + `RemoteFileOp` 并入；`requiredFileCapability` 返回 `git_op`；`isWriteRemoteFileOp` 排除 git；`OP_TIMEOUT_MS` 补 22 档（§4.2 新数值）；`DISPATCH_MESSAGES.git` 且 `execute` 按 op 前缀选档；`normalizeResult` 对 git op 直接透传 |
| `src/session/ws/streaming-ws-registry.ts` | 改 | `sendToFileCapableDevice` 的 `capability` 参数加入 `'git_op'`（无 legacy 档：electron 优先、cli 次之，均要求已声明）；`git_op` 无命中专属判定（有 electron 连接 → `noCapable`；无 electron 仅 CLI 连接 → `cliOnly`，§4.3.3）；同步 `FileCapableDelivery` 注释 |
| `src/file/local-workspace-git.service.ts` | 新增 | 镜像 `WorkspaceGitService` / `GitWriteOperationService` 方法集：读 DTO 透传、写操作透传 + `recordLocalActivity` 审计、`commit` / `generateCommitMessage` 两段式编排（§4.1.3） |
| `src/file/file.routes.ts` | 改 | 22 个 `workspace-git-*` 端点在 `LOCAL` 下改走 `localWorkspaceGitService`；`requireOwnedCloudGitSession` 不再对 LOCAL 抛错（或删除并改 `requireOwnedSession` + 分支）；CLOUD 原路径零改；`git-commit-message` / `workspace-git-activity` 保留原样 |
| `src/app-routes.ts` | 改 | 构造 `LocalWorkspaceGitService(remoteFileProxy, gitCommitMsg, gitWrite)` 并注入 `registerFileRoutes` |
| `src/file/remote-file-proxy.service.spec.ts` / `local-workspace-git.service.spec.ts`（新） / `file.routes.spec.ts` / `src/session/ws/streaming-ws-registry.spec.ts` | 测 | 见 §7 |

**桌面端（desktop，共用 dist）**

| 文件 | 类型 | 内容 |
|---|---|---|
| `src/utils/local-file-op.ts` | 改 | `LocalFileOp` 增 `git_*`；`runOp` 分发到 preload git 桥；**写结果 `GitOperationResult`（含 `success` 字段）原样成功帧、读类 `{error}` 才转失败帧**；`unavailableReason` 透传；`GIT_OP_MAX_FRAME_BYTES=3MB` + diff 内容截断；旧壳缺桥文案 |
| `src/composables/useStreamWS.ts` | 改 | auth `capabilities` 在 Electron 且 git 桥齐全时追加 `'git_op'` |
| `src/composables/useCurrentDevice.ts` | 改 | 增加 `resolved`（onMounted IPC 返回后置 true，失败也置 true） |
| `src/composables/workspace-git-provider.ts` | 改 | `useWorkspaceGitProvider` 增加 `localProxySessionId` / `deviceResolved` 入参与 §4.4.2 解析矩阵；`createCloudGitProvider` 慢端点 timeout 按 §4.4.3 全表补齐（`repos` / `commit` / `commit-message` / `pull` / `push` / `fetch` / `switch-branch` / `stash` / `discard` / `stage` / `unstage`）；注释说明 CLOUD / LOCAL 代理共用 |
| `src/views/task/TaskView.vue` | 改 | 传入 `localProxySessionId` 与 `deviceResolved`（`fileProvider` / `localProxySessionId` 计算不动） |
| `src/utils/local-file-op.test.ts` / `src/composables/useStreamWS.device-auth.test.ts` / `src/composables/workspace-git-provider.test.ts` | 测 | 见 §7 |

**不改**：`desktop/electron/*`（git IPC / preload / main）、`agent-cli/*`、数据库中无新增表 / 迁移、无契约变更（`@mao/contracts` 不动）、无新 UI。

## 6. 风险与回归护栏

| 风险 | 影响 | 缓解 |
|---|---|---|
| 回帧超 4MB WS 入站上限断连 | 大 diff / 大日志把连接打断，整端掉线 | 设备端 `GIT_OP_MAX_FRAME_BYTES=3MB` 预检 + diff 截断置 `truncated`；spec 断言超限走失败帧而非发超限帧 |
| axios 默认 30s 与设备端 60s 单命令不匹配 | pull / push / refresh / commit 在浏览器端先超时 | §4.4.3 显式 timeout 表；服务端 op 超时全部小于前端 timeout |
| Electron 启动早期 `currentDeviceId=null` | 误用本机 IPC 跑远程路径或误发代理 | `useCurrentDevice.resolved` 门控：未解析完成前 provider 为 null（毫秒级，晚出现不移位） |
| 老端点服务端误跑 LOCAL 路径 | 在服务端执行错误仓库 / 安全边界 | 全部 git 端点按 `executionMode` 分流；spec 断言 LOCAL 时服务端仓库服务不被调用；`LocalWorkspaceGitService` 不依赖 `pathSandbox` |
| 旧 Electron 壳 / 旧 mao-agent 执行端 | 被投递后白等超时或怪异文案 | `git_op` 能力位 + 无 legacy 档；`noCapable` / `cliOnly` 各自准确文案，不投递、不等待 |
| Electron 非执行端误用本机 git | 双机互看时结果来自错误机器或空白 | 解析矩阵改走 P（HTTP 代理到绑定设备）；本机直连仅在 `currentDeviceId === targetDeviceId` 或未绑定时使用 |
| 操作结果语义与 CLOUD 不同（`success:false` 走 code=0） | 前端误判错误 | 复用 `createCloudGitProvider` 现有 `return data` 路径；气泡 / 冲突 / 禁用态按 LOCAL 直连契约展示；测试覆盖 pull 冲突结果对象 |
| 设备写结果被通用 `{error}` 规则误转失败帧 | `conflict` / `stashRef` / `branch` 丢失，冲突条退化为普通错误 | 设备执行器先按 `success` 布尔字段判写结果再判读类 `{error}`（§4.3.1）；单测断言 `{success:false, operation:'pull', error, conflict:true, stashRef}` 原样成功帧 |
| CLI 与旧桌面的无能力判定混用 | 现行 CLI（已声明 `file_op`）被误报「升级桌面客户端」 | `git_op` 专属无命中判定（§4.3.3）：有 electron 连接 → `noCapable`；无 electron 仅 CLI → `cliOnly`；spec 覆盖四种连接组合 |
| 服务端超时与前端 timeout 相等或更大 | 浏览器先于服务端抛超时，用户看到「超时」而设备仍在执行 | §4.2 / §4.4.3 预算表（服务端严格小于前端，多段 op 求和）；`OP_TIMEOUT_MS` 与前端 timeout 常量加注释互相引用；spec / 单测断言数值关系 |
| CLI 设备访问 Git | 用户看到误导性升级提示 | 文案明确「该任务由终端 CLI 执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务」；§9 列后续 |
| 提交编排三段时间 | 一步提交可能较慢 / 中途失败半步 | `commit_input` 只读；LLM 失败不产生任何提交；`git_commit` 失败按业务结果返回；超时预算：服务端最坏 240s（`commit_input` 30s + LLM 120s 含二次调用 + `commit` 90s）/ 前端 270s；测试覆盖各步失败 |
| 凭证差异（服务器有 token，LOCAL 用设备本机凭证） | 设备无凭证时 pull/push 失败 | 与 LOCAL 直连现状一致（本来就用设备凭证）；错误原样提示（`Git 认证失败，请在本机配置 Git 凭证` 既有文案） |
| 并发写同一仓库 | `index.lock` / 互相覆盖 | 设备端 `writeLocks` + git 自身锁；错误透传；与直连行为一致，不做服务端锁 |
| CLOUD 回归 | 云端 Git 面板 / 摘要异常 | 路由 CLOUD 分支逐字保留 + 双向 spec；`createCloudGitProvider` 仅增 timeout |
| 活动记录漏 / 重 | 审计口径漂移 | `git_commit` 结果后记一次（成功 / 业务失败都记）；LLM 抛错补记一条失败 `GIT_COMMIT`（对齐直连 catch 路径）；`commit_input` 失败 / 空变更 / 纯读 / `git_status_refresh` 不记；复用 `recordLocalActivity` 白名单与 detail 构造，spec 断言次数与 type |

## 7. 测试要点

**后端（`cd backend-ts && npm test`）**

1. `file.routes.spec.ts`：22 个端点对 LOCAL 全部走 `localWorkspaceGitService`（mock）且 `workspaceGitService` / `gitWriteOperationService.commit` 等不被调用；原 `file.routes.spec.ts:509` 一带「LOCAL 一律拒绝」用例翻转为「LOCAL 走代理」；CLOUD 各端点返回结构逐字回归；跨用户 403 / 未登录 401 / 缺参 2002 不变。
2. `local-workspace-git.service.spec.ts`（新）：22 个 op 的参数映射表；`commit` 三态（无 message 编排 / 带 message / 两步 message 接口）；`generateCommitMessage` 不提交；`commit_input` 失败帧 / 非法形状报错；**空 `files`（`scope !== 'staged'`）抛 `没有待提交的变更`、`scope === 'staged'` 沿用 `没有已暂存的更改`**；`message` 判定（`undefined` → 生成；`''` → 直接下发设备并由设备返回 `success:false`）；LLM 生成抛错时补记失败 `GIT_COMMIT` 审计后仍抛原异常；写 op 审计（type / success / conflict / stashRef / durationMs / repoPath）与读 / 输入收集 / `git_status_refresh` 不记；设备 `{success:false}` 原样返回；代理抛 `BusinessException` 透传；`repoPath` 前置校验（`..` / `/` / 绝对 / 非字符串拒绝；**空 / undefined 允许 = 工作区根**）；`stage` / `unstage` 的 `paths: undefined` 原样透传、`discard` 的 `null` 透传。
3. `remote-file-proxy.service.spec.ts`：`git_*` 全部走 `git_op` 能力（断言 `sendToFileCapableDevice` 第 4 参）；各档超时（fake timers）；`git` 三档文案（cliOnly / noCapable / offline）；git op 结果不做 list/files 归一；`complete(ok=false,msg)` → `BusinessException(2001)`。
4. `streaming-ws-registry.spec.ts`：`git_op` 投递矩阵（声明 `git_op` 的 electron → `delivered`；未声明 `git_op` 的 electron（旧壳，无论是否声明 `file_op`）→ `noCapable`；无 electron、只有现行 CLI（已声明 `file_op` 等）→ `cliOnly`；无 electron、只有旧 CLI（未声明）→ `cliOnly`；旧壳 electron + CLI 并存 → `noCapable`；无连接 → `offline`；不投给未声明 `git_op` 的连接、无 legacy 回退；`file_op_write` / `attachment_upload` 既有矩阵不变）。
5. `streaming-ws-handler.spec.ts`：`file_op_result` 对 git requestId 复用归属校验与 `complete`（无需新 case，回归现有即可）；`afterConnectionClosed` 失败在途 git 请求（`failAllForSocket` 既有断言）。

**桌面端（`cd desktop && npm run build` + vitest）**

6. `src/utils/local-file-op.test.ts`：每个 `git_*` op 调对应桥与参数透传（spy 22 个）；桥缺失 → `当前客户端不支持远程 Git 操作`；**读类 `{error}` / `{isGit:false, error}` / `{isRootGit:false, repos:[], error}` → 失败帧；`GitOperationResult(success:false, error)`（含 `conflict:true` / `stashRef`）→ 成功帧原样透传、不被 `{error}` 规则吞掉**；`unavailableReason` → 成功帧透传；`workspace` 缺失 / 类型错误；diff 帧超 3MB 的安全截断 + `truncated:true`；非 diff 超限失败帧；`stage` / `unstage` 的 `paths: undefined` 不变成 `null`；文件 op 700KB 与既有读 op 回归。
7. `src/composables/useStreamWS.device-auth.test.ts`：Electron 且 git 桥齐全 → capabilities 含 `git_op`；缺任一桥（模拟旧壳）→ 不含；浏览器不声明（回归）。
8. `src/composables/workspace-git-provider.test.ts`：解析矩阵全表（CLOUD → HTTP；LOCAL 浏览器 → HTTP 走 `createCloudGitProvider`；LOCAL Electron 执行端（`localProxySessionId=null` + `canUseLocalGit`）→ 本地 IPC；`deviceResolved=false` → null；未绑定 Electron → IPC；未绑定浏览器 → null）；`createCloudGitProvider` 慢端点 timeout 断言（`repos` 60s / `refresh` 150s / `commit` 270s / `commit-message` 180s / `pull`·`push`·`fetch` 180s / `switch-branch` 150s / `stash`·`discard` 90s / `stage`·`unstage` 60s；query/body/timeout 参数，并断言服务端 `OP_TIMEOUT_MS` 档位均严格小于对应前端 timeout）；LOCAL 代理下 `pull` 返回 `{success:false, conflict:true}` 原样传递；LOCAL 代理下 `getRepos` 服务端 `BusinessException` → `{error}`。
9. `src/composables/useGitRepos.test.ts` / `TaskInspector` 既有挂载测试回归（provider 非空即可自动出现 Git Tab 与摘要；无需新用例，必要时补一条 LOCAL 代理 provider 的 `showGitTab` 快照式断言）。
10. Electron main 既有 `gitIpc.test.cjs` / `gitStatus` / `gitOperations` 单测全量回归（代码未改）。

**手工联调（必须）**

11. 浏览器（同一台或另一台机器）打开绑定「家里Windows」的 LOCAL 会话，工作区为多仓库 `D:\Projects\workspace`：右侧 Git Tab 图标出现、工作区摘要出现 `mao · main`、Git 管理器「变更 / 历史 / 分支 / Stash / 对比」可读；单文件 diff、提交图、分支对比 diff 打开正常。
12. 写操作在浏览器可用：暂存 / 取消暂存（单文件 + 全部）、撤销（单文件 + 全部，带 digest 确认）、一键提交（LLM 信息）与两步提交（生成 / 编辑后提交）、pull / push / fetch / 切分支 / 新建跟踪分支 / stash apply·pop·drop；审计记录出现 `GIT_*` 且与直连一致。
13. 执行端本机 Electron 打开同一会话：仍走本机 IPC，行为 / 文案 / 审计无变化；`listGitRepos` 多仓库识别正常。
14. 离线设备：浏览器看到离线文案且不白等；重新上线后刷新恢复。旧版 Electron / 旧版安装包：看到「版本过旧，请升级桌面客户端」；恢复升级后可用。
15. 执行端仅 CLI 连接（`mao-agent local --serve`，无桌面在线）：看到「由终端 CLI 执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务」。
16. 大 diff（单文件接近 512KB 截断边界）在浏览器打开：显示内容截断提示而非空白 / 断连；日志 200 条分页正常。
17. CLOUD 会话 Git 全链路（摘要 / 变更 / 历史 / 分支 / 对比 / 提交 / 推拉 / 暂存 / 撤销）回归；双机互看（A 机 Electron 打开 B 机 LOCAL 会话）Git 请求落到 B 机且不在 A 机执行。
18. 浏览器 + 同一 LOCAL 会话同时打开「文件」页签与 Git 面板，连续操作无 WS 断连（查服务端日志无 `maxPayload` 报错）。

## 8. 发布与文档

1. **发布顺序**：先 `backend-ts`（分流 + op + 能力位 + 文案就绪），再 `bash scripts/deploy-desktop.sh`（桌面 / Web / 安卓共用 dist）。**Electron 安装包无需随发**——执行端安装包 preload 已含全部 git 桥（`preload.cjs` 现有 22 个 `git*` 方法）；若某台执行端的安装包版本过旧、缺桥（如缺 `gitStage` / `gitUnstage`），该端不会声明 `git_op`，浏览器侧得到「升级桌面客户端」提示，升级安装包即可（不再为其发新壳）。`mao-agent` 无改动、随版前进即可。
2. **CHANGELOG**（`changelog/unreleased/2026-12-30-local-git-remote-proxy.md`）：
   - 后端：LOCAL 会话的 Git 端点改为委托绑定执行端设备执行（`git_*` op + `git_op` 能力分层投递），旧执行端 / CLI 执行端返回明确文案；新增 `LocalWorkspaceGitService` 与两段式提交编排；活动记录口径不变。
   - 前端（桌面 / Web / 安卓）：浏览器 / 非执行端打开 LOCAL 会话时右侧 Git Tab、工作区 Git 摘要与 Git 管理器可用；执行端本机 Electron 行为不变。
3. **文档同步**：`README.md`（桌面端 LOCAL Git 能力段，如涉及）；`skills/mao-cli/reference/desktop.md` LOCAL 段落补「远程 Git 信息需执行端在线且为含 git_op 的新版桌面」；`reference/mao-agent.md` 说明 CLI 执行端暂不支持远程 Git；方案文档回链本文件到 2026-11-17 方案开放问题 / 2026-12-28 方案超范围注记。
4. **回滚**：纯代码回滚，无 DDL、无契约变更；回滚后端后旧 frontend 行为回到现状；回滚前端后 LOCAL 浏览器回到无 provider；`git_op` 能力位兼容双向。

## 9. 开放问题（不阻塞主链路）

1. **CLI 执行端 Git**：本期不做；若后续需要，按 12-28 写 op 的 CLI 路线（`agent-cli/src/local/file-ops.ts` 扩 `git_*` + `git_op` 声明 + 复用 nodegit / spawn git 实现）补齐。**已由 [2026-12-30-local-git-cli-executor-technical-design.md](2026-12-30-local-git-cli-executor-technical-design.md) 落地（vendor 桌面引擎 + `git_op` 声明，spawn 系统 git，无新依赖）。**
2. **统一「直连 IPC 快路径」走服务端**：执行端本机 Electron 仍走 IPC（免服务端往返、不依赖服务端可达）；若审计 / 版本口径要求单一来源，可另案切换为全走服务端代理。
3. **并发写保护粒度**：服务端无锁、设备端进程内有 `writeLocks`；多浏览器窗口同时操作同一仓库依赖 git 自身 `index.lock`，冲突文案为设备端原文。若需要排队 / 友好冲突提示另案。
4. **diff 截断阈值**：设备端 3MB 帧预算与「截断面」可调；当前与 CLOUD 512KB/侧 + 前端 `truncated` 口径兼容。
5. **status 刷新多远端耗时**：`refreshGitStatus` 并行 fetch 全部远端（总等待以单远端 60s 为上限，不随远端数叠加）；`git_status_refresh` 档 140s < 前端 150s，正常不会触顶；若设备端 fetch 之后的状态收集仍超过 140s，服务端回超时文案、前端退化为 `emptyStatus(error)`。出现实际反馈可改为单远端超时收敛或缩短 fetch 超时。
6. **未绑定浏览器会话的 Git**：现状 provider 为 null（不显示）；如需提示「在桌面端打开一次完成登记」，可复用文件侧引导文案另案补。
7. **提交信息生成的用户归属**：代理路径 `generate(session, changes, userId)` 的 `operatorUserId` 取自当前登录用户（路由 `requireUserId`），与 CLOUD / 直连 `/files/git-commit-message` 同口径，无新增问题。

## 10. 待评审确认点

> 评审结论（2026-12-30）：Q1~Q7 均按默认拟定采纳，无阻塞分歧；评审修正项见文首「评审结论」。

| # | 确认项 | 默认拟定 |
|---|---|---|
| Q1 | CLI 执行端 Git 本期不做，仅 Electron 执行端 | 同意（D2 / §2.2）；2026-12-30 已由 CLI 执行端方案另行落地 |
| Q2 | 复用 `file_op_request/result` + `git_*` op，不另开 WS 事件 | 同意（D1） |
| Q3 | 前端 LOCAL 非执行端复用 `createCloudGitProvider`（不新建 provider） | 同意（D6） |
| Q4 | 帧预算 3MB + diff 截断（而非拒绝大 diff） | 同意（D9） |
| Q5 | 设备业务失败（`success:false`）遵循 LOCAL 直连契约（code=0 透传结果对象），不照搬 CLOUD 抛错形态 | 同意（D10） |
| Q6 | 执行端本机 Electron 保留直连 IPC 快路径，不经服务端代理 | 同意（D6 / §9-2） |
| Q7 | 发布顺序 backend → desktop dist，Electron 安装包无需随发（旧安装包能力位挡升级提示） | 同意（§8-1） |
