#!/bin/bash
# Blue-green restart for the TypeScript backend (9080 <-> 9081).
# Used by manual deploys.
# Deploy to ${app.root-dir}/backend-ts/restart.sh (default /opt/mao/backend-ts/restart.sh).

set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(dirname "$APP_DIR")"

# Cloud shell sessions SIGKILL their process group on close; re-exec under setsid
# so blue-green deploy (health check, nginx switch, drain scheduling) can finish.
if [ -z "${MAO_RESTART_DETACHED:-}" ]; then
  export MAO_RESTART_DETACHED=1
  exec setsid "$0" "$@"
fi

# 仓库里的 skills/mao-cli 更新后，全局 `mao` 命令不会自己变；按内容指纹补齐一次。
# 放在 setsid 脱离之后执行，避免上面的 exec 自调用把它跑两遍。三种入口
# （scripts/restart-backend.sh、手工 ./restart.sh、管理后台重启 API）都经过这里；
# 脚本恒退出 0，同步失败不影响重启。
bash "${ROOT_DIR}/scripts/sync-mao-cli.sh" || true

BG_LIB_PATH="${ROOT_DIR}/scripts/lib/blue-green.sh"

if [ ! -f "$BG_LIB_PATH" ]; then
  echo "Blue-green library not found: $BG_LIB_PATH" >&2
  exit 1
fi

# shellcheck source=/dev/null
source "$BG_LIB_PATH"
export BG_LIB_PATH
bg_deploy "$APP_DIR"
