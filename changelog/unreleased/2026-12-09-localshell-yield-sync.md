### 终端 CLI（mao-agent）

- **本地 shell 等待时间与桌面端对齐**：`yield_time_ms` 为负数时立即返回已有输出，超过 24 小时的值钳到 24 小时，避免工具轮被挂死。桌面端已按此口径处理，包内 `vendor/localShell.cjs` 此前未同步。
