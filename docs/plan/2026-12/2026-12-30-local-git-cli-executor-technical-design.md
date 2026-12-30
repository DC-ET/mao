# LOCAL 会话远程 Git 能力 · CLI（mao-agent）执行端支持技术方案

- 状态：已实施（2026-12-30）
- 日期：2026-12-30
- 关联方案：
  - [2026-12-30-local-git-remote-proxy-technical-design.md](2026-12-30-local-git-remote-proxy-technical-design.md)（主方案：`git_*` op、`git_op` 能力位、`LocalWorkspaceGitService`、桌面端执行器；本方案是其 §9-1 开放问题「CLI 执行端 Git」的落地方案）
  - [2026-11-17-local-file-tree-remote-proxy-technical-design.md](../2026-11/2026-11-17-local-file-tree-remote-proxy-technical-design.md)（`file_op_request / file_op_result` 通道、能力分层投递）
  - [2026-12-28-local-workspace-file-write-technical-design.md](2026-12-28-local-workspace-file-write-technical-design.md)（CLI 执行端扩 op / 扩 `FILE_OP_CAPABILITIES` 的先例）
  - [2026-12-29-local-attachment-browser-relay-technical-design.md](2026-12-29-local-attachment-browser-relay-technical-design.md)（CLI 执行端 `attachment_upload` 先例）
- 本方案定位：让 `mao-agent`（CLI，含交互 `local` 与常驻 daemon）作为 LOCAL 会话执行端时，**声明 `git_op` 并执行 `git_*` op**，使浏览器 / 安卓 / 非执行端桌面通过服务端代理使用该设备的 Git 面板；桌面端 Electron 执行端的行为、服务端分流与编排、前端 provider 一律不变。

## 评审结论（2026-12-30）

**结论：需求与方案均可行**。服务端投递（`streaming-ws-registry.ts:765-783` 的 `git_op` 档）、能力位、22 档超时、文案与 `normalizeResult` 透传均已就绪，CLI 侧只需声明 `git_op` + 执行 22 个 `git_*` op；Git 引擎两份 CJS 只依赖 Node 内置模块，vendor 到 `agent-cli/vendor/` 的路线与 `localShell.cjs` 一致，不引新依赖、不改桌面与服务端逻辑。

评审中在正文修正/补充了以下不完善点（按重要度排序）：

1. **出站大帧会被 CLI 侧序列化层改坏（阻塞，新增 §4.2.7 / D11）**：`agent-cli/src/ws/ws-client.ts` 的 `sendReliable` 会走 `serializePayload`（`src/ws/constants.ts`：`WS_TRUNCATE_AT_BYTES = 900KB`、`WS_MAX_PAYLOAD_BYTES = 1MB`），整帧超 1MB 时被替换成 `{ type: 'file_op_result', truncated: true, marker }` 存根（没有 `requestId`）→ 服务端 `RemoteFileProxyService.complete()` 匹配不到 pending → 白等到 20s（diff 档）/ 140s（refresh 档）超时。桌面端 `useStreamWS.ts` 的 `sendReliable` 是 `socket.send(JSON.stringify(msg))` 直发、没有这一层，所以 git 帧的 3MB 预算在 CLI 上实际只到 1MB。补充：`WsClient.sendReliable(payload, { raw?: boolean })` 增加跳过序列化截断的开关，`executor.onFileOpRequest` / `failFileOp` 回 `file_op_result` 帧时启用（git 帧自限 3MB、文件 op 自限 700KB，均 < 服务端 4MB `maxPayload`），其余帧零变化；单测断言大帧整帧发出。
2. **`repoPath` 归一位置（§4.2.4）**：桌面 `runGitOp` 在 `switch` 之前对所有 22 个 op 统一做 `gitOptText(params.repoPath, '仓库路径')`，`git_repos` 也不例外（`repoPath` 不合法照样抛「仓库路径不合法」）。适配层须先归一 `repoPath` 再分发，否则 `git_repos` + 非法 `repoPath` 的行为与桌面分叉。
3. **读 op 降级文案是 `e.message || '<默认>'`（§4.2.4）**：`gitIpc.cjs:35-192` 的 catch 全是这个口径（如 `e.message || '扫描 Git 仓库失败'`），不是固定文案；表里补上口径说明，否则真实 git 报错会被抹成固定文案。
4. **未知 `git_*` op 兜底（§4.2.4）**：`op.startsWith('git_')` 会把未知 git op（如后端将来新增）送进 `runGitOp`，需有 `default` 抛桌面同款「当前客户端不支持远程 Git 操作」，不能落到 `runOp` 的「不支持的文件操作类型」。
5. **CI 防漂移门（§5）**：仓库已有 `ci.yml` 的 `cmp desktop/electron/localShell.cjs agent-cli/vendor/localShell.cjs`。补充 `gitStatus.cjs` / `gitOperations.cjs`（及两份测试件）同样 `cmp`；`npm pack --dry-run` 步骤已存在，顺带确认输出含两个 vendor 引擎文件。
6. **`test:git` 不会被 vitest 误收（已核对）**：`agent-cli/vitest.config.ts` 的 `include` 只有 `test/**/*.spec.ts` 与 `src/**/*.spec.ts`，`vendor/*.test.cjs` 不进 vitest，`npm test` 串联 `npm run test:git` 即可。
7. **事实性修正**：`gitStatus.cjs` 1550 行、`gitOperations.cjs` 908 行（原文 1487 / 857）。
8. **设备没装 git（§6）**：引擎 `runGit` 以 `exitCode 127` + `error.message` 返回，读 op 的 `{error}` 为英文原文透传（如 `spawn git ENOENT`），补一行风险与文档提示。

## 0. 名词约定

沿用主方案：「执行端 / 设备」「发起端」「`file_op_request / file_op_result`」。新增：

| 名词 | 含义 |
|---|---|
| CLI 执行端 | `mao-agent local`（交互）或常驻 daemon 进程，在 LOCAL 会话中作为绑定设备的执行端 |
| Git 引擎 | `desktop/electron/gitStatus.cjs`（1550 行）与 `gitOperations.cjs`（908 行）：纯 Node 的 git 读 / 写实现，22 个导出函数 |
| CLI 适配层 | 新文件 `agent-cli/src/local/git-ops.ts`：22 个 `git_*` op 的参数归一、引擎调用（含与 `gitIpc.cjs` 同款的失败降级）、帧构建 |
| vendor 引擎 | 同步到 `agent-cli/vendor/` 的引擎副本（与 `vendor/localShell.cjs` 同一模式） |

## 1. 需求背景

### 1.1 现象

用户只通过 `mao-agent`（CLI，无桌面客户端在线）执行 LOCAL 会话时：

- 「文件」页签可用（CLI 已实现 `list / read / search / files / 写 op / attachment_upload`，2026-11-18 / 12-28 / 12-29）；
- 但右侧 Git Tab 图标不渲染、工作区 Git 摘要行不显示；若从浏览器或非执行端操作，请求被服务端判定为 `cliOnly`，返回「该任务由终端 CLI（mao-agent）执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务」（2026-12-30 主方案 §4.5）。

### 1.2 原因（代码路径）

1. **能力未声明**：`agent-cli/src/local/file-ops.ts:52` `FILE_OP_CAPABILITIES = ['file_op', 'file_op_write', 'attachment_upload']`，没有 `git_op`。服务端 `streaming-ws-registry.ts:765-783` 的 `git_op` 分支只投给显式声明 `git_op` 的连接，故 CLI 永不命中，落 `cliOnly`。
2. **op 未实现**：`LocalFileOp`（`file-ops.ts:25-28`）与 `runOp`（`file-ops.ts:236-303`）没有 `git_*` 分支，未知 op 抛「不支持的文件操作类型」。
3. **帧语义不匹配**：`executeFileOp`（`file-ops.ts:300-332`）对所有 op 统一 700KB 帧预算、且先按「对象带字符串 `error` → 失败帧」判定（:321-323）。`git_*` 写操作结果 `GitOperationResult`（`{ success: false, error, conflict?, stashRef?, ... }`）同样带 `error`，会被误转成失败帧并丢掉业务字段；同时 git diff 帧需要 3MB 预算与截断（桌面端 `local-file-op.ts:53`、`:230-268`）。
4. **CLI 无 Git 引擎**：git 读 / 写实现在桌面 Electron main 的 `desktop/electron/gitStatus.cjs`、`gitOperations.cjs`，由 `gitIpc.cjs:35-192` 注册为 22 个 IPC 通道；`agent-cli` 只有系统 `git` CLI 调用（`commands/update.ts`）用于自更新，没有仓库管理实现。
5. **服务端已就绪，无需改造**：
   - `streaming-ws-registry.ts:765-783`：先找声明 `git_op` 的 `electron`，再找声明 `git_op` 的 `cli`；无命中再按「有 electron → `noCapable`；仅 cli → `cliOnly`」判定。
   - `remote-file-proxy.service.ts:18-27`（`RemoteGitOp` 22 op）、`:43-45`（`requiredFileCapability` → `git_op`）、`:65`（`OP_TIMEOUT_MS` 22 档）、`:103`（`DISPATCH_MESSAGES.git`）、`:170-186`（execute 选择能力 / 文案 / 超时）、`:240`（git 结果直接透传）全部按 `git_*` 就绪。
   - `LocalWorkspaceGitService` 的提交编排（`commit_input → LLM → commit`）、空变更校验、审计（`recordLocalActivity`）全部在服务端，与执行端是 Electron 还是 CLI 无关。

### 1.3 问题

1. CLI 执行端用户无法在浏览器 / 非执行端看到或操作该设备工作区的 Git（文件能力与 Git 能力不对等）。
2. 服务端文案（`DISPATCH_MESSAGES.git.cliOnly`）目前只服务「CLI 不支持 git」这一时代；CLI 支持后，该文案退化为旧版 CLI 的升级提示（保留，不改措辞）。

## 2. 需求描述

### 2.1 要做的

1. **vendor Git 引擎**：把 `desktop/electron/gitStatus.cjs`、`gitOperations.cjs` 同步到 `agent-cli/vendor/`；新增跨平台 `scripts/sync-git.cjs`（`npm run sync:git`）并写入 `package.json` 的 `files`；同步两份 `node --test` 测试件用于回归（不进发布包）。
2. **CLI Git 适配层**（`agent-cli/src/local/git-ops.ts`）：
   - 22 个 `git_*` op 的入参归一 / 校验，逐项镜像桌面 `local-file-op.ts:81-209`（`gitOptText / gitReqText / gitPaths / gitScope / gitDiffScope / gitLogOptions`）；
   - 调用 vendor 引擎函数，失败降级逐项镜像 `gitIpc.cjs:35-192` 的 handler（读 op 返回 `{error}` 或降级 diff 对象；写 op 让异常抛出）；
   - 帧构建镜像桌面 `buildGitFrame`（`local-file-op.ts:230-267`）：`GitOperationResult`（`success` 布尔 + `operation` 字符串）原样成功帧透传、读类 `{error}` 转失败帧、`unavailableReason` 透传、`GIT_OP_MAX_FRAME_BYTES = 3MB`、diff 类超限按 UTF-8 安全截断并置 `truncated: true`、非 diff 超限失败帧。
3. **接入既有文件代理通道**：`LocalFileOp` 并入 `RemoteGitOp`；`runOp`（`file-ops.ts:236-303`）在 `attachment_upload` 之后、workspace 校验之后分派 `op.startsWith('git_')` → `runGitOp(workspace, op, params)`；`executeFileOp` 对 git op 走 `buildGitFrame`，文件 op 的 700KB 逻辑逐字保留。
4. **出站大帧绕开 CLI 序列化截断层**：`WsClient.sendReliable` 增加 `{ raw?: boolean }`（跳过 `serializePayload` 的 900KB 截断 / 1MB 存根），`executor.onFileOpRequest` / `failFileOp` 回 `file_op_result` 帧时启用；其余帧零变化（§4.2.7）。
5. **能力声明**：`FILE_OP_CAPABILITIES` 追加 `'git_op'` → 交互与 daemon 的 auth 帧自动声明（`ws-client.ts:263` 默认值、`commands/local.ts:115` 交互/daemon），`local_multi_session` 仍保持末位。
6. **服务端仅补注释与测试**：投递分支逻辑零改动；`streaming-ws-registry.spec.ts` 增加「新 CLI 声明 `git_op` 命中」与「旧 electron + 新 CLI → 投给 CLI」两条矩阵用例；注释说明 CLI 亦可声明 `git_op`。
7. **测试、CHANGELOG、文档**：见 §7 / §8；主方案 §9-1 标注已落地并回链。

### 2.2 不做的（本期明确排除）

- **不改 `desktop/electron/*` 与桌面渲染层**：`gitStatus.cjs` / `gitOperations.cjs` 语义、`gitIpc.cjs`、preload、`desktop/src/utils/local-file-op.ts` 一律不动；桌面端无任何感知（前端/provider/服务端分流无需改）。
- **不改服务端逻辑**：`RemoteFileProxyService` 超时表 / 文案 / 能力位、`streaming-ws-registry` 投递顺序、`LocalWorkspaceGitService` 编排与审计全部复用现状。
- **不引入新依赖**：不引 `simple-git` / `nodegit` 等，继续 spawn 系统 `git`（与桌面引擎一致）。
- **不把 LLM 提交信息生成搬 CLI**：仍由服务端 `LocalWorkspaceGitService.commit` 编排，CLI 只做 `git_commit_input` / `git_commit`。
- **不向 git 注入会话 shell env bundle（含 askpass）**：git 操作沿用设备本机 git 配置 / credential helper；`vendor/localShell.cjs` 的 askpass 只作用于工具 shell 会话（列入 §9 开放问题）。
- **不做跨进程 / 服务端锁**：沿用引擎进程内 `writeLocks` + git 自身 `index.lock` 错误透传。
- **不改 Git UI / DTO / 路由 / 文案**：旧版 CLI（未声明 `git_op`）继续得到 `cliOnly` 文案；旧桌面壳（仅声明 `file_op`）继续得到 `noCapable` 文案。
- **不做未绑定会话 / 新任务页 Git、不做自动刷新**：沿用主方案 §2.2。

## 3. 关键决策（拟定，待评审确认）

| # | 决策点 | 拟定 | 落选项与理由 |
|---|---|---|---|
| D1 | 通道 | 复用 `file_op_request / file_op_result` + 既有 22 个 `git_*` op | 主方案 D1；CLI 的 `LocalExecutor.onFileOpRequest`（`executor.ts:906-935`）已把任意 op 交给 `executeFileOp` 回帧，无新事件类型 |
| D2 | 能力位 | CLI 在 `FILE_OP_CAPABILITIES` 追加 `'git_op'`；服务端零改动 | `streaming-ws-registry.ts:765-783` 已是「electron 声明 `git_op` 优先，其次 cli 声明 `git_op`」；声明后无 electron 设备也直接命中，旧 CLI 自然落 `cliOnly` |
| D3 | 引擎复用方式 | vendor 两份 CJS 到 `agent-cli/vendor/`（`scripts/sync-git.cjs` + `package.json` `files`） | 两文件仅依赖 `child_process / fs / path / readline / crypto`，无 Electron / 项目模块；与 `vendor/localShell.cjs` + `sync:shell` 同一模式；不改 desktop，不引新依赖；`tsconfig rootDir=src` 不编译 vendor，运行期 `require('../../vendor/gitStatus.cjs')` 从 `dist/local/git-ops.js` 解析到 `agent-cli/vendor/`（与 `terminal-host.ts:186` 同深度） |
| D4 | 设备语义口径 | CLI 适配层 = 桌面 `runGitOp` 参数归一 + `gitIpc.cjs` 22 个 handler 的 try/catch 降级，再直接调 engine 函数 | desktop 的 IPC handler 与 renderer 分两层；CLI 无 IPC，必须把两层合到一处才能产出与桌面**逐字段同形**的 DTO / 失败形态（服务端 `normalizeResult` 直接透传，无分支兜底）；单测用同一组向量与桌面行为对齐 |
| D5 | 回帧预算 | `GIT_OP_MAX_FRAME_BYTES = 3 * 1024 * 1024`；git 帧语义镜像桌面 `buildGitFrame`（含文案） | 服务端入站 `maxPayload` 4MB（`attach-websocket.ts`）；桌面同值同语义，用户从任一端看行为一致；`git_commit` 等写结果的 `success: false` 必须原样成功帧透传（见主方案评审修正 §4.3.1） |
| D6 | 能力数组顺序 | `['file_op', 'file_op_write', 'attachment_upload', 'git_op']`；daemon 仍 `[..., 'git_op', 'local_multi_session']` | 既有三处精确断言（`local-attachment-save.spec.ts:173`、`local-daemon.spec.ts:72`、`ws-client.spec.ts:92`）按此顺序更新；服务端 `connectionCapabilities` 是非白名单 `Set`（`streaming-ws-registry.ts:255`），旧后端对未知能力项无副作用 |
| D7 | 凭证 | 沿用设备本机 git 凭证 / credential helper / SSH；引擎已设 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never` 与输出脱敏 | 与主方案 D11 及 Local 直连现状一致；不做 askpass 注入（§9-2）；无凭证时推拉失败文案原样透传 |
| D8 | 兼容与发布顺序 | 先发后端（现状已就绪，可只补注释 / 测试）→ 再发 `mao-agent` 新版本；桌面端无需重发 | 新 CLI 连旧后端：旧后端不会发 `git_*` 请求，多声明的 `git_op` 被忽略，行为 = 现状；旧 CLI 连新后端 = `cliOnly` 文案；新 CLI + 新后端 = 全局可用；旧 electron + 新 CLI = 投给新 CLI |
| D9 | vendor 漂移防护 | `npm run sync:git`（Node 拷贝 4 文件）写入约定；`npm test` 增加 `test:git`（`node --test vendor/*.test.cjs`）跑引擎原测试 | 引擎维护仍在 desktop 侧，CLI 只是镜像；`test:git` 与 desktop `test:unit` 跑同一套 `gitStatus.test.cjs` / `gitOperations.test.cjs`，漂移可被测试与 sync diff 发现 |
| D10 | 明确不做 | desktop 改动、服务端逻辑改动、新依赖、askpass 注入、锁 | 见 §2.2 |
| D11 | 出站大帧 | `WsClient.sendReliable(payload, { raw?: boolean })`：`file_op_result` 帧以 `raw` 发送、跳过 `serializePayload`；全局 900KB / 1MB 阈值不动 | 桌面端 `sendReliable` 本来就是 `JSON.stringify` 直发；CLI 侧截断层是为工具输出设计的，不能套在自限 3MB 的 git 帧上（§4.2.7）。只对 `file_op_result` 开口，其它帧行为零变化；全局放宽会削弱工具 / `file_fetch` 帧的 1MB 保护 |

## 4. 详细设计

### 4.1 服务端（backend-ts，逻辑零改动）

- **投递**：`streaming-ws-registry.ts:743-783` 现状即满足本方案：
  - `gitTarget = find(electron && hasCapability('git_op')) ?? find(cli && hasCapability('git_op'))` → `delivered`；
  - 无命中：存在 electron 连接 → `noCapable`；否则存在 cli 连接 → `cliOnly`；否则 → `noCapable`（无连接在更早返回 `offline`）。
- **连接组合矩阵（现状 → CLI 支持后）**：

| 设备上的连接组合 | 现状结果 | CLI 支持后 |
|---|---|---|
| 新 CLI（声明 `git_op`），无 electron | `cliOnly`（文案「由终端 CLI 执行…」） | **delivered → CLI** |
| 旧 CLI（未声明 `git_op`），无 electron | `cliOnly` | `cliOnly`（文案不变） |
| 旧 electron（仅声明 `file_op` 等，未声明 `git_op`）+ 新 CLI（声明 `git_op`） | `noCapable`（提示升级桌面） | **delivered → CLI**（electron 无资格，退到 CLI） |
| 新 electron（声明 `git_op`）+ 新 CLI | delivered → electron | 不变（electron 优先） |
| 旧 electron + 旧 CLI | `noCapable` | `noCapable`（不变） |
| 无连接 | `offline` | `offline`（不变） |

- **`RemoteFileProxyService`**：零改动。`git_*` 的 `git_op` 能力（`:43-45`）、22 档超时（`:65-101`）、`DISPATCH_MESSAGES.git`（`:103-124`）、结果直接透传（`:240`）都已就绪；CLI 与桌面返回的 DTO 同形，服务端不区分执行端类型。
- **`LocalWorkspaceGitService` / `file.routes.ts`**：零改动。两段式提交编排、空变更判定、`recordLocalActivity` 审计都在服务端；CLI 只承接 `git_*` op。
- **可选改动（仅注释 + 测试）**：
  - `streaming-ws-registry.ts:765` 附近注释补充「CLI 亦可声明 `git_op`（2026-12-30 CLI 方案）」；`FileCapableDelivery` 的 `cliOnly` 注释补充「`git_op` 档下 `cliOnly` 仅代表未声明 `git_op` 的旧 CLI / 旧端」。
  - `streaming-ws-registry.spec.ts` 现有 `git_op` 矩阵 6 条保持通过（用例里的 CLI 桩未声明 `git_op`，仍落 `cliOnly`），追加 2 条：① 仅 CLI 且声明 `git_op` → `delivered` 给 CLI；② 旧 electron（仅 `file_op`）+ CLI（声明 `git_op`）→ `delivered` 给 CLI。
  - 不新增错误码 / 文案；`DISPATCH_MESSAGES.git.cliOnly` 文案保留原文（旧 CLI 仍会命中）。

### 4.2 CLI 执行端（agent-cli）

#### 4.2.1 调用链与模块划分

```
file_op_request（服务端 LocalWorkspaceGitService → RemoteFileProxyService）
  └─ LocalExecutor.onFileOpRequest（executor.ts:906-935）
       ├─ resolveWorkspace(d.workspace)（executor.ts:283；交互 / daemon 既有信任收窄）
       ├─ executeFileOp(sessionId, { requestId, op, params, workspace }, { apiBase })（file-ops.ts:300-332）
       │    ├─ runOp（file-ops.ts:236-303）：op.startsWith('git_') → runGitOp（新 git-ops.ts）
       │    │    └─ vendor 引擎（gitStatus.cjs / gitOperations.cjs）
       │    └─ 帧构建：isGitRemoteOp(op) → buildGitFrame（新 git-ops.ts）；否则既有 700KB 逻辑
       └─ ws.sendReliable(frame, { raw: true }) → file_op_result（跳过 serializePayload 截断，§4.2.7）
```

**新增文件**

| 文件 | 说明 |
|---|---|
| `agent-cli/vendor/gitStatus.cjs` | 从 `desktop/electron/gitStatus.cjs` 原样同步（读：repos / status / refresh / file-diff / log / commit-files / commit-file-diff / branch-compare / branch-compare-file-diff / branches / stashes / remotes） |
| `agent-cli/vendor/gitOperations.cjs` | 从 `desktop/electron/gitOperations.cjs` 原样同步（写：commit-input / commit / pull / push / fetch / switch-branch / stash-op / discard / stage / unstage；`require('./gitStatus.cjs')` 同目录解析） |
| `agent-cli/vendor/gitStatus.test.cjs`、`vendor/gitOperations.test.cjs` | 原样同步的引擎 `node --test` 测试（仅仓库内回归，不进发布包） |
| `agent-cli/scripts/sync-git.cjs` | Node fs 拷贝上述 4 文件（跨平台；源缺失即退出非 0）；`npm run sync:git` |
| `agent-cli/src/local/git-ops.ts` | 导出 `RemoteGitOp` 22 op 清单、`isGitRemoteOp`、`runGitOp(workspace, op, params)`、`buildGitFrame(base, op, data)`、`GIT_OP_MAX_FRAME_BYTES` |

**修改文件**：`agent-cli/src/local/file-ops.ts`、`agent-cli/src/ws/ws-client.ts`（`raw` 选项）、`agent-cli/src/local/executor.ts`（回帧传 `raw`）、`agent-cli/package.json`、测试（见 §5）。

#### 4.2.2 vendor 同步与打包

- **同步**：`scripts/sync-git.cjs` 用 `fs.copyFileSync` 从 `../desktop/electron/` 拷贝 `gitStatus.cjs`、`gitOperations.cjs`、`gitStatus.test.cjs`、`gitOperations.test.cjs` 到 `vendor/`，打印每个文件；源不存在 / 拷贝失败 `process.exit(1)`。同步产物**入库提交**（与 `vendor/localShell.cjs` 一致，离线 / 发布不依赖同步步骤）。
- **package.json**：
  - `files` 当前是 `["bin/", "dist/", "vendor/localShell.cjs"]`（只含单文件），需追加 `"vendor/gitStatus.cjs"`、`"vendor/gitOperations.cjs"`；测试件不进发布包。
  - `scripts` 追加 `"sync:git": "node scripts/sync-git.cjs"`、`"test:git": "node --test vendor/gitStatus.test.cjs vendor/gitOperations.test.cjs"`；`"test"` 由 `"vitest run"` 改为 `"vitest run && npm run test:git"`（依赖只需 Node ≥20，无新 devDependency）。
- **构建**：`tsconfig.json` `rootDir=src`、`include: ["src/**/*.ts", "src/**/*.tsx"]`，vendor 不参与 `tsc`；`git-ops.ts` 用 `require('../../vendor/gitStatus.cjs')`（同 `terminal-host.ts:186` 的写法，配 `// eslint-disable-next-line @typescript-eslint/no-require-imports` 与本地类型断言）；编译产物 `dist/local/git-ops.js` 向上两级正好是 `agent-cli/vendor/`。
- **引擎事实核对（已确认）**：
  - 两文件只 `require` 内置模块（`child_process` / `fs` / `path` / `readline` / `crypto`）及同目录 `./gitStatus.cjs`，无 Electron / 项目依赖；
  - `gitStatus.cjs:1524`、`gitOperations.cjs:889` 的 `module.exports` 已含全部 22 个函数（`listGitRepos / getGitStatus / refreshGitStatus / getGitFileDiff / getGitLog / getGitCommitFiles / getGitCommitFileDiff / getGitBranchCompare / getGitBranchCompareFileDiff / getGitBranches / getGitStashes / getGitRemotes / buildCommitInput / commit / pull / push / fetch / switchBranch / stashOp / discard / stage / unstage`）；
  - 单条 git 命令 60s 上限、`writeLocks`、`GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=never`、输出脱敏复用桌面同一实现；
  - 引擎支持 `MAO_TEST_GIT_TIMEOUT_MS`（测试用），随 vendor 测试件一并生效。
- **测试件与 vitest 不冲突（已核对）**：`agent-cli/vitest.config.ts` 的 `include` 只有 `['test/**/*.spec.ts', 'src/**/*.spec.ts']`，`vendor/*.test.cjs` 不会被 `vitest run` 收集；`npm test` 串联 `npm run test:git` 即可。

#### 4.2.3 能力声明

- `file-ops.ts:52`：`export const FILE_OP_CAPABILITIES = ['file_op', 'file_op_write', 'attachment_upload', 'git_op'];`
- 生效路径：`ws-client.ts:263` `capabilities: this.opts.capabilities ?? FILE_OP_CAPABILITIES`；`commands/local.ts:115` `capabilities: [...FILE_OP_CAPABILITIES, 'local_multi_session']`（交互与 daemon 共用）。
- 既有精确断言同步：`test/local-attachment-save.spec.ts:173`、`test/ws-client.spec.ts:92` → `['file_op','file_op_write','attachment_upload','git_op']`；`test/local-daemon.spec.ts:72` → `['file_op','file_op_write','attachment_upload','git_op','local_multi_session']`。
- 回滚 / 兼容：旧服务端把 capabilities 存为无白名单 `Set`（`streaming-ws-registry.ts:255`），未知能力项被忽略；能力位只能由新 CLI 主动声明，无法被旧进程伪造。

#### 4.2.4 git_* op 映射表（CLI 适配层）

> 参数归一逐项镜像 `desktop/src/utils/local-file-op.ts:81-125`（`gitOptText`：`null` → undefined，非字符串 → 「{label}不合法」；`gitReqText`：非字符串或空白 → 「缺少{label}」；`gitPaths`：`undefined` 原样保留、`null` 原样、数组校验失败 → 「文件路径列表不合法」；`gitScope`：仅 `'staged'` 为 staged，其余 all；`gitDiffScope`：仅 `'staged' | 'unstaged'`，其余 undefined；`gitLogOptions`：非对象 → `{}`，仅收 limit/offset(number)、path/keyword(string)、allBranches(boolean)）。失败降级逐项镜像 `desktop/electron/gitIpc.cjs:35-192`。

| op | 引擎调用（`workspace` 恒显式传） | 参数归一 | 失败形态（镜像 `gitIpc.cjs`） |
|---|---|---|---|
| `git_repos` | `listGitRepos(ws)` | 仅统一取 `repoPath`（本 op 不使用） | try/catch → `{ isRootGit: false, repos: [], error: e.message 或 '扫描 Git 仓库失败' }` → 失败帧 |
| `git_status` | `getGitStatus(ws, repoPath)` | `repoPath?` | catch → `{ isGit: false, remoteStatusAvailable: false, error: '读取 Git 状态失败' }` → 失败帧 |
| `git_status_refresh` | `refreshGitStatus(ws, repoPath)` | `repoPath?` | catch → `{ isGit: false, remoteStatusAvailable: false, error: '刷新 Git 状态失败' }` → 失败帧 |
| `git_file_diff` | `getGitFileDiff(ws, repoPath, path, scope)` | `path` 必填；`scope` → staged / unstaged / undefined | catch → 降级 diff `{ path, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '读取 Git diff 失败' }` → 成功数据透传 |
| `git_log` | `getGitLog(ws, repoPath, options)` | `options` 归一为对象（缺省 `{}`） | catch → `{ error: '读取提交历史失败' }` → 失败帧 |
| `git_commit_files` | `getGitCommitFiles(ws, repoPath, hash)` | `hash` 必填 | catch → `{ error: '读取提交文件清单失败' }` → 失败帧 |
| `git_commit_file_diff` | `getGitCommitFileDiff(ws, repoPath, hash, path, oldPath?)` | `hash` / `path` 必填；`oldPath?` | catch → 降级 diff + `unavailableReason: '读取提交 diff 失败'` → 成功数据 |
| `git_branch_compare` | `getGitBranchCompare(ws, repoPath, base, target)` | `base` / `target` 必填 | catch → `{ error: '读取分支对比失败' }` → 失败帧 |
| `git_branch_compare_file_diff` | `getGitBranchCompareFileDiff(ws, repoPath, base, target, path, oldPath?)` | `base` / `target` / `path` 必填；`oldPath?` | catch → 降级 diff + `unavailableReason: '读取分支 diff 失败'` → 成功数据 |
| `git_branches` | `getGitBranches(ws, repoPath)` | `repoPath?` | catch → `{ error: '读取分支列表失败' }` → 失败帧 |
| `git_stashes` | `getGitStashes(ws, repoPath)` | `repoPath?` | catch → `{ error: '读取 stash 列表失败' }` → 失败帧 |
| `git_remotes` | `getGitRemotes(ws, repoPath)` | `repoPath?` | catch → `{ error: '读取远端列表失败' }` → 失败帧 |
| `git_commit_input` | `buildCommitInput(ws, repoPath, scope)` | `scope` → staged / all | 不 catch（异常 → 失败帧）；`scope === 'staged'` 无暂存变更 → 引擎返回 `{ error: '没有已暂存的更改' }` → 失败帧 |
| `git_commit` | `commit(ws, repoPath, message, scope)` | `message` 必须是字符串（**空串放行**，由引擎 `validateCommitMessage` 返回 `success:false`） | 不 catch；返回 `GitOperationResult`（含 `conflict` / `stashRef` / `branch`） |
| `git_pull` | `pull(ws, repoPath)` | — | 不 catch；返回 `GitOperationResult` |
| `git_push` | `push(ws, repoPath)` | — | 不 catch；返回 `GitOperationResult` |
| `git_fetch` | `fetch(ws, repoPath)` | — | 不 catch；返回 `GitOperationResult` |
| `git_switch_branch` | `switchBranch(ws, repoPath, branch, create)` | `branch` 必填；`create === true`（缺省 false） | 不 catch；返回 `GitOperationResult` |
| `git_stash_op` | `stashOp(ws, repoPath, action, ref)` | `action ∈ apply / pop / drop`（否则「stash 操作类型无效」）；`ref` 必填 | 不 catch；返回 `GitOperationResult` |
| `git_discard` | `discard(ws, repoPath, paths ?? null, expectedDigest?)` | `paths`：`undefined → undefined` 经 handler 口径 `?? null` 变 null（= 全部，须带 digest）；`expectedDigest?` | 不 catch；返回 `GitOperationResult` |
| `git_stage` | `stage(ws, repoPath, paths)` | **`paths` 原样透传**（`undefined` 保持 undefined，引擎拒绝缺省；绝不 `?? null`） | 不 catch；返回 `GitOperationResult` |
| `git_unstage` | `unstage(ws, repoPath, paths)` | 同上 | 不 catch；返回 `GitOperationResult` |

- `workspace` 由 `LocalExecutor.resolveWorkspace` 取得并显式传入，不依赖任何 `getWorkspace()` 缺省；`repoPath` 允许空（工作区根），非空须一级子目录——最终由引擎 `resolveRepoDir` 把关（与桌面 / 服务端同一权威校验）。
- **`repoPath` 归一位置**：桌面 `runGitOp` 在 `switch` 之前统一 `const repoPath = gitOptText(params.repoPath, '仓库路径')`（`null` → undefined，非字符串 → 「仓库路径不合法」），22 个 op 一律先过这一步，`git_repos` 也不例外。适配层须照抄这个顺序（先归一 `repoPath` 再分发），否则 `git_repos` 携带非法 `repoPath` 时行为与桌面分叉。
- **读 op 降级文案口径**：表里的默认文案在 `gitIpc.cjs:35-192` 实际都是 `e.message || '<默认>'`（如 `e.message || '扫描 Git 仓库失败'`、`e.message || '读取 Git 状态失败'`），适配层要沿用同一口径，不能写死固定文案（否则真实 git 报错被抹掉）；写 op 不 catch，异常沿 `executeFileOp` 外层 catch 成失败帧（与 IPC reject 同款）。
- **未知 `git_*` op 兜底**：`op.startsWith('git_')` 会把未知 git op（例如后端将来新增）送进 `runGitOp`；`runGitOp` 必须有自己的 `default` 分支抛「当前客户端不支持远程 Git 操作」（桌面 `local-file-op.ts` 同文案），不能落到 `runOp` 的「不支持的文件操作类型」。
- `git_discard` 与 `git_stage / git_unstage` 的 `paths` 缺省语义不同，**必须分别实现**（桌面 `gitIpc.cjs:181-191` 口径）：`discard` handler 有 `paths ?? null`；`stage / unstage` handler 原样透传；漏掉任一侧都会把「缺参」放大成「全部暂存 / 全部丢弃」或退化报错。

#### 4.2.5 帧构建（`buildGitFrame`，镜像桌面 `local-file-op.ts:230-267`）

`executeFileOp`（`file-ops.ts:300-332`）改为：

```ts
const data = await runOp(request, options);          // 异常仍走 catch → 失败帧
if (isGitRemoteOp(op as LocalFileOp)) {
  return buildGitFrame(base, op as RemoteGitOp, data);  // 见下
}
// 既有文件 op 逻辑逐字保留：{ error } → 失败帧；700KB 预检
```

`buildGitFrame(base, op, data)` 语义（与桌面逐条同序）：

1. **写结果优先**：`data` 为对象且 `typeof success === 'boolean' && typeof operation === 'string'`（`GitOperationResult`）→ **成功帧原样透传**（`success:false` 也走成功帧，保留 `error / conflict / stashRef / branch / ...`）；必须先于 `{ error }` 规则。
2. **读类失败**：非 `GitOperationResult` 且对象带字符串 `error`（如 `{ error }`、`{ isGit:false, ..., error }`、`{ isRootGit:false, repos:[], error }`）→ `ok:false, error` 失败帧。降级 diff 对象只带 `unavailableReason`、无 `error` 字段 → 自然落入成功数据透传。
3. **帧预算**：构造 `{ ...base, ok: true, data }`，按 `Buffer.byteLength(JSON.stringify(frame), 'utf8')` 与 `GIT_OP_MAX_FRAME_BYTES = 3 * 1024 * 1024` 比较（与 `file-ops.ts:324` 现有度量方式一致；不能用字符串 `length`）。
   - 非 diff op 超限 → `{ ...base, ok: false, error: 'Git 返回数据过大（{op}），请缩小查询范围后重试' }`。
   - diff 类（`git_file_diff` / `git_commit_file_diff` / `git_branch_compare_file_diff`）：对 `beforeContent` / `afterContent` 按 UTF-8 安全（不切开代理对）从尾部二分截断，置 `truncated: true`，直到整帧 ≤ 3MB；两侧都截到空仍超 → 失败帧 `'Git 差异内容过大，请在桌面客户端查看'`（文案与桌面一致，用户视角统一）。
4. 超限与截断只影响回帧内容，不抛错、不断连（服务端入站上限 4MB）。

#### 4.2.6 信任边界、安全与并发

| 风险面 | 防护（全部复用现状 / 引擎） |
|---|---|
| 服务端下发越界 workspace | `executor.ts:918` `resolveWorkspace`：交互模式必须在本地工作区内（`isWorkspaceWithin`），daemon（`workspacePolicy:'session'`）必须是绝对路径且为已信任会话工作区（`executor.ts:283`）；与文件 op 同一条门禁，git op 不新增绕过路径 |
| `repoPath` 越界 / 逃逸 | 引擎 `resolveRepoDir`（同 `gitStatus.cjs:375` 语义）：只接受工作区或一级子目录名，拒绝 `..` / 绝对路径 / 盘符 |
| 分支 / ref / hash / path 注入 | 引擎 `isValidBranchName` / `resolveSwitchTarget` / 参数数组 + `windowsHide` + `GIT_TERMINAL_PROMPT=0`，无 shell 拼接（与桌面同一实现） |
| 路径列表滥用 | 引擎 `MAX_PATH_LIST = 1000`、`GIT_LITERAL_PATHSPECS=1`、`expectedDigest` 校验；`stage / unstage` 缺参拒绝 |
| 大帧撑爆 WS | 3MB 预算 + diff 截断 + 失败帧兜底（§4.2.5）；远小于 4MB `maxPayload` |
| 凭据 | 设备本机 git 凭证；引擎输出 URL 脱敏（`sanitizeRemoteError`）；CLI 不注入 token / 不下发 askpass；错误文案原样透传 |
| 并发写同一仓库 | 单进程内 `gitOperations.cjs` `writeLocks` + git `index.lock`；同机同时跑 daemon 与交互 `local` 时由 `index.lock` 冲突文案兜底（与桌面多窗口现状一致；不做跨进程锁，§9-3） |
| 旧端兼容 | 旧 CLI 不声明 `git_op` → 不投递、`cliOnly` 文案；旧 electron 不声明 → 不参与 `git_op` 候选；新 CLI 连旧后端 → 多声明项被忽略 |

#### 4.2.7 回帧出站：绕开 `ws-client` 的序列化截断层（评审补充）

`agent-cli/src/ws/ws-client.ts` 的 `send` / `sendReliable` 在 `ws.send` 之前统一走 `serializePayload(payload, WS_TRUNCATE_AT_BYTES=900KB, WS_MAX_PAYLOAD_BYTES=1MB)`（`src/ws/constants.ts`）：整帧超 1MB 时被替换成 `{ type, truncated: true, marker }` 存根。现行帧都在线下（`file_fetch_result` 分片 < 900KB、文件 op 帧 ≤ 700KB），所以没踩过；git 帧的 3MB 预算会直接撞上：

- 900KB ~ 1MB：进截断分支，但 git 数据字段（`beforeContent` / `afterContent` / `commits`）不在 `serializePayload` 的键名单（`result / content / error / arguments / preview`）里，一般原样通过（`GitOperationResult` 的 `error` 若很长才会被截到 1000 字符 + 标记）；
- **> 1MB（如 1~3MB 的 diff 帧）：整帧被替成存根，`requestId` 丢失** → 服务端 `RemoteFileProxyService.complete()` 匹配不到 pending → 前端白等到 20s（diff 档）/ 140s（refresh 档）才看到超时文案；
- 桌面端 `useStreamWS.ts` 的 `sendReliable` 是 `socket.send(JSON.stringify(msg))` 直发，没有这一层；CLI 必须显式对齐「不截断」。

落地方式（二选一，推荐 A）：

- **A（推荐）**：`WsClient.sendReliable(payload, options?: { raw?: boolean })`——`raw: true` 时跳过 `serializePayload`，直接 `ws.send(JSON.stringify(payload))`；`executor.onFileOpRequest` 回 `file_op_result` 帧（与 `failFileOp`）传 `{ raw: true }`。其它帧（`tool_result` / `file_fetch_result` / `delivery_read_result` / `tool_approval` …）保持现状零变化。
- **B**：`serializePayload` 对 `payload.type === 'file_op_result'` 直接返回 `JSON.stringify(payload)`（改动最小，但把帧类型语义塞进序列化工具里）。

上界仍由设备端自担保：git 帧 ≤ `GIT_OP_MAX_FRAME_BYTES` 3MB（`buildGitFrame` 预检 + diff 截断 + 失败帧兜底），文件 op 帧 ≤ 700KB，均低于服务端 `attach-websocket.ts:27` 的 4MB `maxPayload`（同一份 `JSON.stringify` 度量，无二次膨胀）。`raw` 只撤掉 CLI 单方面的 900KB / 1MB 二次限制，不放松任何上限。

### 4.3 错误契约与用户文案（CLI 执行端下保持不变）

| 情形 | 服务端返回 | 前端表现 |
|---|---|---|
| 设备业务失败（`success:false`，含 `conflict` / `stashRef`） | `code=0`，`data` 为结果对象 | 现有操作提示 / 冲突条（与桌面执行端一致） |
| 读接口 `{error}`（含引擎异常降级） | `BusinessException(2001, error)` | 视图内错误 + 重试（现有逻辑） |
| diff 降级 `{unavailableReason}` | `code=0` 原样 DTO | diff 视图显示原因 |
| diff 被 3MB 截断 / 超限失败 | `code=0 truncated:true` / `BusinessException(2001, 文案)` | 现有「已截断」/ 错误提示 |
| 设备离线 / 旧桌面壳 / 旧 CLI | `BusinessException(2001, ...)`（`offline` / `noCapable` / `cliOnly` 文案原文） | 同上；旧 CLI 文案保留「由终端 CLI（mao-agent）执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务」 |
| 新 CLI 已声明 `git_op` | `delivered` → 正常读写 | Git Tab、摘要、管理器全部可用（无需前端改动） |
| 等待超时 / 在途断连 | 现有 `RemoteFileProxyService` 文案 | 同上 |

- 超时档不变：`RemoteFileProxyService` `OP_TIMEOUT_MS`（20s~140s）覆盖 CLI 引擎单命令 60s 上限；前端 axios timeout 表（主方案 §4.4.3）不变，CLI 与桌面共用同一预算。

### 4.4 兼容与发布顺序

1. 后端先发（本方案对后端只有注释 / 测试，旧版后端已具备全部运行能力，不阻塞）。
2. 发 `mao-agent` 新版本（`npm run build` 后按既有 CLI 发布流程出包；`dist` + `vendor/gitStatus.cjs` + `vendor/gitOperations.cjs` 随包）。
3. 桌面端 / Web / 安卓 dist 无需重发；服务端分流与前端 provider 对执行端类型透明。

## 5. 落地清单

**CLI 执行端（agent-cli）**

| 文件 | 类型 | 内容 |
|---|---|---|
| `vendor/gitStatus.cjs`、`vendor/gitOperations.cjs` | 新增（同步产物） | 从 `desktop/electron/` 原样拷贝的 Git 引擎（22 个导出函数） |
| `vendor/gitStatus.test.cjs`、`vendor/gitOperations.test.cjs` | 新增（同步产物） | 引擎原 `node --test` 测试，`npm run test:git` 回归（不进发布包） |
| `scripts/sync-git.cjs` | 新增 | Node fs 拷贝 4 文件到 `vendor/`；失败 exit 1 |
| `src/local/git-ops.ts` | 新增 | `RemoteGitOp` 清单、`isGitRemoteOp`、参数归一工具、`runGitOp`（22 op 分发 + `gitIpc.cjs` 同款 try/catch 降级）、`buildGitFrame`（`success/operation` 透传、`{error}` 失败帧、`unavailableReason` 透传、3MB + diff 截断）、`GIT_OP_MAX_FRAME_BYTES` |
| `src/local/file-ops.ts` | 改 | `LocalFileOp` 并入 `RemoteGitOp`；`FILE_OP_CAPABILITIES` 追加 `'git_op'`；`runOp` 在 `attachment_upload` 之后、workspace 校验之后分派 `op.startsWith('git_')` → `runGitOp`；`executeFileOp` 对 git op 走 `buildGitFrame`，文件 op 的 700KB 与错误规则逐字保留 |
| `src/ws/ws-client.ts` | 改 | `sendReliable(payload, options?: { raw?: boolean })`：`raw: true` 跳过 `serializePayload` 直发 `JSON.stringify`（§4.2.7 / D11）；默认路径逐字不变 |
| `src/local/executor.ts` | 改 | `onFileOpRequest` 回 `file_op_result` 帧（及 `failFileOp`）传 `{ raw: true }` |
| `package.json` | 改 | `files` 追加两个 vendor 引擎文件；`scripts` 追加 `sync:git` / `test:git`，`test` = `vitest run && npm run test:git` |
| `test/local-git-ops.spec.ts`（新） / `test/local-executor.spec.ts` / `test/local-attachment-save.spec.ts` / `test/local-daemon.spec.ts` / `test/ws-client.spec.ts` | 测 | 见 §7（`test/local-file-ops.spec.ts` 不改，仅回归） |

**后端（backend-ts，仅注释与测试）**

| 文件 | 类型 | 内容 |
|---|---|---|
| `src/session/ws/streaming-ws-registry.ts` | 改（注释） | `git_op` 分支与 `FileCapableDelivery` 注释补充「CLI 可声明 `git_op`」 |
| `src/session/ws/streaming-ws-registry.spec.ts` | 测 | 新增 2 条矩阵：仅 CLI 声明 `git_op` → `delivered`；旧 electron + CLI 声明 `git_op` → `delivered` 给 CLI；现有 6 条（含旧 CLI → `cliOnly`）不动 |

**CI（`.github/workflows/ci.yml` 的 `agent-cli` job，评审补充）**

| 文件 | 内容 |
|---|---|
| `.github/workflows/ci.yml` | 在既有 `cmp desktop/electron/localShell.cjs agent-cli/vendor/localShell.cjs` 之后补 `cmp desktop/electron/gitStatus.cjs agent-cli/vendor/gitStatus.cjs`、`cmp desktop/electron/gitOperations.cjs agent-cli/vendor/gitOperations.cjs`（两份 `*.test.cjs` 同法，防测试件漂移）；既有 `npm pack --dry-run` 步骤顺带确认 `vendor/gitStatus.cjs`、`vendor/gitOperations.cjs` 出现在包清单里 |

**文档 / CHANGELOG**

| 文件 | 内容 |
|---|---|
| `changelog/unreleased/2026-12-30-cli-executor-git-op.md` | CLI 执行端支持 LOCAL 远程 Git（`git_op` 能力 + `git_*` op）；旧版 CLI 仍提示不支持 |
| `skills/mao-cli/reference/mao-agent.md` | 移除「mao-agent 执行端本期不支持远程 Git」，改为支持说明（依赖设备本机 git 与凭证） |
| `skills/mao-cli/reference/desktop.md` | LOCAL 段落注明：执行端可为含 `git_op` 的桌面端或新版 `mao-agent` |
| `docs/plan/2026-12/2026-12-30-local-git-remote-proxy-technical-design.md` | §9-1 标注「已由 2026-12-30-local-git-cli-executor-technical-design.md 落地」；§2.2 / D13 的「不做 CLI」注记回链 |

**不改**：`desktop/electron/*`（含 `gitStatus.cjs` / `gitOperations.cjs` / `gitIpc.cjs`）、`desktop/src/**`、`backend-ts/src/file/*`、数据库 / 契约（`@mao/contracts`）、Git UI 与文案、超时表。

## 6. 风险与回归护栏

| 风险 | 影响 | 缓解 |
|---|---|---|
| vendor 引擎与 desktop 漂移 | 两端同 op 行为 / 文案分叉 | `sync:git` 单向同步 + `test:git` 跑同一套引擎单测；CLI 适配层另用与桌面同源的向量做 parity 断言；改动引擎必须先改 desktop 再 sync |
| 桌面回归 | 复用同一引擎但改动其导出时 CLI 可能滞后 | 本方案不改 desktop；sync 只读；`test:git` 与 desktop `test:unit`（`electron/*.test.cjs`）两道门 |
| 写结果被 `{error}` 规则误吞 | `conflict` / `stashRef` / `branch` 丢失，冲突条退化为普通错误 | `buildGitFrame` 先判 `success + operation`（§4.2.5-1）；单测覆盖 `{success:false, operation:'pull', error, conflict:true, stashRef}` 成功帧原样 |
| `stage / unstage` 缺参被兜底成 `null` | 误把缺参放大成「全部暂存 / 全部取消暂存」 | 适配层明确：`gitPaths` 的 `undefined` 原样透传；仅 `git_discard` 按 `gitIpc.cjs` 口径 `?? null`；单测逐条断言 |
| 帧超 4MB 断连 | 大 diff / 日志打断连接 | `buildGitFrame` 3MB 预检 + diff 截断 `truncated:true` + 非 diff 失败帧；断言超限走失败帧而非超限帧 |
| **出站大帧被 `ws-client` 的 `serializePayload` 替成存根**（评审补充） | 1~3MB 的 git 帧丢 `requestId`，服务端匹配不到 pending，前端白等到 20s / 140s 超时（§4.2.7） | `sendReliable(..., { raw: true })` 只对 `file_op_result` 帧跳过序列化截断；单测断言 2~3MB 帧整帧发出、默认路径仍保留截断行为 |
| **CLI 设备未安装 git / 不在 PATH**（评审补充） | 全部 git op 读接口失败（`spawn git ENOENT` 之类英文原文）、写 op `success:false` | 引擎 `runGit` 已有 `child.on('error')` → `exitCode 127` 处理，错误原文透传；`skills/mao-cli/reference/mao-agent.md` 注明「依赖设备本机可用 `git` 与凭证」 |
| `git_commit` 空串被本地拦截 | 与主方案「空串直接下发、引擎返回 `success:false`」不一致 | 只要求 `typeof message === 'string'`，空串放行；单测断言下发 `''` 且帧为成功数据（`success:false` 原样） |
| 读类降级 diff 被当失败 | `unavailableReason` 视图退化为通用错误 | 降级对象无 `error` 字段，只带 `unavailableReason` → 成功数据透传；单测覆盖三类 diff op 的降级形态 |
| 旧 CLI / 旧桌面壳 / 旧后端组合误投或误报差 | 用户看到错误文案或白等 | 投递由 `git_op` 声明决定，旧端永不命中；矩阵见 §4.1；旧后端忽略未知能力项（`:255`）；不新增待超时的投递路径 |
| Windows 平台差异 | 引擎路径 / CRLF / CRLF 测试失败 | 引擎单测本身在 Windows 跑过；`sync-git.cjs` 用 Node 而非 `cp`；`test:git` 在桌面同款 `node --test` 调用方式下运行 |
| CLI 无 git 凭证 | `git_pull` / `git_push` / `git_fetch` / `git_status_refresh` 失败 | 与桌面 D11 / LOCAL 现状一致：报引擎既有认证失败文案（原文透传）；文档提示需配置本机 credential helper；askpass 注入列 §9-2 |
| 同机 daemon + 交互 `local` 同时操作同一仓库 | 并发写冲突 | 引擎单进程 `writeLocks` + git `index.lock` 错误透传；不做跨进程锁（与桌面多窗口现状一致，§9-3） |
| CLI 测试变长 | `npm test` 耗时增加 | `test:git` 与 vitest 分跑但同一命令串联；引擎单测耗时与 `desktop` `test:unit` 相同量级；不纳入发布包 |

## 7. 测试要点

**agent-cli（`cd agent-cli && npm run build && npm test`）**

1. `test/local-git-ops.spec.ts`（新）：
   - 22 个 op 的映射表：每个 op 调到的引擎函数与参数（用真实临时 git 仓库或引擎模块 mock；至少覆盖 `repoPath` 空 / 一级子目录、`scope`、`create`、`stash action/ref`、`oldPath`、`log options` 归一）；
   - 参数校验：缺必填（`path` / `hash` / `branch` / `ref` / `message`）、非法 `action`、`paths` 非数组 / 非字符串项、`expectedDigest` 非法 → 失败帧文案与桌面一致；
   - 失败降级形态：读 op 异常（mock 引擎抛错）→ `{error}` 形态与三条降级 diff（`unavailableReason`）；写 op 异常直接冒泡；
   - `buildGitFrame`：读类 `{error}` → 失败帧；`GitOperationResult(success:false, error, conflict:true, stashRef)` → 成功帧原样；`unavailableReason` → 成功帧；diff 帧超 3MB → 截断 + `truncated:true`（UTF-8 多字节边界不切开代理对）；非 diff 超 3MB → 失败帧文案；
   - `git_commit` 空串消息放行、缺消息报 `缺少提交信息`；`git_stage` / `git_unstage` 的 `paths: undefined` 不变成 `null`；`git_discard` 的 `paths: undefined` 按引擎口径成 `null`；
   - `repoPath` 归一先行：`git_repos` 携带非字符串 `repoPath` → 抛「仓库路径不合法」（与桌面同序）；未知 `git_*` op（如 `git_future_op`）→「当前客户端不支持远程 Git 操作」；
   - 读 op 异常降级保留 `e.message`（非固定文案）：mock 引擎抛 `boom` → 形态为 `{ error: 'boom' }`。
2. `test/local-file-ops.spec.ts`（不改，仅回归）：文件 op 既有 19 个用例全回归；未知 op 仍报「不支持的文件操作类型」；git op 的 `executeFileOp` 行为断言放 `test/local-git-ops.spec.ts`（含 3MB 预算不走 700KB 文案）。
3. `test/local-executor.spec.ts`：`file_op_request` 携带 `op: 'git_status'` / `git_commit` 时回 `file_op_result` 帧（`ok:true, data`），且 `resolveWorkspace` 越界仍被拒（错误帧）；`test/local-daemon.spec.ts`：daemon auth 帧 capabilities 含 `git_op` 且仍以 `local_multi_session` 结尾。
4. `test/local-attachment-save.spec.ts:173`、`test/ws-client.spec.ts:92`、`test/local-daemon.spec.ts:72` 精确数组断言按 §4.2.3 更新；另在 `test/ws-client.spec.ts` 覆盖 `sendReliable` 的 `raw` 选项（默认仍走 `serializePayload`，>1MB 仍被存根替换；`{ raw: true }` 下 2MB 帧整帧发出、`requestId` 保留），`test/local-executor.spec.ts` 断言 `file_op_request` 回帧以 `raw` 发出（1.5MB diff 帧原样回帧）。
5. `npm run test:git`（`node --test vendor/gitStatus.test.cjs vendor/gitOperations.test.cjs`）：引擎原测试全绿。

**后端（`cd backend-ts && npm test`）**

6. `src/session/ws/streaming-ws-registry.spec.ts`：现有 `git_op` 6 条矩阵全回归（旧 CLI → `cliOnly`、旧 electron → `noCapable`、无连接 → `offline` 等）；新增「仅 CLI 声明 `git_op` → `delivered` 给 CLI」「旧 electron + CLI 声明 `git_op` → `delivered` 给 CLI」。
7. `remote-file-proxy.service.spec.ts` / `local-workspace-git.service.spec.ts` / `file.routes.spec.ts`：无代码改动，全量回归即可；CI 侧另跑 `ci.yml` agent-cli job 新增的 `gitStatus.cjs` / `gitOperations.cjs`（+ 两份 test 件）`cmp` 与 `npm pack --dry-run` 清单校验（须含两个 vendor 引擎文件，见 §5 CI 表）。

**桌面端**：无改动，`npm run build` + `vitest run` + `node --test "electron/*.test.cjs"` 回归即可。

**手工联调（必须）**

8. 仅 `mao-agent local`（交互执行端）在线：浏览器打开绑定该设备的 LOCAL 会话，Git Tab 图标与工作区 Git 摘要出现；变更 / 历史 / 分支 / Stash / 对比 / diff 可读。
9. 写操作：暂存 / 取消暂存 / 撤销（单文件 + 全部）/ 一步提交（LLM）/ 两步提交 / pull / push / fetch / 切分支 / stash / discard，结果与审计（服务端 `GIT_*`）与桌面执行端一致；推拉需设备本机 git 凭证可用。
10. 常驻 daemon（`mao-agent local --serve`）：同上；daemon auth capabilities 含 `git_op`。
11. 旧版 `mao-agent`（无 `git_op`）连接：仍看到 `cliOnly` 文案且不白等；旧桌面壳 + 新 CLI：请求落到 CLI 并可正常打开 Git。
12. 大 diff（近 512KB/侧截断边界）与 200 条 log 分页：不空白、不断连、有截断提示。

## 8. 发布与文档

1. **发布顺序**：后端（仅注释 / 测试，可随下一次常规发布）→ 新 `mao-agent` 包；桌面 / Web / 安卓 dist 无需重发。注意旧版 CLI 不会自动升级，保持 `cliOnly` 文案，直到用户升级 `mao-agent`。
2. **CHANGELOG**：`changelog/unreleased/2026-12-30-cli-executor-git-op.md`（CLI 执行端支持 LOCAL 远程 Git；旧版仍提示不支持；桌面 / 后端无行为变化）。
3. **文档同步**：`skills/mao-cli/reference/mao-agent.md`（删「本期不支持」，补「依赖设备本机 git 与凭证」）、`skills/mao-cli/reference/desktop.md`（执行端可为桌面端或新版 CLI）、主方案 §9-1 与 §2.2 / D13 回链。
4. **回滚**：纯代码回滚；删 `git_op` 能力声明或回滚 `mao-agent` 包版本即回到 `cliOnly` 现状；无 DDL、无契约、无服务端状态。

## 9. 开放问题（不阻塞主链路）

1. **引擎是否抽共享包**：目前按 `vendor/localShell.cjs` 模式同步；若后续 CLI 要扩展引擎能力（如更多 git 操作），可考虑抽 `shared/git-engine` 包避免两份文件，但改动更大，本期不做。
2. **CLI 推拉的 askpass / 会话环境**：`vendor/localShell.cjs` 已有基于会话 env bundle 的 askpass 落盘机制；若后续要支持「CLI daemon 无系统 credential helper 的登录场景」，可把会话 env bundle（或等价凭证）随 `file_op_request` 下发并注入 git 子进程 env；需评估安全面（token 落盘 / 日志脱敏）。
3. **跨进程并发锁**：同机 daemon 与交互 `local` 是两个进程，仅靠 git `index.lock`；若反馈频繁冲突，可在 `vendor/gitOperations.cjs` 外补文件锁（按仓库路径哈希），本期不做。
4. **CLI 能力细分**：若只想让 CLI 支持只读 Git，后续可拆 `git_op_read` / `git_op_write`，本期与桌面统一单能力位 `git_op`。
5. **`git_commit_input` 在 CLI 上的耗时**：大仓库变更文件多时逐文件 diff 可能接近 30s 服务端超时档（台面与桌面同一引擎）；出现实际超时反馈再评估放宽 `OP_TIMEOUT_MS.git_commit_input`（需同步前端 270s 预算）。
6. **失败帧的 error 文本无尺寸上限（评审补充）**：`GIT_OP_MAX_FRAME_BYTES` 只约束成功帧与 diff 截断；`file_op_result` 走 `raw: true` 后不再有 `serializePayload` 的 900KB / 1MB 兜底。当前不可触发（`gitStatus.cjs` 抛错均为短中文文案、`gitOperations.cjs` 的 `sanitizeError` 截到 4000 字符），且与桌面 `buildGitFrame` 行为一致；若后续引擎错误文案可能变长，需两端同时给失败帧 `error` 加上限（截断 + 标记或固定文案）。

## 10. 待评审确认点

> 评审结论（2026-12-30）：Q1~Q7 均按默认拟定采纳，无阻塞分歧；评审修正项见文首「评审结论」（关键是 D11 / §4.2.7 的出站大帧截断问题）。

| # | 确认项 | 默认拟定 |
|---|---|---|
| Q1 | vendor 引擎复制模式（而非抽共享包 / 引 simple-git） | 同意（D3 / §9-1） |
| Q2 | `npm test` 串联 `test:git`（引擎 `node --test` 单测），还是只单列 `test:git` | 串联（D9） |
| Q3 | `git_op` 同时覆盖 CLI 只读 + 写（不细分） | 同意（D2 / §9-4） |
| Q4 | 凭证沿用设备本机 git 配置，不做 askpass 注入 | 同意（D7 / §9-2） |
| Q5 | 旧 electron + 新 CLI 时投给 CLI（不再提示升级桌面） | 同意（§4.1 矩阵） |
| Q6 | 帧预算 / 截断 / 失败文案与桌面逐字一致（含「请在桌面客户端查看」） | 同意（D5） |
| Q7 | 出站大帧以 `sendReliable(..., { raw: true })` 绕开 `serializePayload`（不放宽全局 900KB / 1MB 阈值） | 同意（D11 / §4.2.7） |
