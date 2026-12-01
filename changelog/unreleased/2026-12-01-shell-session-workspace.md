### 后端

- **Shell 注入会话工作区路径**：Agent 执行 Shell 时每条命令前写入 `MAO_SESSION_WORKSPACE`（当前会话工作区的绝对路径）。命令的 workdir 和 shell 里的 cd 只改变当前目录，这个变量始终指向会话工作区；会话没有工作区时清除。

### 桌面 Electron

- **LOCAL Shell 注入会话工作区路径**：桌面执行的 Agent Shell 同样写入 `MAO_SESSION_WORKSPACE`。

### 终端 CLI（mao-agent）

- **本地执行端注入会话工作区路径**：`mao-agent` 本地 Shell 与桌面同一实现，同样写入 `MAO_SESSION_WORKSPACE`。
