#!/bin/bash
# =============================================================================
# publish-artifacts.sh — 异地构建产物发布（构建机 rsync dist.new 后本机原子切换）
#
# 配套对接文档：docs/guides/remote-build-rsync-deploy.md（给构建机 AI Agent 的完整说明）。
#
# 用法：
#   bash scripts/publish-artifacts.sh <admin|desktop|backend>              # 发布
#   bash scripts/publish-artifacts.sh <admin|desktop|backend> --rollback   # 切回上一版
#
# 约定：构建机把产物 rsync 到组件目录下的 dist.new/（含 manifest.json），本脚本负责
# 校验（manifest 的 git_sha 必须等于本机 /opt/mao HEAD）→ 原子切换（mv）→ 探测；
# 后端切换后用 backend-ts/restart.sh 蓝绿重启。旧版留在 dist.old（回滚窗口），
# 下次发布时清理。切换中断自愈：线上缺失而 dist.old 尚在时，下次运行自动恢复旧版。
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

usage() {
  echo "用法：bash scripts/publish-artifacts.sh <admin|desktop|backend> [--rollback]" >&2
  exit 2
}

[ "$#" -ge 1 ] || usage
COMPONENT="$1"
shift
ROLLBACK=0
for arg in "$@"; do
  case "$arg" in
    --rollback) ROLLBACK=1 ;;
    *) usage ;;
  esac
done

case "$COMPONENT" in
  admin)   LIVE_DIR="$PROJECT_DIR/admin/dist" ;;
  desktop) LIVE_DIR="$PROJECT_DIR/desktop/dist" ;;
  backend) LIVE_DIR="$PROJECT_DIR/backend-ts/dist" ;;
  *) usage ;;
esac
NEW_DIR="$LIVE_DIR.new"
OLD_DIR="$LIVE_DIR.old"

restart_backend() {
  echo "==> 蓝绿重启后端..."
  bash "$PROJECT_DIR/backend-ts/restart.sh"
}

# 发布后探测：任一失败返回非 0（由调用方决定是否自动回滚）
probe() {
  local host='mao.etarch.cn' code asset
  case "$COMPONENT" in
    admin)
      code=$(curl -s -o /tmp/publish-probe.html -w '%{http_code}' -H "Host: $host" http://127.0.0.1/admin/)
      [ "$code" = 200 ] || { echo "探测失败：GET /admin/ -> $code" >&2; return 1; }
      asset=$(grep -o 'assets/index-[^"]*\.js' /tmp/publish-probe.html | head -1)
      [ -n "$asset" ] || { echo "探测失败：/admin/ 入口未引用主资源" >&2; return 1; }
      code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" "http://127.0.0.1/admin/$asset")
      [ "$code" = 200 ] || { echo "探测失败：GET /admin/$asset -> $code" >&2; return 1; }
      ;;
    desktop)
      code=$(curl -s -o /tmp/publish-probe.html -w '%{http_code}' -H "Host: $host" http://127.0.0.1/)
      [ "$code" = 200 ] || { echo "探测失败：GET / -> $code" >&2; return 1; }
      asset=$(grep -o 'assets/index-[^"]*\.js' /tmp/publish-probe.html | head -1)
      [ -n "$asset" ] || { echo "探测失败：/ 入口未引用主资源" >&2; return 1; }
      code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" "http://127.0.0.1/$asset")
      [ "$code" = 200 ] || { echo "探测失败：GET /$asset -> $code" >&2; return 1; }
      ;;
    backend)
      code=$(curl -s -o /tmp/publish-probe.json -w '%{http_code}' -H "Host: $host" http://127.0.0.1/api/v1/health)
      [ "$code" = 200 ] || { echo "探测失败：GET /api/v1/health -> $code" >&2; return 1; }
      grep -q '"status":"UP"' /tmp/publish-probe.json || { echo "探测失败：health 非 UP：$(cat /tmp/publish-probe.json)" >&2; return 1; }
      ;;
  esac
  echo "==> 探测通过"
}

if [ "$ROLLBACK" = 1 ]; then
  if [ ! -d "$OLD_DIR" ]; then
    echo "错误：$OLD_DIR 不存在，无可回滚版本" >&2
    exit 1
  fi
  echo "==> 回滚 $COMPONENT：恢复 $OLD_DIR"
  rm -rf "$NEW_DIR"
  mv "$LIVE_DIR" "$NEW_DIR"
  mv "$OLD_DIR" "$LIVE_DIR"
  rm -rf "$NEW_DIR"
  if [ "$COMPONENT" = backend ]; then
    restart_backend
  fi
  probe
  echo "回滚完成：$LIVE_DIR/"
  exit 0
fi

# ---- 发布 ----

# 自愈：上次切换若在两次 mv 之间被打断（线上缺失 + 旧版在 dist.old），先恢复旧版
if [ ! -d "$LIVE_DIR" ] && [ -d "$OLD_DIR" ]; then
  echo "==> 检测到上次切换中断，恢复旧版 $LIVE_DIR"
  mv "$OLD_DIR" "$LIVE_DIR"
fi

if [ ! -d "$NEW_DIR" ]; then
  echo "错误：未找到 $NEW_DIR（构建机产物应 rsync 到此目录）" >&2
  exit 1
fi

# manifest 校验：git_sha 必须与本机检出一致（dist 编译自 A、迁移/技能来自 B 会出诡异问题）
if [ ! -f "$NEW_DIR/manifest.json" ]; then
  echo "错误：$NEW_DIR/manifest.json 缺失（构建机需随产物写入 manifest）" >&2
  exit 1
fi
BUILT_SHA=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).git_sha ?? "")' "$NEW_DIR/manifest.json")
EXPECTED_SHA=$(git -C "$PROJECT_DIR" rev-parse HEAD)
if [ "$BUILT_SHA" != "$EXPECTED_SHA" ]; then
  echo "错误：产物 git_sha=${BUILT_SHA:-<空>} 与本机 HEAD=$EXPECTED_SHA 不一致。" >&2
  echo "      请先在服务器 git pull/checkout 到 $BUILT_SHA 后重跑本命令（产物无需重传）。" >&2
  exit 1
fi

# 产物兜底校验
case "$COMPONENT" in
  admin|desktop)
    if [ ! -f "$NEW_DIR/index.html" ] || [ -z "$(ls -A "$NEW_DIR/assets" 2>/dev/null)" ]; then
      echo "错误：$NEW_DIR 产物不完整（缺 index.html 或 assets 为空），未切换，线上保持旧版" >&2
      exit 1
    fi
    ;;
  backend)
    if [ -z "$(ls -A "$NEW_DIR" | grep -v '^manifest.json$')" ]; then
      echo "错误：$NEW_DIR 除 manifest 外为空，未切换，线上保持旧版" >&2
      exit 1
    fi
    ;;
esac

echo "==> 发布 $COMPONENT（$BUILT_SHA）：$NEW_DIR -> $LIVE_DIR"
rm -rf "$OLD_DIR"
if [ -d "$LIVE_DIR" ]; then
  mv "$LIVE_DIR" "$OLD_DIR"
fi
mv "$NEW_DIR" "$LIVE_DIR"

if [ "$COMPONENT" = backend ]; then
  restart_backend
fi

if ! probe; then
  if [ -d "$OLD_DIR" ]; then
    echo "==> 探测失败，自动切回旧版" >&2
    rm -rf "$NEW_DIR"
    mv "$LIVE_DIR" "$NEW_DIR"
    mv "$OLD_DIR" "$LIVE_DIR"
    rm -rf "$NEW_DIR"
    if [ "$COMPONENT" = backend ]; then
      restart_backend
    fi
  fi
  echo "发布失败：$COMPONENT 已恢复旧版" >&2
  exit 1
fi

echo "发布完成：$LIVE_DIR/（旧版保留在 ${OLD_DIR}，回滚：bash $0 $COMPONENT --rollback）"
