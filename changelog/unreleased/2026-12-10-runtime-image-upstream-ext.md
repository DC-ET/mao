### 后端

- **运行时镜像内置能力反哺官方 `Dockerfile.runtime`**：此前 Chrome、lark-cli、Python 基础/数据库、简体中文字形修正都由本部署的 overlay（`/data/runtime-image-ext`，不入仓库）叠加，按仓库定义重建镜像即全部丢失，且中文会落到 `Noto Sans CJK JP`（日式字形）、matplotlib 缺字。现固化进仓库镜像定义（不含 JDK / Maven，需要时另行安装或用本地构建层叠加），并给出能力开关：`INSTALL_CHROME` / `INSTALL_LARK_CLI` / `INSTALL_PYTHON_LIBS` / `INSTALL_PYTHON_DATA` / `INSTALL_CJK_SC_FONT`（默认全开），版本用 `CHROME_DEB_URL` / `LARK_CLI_VERSION` / `PLAYWRIGHT_CLI_VERSION` 覆盖。
- **镜像构建默认国内源**：`APT_MIRROR=mirrors.aliyun.com`、`NPM_REGISTRY=https://registry.npmmirror.com`、`PIP_INDEX_URL=https://mirrors.cloud.tencent.com/pypi/simple/`，均可在构建时覆盖；`scripts/build-runtime-image.sh` 只在 `TAG=latest`（或 `PROMOTE_LATEST=1`）时同步 `latest` tag，构建验证 tag 不再覆盖线上镜像。
- **简体中文字形修正**：从 `fonts-noto-cjk` 的 TTC 提取 SC face 为独立 OTF，fontconfig 对 `lang` 含 `zh` 的请求优先 `Noto Sans CJK SC`，并把 matplotlib 默认 `font.sans-serif` 首位改为 `Noto Sans CJK SC`，脚本无需再自行设置字体。
- docker 模式部署需重建镜像（`bash scripts/build-runtime-image.sh`）并在管理后台「容器管理 → 重建全部」后生效；未重建的存量容器继续使用旧镜像。
