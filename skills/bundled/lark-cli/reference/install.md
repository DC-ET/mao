# lark-cli 安装（Mao 环境）

Mao 服务器上 **`github.com` 不可达**（直连超时），所以官方的
`npx @larksuite/cli@latest install` 会在「下载 release 资产」这一步失败。
但 `registry.npmmirror.com` 可达且**完整镜像了 lark-cli 的二进制**，因此走镜像安装。

## 两步安装

> **目录用哪个**：本技能是**内置技能**（`skills/bundled/lark-cli/` 随仓库发版），
> 下文 `<本 skill 目录>` 一律使用**会话技能目录**（系统提示中本技能的 `Folder:` 路径，
> 形如 `/opt/mao-data/runtime/<uid>/<sid>/skills/lark-cli`）。容器模式下仓库源码目录不经挂载、
> 不可直接使用；下文所有 `cd <本 skill 目录>`、`bash scripts/...`、`npm install . -g`
> 都在会话技能目录里执行。

### 第 1 步：装官方二进制

```bash
cd <本 skill 目录>
bash scripts/install-lark-cli.sh
```

脚本行为：

1. 按 `uname -m` 选架构（amd64 / arm64）
2. 从 `https://registry.npmmirror.com/-/binary/lark-cli/v<版本>` 下载 tar.gz
3. 用同源 `checksums.txt` 校验 SHA-256（不匹配直接失败）
4. 安装到 `/usr/local/lib/lark-cli/lark-cli`（**故意不在 PATH 上**）

可用环境变量覆盖：`LARK_CLI_VERSION`、`LARK_CLI_LIB_DIR`、`LARK_CLI_MIRROR`。

> 为什么二进制不放在 PATH 上：PATH 上的 `lark-cli` 要留给本 skill 的 shim
> （负责注入 UAT）。两者分离后，Agent 只要调 `lark-cli` 就自动带上用户级凭证。

### 第 2 步：把 shim 装到 PATH

```bash
cd <本 skill 目录>
npm install . -g
```

这会在 `/usr/local/node/bin/` 建立 `lark-cli` 软链，指向 `bin/lark-uat-shim.js`。
（与 `bigdata-cli`、`access-cli`、`mao-cli` 等现有 CLI skill 的安装方式一致。）

### 验证

```bash
lark-cli --version      # lark-cli version 1.0.98
lark-cli skills list    # 应列出 28 个领域文档，不需要凭证
```

## 版本升级

```bash
LARK_CLI_VERSION=1.0.97 bash scripts/install-lark-cli.sh
```

脚本检测到已装版本与目标不同会自动替换。

## 分发方式（内置技能）

本技能是**内置技能**：目录 `skills/bundled/lark-cli/` 随仓库发版，部署后自动进入系统 Skills，
不需要走管理后台整目录上传，也不需要在 Agent 表单里勾选。

- 只放 shim / 安装脚本 / 文档（约 84KB）：技能视图会把整个目录拷进每个会话副本，
  **47MB 官方二进制不得入目录**，它由 `Dockerfile.runtime`（`LARK_CLI_VERSION`）预装。
- 新增服务器或容器重建后，先确认 `lark-cli --version` 是否可用；缺二进制时执行
  `bash scripts/install-lark-cli.sh`（或重建 `mao-runtime` 镜像）。
- 运行依赖状态（二进制版本 / shim 入口 / 版本一致性）在管理后台 Skills 页「运行依赖」列，
  provider 为 `backend-ts/src/skill-deps/providers/lark-deps.provider.ts`。

## 检查安装是否完整

```bash
ls -l /usr/local/lib/lark-cli/lark-cli     # 二进制存在且可执行
readlink -f /usr/local/node/bin/lark-cli   # 指向本 skill 的 shim
lark-cli skills read lark-doc | head -5    # 内嵌文档可读
```
