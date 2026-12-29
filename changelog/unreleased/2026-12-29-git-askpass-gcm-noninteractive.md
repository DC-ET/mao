### 后端

- **修复 Windows 上 Agent 执行 Git 操作时弹出 Git Credential Manager 登录框**：注入 `GIT_ASKPASS` 时一并注入 `GCM_INTERACTIVE=never`、`GIT_TERMINAL_PROMPT=0`，并通过 `GIT_CONFIG_PARAMETERS` 清空本机 `credential.helper`，让凭据获取直接走平台下发的 `GIT_TOKEN_*` + askpass，不再被 Windows 自带的 GCM 图形弹窗拦住（无凭据时也不会弹窗挂起）。覆盖 LOCAL 会话、云端 Shell / 终端、仓库克隆、Git 写操作与哨兵脚本探针；`GCM_INTERACTIVE` 与 `GIT_CONFIG_*` 加入环境变量保留键，三层变量不可覆盖。
- **askpass 脚本改为纯 bash 实现**：去掉对 grep / sed / tr 的依赖，并支持带端口 / userinfo 的仓库地址，Windows 上 PATH 不含 Git usr/bin 时也能正确取到 Token。

### 桌面 Electron

- **修复本地 askpass 脚本权限与 Windows 路径**：本机落盘权限由 0600 改为 0700（POSIX 上 git 经 shell 执行脚本必须有可执行位），Windows 下 `GIT_ASKPASS` 路径使用正斜杠；Git 面板的 fetch / pull / push 关闭 GCM 弹窗（`GCM_INTERACTIVE=never`）。

### 终端 CLI（mao-agent）

- 同步桌面 Electron 的 `localShell.cjs` 修复：askpass 权限 0700、Windows 正斜杠路径、无环境包时清理 GCM 相关环境键。

### 前端（桌面 / Web / 安卓）

- 环境变量配置的保留键提示补上 `GCM_INTERACTIVE` 与 `GIT_CONFIG_*` 前缀，与后端校验口径一致。

### 管理后台

- 系统环境变量的保留键提示同步补上 `GCM_INTERACTIVE` 与 `GIT_CONFIG_*` 前缀。
