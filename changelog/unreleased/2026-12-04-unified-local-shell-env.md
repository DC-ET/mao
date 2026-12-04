### 后端

- **LOCAL 执行端与 CLOUD 同注入面**：`tool_execute` 帧随附会话 shell 环境包（`MAO_TOKEN` 短效 shell JWT / `ECP_TOKEN` / `COMPANY_SSO_TOKEN` / `LARKSUITE_CLI_*` / `GIT_TOKEN_*` / `MAO_BASE_URL` / `MAO_TASK_NAME` / 三级环境变量），中继终端 `open` 帧与新增的 `shell_env_request` 帧同源。构建失败只省略该字段，不影响工具与终端创建。

### 前端（桌面 / Web / 安卓）

- **三级环境变量在 LOCAL 也生效**：设置页文案改为「云端与本机执行都生效」；LOCAL 会话的 Agent shell 与内嵌终端按会话取同一份合并结果注入（本机 `.zshrc` 与 `HOME` / `PATH` 保留）。

### 桌面 Electron

- **LOCAL shell 补齐平台凭据**：Agent shell 每条命令前注入 `ECP_TOKEN` / 公司 SSO / 飞书 UAT / 私有仓 `GIT_TOKEN_*`（askpass 脚本落本机），内嵌终端与中继终端在 spawn 时注入；登录态变化整表失效。
- **`MAO_TOKEN` 改为短效 shell JWT**：此前注入的是本机 auth.json 里的用户 access token（长寿命）；现在与 CLOUD 一致，每条命令前现签 2 小时票，过期即弃。
- **修复切换服务器后同号会话命中旧站点凭据**：环境包缓存同时绑定登录态与站点，切换服务器时整表失效，不再把上一个站点的 `MAO_TOKEN` 等注入新站点的同号会话。
- **修复每条命令前重复写入会话标识**：`MAO_SESSION_ID` / `MAO_SESSION_WORKSPACE` 只由环境包写入一次。

### 终端 CLI（mao-agent）

- **LOCAL shell 注入会话凭据**：撤销「子进程不注入 `MAO_TOKEN`」的旧例外，改为与 CLOUD / 桌面同注入面（`MAO_TOKEN` / `ECP_TOKEN` / 三级变量等）；无环境包时退回纯本机环境。
- **中继终端**同样应用服务端下发的环境包。
