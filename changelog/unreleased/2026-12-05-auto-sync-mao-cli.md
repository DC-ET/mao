### 终端 CLI（mao-cli）

- **部署时自动同步全局 `mao` 命令**：仓库 `skills/mao-cli/` 随 `git pull` 更新后，服务器上全局安装的 `mao` / `mao-cli` 不再停在旧版。`scripts/deploy-admin.sh`、`scripts/deploy-desktop.sh`、`scripts/restart-backend.sh` 新增调用 `scripts/sync-mao-cli.sh`，按 `bin/`、`lib/`、`package.json` 的内容指纹比对，一致则跳过、不一致才重装（幂等，约 0.4s）；npm 缺失或安装失败只告警不阻断部署。也可单独执行 `bash scripts/sync-mao-cli.sh`。此前升级后 `mao env` / `mao digest` / `mao approval-rule` / `mao agent-report` 会报「未知模块」，现在随部署一并可用。
