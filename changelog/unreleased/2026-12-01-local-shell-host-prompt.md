### 后端

- **LOCAL 任务提示词写明 shell 工具的命令宿主**：按会话平台注入。macOS / Linux 为 `bash --norc --noprofile`，Windows 为 `powershell.exe -NoProfile -NonInteractive`。用户默认登录壳仍单独列出。平台未知时不写这一行。CLOUD 不注入。
