#!/bin/bash
# =============================================================================
# deploy-desktop.sh — 构建桌面端前端并原子化发布到线上目录
#
# 生产 Nginx root 为 /opt/mao/desktop/dist（线上 git 检出）。
# 构建产物先写进暂存目录 desktop/dist.build（MAO_BUILD_OUT_DIR），校验通过后复制到
# dist.new，再以目录重命名切换上线：构建或复制中途被打断都不影响线上目录，
# 用户侧没有部署窗口 404/500。
#
# 用法：
#   ./deploy-desktop.sh
#
# 说明：本脚本不接受任何参数（历史上的 --dry-run 从未生效，参数会被静默忽略
# 而直接执行真实构建，故已移除）。传入未知参数时直接报错退出。
# 部署后无需重启服务；Web 刷新即生效，Electron / 安卓远程加载同源刷新即可。
# 注意：后端接口改动仍需重启后端服务（Agent 不代劳）。
# =============================================================================
set -euo pipefail

if [ "$#" -gt 0 ]; then
  echo "错误：deploy-desktop.sh 不接受参数，收到：$*" >&2
  echo "提示：本脚本无 dry-run 预览模式，传入参数一律报错退出。" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
DESKTOP_DIR="$PROJECT_DIR/desktop"
LIVE_DIR="/opt/mao/desktop/dist"
STAGING_DIR="$DESKTOP_DIR/dist.build"
NEW_DIR="$LIVE_DIR.new"
OLD_DIR="$LIVE_DIR.old"

# 自愈：上次切换若在两次 mv 之间被打断，会留下「线上缺失 + 旧版在 dist.old」，
# 这里先把旧版放回去再继续，避免带缺目录往下跑。
if [ ! -d "$LIVE_DIR" ] && [ -d "$OLD_DIR" ]; then
  echo "==> 检测到上次切换中断，恢复旧版 $LIVE_DIR"
  mv "$OLD_DIR" "$LIVE_DIR"
fi
rm -rf "$NEW_DIR" "$OLD_DIR"

echo "==> 构建前端（vue-tsc + vite build → 暂存目录 $STAGING_DIR）..."
cd "$DESKTOP_DIR"
rm -rf "$STAGING_DIR"
MAO_BUILD_OUT_DIR=dist.build npm run build

if [ ! -d "$STAGING_DIR/assets" ] || [ -z "$(ls -A "$STAGING_DIR/assets")" ]; then
  echo "错误：构建产物 $STAGING_DIR/assets 不存在或为空（未发布，线上保持旧版）" >&2
  exit 1
fi

echo "==> 发布到线上目录 $LIVE_DIR ..."
rsync -a --delete "$STAGING_DIR/" "$NEW_DIR/"
if [ ! -d "$NEW_DIR/assets" ] || [ -z "$(ls -A "$NEW_DIR/assets")" ]; then
  echo "错误：发布副本 $NEW_DIR 不完整（未切换，线上保持旧版）" >&2
  exit 1
fi
# 切换：两次 rename，微秒级间隙；旧版挪进 dist.old 后立即删除
if [ -d "$LIVE_DIR" ]; then
  mv "$LIVE_DIR" "$OLD_DIR"
fi
mv "$NEW_DIR" "$LIVE_DIR"
rm -rf "$OLD_DIR" "$STAGING_DIR"

echo "构建完成：$LIVE_DIR/（刷新页面生效）"

# 仓库里的 skills/mao-cli 更新后，全局 `mao` 命令不会自己变；这里按内容指纹补齐。
# 失败不影响已完成的构建（脚本本身也恒退出 0，这里再加一层兜底）。
if [ -f "$SCRIPT_DIR/sync-mao-cli.sh" ]; then
  bash "$SCRIPT_DIR/sync-mao-cli.sh" || true
fi
