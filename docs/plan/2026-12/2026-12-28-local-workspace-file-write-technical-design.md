# 本地任务文件管理写操作与上传技术方案（LOCAL 会话远程文件管理）

- 状态：定稿（2026-12-28 评审确认：D7=A 不做 3044、D10=B 上传与六操作同批交付、D13=A 服务端路径归一；待实施）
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

1. **服务端 7 个写端点对 LOCAL 分流**：`/v1/files/workspace-mkdir|write|rename|move|delete|copy|upload`（upload 见 §4.5）；`resolveWriteTarget` 按 `executionMode` 分流到新 `LocalWorkspaceWriteService`；CLOUD 分支与 `workspacePath`（云端受管目录）分支原样不动。
2. **`RemoteFileOp` 扩展**：`'list'|'read'|'search'|'files'` + `'mkdir'|'write'|'rename'|'move'|'delete'|'copy'` + `'upload'`；超时档、能力分层投递、`file_op_result` 携带错误码 `code`。
3. **设备端桌面实现**：新 IPC `local-workspace-write` + 新可单测模块 `desktop/electron/localWorkspaceWrite.cjs`（containment + 六操作语义对齐 `workspace-write.service.ts`）；renderer `local-file-op.ts` 扩展写 op 分支与 `code` 透传；preload + `electron.d.ts` 同步。
4. **设备端 CLI 实现**：`agent-cli/src/local/file-ops.ts` 扩展六写 op（复用 executor 层 `resolveWorkspace` 信任收窄 + `isWorkspaceWithin` realpath containment）；`FILE_OP_CAPABILITIES` 加 `file_op_write`。
5. **能力声明 `file_op_write`**：新桌面 / 新 CLI 在 auth 帧声明；`sendToFileCapableDevice` 增加 capability 参数，写 op 仅投给声明了 `file_op_write` 的连接（无 legacy 回退）；旧执行端（只声明 `file_op` 或未声明）→ 立即返回升级文案，不投递、不白等超时。
6. **活动记录**：服务端成功后写 `session_activity`（`type=file_user_write`，`detail_json={actor:'user',op,...}`，summary 复用 `OP_LABEL` 文案）；失败不记——与 CLOUD `WorkspaceWriteService.record` 完全同形。
7. **前端放开**：`FileTree.vue` 的 `canWrite` 去掉 CLOUD 限定（`executionMode === 'CLOUD'` → 有会话 id 即可，同时兼容 LOCAL）；`FileManagerPanel.vue` 无需改动（写入口与交互全在）；3045 覆盖确认 / 删除强确认 / 剪贴板 / 拖拽 / 写后刷新 / tab 校正 / 上传队列全部复用现码。
8. **错误码透传**：设备端失败回帧带 `code`（3045 目标已存在 / 2001 参数校验 / 1002 越界拒绝），服务端 `complete` 转 `BusinessException(code, message)`；前端 `withPrompts` 对 3045 弹覆盖确认、重放 `overwrite=true`（现码）。
9. **上传（§4.5，与六操作同批交付）**：`/v1/files/workspace-upload` LOCAL 分流：服务端暂存 + HMAC 票据 URL + WS `op='upload'` → 设备 HTTP 拉取流式写盘 → 回结果 → 清理暂存；沿用覆盖确认与队列。
10. **文档**：CHANGELOG、`skills/mao-cli/reference/desktop.md` / `mao-agent.md` LOCAL 段落、2026-11-17 方案 §9-2 回链本方案。

### 2.2 不做的（本期明确排除）

- **不改 CLOUD 分支**：`WorkspaceWriteService`、读端点、CLOUD 上传行为零改动。
- **不做 3044 Agent 写冲突检测**：设备端无服务端进程锁的对等物（见 D7），`force` 入参兼容接收但不产生 3044；LOCAL 不弹「文件正在被 Agent 写入」面板。
- **不改 Agent 工具执行**：`write_file / edit_file / shell` 仍走 `tool_execute` 与原审批；用户文件写**不走** `requestToolApproval` / `evaluateApproval`（D6）。
- **不做服务端直读/直写设备路径**：服务端永不在 `session.workspace`（LOCAL）上调用服务端 fs 写接口；也不把设备路径喂给 `pathSandbox` / `WorkspaceWriteService`。
- **不做未绑定会话的广播猜测执行端**：沿用 2026-11-17 D4——`target_device_id` 为空 → 返回登记引导文案。
- **不做桌面本机直写快路径**（Electron 本机直接 IPC 写入绕过服务端）：统一走「服务端 → WS → 设备」，保证活动记录 / 错误码 / 语义单一来源；列入 §9 开放问题。
- **不做远程终端 / Git 相关**（独立方案）；不做回收站 / 快照 / 版本历史（沿用 2026-10-09 D2）。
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
| D10 | 上传（评审确认 B：与六操作同批交付） | **服务端暂存 + 设备 HTTP 拉取**：multipart 前端不变；服务端落盘暂存 → 复用 `SendDownloadTicketService` 的 HMAC 票据范式（独立实例或增可选 TTL；本场景 TTL 10 分钟）的 URL → WS `op='upload'` → 设备流式 GET 写盘（临时文件 + rename）→ 回结果 → 清理 | 沿用 11-17 §9-2 原文方向「服务端暂存 → 设备拉取写入」；备选「WS 分片推送」会占满共享会话流、要另做流控；「base64 塞请求帧」大文件不可行。票据无状态、绑定单文件 + userId + TTL |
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
- `FileRouteDeps` 增加 `localWorkspaceWriteService` + `localWorkspaceUploadService`；装配在 `create-app.ts` 的 `registerFileRoutes` 处（与 `workspaceWriteService` 同批，注入 `remoteFileProxyService` / `activityService`）。

#### 4.1.2 新服务 `LocalWorkspaceWriteService`（新文件 `file/local-workspace-write.service.ts`）

构造注入 `RemoteFileProxyService` + `ActivityService`（同 `WorkspaceWriteService` 的装配位置）。方法签名与 `WorkspaceWriteService` 同名同参，路由侧对称：

| 方法 | 服务端前置校验 | 下发 `params` | 活动记录 target / op |
|---|---|---|---|
| `mkdir(session, path, opts)` | 路径校验（§下） | `{ path }` | `path` / `mkdir` |
| `write(session, path, content, opts)` | 路径校验；`content ?? ''` 无 `\0`、`Buffer.byteLength(content,'utf8') ≤ 10MB`（文案对齐 CLOUD：「文件内容不能包含空字节」/「文件内容超过 10MB」） | `{ path, content, overwrite }` | `path` / `write` |
| `rename(session, path, newName, opts)` | 路径校验；`newName` 同 `assertBaseName`（非空、首尾无空白、非 `.`/`..`、不含 `/` 与 `\0`）；源为根拒绝 | `{ path, newName }` | `from → 返回 path` / `rename` |
| `move(session, from, to, opts)` | 路径校验；`from` 为根拒绝；`to` 允许 `.`（根目录） | `{ from, to }` | `from → 返回 path` / `move` |
| `delete(session, path, opts)` | 路径校验；`path` 为根拒绝 | `{ path }` | `path` / `delete` |
| `copy(session, from, to, opts)` | 路径校验；`from` 为根拒绝；`to` 允许 `.` | `{ from, to, overwrite }` | `from → 返回 path` / `copy` |
| `upload(session, dir, files, opts)` | 见 §4.5 | §4.5 | `dir` / `upload` |

**路径校验 `normalizeRelativePath(input)`**（服务端唯一口径，仿 `local-file-fetch.service.ts` 的 `validateRelativeImagePath` 去白名单）：

- 非字符串 / 空串 → `PARAM_INVALID '文件路径不合法'`；长度 > 512 拒。
- `input.replace(/\\/g, '/')` 归一（D13）；归一后若以 `/` 开头、含盘符 `^[A-Za-z]:`、含 `\0` → 拒。
- 按 `/` 分段：任一段为空、`.`、`..` 或含 `:` → 拒（`.`/空串整体视为工作区根，单独返回 `'.'`）。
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
4. 返回 `{ path: data.path }`（rename/move/copy 的 `path` 用设备返回的最终相对路径；move/copy 的 `to` 若为已存在目录，最终路径由设备计算并返回）。

**错误**：`remoteFileProxy.execute` 抛出的 `BusinessException` 原样上抛（设备回帧 `code` 已在 `RemoteFileProxyService.complete` 映射，无 `code` 默认 `PARAM_INVALID`）；文案为设备端返回的中文串（对齐 CLOUD 文案），不做二次包装。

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

5. `complete(requestId, ok, data, code?)`：`ok=false` 时若 `code` 为整数 → `new BusinessException(code, message)`；否则沿用 `new BusinessException(ErrorCode.PARAM_INVALID, message)`。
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
- `rename`：`newName` 规则同 `assertBaseName`（文案 `名称不合法`）；源必须存在（`2001 '路径不存在'`）、非根（`2001 '不能操作工作区根目录'`）；`dest = join(dirname(source), newName)`；`source.rel !== dest.rel` 时 `assertAbsent(dest)`（`3045 '目标已存在'`）；`assertParentDirectory(dest)`；`source.abs !== dest.abs` 才 `fsp.rename`；返回 `{ path: dest.rel }`。
- `move`：源必须存在、非根；`to` 解析后若为已存在目录（非 symlink）→ `dest = join(to, basename(source))`；同路径/同 canonical → `2001 '不能移动到自身'`；目录源且 dest 在源内 → `2001 '不能移进自己'`；`assertAbsent(dest)`；`assertParentDirectory`；`fsp.rename`；返回 dest 相对路径。
- `delete`：源必须存在（`2001 '路径不存在'`）、非根；symlink 或非目录 → `fsp.rm(abs, { force: false })`（只删链接）；目录 → `fsp.rm(abs, { recursive: true, force: false })`；返回相对路径。
- `copy`：源存在、非根；`to` 目录安置同 move；`source==dest` → `2001 '不能复制到自身'`；目录源且 dest 在源内 → `2001 '不能复制到自身内部'`；目标存在时按 CLOUD `assertCopyTarget`（symlink → 2001；类型不同 → `不能用目录覆盖文件`/`不能用文件覆盖目录`；目录或 `!overwrite` → `3045 '目标已存在'`）；`assertParentDirectory`；`measureTree`（`lstat` 不跟随 symlink）超 10000 项或 2GB → `2001 '复制内容过大，请改走下载-上传'`；复制用 `fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, force: overwrite })`（`verbatimSymlinks` 复制链接本身），中途失败 `fsp.rm(to, { recursive: true, force: true })` 清理；返回 dest 相对路径。

**其它约束**：全部 `node:fs/promises`（不阻塞 Electron 主进程）；不写 `currentWorkspace`；不调 `requestToolApproval`；不触碰 `resolveWorkspacePath`（`localRuntimePaths.cjs` 的绝对路径直通口子不得用于本模块）。

#### 4.2.2 IPC / preload / renderer

- `desktop/electron/localFileIpc.cjs` 的 `registerLocalFileIpc` 末尾注册：
  ```js
  ipcMain.handle('local-workspace-write', async (event, { workspace, op, params }) =>
    executeWorkspaceWriteOp(workspace, op, params));
  ```
- `desktop/electron/preload.cjs`（紧跟 `localReadWorkspaceBytes` `:94`）：`localWorkspaceWrite: (payload) => ipcRenderer.invoke('local-workspace-write', payload)`；`desktop/src/types/electron.d.ts` 补方法签名（`electron.d.ts:466` 附近）。
- `desktop/src/utils/local-file-op.ts`：
  - `LocalFileOp` 并上六个写 op；`LocalFileOpResultFrame` 增可选 `code?: number`。
  - `runOp` 新增写 op 分支：`return await api.localWorkspaceWrite({ workspace, op, params })`；返回 `{ error, code }` 时 `executeLocalFileOp` 收敛为 `{ ok:false, error, code }`（读 op 无 code 不受影响）。
  - 回帧预检保持 700KB（写 op 回帧只含 `{ path }`；读 op 不变）。
- `desktop/src/composables/useStreamWS.ts`：auth 帧 `capabilities`（`:673`）改为 `['file_op', 'file_op_write', 'local_multi_session']`（仅 Electron）；`case 'file_op_request'`（`:2197`）零改动（已统一走 `executeLocalFileOp`）。

### 4.3 终端 CLI（agent-cli）

- `agent-cli/src/local/file-ops.ts`：
  - `LocalFileOp` 并上六个写 op + `upload`；`FileOpResultFrame` 增 `code?: number`；失败帧带 `code`（与桌面同码表）。
  - containment：`path.resolve(workspace, ...segments)` 后 `isWorkspaceWithin(abs, workspace)`（`local/sandbox.ts:83`，realpath 口径，含缺失尾段）不通过 → `路径访问被拒绝`（code 1002）；语法校验同 §4.2.1（服务端已归一为 `/`）。
  - 六操作实现用 `node:fs/promises`，语义 / 文案 / 码表与桌面 `localWorkspaceWrite.cjs` 同构（§4.4 语义矩阵）；`copy` 用 `fsp.cp` + `verbatimSymlinks: true`。
  - `FILE_OP_CAPABILITIES`（`:42`）改为 `['file_op', 'file_op_write']`；`ws-client.ts:262` 的 auth 帧 `capabilities` 缺省即取该常量（daemon 另加 `local_multi_session` 不变）。
- `agent-cli/src/local/executor.ts`：**无结构改动**——`onFileOpRequest`（`:906`）已做 `resolveWorkspace(d.workspace)` 信任收窄 → `executeFileOp`；统一 catch 里的 `failFileOp`（`:926`）保持回无 code 失败帧即可。daemon `DAEMON_ROUTED_EVENTS` 与 REPL `session-runner` 路由均已含 `file_op_request`（同一事件，op 是在载荷里的），零改动。
- 授权：与桌面一致，**不走 `evaluateApproval`**（用户主动操作，非模型工具调用）。

### 4.4 语义矩阵（设备端实现对齐表，全部对齐 `workspace-write.service.ts`）

| 操作 | 下发 params | 成功 data | 目标已存在 | 其它规则（与 CLOUD 同款） |
|---|---|---|---|---|
| mkdir | `{ path }` | `{ path }` | `3045 '目录已存在'` | 自动补中间父级；目标是 symlink → `2001 '目标是符号链接'` |
| write | `{ path, content, overwrite? }` | `{ path }` | 默认 `3045 '目标已存在'`；`overwrite=true` 仅覆盖文件 | content ≤10MB UTF-8 且无 `\0`；父不存在自动建；目标为目录 → `2001 '不能用文件覆盖目录'`；父不是目录 → `2001 '父路径不是目录'`；原子写 |
| rename | `{ path, newName }` | `{ path }` | `3045 '目标已存在'`（只改大小写不算已存在） | 同目录改名；newName 禁空/`.`/`..`/`/`/`\0`/首尾空白；源为根 → `2001`；源不存在 → `2001 '路径不存在'` |
| move | `{ from, to }` | `{ path }` | `3045 '目标已存在'` | `to` 是已存在目录 → 移入保留 basename；`不能移动到自身` / `不能移进自己`；源为根 → `2001`；目标父目录必须存在（`目标目录不存在`） |
| delete | `{ path }` | `{ path }` | 不存在 → `2001 '路径不存在'` | 源为根 → `2001`；目录递归删；symlink 只删链接本身 |
| copy | `{ from, to, overwrite? }` | `{ path }` | 默认 `3045 '目标已存在'`；`overwrite=true` 仅文件覆盖文件 | `不能复制到自身` / `不能复制到自身内部`；≤10000 项 / 2GB；symlink 复制链接本身；中途失败清理目标；父目录必须存在 |
| upload | §4.5 | `{ path: dir }` | 默认 `3045`；`overwrite` 仅覆盖文件 | §4.5 |

- 码表：`3045` = `WORKSPACE_TARGET_EXISTS`（目标已存在）；`2001` = `PARAM_INVALID`（各类校验 / 不存在 / 类型互斥 / 上限）；`1002` = `FORBIDDEN`（越界）。与 `common/error-code.ts:61/63` 一致。
- 设备端返回的 `{ path }` 一律 `/` 分隔（`path.relative` 结果 `split(path.sep).join('/')`），与 CLOUD `resolveWritable` 的 `rel.split(sep).join('/')` 同口径；服务端原样透传并用它拼活动 `target` / 回前端。
- 语义矩阵的单一事实来源是 `workspace-write.service.ts`（含 `assertParentDirectory` 的 symlink 父目录处理、`place()` 的 to-目录安置、`statExactAt` 的 `readdir` 精确比对等）；设备端两份实现（桌面 CJS / CLI TS）**不共享代码**（沿用 11-18 D6 口径），以同一组单测向量锚定（§7）。

### 4.5 上传（与六操作同批交付）

**前端零改动**：`uploadWorkspace`（XHR `POST /v1/files/workspace-upload`，`dir` + `relativePath` + `file`、`overwrite`/`force`）+ `workspace-upload-queue.ts` + 3045 覆盖确认重放（`withPrompts`）。

1. **服务端分流**：`/v1/files/workspace-upload`（`file.routes.ts:697-706`）在 `requireWriteWorkspace` 分流点走 `target.kind === 'local'` → `localWorkspaceUploadService.upload(target.session, upload.dir, upload.files, { overwrite, force })`（新文件 `file/local-workspace-upload.service.ts`）。
2. **校验**：`files` 非空（`2002 缺少必要参数`）；`dir` 与每个 `relativePath` 走 §4.1.2 的 `normalizeRelativePath`（`dir` 允许 `.`）；文件数 / 单文件大小沿用全局 multipart 配置（`file.maxSizeMb` 默认 1024MB、`files:500`，既有）。
3. **暂存**：`uploadId = randomUUID()`；暂存目录 `path.join(os.tmpdir(), 'mao-local-upload', uploadId)`；逐文件写 `<index>.bin`（首版：复用 `readWorkspaceUpload` 的 `Buffer` 写盘，与 CLOUD 当前内存水位一致；改流式落盘列 §9）。内存表 `stagedUploads: Map<uploadId, { userId, dir, files: [{ relativePath, size, stagingPath }], createdAt }>`。
4. **票据**：复用 `SendDownloadTicketService` 的 `issue/verify`（`fileId` 用复合键 `${uploadId}:${index}`，无状态 HMAC；本场景用独立实例或给 `issue` 增可选 TTL，**TTL 10 分钟**，勿沿用 send-download 的 12h）；新端点 `GET /v1/files/local-upload-staged?id=<uploadId>&index=<n>&ticket=<t>`（**无 JWT**，凭票据）：
   - `verify(ticket)` → `claims.fileId === `${id}:${index}`` → `stagedUploads.get(id)` 命中且 `claims.userId === entry.userId` → 取 `entry.files[index].stagingPath`（**不从 query 拼路径**）→ `reply.header('Content-Length', size).type('application/octet-stream').send(createReadStream(stagingPath))`；
   - 校验失败 → `403`/`200` 错误信封（按现有下载票据端点口径）；不泄露暂存路径。
5. **下发**：`file_op_request` op `upload`，`params: { dir, overwrite, files: [{ relativePath, size, url }] }`；`url` 优先用 `getUploadBaseUrl()` 拼绝对 URL；`upload.baseUrl` 未配置时下发相对路径（如 `/v1/files/local-upload-staged?...`），设备用自己的 WS `baseUrl` 补全 origin（桌面 `useStreamWS` / CLI `ws-client` 均有 baseUrl）。
6. **设备端 `upload`**（桌面 `localWorkspaceWrite.cjs` / CLI `file-ops.ts`）：
   - 先全量校验：`dir` 解析→不存在则记录待建（CLOUD `mkdir(directory,{recursive:true})` 语义）；每个 `relativePath` 的最终目标走 containment + `assertCanCreateFile(target, overwrite)`（类型互斥 / 已存在默认 3045 / symlink 拒绝）；任一失败直接回 `{ ok:false, error, code }`，不写盘。
   - 逐个 HTTP 流式 GET（桌面主进程 / CLI 用 `node:http(s)` 或 `fetch`，边读边写临时文件 `.{name}.mao-upload-<uuid>`；**不整份进内存**）→ 校验 `size` → `fs.rename` 到目标；失败清理临时文件与本次已写目标（同 CLOUD「失败不留半成品」口径）。
   - 成功返回 `{ path: dir === '.' ? '.' : dir }`。
7. **等待 / 清理**：服务端等 `file_op_result`（超时见 D9 `upload: 600s`）；`finally` 删除暂存目录 + 内存表条目；入口惰性清扫 `stagedUploads` 中 `createdAt` 超过 1 小时的残留（并删对应暂存目录），服务启动时也可扫一遍 `mao-local-upload/*`。`file_op_result` 的 `code`（3045 等）照 §4.1.3 透传 → 前端弹覆盖确认 → 带 `overwrite=true` 重放整包（现码）。
8. **约束**：per-user 在途上传上限（建议 2，参照 `FILE_FETCH_MAX_INFLIGHT_PER_USER=8` 的内存口径）；暂存盘与服务端 runtime 同盘，写后即删；客户端 XHR `abort` 时服务端按既有请求生命周期走 `finally` 清理，设备端协议由超时 / 断线收敛。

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
| backend-ts | `file/file.routes.ts`（`resolveWriteTarget` 分流 + 六端点 LOCAL 分支 + upload 分流 + `local-upload-staged` 端点）、`file/local-workspace-write.service.ts`（新：六 op + 路径校验 + 活动记录 + upload）、`file/remote-file-proxy.service.ts`（op 联合 / 超时档 / capability 投递 / 写文案 / `complete` code / normalize）、`session/ws/streaming-ws-registry.ts`（`sendToFileCapableDevice` capability 参数）、`session/ws/streaming-ws-handler.ts`（`handleFileOpResult` 透传 code）、`create-app.ts`（装配 `localWorkspaceWriteService` / `localWorkspaceUploadService`） |
| desktop | `electron/localWorkspaceWrite.cjs`（新：containment + 六 op + upload）、`electron/localFileIpc.cjs`（注册 `local-workspace-write`）、`electron/preload.cjs` + `src/types/electron.d.ts`、`src/utils/local-file-op.ts`（写 op + code）、`src/composables/useStreamWS.ts`（auth capabilities 加 `file_op_write`）、`src/components/file-browser/FileTree.vue`（canWrite 放开 LOCAL） |
| agent-cli | `src/local/file-ops.ts`（六写 op + code + containment + `FILE_OP_CAPABILITIES`）、既有 `executor.ts` / `commands/local.ts` / `session-runner.ts` 零改动（同事件已路由） |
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
| 上传暂存占盘 / 内存（与 CLOUD `toBuffer` 同水位） | `finally` 必删暂存；入口惰性清扫 >1h 残留 + 启动清扫；per-user 在途上传软上限；首版与 CLOUD 同等内存口径（流式落盘列 §9）；票据 TTL 短时、绑定单文件 + 用户 |
| 上传同名重放（3045 → 覆盖确认 → 重传整包） | 与 CLOUD 现码同路径（`withPrompts` 3045 → `overwrite=true` 重放，`uploadWorkspace` 已实现） |
| CLOUD 回归 | `resolveWriteTarget` 对 CLOUD 返回原值并走原 `WorkspaceWriteService`；`requireCloudWorkspace` 保留给读端点；写端点 spec 增加「LOCAL 分支不触碰 `WorkspaceWriteService` / 读端点不触碰 proxy」断言 |
| 前端放开 `FileTree.canWrite` 误伤 CLOUD | 表达式等价放宽（`numericSessionId > 0`）；CLOUD 回归用例 |

## 7. 测试要点

**后端（`cd backend-ts && npm test`）**

1. `file.routes.spec.ts`：LOCAL 六端点走 `localWorkspaceWriteService`（mock）且 `workspaceWriteService` 不被调用；CLOUD 六端点原路径回归；`workspacePath` 受管目录分支回归；`delete` query 形态（`workspacePath` / `sessionId`）；跨用户 403；未登录 401；缺参 `2002`。
2. `local-workspace-write.service.spec.ts`（新）：路径校验表（`..`、绝对、盘符、`\` 归一、空段、`:`、`\0`、超 512、`.` 根）；`newName` 规则；`write` 内容 `null`/空串/10MB 边界/含 `\0`；根保护（delete/rename/move 源）；成功活动记录（`type=file_user_write`、`target`、`summary=用户…`、`detail_json.actor=user` / `op` / `force`；rename/move/copy 用返回 `path` 拼 `from → to`）；失败不记；设备错误码透传（3045/1002/2001，无 code 默认 2001）；`data` 非 `{path}` 兜底；未绑定 / 离线 / 旧版本文案（proxy mock 抛出）。
3. `remote-file-proxy.service.spec.ts`：写 op 超时档（`copy` 300s 等，fake timers）；写 op 走 `file_op_write` 能力（断言传参）；`cliOnly` / `noCapable` / `offline` 写文案；`complete` 带 `code` → `BusinessException.code`；读 op 既有 11-17/11-18 用例全部回归。
4. `streaming-ws-registry.spec.ts`：`sendToFileCapableDevice` capability 矩阵——`file_op_write`：声明写能力的 electron 命中；只有声明写能力的 cli 时投 cli；electron+cli 均声明时 electron 优先；只有 `file_op`（无 write）的桌面 / CLI → `noCapable`（不投递）；legacy CLI → `cliOnly`；无连接 → `offline`；`file_op` 既有档序回归；`file_op_write` 无 legacy 回退断言。
5. `streaming-ws-handler.spec.ts`：`file_op_result` 带整数 `code` 透传 `complete`；非整数 / 缺省按原路径；归属校验不变。
6. `local-workspace-upload.service` spec（暂存写盘 / 票据校验 / 清理 / 过期清扫 / 超时 / 3045 透传）；`/v1/files/local-upload-staged` 端点（票据错/过期/错 index/跨用户 → 拒；正确 → 字节一致，path 不来自 query）。

**桌面（`cd desktop && npm run build` + 单测）**

7. `desktop/electron/localWorkspaceWrite.test.cjs`（新，对照 `workspace-write.service.spec.ts` 的语义向量）：六 op 正常；`..` / 绝对 / 盘符 / 反斜杠 / 空段；父级 symlink 逃逸（realpath 拒，1002）；目标 symlink（除 delete 外拒；delete 只删链接）；根保护；父目录不存在 / 不是目录；类型互斥（目录↔文件覆盖）；`overwrite` 语义；只改大小写 rename；copy 进自身 / 上限（`copyLimits` 可调）/ 中途失败清理；write 原子写临时文件不残留；`assertAbsent` 用 `readdir` 精确比对。
8. `src/utils/local-file-op.test.ts`：写 op 转发 `api.localWorkspaceWrite` 与成功 / 失败（带 `code`）帧；读 op 回归；`useStreamWS` auth 帧 `capabilities` 含 `file_op_write`（现有 device-auth 测试补断言）。
9. `FileTree` 单测（如有 canWrite 断言）同步；`vue-tsc -b` 全量构建。

**终端 CLI（`cd agent-cli && npm run build && npm test`）**

10. `test/local-file-ops.spec.ts` 扩写 op：同组语义向量（tmp 目录）、信任根外 workspace 由 `resolveWorkspace` 拒绝、containment 越界、`code` 透传；`ws-client.spec.ts` auth `capabilities` 断言改为含 `file_op_write`；`local-executor.spec.ts` 写 op 回帧形状。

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

