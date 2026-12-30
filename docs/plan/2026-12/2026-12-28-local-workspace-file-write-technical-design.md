# 本地任务文件管理写操作与上传技术方案（LOCAL 会话远程文件管理）

- 状态：定稿（2026-12-28 评审确认：D7=A 不做 3044、D10=B 上传与六操作同批交付、D13=A 服务端路径归一；待实施）
- 修订：2026-12-28 二次评审（按仓库现状逐条核实）：**需求与方案整体可行**；修正 5 处与代码不符的描述（CLI 能力声明位置、`ws-client` 缺省能力、上传 URL 基址、票据 TTL、`OP_LABEL` 导出）、补齐 6 项落地缺口（`jwt-hook` 免 JWT 白名单、`apiPrefix` 路径、上传批量语义、`newName` 跨平台分隔符、设备错误码白名单、上传服务文件拆分），详见 §10「评审修订记录」。
- 日期：2026-12-28
- 评审记录：2026-12-28 用户拍板 **D7=A**（LOCAL 不做 3044 冲突检测）、**D10=B**（上传与六操作同批交付，不分期）、**D13=A**（服务端路径统一归一）；其余决策 D1–D6、D8、D9、D11、D12 按本文口径。
- 关联方案：
  - [2026-11-17-local-file-tree-remote-proxy-technical-design.md](../2026-11/2026-11-17-local-file-tree-remote-proxy-technical-design.md)（**前置依赖**：`file_op_request / file_op_result` 通道、能力声明与分层投递、`sendToFileCapableDevice`；本方案是其 §2.2 排除、§9-2 列为 P2 的「写操作远程化」的立项）
  - [2026-11-18-agent-cli-file-op-technical-design.md](../2026-11/2026-11-18-agent-cli-file-op-technical-design.md)（CLI 执行端 `file-ops.ts`、`capabilities` 声明）
  - [2026-11-05-local-task-device-delegation-technical-design.md](../2026-11/2026-11-05-local-task-device-delegation-technical-design.md)（设备身份 / 会话绑定 / 定向委托 / 历史会话惰性认领）
  - [2026-11-18-local-workspace-image-render-technical-design.md](../2026-11/2026-11-18-local-workspace-image-render-technical-design.md)（按需委托读取、票据与失败文案先例）
  - [2026-11-18-local-terminal-remote-technical-design.md](../2026-11/2026-11-18-local-terminal-remote-technical-design.md)（执行端主机、用户主动操作不走工具审批的信任先例）
  - [2026-10-09-workspace-file-manager-technical-design.md](../2026-10/2026-10-09-workspace-file-manager-technical-design.md)（CLOUD 文件管理六操作 + 上传的语义 / 错误码 / 活动记录 / 前端交互全套）
- 能力底座（撰写时已在当前工作区核实，全部复用、不重写）：
  - 服务端写端点：`/v1/files/workspace-mkdir|write|rename|move|delete|copy|upload`（`backend-ts/src/file/file.routes.ts:575-706`），统一 `requireWriteWorkspace`（`:120-137`）→ 会话分支 `requireCloudWorkspace`（`:74-79`）对 LOCAL 抛 `PARAM_INVALID '本地模式不支持服务端文件管理'`
  - CLOUD 写语义：`WorkspaceWriteService`（`backend-ts/src/file/workspace-write.service.ts`）：六操作 + upload；`MAX_WRITE_CONTENT_BYTES=10MB`、`MAX_COPY_ENTRIES=10000`、`MAX_COPY_BYTES=2GB`；`OP_LABEL` 活动文案；原子写 tmp+rename；`readdir` 精确文件名比对（支持只改大小写重命名）；错误码 `WORKSPACE_TARGET_EXISTS=3045`、`PARAM_INVALID=2001`、`FORBIDDEN=1002`（`common/error-code.ts:61/63`）
  - WS 代理通道：`RemoteFileProxyService`（`backend-ts/src/file/remote-file-proxy.service.ts:10/21/53/92`）：`file_op_request / file_op_result`、pending + 超时 + `failAllForSocket` + 归一化；`RemoteFileOp = 'list'|'read'|'search'|'files'`；能力分层投递 `sendToFileCapableDevice`（`session/ws/streaming-ws-registry.ts:742`）；入站 `handleFileOpResult`（`session/ws/streaming-ws-handler.ts:1212/2722`）；auth `capabilities` 声明（`parseCapabilities`，`:1121/4717`）
  - 设备端执行器（只读）：桌面 renderer `desktop/src/utils/local-file-op.ts`（`LocalFileOp` / `FILE_OP_MAX_FRAME_BYTES=700KB` / `executeLocalFileOp`）→ `useStreamWS.ts:2197 case 'file_op_request'` → preload `electronAPI` → main；CLI `agent-cli/src/local/file-ops.ts`（`FILE_OP_CAPABILITIES=['file_op']`）+ `executor.ts:906 onFileOpRequest`（`resolveWorkspace` 信任收窄 `:283`）；daemon `DAEMON_ROUTED_EVENTS` 与 REPL 路由均已含 `file_op_request`
  - 设备端 containment 先例：`desktop/electron/localWorkspaceRead.cjs`（`resolveContainedWorkspacePath`，realpath 口径，拒绝对路径/反斜杠/`..`/空段）；`agent-cli/src/local/sandbox.ts:83 isWorkspaceWithin`（`realpathBoundary` 口径）
  - 设备端已有写原语但**不可直接复用**：`desktop/electron/localFileIpc.cjs:308 local-write-file` / `:320 local-edit-file` 走 `requestToolApproval`（每次审批）且 `resolveWorkspacePath` 对绝对路径直通；CLI `write_file` 工具走宽松路径解析（允许写工作区外）。都不是「仅会话工作区内、无审批、文件管理语义」的写入口
  - 前端写链路（全部复用、零改动或一行改动）：`desktop/src/composables/workspace-file-write.ts`（7 个写 API；`scopeFields` `:145-147` 有 `workspacePath` 用 `workspacePath` 否则 `sessionId`；`SKIP_BUSINESS_CODES=[3044,3045]`；`withPrompts` 处理 3045 覆盖确认 / 3044 强制面板；`timeout:0`）；`workspace-upload-queue.ts`（XHR multipart 上传队列）；`FileManagerPanel.vue`（`ensureWritable` `:459`、`handleFiles` `:711`，对模式无门控）/ `FileTree.vue:229 canWrite = executionMode==='CLOUD'`（LOCAL 隐藏写菜单）
  - WS 帧上限：服务端 `/ws/stream` 入站 `maxPayload: 4MB`（`backend-ts/src/session/ws/attach-websocket.ts:27`，2026-12 为直播 1080p 提高，旧文档的 1MB 已过时）；CLI `ws` 客户端默认 100MB；桌面为浏览器 WebSocket（无显式上限）。**限制只作用于设备→服务端方向**（回帧），服务端→设备请求帧不受 4MB 约束
  - 票据先例：`SendDownloadTicketService`（`backend-ts/src/file/send-download-ticket.service.ts`）无状态 HMAC 票据（`issue(fileId,userId)` / `verify` → `{fileId,userId,expiresAt}`），上传复用同范式
  - 上传 multipart：`readWorkspaceUpload`（`file.routes.ts:1176`，`part.toBuffer()` 全量读入）；全局限制 `file.maxSizeMb`（默认 1024MB）/ 500 files；`getUploadBaseUrl`（`upload.baseUrl` 设置）

- 本方案定位：让 **LOCAL 会话的「文件管理」页签与侧边栏文件树支持与 CLOUD 对等的写操作**（新建文件/文件夹、重命名、删除、移动、复制、上传）。文件仍在用户设备上，服务端不碰设备路径：**复用 `file_op_request / file_op_result` 通道，服务端按 `executionMode` 分流到「委托绑定执行端设备执行」**，设备端（Electron 主进程 / mao-agent）在会话工作区内执行并回包。**不做**服务端直读写设备路径、不做未绑定会话的广播猜测、不做工具审批、不做 Agent 写冲突 3044（设备端无服务端锁的对等物，见 D7）。

## 0. 名词约定

沿用 2026-11-05 / 2026-11-17 方案的「执行端 / 设备、发起端、设备委托、定向发送」。新增：

| 名词 | 含义 |
|---|---|
| 远程文件写 | 用户在文件管理 UI 发起、服务端经 WS 委托**绑定设备**在会话工作区内执行的写操作（mkdir/write/rename/move/delete/copy/upload） |
| 写 op | 上述 7 个 `file_op_request` 的操作名（`write` 与读 op 同名区分：以 `op` 枚举值区分，`RemoteFileOp` 联合类型扩展） |
| 工作区相对路径 | 以 `session.workspace` 为根、`/` 分隔的路径；服务端统一归一为 `/` 分隔下发（兼容 Windows `listDirectory` 返回的 `\`，见 §4.1.2） |

## 1. 需求背景

### 1.1 现象

桌面客户端（或浏览器 / 安卓）打开 LOCAL 会话 → 「文件管理」页签能正常看到列表（读：本机直连 Electron IPC 或服务端远程代理，2026-11-17 已落地）→ 点「上传文件 / 新建文件 / 新建文件夹 / 删除 / 重命名 / 移动 / 复制」立即失败：顶部 toast 与上传队列错误行都是「**本地模式不支持服务端文件管理**」（截图，`idcode.csv` 为上传失败条目）。侧边栏文件树对 LOCAL 则把写菜单整体隐藏（`FileTree.vue:229` `canWrite` 仅 CLOUD）。

### 1.2 原因（代码路径）

1. 7 个写端点统一走 `requireWriteWorkspace` → 会话分支 `requireCloudWorkspace(session)`（`file.routes.ts:74-79`）：`session.executionMode === 'LOCAL'` 直接抛 `PARAM_INVALID '本地模式不支持服务端文件管理'`。
2. LOCAL 会话的 `session.workspace` 是**设备上的绝对路径**（如 `/Users/yangjiayi/workspace`），`WorkspaceWriteService` 的 `pathSandbox.resolve + realpath + fs` 整条链路只对服务端 FS 有效；服务端若碰巧存在同路径目录还会写错机器（2026-11-17 §1.2-#4 记录过同型隐患）。
3. 2026-10-09 文件管理方案 §2.1-5「LOCAL 隔离」：写端点对 LOCAL 直接拒绝；2026-11-17 只做了只读代理（D7 只读边界），§9-2 把「写操作远程化」列为 P2 开放问题（「服务端暂存 → 设备拉取写入」+ 设备端审批复用，另立方案）——**至今未立项**。
4. 界面不一致：`FileManagerPanel.vue` 对 LOCAL 没有任何写门控（写按钮 / 右键菜单 / 拖拽上传全部可见），必然撞上拒绝提示；`FileTree.vue` 则完全隐藏写项。

### 1.3 问题

1. LOCAL 会话的文件管理只能读，不能收拾文件（新建 / 改名 / 删除 / 移动 / 复制 / 上传全不可用）。
2. 可见的写入口必然失败（文件管理页签）/ 该有的写入口被藏着（侧边栏树），前后端契约不一致。
3. 本地文件只在设备上这一事实不变 → 写必须在**绑定设备**上执行；执行端必须在线且为能识别新协议的版本；语义必须与 CLOUD 对等（冲突/覆盖/类型互斥/根保护/上限/活动记录）。

## 2. 需求描述

### 2.1 要做的

**本期范围（六操作 + 上传同批交付）**

1. **服务端 7 个写端点对 LOCAL 分流**：`/v1/files/workspace-mkdir|write|rename|move|delete|copy|upload`（upload 见 §4.5）；`resolveWriteTarget` 按 `executionMode` 分流（六操作 → 新 `LocalWorkspaceWriteService`，upload → `LocalWorkspaceUploadService`）；CLOUD 分支与 `workspacePath`（云端受管目录）分支原样不动。
2. **`RemoteFileOp` 扩展**：`'list'|'read'|'search'|'files'` + `'mkdir'|'write'|'rename'|'move'|'delete'|'copy'` + `'upload'`；超时档、能力分层投递、`file_op_result` 携带错误码 `code`。
3. **设备端桌面实现**：新 IPC `local-workspace-write` + 新可单测模块 `desktop/electron/localWorkspaceWrite.cjs`（containment + 六操作语义对齐 `workspace-write.service.ts`）；renderer `local-file-op.ts` 扩展写 op 分支与 `code` 透传；preload + `electron.d.ts` 同步。
4. **设备端 CLI 实现**：`agent-cli/src/local/file-ops.ts` 扩展六写 op（复用 executor 层 `resolveWorkspace` 信任收窄 + `isWorkspaceWithin` realpath containment）；`FILE_OP_CAPABILITIES` 加 `file_op_write`。
5. **能力声明 `file_op_write`**：新桌面 / 新 CLI 在 auth 帧声明（桌面 `useStreamWS.ts:673`；CLI 三处都要动：`local/file-ops.ts` 的 `FILE_OP_CAPABILITIES`、`ws/ws-client.ts:262` 的缺省 capabilities 改引用该常量、`commands/local.ts:114` daemon 显式列表改 `[...FILE_OP_CAPABILITIES, 'local_multi_session']`；REPL `commands/chat.ts` 不传 capabilities 走缺省自动获得）；`sendToFileCapableDevice` 增加 capability 参数，写 op 仅投给声明了 `file_op_write` 的连接（无 legacy 回退）；旧执行端（只声明 `file_op` 或未声明）→ 立即返回升级文案，不投递、不白等超时。
6. **活动记录**：服务端成功后写 `session_activity`（`type=file_user_write`，`detail_json={actor:'user',op,...}`，summary 复用 `OP_LABEL` 文案）；失败不记——与 CLOUD `WorkspaceWriteService.record` 完全同形。
7. **前端放开**：`FileTree.vue` 的 `canWrite` 去掉 CLOUD 限定（`executionMode === 'CLOUD'` → 有会话 id 即可，同时兼容 LOCAL）；`FileManagerPanel.vue` 无需改动（写入口与交互全在）；3045 覆盖确认 / 删除强确认 / 剪贴板 / 拖拽 / 写后刷新 / tab 校正 / 上传队列全部复用现码。
8. **错误码透传**：设备端失败回帧带 `code`（3045 目标已存在 / 2001 参数校验 / 1002 越界拒绝），服务端 `complete` 转 `BusinessException(code, message)`；前端 `withPrompts` 对 3045 弹覆盖确认、重放 `overwrite=true`（现码）。
9. **上传（§4.5，与六操作同批交付）**：`/v1/files/workspace-upload` LOCAL 分流：服务端暂存 + HMAC 票据 URL（独立票据实例，专用 secret 后缀 + 30 分钟 TTL）+ `jwt-hook` 免 JWT 白名单 + WS `op='upload'` → 设备按 `${apiPrefix}` 根相对路径 + 自身 API 基址解析绝对 URL，HTTP 拉取流式写盘 → 回结果 → 清理暂存；沿用覆盖确认与队列。
10. **文档**：CHANGELOG、`skills/mao-cli/reference/desktop.md` / `mao-agent.md` LOCAL 段落、2026-11-17 方案 §9-2 回链本方案。

### 2.2 不做的（本期明确排除）

- **不改 CLOUD 分支**：`WorkspaceWriteService` 行为、读端点、CLOUD 上传行为零改动（仅从 `workspace-write.service.ts` 加一行 `export OP_LABEL` 供活动文案复用）。
- **不做 3044 Agent 写冲突检测**：设备端无服务端进程锁的对等物（见 D7），`force` 入参兼容接收但不产生 3044；LOCAL 不弹「文件正在被 Agent 写入」面板。
- **不改 Agent 工具执行**：`write_file / edit_file / shell` 仍走 `tool_execute` 与原审批；用户文件写**不走** `requestToolApproval` / `evaluateApproval`（D6）。
- **不做服务端直读/直写设备路径**：服务端永不在 `session.workspace`（LOCAL）上调用服务端 fs 写接口；也不把设备路径喂给 `pathSandbox` / `WorkspaceWriteService`。
- **不做未绑定会话的广播猜测执行端**：沿用 2026-11-17 D4——`target_device_id` 为空 → 返回登记引导文案。
- **不做桌面本机直写快路径**（Electron 本机直接 IPC 写入绕过服务端）：统一走「服务端 → WS → 设备」，保证活动记录 / 错误码 / 语义单一来源；列入 §9 开放问题。
- **不做远程终端 / Git 相关**（独立方案；Git 远程代理已于 [2026-12-30-local-git-remote-proxy-technical-design.md](2026-12-30-local-git-remote-proxy-technical-design.md) 落地）；不做回收站 / 快照 / 版本历史（沿用 2026-10-09 D2）。
- **不做内嵌编辑器**、不做跨工作区 / 跨会话剪贴板（前端现状即限制同会话）。
- **不做新 UI**：复用 CLOUD 文件管理全套交互（右键菜单、拖拽、剪贴板、确认框、上传队列、进度条）。

## 3. 关键决策（2026-12-28 评审确认）

| # | 决策点 | 拟定 | 落选项与理由 |
|---|---|---|---|
| D1 | 通道 | **复用 `file_op_request / file_op_result`**，扩展 op 枚举（六写 + 上传） | 请求-响应短连接与写操作一一对应；`RemoteFileProxyService` 的 pending / 超时 / `failAllForSocket` / 归一化 / 能力分层投递全部现成。不借道 `tool_execute`（会进审批评估、工具卡、`persistToolResult`） |
| D2 | 服务端分流 | **复用既有 `/v1/files/workspace-*` URL**，`resolveWriteTarget` 按 `executionMode` 分流 | 前端写封装（`workspace-file-write.ts` 7 个 API）、覆盖/强制面板、上传队列、刷新全部零改动；CLOUD 路径隔离在原分支内，回归面最小。备选「新 `/files/local-workspace-*` 端点族」被否：前端要按模式分叉 URL 与两套 DTO |
| D3 | 能力声明 | auth `capabilities` 新增 **`file_op_write`**；写 op 仅投声明了它的连接；无 legacy 回退 | 旧桌面（11-17/11-18 版本）有 `file_op` handler 但 `runOp` 对新 op 回「不支持的文件操作类型: mkdir」——能回错误但文案误导、且白占一次往返。用能力位在服务端立即给出「请升级桌面客户端或 mao-agent」的准确文案。`file_op`（读）的档序与 legacy 回退完全不动 |
| D4 | 设备端入口 | 桌面：**新 IPC `local-workspace-write`** + 新模块 `localWorkspaceWrite.cjs`；CLI：`file-ops.ts` 扩写 op | 不复用 `local-write-file` / `local-edit-file`（走 `requestToolApproval` 每次审批 + `resolveWorkspacePath` 绝对路径直通），也不复用它俩的 `currentWorkspace` 侧写行为（`tool-execute` 会改全局状态，文件管理写不得有副作用）。新入口在 main 内自做 containment，可单测 |
| D5 | 安全边界 | **双层校验**：服务端前置（路径语法 / newName / 内容大小 / 根保护）+ 设备端 realpath containment + symlink 规则 + 类型互斥 + 原子写 | 设备端不信任服务端下发路径（与 `localWorkspaceRead` / `isWorkspaceWithin` 同口径）；服务端前置挡掉明显非法请求不浪费 WS 往返；桌面不得用 `resolveWorkspacePath`（绝对路径直通） |
| D6 | 审批 | **不走工具审批**（`requestToolApproval` / `evaluateApproval` 皆不经过）；删除强确认在前端 UI | 用户主动操作自己的设备文件（与 CLOUD 文件管理无审批、远程终端「本人登录可开 shell 不走审批」的既有信任模型一致）。信任门槛 = `requireUserId` + `requireOwnedSession` + 绑定设备；删除确认框（列路径 + 不可恢复）是唯一防线，与 CLOUD 同款 |
| D7 | Agent 写冲突（3044） | **LOCAL 不做（评审确认 A）**；`force` 参数兼容接收（不产生 3044） | CLOUD 的 3044 来自服务端进程内 `file-write-lock`（Agent `write_file/edit_file` 在服务端执行时登记在途）。LOCAL 的 Agent 工具与用户写都在设备端**同一 JS 进程**（Electron main / CLI daemon），写盘是同步/原子（tmp+rename），没有可观测的跨请求在途窗口；要做得为一套进程内锁改 `handleLocalWriteFile` / CLI 工具链，收益不抵成本。差异写入 §9 开放问题 |
| D8 | 活动记录 | **服务端统一记**：委托成功后 `activityService.record(..., 'file_user_write', target, '用户...', {actor:'user',op,...}, 'SUCCESS', null)` | 与 CLOUD `WorkspaceWriteService.record` 同表同行同文案（`OP_LABEL` 导出复用）；rename/move/copy 的 target 为 `from → to`；upload 为 dir。设备端不落库 |
| D9 | 超时 | 写 op 独立档：`mkdir/write/rename` 30s、`move/delete` 60s、`copy` 300s、`upload` 600s；读 op 15s/30s 不变 | 写 op 含盘上 IO（copy 上限 2GB / 10000 项）；`RemoteFileProxyService` 的 `OP_TIMEOUT_MS` 扩展即可；超时后 `completeToolRequestError` 语义同既有 |
| D10 | 上传（评审确认 B：与六操作同批交付） | **服务端暂存 + 设备 HTTP 拉取**：multipart 前端不变；服务端落盘暂存 → 复用 `SendDownloadTicketService` 的无状态 HMAC 票据（独立实例：专用 secret 后缀 + **TTL 30 分钟**，构造器已支持 `ttlMs` 无需改类）的 URL → WS `op='upload'` → 设备流式 GET 写盘（临时文件 + rename）→ 回结果 → 清理 | 沿用 11-17 §9-2 原文方向「服务端暂存 → 设备拉取写入」；备选「WS 分片推送」会占满共享会话流、要另做流控；「base64 塞请求帧」大文件不可行。票据无状态、绑定单文件 + userId + TTL；TTL 须显著大于 600s 上传超时（见 §4.5-4） |
| D11 | 发布顺序 | **backend-ts → desktop dist → mao-agent** | 新后端先就绪（旧执行端被能力位挡住、给升级文案）；新桌面/新 CLI 连旧后端不会收到新 op（写端点仍返回现状「本地模式不支持…」）；无坏状态 |
| D12 | 未绑定 / 离线文案 | 未绑定沿用 `REMOTE_FILE_UNBOUND_MESSAGE`（「请在桌面客户端打开一次完成登记」）；离线/旧版文案按写场景给出独立中文串（§4.1.3） | 与读侧文案体系一致、用户可行动；不改绑定语义（11-05「创建即绑定、不可改绑」） |
| D13 | 路径归一 | **评审确认 A**：服务端把入参路径**统一 `\` → `/` 后校验与下发**（拒绝对路径 / `..` / 空段 / `:` / NUL）；设备端按 `/` 分段 `path.resolve(workspace, ...segments)` | Windows 设备 `listDirectory` 返回 `path.relative` 的 `\` 分隔路径（`localFileIpc.cjs`），读侧 `resolveWithinWorkspace` 已双分隔符兼容；写侧若服务端只认 `/`，Windows LOCAL 会全挂。统一到 `/` 是最小兼容面（POSIX 上含 `\` 的文件名属边缘，与 CLOUD `joinRelative` 拆 `/|\\` 同口径） |

## 4. 详细设计

### 4.1 服务端（backend-ts）

#### 4.1.1 路由分流（`file/file.routes.ts`）

把 `requireWriteWorkspace` 拆成 `resolveWriteTarget`，返回联合类型：

```ts
type WriteTarget =
  | { kind: 'cloud'; sessionId: number; workspace: string }
  | { kind: 'local'; session: Session };

async function resolveWriteTarget(
  userId: number, sessionId: number | null | undefined, workspacePath: string | null | undefined,
): Promise<WriteTarget> {
  if (workspacePath != null && workspacePath.trim().length > 0) {
    const resolved = await workspaceOverviewService.resolveManagedPath(userId, workspacePath);
    if ('error' in resolved) throw new BusinessException(ErrorCode.PARAM_INVALID, resolved.message);
    return { kind: 'cloud', sessionId: 0, workspace: resolved.path };   // 云端受管目录（现有分支，与 LOCAL 无关）
  }
  if (sessionId == null || !Number.isFinite(sessionId)) throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少必要参数');
  const session = await requireOwnedSession(userId, sessionId);
  if (session.executionMode === 'LOCAL') return { kind: 'local', session };
  return { kind: 'cloud', sessionId: session.id!, workspace: session.workspace! };
}
```

- `requireCloudWorkspace` 保留（读端点仍用），只是写端点不再调用它。
- 七个端点（`file.routes.ts:575-706`）统一改为 `target.kind` 分流；以 mkdir 为例：

```ts
app.post('/v1/files/workspace-mkdir', async (request, reply) => {
  const userId = requireUserId(request);
  const body = bodyOf<{ sessionId?: number; workspacePath?: string; path?: string; force?: boolean }>(request);
  const target = await resolveWriteTarget(userId, body.sessionId, body.workspacePath);
  if (target.kind === 'local') {
    return sendOk(reply, await localWorkspaceWriteService.mkdir(target.session, body.path ?? '', { force: body.force }));
  }
  const data = await workspaceWriteService.mkdir(target.sessionId, target.workspace, body.path ?? '', { force: body.force });
  return sendOk(reply, data);
});
```

- `delete` 的 query 参数形态（`workspacePath` 或 `sessionId` + `path`，`file.routes.ts:616-631`）解析逻辑不动，只是同样走 `resolveWriteTarget` 分流。
- `upload` 见 §4.5。
- `FileRouteDeps` 增加 `localWorkspaceWriteService` + `localWorkspaceUploadService` + `apiPrefix: string`（`app-routes.ts` 处现成变量，用于拼上传临时下载 URL）；装配在 `app-routes.ts` 的 `registerFileRoutes` 调用处（与 `workspaceWriteService` 同批，注入 `remoteFileProxyService` / `activityService`；独立票据实例 `localUploadTickets` 同处构造，见 §4.5）。

#### 4.1.2 新服务 `LocalWorkspaceWriteService`（新文件 `file/local-workspace-write.service.ts`）

构造注入 `RemoteFileProxyService` + `ActivityService`（同 `WorkspaceWriteService` 的装配位置）。方法签名与 `WorkspaceWriteService` 同名同参，路由侧对称：

| 方法 | 服务端前置校验 | 下发 `params` | 活动记录 target / op |
|---|---|---|---|
| `mkdir(session, path, opts)` | 路径校验（§下） | `{ path }` | `path` / `mkdir` |
| `write(session, path, content, opts)` | 路径校验；`content` 必须为 string 或 null/undefined（其它类型 → 2001）；`content ?? ''` 无 `\0`、`Buffer.byteLength(content,'utf8') ≤ 10MB`（文案对齐 CLOUD：「文件内容不能包含空字节」/「文件内容超过 10MB」） | `{ path, content, overwrite }` | `path` / `write` |
| `rename(session, path, newName, opts)` | 路径校验；`newName` 用 LOCAL 版 `assertBaseName`：非空、首尾无空白、非 `.`/`..`、不含 `/`、`\`、`:`、`\0`（比 CLOUD 多禁 `\` 与 `:`：D13 已统一 `/` 为分隔符，Windows 设备上 `\` 会被 `path.join` 当分隔符造成越界，详见 §4.2.1）；源为根拒绝 | `{ path, newName }` | `from → 返回 path` / `rename` |
| `move(session, from, to, opts)` | 路径校验；`from` 为根拒绝；`to` 允许 `.`（根目录） | `{ from, to }` | `from → 返回 path` / `move` |
| `delete(session, path, opts)` | 路径校验；`path` 为根拒绝 | `{ path }` | `path` / `delete` |
| `copy(session, from, to, opts)` | 路径校验；`from` 为根拒绝；`to` 允许 `.` | `{ from, to, overwrite }` | `from → 返回 path` / `copy` |

> `upload` 不在本服务：由独立文件 `file/local-workspace-upload.service.ts` 的 `LocalWorkspaceUploadService` 负责（暂存 / 票据 / 清理 / 调 proxy 下发 `upload`，见 §4.5），本服务只做六操作。

**路径校验 `normalizeRelativePath(input)`**（服务端唯一口径，仿 `local-file-fetch.service.ts` 的 `validateRelativeImagePath` 去白名单）：

- 非字符串 / 空串 → `PARAM_INVALID '文件路径不合法'`；长度 > 512 拒（路由层上传 `dir` 缺省已归一为 `'.'`，不会传空串）。
- `input.replace(/\\/g, '/')` 归一（D13）；归一后若以 `/` 开头、含盘符 `^[A-Za-z]:`、含 `\0` → 拒。
- 按 `/` 分段：任一段为空、`..` 或含 `:` → 拒；单独的 `.` 返回 `'.'`（工作区根，后续按 op 由根保护决定是否允许）。
- 返回归一后的 `/` 分隔相对路径（`'.'` = 根）。

**单次调用流程 `run(session, op, params, recordInfo)`**：

1. 上述前置校验通过 → 调 `const data = await this.remoteFileProxy.execute(session, op, params)`。
2. `data` 形状校验：必须为 `{ path: string }`（设备端保证，防御性取 `typeof data?.path === 'string'`，否则抛 `PARAM_INVALID '操作返回异常'`）。
3. 成功后记活动（`sessionId = session.id!`）：
   ```ts
   await this.activityService.record(
     session.id!, 'file_user_write', target,
     `用户${OP_LABEL[op] ?? op}`,            // OP_LABEL 从 workspace-write.service.ts 导出复用
     JSON.stringify({ actor: 'user', op, ...(force ? { force: true } : {}) }),
     'SUCCESS', null,
   );
   ```
   `target`：rename/move/copy 用 `${normalizedFrom} → ${data.path}`，其余用 `data.path`（与 CLOUD `WorkspaceWriteService.record` 同口径）。失败不记。
   `OP_LABEL` 当前是 `workspace-write.service.ts` 内未导出的 `const`，需加 `export`（一行、不改行为；§2.2「WorkspaceWriteService 零改动」按此一处导出理解），两处同源复用，不复制一份中文表。
4. 返回 `{ path: data.path }`（rename/move/copy 的 `path` 用设备返回的最终相对路径；move/copy 的 `to` 若为已存在目录，最终路径由设备计算并返回）。

**错误**：`remoteFileProxy.execute` 抛出的 `BusinessException` 原样上抛（设备回帧 `code` 已在 `RemoteFileProxyService.complete` 映射，且只认白名单 `{2001, 3045, 1002}`，无 `code` 或白名单外一律 `PARAM_INVALID`）；文案为设备端返回的中文串（对齐 CLOUD 文案），不做二次包装。

#### 4.1.3 `RemoteFileProxyService` 扩展（`file/remote-file-proxy.service.ts`）

1. `RemoteFileOp` 联合类型追加 `'mkdir' | 'write' | 'rename' | 'move' | 'delete' | 'copy'` + `'upload'`；导出 `isWriteRemoteFileOp(op)`。
2. `OP_TIMEOUT_MS` 补写 op 档（D9）：`mkdir/write/rename: 30_000`、`move/delete: 60_000`、`copy: 300_000`、`upload: 600_000`。
3. `execute()` 投递按 op 选择能力（D3）：
   ```ts
   const capability = isWriteRemoteFileOp(op) ? 'file_op_write' : 'file_op';
   const dispatch = this.wsRegistry.sendToFileCapableDevice(target.userId, target.deviceId, event, capability);
   ```
4. 拒绝文案按读 / 写两套（其余路径：未绑定 / 超时不变）：

   | `dispatch.status` | 读 op（现状不动） | 写 op（新） |
   |---|---|---|
   | `cliOnly` | 该任务由终端 CLI（mao-agent）执行，当前版本暂不支持远程浏览本地文件，请升级 mao-agent 后重试 | 该任务由终端 CLI（mao-agent）执行，当前版本暂不支持远程管理本地文件，请升级 mao-agent 后重试 |
   | `noCapable` | 执行端客户端不支持远程浏览本地文件，请升级桌面客户端或 mao-agent 后重试 | 执行端客户端版本过旧，暂不支持远程管理本地文件，请升级桌面客户端或 mao-agent 后重试 |
   | `offline` | 执行端设备「{deviceName}」已离线，无法浏览本地文件 | 执行端设备「{deviceName}」已离线，无法管理本地文件 |

5. `complete(requestId, ok, data, code?)`：`ok=false` 时仅当 `code` 属于白名单 `{2001, 3045, 1002}`（`PARAM_INVALID` / `WORKSPACE_TARGET_EXISTS` / `FORBIDDEN`）→ `new BusinessException(code, message)`；其它整数与缺省一律 `new BusinessException(ErrorCode.PARAM_INVALID, message)`。白名单避免设备误传 `1001` 等被 `handleError` 映射成 HTTP 401 触发前端登出。
6. `normalizeResult`：写 op 原样返回 `data`（`{ path }`；不补 `workspaceRoot`、不改字段）。

#### 4.1.4 WS 入站（`session/ws/streaming-ws-handler.ts`）

- `handleFileOpResult`（`:2722`）：读 `root.code`（`typeof root.code === 'number' && Number.isInteger(root.code)`）传给 `remoteFileProxyService.complete(requestId, root.ok === true, root.ok === true ? root.data : root.error, code)`；归属校验、无 `requestId` 忽略等现状不动。

#### 4.1.5 注册表 `sendToFileCapableDevice` 能力参数（`session/ws/streaming-ws-registry.ts:742`）

签名扩为 `sendToFileCapableDevice(userId, deviceId, event, capability: 'file_op' | 'file_op_write' = 'file_op')`：

- `capability === 'file_op'`：**现码一字不动**（档 1 显式 electron → 档 2 显式 cli → 档 3 legacy electron → 档 4 `cliOnly` → 档 5 `noCapable`；11-18 的回归矩阵原样成立）。
- `capability === 'file_op_write'`：**无 legacy 档**（旧端不认识写 op，不能投）：
  1. `connections.filter(hasCapability(s, 'file_op_write'))` 中取 electron 优先、其次 cli → `delivered`；
  2. 无 capable：`connections.some(cli && !declared)` → `cliOnly`（旧 CLI）；否则 `noCapable`（有连接但都缺能力，含「只声明了 `file_op` 的 11-17/11-18 客户端」）。
- 现有调用点（`RemoteFileProxyService`）不传第四参 = `file_op`，行为不变；单测补 capability 矩阵用例。

### 4.2 桌面端（desktop，Electron 与浏览器同 dist）

#### 4.2.1 新可单测模块 `desktop/electron/localWorkspaceWrite.cjs`

仿 `localWorkspaceRead.cjs` 范式：CJS、不 `require('electron')`、主进程 IPC 薄封装 + 纯模块可单测。导出：

```js
/** @returns {Promise<{ ok: true, data: { path: string } } | { ok: false, error: string, code?: number }>} 永不抛错 */
async function executeWorkspaceWriteOp(workspace, op, params)
```

**路径解析（containment，D5）**：

- `parseRelativePath(rel)`：非字符串 / 空串 → `缺少文件路径`（`'.'` 表示根）；拒绝以 `/` 开头、盘符、反斜杠（服务端已归一，这里兜底）、分段含空段 / `..` / `:` / `\0` → `文件路径不合法`。
- `resolveTarget(workspace, rel, { keepLeafSymlink })`：
  1. `root = path.resolve(workspace)`，`rootReal = realpathSync(root)`（不存在 → `工作区路径不存在`）；
  2. `abs = path.resolve(root, ...segments)`，词法 containment：`path.relative(root, abs)` 不越界；
  3. **realpath 口径**：对已存在的最深祖先做 `realpathSync` 再拼回不存在的尾段（镜像 backend `realJoined` / CLI `realpathBoundary`），结果必须在 `rootReal` 内 —— 越界统一 `{ error: '路径访问被拒绝', code: 1002 }`；
  4. `keepLeafSymlink` 仅用于 delete（叶子是 symlink 时按链接本身处理）；其余 op 目标存在且是 symlink → `{ error: '目标是符号链接', code: 2001 }`。
- 存在性判断**用父目录 `readdir` 精确文件名比对**（`localFileIpc.cjs` 与 `workspace-write.service.ts` 同口径：macOS/Windows 大小写不敏感，`existsSync` 会把 `Foo→foo` 误判为已存在；精确比对允许只改大小写重命名）。

**六操作实现（逐条对齐 `workspace-write.service.ts`，错误文案同源；§4.4 语义矩阵）**：

- `mkdir`：`assertAbsent`（存在且非 symlink → `3045 '目录已存在'`）→ `fsp.mkdir(abs, { recursive: true })`（自动补中间父级）。
- `write`：`content ?? ''`；父目录存在则必须为目录（否则 `2001 '父路径不是目录'`）；`assertCanCreateFile`（不存在 → 建；symlink / 目录 → `2001`；存在且 `!overwrite` → `3045 '目标已存在'`）；`mkdir(dirname, { recursive: true })`；原子写：临时文件 `.mao-write-<uuid>` + `fsp.rename`。
- `rename`：`assertNewName(newName)` 文案 `名称不合法`：非字符串 / 空串 / 首尾空白 / `.` / `..` / 含 `/`、`\`、`:`、`\0` 一律拒（**不能只照抄 CLOUD 的 `assertBaseName`**：它允许 `\`，Windows 设备 `path.join(dirname, '..\\x')` 会越界）；`destRel = joinRel(dirname(rel), newName)` 再过一次 `resolveTarget(workspace, destRel)`（双保险，越界 1002）；源必须存在（`2001 '路径不存在'`）、非根（`2001 '不能操作工作区根目录'`）；`source.rel !== dest.rel` 时 `assertAbsent(dest)`（`3045 '目标已存在'`）；`assertParentDirectory(dest)`；`source.abs !== dest.abs` 才 `fsp.rename`；返回 `{ path: dest.rel }`。
- `move`：源必须存在、非根；`to` 解析后若为已存在目录（非 symlink）→ `dest = join(to, basename(source))`；同路径/同 canonical → `2001 '不能移动到自身'`；目录源且 dest 在源内 → `2001 '不能移进自己'`；`assertAbsent(dest)`；`assertParentDirectory`；`fsp.rename`；返回 dest 相对路径。
- `delete`：源必须存在（`2001 '路径不存在'`）、非根；symlink 或非目录 → `fsp.rm(abs, { force: false })`（只删链接）；目录 → `fsp.rm(abs, { recursive: true, force: false })`；返回相对路径。
- `copy`：源存在、非根；`to` 目录安置同 move；`source==dest` → `2001 '不能复制到自身'`；目录源且 dest 在源内 → `2001 '不能复制到自身内部'`；目标存在时按 CLOUD `assertCopyTarget`（symlink → 2001；类型不同 → `不能用目录覆盖文件`/`不能用文件覆盖目录`；目录或 `!overwrite` → `3045 '目标已存在'`）；`assertParentDirectory`；`measureTree`（`lstat` 不跟随 symlink）超 10000 项或 2GB → `2001 '复制内容过大，请改走下载-上传'`；复制用 `fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, force: overwrite })`（`verbatimSymlinks` 复制链接本身），中途失败 `fsp.rm(to, { recursive: true, force: true })` 清理；返回 dest 相对路径。

**其它约束**：全部 `node:fs/promises`（不阻塞 Electron 主进程）；不写 `currentWorkspace`；不调 `requestToolApproval`；不触碰 `resolveWorkspacePath`（`localRuntimePaths.cjs` 的绝对路径直通口子不得用于本模块）；`fsp` 的系统错误（`EEXIST` / `ENOTDIR` / `EACCES` / `ENAMETOOLONG` 等）在导出函数最外层统一收敛为 `{ ok:false, error: e.message || '操作失败', code: 2001 }`，不让英文 errno 帧漏到前端；`upload` op 的实现见 §4.5-7（同一模块内实现，入口按 op 分发）。

#### 4.2.2 IPC / preload / renderer

- `desktop/electron/localFileIpc.cjs` 的 `registerLocalFileIpc` 末尾注册：
  ```js
  ipcMain.handle('local-workspace-write', async (event, { workspace, op, params }) =>
    executeWorkspaceWriteOp(workspace, op, params));
  ```
- `desktop/electron/preload.cjs`（紧跟 `localReadWorkspaceBytes` `:94`）：`localWorkspaceWrite: (payload) => ipcRenderer.invoke('local-workspace-write', payload)`；`desktop/src/types/electron.d.ts` 补方法签名（`electron.d.ts:466` 附近）。
- `desktop/src/utils/local-file-op.ts`：
  - `LocalFileOp` 并上六个写 op + `upload`；`LocalFileOpResultFrame` 增可选 `code?: number`。
  - IPC 返回契约：`localWorkspaceWrite(payload)` 返回 `{ ok: true, data: { path } } | { ok: false, error: string, code?: number }`；`runOp` 写 op 分支直接返回该结果，`executeLocalFileOp` 识别 `ok === false`（或 `error` 字符串）时收敛为 `{ ok: false, error, ...(typeof code === 'number' ? { code } : {}) }`；读 op 的旧 `{ error }` 分支原样保留，读 op 无 code 不受影响。
  - 回帧预检保持 700KB（写 op 回帧只含 `{ path }`；读 op 不变）。
- `desktop/src/composables/useStreamWS.ts`：auth 帧 `capabilities`（`:673`）改为 `['file_op', 'file_op_write', 'local_multi_session']`（仅 Electron）；`case 'file_op_request'`（`:2197`）零改动（已统一走 `executeLocalFileOp`）；现有 `useStreamWS.device-auth.test.ts:100` 的期望数组同步。

### 4.3 终端 CLI（agent-cli）

- `agent-cli/src/local/file-ops.ts`：
  - `LocalFileOp` 并上六个写 op + `upload`；`FileOpResultFrame` 增 `code?: number`；失败帧带 `code`（与桌面同码表；码白名单同 §4.1.3-5）。
  - containment：`path.resolve(workspace, ...segments)` 后 `isWorkspaceWithin(abs, workspace)`（`local/sandbox.ts:83`，realpath 口径，含缺失尾段）不通过 → `路径访问被拒绝`（code 1002）；语法校验同 §4.2.1（服务端已归一为 `/`）；`rename` 的 `newName` 校验同 §4.2.1（拒 `/`、`\`、`:`、`\0`），dest 再过一次 containment。
  - 六操作实现用 `node:fs/promises`，语义 / 文案 / 码表与桌面 `localWorkspaceWrite.cjs` 同构（§4.4 语义矩阵）；`copy` 用 `fsp.cp` + `verbatimSymlinks: true`；系统 fs 错误统一收敛为 2001 + 中文/errno 文案。
  - `FILE_OP_CAPABILITIES`（`:42`）改为 `['file_op', 'file_op_write']`。
- **能力声明的三处实际落点**（原文「ws-client 缺省即取该常量 / `commands/local.ts` 零改动」不成立，已按代码核实）：
  - `src/ws/ws-client.ts:262` 现为字面量 `capabilities: this.opts.capabilities ?? ['file_op']` → 改为引用 `FILE_OP_CAPABILITIES`（从 `local/file-ops.ts` 导入，避免以后再加能力时漏改）；
  - `src/commands/local.ts:114` daemon 现硬编码 `capabilities: ['file_op', 'local_multi_session']` → 改为 `[...FILE_OP_CAPABILITIES, 'local_multi_session']`；
  - `src/commands/chat.ts`（REPL）不传 capabilities → 走 `ws-client` 缺省，自动获得 `file_op_write`，无需改；
  - 测试同步：`test/ws-client.spec.ts:92`、`test/local-daemon.spec.ts:72` 的两处期望数组补 `file_op_write`。
- `agent-cli/src/local/executor.ts`：**无结构改动**——`onFileOpRequest`（`:906`）已做 `resolveWorkspace(d.workspace)` 信任收窄 → `executeFileOp`；统一 catch 里的 `failFileOp`（`:926`）保持回无 code 失败帧即可。daemon `DAEMON_ROUTED_EVENTS` 与 REPL `session-runner` 路由均已含 `file_op_request`（同一事件，op 是在载荷里的），零改动。
- 授权：与桌面一致，**不走 `evaluateApproval`**（用户主动操作，非模型工具调用）。

### 4.4 语义矩阵（设备端实现对齐表，全部对齐 `workspace-write.service.ts`）

| 操作 | 下发 params | 成功 data | 目标已存在 | 其它规则（与 CLOUD 同款） |
|---|---|---|---|---|
| mkdir | `{ path }` | `{ path }` | `3045 '目录已存在'` | 自动补中间父级；目标是 symlink → `2001 '目标是符号链接'` |
| write | `{ path, content, overwrite? }` | `{ path }` | 默认 `3045 '目标已存在'`；`overwrite=true` 仅覆盖文件 | content ≤10MB UTF-8 且无 `\0`；父不存在自动建；目标为目录 → `2001 '不能用文件覆盖目录'`；父不是目录 → `2001 '父路径不是目录'`；原子写 |
| rename | `{ path, newName }` | `{ path }` | `3045 '目标已存在'`（只改大小写不算已存在） | 同目录改名；newName 禁空/`.`/`..`/`/`/`\`/`:`/`\0`/首尾空白（`\`、`:` 为 LOCAL 比 CLOUD 多禁）；源为根 → `2001`；源不存在 → `2001 '路径不存在'` |
| move | `{ from, to }` | `{ path }` | `3045 '目标已存在'` | `to` 是已存在目录 → 移入保留 basename；`不能移动到自身` / `不能移进自己`；源为根 → `2001`；目标父目录必须存在（`目标目录不存在`） |
| delete | `{ path }` | `{ path }` | 不存在 → `2001 '路径不存在'` | 源为根 → `2001`；目录递归删；symlink 只删链接本身 |
| copy | `{ from, to, overwrite? }` | `{ path }` | 默认 `3045 '目标已存在'`；`overwrite=true` 仅文件覆盖文件 | `不能复制到自身` / `不能复制到自身内部`；≤10000 项 / 2GB；symlink 复制链接本身；中途失败清理目标；父目录必须存在 |
| upload | §4.5 | `{ path: dir }` | 默认 `3045`；`overwrite` 仅覆盖文件 | §4.5：先全量校验（dir 目标 symlink/非目录、同批重复目标、父子冲突、类型互斥）再逐个原子写 |

- 码表：`3045` = `WORKSPACE_TARGET_EXISTS`（目标已存在）；`2001` = `PARAM_INVALID`（各类校验 / 不存在 / 类型互斥 / 上限）；`1002` = `FORBIDDEN`（越界）。与 `common/error-code.ts:61/63` 一致；回帧 `code` 只允许这三个值，服务端按 §4.1.3-5 白名单收敛。
- 设备端返回的 `{ path }` 一律 `/` 分隔（`path.relative` 结果 `split(path.sep).join('/')`），与 CLOUD `resolveWritable` 的 `rel.split(sep).join('/')` 同口径；服务端原样透传并用它拼活动 `target` / 回前端。
- 语义矩阵的单一事实来源是 `workspace-write.service.ts`（含 `assertParentDirectory` 的 symlink 父目录处理、`place()` 的 to-目录安置、`statExactAt` 的 `readdir` 精确比对等）；设备端两份实现（桌面 CJS / CLI TS）**不共享代码**（沿用 11-18 D6 口径），以同一组单测向量锚定（§7）。

### 4.5 上传（与六操作同批交付）

**前端零改动**：`uploadWorkspace`（XHR `POST /v1/files/workspace-upload`，`dir` + `relativePath` + `file`、`overwrite`/`force`）+ `workspace-upload-queue.ts` + 3045 覆盖确认重放（`withPrompts`）。已核实：队列的 `workspacePath` 只来自 `input.workspacePath`（会话内文件管理 / 侧边栏都不传），LOCAL 会话上传只带 `sessionId`；`physicalRoot` 仅用于队列 scope 键，不会发给服务端。

1. **服务端分流与新服务**：`/v1/files/workspace-upload`（`file.routes.ts:697-706`）在 `resolveWriteTarget` 分流点走 `target.kind === 'local'` → `localWorkspaceUploadService.upload(target.session, upload.dir, upload.files, { overwrite, force })`（新文件 `file/local-workspace-upload.service.ts`，与 `LocalWorkspaceWriteService` 分离，只负责上传编排；构造注入 `RemoteFileProxyService` + `ActivityService` + 上传票据实例 + `apiPrefix`）。
2. **校验**：
   - `files` 非空（`2002 缺少必要参数`）；文件数 / 单文件大小沿用全局 multipart 配置（`file.maxSizeMb` 默认 1024MB、`files:500`，既有）；
   - `dir` 走 §4.1.2 `normalizeRelativePath`（允许 `'.'`）；
   - 每个 `relativePath` 走 `normalizeUploadRelativePath`：非空、长度 ≤ 512、`\` → `/` 归一、拒绝对路径 / 盘符 / 含 NUL、分段不得为空 / `.` / `..` / 含 `:`（与 `WorkspaceWriteService.joinRelative` 同口径，只多禁段内 `:`，与读侧 `resolveContainedWorkspacePath` 一致）；
   - 服务端纯字符串检查同批 `dir + relativePath` 的重复目标（仅 `!overwrite` 时 → `3045 '目标已存在'`）与父子冲突（始终 → `2001 '上传路径互相冲突'`），同 CLOUD `upload` 口径；不碰 FS，类型互斥 / 已存在由设备端判定。
3. **暂存**：`uploadId = randomUUID()`；暂存目录 `path.join(os.tmpdir(), 'mao-local-upload', uploadId)`（`mkdir(..., { recursive: true, mode: 0o700 })`）；逐文件写 `<index>.bin`（首版：复用 `readWorkspaceUpload` 的 `Buffer` 写盘，与 CLOUD 当前内存水位一致；改流式落盘列 §9）；内存表 `stagedUploads: Map<uploadId, { userId, dir, overwrite, files: [{ relativePath, size, stagingPath }], createdAt }>`；per-user 在途上传上限 `LOCAL_UPLOAD_MAX_INFLIGHT_PER_USER = 2`（超限 `2001 '上传任务过多，请稍后重试'`）。
4. **票据**：**直接复用 `SendDownloadTicketService` 类、不改类**（构造器已支持 `(secret, ttlMs)`）：在 `app-routes.ts` 装配处新建独立实例：
   ```ts
   const localUploadTickets = new SendDownloadTicketService(
     `${cfg.jwt.secret}:local-upload-staged`,
     LOCAL_UPLOAD_TICKET_TTL_MS, // 30 分钟
   );
   ```
   `issue()` 的 `fileId` 用复合键 `${uploadId}:${index}`。**TTL = 30 分钟**（`LOCAL_UPLOAD_TICKET_TTL_MS`）：不能取 10 分钟——上传 WS 超时就是 600s，多文件顺序拉取或慢链路下票据会在请求前过期；独立 secret 后缀保证与 send-download 票据不可互用。
5. **免 JWT 的凭证下载端点** `GET /v1/files/local-upload-staged?id=<uploadId>&index=<n>&ticket=<t>`：
   - **`auth/jwt-hook.ts` 的 `isPublicPath` 必须加白名单**（镜像 send-download，原文漏了这处）：`method === 'GET' && path === '/v1/files/local-upload-staged' && hasQueryParam(rawUrl, 'ticket')` → `true`；不带 `ticket` 仍走 JWT（401）；
   - `verify(ticket)` 通过且 `claims.fileId` 等于 `${id}:${index}` → `index` 为 `0 ≤ index < files.length` 的整数 → `stagedUploads.get(id)` 命中且 `claims.userId === entry.userId` → 取 `entry.files[index].stagingPath`（**不从 query 拼路径**）→ `200`，`Content-Length: size`、`Content-Type: application/octet-stream`、`Cache-Control: no-store`，`createReadStream(stagingPath)`；
   - 任何校验失败 → HTTP **403** + 错误信封 `fail(ErrorCode.FORBIDDEN.code, '上传凭据无效或已过期')`（非 2xx 让设备直接判失败并回错误帧；不泄露暂存路径 / uploadId 是否存在）。
6. **下发**：`file_op_request` op `upload`，`params: { dir, overwrite, files: [{ relativePath, size, url }] }`。
   - `url` **不依赖 `upload.baseUrl`**（它可能是 CDN / 静态域，不保证有本端点）：服务端统一下发**带 apiPrefix 的根相对路径** `${base}/v1/files/local-upload-staged?id=..&index=..&ticket=..`（`base = apiPrefix.replace(/\/+$/, '')`，`apiPrefix` 即 `cfg.server.servlet.contextPath || '/api'`；查询参数 `encodeURIComponent`）。
   - 设备解析绝对 URL：桌面主进程 `new URL(url, apiBaseUrl())`（`src/utils/api-base.ts`，值形如 `https://host/api/v1`，split-domain 走 `VITE_API_BASE_URL` 同样成立）；CLI `new URL(url, ctx.baseUrl)`（`normalizeBaseUrl` 归一为 `https://host/api`）。两者都指向设备当前连接的同一站点，无需 `upload.baseUrl` / `site.baseUrl` 配置，也不新增服务端拼绝对 URL 的分支。
7. **设备端 `upload`**（桌面 `localWorkspaceWrite.cjs` / CLI `file-ops.ts`）：
   - **全量预校验（不写盘）**：
     - `dir`：`resolveTarget(workspace, dir)` → 已存在且 symlink → `2001 '不能上传到符号链接'`；已存在非目录 → `2001 '上传目标不是目录'`；不存在 → 稍后递归创建；
     - 每个 `relativePath`：语法校验（同 §4.5-2）→ 目标相对路径 = `joinRel(dir, relativePath)` → `resolveTarget(workspace, target)` containment（越界 1002）；父路径存在且（lstat）不是目录 → `2001 '父路径不是目录'`；目标存在：symlink → `2001 '目标是符号链接'`、目录 → `2001 '不能用文件覆盖目录'`、`!overwrite` → `3045 '目标已存在'`（`overwrite` 仅允许文件覆盖文件）；
     - 同批重复目标（canonical 相同，仅 `!overwrite` 时 → `3045 '目标已存在'`）与父子冲突（一个目标是另一个的祖先 → 始终 `2001 '上传路径互相冲突'`）——与 CLOUD `WorkspaceWriteService.upload` 同一组规则（**原文漏了这两条**）；
     - 任一失败直接回 `{ ok:false, error, code }`，不写盘。
   - **写盘**：`mkdir(dir, { recursive: true })`（不存在时）与每个目标的 `mkdir(dirname(target), { recursive: true })`；逐文件 HTTP GET（桌面主进程 / CLI 用 `fetch` + `Readable.fromWeb` 或 `node:http(s)`，边读边写同目录临时文件 `.{name}.mao-upload-<uuid>`，**不整份进内存**）→ 校验实际字节数等于 `size`（非 2xx → `2001 '上传凭据无效或已过期'`；字节数不符 → `2001 '上传内容不完整'`）→ `fsp.rename` 原子落位；单文件失败清理**当前**临时文件。
   - **失败语义对齐 CLOUD**：先全量校验、再逐个原子写；若中途 IO 失败，**已落位的前序文件保留、不回滚整批**（CLOUD 即如此，「失败不留半成品」只指单文件原子性——原文表述已修正）；覆盖文件用 rename 原子替换。
   - 成功返回 `{ path: dir === '.' ? '.' : dir }`；设备端 `upload` 同样走 2001/3045/1002 码表与中文文案，fs 系统错误按 §4.2.1 收敛。
8. **等待 / 清理**：服务端等 `file_op_result`（超时 D9 `upload: 600s`）；`finally` 删除暂存目录 + 内存表条目（`execute` 提前失败——未绑定 / 离线 / 旧版本——也走 `finally`）；入口惰性清扫 `stagedUploads` 中 `createdAt` 超过 1 小时的残留并删目录；服务启动时扫 `mao-local-upload/*`。`file_op_result` 的 `code`（3045 等）照 §4.1.3 白名单透传 → 前端弹覆盖确认 → 带 `overwrite=true` 重放整包（现码）。
9. **约束与边界**：
   - `stagedUploads` 与暂存目录在**进程内**：假设当前部署为单活实例（/opt/mao 蓝绿 9080↔9081，任一时刻只有一个实例对外），设备拉取必命中同一进程；多副本部署会 403/404，需改共享存储（见 §9-8）；
   - 客户端 XHR `abort` 不会主动中断服务端 handler：服务端仍等设备回包或 600s 超时后 `finally` 清理；设备端 HTTP 拉取由请求超时 / 断连收敛（主动取消列 §9-9）；
   - 暂存目录 0700、上传完即删；票据短时（30 分钟）、绑定单文件 + 用户；`uploadId` 用 `randomUUID()` 不可枚举。

**被否方案**：WS 分片推送（服务端→设备 512KB 分片 + 设备拼装：占满共享会话流、要另做流控与状态机）；base64 内联在 `file_op_request`（大文件不可行、请求帧 10MB+ 限制下无意义）。

### 4.6 前端（desktop，Web / Electron / 安卓共用）

- `desktop/src/components/file-browser/FileTree.vue:229`：
  ```ts
  // 现状：const canWrite = computed(() => props.executionMode === 'CLOUD' && numericSessionId.value > 0)
  const canWrite = computed(() => numericSessionId.value > 0)
  ```
  其余 `ctxCanWrite` / `canWrite` 的使用点不变（新建态无会话 id=0 仍不可写）。CLOUD 行为不变（原先 CLOUD 才有 id>0 的可写会话）。
- `FileManagerPanel.vue`：**零改动**（`ensureWritable()` `:459` = `workspaceRoot || numericSessionId > 0`，LOCAL 会话满足；写按钮 / 右键 / 拖拽 / 剪贴板 / 确认框 / 上传队列全部现码）。
- 复用不动清单：`workspace-file-write.ts` 7 个 API 与 `withPrompts`（3045 覆盖确认、3044 强制面板在 LOCAL 不会触发）；`paths-changed` tab 校正；`tree-refresh` / `useFileManager.refresh()` / `useFileBrowser.refresh()`（走 provider，LOCAL 本机 IPC 或代理读）。
- 上传队列 scope 已按 `physicalRoot`（`FileManagerPanel.queueWorkspaceRoot` / `FileTree.workspace`）归一（`workspace-upload-queue.ts`），LOCAL 与 CLOUD 同一队列逻辑。
- 单测：`FileTree` 若有 canWrite 相关断言同步更新；`FileManagerPanel` 已有用例回归。

### 4.7 数据库与契约

- **无 DDL、无 contracts 变更**：`capabilities` 是自由 `string[]`（`parseCapabilities` 只做形状校验，`:4717`），新增 `file_op_write` 无需改服务端解析；`file_op_request / file_op_result` 是普通 JSON 事件（11-17 D3/D10：不进 contracts），新增 op 与 `code` 字段不触发契约枚举收口规则。

## 5. 落地清单

| 端 / 文档 | 项 |
|---|---|
| backend-ts | `file/file.routes.ts`（`resolveWriteTarget` 分流 + 六端点 LOCAL 分支 + upload 分流 + `local-upload-staged` 端点）、`file/local-workspace-write.service.ts`（新：六 op + 路径校验 + 活动记录）、`file/local-workspace-upload.service.ts`（新：上传暂存 / 票据 URL / 清理 / per-user 上限 / 调 proxy）、`file/remote-file-proxy.service.ts`（op 联合 / 超时档 / capability 投递 / 写文案 / `complete` code 白名单 / normalize）、`session/ws/streaming-ws-registry.ts`（`sendToFileCapableDevice` capability 参数）、`session/ws/streaming-ws-handler.ts`（`handleFileOpResult` 透传 code）、`auth/jwt-hook.ts`（`local-upload-staged` 带 ticket 免 JWT 白名单）、`file/workspace-write.service.ts`（仅 `export OP_LABEL`）、`app-routes.ts`（装配两个新服务 + 新建 `localUploadTickets` 独立实例 + 传 `apiPrefix`） |
| desktop | `electron/localWorkspaceWrite.cjs`（新：containment + 六 op + upload）、`electron/localFileIpc.cjs`（注册 `local-workspace-write`）、`electron/preload.cjs` + `src/types/electron.d.ts`、`src/utils/local-file-op.ts`（写 op + code + `{ok,data|error,code}` 契约）、`src/composables/useStreamWS.ts`（auth capabilities 加 `file_op_write`）、`src/components/file-browser/FileTree.vue`（canWrite 放开 LOCAL） |
| agent-cli | `src/local/file-ops.ts`（六写 op + upload + code + containment + `FILE_OP_CAPABILITIES` 加 `file_op_write`）、`src/ws/ws-client.ts`（缺省 capabilities 改引用 `FILE_OP_CAPABILITIES`，现为字面量 `['file_op']`）、`src/commands/local.ts`（daemon 显式 capabilities 改 `[...FILE_OP_CAPABILITIES, 'local_multi_session']`）；`executor.ts` / `commands/chat.ts` / `session-runner.ts` 零改动（同事件已路由；REPL 走 ws-client 缺省） |
| contracts / 迁移 | 无变更 / 无 DDL |
| 测试 | 见 §7 |
| 文档 | `changelog/unreleased/2026-12-28-local-workspace-file-write.md`；`skills/mao-cli/reference/desktop.md` LOCAL 段（本地任务文件管理支持写操作 + 执行端版本要求）、`reference/mao-agent.md`；2026-11-17 方案 §9-2 回链本方案（按实现时口径补「已立项」） |

## 6. 风险与回归护栏

| 风险 | 护栏 |
|---|---|
| 旧执行端（11-17/11-18 桌面、11-18 之前 CLI）收到写 op 报「不支持的文件操作类型」或白等超时 | D3 能力声明 `file_op_write` + 写 op 无 legacy 档：旧端一律不投递，服务端立即回「执行端客户端版本过旧，请升级…」/「…请升级 mao-agent 后重试」；registry / proxy spec 覆盖 |
| 新客户端 + 旧后端 | 旧后端没有写 op 与分流：不会发出写 op；写端点仍返回现状「本地模式不支持服务端文件管理」（= 现状，无坏状态）；发布顺序 backend → desktop → mao-agent 保证新能力先在后端就绪 |
| 路径越界 / `..` / 绝对路径 / 盘符 / 反斜杠 / UNC | D5 双层：服务端前置语法校验（D13 归一到 `/`）+ 设备端 realpath containment（`localWorkspaceRead` / `isWorkspaceWithin` 同口径）；单测覆盖同一组向量（两端 + 后端三处） |
| 父级目录 symlink 指向工作区外（词法校验可穿） | 设备端 realpath 口径 containment（对最深已存在祖先 realpath + 拼回缺失尾段，镜像 backend `realJoined` / CLI `realpathBoundary`） |
| 目标本身是 symlink / delete 误删链接目标 | 目标存在且 symlink → 除 delete 外一律 `2001 目标是符号链接`；delete 只 `rm` 链接本身（`lstat` 判定，不跟随） |
| 桌面沿用 `resolveWorkspacePath` 的绝对路径直通口子导致任意文件写 | D4：新模块只走自己的 `resolveTarget`（相对路径分词 + realpath containment），不得调 `resolveWorkspacePath` / `local-write-file` / `local-edit-file` |
| 写请求帧过大 / 回帧超 WS 上限断连 | 服务端 `write` 内容按 `Buffer.byteLength` ≤10MB（同 CLOUD）；服务端→设备方向无 4MB 入站限制（浏览器 WS 无显式上限、CLI `ws` 默认 100MB）；写回帧仅 `{path}` / `{error,code}`，远小于既有 700KB 预检；服务端 4MB `maxPayload` 只约束设备→服务端方向 |
| 删除破坏性（物理删除、无回收站） | 前端强确认（列路径 + 目录标注递归 + 不可恢复，现码）；服务端根保护（`delete/rename/move` 源=根 → 2001）；设备端再校验根与 containment；触发链 = 本人 token + 会话归属 + 绑定设备 |
| 并发写（无 3044 锁） | D7：设备端 Agent 工具与用户写在同一 JS 进程（Electron main / CLI daemon），写盘同步/原子（tmp+rename），无跨请求在途窗口；最后写入者生效。差异记录在 §9 |
| 设备离线 / 断线 / 回包丢失 | `dispatchRequest` 投递落空立即报错；`failAllForSocket` 收敛 pending；离线文案「执行端设备「{name}」已离线，无法管理本地文件」；若写已完成但回包丢，用户重试得 `3045` → 覆盖确认可处理 |
| macOS/Windows 大小写不敏感导致「只改大小写重命名」误判已存在 | 设备端存在性判定统一用父目录 `readdir` 精确文件名比对（对齐 CLOUD `statExactAt`） |
| Windows 设备 `listDirectory` 返回 `\` 分隔路径导致写校验全拒 | D13：服务端 `\` → `/` 归一后再校验与下发；设备端按 `/` 分段解析 |
| 未绑定的历史 LOCAL 会话 / 仅 CLI 连接的设备 | 未绑定 → 沿用登记引导文案（11-17 D4）；设备在线但只有旧连接 → 升级文案（D3）；不改绑定语义 |
| 双机互看写错机器 | 写 op 定向给会话 `target_device_id` 绑定设备（`sendToFileCapableDevice` 按该设备连接扫描），不在发起端本机执行 |
| 跨端语义漂移（桌面 CJS / CLI TS 两份实现与 CLOUD 漂移） | 语义矩阵 §4.4 以 `workspace-write.service.ts` 为单一事实来源；两端单测用同一组向量（正常/冲突/类型互斥/根/越界/symlink/大小写/上限）；桌面模块与 CLI 模块文件头互指注释 |
| 上传暂存占盘 / 内存（与 CLOUD `toBuffer` 同水位） | `finally` 必删暂存；入口惰性清扫 >1h 残留 + 启动清扫；per-user 在途上传上限 2；首版与 CLOUD 同等内存口径（流式落盘列 §9）；票据 TTL 30 分钟（>2×600s 超时）、绑定单文件 + 用户 |
| 上传 URL / 免 JWT 端点漏改 | URL 用 `apiPrefix` 根相对路径 + 设备 API 基址解析（不依赖 `upload.baseUrl`）；`jwt-hook.isPublicPath` 只对带 `ticket` 查询参数的 `GET /v1/files/local-upload-staged` 放行（jwt-hook spec 覆盖带票 / 不带票两条） |
| 上传暂存表在进程内 | 当前单活蓝绿部署（9080↔9081）恰是同一进程命中；多副本化前须改共享暂存（列 §9-8，并在服务注释标注该假设） |
| 设备回帧 `code` 越界值触发 401 登出 | `RemoteFileProxyService.complete` 只接受白名单 `{2001, 3045, 1002}`，其它一律按 2001 |
| `newName` 在 Windows 上被当分隔符越界（CLOUD `assertBaseName` 允许 `\`） | 服务端 + 两端设备都拒 `/`、`\`、`:`、`\0`、`.`/`..`/首尾空白；设备端 dest 再过一次 `resolveTarget` containment |
| CLI 能力声明漂移（3 处） | `FILE_OP_CAPABILITIES` 单一常量，`ws-client` 缺省与 `commands/local.ts` daemon 列表都展开该常量；`ws-client.spec.ts` / `local-daemon.spec.ts` 断言同步 |
| 上传批量语义缺失（同批重复 / 父子冲突 / 部分失败） | 服务端纯字符串预检 + 设备端全量预检（重复 / 父子冲突 / 类型互斥 / symlink）；单文件原子写，前序已落位文件不回滚（对齐 CLOUD） |
| 上传同名重放（3045 → 覆盖确认 → 重传整包） | 与 CLOUD 现码同路径（`withPrompts` 3045 → `overwrite=true` 重放，`uploadWorkspace` 已实现） |
| CLOUD 回归 | `resolveWriteTarget` 对 CLOUD 返回原值并走原 `WorkspaceWriteService`；`requireCloudWorkspace` 保留给读端点；写端点 spec 增加「LOCAL 分支不触碰 `WorkspaceWriteService` / 读端点不触碰 proxy」断言 |
| 前端放开 `FileTree.canWrite` 误伤 CLOUD | 表达式等价放宽（`numericSessionId > 0`）；CLOUD 回归用例 |

## 7. 测试要点

**后端（`cd backend-ts && npm test`）**

1. `file.routes.spec.ts`：LOCAL 六端点走 `localWorkspaceWriteService`（mock）且 `workspaceWriteService` 不被调用；**原有用例里 LOCAL `workspace-mkdir` 断言 `本地模式不支持`（约 `:315`）改为断言走新服务**；CLOUD 六端点原路径回归；`workspacePath` 受管目录分支回归；`delete` query 形态（`workspacePath` / `sessionId`）；LOCAL upload 走 `localWorkspaceUploadService`；跨用户 403；未登录 401；缺参 `2002`。
2. `local-workspace-write.service.spec.ts`（新）：路径校验表（`..`、绝对、盘符、`\` 归一、空段、`:`、`\0`、超 512、`.` 根）；`newName` 规则（含 `\`、`:` 拒）；`write` 内容 `null`/非字符串/空串/10MB 边界/含 `\0`；根保护（delete/rename/move 源）；成功活动记录（`type=file_user_write`、`target`、`summary=用户…`、`detail_json.actor=user` / `op` / `force`；rename/move/copy 用返回 `path` 拼 `from → to`）；失败不记；设备错误码透传（3045/1002/2001，白名单外/无 code 一律 2001）；`data` 非 `{path}` 兜底；未绑定 / 离线 / 旧版本文案（proxy mock 抛出）。
3. `remote-file-proxy.service.spec.ts`：写 op 超时档（`copy` 300s 等，fake timers）；写 op 走 `file_op_write` 能力（断言传参）；`cliOnly` / `noCapable` / `offline` 写文案；`complete` 带 `code` → `BusinessException.code`；读 op 既有 11-17/11-18 用例全部回归。
4. `streaming-ws-registry.spec.ts`：`sendToFileCapableDevice` capability 矩阵——`file_op_write`：声明写能力的 electron 命中；只有声明写能力的 cli 时投 cli；electron+cli 均声明时 electron 优先；只有 `file_op`（无 write）的桌面 / CLI → `noCapable`（不投递）；legacy CLI → `cliOnly`；无连接 → `offline`；`file_op` 既有档序回归；`file_op_write` 无 legacy 回退断言。
5. `streaming-ws-handler.spec.ts`：`file_op_result` 带整数 `code` 透传 `complete`；非整数 / 缺省按原路径；归属校验不变。
6. `local-workspace-upload.service.spec.ts`（新）：暂存写盘 / 同批重复与父子冲突预检 / 票据签发（TTL 30 分钟、`fileId=uploadId:index`）/ 清理（成功、proxy 抛错、超时）/ 过期清扫 / per-user 上限 / 3045 透传 / URL 含 `apiPrefix`；`/v1/files/local-upload-staged` 端点（票据错 / 过期 / 错 index / index 非整数或越界 / 跨用户 / uploadId 不存在 → 403；正确 → 字节一致，path 不来自 query）；**`auth/jwt-hook.spec.ts`**：`GET /v1/files/local-upload-staged?ticket=...` 为公开路径、不带 `ticket` 不是公开路径（镜像 send-download 用例）。

**桌面（`cd desktop && npm run build` + 单测）**

7. `desktop/electron/localWorkspaceWrite.test.cjs`（新，对照 `workspace-write.service.spec.ts` 的语义向量）：六 op 正常；`..` / 绝对 / 盘符 / 反斜杠 / 空段；父级 symlink 逃逸（realpath 拒，1002）；目标 symlink（除 delete 外拒；delete 只删链接）；根保护；父目录不存在 / 不是目录；类型互斥（目录↔文件覆盖）；`overwrite` 语义；只改大小写 rename；`newName` 含 `\`、`:` 拒绝；copy 进自身 / 上限（`copyLimits` 可调）/ 中途失败清理；write 原子写临时文件不残留；`assertAbsent` 用 `readdir` 精确比对；upload 预检（dir symlink/非目录、同批重复、父子冲突、overwrite）与流式落盘 / size 不符 / 失败清理临时文件。
8. `src/utils/local-file-op.test.ts`：写 op 转发 `api.localWorkspaceWrite` 与成功 / 失败（带 `code`）帧；读 op 回归；`useStreamWS.device-auth.test.ts:100` 的 `capabilities` 期望改为 `['file_op', 'file_op_write', 'local_multi_session']`；浏览器不带 capabilities 用例回归。
9. `FileTree` 单测（如有 canWrite 断言）同步；`vue-tsc -b` 全量构建。

**终端 CLI（`cd agent-cli && npm run build && npm test`）**

10. `test/local-file-ops.spec.ts` 扩写 op：同组语义向量（tmp 目录）、信任根外 workspace 由 `resolveWorkspace` 拒绝、containment 越界、`newName` 含 `\`/`:` 拒绝、upload 预检与流式落盘、`code` 透传；`test/ws-client.spec.ts:92` 缺省 `capabilities` 断言改 `['file_op', 'file_op_write']`；`test/local-daemon.spec.ts:72` 断言改 `['file_op', 'file_op_write', 'local_multi_session']`；`local-executor.spec.ts` 写 op 回帧形状（含 `code`）。

**手工联调（必须）**

11. 桌面本机 LOCAL 会话：文件管理页签 + 侧边栏文件树：新建文件夹 / 新建文件、重命名（含只改大小写）、删除（强确认）、拖拽移动、剪切 / 复制粘贴、同名覆盖确认（write / copy / upload）、写后刷新、打开新建文件、轨迹面板出现「用户…」活动。
12. 浏览器 + 在线桌面设备（非本机）：同一套操作成功；设备离线 → 写场景离线文案；未绑定历史会话 → 登记引导；双机互看 → 写落绑定设备（A 机会话在 B 机打开，文件写在 A）。
13. 执行端为 mao-agent：daemon（`local --serve`）与 REPL 当前会话均可用；REPL 非当前会话按既有语义超时（11-18 方案 §6 风险表口径）。
14. 旧桌面 dist / 旧 mao-agent → 立即升级提示（不白等）；升级后恢复；CLOUD 会话文件管理（写 / 上传 / 读）全部回归。
15. 上传：单文件、多文件、目录（相对结构）、同名覆盖确认、较大文件（如 100MB）、取消、设备离线、暂存清理（上传完后暂存目录为空）。

## 8. 发布与文档

1. **发布顺序**：先 `backend-ts`（分流 + 写 op + capability 就绪），再 `bash scripts/deploy-desktop.sh`（Electron / Web / 安卓共用 dist），最后发 `mao-agent`。旧执行端被能力位挡住给升级文案；新端连旧后端降级为现状（D11）。
2. **CHANGELOG**（`changelog/unreleased/2026-12-28-local-workspace-file-write.md`）：
   - 后端：LOCAL 会话文件管理写端点（新建 / 编辑 / 重命名 / 移动 / 删除 / 复制）改为委托绑定执行端执行；`file_op_write` 能力分层投递，旧执行端返回升级提示；活动记录 `file_user_write` 同 CLOUD 口径；本地上传服务端暂存 + 执行端拉取（同批交付）。
   - 前端（桌面 / Web / 安卓）：本地任务文件管理（文件管理页签 + 侧边栏文件树）支持写操作与上传，需执行端在线且升级到对应版本。
   - 终端 CLI（mao-agent）：支持文件管理写 op（需升级）。
3. **mao-cli 文档**：`skills/mao-cli/reference/desktop.md` LOCAL 段补「本地任务文件管理支持写操作 / 上传（只作用于绑定设备工作区；需执行端在线且为新版）」；`reference/mao-agent.md` 补写 op 能力面。
4. **回滚**：代码回滚即可；无 DDL、无契约变更；上传暂存目录残留由 TTL/启动清扫兜底。

## 9. 开放问题（不阻塞主链路）

1. **桌面本机直写快路径**：Electron 既是发起端又是绑定设备时可省一次服务端往返（直连 IPC 写 + 服务端补记活动或本地回执）；为保持活动记录 / 错误码 / 语义单一来源，本期统一走服务端委托，快路径后续评估。
2. **LOCAL 的 3044 Agent 写冲突检测**：若需与 CLOUD 完全对等，可在设备端做进程内在途登记（Electron main / CLI daemon 同时被 `write_file/edit_file` 工具与 `local-workspace-write` 入口共享）；与 `shell` 的冲突仍不可覆盖（同 CLOUD 口径）。
3. **上传流式落盘与进度**：LOCAL 分支目前复用 `readWorkspaceUpload` 的 `toBuffer`（与 CLOUD 同水位内存）；可改为 `part.file` 流式写暂存；服务端 → 设备段目前无进度事件（完成才响应），是否要按字节回推进度再评估。
4. **Windows 路径分隔的长期归一**：`listDirectory`（`localFileIpc.cjs` / CLI `file-ops.ts`）在 Windows 返回 `\` 分隔的 `path`；本方案服务端做 `\` → `/` 兼容归一属权宜，读侧 `resolveWithinWorkspace` 已有同类兜底。是否统一让设备端所有 DTO 的 `path` 恒为 `/` 分隔（影响读侧既有测试）另议。
5. **未绑定历史 LOCAL 会话的写可用性**：依赖 11-05 D15 的首次执行惰性认领（桌面端打开发送一次即登记）；写入口本身不做认领；若反馈集中可评估在文件管理页签对未绑定会话展示明确的「请先在桌面端发送一条消息完成登记」引导。
6. **Agent 改文件后文件树不自动刷新**：与 2026-10-09 §7 同款边界（本期只做发起端写后 `refresh()`；`file_change` WS 订阅自动刷新留待独立小提案）。
7. **文件树 / 资产视图对 LOCAL 的「下载 / zip」**：仍维持 11-17 D7 的拒绝口径（不在本方案范围）；`bytes` 传输（分块 / 设备上报）另行评估。
8. **多副本 / 多实例下的上传暂存**：`stagedUploads` 在进程内、暂存目录在单机 `os.tmpdir()`；当前蓝绿单活部署可用，若后端水平扩容需改为共享暂存（对象存储 / 共享卷 + 跨实例索引）或改为「设备直连上传端点带票据」。
9. **上传取消的即时清理**：客户端 XHR `abort` 目前只断前端连接，服务端仍等设备回包或 600s 超时才 `finally` 清理；后续可在上传路由监听 `request.raw` 的 close/abort 主动结束 pending 并删暂存（需同时通知设备端中止 HTTP 拉取，协议另定）。

## 10. 评审修订记录（2026-12-28 二次评审）

**可行性结论：可行**。只读通道（`file_op_request/result` + `sendToFileCapableDevice` + 设备端执行器）、前端写链路（`workspace-file-write.ts` / 上传队列 / 覆盖确认）、CLOUD 写语义与票据先例均已存在且已核实；LOCAL 写只是在同一通道上扩展 op + 能力位 + 服务端分流，无架构级阻塞。按仓库代码逐条核对后，本轮对文档做了以下修正（已全部并入正文）：

1. **CLI 能力声明落点写错**：原文称 `ws-client.ts:262` 缺省取 `FILE_OP_CAPABILITIES`、`commands/local.ts` 零改动；实际 `ws-client.ts:262` 是字面量 `['file_op']`，`commands/local.ts:114` daemon 硬编码 `['file_op', 'local_multi_session']`。已改为三处（`file-ops.ts` 常量、`ws-client.ts` 缺省、`commands/local.ts` daemon 列表）并同步两处测试断言。
2. **上传端点漏了 `auth/jwt-hook.ts` 免 JWT 白名单**：`isPublicPath` 只放行 `send-download` 带 ticket 的 GET，新端点不加会 401。已补入 §4.5-5、§5、§6、§7。
3. **上传 URL 基址写错**：`upload.baseUrl` 可能是 CDN/静态域（无本端点），且 API 全部挂在 `apiPrefix`（默认 `/api`）下；原文相对路径 `/v1/files/...` 会 404。已改为 `${apiPrefix}/v1/...` 根相对路径 + 设备 `apiBaseUrl()` / `ctx.baseUrl` 解析。
4. **票据 TTL 与超时相等**：10 分钟 == `upload` WS 超时 600s，多文件顺序拉取/慢链路会在请求前过期。已改 30 分钟；并明确复用 `SendDownloadTicketService(secret, ttlMs)` 构造器建独立实例（无需改类）。
5. **`OP_LABEL` 未导出**：原文称复用但文件里是未导出 `const`。已明确需加 `export`（一行）。
6. **上传服务文件前后不一致**：§4.1.2/§5 把 upload 混在 `local-workspace-write.service.ts`，§4.5 又说独立文件。已统一为独立 `file/local-workspace-upload.service.ts`。
7. **上传批量语义缺失**：补齐设备端同批重复目标、父子冲突、dir symlink / 非目录、目标类型互斥预检；修正「失败不留半成品 = 同 CLOUD」的错误表述（CLOUD 是逐文件原子写、前序已写文件不回滚）。
8. **`newName` 跨平台越界**：CLOUD `assertBaseName` 允许 `\`，Windows 设备 `path.join` 会当分隔符（`..\x` 越界）。服务端与两端设备均补拒 `\`、`:`，设备端 dest 再过一次 containment。
9. **设备回帧 `code` 无白名单**：任意整数码若为 1001 会被 `handleError` 映成 HTTP 401 触发登出。已限定 `{2001, 3045, 1002}`。
10. **缺 `write` 的 `content` 类型校验**、**fs 系统错误收敛**、**暂存表单实例假设 / 取消清理**已分别补入 §4.1.2、§4.2.1、§4.5-9、§9-8/9；测试要点同步补 `file.routes.spec.ts` 既有 LOCAL 拒绝断言需翻转、`jwt-hook.spec.ts`、两处 CLI 能力断言、`useStreamWS.device-auth.test.ts`。

