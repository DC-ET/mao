# 生产自托管部署

将 Mao 部署到 Linux 服务器（云主机或内网）。本地开发见 [install.md](install.md)。配置项见 [config.md](config.md)。

## 架构概览

同一域名、按路径分流（将 `mao.example.com` 替换为你的域名）：

| 组件 | 方式 | 端口 | 路径 |
|------|------|------|------|
| TypeScript 后端 | Node + restart.sh | 9080/9081 本机 | `/api/`、`/api/ws/` |
| 桌面 Web | Nginx 静态 `desktop/dist` | 80/443 | `/` |
| 管理后台 | Nginx 静态 `admin/dist`（Vite `base: '/admin/'`） | 80/443 | `/admin/` |
| 本地上传 / OTA | Nginx `alias` | 80/443 | `/uploads/` |
| MySQL | 自建/云 | 3306 | 内网 |

桌面路由勿占用 `/admin`、`/api`、`/uploads`。已有**双域名**环境的 Nginx 调整见仓库 [`docs/guides/single-domain-nginx-migration.md`](../../../docs/guides/single-domain-nginx-migration.md)。

**同源前置（2026-11-27 起）**：desktop 前端默认按当前页面 origin 推导 API / WebSocket / OTA 地址，一份 `desktop/dist` 可部署到任意站点，不再按域名重新构建。站点必须在**同一 origin** 提供 `/api/v1` 与 `/uploads`（即上面的单域 Nginx 结构）。split-domain（SPA 与 API 不同源）必须在构建 desktop 时显式设置 `VITE_API_BASE_URL` / `VITE_WS_BASE_URL`；站点必须部署在根，不支持 `https://host/mao` 子路径。

## 目录结构

```
/opt/mao/                     # git 仓库
├── admin/dist/
├── desktop/dist/
├── backend-ts/
│   ├── dist/
│   ├── node_modules/
│   ├── .env                  # chmod 600，勿提交
│   ├── restart.sh
│   ├── logs/
│   └── db/migration/
├── skills/                   # 内置技能根（只读）：builtin.json 白名单 + bundled/ 定制技能，随发版进「系统 Skills」
└── scripts/
    ├── deploy-admin.sh
    ├── deploy-desktop.sh
    └── publish-artifacts.sh

/opt/mao-data/                # 运行时数据（仓库外）
├── workspace/
├── skills/                   # SKILLS_DIR：只放后台上传的系统技能，不要把内置技能 rsync 到这里（以 git 检出为准）
├── userskills/
├── uploads/                  # releases/ 放 APK OTA
├── users/
└── runtime/
```

**内置技能说明**：白名单 `skills/builtin.json` 点名的技能和 `skills/bundled/` 下的技能随 `git pull` 发版自动出现在管理后台「系统 Skills」（标记「内置」），无需拷贝或上传；它们不能在后台删除或覆盖。`SKILLS_DIR` 只放后台上传的系统技能——若现场部署脚本曾把仓库内技能 rsync 到 `/opt/mao-data/skills`，可以去掉这步；注意 `SKILLS_DIR` 不得指向 git 检出内的 `skills/`，重叠会拒绝启动。

**飞书 CLI（lark-cli 技能）的同名 bin 冲突**：PATH 上的 `lark-cli` 必须是本技能 shim（`lark-uat-shim.js`，负责 ECP 票 → 飞书 user_access_token 注入），官方 Go 二进制故意装在 `/usr/local/lib/lark-cli/lark-cli`、不占 PATH。若服务器装过官方 npm 包 `@larksuite/cli`（它的 bin 也叫 `lark-cli`；上游文档给的 `npx @larksuite/cli@latest install` 就会装它），npm 全局安装会因同名 bin `EEXIST` 拒绝覆盖，Skills 页「运行依赖」恒为「依赖安装失败」。此时**直接在 Skills 页点「安装依赖」**：安装链会用 `npm uninstall -g @larksuite/cli` 卸载那个包让出名字（走 npm 自己的账本，不手工搬文件），再装 shim；失败原因会写进依赖条目的状态 tooltip。只处理 npm 全局 bin 目录里确实指向 `@larksuite/cli` 的软链入口，其它同名入口（实体 wrapper、指向别处的软链、被加进 PATH 的官方二进制）既不改动也不探测。**在 Agent 上勾选本技能触发的自动安装不会卸载全局包**（那需要管理员在 Skills 页确认），遇到占用只报错。也可手工 `npm uninstall -g @larksuite/cli` 后重装。**不要用官方 npm 包替代本技能入口**（会丢 UAT 注入，所有飞书调用报凭证错误）。详见 `skills/bundled/lark-cli/reference/install.md`。

**本机 GUI 自动化（open-computer-use 技能）**：内置技能 `open-computer-use` 是 **LOCAL 桌面技能**，服务器侧零依赖——`ocu` 与 Node 装在用户自己的电脑上，**不进 `mao-runtime` 镜像**，也**不注册 skill-deps provider**（管理后台 Skills 页「运行依赖」列为空）。用户侧要求：`npm install -g open-computer-use`（macOS 14+ 另需给「Open Computer Use」授予辅助功能与屏幕录制权限）。注意三点：① CLOUD 容器无 GUI 不可用，而技能授权是 Agent 级、执行模式是会话级，同一 Agent 的 CLOUD 会话也会注入，靠技能内覆盖层 `mao-runtime.md` 的环境短路兜底；② 审批只到 shell 工具这一层（`READ_ONLY` / `READ_WRITE` 每条 shell 命令需人工确认，`SMART` / `PROXY` 由 AI 只看命令文本预判，`FULL` 无审批），**GUI 动作本身没有语义级审批**——`--calls` / REPL 内后续动作不再逐条确认，安全边界由技能内安全规则与用户确认承担；③ 模型看不到截图，技能按 AX 文本操作（详见技能目录 `mao-runtime.md`）。可选的 MCP 通道：把 `ocu mcp` 注册为 MCP server（管理员全局或用户个人；全局 server 还需在 Agent 的 MCP 列表里关联），stdio 的 `command` 必须填绝对路径（桌面 MCP 进程的 PATH 不是 shell 登录壳的 PATH），且图片同样不可见。

首次创建数据目录：

```bash
mkdir -p /opt/mao-data/{workspace,skills,userskills,uploads,send-files,users,runtime}
```

## Docker Compose 一键部署

不想手工装 Node/Nginx/MySQL 时，用仓库自带的 Compose 栈一条命令拉起完整实例（MySQL 8 + 后端 + 工作台 + 管理后台 + 入口 Nginx）。前置：Docker 20.10+（含 Compose v2 插件）。

```bash
git clone https://github.com/DC-ET/mao.git
cd mao
docker compose up -d --build
```

- 打开工作台 `http://<host>/`、管理后台 `http://<host>/admin/`（初始 `admin` / `admin123`，登录后立即改密码并配置模型 Key）。路由与生产 Nginx 约定一致：`/`、`/admin/`、`/api/`（含流式 WS）、`/uploads/`。
- **安全密钥自动自举**：`JWT_SECRET` / `SETTINGS_SECRET` / `APP_GIT_CREDENTIAL_SECRET` 等由后端首次启动自动生成并持久化在 `mao-secrets` 卷，重建容器沿用；要显式指定，在仓库根 `.env`（compose 自动读取，勿提交）里设置同名变量。
- **MySQL 不发布宿主机端口**，仅在 compose 网络内可达；密码经 `MAO_MYSQL_PASSWORD` 覆盖（默认值仅供内网通信）。
- **HTTP 端口**经 `MAO_HTTP_PORT` 覆盖（默认 80）。外层另有反代时，把其出口 IP 追加到 `TRUSTED_PROXY_ADDRESSES`（逗号分隔；内置 Nginx 固定 IP `172.28.0.10` 已默认包含）。
- **数据全部在 named 卷**：`mysql-data`、`mao-workspace`、`mao-skills`、`mao-userskills`、`mao-skill-views`、`mao-uploads`、`mao-send-files`、`mao-runtime`、`mao-users`、`mao-share`、`mao-secrets`（备份即备份这些卷）。`skills/`（内置技能）以只读 bind mount 跟随仓库检出。
- **升级**：`git pull && docker compose up -d --build`——前端 dist 由一次性构建容器重新同步进卷，MySQL 数据不受影响。
- **前置决策模型迁移（V228 起）**：新版本接管流量后，先在 `backend-ts` 目录执行 `npm run migrate:approval-decision-model -- --dry-run` 核对端点 / 模型 / 旧配置摘要，再执行 `npm run migrate:approval-decision-model`：脚本会把旧 `approval.jev.endpoint` / `model` / `apiKey` 三行迁成一条 `decision` 类型模型，并把 `approval.decisionModelId` 指向它，随后清理旧三行。**迁移前前置决策保持关闭（仍走 LLM 审批，不会少审）**，审批功能本身不受影响；回滚用同命令加 `--rollback`（建议先加 `--dry-run`）。Docker 部署在 backend 容器内执行同命令。
- **历史用户默认头像回填（可选）**：新建用户会自动生成默认头像；存量无头像账号如希望统一补齐，先在 `backend-ts` 目录执行 `npm run backfill:default-user-avatar -- --dry-run` 核对名单与计划地址，再执行 `npm run backfill:default-user-avatar`：脚本只处理 `deleted = 0` 且 `avatar_url` 为 `NULL` / 空白的用户，生成 SVG 写入 `/uploads/avatars/` 并按「仍为空才更新」条件写库（运行期间已上传头像或已删除的账号跳过）；主动移除过头像的账号也会被视为无头像一并补上。Docker 部署在 backend 容器内执行同命令。
- **运行时模式**：CLOUD 默认 host 模式（Agent 在后端容器内执行）；要启用每用户容器隔离，先构建 `mao-runtime` 镜像（见下文容器隔离章节），再按该章节挂载 Docker socket 并配置 `MAO_CONTAINER_*`。
- 服务组成：`mysql`（不发布端口）+ `backend`（后端与 Agent Harness）+ `desktop-dist` / `admin-dist`（一次性构建容器，dist 拷进卷后退出）+ `nginx`（单域名入口与静态资源）。镜像构建见 `docker/`（`backend.Dockerfile` / `desktop.Dockerfile` / `admin.Dockerfile` / `nginx.conf` / `entrypoint.sh`）；与 `Dockerfile.runtime`（容器隔离运行时镜像）相互独立。

## 一、服务器环境

```bash
# Node.js 22+
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs nginx git python3 make g++

node -v    # >= 22
nginx -v
git --version
```

**浏览器自动化（browser-use 技能）**：内置技能 `browser-use` 经 `playwright-cli` 驱动浏览器，依赖（浏览器内核 + `@playwright/cli`）支持两种就位方式：

- **预装（推荐，可预期）**：管理员勾选技能之前直接在服务器装好，安装检测秒过：

  ```bash
  # 系统 Chrome（browser-use 技能的执行内核）
  sudo apt install -y wget
  wget -qO /tmp/google-chrome-stable_current_amd64.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  sudo apt install -y /tmp/google-chrome-stable_current_amd64.deb

  # playwright-cli 全局安装（wrapper 命中 PATH 即零 npx 拉取）
  sudo npm install -g @playwright/cli@latest

  /opt/google/chrome/chrome --version
  playwright-cli --version
  ```

- **按需自动安装（不预装时）**：管理员在 Agent 上勾选 `browser-use` 保存、在角色权限里把 `browser-use` 授权给角色并保存、或在「管理后台 → Skills 管理」对 browser-use 点「安装依赖」时，后端自动在服务器执行安装（npm 全局 CLI → 系统 Chrome deb，失败降级为 npmmirror 镜像源的 chromium 免 root 下载；源可用 `MAO_BROWSER_CHROME_DEB_URL` / `MAO_PLAYWRIGHT_DOWNLOAD_HOST` 覆盖）。**没有任何 Agent 或角色启用该技能则不会安装任何东西**。就绪状态与安装进度见 Skills 管理页「运行依赖」列（按技能展示，没有服务器依赖的技能该列为空；接口为 `GET /api/v1/admin/skill-deps/status`、`POST /api/v1/admin/skill-deps/browser-use/install`）。安装要求后端进程具备服务器安装权限（默认部署以 root 运行）且能访问下载源。

  未就绪时 Agent 的浏览器命令会得到可解释报错（含「管理员尚未启用浏览器依赖」指引），其余功能不受影响。docker 模式由 `mao-runtime` 镜像内置（见下节）：依赖状态以镜像内容为准（后端用一次性容器探测镜像内 Chrome 与 playwright-cli），镜像已就绪时 Skills 页显示「依赖就绪」、点「安装依赖」不会重建；只有镜像缺依赖（构建时 `INSTALL_CHROME=0`、旧镜像或自建镜像）才触发镜像重建。重建建议在后端环境配 `APT_MIRROR=mirrors.aliyun.com`（与生产镜像构建参数一致可命中层缓存；缺省 `deb.debian.org` 会从 apt 层全量重建，可能需要十几分钟）。

### 浏览器直播协作操作

**浏览器直播协作操作（2026-11-27 起；2026-11-28 起常开协作 + 手动画质/帧率）**：直播 Tab 常开协作——直播中（采集端支持输入注入）会话属主的鼠标 / 滚轮 / 键盘（含中文输入法；macOS 的 Cmd 按远端 Ctrl 语义翻译；Esc 转发给远端页面，本地键盘通过焦点自然归还：点画面=远端键盘、点聊天框=本地键盘）**与触摸**（多点触控 ≤5 指；触屏设备点 ⌨ 唤起软键盘，输入法整段提交）直接注入 Agent 正在使用的浏览器，与 Agent 并发、无接管 / 暂停语义。桌面 / Web 点画面后由隐藏输入框承接打字、中文输入法和本机剪贴板粘贴（整段写入远端输入框，不走远端浏览器自己的空剪贴板）。输入内容零日志 / 零审计 / 零录制（回放继续只录画面帧，回放文档见 [config.md](config.md#浏览器直播录制v202-新增)）。画布聚焦期间本机应用菜单快捷键（Cmd+W / Ctrl+W 等）被临时屏蔽，失焦即恢复。PiP 与回放保持只读；采集端不支持注入时画面角落提示只读。桌面端粘贴读系统剪贴板，需重启客户端后生效。

- **手动画质 / 帧率（2026-11-28 起；2026-12-01 起新增超清）**：直播 Tab 头部「显示设置」两档旋钮——画质（流畅 640×360 q30 / 标清 960×540 q45 / 高清 1280×720 q60 / 超清 1920×1080 q75，默认标清）与帧率（4 / 8 / 12 fps，默认 8，严格锁定、输入活跃不再提帧）——按用户网速自选，localStorage 设备级记忆，改档立即生效；超清更耗流量，原浏览器窗口不足 1080p 时不会放大原始细节。Tab 激活 / 新一场开播自动重报。反馈走 `browser_live_quality` 低频控制帧（CLOUD WS / LOCAL `POST /quality`），双形态载荷：`{quality, fps}` 双旋钮（sidecar started `manualQuality: true` 声明能力）与 legacy `{level}`（旧 sidecar / 旧壳回退，画质档按兼容档位生效、帧率旋钮置灰提示升级），无回执无重试。旧 sidecar 不认超清：界面禁用超清，已保存的超清偏好回退高清并在升级后恢复。采集端 JPEG 上限 2 MiB、后端 WS `maxPayload` 4 MiB，避免 1080p 大帧被丢弃或断连；sidecar 随 skills 同步，仅新会话生效。
- **链路**：复用既有 `/api/ws/stream`（CLOUD：上行 `browser_live_input` / `browser_live_quality` 帧，后端校验属主与限速后转发 sidecar 注入 CDP `Input.*` / 调整采集参数）与 Electron 主进程直连 sidecar（LOCAL：`POST /input`、`POST /quality`）。**无新增端口、无 Nginx / 反向代理配置**。
- **发布组合**：后端 restart + `desktop/dist` 覆盖 Web / 安卓端 + **重打桌面安装包**（LOCAL 输入与画质链路改了 Electron 主进程 / preload，不能只发 dist；未重打时新 renderer 自动回退兼容档位）；sidecar 脚本（`skills/bundled/browser-use/scripts/browser-live-host.mjs`）随 skills 同步到会话、仅新会话生效。
- **降级**：旧 sidecar 无 `/input` 路由时，直播 Tab 画面角落提示「采集端版本过旧，暂不支持操作」；旧 sidecar 无双旋钮能力时画质档按兼容档位生效、帧率旋钮禁用；旧客户端对新增字段（帧 `meta`、started `control` / `manualQuality`）自然忽略，互不干扰。
- **居中地址栏与页面刷新（2026-12-11 起）**：直播 Tab 头部左上角的纯文本地址改为类似真实浏览器的居中地址栏——简化 URL（去协议、超长省略、悬停看全址）+ 一键复制 + 刷新页面；PiP 小窗与回放仍用原标题。复制是纯 renderer 能力（`navigator.clipboard` + `execCommand` 兜底）。刷新复用既有 `browser_live_input` 通道新增的无参数 `{type:'reload'}` 事件：后端在事件校验白名单显式放行，属主 / 按会话限速 / targetId 路由 / runner 转发全部复用输入链路，无新增注入面与端口；采集端 sidecar 路由到目标页翻译为 CDP `Page.reload`（普通刷新；合成 F5/Ctrl+R 经 `Input.dispatchKeyEvent` 只进页面渲染器，到不了浏览器进程的刷新命令）。**本次 Electron 主进程 / preload 零改动**（input events 整体透传、不解析事件类型），桌面端随 renderer（`desktop/dist` / OTA）更新即可、无需重打安装包；LOCAL 刷新需 browser-use 技能脚本随 skills 同步到新会话，旧 sidecar（校验拒绝未知事件）/ 旧后端（default 整批丢弃）下刷新静默无效，不影响观看与鼠标键盘协作。
- **边界**：原生弹窗（文件选择框、HTTP Basic 认证、原生右键菜单）无法远程操作——这类交互留给 Agent 处理。
- **协作窗口改为会话级租约（2026-12-14 起；原「只覆盖本轮执行期间」作废）**：任务终态不再关闭浏览器——浏览器、当前页与登录态挂在 Mao 会话上留给下一轮，「Agent 打开页面 → 用户登录 → 告诉 Agent 登好了 → 用户发『继续』」可以接回同一页面，直播 Tab 在终态后仍可看可操作。收口时机：30 分钟无命令且无协作输入由 sidecar 空闲关闭（reason `idle`，文案「浏览器空闲超时已关闭」）、用户点停止、删除会话（reason `session_deleted`）、Agent 执行 `close`、桌面应用退出。纯观看不算活动（动画 / 视频页出帧不续租）；CLI 会话名由 wrapper 强制加 `mao<sid>` 前缀，同机并发会话各自独立浏览器。旧会话技能副本（skills 未同步）仍按「挂住本轮」行事，等技能同步后以新文案为准；旧 sidecar 无 30 分钟租约，回落 CLI 约 1 小时空闲。

### 浏览器直播按需推流

**按需推流（2026-11-28 起）**：直播帧只在「有人观看」时产生——客户端（桌面 Tab / 画中画、Web / 安卓直播 Tab）声明观看意图，后端按「用户 × 会话」记账：零观看时不产生任何帧下行流量（公网流量从每在线端 2~10 GB/小时量级降至 0），观看者归零持续 8 秒后自动挂起 sidecar 采集（CPU 同步归零），重新观看秒级恢复。控制面（直播状态 chip、开始 / 结束事件、订阅重放）不受影响。

- **观看语义**：直播 Tab 挂载且激活 = 观看；画中画窗口显示中 = 观看（跟随活跃画面）；录制开启视为恒有观众（采集不受影响）。Web 页面切走（visibilitychange）暂不算离开，后续按数据决定。
- **链路**：CLOUD 走 `/api/ws/stream` 新增 `browser_live_watch`（上行声明）/ `browser_live_suspend`（下行挂起）帧，无新增端口；LOCAL 由 Electron 主进程聚合观看态后 `POST /watch` 驱动 sidecar。sidecar live.json `caps` 新增 `'watch'` 能力位。
- **发布组合**：后端 restart + `desktop/dist` 覆盖 Web / 安卓端 + **重打桌面安装包**（观看聚合改了 Electron 主进程 / preload）；sidecar 随 skills 同步、仅新会话生效。
- **降级**：任一端滞后均自动落回「恒采恒推」的旧行为——旧客户端（未声明观看能力）在场时该用户全部会话恒推；旧 sidecar（无 `watch` cap / 无 suspend 分支）恒采；互不破坏。

### 浏览器直播连接异常提示（方案 C）

**2026-12-09 起**：直播 Tab 画面角落的「画面延迟较高」改为按 WS 心跳判定——浏览器直播帧是 CDP「画面变化才出」，静态页本来就没有新帧，旧帧龄判定（>1.5s）会把正常页面误报成延迟；现在连续 12 秒没收到 pong 才提示「连接异常，画面可能已冻结」。pong 时刻由 `useStreamWS` 注入 browserLive store；PiP 窗 / 未注入提供者不提示。纯 renderer 改动：Web / 安卓部署 `desktop/dist` 即生效，桌面 Electron 随下一次安装包更新（无需改主进程 / preload，无需后端重启）。

### 浏览器回放对象存储归档

**归档默认关闭**，是独立于附件 `upload.storageMode` 的管理员开关，仅处理 CLOUD 回放；LOCAL 录制仍留在用户设备。V218 创建 `browser_replay_archive` 索引表与设置种子，随 TS 启动自动执行，无历史回填、无新增环境变量。发布组合为后端 restart + `admin/dist` + `desktop/dist`，无需新增 Nginx location、端口、工具容器挂载或重打 APK 壳。

开启前检查：

1. 在管理后台「系统设置 → 平台与运维 → 浏览器直播」选择归档存储（`oss` / `cos` / `obs`），复用对应 provider 的 region / AK / SK；归档 bucket 留空时复用 provider bucket，**强烈建议改为独立私有 bucket**，与公开附件桶隔离。
2. bucket / `browser-replays/` 前缀必须拒绝匿名读。若只能复用附件桶，必须精确拒绝 `browser-replays/*` 的匿名 `GetObject`，同时保留 `uploads/*` 既有公共读策略；不能把附件桶的整桶 public-read 口径套到回放上。建议开启服务端默认加密，并为 `browser-replays/` 前缀配置 lifecycle 过期规则（与最大归档保留期一致或略长），作为 DB 行丢失 / 删除失败的最终兜底。
3. 执行归档存储测试 `POST /api/v1/system-settings/test/browser-replay-archive`（`settings:write`，CLI 未封装；可经表单 overrides 测未保存配置）。探针写入 `browser-replays/.mao-probe` 1 字节，依次验证 PUT、**带签名 GET**、**匿名 GET 非 2xx**、签名 DELETE；匿名 GET 任何 2xx 都必须整改，DELETE 失败需关注清理警告。保存设置只做配置完整性校验，网络探测不是保存硬门禁，但**测试通过前不要开启归档**。
4. 确认后端对归档 bucket 有 `PutObject` / `GetObject` / `DeleteObject` 权限。v1 复用 provider 凭证；切换 provider / bucket 不会迁移旧对象，旧归档过期前必须保留旧 provider 的整组 region / endpoint / AK / SK / bucket 配置，否则旧归档将不可读或无法删除。

保留与删除语义：

- `harness.cleanup.browserReplayTtlDays` 是**本地保留天数**，不是总保留期；`browserReplay.archive.extraRetentionDays` 默认 90（1–365），总保留 = 本地 TTL + 额外保留。
- 本地 TTL=0 表示不按天清理本地，也**不会自动归档**，即使归档开关已打开；已有归档仍按自身到期时间清理。
- 归档生命周期在蓝绿部署时只跟随 `MAO_RUNTIME_DIR/active-backend-port`；单实例/首次启动缺少该文件时允许运行，但部署进行中或本端口已被替换时仍跳过，避免双进程并发删本地/对象。日常发布由现有蓝绿脚本维护该文件。
- TTL 到期先归档并校验成功，之后才删本地；网络 / 鉴权 / 5xx 等失败会保留本地并退避重试。关闭开关只停止新增归档，不删除已有归档；已归档场次在本地删除后仍可经后端代理回放。
- **归档含登录态页面内容（邮箱、后台、令牌等）**，保留期内管理员可按 `session:read` 查看；不提供公网直链或匿名访问。
- **删除会话会同步级联删除本地回放与归档**：归档先隐藏并隔离在途写者，再异步删对象，失败重试；不能出现本地已删但管理员仍能从归档翻出的隐私缺口。
- 本能力只解决 TTL 到期后的冷数据容量治理与异地留存，**不是实时灾备**：TTL 到期前仍只有服务器本地一份，主机故障可能丢失近期录制；上线前已被 TTL 删除的场次也无法恢复。

归档失败会阻止本地删除，可能让 `/opt/mao-data/runtime` 持续增长；上线前须纳入 `df` 监控与告警。完整设置与端点见 [browser-replay.md](browser-replay.md)、[config.md](config.md#浏览器回放对象存储归档v218-新增)。

**Git 说明**：CLOUD 模式通过 HTTPS Git 初始化工作区需要 `git` 命令。服务端只接受 HTTPS 地址；桌面端输入框会把常见 SSH 地址改写成 HTTPS 再提交。私有仓库用户在桌面端配置 Git 凭证（完整主机名）。

**构建工具链说明**：`python3 make g++` 用于后端安装 `node-pty`（云端终端的 PTY 支持）时编译原生模块，缺失会导致 `npm ci` 失败。

## 二、首次部署

### 1. 克隆

```bash
git clone https://github.com/DC-ET/mao.git /opt/mao
cd /opt/mao && git checkout main
```

### 2. 构建三端

```bash
cd /opt/mao/backend-ts && npm ci && npm run build
cd /opt/mao/admin && npm ci && npm run build
cd /opt/mao/desktop && npm ci && npm run build   # .env.production 默认同源，无需按域名修改
```

或：

```bash
bash /opt/mao/scripts/deploy-admin.sh
bash /opt/mao/scripts/deploy-desktop.sh
```

### 3. 后端 `.env`

创建 `/opt/mao/backend-ts/.env`（`chmod 600`）：

```bash
JWT_SECRET=$(openssl rand -base64 32)
APP_GIT_CREDENTIAL_SECRET=$(openssl rand -base64 32)
APP_NOTIFICATION_WEBHOOK_SECRET=$(openssl rand -base64 32)
APP_MCP_SECRET=$(openssl rand -base64 32)
SETTINGS_SECRET=$(openssl rand -base64 32)
# IM 机器人通道加密密钥：管理后台保存飞书 / 钉钉机器人 App Secret 时必需，缺失会报
# 「后端未配置 APP_FEISHU_BOT_SECRET」；不启用对应通道可整行删去。一经使用不可更换，两者不得复用。
APP_FEISHU_BOT_SECRET=$(openssl rand -base64 32)
APP_DINGTALK_BOT_SECRET=$(openssl rand -base64 32)

cat > /opt/mao/backend-ts/.env <<EOF
MAO_TS_PORT=9080
MAO_ROOT_DIR=/opt/mao
MAO_LOG_DIR=/opt/mao/backend-ts/logs
FLYWAY_ENABLED=true
MYSQL_URL='jdbc:mysql://<DB_HOST>:3306/mao?useUnicode=true&characterEncoding=utf-8&useSSL=false&serverTimezone=Asia/Shanghai&allowPublicKeyRetrieval=true&allowMultiQueries=true'
MYSQL_USERNAME=<DB_USER>
MYSQL_PASSWORD=<DB_PASSWORD>
JWT_SECRET=${JWT_SECRET}
APP_GIT_CREDENTIAL_SECRET=${APP_GIT_CREDENTIAL_SECRET}
APP_NOTIFICATION_WEBHOOK_SECRET=${APP_NOTIFICATION_WEBHOOK_SECRET}
APP_MCP_SECRET=${APP_MCP_SECRET}
SETTINGS_SECRET=${SETTINGS_SECRET}
APP_FEISHU_BOT_SECRET=${APP_FEISHU_BOT_SECRET}
APP_DINGTALK_BOT_SECRET=${APP_DINGTALK_BOT_SECRET}
FEISHU_BOT_ENABLED=true
# DINGTALK_BOT_ENABLED=true  ← 启用钉钉机器人通道时取消注释
UPLOAD_STORAGE_MODE=local
UPLOAD_BASE_URL=https://mao.example.com/api
FILE_UPLOAD_DIR=/opt/mao-data/uploads
FILE_SEND_DIR=/opt/mao-data/send-files
WORKSPACE_ROOT=/opt/mao-data/workspace
MAO_RUNTIME_DIR=/opt/mao-data/runtime
MAO_USER_HOME_DIR=/opt/mao-data/users
SKILLS_DIR=/opt/mao-data/skills
SKILL_VIEWS_DIR=/opt/mao-data/skill-views
USER_SKILLS_DIR=/opt/mao-data/userskills
EOF
chmod 600 /opt/mao/backend-ts/.env
```

首次启动创建 `admin/admin123`，**立即改密**。LLM Key 在管理后台「模型管理」配置。登录后顶栏「就绪横幅」会逐项提醒改密 / 配模型 / 建 Agent，全绿即就绪。

**集成配置说明（0.0.82+）**：LDAP、飞书登录、上传、Tavily/TinyFish 搜索、阿里云 OSS / 腾讯云 COS / 华为云 OBS 已迁入管理后台「系统设置 → 集成配置」，运行期修改无需重启、不改 `.env`。`SETTINGS_SECRET` 用于这些配置中密钥项的 AES 加密，建议首次部署即配置。升级部署时旧环境变量值会在首次启动自动导入 DB，此后以管理后台为准。另建议首次登录后在「系统设置 → 集成配置 → 站点」填写站点根地址（`https://<域名>`，不带 `/api`）：它用于网页深链，并作为 shell / 脚本 `MAO_BASE_URL` 的来源；留空会回落带 `/api` 的上传基础地址（CLI 与直播采集端会自行归一，不受影响）。

### 4. 启动后端

```bash
chmod +x /opt/mao/backend-ts/restart.sh
/opt/mao/backend-ts/restart.sh
```

**蓝绿部署**：在 9080↔9081 备用端口启动新实例 → 健康检查 → 切换 Nginx upstream → 延迟停旧进程（`MAO_BLUE_GREEN_DRAIN_SEC` 默认 60s，建议 ≥20s）。systemd 环境优先用独立 transient unit 启动后端，避免部署命令本身由 systemd 临时服务托管时，后端随该服务退出被连带清理；没有 systemd 时回退 `setsid nohup`。0.0.211 起旧实例轮询 `deploy.lock`，确认切流完成（`status=switched` + `active-backend-port` 已指向新端口）后即静默飞书/微信/钉钉入站、等在途执行收尾（上限 40s，且随 `MAO_BLUE_GREEN_DRAIN_SEC` 收敛）、把仍被中断的会话标记 `RESUMING` 后自行退出——不再依赖 drain 定时器准点（systemd timer 可能晚几十秒）。宽限用完后会先取消仍在跑的循环，再拆容器通道：取消只用来停循环，会话保持 `RESUMING` 由新实例续跑，对话里不再反复出现「容器执行环境不可用」。飞书 / 钉钉进度卡保持「正在处理」，等续跑结束后再收成终态。承接流量的实例每 30s 巡检孤儿会话自动续跑；部署后的启动期延迟恢复也改为等排空窗口结束再执行，以杜绝与旧实例并发重跑。

崩溃恢复：新实例启动时若处于部署窗口，仅推迟恢复初始扫描到的 RUNNING 会话（快照重放）；快照重放后 15s 做一次全库补扫，兜住部署窗口内新建、随旧实例停止而卡 RUNNING 的会话。飞书在途任务续跑会按会话加载进度卡映射并继续 PATCH；结束后把原卡片收成完成/失败/取消。若升级前卡片停在重启时的状态，是映射字段名读错导致监听没挂上（0.0.116 已修），已卡住的卡片不会自动刷新。

状态文件在 `MAO_RUNTIME_DIR`：`active-backend-port`、`deploy.lock`、`deploy.flock`。

验证：

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:9080/api/swagger-ui.html
cat /opt/mao-data/runtime/active-backend-port
tail -50 /opt/mao/backend-ts/logs/backend-ts-*.log
```

### 5. 开机自启

后端进程由 `restart.sh` 拉起（systemd 环境优先使用 `Restart=on-failure` 的独立 transient unit，单元带 `OOMScoreAdjust=-500` 降低内存紧张时被内核 OOM killer 优先杀掉的概率，否则回退 `nohup`），进程异常退出后 3 秒自动重启（60 秒内最多 5 次，超过即停在失败状态，需排查后重新部署）；蓝绿主动停旧端口时走 `systemctl stop`，不会被重新拉起，停不掉会让部署失败而不是强杀。每次部署都会先停掉目标端口上的残留实例再按本次构建启动，不复用崩溃后自动拉起的旧进程。安装下面的单元后，开机在 MySQL、Nginx 就绪后按 `active-backend-port` 冷启动；该端口已经健康则跳过，不会触发蓝绿切换。

```bash
chmod +x /opt/mao/scripts/mao-backend-boot.sh /opt/mao/scripts/mao-backend-stop.sh
cp /opt/mao/scripts/systemd/mao-backend.service /etc/systemd/system/mao-backend.service
systemctl daemon-reload
systemctl enable --now mao-backend.service
```

`systemctl stop mao-backend` 会停掉 9080 和 9081。日常发版仍用 `restart.sh`（或 `scripts/restart-backend.sh`）做蓝绿，不要改成 `Restart=always`：蓝绿会主动停掉旧端口，systemd 再把它拉起来会和切流抢进程。进程自己崩溃会被 transient unit 按 `Restart=on-failure` 重新拉起；主动停止走 `systemctl stop`，不会触发重启。

## 三、Nginx

upstream（`/etc/nginx/conf.d/mao-upstream.conf`），`restart.sh` 会自动改端口：

```nginx
upstream mao_backend {
    server 127.0.0.1:9080;
}
```

9080/9081 仅本机监听；对外经 Nginx 443/80。一份 `server` 同时托管桌面 Web 与管理后台。

**管理后台 location 必须原样使用下面这一段**（仓库 `scripts/nginx/mao-admin-locations.conf`）。不要 `rewrite ^/admin/(.*)$ /$1`：`/admin/` 会被写成 `/`，`try_files` 内部跳转进桌面端 `location /`，页面标题变成 `Mao`、管理后台白屏；`/admin/login` 却可能正常。也不要把 SPA fallback 写成 URI `/index.html` 或 `/admin/index.html`，改用 named location `@admin`。`^~ /admin` 必须写在桌面端后缀匹配和 `location /` **之前**。

```nginx
server {
    listen 80;
    server_name mao.example.com;
    client_max_body_size 1024m;

    # 让 .mjs 按 JavaScript 返回：pdf.js worker 等以 ES module 动态 import，
    # nginx 默认 mime.types 未登记 mjs，会按 application/octet-stream 返回，浏览器拒绝加载导致 PDF 预览报错。
    include /etc/nginx/mime.types;
    types {
        application/javascript mjs;
    }

    location /api/ws/ {
        proxy_pass http://mao_backend;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400s;
    }
    # 1GB 附件快照下载（2026-11-25 send_file 1GB R7）：单独一个精确 location，
    # 关闭响应缓冲——默认开启时 Nginx 会把上游 1GB 响应落到网关临时盘（proxy_max_temp_file_size
    # 默认 1024MB），既占网关磁盘又拖慢首字节。proxy_read_timeout / send_timeout 是相邻读写
    # 之间的间隔（不是整次传输时长），持续有数据即可，保持 300s 覆盖上游 60 秒空闲。
    location = /api/v1/files/send-download {
        proxy_pass http://mao_backend;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_buffering off;
        proxy_max_temp_file_size 0;
    }
    location /api/ {
        proxy_pass http://mao_backend;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;

        # JSON 响应压缩：messages/列表类接口 5–10× 出流量缩减
        gzip on;
        gzip_comp_level 5;
        gzip_min_length 1024;
        gzip_types application/json text/plain text/css application/javascript;
        gzip_vary on;
    }
    location ^~ /uploads/ {
        alias /opt/mao-data/uploads/;
        expires 7d;
        add_header Cache-Control "public, immutable";
        add_header Access-Control-Allow-Origin "*" always;
    }

    # 发送附件快照（FILE_SEND_DIR，默认 /opt/mao-data/send-files）不要加 alias：
    # 它只经 /api/v1/files/send-download 按属主鉴权下发，落成公开静态路径会让
    # 「只有本人能下」失效（快照与 /uploads/ 平级但不同树，照抄上面的 location 是错的）。

    # 文件服务返回的图片类 file.url 形如 {baseUrl}/uploads/x.png = /api/uploads/x.png，
    # 必须用 ^~ 前缀 location 压过下面的扩展名正则 location，否则会被 desktop/dist 吞掉变 404。
    # /api/uploads/releases/ 同理禁缓存（自动更新清单），且必须写在 /api/uploads/ 之前。
    location ^~ /api/uploads/releases/ {
        alias /opt/mao-data/uploads/releases/;
        add_header Cache-Control "no-cache" always;
        add_header Access-Control-Allow-Origin "*" always;
    }
    location ^~ /api/uploads/ {
        alias /opt/mao-data/uploads/;
        expires 7d;
        add_header Cache-Control "public, immutable";
        add_header Access-Control-Allow-Origin "*" always;
    }

    # 自动更新清单内容会变且被客户端轮询（Electron autoUpdater / 安卓 OTA），禁缓存。
    # 注意：必须用 ^~ 前缀 location 且写在 ^~ /uploads/ 之前；正则 location 会被 ^~ 压制不生效。
    location ^~ /uploads/releases/ {
        alias /opt/mao-data/uploads/releases/;
        add_header Cache-Control "no-cache" always;
        add_header Access-Control-Allow-Origin "*" always;
    }

    location = /admin {
        return 302 /admin/;
    }
    location = /admin/ {
        default_type text/html;
        alias /opt/mao/admin/dist/index.html;
    }
    location = /admin/index.html {
        default_type text/html;
        alias /opt/mao/admin/dist/index.html;
    }
    location ^~ /admin/assets/ {
        alias /opt/mao/admin/dist/assets/;
        expires 7d;
        add_header Cache-Control "public, immutable";
    }
    location ^~ /admin/ {
        alias /opt/mao/admin/dist/;
        error_page 404 = @admin;
    }
    location @admin {
        root /opt/mao/admin/dist;
        rewrite ^ /index.html break;
    }

    location ~* \.(js|mjs|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {
        root /opt/mao/desktop/dist;
        expires 7d;
        add_header Cache-Control "public, immutable";
    }
    location / {
        root /opt/mao/desktop/dist;
        index index.html;
        try_files $uri $uri/ /index.html;
    }
}
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

`location /api/ws/` 覆盖全部 WebSocket 通道：Agent 流式 `/api/ws/stream` 与云端终端 `/api/ws/terminal`，新增终端功能无需改 Nginx。

## 四、HTTPS

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d mao.example.com
```

## 五、防火墙

| 端口 | 说明 |
|------|------|
| 22 | SSH（限制源 IP） |
| 80/443 | HTTP/HTTPS |
| 9080/9081、3306 | 仅内网，不对外 |

## 六、日常升级

在 `/opt/mao` 拉代码（`.env` 不会被覆盖）：

```bash
cd /opt/mao && git pull origin main
```

| 改动 | 命令 | 重启后端 |
|------|------|----------|
| 仅 admin | `bash scripts/deploy-admin.sh` | 否 |
| 仅 desktop | `bash scripts/deploy-desktop.sh` | 否 |
| backend-ts | `cd backend-ts && npm ci && npm run build && ./restart.sh` | **是** |
| 安卓原生壳 | 在 main 上 `./scripts/changelog-cut.sh`，再 `cd android && bash build-apk.sh` | 否 |

两个 deploy 脚本均**不接受任何参数**：`deploy-desktop.sh` 的 `--dry-run` 从未生效（参数会被静默忽略并直接执行真实构建），`deploy-admin.sh` 的 `--dry-run` 预览能力已一并移除。现传入参数一律报错退出（exit 2），不会有「以为在预览、其实已上线」的情况。安卓壳 `build-apk.sh --dry-run` 仍可用（不发布，仅构建）。

**部署为暂存构建 + 原子化发布（2026-12-27 起）**：两个 deploy 脚本先把产物构建进暂存目录（`admin/dist.build`、`desktop/dist.build`，经 `MAO_BUILD_OUT_DIR` 传给 vite、构建后校验脚本与 `sync-embed-sdk`），校验通过后复制到线上目录旁的 `dist.new`，再以目录重命名切换（旧版挪到 `dist.old` 后删除）。构建或复制中途被打断**不影响线上目录**——此前 vite 构建会先清空线上 `dist` 再重写，中断会造成资源全量 404/500 数分钟；切换本身是两次 rename，用户侧无部署窗口 404/500。若切换在两次 mv 之间被打断，脚本下次运行会自动把 `dist.old` 放回线上目录再继续。本地 `npm run build` 与 `npm run dist`（electron 打包）不设该变量，输出仍是默认 `dist/`，行为不变。

**异地构建 + rsync 发布（2026-12-29 起）**：服务器构建慢时，可在其他构建机构建前后端产物再 rsync 到服务器发布。构建机 checkout 与 `/opt/mao` 相同 commit、`npm ci && npm run build`、随产物写 `manifest.json`（`git_sha` 必填），rsync 到组件目录下 `dist.new/`（`admin/dist.new`、`desktop/dist.new`、`backend-ts/dist.new`），再 ssh 触发 `bash /opt/mao/scripts/publish-artifacts.sh <admin|desktop|backend>`：校验 `git_sha` 与本机 HEAD 一致（不一致拒绝、线上不动）→ 原子切换（旧版留 `dist.old`，`--rollback` 可切回）→ 后端蓝绿重启 → 探测 → 失败自动回滚。服务器本地应急构建仍用 `deploy-admin.sh` / `deploy-desktop.sh`；构建机对接说明（含骨架脚本与自检清单）见 `docs/guides/remote-build-rsync-deploy.md`。

**全局 `mao` 命令随部署自动更新（2026-12-05 起）**：仓库里的 `skills/mao-cli/` 会随 `git pull` 更新、会话内技能视图也自动同步，但服务器上全局安装的 `mao` / `mao-cli` 命令此前不会跟着变，容易长期停在旧版（表现为 `mao env` 等新模块报「未知模块」）。现在 `deploy-admin.sh`、`deploy-desktop.sh` 结尾，以及 `backend-ts/restart.sh` 内（覆盖 `scripts/restart-backend.sh`、手工 `./restart.sh`、管理后台重启 API 三种入口）都会调用 `scripts/sync-mao-cli.sh`：对实际发布内容（`bin/`、`lib/`、`template/`、`reference/`、`SKILL.md` 等）算内容指纹，与全局安装一致则跳过（约 0.05s），不一致才 `npm install . -g --install-links --force`（约 0.4s）；npm 缺失或安装失败只告警、不阻断部署。**判断依据是内容指纹而不是 `package.json` 的 version**（该字段长期停在 2.0.0）。`--install-links` 保证装成实体副本而非指向工作区的软链，工作区被清理后命令仍可用。也可手工执行 `bash scripts/sync-mao-cli.sh` 只补这一步。该步骤只覆盖服务器上的全局安装，不涉及用户本机安装与 Docker 运行时容器（镜像内不含 `mao`）。

前后端同时：

```bash
cd /opt/mao && git pull
bash scripts/deploy-admin.sh
bash scripts/deploy-desktop.sh
cd backend-ts && npm ci && npm run build && ./restart.sh
```

只更新管理后台时，部署前已经打开的页面不必先手动刷新：点到尚未打开过的菜单时，若旧脚本已经不在服务器上，会自动整页打开该菜单并加载新版本（0.0.180 起）。已经打开过的菜单照常切换。若自动跳转后仍不对，再强制刷新一次。

Flyway 在启动时自动迁移；升级期间勿多实例并发启动后端。

管理端也可 `GET /v1/admin/runtime/restart` 触发 `${MAO_ROOT_DIR}/backend-ts/restart.sh`。

## 七、Electron（可选）

在**开发机**打包 LOCAL 桌面端：

```bash
cd desktop
# 无需按域名改 .env.production：默认同源。仅 split-domain 才显式设 VITE_API_BASE_URL
npm ci && npm run build && npm run dist
```

产物在 `desktop/release/`。自动更新默认检查 `https://mao.example.com/uploads/releases/`；私有部署改 `desktop/package.json` 的 `build.publish[0].url`。详见 [electron.md](electron.md)。

## 八、安卓 APK（可选）

仅原生壳变更时：

```bash
cd /opt/mao/android && bash build-apk.sh
```

可选参数：`--server-url` 写入编译期默认站点；`--version-code` 显式抬高 versionCode（构建前会校验本机 `android-latest.json` 的下限）；私有站发版用 `MAO_PUBLIC_BASE_URL=https://<站点> bash build-apk.sh` 让清单 `downloadUrl` 指向本站。APK 发布到 `/opt/mao-data/uploads/releases/`，Nginx 的 `/uploads/` 需可访问。详见 [android.md](android.md)。

**不登服务器也能发**：管理后台「系统 → 客户端发布」或 `mao release upload <文件...>` 可把安装包 / 更新清单上传到同一 releases 目录（需 `release:write` 权限，默认仅管理员）。服务端先暂存到与 `uploads/` 平级的私有目录，再按 sha512 校验清单后落位（清单最后），删除被清单引用的文件会被拒绝。Nginx 配置不变，无需新增 location。详见 [release.md](release.md)。

**私有站 OTA**：私有站只托管官方签名 APK + 该站自己的 `android-latest.json`，不要用私有 keystore 重新构建——签名不同无法覆盖安装，versionCode 不高于已装版本也会被拒绝。私有站没有 releases 目录时 OTA 返回 `not-available` 且不弹提示，不影响 App 使用。

## 九、访问地址

| 用途 | 地址 |
|------|------|
| 桌面 Web | `https://mao.example.com/` |
| 管理后台 | `https://mao.example.com/admin/` |
| Swagger | `https://mao.example.com/api/swagger-ui.html` |

## 十、运维命令

```bash
/opt/mao/backend-ts/restart.sh
tail -f /opt/mao/backend-ts/logs/backend-ts-*.log
sudo systemctl reload nginx
ss -tlnp | grep 9080
```

## 部署后检查

按 [business_process.md](../business_process.md) 管理员上线清单验证。常见问题见 [troubleshooting.md](troubleshooting.md)。

## 全文检索索引（V146）

> 当前会话搜索已改为「默认最近 7 天、可改选任意历史区间 + 有界 LIKE」，不再执行 FULLTEXT，也不再因全文失败降级重扫。单次跨度上限、正文扫描的候选会话数、查询超时与并发数都是系统设置「会话搜索」（`session.search*`，缺省 90 个自然日 / 500 个候选会话 / 1500ms / 每人 3 / 全局 5；迁移 V245 写入缺省值），管理后台「系统设置 → 模型任务 → 会话搜索」改完即时生效，见 [settings.md](settings.md#会话搜索阈值sessionsearch2026-12-20-起)。V146 索引已由 V249 下线（`DROP INDEX ft_message_content`，回收约 12GB FTS 辅助表；运行时代码无任何 `MATCH(...) AGAINST(...)` 查询）；`SEARCH_FULLTEXT_ENABLED` 已不影响会话搜索。V241 起新增覆盖索引 `idx_message_session_deleted_role_created (session_id, deleted, role, created_at)`，让时间窗与「只 USER」真正落到索引上；该索引在约 200 万行 / 9GB 的 `message` 表上做在线 DDL（`ALGORITHM=INPLACE, LOCK=NONE`，不阻塞读写），首次包含 V241 的发版会在启动迁移中建索引，健康检查等待时长需相应放宽。

首次包含 V146 的后端发版会在启动迁移里给 `message.content` 建 ngram 全文索引。MySQL 建这个索引时会挡住整表写入（读不受影响），而且新进程要等索引建完才开始监听端口。

发版前在生产库执行：

```sql
SHOW VARIABLES LIKE 'ngram_token_size';
SELECT COUNT(*) AS rows, SUM(LENGTH(content))/1024/1024 AS content_mb
FROM message WHERE deleted = 0;
```

`ngram_token_size` 必须是 2。耗时大约按 30MB 正文一分钟估算，数据目录空闲空间不小于 `message` 表的 `data_length`。把 `MAO_BLUE_GREEN_HEALTH_RETRIES` 设成大于预估秒数（间隔 1 秒），再跑 `bash scripts/restart-backend.sh`。健康检查默认只等 60 秒，超时会杀掉正在建索引的新进程，索引会回滚，重跑会再来一次，不会跳过。

只有日志出现 `Flyway migrated V146__message_content_fulltext.sql` 才算迁移完成。切流后按当前口径抽查：确认默认最近 7 天可搜索用户消息，改选任意历史区间（跨度不超过系统设置「会话搜索 → 时间范围上限」，缺省 90 个自然日）后可搜索并点开命中定位，确认超出上限的区间被拒绝；无需再通过 `SEARCH_FULLTEXT_ENABLED` 切换搜索路径。全文索引已由 V249 下线（V146 建、V249 删，空库重放全部迁移结果一致）；删除前确认无外部 `MATCH(...) AGAINST(...)` 依赖，`DROP INDEX` 是 `message` 大表 DDL，仍需低峰执行。

## 容器隔离运行时（V0.0.295）

`MAO_CLOUD_RUNTIME=docker` 启用用户运行时容器隔离：该用户的 CLOUD 会话中，shell、文件工具（read/write/edit/glob/grep）、MCP stdio、云端终端在每用户独立 Docker 容器内执行，容器内只挂载该用户自己的数据目录，跨用户数据不可读；MySQL / JWT secret / LLM key / 平台级 IM appSecret 不进容器，用户级凭据（Git token、MAO_TOKEN 等）由宿主机每次派发时下发。`MAO_CLOUD_RUNTIME=host`（默认）行为与历史版本完全一致。

**全局开关也可在管理后台切换**：系统设置 → 平台与运维 → 运行环境 → 「用户运行时模式」。DB 值（`system_setting.runtime.mode`，V160）优先于 `MAO_CLOUD_RUNTIME`，保存后无需重启、5 秒内生效；切到 `docker` 时后端先执行容器预检（Docker 可用 + 镜像存在 + socket 根目录可写 + **用当前 dist 在镜像内实际加载一次 runtime-agent 与 sharp / node-pty**），预检失败直接拒绝保存并返回原因，不会出现「配置已是 docker 但机器上跑不起来」。`MAO_CLOUD_RUNTIME` 从此只作为缺省值（DB 行缺失 / 值非法 / 查询失败时使用）。

### 前置条件

1. **Docker**：生产机安装 Docker（`docker version` 可用）。容器使用默认 bridge 网络，可出网（npm/pip 安装、curl 外部 API），不对外暴露任何端口，进出只走 Unix socket。容器内 pip 默认走镜像内置的腾讯云 PyPI 镜像（`Dockerfile.runtime` 写入 `/etc/pip.conf`：aliyun 对本环境 HTTP/1.1 限速约 200KB/s，2026-11-16 起改用腾讯源），依赖环境注入 `PIP_INDEX_URL` 可覆盖。
2. **运行时镜像**：构建 `mao-runtime` 镜像。基础为 Node + bash + git + coreutils + 与镜像 Node ABI 匹配的 `sharp`/`node-pty`；另内置常用能力（均可用 `INSTALL_*` 构建参数关闭）：系统 Chrome 与全局 `@playwright/cli`（browser-use）、`lark-cli` 官方二进制（飞书技能）、CJK/emoji 字体 + 简体字形修正（独立 `Noto Sans CJK SC`，fontconfig 对 `zh` 优先 SC，matplotlib 默认中文字体）、Python 基础库/数据档（pyflakes、openpyxl、xlsxwriter、Pillow、requests、python-docx、pypdf、PyMySQL、pandas、matplotlib）。缺字体时浏览器直播/截图中文显示为豆腐块或日式字形：

   ```bash
   bash scripts/build-runtime-image.sh        # 产出 mao-runtime:latest
   ```

   版本从 `backend-ts/package.json` 读取。**宿主机 Node 升级后必须同步重建镜像**，否则容器内读图（sharp）与终端（node-pty）静默失败。构建默认走国内源（apt 阿里云 / npm npmmirror / pip 腾讯云），海外构建机可用 `APT_MIRROR` / `NPM_REGISTRY` / `PIP_INDEX_URL` / `PIP_TRUSTED_HOST` 覆盖；Chrome / lark-cli / playwright-cli 版本分别用 `CHROME_DEB_URL` / `LARK_CLI_VERSION` / `PLAYWRIGHT_CLI_VERSION` 固定。构建测试 tag 不会改动 `mao-runtime:latest`（只有 tag 为 `latest` 或 `PROMOTE_LATEST=1` 时才同步）。后端进程环境配 `APT_MIRROR=mirrors.aliyun.com` 时，Skills 页「安装依赖」触发的重建才能命中现有层缓存。

   **镜像依赖集必须覆盖 `runtime-agent` 的 import 闭包**（当前为 `sharp` / `node-pty` / `@modelcontextprotocol/sdk` / `minimatch` / `yaml`）：容器只挂载宿主机 `dist`（代码），第三方包全部来自镜像的 `node_modules`。backend-ts 新增进入该闭包的 npm 包后，必须同步加进 `Dockerfile.runtime` 并重建镜像，否则容器内 agent 启动即 `ERR_MODULE_NOT_FOUND` 退出，表现为每个用户的任务等满 15 秒后报「容器运行时通道连接超时」（0.0.379 前的 `yaml` 缺失即此形态）。0.0.379 起预检会用当前 dist 在镜像里实际加载一次 agent，漏依赖会直接拒绝切换并提示重建镜像。
3. **数据目录**：`/opt/mao-data/runtime/channels`（socket 根）与 `/opt/mao-data/deps`（持久依赖）需存在且后端进程可写（首次启动预检会校验，不满足直接启动失败，不静默降级）。
4. **上传目录**：图片产物（`generate_image` / `edit_image`）落 `{FILE_UPLOAD_DIR}/{userId}/`（宿主机按用户隔离、同名挂入容器），外网经 Nginx `^~ /uploads/` 与 `^~ /api/uploads/` 两个前缀访问；按用户隔离后请确认 Nginx 配置含这两个 location（见上文 Nginx 片段），否则图片类 `file.url` 会被扩展名正则 location 吞掉变 404。
5. **发送附件快照目录**：`/opt/mao-data/send-files`（`FILE_SEND_DIR`）由后端启动自动创建，需存在且后端进程可写。快照只经 `/api/v1/files/send-download` 属主鉴权下发：**不要**给它加 Nginx `alias`（见上文 Nginx 片段注释），也不要挂进工具容器（挂载清单变化会让存量容器按指纹重建，且可写挂载会让 Agent 删掉刚发出的附件）。目录不计入用户配额、只增不减，**必须纳入 `df` 告警**并定期清理。`FILE_SEND_DIR` 不得配在 `FILE_UPLOAD_DIR` 之内，误配启动即拒。
   - 2026-11-25 起单文件上限 1GB：写入先落 `FILE_SEND_DIR/.tmp/`，本地 `rename` 原子入位、云模式单次流式 PUT；进程启动只清理 6 小时前的残片（蓝绿双进程共用目录，不能清对方的在途写入）。磁盘余量检查要求「剩余 − 已预留 ≥ 文件大小 + 1GB」，大文件发送另有每用户 1 路 / 全局 4 路并发闸。
   - 下载接口支持 `Range`（断点续传）与 `POST /api/v1/files/send-download-ticket` 换 12 小时无状态票据；票据 URL 不进 JWT。云模式下载经服务端代读（Mao 出口出流量 = 文件大小）。
6. **share 目录（按 Agent 隔离，0.0.489 起）**：`/opt/mao-data/share`（`MAO_SHARE_DIR` 可覆盖）由后端启动自动创建。目录结构 = `agent-experience/<agentId>/`（各 Agent 团队经验库）+ `agents/<agentId>/`（各 Agent 私有区：投放品、脚本、产物）。**容器内每个 Agent 只挂载自己的这两条子路径**（rw 同名挂载），其他 Agent 目录在容器文件系统层面不存在。管理员投放：把文件放到目标 Agent 的 `agents/<目标AgentId>/`，目录级挂载即时生效（无需重启/重建容器）；多 Agent 需同一文件时逐个复制（无公共投放区）。建议属主与后端运行用户一致、权限 755（`settings.xml` 等含凭据文件建议 600）。目录不计入用户配额、占满磁盘影响全体服务，建议纳入 `df` 监控；经验库由 Agent 自动写入，建议每日快照兜底（示例：`0 3 * * * tar -czf /opt/mao-data/backup/share-$(date +%F).tgz -C /opt/mao-data share && find /opt/mao-data/backup -name 'share-*.tgz' -mtime +14 -delete`）。存量容器升级后随挂载指纹漂移一次性自动重建。

### 配置（环境变量，见 config.md）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MAO_CLOUD_RUNTIME` | `host` | 部署缺省值：`docker` 为容器模式。管理后台「系统设置 → 运行环境 → 用户运行时模式」优先，后台未配置 / 值非法时回落此值 |
| `MAO_CONTAINER_IDLE_MINUTES` | `60` | 空闲回收阈值。**必须大于管理后台「系统设置」的 shell 会话空闲超时（默认 30）**：容器先停会把容器内全部 shell 会话与后台任务杀掉 |
| `MAO_CONTAINER_MAX_LIFETIME_HOURS` | `72` | 强制重建阈值 |
| `MAO_CONTAINER_MEMORY_MB` / `MAO_CONTAINER_CPUS` / `MAO_CONTAINER_PIDS_LIMIT` | 2048 / 2 / 512 | 单容器资源上限。容器内 `NODE_OPTIONS=--max-old-space-size` 自动设为内存上限的 3/4（如 8192→6144），并统一 `--ulimit core=0` 禁写 core dump（避免 V8 OOM abort 时 apport 把 2~3.5GB core 写进宿主系统盘） |
| `MAO_CONTAINER_IMAGE` | `mao-runtime:latest` | 运行时镜像 |
| `MAO_CONTAINER_CHANNEL_DIR` | `/opt/mao-data/runtime/channels` | socket 根目录（每用户子目录） |
| `MAO_CONTAINER_DEPS_DIR` | `/opt/mao-data/deps` | 持久依赖目录（npm -g / pip 安装位置，容器重建不丢） |
| `MAO_CONTAINER_TMP_DIR` | `/opt/mao-data/tmp` | 每用户 /tmp 持久根：`{tmpDir}/{userId}` 挂到容器 `/tmp`（stop/重建不丢），目录权限 1777 |
| `MAO_CONTAINER_TMP_RETENTION_DAYS` | `7` | /tmp 过期清理阈值（按 mtime，天）；容器创建与空闲巡检时顺带清理，0/负数按 7 处理 |

### 灰度与回收

- 全局切换：管理后台「系统设置 → 平台与运维 → 运行环境 → 用户运行时模式」（host / docker），保存即生效、无需重启；切到 docker 时先预检，失败拒绝保存。DB 值优先于 `MAO_CLOUD_RUNTIME`。
- 用户级覆盖：管理后台「用户管理 → 编辑用户 → 运行时模式」（跟随全局 / 容器隔离 / 宿主机）。先对内部账号开启观察，再逐步放大。
- 空闲回收只 `docker stop` 不删（数据在挂载卷，秒级恢复）；容器内有活跃 shell 会话 / 未消费后台任务 / attach 中终端时不回收。异常容器兜底清理：`scripts/container-gc.sh`（建议 cron 每 10 分钟）。
- 切换（全局或单用户）到 docker 模式时，其宿主机上仍活着的旧 shell 会话会被终止，不做迁移。

### 运维排查

- 容器名 `mao-user-{userId}`；socket 位于 `{MAO_CONTAINER_CHANNEL_DIR}/{userId}/runtime.sock`，容器接入需通过该目录下的 token 校验（其他用户的容器挂载不到该目录）。
- 挂载清单由后端集中生成并审计（启动日志 `[container-mount]`），含每行容器内路径、宿主机源路径与 rw/ro。
