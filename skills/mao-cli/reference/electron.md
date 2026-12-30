# Electron 桌面端与 LOCAL 模式

仓库提供 Electron **源码**，不提供官方签名安装包。LOCAL 模式下工具通过 Electron Main 在本机执行：Shell、读写文件、glob/grep、MCP，并支持工具审批。

Web 端能力与 CLOUD 说明见 [desktop.md](desktop.md)。

## 何时用 Electron

- 需要 **LOCAL** 模式访问本机项目目录
- 需要本机 Shell、文件编辑、本地 MCP
- 需要 LOCAL 工具审批流程
- 需要 LOCAL 发送本机附件（文件拷贝到 `~/.mao/attachments` 后以绝对路径引用）
- 需要托盘驻留、全局快捷键等桌面壳能力
- 需要飞书内嵌窗口登录（内网 redirect 场景）

浏览器 `npm run dev` 不能挑选本地目录，但可选一台在线本地设备，再用该设备已有工作区或默认目录新建 LOCAL 任务，也可以打开并继续已有本地任务的对话，见下文「本地任务与执行端设备」与 [desktop.md](desktop.md)。

## 开发运行

```bash
cd desktop
npm install
npm run dev:electron
```

API 地址由 `desktop/.env.development` 配置（默认 `http://localhost:9080/api/v1`）。

## 生产打包

在**开发机**（非必须服务器）：

```bash
cd desktop
# 通用包：无需为每套 Mao 改域名；运行时在客户端内配置服务器
# 若仍要出厂绑定默认站：可设置 MAO_DESKTOP_SERVER_URL，或首次启动在配置页填写
npm ci
npm run build
npm run dist
```

产物在 `desktop/release/`。代码签名与内部分发自行处理。

### 多服务器 / 通用安装包（0.0.164+）

一个桌面安装包可连接多套 Mao 私有化部署：

| 项 | 说明 |
|----|------|
| 配置存储 | Electron `userData/server-config.json`（站点根、更新源策略、是否允许 HTTP） |
| 首次启动 | 未配置时展示本地服务器配置页，预填 `https://mao.example.com`，确认或修改后保存 |
| 配置入口 | 顶栏「应用菜单 → 服务器设置…」（Windows/Linux；macOS 在系统菜单栏）；桌面端设置 →「服务器」；两个入口均为「当前连接状态卡 + 历史地址一键切换 + 手动连接表单」结构 |
| 历史快切 | 连接成功过的地址存 `userData/server-history.json`（最多 10 个，最近连接置顶），列表内一键切换（不同服务器弹确认），删除两步确认 |
| 环境变量 | `MAO_DESKTOP_SERVER_URL` 锁定站点（优先于配置文件）；`MAO_DESKTOP_UPDATE_URL` 覆盖更新源 |
| 地址归一化 | 接受站点根、`/api`、`/api/v1`；无协议默认 `https://`。安卓壳的选择器一期只接受站点根，子路径会拒绝 |
| 切换行为 | 各服务器登录分别保存在本机（`userData/auth.json` 按 host 分槽）。切回时登录仍有效则直接进入；主动退出、登录过期，或从历史删除该服务器且没有其他地址指向同一 host 后，需重新登录。切换仍关闭终端/MCP/本地 Shell。LOCAL 目录按 host 隔离：`~/.mao/runtime/<host>/<sessionId>` |
| 自动更新 | `follow-site`（默认，跟随当前站 `/api/uploads/releases/`）/ `package-default` / `disabled` |

**私有部署前提**：每套 Mao 必须在同一 origin 提供 `/api/v1` 与 `/uploads`，并部署包含同源改造的桌面 Web `desktop/dist`；壳只负责加载该站 SPA。前端已同源化，**同源私有站无需按域名改 `.env.production` 重新构建**。split-domain（SPA 与 API 不同源）站点必须在构建时显式设置 `VITE_API_BASE_URL` / `VITE_WS_BASE_URL`。站点必须部署在根，不支持 `https://host/mao` 这类子路径：安卓选择器会直接拒绝；已有 Electron 子路径配置需保留 `VITE_API_BASE_URL` 显式覆盖，或迁移到根。

API 地址由该站前端按页面 origin 推导；壳内 skill-sync 等主进程请求仍从当前站点推导 `{origin}/api`。

## 自动更新

Electron 壳支持自动更新。默认检查 `https://mao.example.com/uploads/releases/`（与 Web 同域 `uploads`）。私有部署修改 `desktop/package.json` 的 `build.publish[0].url` 后再打包。

通用包推荐更新源策略 `follow-site`：从**当前配置的服务器**拉取壳安装包；若某站未托管 releases，更新会失败并降级提示，可在设置中改为 `package-default` 或关闭。

下载完成后点「重启安装」会退出进程并完成安装，不受「关闭窗口收到托盘」影响。应用菜单的「退出 Mao」（Windows/Linux 在顶栏应用菜单，macOS 在系统菜单栏）或 Cmd+Q 同样会在退出时安装已下载的更新。

sha512 不一致或下载中断时，客户端会自动重新下载，最多 3 次，不用退出应用。发布 macOS 更新包用 `bash scripts/publish-mac-release.sh desktop/release`：先上传清单里的安装包和 blockmap，远端大小与本地一致后，最后才上传 `latest-mac.yml`。清单先于安装包出现时，客户端会下到半截文件并报 checksum mismatch。

也可不用终端 SCP：管理后台「系统 → 客户端发布」支持拖拽批量上传安装包与清单，服务端自动校验 sha512 并保证清单最后落位；命令行等价操作是 `mao release upload <文件...>`（需 `release:write` 权限）。详见 [release.md](release.md)。

Web 端顶栏的「下载客户端」入口直接读同一目录的清单（macOS `latest-mac.yml` / Windows `latest.yml` / Linux `latest-linux.yml`），因此**某个平台要在这个入口里出现，必须把该平台的清单和安装包一起发布到 `/opt/mao-data/uploads/releases/`**：只发 mac 包时 Web 入口对 Windows 用户不可见，反之亦然。Windows 清单由 electron-builder 打出 nsis 包时自动生成（`Mao-Setup-x.y.z.exe`），尚未纳入 `publish-mac-release.sh`，需要单独上传。

macOS 不把更新包交给 Squirrel。下载阶段只核对 `latest-mac.yml` 里的 sha512；重启安装或退出后，由独立脚本等进程退出，再替换当前 `.app` 并重新打开。证书更换或 ad-hoc 签名不会再导致安装失败。应用若在磁盘映像里、被系统转移到只读路径，或所在目录不可写，会提示「自动更新没有完成」，并给出当前架构的 dmg（Apple Silicon 用带 `arm64` 的包，Intel 用带 `intel` 或非 arm64 的包）。退出被取消、进程还在时当场提示；退出后重新打开仍是旧版本时再提示一次。点「下载安装包」后需退出 Mao，用包里的应用替换「应用程序」中的旧版本。Windows 仍走安装器自带的更新安装。

Web 前端更新：部署 `desktop/dist` 后刷新；Electron 壳更新需用户安装新包（或走自动更新）。

## 托盘、快捷键（0.0.351+）

| 能力 | 说明 |
|------|------|
| 关窗到托盘 | 关闭窗口默认最小化到托盘，任务继续执行；macOS 菜单栏空闲时是单色羽毛剪影，随菜单栏深浅变色，有任务在跑（含边路任务、子代理）时换成 logo 的金色羽毛并循环书写动画（单向走笔留墨、抬笔回位墨迹淡出），全部停下后回到剪影；已完成且未读的任务数用菜单栏文字贴在羽毛右侧，有数字时图标收到羽毛边缘；单击图标弹出菜单，依次是「运行中」（正在执行 / 恢复中 / 等待审批 / 取消中的主会话与边路任务，点一条直达对应会话或边路 Tab，不再重复出现在下面）、「未读」（已完成未读的会话，含边路任务）、最近会话，Windows / Linux 始终用彩色 logo，不做动画；托盘菜单另有「显示/隐藏主窗、新建任务、退出」 |
| 应用菜单 | Windows / Linux 不显示原生菜单栏（顶部只剩系统标题栏一条），原「Mao / 编辑 / 显示 / 窗口」菜单项收进顶栏「应用菜单」；macOS 仍用系统菜单栏。两端菜单项与快捷键一致：Ctrl+R / Ctrl+Shift+R 重载、F12 开发者工具、Ctrl+0 / Ctrl+± 缩放、F11 全屏、Ctrl+M / Ctrl+W 窗口操作；Ctrl+Z/X/C/V/A 继续由输入框原生处理 |
| 关窗行为 | 设置 →「桌面」可切换「最小化到托盘 / 直接退出」。Windows/Linux 上 Alt+F4 等同关窗 |
| 全局快捷键 | 默认 `Alt+Shift+M` 唤起/隐藏主窗口；设置 →「桌面」可录制新组合键或清除，占用时提示更换 |
| 开机自启 | 隐藏模式驻留托盘；仅打包后可用（开发模式禁用，避免把开发 electron 写进登录项） |
| 单实例锁 | 重复启动聚焦已运行实例 |
| 偏好存储 | `userData/desktop-prefs.json`，机器级：不随服务器切换、登出不清除 |

## 会话深链（mao://tasks/{id}，2026-12-27 起，需新安装包）

安装包注册 `mao://` 协议：点 `mao://tasks/{会话id}` 直接唤起桌面客户端并打开该会话——应用未运行则启动，在后台或托盘里则还原并聚焦窗口，不新开实例。未登录时先进登录页，登录后自动进入该会话；id 指向边路任务或子代理时进入其根主会话并打开对应 Tab，与托盘菜单同口径；会话不存在、已删除或不属于当前服务器时提示「会话不存在、已删除，或不属于当前服务器」。

| 项 | 说明 |
|------|------|
| 契约 | 只认 `mao://tasks/{sessionId}`，会话 id 为 1–16 位正整数；带 query / hash / 尾斜杠 / 多段的链接一律不处理，只把窗口带到前台 |
| 协议注册 | macOS 由打包配置 `build.protocols` 写入 Info.plist；Windows 的 NSIS 安装器不注册协议，由应用每次启动时写当前用户注册表（不需要管理员；卸载不清理，残留键只影响点击后的系统提示）。只在打包态注册，开发模式默认不抢占系统协议；联调时设 `MAO_DEV_REGISTER_PROTOCOL=1` |
| 多服务器 | 链接不携带站点地址，一律在当前选中的服务器里打开；客户端还没配置服务器时，链接保留到配置并登录后再进入会话 |
| 来源 | 协议唤起（冷启动 / 已运行）；浏览器任务页的「在客户端中打开」提示条，见 [desktop.md](desktop.md#进入方式) |

## LOCAL 附件（0.0.351+）

LOCAL 模式下可发送非图片文件：发送时懒拷贝到 `~/.mao/attachments/<服务器host>/<会话id>/`，消息文本追加 `@绝对路径@`，Agent 经绝对路径读取（文件不出本机）。

- 上限取后端上传配置（`FILE_MAX_SIZE_MB` / 设置项，默认 1024MB），主进程另硬封顶 512MB/文件；超限、空文件、目录、符号链接、不存在路径被拒绝并有提示；重名自动追加 `-1`、`-2`。
- 拷贝为异步执行，大文件不再阻塞主进程（界面保持可交互）。
- 按服务器 host 与会话隔离；更换服务器地址形态（域名 ↔ IP、http/https）后旧附件按新 host 隔离，不随迁。
- Agent 工具 `dump_user_messages`（把最近 N 条用户消息原文落成文件）在 LOCAL 下经内部工具 `write_local_text_file` 写到同一目录（`user-message-{消息id}.txt`，按消息 id 幂等覆盖），返回本机绝对路径（0.0.378 起）。
- 图片仍走 CLOUD 上传链路（多模态需服务端可读）；CLOUD 模式行为不变。
- 浏览器 / 安卓打开的 LOCAL 会话也可添加非图片附件（2026-12-29 起）：浏览器上传到服务端短暂暂存（请求结束即删），再经 `attachment_upload` 能力委托会话绑定执行端设备流式拉取写入同一目录并返回 `@{绝对路径}@`——落点、sanitize 与重名规则与桌面本机拷贝一致，中转过程不弹额外提示；需执行端为带 `local-save-attachment` 桥的新版桌面客户端或新版 mao-agent（旧版会提示升级）。桌面 Electron 自己发起的附件仍直接本机拷贝，不经服务端。
- 部分文件失败时不阻断发送其余内容（弹确认）；全部失败取消发送。

## LOCAL 执行架构

1. 用户在 Electron 中创建 LOCAL 会话并选本机工作区
2. WebSocket 连接后端 `/api/ws/stream`
3. Harness 将工具调用通过 `tool_execute` 事件发给 Electron（只投递给会话绑定的执行端设备；未绑定的历史会话回退为广播）
4. `electron/main.cjs` 执行 Shell/文件/MCP，结果回传后端
5. 高风险操作按权限档位弹出审批（preload 桥接）

## 本地任务与执行端设备（0.0.439+）

LOCAL 会话创建即绑定执行端设备，之后只能由该设备执行，**不可改绑**（`PATCH` 不提供改绑）：

- **设备身份**：Electron 首次需要时生成 `deviceId`（UUID，与 mao-agent 共用 `~/.mao/agent-cli/device.json`），WS 握手首帧 auth 上报 `{ id, name, platform }`，并附带默认目录、shell、系统版本。连接时确保 `~/.mao/workspaces/default` 存在。
- **新建本地任务**：任意端先选在线本地设备再选工作区。Electron 在本机新建时仍可用原生对话框挑选任意本机目录；选成功后收起工作区面板，取消则留在面板。刚选中、尚无历史任务的目录会在列表顶部显示为「当前目录」并高亮，副标题显示目录路径。
- **已有本地任务**：浏览器可打开并继续对话；输入区展示「本地任务 · 设备名（在线/离线）」，设备离线时前端拦截发送并提示；历史旧会话（改造前创建、无绑定）在桌面端打开/发送时**惰性认领**执行端——由发起连接的设备、或唯一在线且平台一致的设备认领；多台同平台设备在线且无法唯一确定时拒绝并提示「请在桌面客户端打开一次完成登记」，不做猜测（纯旧客户端环境保持广播回退）。
- **派生会话继承**：边路任务、子代理、边路提升都会继承父会话的目标设备，避免 LOCAL 子会话退回全量广播。

## 权限与审批

与 Web 端档位一致：只读 / 读写 / 智能预审 / 替我审批 / 完全权限。审批前检查命令目录、删除、远程 git、未知依赖等。

审批规则（0.0.239 起）：需要审批的 shell / MCP 调用，审批卡片会给出第三个选项「总是允许」（副标题展示确切模式，如 `npm run`），点击后当次照常执行并在服务端创建**会话级**放行规则，同会话内命中该模式的后续调用静默放行，工具卡片显示「规则放行」徽标。规则语义：

- shell 前缀规则取命令前两个词（词边界匹配，`npm run` 不放行 `npm runx`）；完整命令全等；MCP 工具按全名（`mcp__server__tool`）授权其全部参数。
- denylist 双保险：命令含受保护 token（内置 `rm`/`sudo`/`dd`/`--force` 等，admin 可经系统设置 `approval.rule.denyTokens` 扩展；按 token basename 归一，`/bin/rm` 同样命中；扫描用未截断的全量命令，超长命令尾部绕不过）时不出现「总是允许」、已建规则也不放行，照常弹卡。
- 档位准入：规则只在读写 / 智能预审 / 替我审批档生效；只读档审批是边界本身、完全权限无审批，规则在这两档不参与。
- 设置 → 审批规则 可管理**用户级**跨会话规则（启停 / 编辑 / 删除 / 新增），按命中次数（= 省掉的审批次数）排序；会话级规则随会话删除自动清理。
- 旧版 Electron 壳收不到 hint 时卡片退化为两按钮，只执行不建规则（方向安全）。

`mao-agent --local` 在终端实现类似 LOCAL 能力（工作区信任、默认拒绝清单、`--yolo`），见 [mao-agent.md](mao-agent.md)。

## 技能与 MCP 同步

LOCAL 会话启动时 Electron 可同步技能 zip 与用户 MCP 配置，与云端 Harness 工具列表对齐。

## 终端面板

底部终端按任务模式分流：LOCAL 任务开本机 shell（Electron 独有），CLOUD 任务开服务端 bash（0.0.97 起，需 `terminal:use` 权限）。两者共用同一面板与标签，标签按任务隔离。详见 [desktop.md](desktop.md#终端)。

## 与 mao-agent LOCAL 的区别

| | Electron | mao-agent --local |
|---|----------|-------------------|
| 界面 | 完整桌面 UI | 终端 REPL |
| 审批 | 图形审批卡片 | TTY 确认 / 规则 |
| 典型用户 | 日常研发协作 | CI、脚本、无 GUI 环境 |

两者均可作为 LOCAL 工具执行端连接同一后端。

## 飞书登录

Electron 使用内嵌窗口完成飞书 OAuth，避免手机扫码无法访问内网 `redirect_uri` 的问题。
