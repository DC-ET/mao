### 后端

- **LOCAL 会话文件管理支持写操作与上传**：`/v1/files/workspace-mkdir|write|rename|move|delete|copy|upload` 对 LOCAL 会话改为经 `file_op_request / file_op_result` 委托会话绑定的执行端设备（桌面客户端 / mao-agent）在会话工作区内执行，语义与 CLOUD 对等（3045 目标已存在 / 2001 参数校验 / 1002 越界拒绝、根保护、symlink 规则、原子写、复制上限）；活动记录写 `file_user_write` 同 CLOUD 口径。新增能力声明 `file_op_write` 分层投递，旧执行端直接返回升级文案不白等超时；上传为服务端暂存 + 短时 HMAC 票据 URL 由设备流式拉取写盘（30 分钟票据、带 `ticket` 的暂存下载端点免 JWT）。

### 前端（桌面 / Web / 安卓）

- **本地任务文件管理支持写操作与上传**：LOCAL 会话的「文件管理」页签与侧边栏文件树开放新建文件 / 文件夹、重命名、删除、移动、复制与上传（与 CLOUD 同一套交互与覆盖确认）；文件仍在执行端设备上，由服务端委托绑定设备执行，需执行端在线且升级到新版桌面客户端或 mao-agent（旧版会提示升级）。本机直连 / 远端浏览器打开 LOCAL 会话行为一致；仍不做 Agent 写冲突提示与远程打包下载。

### 桌面 Electron

- **执行端支持 LOCAL 文件管理写操作与上传**：主进程新增 `local-workspace-write` IPC 与独立 containment 模块（`localWorkspaceWrite.cjs`），仅接受会话工作区相对路径并按 realpath 校验边界，不复用工具审批入口、不写 `currentWorkspace`；auth 帧声明 `file_op_write` 能力。

### 终端 CLI（mao-agent）

- **LOCAL 执行端支持文件管理写操作与上传**：`file-ops` 扩展六写 op + `upload`（同桌面语义与错误码、realpath containment），auth 帧声明 `file_op_write`；常驻 `local --serve` 与交互 REPL 均可用，旧版收到写请求会由服务端提示升级。
