#!/bin/bash
# =============================================================================
# sync-mao-cli.sh — 把仓库里的 skills/mao-cli 同步到全局 npm 安装（`mao` 命令）
#
# 背景：skills/mao-cli/ 随 git pull 自动更新，会话内的技能视图也按内容指纹自动
# 物化；但 shell 里的 `mao` 来自全局 npm 安装，没有任何步骤会重装它，于是脚本
# 一直在跑几周前的代码（命令模块缺 env / digest / approval-rule / agent-report）。
#
# 判断依据是**内容指纹**而不是版本号：package.json 的 version 长期停在 2.0.0，
# 拿版本号比对会永久误判「已是最新」。
#
# 用法：由部署脚本自动调用，也可手工执行：
#   bash scripts/sync-mao-cli.sh
#
# 约束：失败只告警退出 0——CLI 同步不该把发布流程卡住。
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
SKILL_DIR="$PROJECT_DIR/skills/mao-cli"

log() { echo "==> [mao-cli] $*"; }
warn() { echo "[mao-cli] 警告：$*" >&2; }

if [ ! -f "$SKILL_DIR/package.json" ]; then
  warn "未找到 $SKILL_DIR/package.json，跳过（非完整检出？）"
  exit 0
fi

# npm 不在 PATH 是常见情况（fnm / nvm 只把 node 软链到 /usr/local/bin，npm 留在
# 版本目录里；systemd、cron 这类非交互环境读不到 .bashrc 的 fnm env）。此时按
# node 的真实路径推导同目录的 npm，避免部署时静默跳过。
NPM_BIN="$(command -v npm || true)"
if [ -z "$NPM_BIN" ] && command -v node >/dev/null 2>&1; then
  NODE_REAL="$(readlink -f "$(command -v node)" 2>/dev/null || true)"
  if [ -n "$NODE_REAL" ] && [ -x "$(dirname "$NODE_REAL")/npm" ]; then
    NPM_BIN="$(dirname "$NODE_REAL")/npm"
  fi
fi

if [ -z "$NPM_BIN" ]; then
  warn "未找到 npm，跳过全局 mao 同步"
  exit 0
fi

NPM_ROOT="$(PATH="$(dirname "$NPM_BIN"):$PATH" "$NPM_BIN" root -g 2>/dev/null || true)"
if [ -z "$NPM_ROOT" ]; then
  warn "npm root -g 取值失败，跳过全局 mao 同步"
  exit 0
fi
INSTALLED_DIR="$NPM_ROOT/mao-cli"

# npm install . -g 对「本地目录」默认装成**软链**（node_modules/mao-cli -> 仓库目录），
# 而不是副本；这种形态下仓库一改就等于全局已生效，重装没有意义，只需保证符号链接在。
INSTALLED_LINK_TARGET=""
if [ -L "$INSTALLED_DIR" ]; then
  INSTALLED_LINK_TARGET="$(readlink -f "$INSTALLED_DIR" 2>/dev/null || true)"
fi

# 指纹 = 实际发布内容的相对路径与内容摘要（与 package.json 的 files 字段一致），
# 跨两个目录可比。文档也算在内：全局安装里带着 SKILL.md / reference/，漂移了同样
# 应该以仓库为准，多装一次的成本只有 0.4s。
PAYLOAD_PATHS="bin lib template reference SKILL.md business_process.md README.md package.json"

tree_fingerprint() {
  local dir="$1" p existing=""
  [ -d "$dir" ] || { echo "missing"; return; }
  for p in $PAYLOAD_PATHS; do
    [ -e "$dir/$p" ] && existing="$existing $p"
  done
  (
    cd "$dir" || exit 1
    # shellcheck disable=SC2086
    find $existing -type f -print0 2>/dev/null \
      | sort -z \
      | xargs -0 -r sha256sum 2>/dev/null \
      | sha256sum \
      | cut -d' ' -f1
  )
}

SRC_FP="$(tree_fingerprint "$SKILL_DIR")"
DST_FP="$(tree_fingerprint "$INSTALLED_DIR")"

# 形态一：旧的软链形态（npm 对本地目录默认装软链），指向本仓库时仓库更新即生效。
# 仍会继续往下走一次重装，把软链换成实体副本，摆脱对工作区目录存活性的依赖。
LINK_TO_REPO=0
if [ -n "$INSTALLED_LINK_TARGET" ] && [ "$INSTALLED_LINK_TARGET" = "$SKILL_DIR" ]; then
  LINK_TO_REPO=1
fi

# 形态二：实体副本，按指纹比对。
if [ "$LINK_TO_REPO" = "0" ] && [ -n "$SRC_FP" ] && [ "$SRC_FP" = "$DST_FP" ]; then
  log "全局 mao 已是最新（fingerprint ${SRC_FP:0:12}），跳过"
  exit 0
fi

if [ "$DST_FP" = "missing" ]; then
  log "全局 mao 未安装，开始安装..."
elif [ "$LINK_TO_REPO" = "1" ]; then
  log "全局 mao 目前是软链（-> 仓库），改为实体副本安装..."
else
  log "全局 mao 与仓库不一致（${DST_FP:0:12} → ${SRC_FP:0:12}），开始更新..."
fi

# --install-links：强制装成实体副本而不是指向工作区的软链，工作区被清理后命令仍可用。
if ! ( cd "$SKILL_DIR" && PATH="$(dirname "$NPM_BIN"):$PATH" "$NPM_BIN" install . -g --install-links --force --no-audit --no-fund ) >/tmp/mao-cli-sync.log 2>&1; then
  warn "npm install . -g 失败，全局 mao 保持旧版本；详情见 /tmp/mao-cli-sync.log"
  tail -5 /tmp/mao-cli-sync.log >&2 || true
  exit 0
fi

# 自检：重新取指纹 + 确认 PATH 上的 mao 指向本次安装
NEW_FP="$(tree_fingerprint "$INSTALLED_DIR")"
if [ "$NEW_FP" != "$SRC_FP" ]; then
  warn "安装后指纹仍不一致（${NEW_FP:0:12}），请检查 $INSTALLED_DIR"
  exit 0
fi

MAO_BIN="$(command -v mao || true)"
if [ -n "$MAO_BIN" ]; then
  MAO_REAL="$(cd "$(dirname "$MAO_BIN")" && pwd)/$(basename "$MAO_BIN")"
  log "已更新全局 mao：$MAO_REAL（$(ls "$INSTALLED_DIR/lib/commands" 2>/dev/null | wc -l) 个命令模块）"
else
  warn "安装成功但 PATH 里没有 mao；若是 nvm/fnm 环境请检查 npm prefix 是否与当前 PATH 一致"
fi

exit 0
