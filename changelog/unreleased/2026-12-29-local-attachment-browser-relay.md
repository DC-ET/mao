### 后端

- **浏览器端 LOCAL 会话非图片附件支持**：新增 `POST /v1/files/local-attachment-upload`（仅 LOCAL 会话，multipart 暂存后经 `attachment_upload` 能力委托会话绑定设备拉取写入本机 `~/.mao/attachments/<hostKey>/<sessionId>/`，回传 `{ absolutePath, fileName }`）与 `GET /v1/files/local-attachment-staged`（免 JWT、短时 HMAC 票据）；新增能力位 `attachment_upload` 与 600s 超时、离线 / 版本过旧专用文案，未声明能力的旧执行端不投递、直接提示升级；暂存 `finally` 即删 + 启动清扫；`jwt-hook` 白名单仅放行带 `ticket` 的 GET。

### 前端（桌面 / Web / 安卓）

- **浏览器 / 安卓打开的 LOCAL 会话可添加非图片附件**：输入框选文件、拖入文件与粘贴超长文本（≥2000 字）均转为待发附件，发送时经服务端短暂暂存并由执行端设备拉取写盘，消息以 `@{绝对路径}@` 引用；CLOUD 上传与桌面 Electron 本机拷贝路径不变（零回归）。中转静默处理不弹额外提示；需执行端为升级后的桌面客户端或 mao-agent（旧版提示升级），执行端离线时立即失败并提示。

### 桌面 Electron

- **执行端支持接收浏览器端本地任务附件**：`chatAttachment.cjs` 新增 `saveAttachmentFromUrlAsync`（票据 URL 流式下载、大小 / 字节数校验、同目录临时文件 + rename，落点与 sanitize / 重名规则同本机拷贝）；主进程新增 `local-save-attachment` IPC、preload 暴露 `localSaveAttachment`；auth 帧仅在桥存在时声明 `attachment_upload`（旧 Electron 壳不声明，避免误投递）。

### 终端 CLI（mao-agent）

- **LOCAL 执行端支持接收浏览器端本地任务附件**：新增 `attachment-save`（与桌面同口径写 `~/.mao/attachments/<hostKey>/<sessionId>/`），`file-ops` 支持 `attachment_upload`（不依赖工作区路径），auth 帧声明 `attachment_upload`；常驻 `local --serve` 与交互 REPL 均可用，旧版收到请求时服务端提示升级。
