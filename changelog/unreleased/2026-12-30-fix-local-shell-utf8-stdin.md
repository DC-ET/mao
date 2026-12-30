### 后端

- **会话改名后其它端即时同步标题**：`PATCH /v1/sessions/:id` 改 `title` 后广播 `session_title_updated`（与标题生成服务同事件、同载荷），此前只更新请求方自己的缓存，已打开该会话的其它端要重新拉列表才刷新。

### 桌面 Electron

- **修复 Windows 本地 shell 中文命令被按 GBK 解成乱码**：Windows 的 PowerShell 宿主以 `-Command -` 从 stdin 逐行读命令，按控制台代码页（中文系统为 936/GBK）解码，而客户端写入的是 UTF-8，带中文的命令（如跨设备 `mao-cli session create --title "发布 …"`）会被解成乱码再执行。现在先经 `cmd` 切到 UTF-8（`chcp 65001`）再拉起 PowerShell，stdin 解码与输出编码统一为 UTF-8。

### 终端 CLI（mao-agent）

- **修复 Windows 本地 shell 中文命令乱码**：与桌面 Electron 同一份 `localShell.cjs` 实现，同步修复。
