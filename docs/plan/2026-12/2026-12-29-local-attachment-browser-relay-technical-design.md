# 浏览器端本地任务附件支持技术方案（服务端暂存 + 执行端拉取）

- 状态：定稿（2026-12-29 评审确认：D1–D14 全部拍板，见 §3；待实施）
- 评审记录：2026-12-29 用户逐项确认——D1–D3 复用 file_op 通道 + 新能力位 `attachment_upload`；D4 新增专用端点；D5 沿用 `~/.mao/attachments` 与 Electron 同规则；D6 **只按上传配置 `upload.maxSizeMb`**（不额外套 512MB 硬封顶）；D7 流式 tmp + rename；D8 600s；D9 抽统一调度函数；D10 **静默中转、不弹提示**；D11 三组文案；D12 放开超长文本转附件；D13 图片不变；D14 backend → desktop dist + mao-agent。
- 评审修订（2026-12-30）：可行性与方案复核通过，修正 5 处：① D14/§6 发布面——桌面 Electron 壳的 main/preload 新增 `local-save-attachment` 桥，**安装包必须发版**（渲染层远程加载 dist 才只刷 dist）；能力声明须先探测桥存在，旧壳不得声明；② 前端中继调用必须 `timeout: 0` + `skipErrorToast: true`（`api` 默认 30s 会截断等设备回包的请求，拦截器会与中继各弹一次提示）；③ 设备端 `attachment_upload` 分支不依赖 `workspace`（分支放在 workspace 校验之前；CLI 跳过 `resolveWorkspace`）；④ 统一返回形状 `{ absolutePath, fileName }`，`maxSizeMb` 两侧同口径缺省 100，非 LOCAL 路由错误码固定 2001；⑤ 补 §5.1 风险护栏与对应用例。
- 日期：2026-12-29
- 关联方案：
  - [2026-11-05-local-task-device-delegation-technical-design.md](../2026-11/2026-11-05-local-task-device-delegation-technical-design.md)：D9 把「浏览器在 LOCAL 会话的非图片附件」本期禁用，P2 另议「服务端暂存 → 目标机下载」——本方案即该 P2 立项。
  - [2026-12-28-local-workspace-file-write-technical-design.md](./2026-12-28-local-workspace-file-write-technical-design.md)：服务端暂存 + HMAC 票据 URL + WS `file_op_request` 委托绑定设备流式拉取写盘，本方案同构复用其全部范式。
  - [2026-11-17-local-file-tree-remote-proxy-technical-design.md](../2026-11/2026-11-17-local-file-tree-remote-proxy-technical-design.md) / [2026-11-18-agent-cli-file-op-technical-design.md](../2026-11/2026-11-18-agent-cli-file-op-technical-design.md)：`file_op_request / file_op_result` 通道、能力声明与分层投递。
  - [2026-10-26-electron-shell-completeness](../2026-10/2026-10-26-electron-shell-completeness.md)：LOCAL 附件本机拷贝语义（`~/.mao/attachments/<host>/<sessionId>/` + `@{绝对路径}@`），本方案落点与校验规则与其保持一致。
- 能力底座（撰写时已在当前工作区核实，全部复用或镜像，不重写）：
  - 前端拦截点：`desktop/src/components/chat/ChatInput.vue:651`（粘贴超长文本转附件分支，`LOCAL && !isElectronClientLocal` 时只提示不转）、`:1000`（`addPendingFile` 同条件提示「浏览器端暂不支持本地任务附件，请在桌面客户端添加」）；发送分派 `desktop/src/composables/useChat.ts:585-599`（`prepareAndSendMessage`）与 `:1000-1007`（`enqueueMessage`）、`desktop/src/components/chat/SideChatPanel.vue:1159-1172`（边路发送），均为「LOCAL+Electron → `copyLocalPendingFiles`，其余 → `uploadPendingFiles`」两分支。
  - 现有两条附件通道：CLOUD `uploadChatFile` → `POST /v1/files/upload-incoming`（`desktop/src/utils/chatFileUpload.ts:13`、`backend-ts/src/file/file.routes.ts:228`，LOCAL 会话直接抛「本地模式不支持服务端文件上传」）；LOCAL+Electron `copyLocalPendingFiles` → IPC `local-copy-attachment` → `desktop/electron/chatAttachment.cjs`（`resolveAttachmentTarget` / `sanitizeAttachmentName` / `uniqueName` / `prepareLocalAttachmentCopy` / `copyLocalAttachmentAsync` / `writeLocalTextFileAsync`；`main.cjs:1437/1450`）。
  - 暂存 + 拉取先例（2026-12-28 已落地）：`backend-ts/src/file/local-workspace-upload.service.ts`（暂存根 `tmpdir()/mao-local-upload`、进程内 `stagedUploads` 索引、HMAC 票据 30 分钟 TTL、`sweepStale()` 清扫、per-user 在途上限 2、`resolveStagedFile()`）、`file.routes.ts:788` 凭证下载端点（无 JWT，`auth/jwt-hook.ts:43` 白名单）、`app-routes.ts:765-779` 独立票据实例（secret 后缀 `:local-upload-staged`）+ 服务装配。
  - 设备端拉取写盘先例：桌面 `desktop/electron/localWorkspaceWrite.cjs:394 downloadToFile` / `:478 doUpload`（tmp + rename、`apiBase` 解析相对 URL）、由 `localFileIpc.cjs:274` 的 `local-workspace-write` IPC 与 `getApiBaseUrl()` 注入；CLI `agent-cli/src/local/workspace-write-ops.ts:403/499`、`executor.ts:906 onFileOpRequest`（`:923` 注入 `apiBase: baseUrl`）。
  - WS 委托与能力分层：`backend-ts/src/file/remote-file-proxy.service.ts`（`RemoteFileOp` 类型、`OP_TIMEOUT_MS`、`DISPATCH_MESSAGES`、`execute()`、`complete()`）、`backend-ts/src/session/ws/streaming-ws-registry.ts:742 sendToFileCapableDevice`（`file_op_write` 走「仅显式声明」档）；设备端能力声明：`desktop/src/composables/useStreamWS.ts:673`（Electron `['file_op','file_op_write','local_multi_session']`）、`agent-cli/src/local/file-ops.ts:50 FILE_OP_CAPABILITIES`、`ws-client.ts` 缺省、`commands/local.ts:115` daemon 列表。
  - 设备端 `file_op_request` 分发：桌面 `useStreamWS.ts:2198` → `desktop/src/utils/local-file-op.ts executeLocalFileOp`；CLI `executor.ts:238` → `file-ops.ts executeFileOp`。
  - 设备选择/绑定：`LocalToolSessionRegistry.resolveTarget(session.id)`（`remote-file-proxy.service.ts` 已用）；浏览器 LOCAL 会话已有 `targetDeviceOnline` / `targetDeviceName` 字段（`ChatInput.vue:1193` 在用）。

- 本方案定位：让**浏览器（含手机 WebView / 安卓壳）打开的 LOCAL 会话也能添加非图片附件**。文件字节由浏览器经 HTTP 上传到服务端**短暂暂存**，服务端用短时 HMAC 票据 URL 经 WS 委托会话绑定的执行端设备（桌面客户端 / mao-agent）流式拉取写入本机 `~/.mao/attachments/<host>/<sessionId>/`，回传绝对路径，消息体仍以 `@{绝对路径}@` 引用，执行端 Agent 读本机路径——与桌面 Electron 本机拷贝的最终形态完全一致。**不做**图片走此通道、不做服务端持久留存、不做离线补偿/队列、不做浏览器新建 LOCAL 会话边界放开。

## 0. 名词约定

沿用 11-05 / 11-17 / 12-28 方案的「执行端 / 设备、发起端、定向发送、能力分层投递」。新增：

| 名词 | 含义 |
|---|---|
| 附件中继 | 浏览器发起 → 服务端暂存 → 会话绑定执行端设备拉取落盘 → 返回本机绝对路径引用 的整条链路 |
| 附件通道 op | `attachment_upload`：本方案新增的 `file_op_request` op 与同名能力位 |
| 暂存票据 URL | 服务端为本次暂存文件签发的无 JWT 短时下载 URL（HMAC，绑定单文件 + userId + TTL） |

## 1. 需求背景

### 1.1 现象

手机 / 浏览器打开已有 LOCAL 会话（如「桌面客户端已连接（家里Windows）」），点输入框「+」选非图片文件、拖入文件、或粘贴 ≥2000 字超长文本要求转附件时，顶部 toast 提示「**浏览器端暂不支持本地任务附件，请在桌面客户端添加**」，附件不进入待发列表。

### 1.2 原因（代码路径）

1. LOCAL 附件语义是「本机绝对路径引用」：发送时文件拷到执行端 `~/.mao/attachments/<host>/<sessionId>/`，消息追加 `@{绝对路径}@`（`chatLocalAttach.ts` / `chatAttachment.cjs`）。浏览器沙箱既拿不到所选文件的真实路径（`File.path` / `webUtils.getPathForFile` 仅 Electron），也没有 `localCopyAttachment` / `localWriteTextFile` 这类写入目标机本机的 IPC 桥，链路在发起端就断了，所以前端两处硬拦截。
2. 图片不受限：图片走上传通道给模型作多模态输入（`uploadChatImages`，无模式分支），不依赖执行端文件。
3. 浏览器 LOCAL 会话的非图片文件过去在方案上被明确禁用（11-05 D9：非图片在服务端、目标机读不到，语义不成立），同时注明 P2 另议「服务端暂存 + 目标机拉取」。12-28 的 LOCAL 文件管理上传已经把「暂存 + 票据 + 设备拉取」整套机制跑通，本方案是把这条机制接到附件语义上。

### 1.3 问题

1. 手机/浏览器端无法给 LOCAL 任务加文件附件（日志、代码、压缩包、CSV 等），只能回桌面添加或直接把内容贴进正文。
2. 粘贴 ≥2000 字超长文本在浏览器 LOCAL 下降级为整段插入正文（`ChatInput.vue:651`），失去文件化精度保护。
3. 需要一条**不经服务端持久化、执行端不依赖服务端存储**的附件传递路径，且语义（路径、落点、大小上限、重名、错误文案）与桌面本机拷贝对齐。

## 2. 需求描述

### 2.1 要做的

1. **服务端附件暂存服务**：新 `LocalAttachmentUploadService`（`backend-ts/src/file/local-attachment-upload.service.ts`），镜像 `LocalWorkspaceUploadService`：进程内暂存（独立根 `tmpdir()/mao-local-attachment-upload`）、HMAC 票据（独立 secret 后缀 `:local-attachment-staged`、TTL 30 分钟）、per-user 在途上限 2、请求结束 `finally` 清理、`sweepStale()` 清扫；暂存后经 WS 委托设备拉取，返回 `{ absolutePath, fileName }`。
2. **新路由**：`POST /v1/files/local-attachment-upload`（JWT，multipart：`file` + `sessionId`；校验会话归属 + LOCAL 模式）与 `GET /v1/files/local-attachment-staged`（无 JWT、凭 `?id=&ticket=` 下载暂存字节；`auth/jwt-hook.ts` 白名单加一行）。
3. **WS 通道扩展**：`RemoteFileOp` 增加 `'attachment_upload'`；`OP_TIMEOUT_MS` 加 600s 档；能力位新增 **`attachment_upload`**（不沿用 `file_op_write`，见 D3）；`sendToFileCapableDevice` 对非 `file_op` 能力统一走「仅显式声明」档；新增第三组投递失败文案（离线 / 版本过旧 / 未绑定沿用既有文案）。
4. **设备端桌面（Electron）**：`chatAttachment.cjs` 新增 `saveAttachmentFromUrlAsync`（流式下载到暂存文件再 rename、大小/空/重名/文件名 sanitize 与既有拷贝同口径）；`main.cjs` 注册 `local-save-attachment` IPC；`preload.cjs` 暴露 `localSaveAttachment`；`local-file-op.ts` 增加 `attachment_upload` 分支；Electron auth 帧 `capabilities` 追加 `attachment_upload`（**仅当 `window.electronAPI?.localSaveAttachment` 是函数**；旧壳不声明）。
5. **设备端 CLI（mao-agent）**：`agent-cli/src/local/attachment-save.ts` 新建（同口径写 `~/.mao/attachments/<hostKey>/<sessionId>/`）；`file-ops.ts` 支持 `attachment_upload`；`FILE_OP_CAPABILITIES` 追加 `attachment_upload`（`ws-client` 缺省与 `commands/local.ts` daemon 列表自动跟随单一常量）。
6. **前端放开与分派**：删除 `ChatInput.vue:651`（粘贴转附件分支）与 `:1000`（`addPendingFile`）两处拦截；新增 `desktop/src/utils/chatAttachmentRelay.ts`（`uploadLocalAttachmentsViaDevice`）与统一调度函数（LOCAL+Electron → 拷贝、LOCAL+浏览器 → 中继、CLOUD → 上传），替换 `useChat.ts:585` / `:1000`、`SideChatPanel.vue:1159` 三处「if LOCAL+Electron else upload」分支。
7. 中转提示：不弹任何中转说明（D10 评审确认，静默中转）。
8. **文档**：`changelog/unreleased/2026-12-29-local-attachment-browser-relay.md`、`skills/mao-cli/reference/desktop.md` / `mao-agent.md` 中「浏览器端本地任务附件」段落改为可用，回链 11-05 方案 §9 P2 与本方案。

### 2.2 不做的（本期明确排除）

- **图片附件不走本通道**：图片仍走既有上传（模型多模态），本方案不碰 `addPendingImage` / `uploadImages`。
- **服务端不做持久存储**：暂存仅请求生命周期内（TTL 30 分钟 + `finally` 即删 + 孤儿清扫），不落库、不进 OSS、不留历史。
- **不做离线补偿 / 离线队列 / 设备上线后自动补传**：执行端离线立即失败并提示（与 12-28 文件上传一致）。
- **不做中转提示弹窗**（D10：静默中转移，不弹「经服务端中转」的 info/警告；Electron 既有首次暂存提示不动）。
- **不做分片 / 断点续传 / 超大文件流式上传**：沿用现有 `readUpload`（multipart 全量读入，与 `workspace-upload` 同口径）；单文件上限 = 后台上传配置 `upload.maxSizeMb`（D6，不额外套 512MB 硬封顶）。
- **不做文件夹打包上传**（浏览器 `<input>` 不选目录，与现有一致）；不做批内并发上传（逐文件串行，与 `uploadPendingFiles` / `copyLocalPendingFiles` 一致）。
- **不改桌面 Electron 本机直拷路径**：Electron 发起的 LOCAL 附件仍直接本机拷贝，不经服务端（零回归）。
- **不改 CLOUD 分支**：`upload-incoming` / `uploadPendingFiles` 行为零改动。
- **不放开浏览器新建 LOCAL 会话边界**（11-17 / 11-17-remote 方案既定规则）；浏览器仍只能接管已有 LOCAL 会话。
- **不改工具审批 / 不进 Agent 工具时间线**：用户主动添加附件，走独立 attachment 通道，不经 `tool_execute` / `requestToolApproval`。
- **不做服务端直写设备路径 / 设备直连浏览器**（浏览器无法跨端发现设备，必须经服务端中转）。
- **不做新的「附件管理」UI / 历史附件浏览 / 撤回**。

## 3. 关键决策（2026-12-29 评审确认）

| # | 决策点 | 拟定 | 落选项与理由 |
|---|---|---|---|
| D1 | 通道 | **复用 `file_op_request / file_op_result`**，新增 op `attachment_upload` | 请求-响应短连接、pending/超时/断线清理/能力投递全现成（12-28 已扩过一次）；不借 `tool_execute`（会进审批与时间线） |
| D2 | 传输路径 | **浏览器 HTTP 上传 → 服务端暂存 → 短时 HMAC 票据 URL → 设备 HTTP 流式拉取写盘** | 与 12-28 `upload` op 同构；备选 WS 分片推送会占满会话流、base64 塞帧大文件不可行 |
| D3 | 能力声明 | **新能力位 `attachment_upload`**（不复用 `file_op_write`） | 12-28 版桌面/CLI 声明了 `file_op_write` 但不认识新 op，复用会让旧执行端回「不支持的文件操作类型」误导文案或白等超时；新能力位可立即给「请升级桌面客户端或 mao-agent」准确文案（沿用 12-28 D3 口径） |
| D4 | 路由 | **新端点 `/v1/files/local-attachment-upload` + `/v1/files/local-attachment-staged`**；不复用 `/upload-incoming` | 落点语义不同（runtime incoming vs 本机附件目录），新路由保证 CLOUD 路径零回归、返回形状直给 `{ absolutePath, fileName }`；前端已要新增中继 util，新端点无额外成本 |
| D5 | 设备端落点与校验 | `~/.mao/attachments/<hostKey>/<sessionId>/<sanitizedName>`；重名 `-1` 递增不覆盖；空文件/超限/非法文件名拒绝 | 与 Electron 本机拷贝同一落点与同一套 `chatAttachment.cjs` 规则（sanitize / windows 保留名 / 100 字符截断 / home 相对断言 / hostKey & sessionId 强校验）——Agent 看到的路径形态与桌面发起完全一致；CLI 镜像同规则 |
| D6 | 大小上限 | **只按后台上传配置 `upload.maxSizeMb`**（评审确认）：服务端经 params 下发，设备直接采用、不再套 512MB 硬封顶；取不到/非正数时设备回落默认 100 | 与前端 `checkFileSize` 读的是同一份配置；评审否决了 min(配置, 512MB) 与固定 512MB。Electron 本机直拷路径的既有 512MB 硬封顶保持不变（本方案不动） |
| D7 | 设备侧写盘方式 | 流式 GET 到同目录临时文件（`.name.mao-dl-<uuid>`），校验大小后 rename；失败清理临时文件 | 镜像 12-28 `doUpload` 原子写；不整份读入内存；防半截文件被 `@{路径}@` 引用 |
| D8 | 超时 | `attachment_upload` 600s（与 `upload` op 同档） | 设备拉盘可能大文件；票据 TTL 30 分钟显著大于超时 |
| D9 | 前端分派 | 抽统一调度（`processPendingAttachments`）：LOCAL+Electron → 拷贝、LOCAL+非 Electron → 中继、CLOUD → 上传；返回 `{ text, uploadedCount, failureLabel }` | 三处调用点（主会话发送 / 入队 / 边路）同一口径，避免再复制第三份 if-else；`guardUploadsBeforeSend`（已支持全部失败阻断 / 部分失败确认 / 空内容拦截）零改动 |
| D10 | 中转提示 | **静默中转移，不弹中转说明提示**（评审确认） | 少一次打断；中转语义写入文档 / 帮助；Electron 既有首次暂存 info 提示不动 |
| D11 | 失败文案 | 未绑定沿用 `REMOTE_FILE_UNBOUND_MESSAGE`；离线「执行端设备「{deviceName}」已离线，无法接收本地任务附件」；版本旧「执行端版本过旧，暂不支持接收本地任务附件，请升级桌面客户端或 mao-agent 后重试」 | 沿用 12-28 文案体系，用户可行动 |
| D12 | 浏览器 LOCAL 粘贴 ≥2000 字超长文本 | **放开**：删 `ChatInput.vue:651` 拦截后，该场景与桌面一致静默转附件走中继（评审确认，同样不弹提示） | 与「浏览器端与桌面端同权」目标一致；此前降级插入正文是临时兜底（changelog 2026-10 已记） |
| D13 | 图片 | 不变（走既有上传） | 图片是模型输入、与执行端无关；避免把简单路径复杂化 |
| D14 | 发布顺序 | **backend-ts → desktop dist + 桌面 Electron 包 + mao-agent（同批）**；安卓壳无需发版（远程加载 dist） | 新前端调新路由，后端需先就绪；新执行端连旧后端不会收到 `attachment_upload`；旧执行端被能力位挡住给升级文案，无坏状态。**桌面 Electron 壳的 main/preload 新增 `local-save-attachment` 桥，安装包需重新发布（`npm run dist`）；渲染层远程加载 dist 会自动跟进，但能力声明以「preload 桥存在」为前提探测**（旧壳 + 新 dist 不得声明） |

## 4. 详细设计

### 4.1 服务端（backend-ts）

#### 4.1.1 新服务 `LocalAttachmentUploadService`（新文件 `file/local-attachment-upload.service.ts`）

镜像 `LocalWorkspaceUploadService`（`file/local-workspace-upload.service.ts`），差异见下表：

| 项 | LocalWorkspaceUploadService（既有） | LocalAttachmentUploadService（本方案） |
|---|---|---|
| 暂存根 | `tmpdir()/mao-local-upload` | `tmpdir()/mao-local-attachment-upload`（独立目录，清扫互不影响） |
| 票据 secret | `${jwt.secret}:local-upload-staged` | `${jwt.secret}:local-attachment-staged`（独立实例，构造于 `app-routes.ts` 与现有 `localUploadTickets` 并列） |
| 暂存索引 key | `uploadId` | `uploadId`（单文件，`resolveStagedFile(id, ticket)` 票据 `fileId=uploadId`） |
| 下载端点 | `GET /v1/files/local-upload-staged` | `GET /v1/files/local-attachment-staged?id=&ticket=` |
| 下发 op | `file_op_request` `op='upload'`，params `{ dir, overwrite, files:[{relativePath,size,url}] }` | `file_op_request` `op='attachment_upload'`，params `{ sessionId, fileName, size, url, maxSizeMb }`（`workspace` 照旧带在信封上，设备侧不使用） |
| 设备返回 | `{ path }` | `{ absolutePath, fileName }`（`fileName` = 设备 sanitize + 重名规避后的实际落盘名） |
| 服务返回 | `{ path }` | `{ absolutePath, fileName }`（设备值透传） |
| 活动记录 | `file_user_write` | **不记**：附件发送随后的用户消息本身即审计；避免为暂存重复写活动 |

流程 `upload(session, file: { filename, bytes })`：

1. 前置校验：`session.executionMode === 'LOCAL'`（路由层已保证）；`session.id` 为正整数（否则 `PARAM_INVALID`）；`bytes.length > 0`（空文件 → `PARAM_INVALID '文件为空'`）；`bytes.length ≤ effectiveMaxSizeMb * 1024 * 1024`（超限 → `PARAM_INVALID '文件超过 {effectiveMaxSizeMb}MB 限制'`）。`effectiveMaxSizeMb` 由 `getMaxSizeMb()` 归一：正有限数采用，取不到/非正数回落 `DEFAULT_MAX_SIZE_MB = 100`；**同一个值既做服务端校验、也下发设备**（避免服务端放行、设备拒绝的上下限不一致）。
2. per-user 在途计数 ≥ 2 → `PARAM_INVALID '上传任务过多，请稍后重试'`；`sweepStale()`。
3. 写暂存 `staging/<uploadId>/0.bin`；登记 `stagedUploads`（单文件条目 `{ userId, stagingPath, size, createdAt }`）。
4. 签票据 URL：`${apiPrefix}/v1/files/local-attachment-staged?id=<uploadId>&ticket=<ticket>`（`tickets.issue(uploadId, session.userId)`，`apiPrefix` 与 12-28 同源；**根相对路径，不依赖 `upload.baseUrl`**，设备用自身 API 基址解析）。
5. `remoteFileProxy.execute(session, 'attachment_upload', { sessionId: session.id, fileName, size, url, maxSizeMb })`：`fileName` 取 multipart `file.filename`（设备侧 sanitize），`size = bytes.length`，`sessionId` 取**已鉴权的 `session.id`**（不用表单原值）；校验返回 `{ absolutePath, fileName }` 两者均为非空字符串，否则 `PARAM_INVALID '操作返回异常'`。
6. `finally`：注销索引、`rm` 暂存目录、在途计数 -1。
7. 返回 `{ absolutePath, fileName }`（设备已 sanitize / 重名规避后的实际落盘值透传；见 §4.2.1）。

> `maxSizeMb` 注入：服务构造参数 `getMaxSizeMb?: () => Promise<number | undefined>`，在 `app-routes.ts` 传 `async () => (await settingService.getUploadConfig()).maxSizeMb`；取不到/非正数时服务端按 `100` 兜底（与设备缺省回落同值；前端 `resolveMaxSizeMb` 失败兜底 1024 只影响预检，最终以服务端 / 设备判定为准）。

#### 4.1.2 路由与免 JWT（`file/file.routes.ts` / `auth/jwt-hook.ts`）

- `POST /v1/files/local-attachment-upload`（`requireUserId` + `requireAccessibleSessionCompat` 同 `/upload-incoming`；`readUpload(request)` 读取单文件 + `sessionId`）：
  - 会话非 LOCAL → `PARAM_INVALID（2001）'仅本地任务支持该上传入口'`；LOCAL → `localAttachmentUpload().upload(session, file)` → `sendOk(reply, { absolutePath, fileName })`。
  - `FileRouteDeps` 增加 `localAttachmentUploadService?: LocalAttachmentUploadService`；未注入时 `PARAM_INVALID '本地附件远程上传服务不可用'`（镜像 `localWorkspaceUpload()` 辅助函数）；staged 端点在 service 缺失时同样 403。
- `GET /v1/files/local-attachment-staged`：照 `:788-810` 实现；`resolveStagedFile(id, ticket)` 校验顺序：`id`/`ticket` 非空 → `verify(ticket)` 非空 → `claims.fileId === id` → `stagedUploads.get(id)` 命中且 `claims.userId === entry.userId`；命中则 `Content-Length` + `Cache-Control: no-store` + `application/octet-stream` 流式回字节，任何一项不满足一律 403（不泄露暂存路径 / uploadId 是否存在）。
- `backend-ts/src/auth/jwt-hook.ts:43` 的免 JWT 白名单新增：`method === 'GET' && path === '/v1/files/local-attachment-staged' && hasQueryParam(rawUrl, 'ticket')`（含 spec 用例）。
- `app-routes.ts:764-784` 装配：新增 `localAttachmentTickets = new SendDownloadTicketService(`${cfg.jwt.secret}:local-attachment-staged`, 30*60*1000)` 与 `localAttachmentUpload = new LocalAttachmentUploadService(remoteFileProxy, localAttachmentTickets, apiPrefix, { getMaxSizeMb })`，调用 `sweepStale()` 一次，注入 `registerFileRoutes`。

#### 4.1.3 `RemoteFileProxyService` 扩展（`file/remote-file-proxy.service.ts`）

1. 类型：新增 `export type RemoteAttachmentOp = 'attachment_upload'`，`RemoteFileOp = RemoteFileReadOp | RemoteFileWriteOp | RemoteAttachmentOp`；`isWriteRemoteFileOp` 仅判六写 + `upload`（`attachment_upload` 不算 workspace 写 op，避免误走 `file_op_write` 能力）。
2. 新增 `requiredFileCapability(op)`：读 op → `'file_op'`，六写 + `upload` → `'file_op_write'`，`attachment_upload` → `'attachment_upload'`；`execute()` 改用它选能力。
3. `OP_TIMEOUT_MS` 增加 `attachment_upload: 600_000`。
4. `DISPATCH_MESSAGES` 增加第三键 `attachment`：
   - `cliOnly` / `noCapable`：「执行端版本过旧，暂不支持接收本地任务附件，请升级桌面客户端或 mao-agent 后重试」
   - `offline`：「执行端设备「{deviceName}」已离线，无法接收本地任务附件」
   `execute()` 按 `op === 'attachment_upload'` 选文案组；未绑定仍抛 `REMOTE_FILE_UNBOUND_MESSAGE`。
5. `complete()` 错误码白名单 `REMOTE_FILE_ERROR_CODES` 不变（设备回失败按 2001 透传文案即可）；`normalizeResult` 对 `attachment_upload` 原样透传（返回 `{ absolutePath, fileName }`）。
6. `RemoteFileCapability` 联合类型扩为 `'file_op' | 'file_op_write' | 'attachment_upload'`（或统一导出 `FileOpCapability`）。

#### 4.1.4 `StreamingWsRegistry.sendToFileCapableDevice`（`session/ws/streaming-ws-registry.ts:742`）

- `capability` 参数类型改为 `'file_op' | 'file_op_write' | 'attachment_upload'`。
- 现有 `if (capability === 'file_op_write')` 改为 `if (capability !== 'file_op')`：所有非读能力走同一「仅显式声明、electron 优先再 cli、无 legacy 回退」档；返回状态 `offline / delivered / cliOnly / noCapable` 不变。同步补 spec（`streaming-ws-registry.spec.ts:648` 一带新增 `attachment_upload` 两组：仅声明旧版能力 `file_op_write` → `noCapable`；声明 `attachment_upload` 的 CLI/electron → `delivered`）。

### 4.2 设备端（桌面 Electron / mao-agent）

#### 4.2.1 桌面 Electron 主进程

- `desktop/electron/chatAttachment.cjs` 新增 `saveAttachmentFromUrlAsync(params)`：
  - 入参 `{ url, fileName, size, maxSizeMb, sessionId, homeDir, hostKey, apiBase, fsImpl?, httpImpl? }`（沿用可注入依赖，`node --test` 单测；不 require('electron')）。
  - 校验：`fileName` 非空（经 `resolveAttachmentTarget` 走既有 `sanitizeAttachmentName`，不合法回既有文案）；`size` 为正有限数（`0`/缺失 → `'文件为空，无法发送'`）；`maxSizeMb` 取 params 值（正有限数，缺省回落 `DEFAULT_MAX_SIZE_MB=100`；**不套 512MB 硬封顶**，D6）；`size > maxSizeMb*1MB` → `` `文件超过 ${maxSizeMb}MB 限制` ``。
  - 落点：`resolveAttachmentTarget(homeDir, hostKey, sessionId, fileName)` → `dir` → `uniqueName(dir, basename)` → `finalPath`（与拷贝同一套 `-1` 递增、同名不覆盖）。**不复用 workspace containment**（落点在 `~/.mao/attachments`，不是用户工作区；边界由既有 home 相对断言 + hostKey/sessionId 强校验按构造保证）。
  - 下载：`resolveUploadUrl(url, apiBase)`（同 `localWorkspaceWrite.cjs:384` 语义，http/https 白名单；复制小函数或从该模块导出）→ GET 流式写入同目录临时文件 `.${base}.mao-dl-${uuid}`（socket 空闲超时 120s，镜像既有 `downloadToFile`）；累计字节 > `maxSizeMb*1024*1024` 或超过声明 `size` → 立即 destroy 并拒绝（超限 → `文件超过 ${maxSizeMb}MB 限制`）；HTTP 非 2xx → `附件下载凭据无效或已过期`；实际字节与声明 `size` 不符 → `附件内容不完整`；`rename(tmp, finalPath)` 成功才返回；任何失败 `rm tmp` 后回 `{ ok:false, error }`。
  - 返回 `{ ok: true, absolutePath, fileName: basename(finalPath) } | { ok: false, error }`。
- `desktop/electron/main.cjs`：在 `local-copy-attachment`（`:1437`）旁注册 `ipcMain.handle('local-save-attachment', (event, payload) => chatAttachment.saveAttachmentFromUrlAsync({ ...payload, homeDir: os.homedir(), hostKey: getServerHostKey(), apiBase: getApiBaseUrl() }))`。
- `desktop/electron/preload.cjs`：`localSaveAttachment: (payload) => ipcRenderer.invoke('local-save-attachment', payload)`（与 `:180` 同处）。
- `desktop/src/types/electron.d.ts`：补 `localSaveAttachment?(args: {...}): Promise<{ ok: true; absolutePath: string; fileName: string } | { ok: false; error: string }>`。
- `desktop/src/utils/local-file-op.ts`：`LocalFileOp` 联合加 `'attachment_upload'`；`runOp()` 顶部（**`if (!workspace)` 校验与 `WRITE_OPS` 分支之前**；该 op 不使用 workspace，避免会话 workspace 为空 / 不匹配时误拒）加分支：
  - `typeof api?.localSaveAttachment !== 'function'` → 抛 `OP_NOT_SUPPORTED`（旧壳）；
  - 调 `api.localSaveAttachment({ sessionId: params.sessionId, fileName: params.fileName, size: params.size, url: params.url, maxSizeMb: params.maxSizeMb })`（`params.sessionId` 必为正整数，缺失即报 `会话无效`）；`ok:false` → 抛带 error 的错误；成功返回 `{ absolutePath, fileName }`（`executeLocalFileOp` 对结果超 700KB 预检照旧）。
- `desktop/src/composables/useStreamWS.ts:673`：Electron auth 帧 `capabilities` 追加 `'attachment_upload'`，**但必须先探测桥**：仅当 `electron && typeof window.electronAPI?.localSaveAttachment === 'function'` 才声明（旧 Electron 壳 + 新 dist 不声明 → 服务端走 `noCapable` 给「版本过旧、请升级桌面客户端」准确文案；若不探测，会误投递并得到「当前客户端不支持执行文件操作」）。浏览器 / 安卓仍不声明。
- 注意：`useStreamWS.ts:2198` 的 `file_op_request` 分发是对所有 op 通用的 `executeLocalFileOp`，无需改动；`file_op_result` 回帧沿用既有 `sendReliable`。

#### 4.2.2 设备端 CLI（mao-agent）

- 新模块 `agent-cli/src/local/attachment-save.ts`（`node:fs` + `node:http(s)` 流式）：与桌面同口径实现 sanitize（basename 化 / 去控制字符 / Windows 保留名加 `_` / 超长保留扩展名截断到 100 字符）→ hostKey（由 `baseUrl` 派生，口径同桌面 `serverConfig.serverHostKey`：`host` 或 `host_port` 把 `:` 换 `_`）→ `~/.mao/attachments/<hostKey>/<sessionId>/<name>` → 重名 `-1` 递增 → tmp + rename → `{ ok:true, absolutePath, fileName } | { ok:false, error }`。
- `agent-cli/src/local/file-ops.ts`：`LocalFileOp` 加 `'attachment_upload'`；`FILE_OP_CAPABILITIES` 改为 `['file_op', 'file_op_write', 'attachment_upload']`；`runOp()` 在 `if (!workspace)` 检查之前加 `attachment_upload` 分支调用 `attachment-save.ts`（`executor.ts:923` 已注入 `apiBase: baseUrl`，可直接用）。
- `agent-cli/src/local/executor.ts`：`onFileOpRequest` 对 `op === 'attachment_upload'` **跳过 `resolveWorkspace`**（该 op 不使用 workspace；信任边界由设备端 sanitize + 固定 `~/.mao/attachments` 前缀 + hostKey/sessionId 校验按构造保证）；其余 op 原样。`workspace` 信封字段照旧下发、被忽略。
- `ws-client.ts` 缺省 capabilities 与 `commands/local.ts` daemon 显式列表引用同一常量，自动获得新能力；`evt.type === 'file_op_request'` 分发在 `DAEMON_ROUTED_EVENTS` 已有，无需改路由。

### 4.3 前端（desktop，Web / 安卓 WebView 共用）

#### 4.3.1 解除拦截（`ChatInput.vue`）

- `addPendingFile`（`:999-1003`）删除 `if (props.executionMode === 'LOCAL' && !isElectronClientLocal)` 提示拦截；保留 `attachmentsBlocked()` 与 `MAX_PENDING_ATTACHMENTS`。
- `handlePaste` 的 `pastePlan.kind === 'convert'` 分支（`:651-657`）：删除 `LOCAL && !isElectronClientLocal` 回落分支，浏览器 LOCAL 也走 `createPastedTextFile` + `addPendingFile`（D12）。
- 首次暂存提示：**不新增中转提示**（D10）；`addPendingFile` 原有 `isLocalMode`（LOCAL && Electron）的 info 提示保持不变。
- 注意：`addPendingImage` 不动；`checkFileSize` 仍在暂存时按后端上传配置预检。

#### 4.3.2 新 util `desktop/src/utils/chatAttachmentRelay.ts`

```
uploadLocalAttachmentsViaDevice(text: string, files: File[], sessionId: string): Promise<{ text: string; uploadedCount: number }>
```
- 逐文件（串行，与 `uploadPendingFiles` 同型）：`FormData { file, sessionId }` → `api.post('/files/local-attachment-upload', formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 0, skipErrorToast: true })`。
  - **`timeout: 0` 必须**：`api` 实例默认 `timeout: 30000`（`desktop/src/api/index.ts:33`）；中继请求在服务端要等设备拉取写盘（最长 600s），30s 会把正常的大文件中转截断成失败（设备其实已写盘，重试还多出 `-1` 副本）。与 12-28 写操作 `workspace-file-write.ts` 的 `timeout: 0` 同口径，服务端 600s 超时是唯一上限。
  - **`skipErrorToast: true` 必须**：否则响应拦截器对业务 2001 / HTTP 错误弹一次、本函数再弹一次。错误文案统一由本函数取 `toApiError(e).message`（业务错误即服务端中文文案；HTTP 404 等回落 `'上传失败'`）→ `ElMessage.error('文件 ' + file.name + ' 加入失败：' + msg)`（比 `uploadPendingFiles` 的静默 null 更可诊断，离线/版本旧文案要透出）。
- 成功（`data.absolutePath` 非空）→ `refs.push(`@{${data.absolutePath}}@`)`。
- 全部失败返回 `{ text, uploadedCount: 0 }`，由 `guardUploadsBeforeSend` 阻断发送；部分失败弹既有二次确认；成功语义与另两条通道一致（`text ? text + '\n' + refs.join(' ') : refs.join(' ')`）。

#### 4.3.3 统一调度（消除三处 if-else）

新增 `desktop/src/utils/chatPendingAttachments.ts`（或置于 `chatLocalAttach.ts`）：

```
processPendingAttachments(text, pendingUploads, { sessionId, executionMode, isElectron })
  → Promise<{ text, uploadedCount, failureLabel }>
```
规则：`LOCAL && isElectron` → `copyLocalPendingFiles`（`failureLabel='拷贝'`）；`LOCAL && !isElectron` → `uploadLocalAttachmentsViaDevice`（`failureLabel='上传'`）；其余 → `uploadPendingFiles`（`failureLabel='上传'`）。

调用点替换：
- `desktop/src/composables/useChat.ts:585-599`（`prepareAndSendMessage`）与 `:1000-1007`（`enqueueMessage`）：替换原 if-else，`failureLabel` 一并从返回值传给 `guardUploadsBeforeSend`。
- `desktop/src/components/chat/SideChatPanel.vue:1159-1172`：同上（`parentExecutionMode` + `isElectron`）；边路首发仍用 `uploadSessionId`（来源会话 id），`attachment_upload` 委托该会话绑定设备。
- 回归面：`useChat.rollback.test.ts:42` 与 `chatSessionActions.test.ts` mock 形状不变；新增 `chatAttachmentRelay.test.ts`（成功 / 部分失败 / 失败文案透出 / 空 text 拼接 / `timeout: 0` 与 `skipErrorToast: true` 传参 / HTTP 404 回落）、`chatPendingAttachments.test.ts`（三分支路由 + failureLabel）。

### 4.4 错误文案对照

| 场景 | 文案 | 出处 |
|---|---|---|
| 设备未绑定（历史会话未认领） | `REMOTE_FILE_UNBOUND_MESSAGE`（「该本地任务未登记执行端设备，请在桌面客户端打开一次完成登记」） | `remote-file-proxy.service.ts` 既有 |
| 设备离线 / 刚断开 | 「执行端设备「{deviceName}」已离线，无法接收本地任务附件」 | 新增 `DISPATCH_MESSAGES.attachment.offline` |
| 执行端版本过旧（未声明 `attachment_upload`） | 「执行端版本过旧，暂不支持接收本地任务附件，请升级桌面客户端或 mao-agent 后重试」 | 新增 `attachment.noCapable/cliOnly` |
| 设备响应超时（600s） | 「执行端设备响应超时（600 秒），请稍后重试」 | `execute()` 既有模板 |
| 设备写盘失败（空 / 超限 / 下载凭证无效 / 内容不完整 / 文件名非法） | 设备端中文错误串（`文件为空，无法发送` / `文件超过 NMB 限制` / `附件下载凭据无效或已过期` / `附件内容不完整` / sanitize 既有文案） | `chatAttachment.cjs` / `attachment-save.ts` → 2001 透传 |
| 暂存太大 / 空 / 并发超限 | 「文件超过 NMB 限制」/「文件为空」/「上传任务过多，请稍后重试」 | `LocalAttachmentUploadService` 前置 |
| 浏览器上传超过 multipart 全局限制（`max(1024, 启动时 maxSizeMb)` MB） | fastify 413（非业务信封；前端 `checkFileSize` 预检先拦，正常到不了） | `create-app.ts` 既有 |

## 5. 安全与边界

- 鉴权：上传端点 `requireUserId` + `requireAccessibleSessionCompat`（本人会话），无新增权限位；暂存下载端点无 JWT，凭 HMAC 票据（绑定 uploadId + userId + 30 分钟 TTL，secret 独立后缀）；jwt-hook 白名单只放 GET + 带 `ticket` query。
- 权限边界：执行端拒绝对 `~/.mao/attachments` 之外的任何写入（`resolveAttachmentTarget` 既有 home 相对断言 + hostKey/sessionId 强校验 + sanitize，按构造越不出去）；不接受渲染层/服务端指定落点路径；不参与 workspace containment。
- 数据短暂性：暂存 `finally` 即删 + 孤儿清扫（1 小时阈值）；不写库、不落 OSS；「LOCAL 文件不出本机」承诺对**浏览器发起**的附件实际变为「经服务端临时中转」，按 D10 静默不弹提示（语义写入文档）。
- 尺寸防线：前端 `checkFileSize` 预检（读后台上传配置）→ 服务端 multipart 全局限制 + `upload()` 按 `maxSizeMb` 校验 → 设备按 params `maxSizeMb` 校验 + 下载字节计数中断（不设固定 512MB 封顶，D6），三层同口径。
- 文件名安全：沿用 `sanitizeAttachmentName`（basename 化、控制字符、Windows 保留名、超长截断、尾点/空格）；禁止 `..`/分隔符/空名。

### 5.1 关键风险与护栏

| 风险 | 护栏 |
|---|---|
| 旧 Electron 壳 + 新 dist 误声明 `attachment_upload` | renderer 声明前探测 `electronAPI.localSaveAttachment` 桥；旧壳不声明 → 服务端 `noCapable` 升级文案；`local-file-op` 对缺失桥仍回 `OP_NOT_SUPPORTED` 兜底 |
| 前端 axios 默认 30s 截断长耗时中继 | 中继调用 `timeout: 0` + `skipErrorToast: true`；服务端 600s 超时是唯一上限；Nginx `proxy_read_timeout 3600s`（`docker/nginx.conf`，与 12-28 上传同链路） |
| 服务端 600s 超时后设备仍在拉取 | `finally` 删暂存 → 设备 HTTP 立刻 403 / 断连 → 清 tmp、不 rename；半截文件不会被 `@{路径}@` 引用 |
| 中继把「附件不出本机」变成「经服务端临时中转」 | D10 静默不弹；帮助 / 文档写明语义与「暂存请求结束即删（TTL 30 分钟 + 每小时孤儿清扫）」；Electron 直拷路径及其「不出本机」提示不变 |
| 同会话同名并发上传（两标签页 / 重试） | `uploadId` 随机互不冲突；落盘名走 `uniqueName`（检查-使用竞态与既有桌面拷贝同款），各写各的临时文件不损坏，最坏是后完成者覆盖同名文件；本期不加锁（§9-4 已限定口径） |
| 桌面 / CLI 两端 sanitize / 落点漂移 | 两端共用同一组单测向量（basename 化 / 保留名 / 截断 / 重名 / 空 / 超限），文件头互指注释（镜像 12-28 跨端口径护栏） |
| 前端预检与服务端配置不一致 | `checkFileSize` 读缓存配置 / 失败兜底 1024 只做提前提示；服务端与设备按同一 `effectiveMaxSizeMb`（缺省 100）最终判定 |

## 6. 兼容与发布顺序（D14）

1. **backend-ts** 先发：新路由 / 新 op / 新能力投递 / 免 JWT 白名单就绪。旧前端无变化；新前端连旧后端 → 路由 404，上传失败并提示，不产生半截状态。
2. **desktop dist + 桌面 Electron 包 + mao-agent** 同批：前端解除拦截 + 中继 util；桌面 Electron 壳（`main.cjs` / `preload.cjs` / `chatAttachment.cjs`）新增 `local-save-attachment` 桥并声明 `attachment_upload`（**先探测桥存在再声明**）；CLI 声明并实现写盘。旧执行端（旧 Electron 壳 / 旧 CLI）被能力位挡住 →「请升级」文案，不白等 600s。
3. **桌面 Electron 渲染层** 远程加载服务端 dist，刷新即生效；但主进程 / preload 的 `local-save-attachment` 桥在安装包内，**作为执行端接中继必须发新的 Electron 包（`npm run dist`）**。安卓壳远程加载 dist，无需发版。
4. 无 DB 迁移、无配置项新增。

## 7. 测试计划

- backend-ts（Vitest）：
  - `local-attachment-upload.service.spec.ts`：成功（暂存→票据→`execute('attachment_upload', params)`→返回绝对路径→暂存清理）；空文件 / 超限 / 并发 2 上限；`maxSizeMb` 缺省兜底 100 且写入 params；`fileName` 透传；`sessionId` 取 `session.id`；票据校验（过期 / 错 id / 错 user → null）；孤儿清扫；`finally` 清暂存。
  - `remote-file-proxy.service.spec.ts`：`attachment_upload` 能力选 `attachment_upload`、超时 600s、三组文案（offline / noCapable / cliOnly）、未绑定文案、结果透传。
  - `streaming-ws-registry.spec.ts`：非 `file_op` 能力仅投显式声明连接（旧 `file_op_write` 端回 noCapable）。
  - `file.routes.spec.ts`：新上传端点（LOCAL 成功 / 非 LOCAL 拒绝 / 无 sessionId 400）；暂存下载端点（无票据 403 / 过期 403 / 成功字节流）；`jwt-hook.spec.ts` 白名单用例。
- desktop（Vitest / node --test）：
  - `chatAttachment` 单测（`mainShell.test.cjs` 或独立 `chatAttachment.test.cjs`）：`saveAttachmentFromUrlAsync` 成功（落 `~/.mao/attachments/<host>/<sid>/<name>`、重名 `-1`）、空 / 超限 / HTTP 非 2xx / 字节数不符 / 中断清理 tmp。
  - `local-file-op.test.ts`：`attachment_upload` 转发 `localSaveAttachment`、失败透传、旧壳不支持文案、**`workspace` 为空也能执行**。
  - `chatAttachmentRelay.test.ts`：成功 / 部分失败 / 失败文案透出 / 空 text 拼接 / **`timeout: 0` 与 `skipErrorToast: true` 传参 / HTTP 404 回落**；`chatPendingAttachments.test.ts`（三分支、failureLabel、部分失败计数）。
  - `useStreamWS` 能力声明：Electron 有 `localSaveAttachment` 桥才含 `attachment_upload`，无桥（旧壳）不含。
  - `ChatInput` 相关既有测试：LOCAL 浏览器粘贴超长文本不再回落插入（改为进入待发附件）。
- agent-cli（Vitest）：`attachment-save` 单测（sanitize / 重名 / 超限 / 下载失败）；`file-ops` 新增 `attachment_upload` 用例（含**先于 workspace 检查**）与能力常量断言；`onFileOpRequest` 对 `attachment_upload` 不调 `resolveWorkspace`。
- 手工验收（端到端）：电脑浏览器打开已有 LOCAL 会话（桌面客户端在线）→ 添加文本/二进制文件 → 设备 `~/.mao/attachments/<host>/<sid>/` 出现文件、消息含 `@{Windows 绝对路径}@`、Agent 能 `read_file` 读到；粘 ≥2000 字文本 → 转成 `pasted-text-N.txt` 附件；关闭桌面端 → 立刻提示设备离线；用旧版执行端 → 提示「执行端版本过旧」；手机（安卓 WebView）同链路复验。

## 8. 文档与 CHANGELOG

- 新增 `changelog/unreleased/2026-12-29-local-attachment-browser-relay.md`：后端（新上传/暂存端点与 `attachment_upload` op）/ 前端（共用 UI，浏览器本地任务附件放开，静默中转）/ 桌面 Electron（`local-save-attachment` IPC + 能力声明）/ 终端 CLI（`attachment_upload` 能力与写盘）。
- 更新 `skills/mao-cli/reference/desktop.md`（移除「浏览器端本地任务附件仍会提示改用桌面客户端」表述，改为中转语义与限制）与 `mao-agent.md`（能力声明列表 / 附件目录）。
- 11-05 方案 §9 P2「附件远程化」与 11-17 方案 §9-2 回链本方案（标为已立项 / 已落地）。

## 9. 开放问题（不阻塞本期）

1. **流式上传**：浏览器 → 服务端目前沿用 `readUpload` 全量读入内存（与 `workspace-upload` 同口径），超大文件受单次 multipart 内存峰值限制；后续可整体改流式（两处同改）。
2. **暂存中转审计**：如合规需要可补 `session_activity` 记录（本期不记，理由见 §4.1.1）。
3. **附件大小上限分端配置**：已拍板只按 `upload.maxSizeMb`（D6）；若后续产品希望浏览器中继与桌面拷贝不同上限，再拆配置项。
4. **两个浏览器标签页并发上传同一会话**：暂存 key 为随机 `uploadId` 互不冲突；重名避让由设备 `uniqueName` 递增（检查-使用竞态与既有桌面拷贝同款，各写各的临时文件不损坏，最坏后完成者覆盖同名文件），无需额外锁。
