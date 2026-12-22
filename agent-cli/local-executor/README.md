# LOCAL 模式本机工具执行

`mao-agent --local` 把 CLI 当成 Electron 主进程：接收 `tool_execute` / `skill_sync_required` / `mcp_sync_required`，在本机执行后回 `tool_result` / `tool_error` / `skill_sync_done` / `mcp_tools_report`。

实现位于 `agent-cli/src/local/`。`shell` 优先 `require` 包内 `vendor/localShell.cjs`（与 `desktop/electron/localShell.cjs` 保持一致），独立安装时不必带上整个仓库。

后端前置：`LOCAL_CAPABLE_CLIENTS = { electron, cli }`（`streaming-ws-registry.ts`）。0.0.483 起后端在该场景回中文「本地执行端未连接，请确保桌面客户端正在运行」；更早的后端回英文 `Local client is not connected`。

0.0.505 起后端对「连接在线但没人接手」不再干等：定向投递零成功立即回上述文案；无审批请求下发后 60 秒内既无 `tool_approval` 空表态也无结果，即判通道半死并快速失败（提示确认客户端在运行、未被后台挂起）。桌面端与 mao-agent 收到无审批 `tool_execute` 后会立即回一条空 `tool_approval` 表态（服务端 `ackToolRequest` 唤醒），之后按 900 秒总超时等结果，长命令不会被 60 秒窗口误杀。附着形态的 `acceptEvent` 只处理自己那个会话的帧，抢到执行连接后收不到别的会话的 `tool_execute`——这正是此前会话卡住的成因，因此附着形态别与常驻形态 / 桌面端同时连同一账号。

## 常驻形态与附着形态

`mao-agent --local` 是附着形态：一个进程服务一个会话，事件先过 `acceptEvent`，再交给随会话创建的 `LocalExecutor`。`mao-agent local --serve` 是常驻形态：不创建 `SessionRunner`、不 subscribe、不过 `acceptEvent`，唯一的 `LocalExecutor` 接收本设备全部 LOCAL 会话的 `tool_execute` / `skill_sync_required` / `mcp_sync_required` / `tool_approval_resolved`。

审批上，附着形态仍是 TTY 询问或立即拒绝；常驻形态默认 `--on-approval=remote`（等其他端投票，默认 300 秒超时），TTY 位钉死，不会读 stdin。远端「总是允许」只放行这一次，不写入进程级免审表。

执行连接仍是同设备最后连上的那条。桌面端后启动会从 daemon 手里夺回，桌面端关闭后 `releaseDevice` 回坐到仍在线的 daemon。一个设备只跑一个常驻执行端。用户说明见 [mao-agent.md](../../skills/mao-cli/reference/mao-agent.md)。
