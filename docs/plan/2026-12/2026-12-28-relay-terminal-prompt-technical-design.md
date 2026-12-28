# 中继终端统一提示符技术方案

- 日期：2026-12-28（设计）
- 状态：已确认（设计稿，未实施；用户已确认支持范围、会话标签、目录显示与自定义提示符处理 4 项口径）
- 一句话：中继终端在执行端启动 shell 时注入与云端终端同口径的提示符，统一显示 `[会话 ID] 当前目录`，且 `cd` 后由 shell 自己实时刷新目录；不修改用户 dotfiles，不改后端协议、不改数据库。
- 关联方案：
  - [2026-11-18 本机中继终端](../2026-11/2026-11-18-local-terminal-remote-technical-design.md)
  - [2026-12-04 统一本地 Shell 环境包](../2026-12/2026-12-04-unified-local-shell-env-technical-design.md)
- 关联代码（撰写时已核实）：
  - 云端终端提示符：`backend-ts/src/harness/terminal/terminal-manager.ts`（`defaultPromptLine` :20-23、`DEFAULT_BASHRC` :32-38、`args: ['-i']` :238、`buildEnv` :442、`MAO_SESSION_ID` :451、`ensureDefaultRc` :570）
  - 中继 open 帧：`backend-ts/src/harness/terminal/local-terminal-relay.ts:244-255`（已携带 `cwd`、`sessionId` 与 `env`）
  - mao-agent 终端主机：`agent-cli/src/local/terminal-host.ts`（`detectShell` :95、`applySessionShellEnv` :180、`loadPtyFactory` :194-214、`handleOpen` :371-428）
  - 桌面 Electron 终端主机：`desktop/electron/terminalHost.cjs`（`detectShell` :112、`handleOpen` :360-425、`pty.spawn` :395）
  - 桌面主进程接线：`desktop/electron/main.cjs:160-167`（`terminalHost`）、`:301-334`（`buildShellEnv`，其中 `PS1: ''` 在 :308）
  - 共享运行库：`desktop/electron/localShell.cjs`；`agent-cli/vendor/localShell.cjs` 由 `agent-cli/package.json` 的 `sync:shell` 同步
  - 现有测试：`agent-cli/src/local/terminal-host.test.ts`、`desktop/electron/terminalHost.test.cjs`、`desktop/electron/localShell.test.cjs`

## 0. 结论与已确认决策

当前云端终端统一显示 `[2764] /root/.mao/workspaces/default #`（Bash `PS1` 模板），中继终端则把宿主 shell 的原生提示符原样透传，所以同一会话在不同设备上表现不一致。本方案只改两个「中继终端主机」的 spawn 准备逻辑，不改服务端、不改观看端、不改 PTY 数据链路。

以下关键口径已向用户确认：本期支持 Linux / macOS 的 Bash、Zsh、POSIX sh（dash）；提示符显示云端同款会话 ID；当前目录与云端口径一致（Bash `\w`、Zsh `%~`、sh `$PWD`）；执行端已有自定义 `PS1` / `PROMPT` 时一律覆盖为统一格式，只保留 alias / 函数 / 环境变量。

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 作用范围 | 所有**中继终端**主机：`agent-cli` 的 `TerminalHost` 与桌面 Electron 的 `terminalHost.cjs`。云端终端（`TerminalManager`）已有提示符，不改逻辑；桌面本机内嵌终端、Agent 工具 shell、mao-cli 命令不进本方案。 |
| D2 | 提示符口径 | 沿用云端终端格式：青色会话标签 `[${MAO_SESSION_ID:-session}]` + 空格 + 当前目录 + 空格 + `\$`（root 显示 `#`、普通用户显示 `$`）。没有 `MAO_SESSION_ID` 时回退 `session`，不显示任务标题。 |
| D3 | 目录动态刷新 | 不把初始 `cwd` 固化进提示符：Bash 用 `\w`、Zsh 用 `%~`、POSIX sh/dash 用 `$PWD`，由 shell 在每次渲染提示符时实时展开，`cd` / `pushd` 后自动更新，主机与后端无需同步。 |
| D4 | 注入方式 | 按 shell 类型使用**每终端临时启动配置**：Bash `--rcfile` + `-i`；Zsh 临时 `ZDOTDIR`（临时 `.zshrc` 内 `setopt prompt_subst`，并在加载用户配置前/后还原 `ZDOTDIR`）；sh/dash 临时 `ENV`（加载后还原 `ENV`）。绝不改写用户的 `~/.bashrc` / `~/.zshrc` / 环境文件；临时 rc 先加载用户原配置，再覆盖提示符变量。 |
| D5 | 支持的 shell | Linux / macOS 的 Bash、Zsh、POSIX sh（dash）。Fish、Windows PowerShell / cmd、未知 shell 暂不注入，保持现状（不阻塞终端打开）。 |
| D6 | 生命周期 | 每个终端单独建 `0700` 临时目录（`mao-term-*`），rc 文件 `0600`；在 PTY 退出、kill/close、replaced、桌面端登出 / 账号切换、shutdown、spawn 失败时 best-effort 清理；进程崩溃遗留由系统临时目录清理，不做启动全盘扫描。 |
| D7 | 失败降级 | 临时配置生成失败只记 warn 日志，按当前已有方式 spawn 原生 shell，终端照常打开；不得因为提示符注入失败上报 `SPAWN_FAILED`。 |
| D8 | 共享实现 | 纯逻辑（shell 分类、rc 生成、env/args 组装、清理）放 `desktop/electron/localShell.cjs`，通过现有 `sync:shell` 同步到 `agent-cli/vendor/localShell.cjs`，两个主机复用同一套模板，避免文案漂移。 |
| D9 | 不改的边界 | 不改后端 `TerminalManager` / `LocalTerminalRelay` / WebSocket 协议 / REST / DB / 观看端 xterm 面板；不改 `detectShell()` 的 shell 选择（不强行把 `/bin/sh` 改成 Bash）；不改 `desktop/electron/main.cjs` 的 `buildShellEnv` 中 `PS1: ''`（它服务其它 shell 场景，由中继主机在 spawn 前覆盖）。 |
| D10 | 发布与兼容 | 无需后端发布；桌面 Electron 与 `mao-agent` 各自升级即可生效。旧后端未下发 `env` 时仍能用 `[session] 当前目录`；旧版主机保持原提示符，不要求版本协商。 |

## 1. 背景与现状

### 1.1 现象

- 云端终端通过 `TerminalManager.ensureDefaultRc` 在虚拟 HOME 写入 `.bashrc`，`PS1` 为 `\[\e[36m\][${MAO_SESSION_ID:-session}]\[\e[0m\] \w \$ `，启动参数为 `bash -i`（`terminal-manager.ts:238`）。
- 中继终端由执行端主机直接 `spawn(detectShell(), [])` 启动（`agent-cli/src/local/terminal-host.ts:416`、`desktop/electron/terminalHost.cjs:395`），没有提示符注入，直接沿用本机 shell 配置。
- 实测某 ECS 执行端 `SHELL=/bin/sh`（Ubuntu 上指向 dash），`mao-agent` 终端主机回报 `opened.shell=/bin/sh`，显示只有 `#`，`pwd` 后换目录提示符不变。桌面 `buildShellEnv` 又显式设置 `PS1: ''`（`desktop/electron/main.cjs:308`），Bash 在空 `PS1` 环境下 `~/.bashrc` 首行 `[ -z "$PS1" ] && return` 会提前返回，进一步导致提示符缺失。

### 1.2 现有中继终端链路

1. 观看端创建中继终端 → `LocalTerminalRelay.create` 校验主机在线、组装会话 shell 环境包（含 `MAO_SESSION_ID`、`MAO_SESSION_WORKSPACE`、`MAO_TOKEN` 等）→ 向主机发 `open` 帧（`cwd`、`cols`、`rows`、可选 `env`）。
2. 主机 `handleOpen`：校验 `cwd` 存在与目录合法性 → 合并环境包 → `node-pty` spawn 原生 shell → 回 `opened`（携带实际 `shell` / `cwd`）→ 后续 `input` / `resize` / `kill` 透传。
3. 因此提示符改造只需发生在第 2 步的 spawn 准备阶段；`MAO_SESSION_ID` 已随 `env` 到达，初始目录 `cwd` 也已就绪。

## 2. 需求描述

### 2.1 要做的

| # | 内容 |
|---|---|
| P1 | 共享纯逻辑：按 shell 基名分类 Bash / Zsh / sh，生成临时启动文件与 spawn 参数/env，提供幂等清理。 |
| P2 | `agent-cli` 中继主机 `TerminalHost`：`handleOpen` 合并 env 后调用共享逻辑；`ptyFactory` 支持传 args；终端记录保存 prompt 清理句柄，所有删除路径清理。 |
| P3 | 桌面 `terminalHost.cjs`：同样接入共享逻辑；覆盖 `buildShellEnv` 带来的空 `PS1`；`killAllTerminals` / killed / onExit 清理临时目录。 |
| P4 | 支持三种提示符：Bash（`--rcfile` + `-i`）、Zsh（临时 `ZDOTDIR` + `prompt_subst`）、sh/dash（临时 `ENV`，用后还原）；输出视觉统一为 `[会话 ID] 当前目录 提示符`，`cd` 自动刷新。 |
| P5 | 失败降级与安全：rc 写失败（含部分写入失败自清理）退回原生 shell；临时文件权限收紧；不把任何 token / 凭据或可变路径内联进 rc 文件。 |
| P6 | 测试：共享逻辑单测、两个主机测试（spawn 参数 / env / 清理 / 失败降级 / `PS1:''` 基线）、`cd` 后目录实时变化的交互验证（Bash / dash；Zsh 有环境则手测）。 |
| P7 | 文档与 changelog：`skills/mao-cli/reference/mao-agent.md`、`skills/mao-cli/reference/desktop.md` 终端章节，新增 `changelog/unreleased/2026-12-28-relay-terminal-prompt.md`（桌面 Electron + 终端 CLI（mao-agent）两个小节）。 |

### 2.2 明确不做

- 不改云端终端提示符、后端权限、配额、终端回收、WS 观看协议与回放过滤。
- 不改 `detectShell()` 的选择规则，不把用户 `/bin/sh` 强行替换成 Bash。
- 不修改用户真实 HOME 下的任何 dotfiles；不改 `desktop/electron/main.cjs` 的 `buildShellEnv` 全局契约。
- 不覆盖桌面本机内嵌终端（IPC 终端）、Agent 非交互 shell、mao-cli 子进程的提示符。
- 不支持 Fish、Nushell、Windows PowerShell / cmd 的提示符统一（可后续单独立项）；不做提示符主题/用户自定义配置项。
- 不新增后端接口、不新增环境变量配置、不做版本协商字段、不新增数据库迁移。

## 3. 方案设计

### 3.1 提示符格式

统一遵循云端终端的可见格式：

```text
[2755] /root/.mao/workspaces/default #
```

- 会话标签：`[${MAO_SESSION_ID:-session}]`。环境包存在时由 shell 侧展开为数字会话 ID（与云端一致）；旧后端未下发时为 `[session]`。仅使用变量名，不把 ID 写死在 rc 内容里。
- 当前目录：Bash `\w`（HOME 缩写为 `~`）、Zsh `%~`、sh/dash `$PWD`（绝对路径，dash 不支持 `\w`）。均每次渲染提示符时实时展开，`cd` 后自动变化。
- 提示符尾：Bash `\$` / Zsh `%(!.#.$)`（root `#`、普通用户 `$`）；dash 在 rc 初始化时用 `id -u` 选择 `#` 或 `$`。
- 颜色：Bash / Zsh 沿用云端的青色会话标签 `\[\e[36m\]` / `%F{cyan}`；dash 不承诺 ANSI 颜色（避免不同 sh 对反斜杠转义解释不一致），只保证文字格式一致。
- 变量展开：Bash 与 sh/dash 的 `PS1` 默认在每次渲染时做参数展开；Zsh 的 `PROMPT` 默认**只展开 `%` 转义、不展开 `${...}`**，因此临时 `.zshrc` 必须在 source 用户配置之后、写 `PROMPT` 之前执行 `setopt prompt_subst`（只影响提示符展开，不改用户其它配置）。

对应模板：

| shell | 模板 |
|---|---|
| Bash | `PS1='\[\e[36m\][${MAO_SESSION_ID:-session}]\[\e[0m\] \w \$ '` |
| Zsh | `PROMPT='%F{cyan}[${MAO_SESSION_ID:-session}]%f %~ %(!.#.$) '`（临时 `.zshrc` 在设置 `PROMPT` 前先 `setopt prompt_subst`，否则 `${...}` 会原样显示） |
| sh / dash | `PS1='[${MAO_SESSION_ID:-session}] $PWD <#|$> '`（尾部按 `id -u` 生成） |

### 3.2 shell 分类与启动配置

共享函数按 `path.basename(shell)` 分类（`bash` / `zsh` / `sh` / `dash`，其余 unsupported）：

| shell | 启动方式 | 临时文件与保留用户配置 |
|---|---|---|
| Bash | 参数 `['--rcfile', rcPath, '-i']` | 临时 `rc`：先把 `PS1` 设为非空占位（兼容桌面 `PS1:''`，保证用户 `.bashrc` 的 `[ -z "$PS1" ] && return` 不提前返回）→ `[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"` → 最后写入统一 `PS1`。保留用户 alias / env / 函数。 |
| Zsh | 不传额外参数，env 注入 `ZDOTDIR=<tmpDir>`、`MAO_ORIG_ZDOTDIR=<原 ZDOTDIR 或空>` | 原配置目录先按 `MAO_ORIG_ZDOTDIR` 非空取它、否则取 `$HOME`。临时 `.zshenv`：临时把 `ZDOTDIR` 还原为原值（原本未设则 unset），source 原 `.zshenv`（若存在），记录用户脚本最终确定的 `ZDOTDIR`（有值则记为 `MAO_USER_ZDOTDIR`），再把 `ZDOTDIR` 钉回临时目录，确保后续读临时 `.zshrc`。临时 `.zshrc`：**先把 `ZDOTDIR` 还原为 `MAO_USER_ZDOTDIR`（未设则 unset）**，再 source 该目录下的原 `.zshrc`，最后 `setopt prompt_subst` + 写入统一 `PROMPT`。这样用户 `.zshrc` 中引用 `$ZDOTDIR` 的路径仍正确，子孙 zsh 也不会继承临时 `ZDOTDIR`（终端退出临时目录删除后不会失效）。非 login 交互 shell 本就不读 `.zprofile` / `.zlogin`，与现状一致。 |
| sh / dash | 不传额外参数（保持原 argv），env 注入 `ENV=<tmpEnvFile>`、`MAO_ORIG_ENV=<原 ENV 或空>` | 临时 ENV 脚本：有原 ENV 则先 `. "$MAO_ORIG_ENV"` → 计算 root/普通尾符 → 单引号延迟展开的 `PS1` 赋值 → **还原 `ENV` 为原值（原本未设则 unset）**，避免嵌套交互 sh 继承指向临时目录的 `ENV`。dash 每次渲染提示符时展开 `$PWD`，已实测 `cd /etc` 后自动变为 `[session] /etc #`。`sh` 若实为 Bash POSIX 模式（如旧 macOS `/bin/sh`），交互时同样读 `ENV`，无需另分支。 |
| 其它（fish / PowerShell / cmd / 未知） | 原参数、原 env | 不生成临时文件，不显示统一提示符，不报错。 |

实现要点：

- `prepareRelayShellPrompt(shell, env)` 接收**合并了会话环境包之后**的 env（保证不丢失 `MAO_SESSION_ID` 等），返回 `{ args, env, promptDir }`（不支持的 shell 返回原 `args` / `env` 与 `promptDir: null`）；调用方将 `promptDir` 与终端记录一起保存。
- `cleanupRelayShellPrompt(promptDir)` 使用 `fs.rmSync(dir, { recursive: true, force: true })`，对 `null` / 重复调用安全。
- 临时目录用 `fs.mkdtempSync(path.join(os.tmpdir(), 'mao-term-'))` 创建（系统默认 0700，再显式 `chmodSync(0o700)`），rc 文件 `chmodSync(0o600)`（写入时带 `mode: 0o600`，之后显式 chmod 兜底）。
- 错误路径：`prepare` 自身任何异常（含已建目录、只写了一半文件）在抛错前先自清理临时目录，再由主机捕获并记录 `debug` / `warn`，退回 `{ args: 原 args, env: 原 env }` 继续 spawn，**不阻断终端创建**；清理失败同样只记录、不覆盖退出码。
- 临时文件内容只包含静态模板与变量引用（`$HOME`、`$MAO_ORIG_ZDOTDIR`、`$MAO_USER_ZDOTDIR`、`$MAO_ORIG_ENV` 等），不在 rc 文本里内联 `HOME` / `ZDOTDIR` / `ENV` 等可变路径值（需要写临时文件自身路径时用现有 `shellSingleQuote` 转义）；严禁写入 `MAO_TOKEN`、`GIT_TOKEN_*` 等凭据；会话环境仍只通过 spawn env 传递。
- 还原类变量（`MAO_ORIG_ZDOTDIR` / `MAO_USER_ZDOTDIR` / `MAO_ORIG_ENV`）仅用于启动脚本，不含凭据；保留在终端 env 内不影响功能，文档不承诺其稳定性。

### 3.3 两个主机的接入点

**mao-agent（`agent-cli/src/local/terminal-host.ts`）**

1. `TerminalHost.handleOpen`（:371）在 `applySessionShellEnv(frame.env, env)` 之后、`loadPtyFactory()` 之前调用 `prepareRelayShellPrompt(shell, env)`。
2. `PtyFactory` 签名从 `(shell, cols, rows, cwd, env)` 扩展为 `(shell, cols, rows, cwd, env, args)`，生产实现 `required.spawn(shell, args, { ..., cwd, env })`；测试 `FakePty` 同步记录 args。
3. `terminals` 记录值增加 `promptDir?: string`；`pty.onExit`、`handleControl` 的 kill 分支、`killAllTerminals`（replaced / shutdown）统一调用清理；spawn 抛错时清理刚生成的临时目录。
4. `opened` 帧仍回报实际 `shell` 与 `cwd`，协议不变。

**桌面 Electron（`desktop/electron/terminalHost.cjs`）**

1. `handleOpen`（:360）在 `env = { ...baseEnv, ...sessionEnv, ... }` 组装完成后调用共享 helper；随后 `pty.spawn(shell, args, { name, cols, rows, cwd, env })`。
2. 终端记录与 `terminals` 删除点（onExit / handleTerminalControl kill / killAllTerminals / account switch / logout / shutdown）补齐清理；`promptDir` 变量声明在 try 外层，spawn 抛错或后续建记录失败时先清理再回 `open_failed`（不让提示符准备失败升级为 `SPAWN_FAILED`）。
3. 不修改 `main.cjs` 的 `buildShellEnv`；Bash rc 内先设非空占位 `PS1`，抵消 `baseEnv.PS1 === ''`；sh 的临时 ENV 会直接覆盖为空基线的 `PS1`；Zsh 临时 `.zshrc` 内 `setopt prompt_subst` 并用 `MAO_USER_ZDOTDIR` 还原 `ZDOTDIR`。

### 3.4 生命周期与清理时机

| 时机 | 行为 |
|---|---|
| `open` 成功 | 临时目录/文件随终端记录保存，直到终端结束 |
| PTY 自行退出（用户 `exit` / 进程被杀） | `onExit` 先清理，再发送 `exit` 帧 |
| 观看端关闭标签（`kill`） | 杀死 PTY 并清理 |
| 同机主机替换 / 重连对账 `HOST_LOST` | 既有 `killAllTerminals` / kill 链路一并清理 |
| 桌面端登出 / 账号切换 / 主机 `shutdown` | 现有杀全部终端路径覆盖清理 |
| `open` 校验失败（`CWD_MISSING`）或 spawn 失败 | 未生成或当场清理；按现有 `open_failed` 返回 |
| 进程崩溃 | 临时文件留在系统 tmp，依赖 OS 清理；不做启动扫描（不扩大范围） |

### 3.5 与现有环境包的关系

- `MAO_SESSION_ID` 由服务端 `SessionShellEnvBuilder` 放进 `env`，`LocalTerminalRelay` 随 `open` 帧下发；两个主机的 `applySessionShellEnv` / `mergeEnv` 在生成提示符前完成合并。
- 如果旧后端没有下发 `env`：`${MAO_SESSION_ID:-session}` 回退到 `[session]`，目录仍能显示，终端功能不受影响。
- 如果用户配置了三级环境变量里的 `PS1` 或 `PROMPT`：提示符注入在 spawn 阶段覆盖，保证统一格式；其它自定义变量保持不变。这是本次需求的预期行为，写入文档说明。

### 3.6 测试与验证

单元 / 集成（不依赖真实 `node-pty` 的既有 fake 为基础）：

- `localShell.test.cjs`：Bash/Zsh/sh 三类 rc 内容、args、env 合并与权限；Zsh 临时 `.zshrc` 在写 `PROMPT` 前包含 `setopt prompt_subst` 且在加载用户 `.zshrc` 前已还原 `ZDOTDIR`（临时 `.zshenv` 负责记录用户最终 `ZDOTDIR` 并钉回临时目录）；sh 临时 ENV 加载后还原 `ENV`；rc 中不内联 HOME/TMP 路径、不包含 `MAO_TOKEN` 等 token；重复清理幂等；不支持的 shell 返回原样。
- `terminal-host.test.ts`（agent-cli）：`open` 后断言 spawn args（Bash 含 `--rcfile`）、env（sh 含 `ENV`、Zsh 含临时 `ZDOTDIR` 与 `MAO_ORIG_ZDOTDIR`）、`opened` 成功；PTY 退出 / kill / replaced / shutdown 后临时目录已删除；`prepare` 失败仍 spawn 原 shell 且回 `opened`；`FakePty` 断言 `cd` 不涉及主机额外帧（目录由 shell 展开）。
- `terminalHost.test.cjs`（desktop）：同一组断言，并特别覆盖 `baseEnv.PS1 === ''` 场景下 rc 仍会加载用户 `.bashrc` 并最终写入统一提示符；清理路径覆盖 onExit / killAllTerminals / onLoggedOut。
- 真实 PTY 冒烟（有环境时手测，或测试内按平台探测可用 shell）：
  - 本机 ECS `/bin/sh`（dash）：初始 `[2755] /root/.mao/workspaces/default #`，执行 `cd /etc` 后变为 `[2755] /etc #`。
  - Linux Bash：`cd` 后 `\w` 更新，alias 仍保留；macOS Zsh：`cd` 后 `%~` 更新，原有 `.zshrc` 仍加载，提示符显示实际会话 ID（不是字面 `${MAO_SESSION_ID...}`），启动一个子 `zsh` 看到的 `ZDOTDIR` 仍是用户原值（或未设），不是临时目录。
  - CI 无 zsh 时以上 Zsh 行为靠静态断言覆盖，发布前 macOS 手测兜底。
  - 桌面 Electron 中继主机与 mao-agent 主机各开一次；确认 `open_failed` 行为与现有测试不回归。

## 4. 改动清单

| 文件 | 预估改动 |
|---|---|
| `desktop/electron/localShell.cjs` | 新增共享提示符准备 / 清理函数与常量；导出供测试与 agent-cli vendor 使用 |
| `agent-cli/vendor/localShell.cjs` | 运行 `npm run sync:shell` 同步，不手改 |
| `agent-cli/src/local/terminal-host.ts` | `PtyFactory` 增加 args；`handleOpen` 接入；记录/清理 `promptDir`；所有删除路径清理 |
| `desktop/electron/terminalHost.cjs` | `handleOpen` 接入；spawn args；记录/清理 `promptDir`；删除路径清理 |
| `agent-cli/src/local/terminal-host.test.ts` | fake pty 支持 args；新增提示符、清理、失败降级用例（含 Zsh 配置静态断言） |
| `desktop/electron/terminalHost.test.cjs` | 新增同样用例与 `PS1:''` 基线用例 |
| `desktop/electron/localShell.test.cjs` | 新增共享逻辑单测（含 Zsh `prompt_subst` / `ZDOTDIR` 还原、ENV 还原、路径不内联、凭据不落盘） |
| `skills/mao-cli/reference/mao-agent.md` | 中继终端说明补充统一提示符、支持 shell 与降级行为 |
| `skills/mao-cli/reference/desktop.md` | 「终端」章节中继终端段落同步提示符口径 |
| `changelog/unreleased/2026-12-28-relay-terminal-prompt.md` | 桌面 Electron + 终端 CLI（mao-agent）小节 |

不涉及：`backend-ts/`、`desktop/src/`、`shared/`、`admin/`、`android/`、数据库迁移、权限码。

## 5. 风险与限制

| 风险 | 影响 | 缓解 |
|---|---|---|
| Zsh `ZDOTDIR` 临时接管副作用 | 用户 `.zshenv` / `.zshrc` 加载顺序变化、`$ZDOTDIR` 引用路径、子孙 zsh 行为可能变化；`PROMPT` 无 `prompt_subst` 时 `${...}` 原样显示 | 临时 `.zshenv` 按原目录 source 用户 `.zshenv` 并记录其最终 `ZDOTDIR`；临时 `.zshrc` 先还原 `ZDOTDIR` 再 source 用户 `.zshrc`，最后 `setopt prompt_subst` 再写 `PROMPT`；CI 无 zsh 时用静态断言 + macOS 手测兜底 |
| Zsh 补全缓存（`.zcompdump`） | 每次新终端临时 `ZDOTDIR` 会让 compinit 在临时目录重新生成补全缓存，首次补全略慢 | 不影响功能，属预期开销；临时目录随终端退出清理，不扩大范围优化 |
| 子孙交互 sh 继承临时 `ENV` | 父终端退出临时目录被删后，新开的交互 sh 仍指向已删 ENV 文件 | 临时 ENV 脚本末尾还原 `ENV` 为原值（未设则 unset） |
| 桌面 `baseEnv.PS1=''` | Bash 的 `.bashrc` 首行提前 return，用户 alias 丢失、提示符缺失 | rc 在 source 前先给非空占位 `PS1`；专门加回归用例 |
| 覆盖用户自定义 `PS1` | 常在提示符里放 git 状态的用户会看不到原样式 | 需求即统一格式；只覆盖提示符变量，保留 alias / env / 函数；文档明确说明 |
| 临时文件残留 | 进程崩溃或强杀时 `/tmp/mao-term-*` 残留 | 0700 权限、常规退出全覆盖清理；依赖系统 tmp 清理，不做启动扫描 |
| Fish / PowerShell / Windows | 这些 shell 不显示统一前缀 | 明确列入非目标，保持现状；后续可单独立项 |
| sh / dash 颜色差异 | dash 与 Bash 视觉不完全一致 | 只统一文字结构 `[会话] 目录 尾符`；颜色非验收条件 |
| 旧版本主机 / 旧后端 | 旧设备仍显示原提示符，旧后端缺 `MAO_SESSION_ID` | 旧后端回退 `[session]` 仍可读；不引入协议兼容负担，升级对应端即生效 |
| 进程内存活旧终端 | 升级后已打开的终端仍用旧 shell 启动配置 | 关闭旧标签、重新新建终端即可；文档说明 |

## 6. 验收标准

1. 在 `mao-agent` 与桌面 Electron 两种中继主机上，新建中继终端显示 `[会话 ID] 当前目录`（无会话 ID 时为 `[session]`），与云端终端格式一致；root / 普通用户尾符正确；Zsh 显示实际会话 ID 而非字面 `${MAO_SESSION_ID:-session}`。
2. Bash、Zsh、sh/dash 下执行 `cd /tmp` 等切换后，提示符中的当前目录实时更新，无需重开终端或刷新页面。
3. 用户原 `.bashrc` / `.zshrc` / `ENV` 中的 alias 与自定义环境变量仍生效，用户 dotfiles 未被修改；Zsh 子孙进程拿到的 `ZDOTDIR`、sh 子进程拿到的 `ENV` 不指向临时目录。
4. 临时 rc 在正常退出、关闭标签、替换、登出、shutdown 后被删除；生成失败时终端仍能打开且不出现 `SPAWN_FAILED`。
5. 现有中继终端测试、终端主机构建（`agent-cli` `npm run build && npm test`、桌面 Electron 测试）通过；后端无改动、无需发布后端即可生效。
