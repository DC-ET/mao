#!/bin/bash
# UAT 健康检查：确认当前 shell 环境下 lark-cli 的用户级凭证可用。
#
# 用法：
#   bash scripts/check-uat.sh           # 人类可读
#   bash scripts/check-uat.sh --quiet   # 仅退出码（供定时任务/告警用）
#
# 退出码：0 可用 / 1 ECP 会话缺失或失效（用户需重新登录）/ 2 UAT 被飞书拒绝 / 3 其他
set -uo pipefail

QUIET="${1:-}"
say() {
  if [ "$QUIET" != "--quiet" ]; then
    echo "$@"
  fi
}

# ── 1. ECP 会话票是否存在 ──
ECP_TOKEN="${ECP_TOKEN:-}"
ACCESSONE="${HOME}/.config/com.access.accessone/profiles.json"
if [ -z "$ECP_TOKEN" ] && [ ! -f "$ACCESSONE" ]; then
  say "✗ 无 ECP 会话票（环境变量与 AccessOne 布局均无）"
  say "  → 用户需在 Mao 中重新完成 ECP 飞书登录"
  exit 1
fi

SOURCE="AccessOne 账户档"
if [ -n "$ECP_TOKEN" ]; then
  SOURCE="环境变量 ECP_TOKEN"
fi
say "✓ ECP 会话票存在（来源：${SOURCE}）"

# ── 2. 经 shim 取 UAT，并做一次真实 API 调用（取自身用户信息，开销最小）──
OUT="$(LARK_UAT_DEBUG=1 lark-cli contact +get-user 2>&1)"
CODE=$?

DEBUG_LINE="$(printf '%s' "$OUT" | grep 'lark-uat-shim' | head -1)"
if [ -n "$DEBUG_LINE" ]; then
  say "✓ 已取得 UAT：${DEBUG_LINE}"
fi

if printf '%s' "$OUT" | grep -qE 'ECP_SESSION_INVALID|ECP_MISSING'; then
  say "✗ ECP 会话票失效或缺失"
  say "  → 用户需在 Mao 中重新完成 ECP 飞书登录"
  exit 1
fi

if printf '%s' "$OUT" | grep -qE '"code":[[:space:]]*20005|invalid access token'; then
  say "✗ UAT 被飞书拒绝（20005 invalid access token）"
  say "  → 检查 ECP 换票接口是否返回了正确 App 的 UAT，或用户授权是否已被撤销"
  exit 2
fi

if [ "$CODE" -ne 0 ]; then
  say "✗ lark-cli 调用失败（退出码 ${CODE}）"
  printf '%s\n' "$OUT" | head -20
  exit 3
fi

SUMMARY="$(printf '%s' "$OUT" | tr -d '\n' | head -c 200)"
say "✓ UAT 有效，用户级 API 调用成功：${SUMMARY}"
exit 0
