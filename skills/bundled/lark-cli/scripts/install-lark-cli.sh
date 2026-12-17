#!/bin/bash
# 全局安装 lark-cli（官方二进制，经 npmmirror 镜像获取；GitHub 在 Mao 环境不可达）
#
# 设计：把「官方 Go 二进制」与「PATH 上的 lark-cli 入口」分离
#   - 二进制落在 /usr/local/lib/lark-cli/lark-cli（不在 PATH）
#   - PATH 上的 lark-cli 由本 skill 的 shim 提供（负责 ECP→UAT 注入）
# 这样 Agent 直接调用 `lark-cli` 就能自动带上用户级 UAT。
set -euo pipefail

VERSION="${LARK_CLI_VERSION:-1.0.101}"
LIB_DIR="${LARK_CLI_LIB_DIR:-/usr/local/lib/lark-cli}"
BIN="${LIB_DIR}/lark-cli"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) GOARCH=amd64 ;;
  aarch64|arm64) GOARCH=arm64 ;;
  *) echo "unsupported arch: $ARCH" >&2; exit 1 ;;
esac
case "$(uname -s)" in
  Linux) GOOS=linux ;;
  Darwin) GOOS=darwin ;;
  *) echo "unsupported os: $(uname -s)" >&2; exit 1 ;;
esac

ARCHIVE="lark-cli-${VERSION}-${GOOS}-${GOARCH}.tar.gz"
MIRROR="${LARK_CLI_MIRROR:-https://registry.npmmirror.com/-/binary/lark-cli/v${VERSION}}"

echo "==> 检查已安装版本"
if [ -x "$BIN" ]; then
  current="$("$BIN" --version 2>/dev/null | awk '{print $NF}')"
  if [ "$current" = "$VERSION" ]; then
    echo "lark-cli ${VERSION} 已安装，跳过（如需重装请先删除 ${LIB_DIR}）"
    exit 0
  fi
  echo "已有版本 ${current}，将升级到 ${VERSION}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> 下载 ${ARCHIVE}"
# 镜像链：npmmirror（默认）→ GitHub（若环境允许）
for base in "$MIRROR" "https://github.com/larksuite/cli/releases/download/v${VERSION}"; do
  if curl -fsSL --max-time 180 -o "${TMP}/${ARCHIVE}" "${base}/${ARCHIVE}"; then
    echo "    来自 ${base}"
    break
  fi
  echo "    失败，尝试下一个源"
done
[ -s "${TMP}/${ARCHIVE}" ] || { echo "下载失败：所有镜像均不可用" >&2; exit 1; }

echo "==> 校验 SHA-256"
if curl -fsSL --max-time 60 -o "${TMP}/checksums.txt" "${MIRROR}/checksums.txt"; then
  expected="$(awk -v f="$ARCHIVE" '$2==f {print $1}' "${TMP}/checksums.txt")"
  if [ -n "$expected" ]; then
    actual="$(sha256sum "${TMP}/${ARCHIVE}" | awk '{print $1}')"
    if [ "$expected" != "$actual" ]; then
      echo "校验失败：期望 ${expected}，实际 ${actual}" >&2
      exit 1
    fi
    echo "    OK"
  else
    echo "    checksums.txt 中未找到 ${ARCHIVE}，跳过"
  fi
else
  echo "    无法获取 checksums.txt，跳过校验（建议手工核对）"
fi

echo "==> 安装到 ${LIB_DIR}"
mkdir -p "$LIB_DIR"
tar -xzf "${TMP}/${ARCHIVE}" -C "$TMP"
install -m 0755 "${TMP}/lark-cli" "$BIN"
"$BIN" --version

echo
echo "==> 完成。下一步：安装本 skill 的 PATH 入口（提供 ECP→UAT 注入）"
echo "    cd <本 skill 目录> && npm install . -g"
echo "    若 PATH 上已有同名 lark-cli（官方 npm 包 @larksuite/cli），先 npm uninstall -g @larksuite/cli 让出名字"
echo "    然后用 'lark-cli skills list' 验证（该命令不需要凭证）"
