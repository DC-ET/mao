### 后端

- **修复 LOCAL 会话提示词里的技能文档路径不可读**：LOCAL 提示词原先固定拼 `~/.mao/runtime/<sid>/skills/...`，但桌面实际落盘在 `~/.mao/runtime/<hostKey>/<sid>/skills`、mao-agent 在 `~/.mao/agent-cli/runtime/<sid>/skills`，Agent 按提示词 `read_file` 必然找不到技能。现在执行端在 `skill_sync_done` 上报实际技能目录，服务端落库后按它拼 `SKILL.md` 路径；未上报时不输出错误路径。

### 桌面 Electron

- **技能同步上报执行端技能目录**：主进程完成同步后把 `localSkillsDir`（`~` 展示路径）带回渲染层，`skill_sync_done` 一并上报服务端。

### 终端 CLI（mao-agent）

- **技能同步上报本机技能目录**：`skill_sync_done` 带上 `~/.mao/agent-cli/runtime/<sid>/skills`，LOCAL 提示词的技能路径在 CLI 会话同样可读。
