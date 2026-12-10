#!/usr/bin/env bash
# 构建 Mao 用户运行时容器镜像 mao-runtime:<tag>（技术方案 §6 部署）。
#
# 前置：宿主机已安装 Docker；在仓库根目录执行。
# sharp / node-pty 版本自动取自 backend-ts/package.json，保证与后端依赖一致；
# 镜像内 Node 版本由 FROM 固定（node:22），宿主机 Node 升级后必须同步重建镜像。
#
# 默认走国内镜像源（apt 阿里云 / npm npmmirror / pip 腾讯云），海外构建机可覆盖：
#   APT_MIRROR=deb.debian.org NPM_REGISTRY=https://registry.npmjs.org \
#   PIP_INDEX_URL=https://pypi.org/simple PIP_TRUSTED_HOST=pypi.org bash scripts/build-runtime-image.sh
# 镜像内置能力（Chrome / lark-cli / Python 库 / 数据档 / JDK / 简体中文字形）均可用
# INSTALL_CHROME=0 / INSTALL_LARK_CLI=0 / INSTALL_PYTHON_LIBS=0 / INSTALL_PYTHON_DATA=0 /
# INSTALL_JDK=0 / INSTALL_CJK_SC_FONT=0 关闭，版本可用 CHROME_DEB_URL / LARK_CLI_VERSION /
# PLAYWRIGHT_CLI_VERSION 覆盖。只有 TAG=latest（或显式 PROMOTE_LATEST=1）时才会同步 latest tag。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${MAO_RUNTIME_IMAGE:-mao-runtime}"
TAG="${1:-latest}"

if ! command -v docker >/dev/null 2>&1; then
  echo "错误：未检测到 docker 命令，请先安装 Docker" >&2
  exit 1
fi

SHARP_VERSION="$(node -e "console.log(require('${ROOT_DIR}/backend-ts/package.json').dependencies.sharp || 'latest')")"
NODE_PTY_VERSION="$(node -e "console.log(require('${ROOT_DIR}/backend-ts/package.json').dependencies['node-pty'] || 'latest')")"
MCP_SDK_VERSION="$(node -e "console.log(require('${ROOT_DIR}/backend-ts/package.json').dependencies['@modelcontextprotocol/sdk'] || 'latest')")"
MINIMATCH_VERSION="$(node -e "console.log(require('${ROOT_DIR}/backend-ts/package.json').dependencies.minimatch || 'latest')")"
YAML_VERSION="$(node -e "console.log(require('${ROOT_DIR}/backend-ts/package.json').dependencies.yaml || 'latest')")"

# 镜像源（默认国内；海外构建机可用环境变量覆盖）
APT_MIRROR="${APT_MIRROR:-mirrors.aliyun.com}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
PIP_INDEX_URL="${PIP_INDEX_URL:-https://mirrors.cloud.tencent.com/pypi/simple/}"
PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST:-mirrors.cloud.tencent.com}"

# 预置能力开关与版本
INSTALL_CHROME="${INSTALL_CHROME:-1}"
CHROME_DEB_URL="${CHROME_DEB_URL:-https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb}"
PLAYWRIGHT_CLI_VERSION="${PLAYWRIGHT_CLI_VERSION:-latest}"
INSTALL_LARK_CLI="${INSTALL_LARK_CLI:-1}"
LARK_CLI_VERSION="${LARK_CLI_VERSION:-1.0.98}"
LARK_CLI_BASE_URL="${LARK_CLI_BASE_URL:-https://registry.npmmirror.com/-/binary/lark-cli}"
INSTALL_PYTHON_LIBS="${INSTALL_PYTHON_LIBS:-1}"
INSTALL_PYTHON_DATA="${INSTALL_PYTHON_DATA:-1}"
INSTALL_JDK="${INSTALL_JDK:-1}"
INSTALL_CJK_SC_FONT="${INSTALL_CJK_SC_FONT:-1}"

echo "构建 ${IMAGE}:${TAG}"
echo "  native: sharp=${SHARP_VERSION} node-pty=${NODE_PTY_VERSION} mcp-sdk=${MCP_SDK_VERSION} minimatch=${MINIMATCH_VERSION} yaml=${YAML_VERSION}"
echo "  mirror: apt=${APT_MIRROR} npm=${NPM_REGISTRY} pip=${PIP_INDEX_URL}"
echo "  extras: chrome=${INSTALL_CHROME} lark-cli=${INSTALL_LARK_CLI}(v${LARK_CLI_VERSION}) python-libs=${INSTALL_PYTHON_LIBS} python-data=${INSTALL_PYTHON_DATA} jdk=${INSTALL_JDK} cjk-sc=${INSTALL_CJK_SC_FONT}"

docker build \
  --build-arg SHARP_VERSION="${SHARP_VERSION}" \
  --build-arg NODE_PTY_VERSION="${NODE_PTY_VERSION}" \
  --build-arg MCP_SDK_VERSION="${MCP_SDK_VERSION}" \
  --build-arg MINIMATCH_VERSION="${MINIMATCH_VERSION}" \
  --build-arg YAML_VERSION="${YAML_VERSION}" \
  --build-arg APT_MIRROR="${APT_MIRROR}" \
  --build-arg NPM_REGISTRY="${NPM_REGISTRY}" \
  --build-arg PIP_INDEX_URL="${PIP_INDEX_URL}" \
  --build-arg PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST}" \
  --build-arg INSTALL_CHROME="${INSTALL_CHROME}" \
  --build-arg CHROME_DEB_URL="${CHROME_DEB_URL}" \
  --build-arg PLAYWRIGHT_CLI_VERSION="${PLAYWRIGHT_CLI_VERSION}" \
  --build-arg INSTALL_LARK_CLI="${INSTALL_LARK_CLI}" \
  --build-arg LARK_CLI_VERSION="${LARK_CLI_VERSION}" \
  --build-arg LARK_CLI_BASE_URL="${LARK_CLI_BASE_URL}" \
  --build-arg INSTALL_PYTHON_LIBS="${INSTALL_PYTHON_LIBS}" \
  --build-arg INSTALL_PYTHON_DATA="${INSTALL_PYTHON_DATA}" \
  --build-arg INSTALL_JDK="${INSTALL_JDK}" \
  --build-arg INSTALL_CJK_SC_FONT="${INSTALL_CJK_SC_FONT}" \
  -f "${ROOT_DIR}/Dockerfile.runtime" \
  -t "${IMAGE}:${TAG}" \
  "${ROOT_DIR}"

# 默认 tag 与 MAO_CONTAINER_IMAGE（mao-runtime:latest）对齐；构建测试 tag 时不覆盖 latest
if [ "${TAG}" = "latest" ] || [ "${PROMOTE_LATEST:-0}" = "1" ]; then
  if [ "${TAG}" != "latest" ]; then docker tag "${IMAGE}:${TAG}" "${IMAGE}:latest"; fi
  echo "完成：${IMAGE}:${TAG}（已同步 tag ${IMAGE}:latest）"
else
  echo "完成：${IMAGE}:${TAG}（未改动 ${IMAGE}:latest，验证通过后可 PROMOTE_LATEST=1 重跑或 docker tag 提升）"
fi
