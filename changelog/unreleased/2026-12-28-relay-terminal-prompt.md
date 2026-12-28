### 桌面 Electron

- **中继终端统一提示符**：通过桌面客户端打开的中继终端，启动 shell 时显示 `[会话 ID] 当前目录 尾符`（与云端终端同口径），`cd` 后目录实时刷新；支持 Linux / macOS 的 Bash、Zsh、sh/dash，不修改用户 dotfiles，提示符注入失败不阻断终端打开。

### 终端 CLI（mao-agent）

- **中继终端统一提示符**：`mao-agent` 作为中继终端主机时同样注入统一提示符 `[会话 ID] 当前目录 尾符`，`cd` 后目录实时刷新；支持 Linux / macOS 的 Bash、Zsh、sh/dash，不修改用户 dotfiles，提示符注入失败不阻断终端打开。
- **修复中继终端未应用会话环境包**：`mao-agent` 中继终端此前丢弃了环境包合并结果，`MAO_SESSION_ID`、`MAO_TOKEN` 等仍用本机兜底值；现正确应用服务端随 `open` 帧下发的会话 shell 环境包。
