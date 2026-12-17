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

这会在 npm 全局前缀的 `bin/` 下建立 `lark-cli` 软链，指向 `bin/lark-uat-shim.js`。
（与 `bigdata-cli`、`access-cli`、`mao-cli` 等现有 CLI skill 的安装方式一致。）

前缀不要写死成 `/usr/local/node/bin`：`npm prefix -g` 才是实际位置
（nvm / fnm 管理的 Node 会落在各自的版本目录下）。用下面这条确认：

```bash
readlink -f "$(command -v lark-cli)"    # 应指向 .../lark-cli/bin/lark-uat-shim.js
```

### 同名 bin 冲突（`EEXIST`）

**不要 `npm install -g @larksuite/cli`**（或 `npx @larksuite/cli@latest install`）。那个官方 npm 包的
bin 也叫 `lark-cli`，和本技能的 shim 抢同一个名字：npm 遇到同名 bin 会直接 `EEXIST` 拒绝覆盖
（npm 10 / 11 行为一致，软链与悬空软链同样如此），结果是 shim 装不上、PATH 上永远是官方入口、
所有飞书调用丢 ECP→UAT 注入。

我们用的是 `/usr/local/lib/lark-cli/lark-cli` 这个 Go 二进制，官方 npm 包在这里没有用途。

已经中招（Skills 页「运行依赖」显示「依赖安装失败」，tooltip 指向 `.../@larksuite/cli/scripts/run.js`）时：

- **推荐**：在管理后台 Skills 页点「安装依赖」。安装链会用 `npm uninstall -g @larksuite/cli`
  卸载那个包、让出 `lark-cli` 名字（走 npm 自己的账本，不手工搬文件），再装 shim；
  卸载失败或卸载后入口仍被占用会明确报错，失败原因会写进未就绪条目的状态 tooltip。
- 手工兜底：

  ```bash
  npm uninstall -g @larksuite/cli          # 让出 bin 名
  cd <本 skill 目录> && npm install . -g
  readlink -f "$(command -v lark-cli)"     # 必须是 lark-uat-shim.js
  ```

安装链只处理 **npm 全局 bin 目录里**、且确实指向 `@larksuite/cli` 的那个软链入口。其它同名入口
（你自己写的实体 wrapper、指向别处的软链、把 `/usr/local/lib/lark-cli` 加进 PATH 后的官方二进制）
不会被改动；遇到 npm 全局 bin 里这类占位会直接失败并把「是实体文件 / 指向别处」写进状态 tooltip，
提示你手工移除。若那个入口其实来自**另一个** npm 前缀（PATH 上更靠前，例如系统 npm 装到
`/usr/local/bin`），本进程的 `npm prefix -g` 碰不到它，安装会成功但 PATH 仍解析到旧入口——
这时会报「PATH 上解析到的 lark-cli 不是本技能 shim」，请调整 PATH 顺序或手工删掉该入口。

状态探测只读取 PATH 上的第一个可用命中，不会写日志。

> 卸载宿主机全局包属于需要确认的动作：只有**显式**安装会执行卸载——Skills 页「安装依赖」
> （带确认框）或 `mao skill-docs deps-install --skill lark-cli`（**没有**确认框，谨慎使用）。
> 在 Agent 上勾选本技能触发的自动安装遇到同名占用只报错（且在下载二进制之前就失败，不白等），
> 不会静默卸载，请到 Skills 页点按钮。

> 安装期间（卸载官方包到装好 shim 之间，通常几秒到十几秒）PATH 上暂时没有 `lark-cli`，
> 此刻正在跑的 Agent 会话调它会 `command not found`。安装完成后即可用，无需重启。

> 从**会话技能副本**装的 shim，会话回收后副本被删、`<prefix>/bin/lark-cli` 会变成悬空软链。
> 这种「指向已删除的 `lark-uat-shim.js`」的死链属于本技能自己的残留，安装链会直接清掉再重装，
> 不需要手工处理。长期部署建议用仓库目录 `skills/bundled/lark-cli` 装，副本不会被回收。

### 验证

```bash
lark-cli --version      # lark-cli version 1.0.101
lark-cli skills list    # 应列出 28 个领域文档，不需要凭证
```

## 版本升级

```bash
bash scripts/install-lark-cli.sh
# 要装其它版本再覆盖：LARK_CLI_VERSION=<版本> bash scripts/install-lark-cli.sh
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
readlink -f "$(command -v lark-cli)"       # 指向本 skill 的 shim（lark-uat-shim.js）
lark-cli skills read lark-doc | head -5    # 内嵌文档可读
```
