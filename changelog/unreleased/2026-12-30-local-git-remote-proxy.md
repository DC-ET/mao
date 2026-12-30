### 后端

- **LOCAL 会话的 Git 面板改为委托执行端设备执行**：浏览器 / 安卓 / 非执行端桌面打开 LOCAL 会话时，`workspace-git-*` 端点按 `executionMode` 分流到新的 `LocalWorkspaceGitService`，经既有 `file_op_request / file_op_result` WS 通道以 `git_*` op（22 个）定向代理到会话绑定的执行端设备，新增 `git_op` 能力位分层投递；旧版桌面返回升级文案、旧版 CLI 执行端返回「由终端 CLI 执行，暂不支持远程 Git 管理」文案（新版 `mao-agent` 已支持，见 `2026-12-30-cli-executor-git-op.md`）。CLOUD 分支零改动。

### 前端（桌面 / Web / 安卓）

- **LOCAL 会话在浏览器 / 非执行端也能使用 Git**：右侧 Git Tab、工作区 Git 摘要与 Git 管理器（变更 / 历史 / 分支 / Stash / 对比 / 提交 / 推拉 / 暂存 / 撤销）可用；执行端本机 Electron 仍走本机 IPC，双机互看时不再误用本机路径。慢端点（提交 / 提交信息 / 推拉 / 刷新 / 暂存 / 撤销 / 切换分支等）按设备端执行预算放宽请求超时。
