# mao-agent 终端对话客户端

`mao-agent` 是无 GUI 的终端 Agent 客户端，对接 REST + WebSocket（`/api/ws/stream`）。支持 **CLOUD**（服务端工作区）与 **LOCAL**（`--local`，本机执行工具）。

与 `mao` CLI 互补：本工具**驱动对话**；会话元数据、配置等用 `mao`。共用 `~/.mao/auth.json`。

## 安装

需 Node.js ≥ 20：

```bash
curl -fsSL https://raw.githubusercontent.com/DC-ET/mao/main/scripts/install-mao-agent.sh | bash
```

升级（等价于重跑安装脚本；`--check` 仅检查远端是否有新版本）：

```bash
mao-agent update            # 拉取最新源码并重装
mao-agent update --check    # 只检查，不安装
```

**在 Agent / 持久 shell 中运行**：`update`、`status`、`ls`、`resume` 等子命令不读 stdin，可直接运行不会挂起；只有 chat（裸调用 / `-p`）在非 TTY 下读管道提示词，读到 EOF 立即开始执行，2s 内无输入自动跳过。

```bash
mao-agent login          # 密码无回显
mao-agent                # 交互 REPL（CLOUD）
mao-agent --local        # LOCAL，默认工作区 cwd
```

开发者克隆完整仓库后：

```bash
cd agent-cli && npm ci && npm run build && npm link
```

维护者发布后可 `npm install -g mao-agent`（包名 `mao-agent`）。

## 站点地址（baseUrl）

`mao-agent` 不再内置默认站点地址，首次使用必须先设置。首次 `mao-agent login` 时若发现未配置（`--base-url` / `MAO_BASE_URL` / 项目配置 / 用户配置都没有），会在交互终端要求输入：需以 `https://` 或 `http://` 开头，只填站点根（可带 `/api`、`/api/v1`），校验通过后保存到 `~/.mao/agent-cli/config.json` 再继续登录。非交互场景（CI / 管道）与其它需要连接服务器的命令（`ls` / `resume` / chat）未配置时直接报错并给出设置方式；`logout` 不受影响（跳过服务端调用、仅本地清理），`status` 显示「(未设置)」，`update` 不依赖站点、不受影响。登录成功时若地址仅来自 `--base-url` / `MAO_BASE_URL`，会自动写入用户配置（已有用户配置不覆盖），下次可直接使用。云端 shell / 终端与桌面 LOCAL shell 由平台自动注入 `MAO_BASE_URL`（见 [config.md](config.md#站点域名)），本地手动安装时按上述方式设置。

## 基本用法

```bash
mao-agent login
mao-agent                          # CLOUD REPL
mao-agent --local                  # LOCAL REPL
mao-agent "帮我总结 README"         # 首条消息后进入 REPL
mao-agent --local -p "列出当前目录" --yolo --output-format json
mao-agent ls
mao-agent resume                   # 最近更新会话（按 updatedAt）
mao-agent status
mao-agent local --serve
```

## 常驻本地执行端

桌面客户端不在线、但仍要在本机跑 LOCAL 任务时，用一个常驻进程替本机全部已绑定该设备的 LOCAL 会话执行工具。多个本地任务也共用这一个进程，不必一个会话开一个终端。常驻进程同样接管移动端 / 浏览器发起的**文件浏览**（只读：文件树、打开文本文件、`@` 文件引用；不缩放大图片，超过回帧上限的图片提示「文件过大」，桌面端会缩放后展示）；交互 REPL 模式只接管当前所在会话的文件浏览，跨会话请用 `local --serve`。旧版 mao-agent 没有该能力，移动端会提示升级。自 2026-12-28 起同时接管文件管理写操作（新建文件 / 文件夹、重命名、删除、移动、复制、上传，仅在会话工作区内，服务端经 `file_op_write` 能力定向投递；旧版收到写请求时服务端提示升级）。自 2026-12-29 起也接管浏览器 / 安卓打开的 LOCAL 会话的非图片附件：服务端暂存 → 本机流式拉取写入 `~/.mao/attachments/<hostKey>/<sessionId>/`（`attachment_upload` 能力，与桌面同落点 / sanitize / 重名口径，旧版提示升级）。自 2026-12-30 起也接管 LOCAL 会话的远程 Git 管理（`git_op` 能力，执行全部 `git_*` op；沿用本机 `git` 与凭证，旧版提示升级）。常驻与交互式 LOCAL 进程同时是**中继终端主机**（2026-11-19 起）：移动端 / 浏览器可在绑定设备上开本机 shell（PTY 在 mao-agent 进程里，`local --serve` 服务本机全部 LOCAL 任务，交互 REPL 也是进程级、不受当前会话限制——与文件浏览的「REPL 只处理当前会话」不是同一条规则）。仅 LOCAL 模式启动，CLOUD 模式不连接主机通道；桌面客户端与 mao-agent 同机同时在线时桌面优先，mao-agent 待命。node-pty 为可选依赖：安装失败不影响工具执行与文件代理，只是远程终端提示「终端启动失败」。若 node-pty 已装好但 spawn-helper 丢了可执行位（表现为 `require` 成功、首次开终端报「终端启动失败」），0.2.0 起启动加载时自动补 x 位，无需手动 `chmod`。2026-12-28 起中继终端启动 shell 时注入与云端终端同口径的统一提示符（`[会话 ID] 当前目录 尾符`，`cd` 后目录实时刷新），覆盖 Linux / macOS 的 Bash、Zsh、sh/dash，不修改用户 dotfiles；临时启动配置创建失败只降级保留原提示符，不阻断终端打开；Fish / PowerShell / cmd 暂不注入。旧版收到升级提示。

```bash
# 常驻。默认等桌面 / 安卓 / Web 投票；无人值守加 --yolo
mao-agent local --serve
mao-agent local --serve --yolo
```

| 参数 | 说明 |
|------|------|
| `--workspace <dir>` | 兼容保留，不再作为信任根。daemon 按每次请求的会话 workspace 执行 |
| `--on-approval remote\|fail` | 默认 `remote`：需审批时不弹窗，等其他已连接端投票。`fail` 立即拒绝。不允许 `ask`（没有审批界面） |
| `--approval-timeout-ms <ms>` | remote 的等待上限，默认 300000。超时后拒绝，进程不退出 |
| `--yolo` / `--force` | 自动放行服务端要求的审批。不豁免默认拒绝清单。连接时上报「整体自动放行」，桌面 / Web 不再弹审批卡片并标注「自动放行」 |

`local --serve` 不再要求 `trustedWorkspaces`，启动也不会询问信任。交互式 `mao-agent --local` 仍会对未信任目录询问。daemon 会创建并上报默认目录 `~/.mao/workspaces/default`，并声明可服务多会话。

和桌面客户端的关系：同一台机器谁最后连上，谁执行。daemon 后启动会接管桌面端正在执行的 LOCAL 工具；桌面端再打开会夺回；关掉桌面端后，还在跑的 daemon 自动接回。一个设备只留一个常驻进程。被顶掉的那个进程仍在，但收不到工具请求。执行机自己的桌面窗口看不到「谁在执行」的横幅，到安卓或浏览器上看。

审批：remote 模式下普通工具、shell 的每一步、stdio MCP 拉起都会等其他端投票。投票选「总是允许」只放行这一次，不会让别的会话跳过审批。连接在等待中断开会立刻失败，不会干等满超时。无人值守时没有人投票，最长挂到超时；约 3 分钟的外推提醒仍会走，但更稳妥的是 `--yolo` 或把会话权限设为 `FULL`。`--yolo` / `--force` 且未开 `--strict-danger-check` 时，mao-agent 会在连接时上报「整体自动放行」：桌面 / Web 不再弹审批卡片，并在输入框权限级别与工具行标注「自动放行」（默认拒绝清单仍生效）。只开 `--approve-rule`、按会话「总是允许」等局部策略（无 yolo）时不上报，仍按现行流程弹卡。

daemon 以该次请求的会话 workspace 为根：`shell` 的 cwd、中继终端、文件树代理仍不能越出该会话目录。`read_file` 等文件工具的绝对路径口径与原来相同。

安全：常驻进程等于把自己账号的远端会话接到本机 shell。只在自己的机器上跑，不要用 root，也不要放进登录项。示例（自行安装，仓库不提供安装命令）：

```bash
# 前台确认可用后，再放到后台
nohup mao-agent local --serve >>"$HOME/.mao/agent-cli/daemon.log" 2>&1 &
```

macOS launchd / Linux systemd 由使用者自己写单元，工作目录和 `--workspace` 用绝对路径，并保证先 `mao-agent login`。

CI 示例（建议 CLOUD）：

```bash
mao-agent -p "检查本次 PR 是否有明显的安全问题" \
  --agent security-reviewer \
  --output-format json \
  --max-duration 900 \
  --on-question fail > result.json
```

## 环境变量

| 变量 | 说明 |
|------|------|
| `MAO_TOKEN` / `MAO_REFRESH_TOKEN` | JWT（兼容旧名 `MAO_ADMIN_TOKEN` / `MAO_USER_TOKEN` / `MAO_ADMIN_REFRESH_TOKEN` / `MAO_USER_REFRESH_TOKEN`） |
| `MAO_BASE_URL` | 站点地址，如 `https://mao.example.com`（也接受 `/api` 与 `/api/v1`）；未配置时登录会要求先设置，见 [config.md](config.md#站点域名) |
| `MAO_AGENT_OUTPUT_FORMAT` | 默认输出格式 |
| `MAO_AGENT_VERBOSE` | `1`/`true` 默认展开工具输出，`0`/`false` 强制折叠 |
| `MAO_AGENT_REPO` / `MAO_AGENT_REF` | `update` 默认仓库与分支/标签（等价于 `--repo` / `--ref`） |
| `NO_COLOR` | 禁用颜色 |

`--token` 传入的 JWT **不会**写入 `auth.json`；CI 用 `MAO_TOKEN`。`--password` 会进 shell 历史，交互场景请留空由程序隐藏输入。

## 约束与默认值

- `--local` 与 `--git-clone` / `--cloud-project` 互斥（后两者是 CLOUD 服务端工作区的能力）
- LOCAL 专属选项（`--yolo`、`--approve-rule`、`--on-approval`、`--strict-danger-check`、`--i-know-what-im-doing`、`-f/--force`）在非 `--local` 下使用会直接报错
- 打印模式（`-p`）+ 非 TTY + 显式 `--on-approval=ask` 会报错：非 TTY 无法弹审批，请改 `fail` 或提供 TTY
- `--permission-level` 不传时取配置文件里的 `permissionLevel`（项目级 > 用户级），再无则缺省 `READ_WRITE`；会写入会话并覆盖服务端默认值（服务端默认 `READ_ONLY`）；只影响 LOCAL 审批。`--output-format` 同理（另支持 `MAO_AGENT_OUTPUT_FORMAT` 环境变量，缺省 `text`）

## 模型解析

`--model` 与 `/model` 的取值按以下顺序解析（`mao model list-active` 可查全部候选）：

1. 纯数字 → 模型配置 `id`
2. 显示名 `name` 精确匹配（忽略首尾空格），再退一级大小写不敏感
3. 厂商模型串 `modelId` 兜底（大小写不敏感）

显示名是管理后台里看到、也是 REPL 底部状态栏显示的那一个，优先级高于厂商串——同一厂商串（如 `deepseek-v4-flash`）常对应多条模型配置（不同 key / 网关），此时按串匹配无法唯一定位，会提示 `「X」是厂商模型串，对应多条模型配置，请改用显示名或 --model <id>` 并列出候选 `id=名称`；真有多条同显示名时提示 `多个模型名为「X」，请改用 --model <id>`。Tab 补全只给显示名。

## 交互 REPL

已定稿的对话逐行写入终端 scrollback（可用终端原生滚动回看，**不使用备用屏**），只有输入框、状态行和正在流式输出的尾部属于活动区，活动区高度始终小于终端高度，所以不会整屏重绘、也不会清掉历史。用户消息以 `❯` 回显；工具调用显示为 `⏺ name  args` + `⎿` 摘要。

- 新建会话**延迟到第一条消息**才落库：交互模式只打开看看 / 直接退出不会在会话列表留下空白会话（打印模式 `-p` 与 `--resume` / `--continue` 仍在启动时创建或复用）
- 换会话用 `/resume`（进程内切换，不用退出）：无参数弹最近会话面板，`/resume <id>` 直达，`/resume <关键词>` 按标题搜索；切换后自动加载最近 3 轮摘要、同步状态栏与下一条消息的模型，旧会话标记已读。仅支持同模式（LOCAL 进程只列 LOCAL 会话，CLOUD 同理）；LOCAL 还要求目标工作区在当前目录内，跨模式 / 跨目录请退出后用 `mao-agent resume <id>` 打开
- 执行中可排队输入下一条；`/cancel` 或 Ctrl+C 取消当前任务
- `/attach <路径…>` 把本机文件登记为待发附件，随**下一条实际发出的消息**一起发送（含排队中的消息）：CLOUD 先上传到会话 runtime 再以 `@{服务端绝对路径}@` 追加到正文，LOCAL 直接引用本机绝对路径；单个文件失败只提示不阻断其余。支持 `~` 展开、相对路径、拖入终端带来的引号与转义（Git Bash 的 `/c/…` 自动转盘符）；`/attach` 无参数列出，`/attach clear` 清空，`/attach rm <序号>` 移除；`/resume` 切换会话会清空待发附件。附图要求模型支持视觉（Agent 用读文件工具查看，比 `images[]` 多一次工具调用）
- `/subagents` 查看当前会话的子代理（序号 / 标题 / 角色 / 状态 / 创建时间）；有运行中的子代理时状态栏显示「子代理 N 运行中」，状态变化（完成 / 失败 / 取消）各打一行提示，创建与追问的提示会指向 `/subagents`
- Agent 提问与 LOCAL 审批共用输入通道，多个请求按先后顺序排队（方向键 / y n a；带危险原因的审批需再按 Enter 确认）
- 输入 `/` 弹出命令面板，↑↓ 选择、Enter 执行、Tab 填入
- 输入历史存 `~/.mao/agent-cli/history`（0600，最近 200 条），↑↓ 翻历史
- 终端最小 8 行 × 20 列；更小的窗口会自动收缩各区域
- `-p` 打印模式不加载 TUI，行为不变

### 斜杠命令

| 命令 | 说明 |
|------|------|
| `/help` | 查看斜杠命令 |
| `/session` | 当前会话信息（sessionId、Agent、模型、workspace、phase）；首条消息前提示「尚未创建会话」 |
| `/resume [id\|关键词]` | 进程内切换会话：无参数弹出最近会话面板（↑↓ 选择、Enter 确认、Esc 取消）；给 id 直接切换；给关键词按**标题**搜索（命中 1 条直切、多条弹面板）。运行中需先等结束或 `/cancel`；跨模式 / LOCAL 工作区不在当前目录时提示另开进程 |
| `/model <id\|name>` | 切换当前会话模型（持久写库）；无参数显示当前模型。`name` 按显示名匹配，见「模型解析」 |
| `/todo` | 查看 Todo |
| `/context` | 最近一次上下文占用（≥80% 会提示接近上限） |
| `/verbose` | 展开 / 折叠工具输出 |
| `/thinking` | 展开 / 折叠思考内容 |
| `/queue [clear]` | 查看或清空待发送队列 |
| `/attach [路径… \| clear \| rm <序号>]` | 附加文件到下一条消息：登记待发附件（CLOUD 上传 / LOCAL 引用），无参数列出，`clear` 清空，`rm <序号>` 移除 |
| `/subagents` | 查看当前会话的子代理列表与状态 |
| `/cancel` | 取消当前任务 |
| `/clear` | 清屏与滚动缓冲（不删服务端历史） |
| `/copy` | 复制上一回合回复 |
| `/agent` | 如何换 Agent |
| `/exit` `/quit` | 退出 |

### 键位

| 键 | 作用 |
|----|------|
| ← → / Home End | 移动光标 / 行首行尾 |
| Alt+← Alt+→ | 按词移动 |
| Ctrl+A / Ctrl+E | 行首 / 行尾 |
| Ctrl+W / Alt+Backspace | 删除前一个词 |
| Ctrl+U / Ctrl+K | 删到行首 / 删到行尾 |
| Ctrl+J / Alt+Enter | 插入换行（多行输入） |
| 行尾 `\` 或未闭合 ``` | 自动续行 |
| ↑ ↓ | 翻输入历史（多行草稿内先移动光标） |
| Tab | 补全斜杠命令 |
| Esc | 关面板 → 清草稿 → 取消任务（逐级） |
| Ctrl+L | 清屏 |
| Ctrl+C | 有草稿清草稿；任务在跑取消任务；空闲连按两次退出 |
| Ctrl+D | 空草稿时退出 |

emoji / CJK 按整字符删除；粘贴多行文本原样进入草稿。

## 命令行选项

`mao-agent --help` 只列常用项，`mao-agent --help --all` 输出下表全部内容加退出码与 permissionLevel 矩阵。

**通用**

| 选项 | 说明 |
|------|------|
| `-p, --print [prompt]` | 打印模式：发一条消息，等任务终态后退出 |
| `--local` | 工具在本机工作区执行（executionMode=LOCAL） |
| `--agent <id\|name>` | 指定 Agent；缺省用 isDefault=true 的那个。列表按客户端口径拉取（`scope=client`），当前账号角色不可见的 Agent 解析不到 |
| `--model <id\|name>` | 指定模型（会持久修改会话模型），见「模型解析」 |
| `--workspace <path>` | CLOUD：服务端工作区路径；LOCAL：本机工作区（默认 cwd） |
| `--thinking` | 展开思考内容（默认折叠） |
| `--ascii` | 纯 ASCII 输出：直角边框 + 无 emoji/宽字符 |
| `--color` / `--no-color` | 强制启用 / 禁用颜色 |
| `-h, --help` / `--all` | 帮助；`--help --all` 输出完整帮助 |
| `-V, --version` | 版本号 |
| `--username` / `--password` | login 用（密码缺省隐藏输入） |
| `--check` / `--ref` / `--repo` / `--src-dir` | update 用 |

**会话**

| 选项 | 说明 |
|------|------|
| `--resume [sessionId]` | 恢复会话；省略 id 恢复最近更新的一个 |
| `--continue` | 恢复本地记录的「上次使用会话」 |
| `--permission-level <level>` | READ_ONLY\|READ_WRITE\|SMART\|PROXY\|FULL，写入会话；只影响 LOCAL 审批 |
| `--if-running <wait\|cancel\|fail>` | 目标会话仍在跑时的策略，默认 wait |
| `--on-question <ask\|fail>` | 遇到 `ask_user_questions`：TTY 默认 ask，打印/非 TTY 默认 fail |
| `--max-duration <sec>` | 自己这次执行的墙钟上限；等占用方时超时只结束本地等待，不 cancel 对方；超时发 cancel 并以 124 退出 |
| `--cloud-project <key>` | 复用已存在的服务端项目目录（仅 CLOUD） |
| `--git-clone <url>` / `--git-branch` | 建会话时克隆仓库到服务端工作区（仅 CLOUD） |
| `--no-queue` | 执行中禁止预输入下一条 |

**输出与诊断**

| 选项 | 说明 |
|------|------|
| `--output-format <text\|json\|stream-json>` | 输出格式，默认 text |
| `--verbose-tools` | 交互模式展开工具输出 |
| `--include-tool-io` | json 输出带上 `toolCalls[].arguments` / `result` |
| `--stream-partial-output` | 配合 stream-json 逐 delta 输出 |
| `--replay-full` | resume 时完整打印历史消息（默认只摘要最后 3 轮） |
| `--debug` | WS 收发帧与 REST 摘要打到 stderr（已脱敏） |
| `--trace-file <path>` | 完整事件流落盘为 NDJSON |
| `--base-url <url>` | 站点地址（接受站点根 / `/api` / `/api/v1`）；未设置时登录会要求先设置 |
| `--token <jwt>` | 一次性覆盖本地 token（更推荐 `MAO_TOKEN`） |
| `--timeout-ms <n>` | 单次 REST 请求超时，默认 30000 |

**LOCAL 模式**（非 `--local` 时使用会报错）

| 选项 | 说明 |
|------|------|
| `--yolo` / `-f, --force` | 自动放行服务端要求的审批（不豁免工作区信任与默认拒绝清单）；未开 `--strict-danger-check` 时连接上报「整体自动放行」 |
| `--approve-rule <tool:pattern>` | 放行匹配的工具，可重复。例：`--approve-rule 'shell:ls *'`。必须写成 `tool:pattern`；`*` / `**` / `?` 不跨越分号、管道、重定向、`$`、反引号等 shell 元字符，区分大小写；`*`、`*:*`、只写工具名、空 pattern 会被拒绝（退出码 4） |
| `--on-approval <ask\|fail\|remote>` | 需审批时：TTY 默认 ask，打印/非 TTY 默认 fail。`local --serve` 默认 remote。ask 要求 stdin 与 stdout 都是 TTY；remote 不看 TTY，等其他端投票 |
| `--strict-danger-check` | dangerReason 非空时即使 `--yolo` 也必须人工确认 |
| `--i-know-what-im-doing` | 豁免默认拒绝清单（`rm -rf /`、fork bomb、写 `~/.ssh` 等） |
| `--serve` | 仅 `mao-agent local --serve`：常驻执行端，不加入会话 |
| `--approval-timeout-ms <ms>` | 远端审批等待上限，默认 300000。`local --serve` 与 `--local --on-approval=remote` 都生效 |

## 本地文件

| 路径 | 内容 |
|------|------|
| `~/.mao/auth.json` | JWT（与 `mao` CLI 共用，0600） |
| `~/.mao/agent-cli/config.json` | 用户配置：baseUrl、默认 Agent/模型、`permissionLevel`、`outputFormat`、界面偏好、`trustedWorkspaces`（0600） |
| `~/.mao/agent-cli/history` | 输入历史，最近 200 条（0600） |
| `~/.mao/agent-cli/runtime/` | 每会话运行期文件（超 900KB 的工具结果、`userMessages/` 下 dump 出的用户消息原文等，0600），保留最近 20 个会话、7 天 |
| `<项目>/.mao/agent.json` | 项目级配置，向上找到 git 根为止 |

配置优先级：命令行 > 环境变量 > 项目配置 > 用户配置；站点地址无内置默认值，未配置时登录会要求先设置。旧版 `~/.mao-cli` / `~/.mao-user-cli` / `~/.mao-admin-cli` 下的 `auth.json` 首次使用时自动迁移到 `~/.mao/auth.json`。

## LOCAL 运行前提与边界

`--local` 才涉及以下内容；CLOUD 模式工具全在服务端执行，不受此节约束。

- **需要 bash**：shell 工具固定通过 bash 执行，启动时按 PATH → `/bin` → `/usr/bin` → `/usr/local/bin` → `/opt/homebrew/bin` 解析绝对路径，找不到即报错。容器镜像需自带可执行 bash。技能包解压为内置 Node 实现，**不需要 python3 或 unzip**
- **路径规则（与云端一致，宽松解析）**：`read_file` / `write_file` / `edit_file` 与 `glob_search` / `grep_search` 的搜索根都用相对路径按工作区解析、绝对路径直达任意位置；符号链接目标一律拒绝（`拒绝操作符号链接`），同路径并行写按绝对路径串行化
- **本地 shell 的 `workdir` 仍受边界约束**：必须落在已信任工作区或本会话 runtime 目录内，`../` 越界、边界外的绝对路径、指向外部的符号链接一律拒绝
- **同文件并行写串行化**：同一轮对同一路径的 `write_file` / `edit_file` 按绝对路径排队，避免后写者基于旧内容覆盖先写者
- **用户消息文件化（`dump_user_messages`）**：服务端调用该工具时委托本机写 `~/.mao/agent-cli/runtime/<sessionId>/userMessages/user-message-<消息id>.txt`（同名覆盖、按消息 id 幂等；落点固定在会话 runtime 内，无需审批），返回的绝对路径可直接用 `read_file` / `grep_search` 或 shell 读取
- **写回保留原文件行尾**：已有文件的 CRLF / BOM 会在 `write_file` / `edit_file` 时保留（云端工具同样如此）；新建文件按模型给出的 LF 写入
- **工作区以本地为权威**：交互式 `--local` 下，服务端下发的 workspace 只能等于本地启动工作区或位于其内部，否则该次工具调用直接失败。`local --serve` 以该次请求的会话 workspace 为根，不再用启动目录做机器级信任墙
- **文件管理写操作（2026-12-28）**：服务端文件管理页签 / 文件树发起的写请求经 `file_op_request` 委托到本机执行（workspace 相对路径 + realpath containment 限制在会话工作区内，无工具审批；上传由本机按服务端下发的一次性票据 URL 流式拉取后原子落位）；auth 帧声明 `file_op_write` 能力，旧版收到写请求会被服务端直接提示升级
- **远程 Git 管理（2026-12-30）**：LOCAL 会话的 Git 面板在浏览器 / 安卓 / 非执行端桌面可用，经 WS 委托绑定执行端设备执行（`git_*` op、`git_op` 能力位）；**mao-agent 执行端自 2026-12-30 起支持**：交互 `local` 与常驻 `local --serve` 的 auth 帧声明 `git_op` 并执行全部 `git_*` op（沿用设备本机 `git` 与凭证配置，设备需可用 `git`；推拉需本机已配置 credential helper / SSH，不注入 askpass）；旧版 `mao-agent` 仍不声明该能力，会得到「由终端 CLI 执行，暂不支持远程 Git 管理」文案，升级即可
- **shell 内注入会话凭据**：子进程环境 = 登录 shell 的 PATH + `TERM=dumb` / `PS1=''`，再叠加服务端随 `tool_execute` 帧下发的会话环境包——`MAO_TOKEN`（每条命令前现签的短效 shell JWT，2 小时）、`ECP_TOKEN`、`COMPANY_SSO_TOKEN`、`LARKSUITE_CLI_*`、`GIT_TOKEN_*` + `GIT_ASKPASS`（脚本落本机）、`MAO_BASE_URL`、`MAO_TASK_NAME`、`MAO_SESSION_ID` / `MAO_SESSION_WORKSPACE` 及三层环境变量，与 CLOUD / 桌面 Electron 同注入面。无环境包（旧后端 / 未派发）时退回纯本机环境，需自行 `mao login`（读 `~/.mao/auth.json`）
- **MCP**：本地 stdio 服务器启动前需过审批；子进程环境为白名单（PATH / HOME / LANG / LC_* / TERM / TMPDIR / TZ / USER / LOGNAME + Windows 若干 + 该 server 显式声明的 `env`）；stdio 传输为行分隔 JSON；单服务器连接超时 45s、工具调用 120s；超时或退出杀整个进程组
- **设备身份（0.0.439+）**：`mao-agent` 作为 LOCAL 执行端，首次运行时在本机生成 `deviceId`（UUID）并持久化到 `~/.mao/agent-cli/device.json`（可删，删除后视为新设备）；WS 握手首帧 auth 上报 `{ id, name(主机名), platform }`，`--local` 创建会话时绑定本机设备——任务创建后只能由该设备执行，不可改绑。历史无绑定的 LOCAL 会话在连接设备/唯一在线同平台设备时惰性认领。
- **技能同步**：技能包只能从当前 `baseUrl` 同源地址下载，跨源 `syncUrl` 会被拒绝；包内含 `../`、绝对路径或符号链接的条目会被拒绝
- **`AGENTS.md`** 注入系统提示时上限 100KB（与云端一致），超出截断
- 读取图片上限 5MB，终端版不做缩放，超限需先本地压缩或裁剪

## CLOUD / LOCAL 与 permissionLevel

| permissionLevel | LOCAL | CLOUD |
|-----------------|-------|-------|
| READ_ONLY | shell/write/edit/mcp 需审批 | **无影响** |
| READ_WRITE | shell/mcp 需审批 | **无影响** |
| SMART | mcp 恒审批；shell LLM 评估 | **无影响** |
| PROXY | shell/mcp 由审批 LLM 带上下文拍板 | **无影响** |
| FULL | 全部自动 | **无影响** |

CLOUD 无工具审批；只读排障请用工具集受限的 Agent。

LOCAL 审批链：工作区信任（含 `read_file` / `glob_search` / `grep_search`）→ 默认拒绝清单 → `--approve-rule` → 本次会话选过「总是允许」的**精确**工具+命令 → `--yolo`/`--force` → TTY 确认。`--yolo` 不能豁免工作区信任与默认拒绝（如 `rm -rf /`）。shell 的每次 exec / `write_stdin`、以及每个 MCP stdio 进程启动都各自过一遍这条链——复用已有 shell 会话不会沿用首次批准。`action:'await_async'` 只领取该会话已缓冲的输出、不向 bash 交付新文本，因此不触发审批。ask 需要 stdin 与 stdout 同为 TTY，否则按 `--on-approval=fail` 处理（退出码 4）。`remote` 不看 TTY，等其他端投票；常驻执行端默认就是这条，超时后拒绝且进程不退出。远端「总是允许」只放行这一次。

多端审批（0.0.459 起）：LOCAL 审批弹窗由服务端同步给同一用户的其它在线端（桌面 / Web / 其它终端），任意一端先处理都会生效。本终端按 y / n / a 只是投票（弹窗显示「已提交，等待服务端确认…」），服务端先到先得认领后广播结果：其它端先处理时本终端弹窗自动撤下并按该结果继续（不再重新提问）；本终端胜出则照常执行。5 秒未收到确认自动重发（最多 2 次），断线重连立即补发；旧版服务端不支持中转时本终端决定立即生效。

## 退出码

| 码 | 含义 |
|----|------|
| 0 | COMPLETED |
| 1 | 一般错误 |
| 2 | FAILED |
| 3 | CANCELLED |
| 4 | LOCAL 需审批未授权 |
| 5 | `ask_user_questions` 且 `--on-question=fail` |
| 124 | `--max-duration` 超时 |

accessToken 24h，refreshToken 7 天。交互终端里两者都失效，或本地还没有登录态时，会提示「未登录或登录已过期，请重新登录。」并直接询问用户名和密码（密码无回显）；登录成功后继续刚才的命令，密码错误最多再试 2 次。非交互场景（CI、管道、`local --serve` 放后台）以及 `--token` / `MAO_TOKEN` 不会询问，仍报错并提示执行 `mao-agent login`。长期 CI 需轮换 `MAO_TOKEN`。

## 与 mao-cli 的关系

| 场景 | 工具 |
|------|------|
| 发消息、跑 Agent 循环 | mao-agent |
| 登录、查会话列表、改模型、管用户 | mao (`mao-cli` Skill) |

云端 shell 中 `MAO_TOKEN` 注入对两者均适用（mao-agent 同样可读环境变量）。
