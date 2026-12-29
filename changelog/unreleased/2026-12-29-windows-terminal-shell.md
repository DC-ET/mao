### 桌面 Electron

- **修复 Windows 终端启动失败**：内嵌终端与中继终端主机的默认 shell 探测此前在非 macOS 一律回退 `/bin/bash`，Windows 桌面客户端（无 `SHELL` 环境变量）分配该路径必然 spawn 失败、界面显示「终端启动失败」。现在 Windows 统一走 `powershell.exe`（与 Agent 命令执行壳同口径），macOS / Linux 规则不变；本机 IPC 终端与中继终端主机共用同一套探测逻辑。

### 终端 CLI（mao-agent）

- **修复 Windows 中继终端启动失败**：`mao-agent` 终端主机在 Windows 上同样默认使用 `powershell.exe` 启动 PTY，不再回退不存在的 `/bin/bash`。
