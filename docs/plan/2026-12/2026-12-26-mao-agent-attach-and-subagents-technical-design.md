# mao-agent 交互式终端补齐（附件输入与子代理可见）技术方案

- 日期：2026-12-26（设计）
- 状态：已实施（2026-12-26 在 `feat/mao-agent-attach-and-subagents` 分支实施并自测通过：agent-cli `npm run build` / `npm run typecheck` / `npm test` 全绿 875 用例；实现与本文档的偏差：`SubagentVO.createdAt` 允许 null、`uploadAttachments` 放在 `attachments.ts` 而非独立文件、`formatSubagentTable` 用空格对齐而非固定列宽、`formatSize`/`splitAttachArgs` 等便利函数按需取用）
- 评审修订：2026-12-26（结论：可行。修正 12 处、补充 7 处，逐条见 §9；正文改动处以「（评审修正）」「（评审补充）」标注）
- 评审基线：`574ecdfc`（评审期间 `main` 有新提交，后端行号已按该提交复核；`agent-cli/` 行号自 `ca79c35f` 起未变）
- 关联提案：[docs/proposals/2026-12/2026-12-26-mao-agent-attach-and-subagents.md](../../proposals/2026-12/2026-12-26-mao-agent-attach-and-subagents.md)
- 关联代码：
  - `agent-cli/src/repl/repl.ts`（`ReplOptions` :11-33、`runOne` :97-111、`drainQueuedPrompts` :117-131、`handleSubmit` :133-151、`handleSlash` :211-408、命令分词 :223-224、`/resume` :328-387）
  - `agent-cli/src/session/session-runner.ts`（`runPrompt` :142-191、忙等重发 :167-186、`sendMessage` :393-404、事件过滤 :457、子代理事件映射 :674-687）
  - `agent-cli/src/rest/rest-client.ts`（方法 :55-109、`request` :111-219）
  - `agent-cli/src/commands/chat.ts`（`MultiRenderer` :41-52、`localMode` :108、`setOnReconnect` :222、渲染链 :262、`-p` 分支 :276-290、`ensureSession` :299-311、`switchSession` :327-397、`runRepl` 调用 :399-439）
  - `agent-cli/src/tui/ink-renderer.ts`（`noteUser` :333-335、`subagent_session_created` 提示 :443-445、`startRound` :461-474、`finish` :476-528、`clearTransient` :530-534、`resetSessionMetrics` :761-767、`footerMeta` :888-896）、`src/tui/types.ts:30-36`、`src/tui/widgets.tsx:99-115`
  - `agent-cli/src/tui/input-controller.ts`（`submit` :327-350，空输入不回调 :341-346）
  - `agent-cli/src/ui/slash-complete.ts`（`SLASH_ITEMS` :11-27、`slashPalette` :86-133）、`src/ui/relative-time.ts:5`
  - `agent-cli/src/ws/event-types.ts:35-40`、`src/ws/event-filter.ts:29-31`、`src/ws/ws-client.ts`（多 handler 的 `on` :141-148）、`src/render/types.ts:29-32/:69-73`
  - `agent-cli/src/local/sandbox.ts`（`resolvePathLenient` :73-80、`assertNotSymlink` :88-98）
  - 只读参照：`desktop/src/utils/chatFileUpload.ts:21-60`、`desktop/src/utils/chatLocalAttach.ts:19-21`、`backend-ts/src/file/file.routes.ts:201-224/:1223-1251`、`backend-ts/src/file/file.service.ts:115-148`、`backend-ts/src/create-app.ts:313/:327`、`backend-ts/src/session/session.routes.ts:929-951`

## 0. 结论与拟定决策

给 mao-agent 的交互式 REPL 补两条命令：`/attach` 把本机文件登记为待发附件，随下一条消息发出（CLOUD 走桌面端同一条 `upload-incoming` 链路并以 `@{绝对路径}@` 引用，LOCAL 直接引用本机绝对路径）；`/subagents` 列出当前会话的子代理，并在有子代理运行时于状态行显示数量、状态变化时打一行提示。WS 协议、后端、桌面端一律不改。

以下为本方案的拟定取值，均已按代码复核：

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | `/attach` 语义 | `/attach <路径…>` 只**登记**（当场校验文件存在且是普通文件，不合法逐个报错）；附件随**下一条实际发出的消息**走，包括排队中的消息。无参数列出；`/attach clear` 清空；`/attach rm <序号>` 移除。`/resume` 切换会话成功后清空并提示；进程退出即清空。不做通配符展开（`*.png` 按字面处理）；文件名恰为 `clear` 时写 `./clear`。（后两句为评审补充） |
| D2 | 上传时机与位置 | 在 REPL 的 `runOne` 里、`ensureSession` 之后、`runPrompt` 之前上传并拼接。**`SessionRunner` / `sendMessage` 零改动**，`images: []` 维持现状。首条消息之前只登记不上传，天然兼容「延迟到第一条消息才建会话」。 |
| D3 | 路径处理 | `~/a.png` 展开、相对路径按当前目录解析；拖入终端带来的引号与转义由分词器处理；Windows 路径里的反斜杠不被当成转义；最终取 `fs.realpath`。`/attach` 的参数取**原始串**，不经过 `handleSlash` 的空白折叠（评审修正）。Git Bash / MSYS2 拖入的 `/c/…` 在 `win32` 且带 `MSYSTEM` 环境变量时转成 `C:\…`（评审补充）。 |
| D4 | 接线方式 | `ReplOptions` 新增三个可选成员（`attachments`、`prepareAttachments`、`listSubagents`），`handleSlash` 签名不变；上传、LOCAL 判定与子代理 WS 监听都在 `chat.ts` 注入（它已有 `rest`、`ws` 与 `localMode`）。子代理监听用 `ws.on()` 单独挂一个只读 handler，不加 Renderer（评审修正）。 |
| D5 | REST 客户端 | `request` 增加 `rawBody` / `timeoutMs` 两个选项；新增 `uploadIncomingFile`、`getUploadConfig`（评审补充）、`listSubagents`。非幂等 POST 维持「不自动重试」，401 刷新链路照常复用。 |
| D6 | LOCAL | 不上传（服务端对 LOCAL 会话直接拒绝上传），引用 `realpath` 后的本机绝对路径。CLI **不**像桌面那样拷贝到 `~/.mao/attachments/`（提案待决策点 1，取「不拷贝」）。 |
| D7 | 失败隔离 | 逐文件串行；单个失败只打一行原因，不阻断其余与发送。发送前出错（建会话失败、上传整体抛错、会话忙、WS 发送失败（评审修正））时附件放回待发列表；消息已送达服务端后的任何终态都不回填。 |
| D8 | 图片 | v1 一律按文件引用处理，不走 `images[]`（提案待决策点 2，列为后续项）。前提是模型支持视觉，见 §4.1 末（评审补充）。 |
| D9 | 子代理 | `/subagents` 一次性拉取并打印表格。状态行「子代理 N 运行中」与「已完成 / 失败 / 已取消」提示由 **WS 事件即时触发刷新**；REST 轮询只作兜底（有运行中子代理时 5 秒一次，定时轮询最长 30 分钟，到点后 WS 触发的刷新不受限）（评审修正）。 |
| D10 | 不动的东西 | WS 协议、后端端点、桌面端、打印模式 `-p`、`local --serve` 全部不变；没有待发附件时发出的帧与现状逐字节一致。 |
| D11 | 空正文 | **不做**「只有附件、正文为空」的发送（评审修正，原为放行）。`InputController.submit()` 对空输入直接返回（`input-controller.ts:341-346`），`onSubmit` 根本不会被调用，REPL 层的放行是死代码；要支持必须改 `input-controller.ts`，提案也没有这项。`handleSubmit`、`InputController` 均不改。 |

**与提案的差异**（以本方案为准）：

1. **附件状态放在 REPL 层，不进 `session-runner`**。提案写「`session-runner` 增加 `pendingAttachments`，`sendMessage` 前解析拼接」。`runPrompt` 内部有「会话忙 → 等待 → 重发」的循环（:167-186），每次都会调用 `sendMessage`；把上传挂在那里要么重复上传，要么再引入一次性标记。放在 `runOne` 里只上传一次，循环重发用的是同一份已拼好的正文。
2. **不做「只有附件、正文为空」的发送**（评审修正）。理由见 D11；空输入的行为与现状完全一致。
3. **子代理刷新不因主会话回合结束而停止**。提案写「主会话进入终态或切换会话即停止刷新」。后台子代理可以在主代理本轮结束之后继续运行，按提案的写法会刚好在需要它的时候停掉。改为：没有运行中的子代理就停定时轮询；切换会话、退出进程立即停。
4. **刷新由 WS 事件触发，轮询只兜底**（评审修正）。提案与原设计都只靠 `subagent_session_created` 启动轮询，漏了「主回合已结束后 `resume` 进来」「追问」「断线期间错过事件」三种情况；而后端本来就会把子代理的状态变化推给该用户的全部连接（见 §1.1）。
5. **`/subagents` 不显示已结束子代理的耗时**。接口只返回 `createdAt`，没有结束时间；而且 `createdAt` 是子会话的创建时间，追问复用同一子会话，所以列为「N 分钟前创建」而不是「开始」（评审修正）。
6. **触发不改 `ink-renderer` 的事件分发，也不加 Renderer**（评审修正）。原拟在渲染链上加一个 `SubagentNotifier`，但它只能看到 runner 映射后的事件，看不到追问；改为 `chat.ts` 用 `ws.on()` 直接监听原始帧。

## 1. 需求背景

### 1.1 现状

| 能力 | 现状 | 证据 |
|---|---|---|
| 消息发送 | `send_message` 帧的 `images` 恒为 `[]`，正文原样透传 | `session-runner.ts:393-404` |
| 附件 / 上传 | `agent-cli/src` 无上传、附件、multipart 代码 | 搜索 `upload\|attachment\|/files/\|multipart\|FormData` 零命中 |
| 斜杠命令 | 15 条，无附件、无子代理 | `slash-complete.ts:11-27` |
| 输入提交 | `InputController.submit()` 先 `trim()`，空输入直接返回，不触发 `onSubmit` | `input-controller.ts:341-346` |
| 子代理 / 边路任务 | 创建时各打一行「本 CLI 不 attach」；无列表、无状态变化提示 | `ink-renderer.ts:440-445`；CLI 事件只带 `childSessionId` / `title`（`render/types.ts:30-31`、`session-runner.ts:674-687`） |
| 状态行 | Agent · 模型 · 模式 · 上下文占用 · Todo | `ink-renderer.ts:888-896`、`widgets.tsx:99-115`、`tui/types.ts:30-36` |
| 桌面：CLOUD 文件附件 | `POST /v1/files/upload-incoming`（multipart `file` + `sessionId`）→ `absolutePath` → 正文追加 `@{absolutePath}@`；**发送时、`ensureSession` 之后**执行；单文件失败只提示不阻断 | `chatFileUpload.ts:21-60`、`chatLocalAttach.ts:20-21`（注释写明时机） |
| 桌面：LOCAL 文件附件 | 拷贝到 `~/.mao/attachments/<host>/<sessionId>/` 后以绝对路径引用 | `chatLocalAttach.ts:19-21` |
| 后端上传约束 | LOCAL 会话拒绝（「本地模式不支持服务端文件上传」）；multipart 上限 `max(1024, maxSizeMb)` MB；**先把文件完整读进内存再做大小校验**，默认上限 1024MB | `file.routes.ts:211-213/:1235`、`file.service.ts:139-148`、`create-app.ts:313/:327`、`settings.service.ts:232` |
| 文件引用的 Agent 侧语义 | 服务端不解析 `@{…}@`，靠系统提示让 Agent 用文件工具按绝对路径读。CLOUD 有「用户上传的文件」说明段，LOCAL 没有；两端 `read_file` 按扩展名识别图片并以视觉输入返回，非视觉模型得到明确错误 | `prompt-engine.ts:820-834`、`read-file-tool.ts:64/:100-133`、`tool-image-result-processor.ts`、`local/tools/files.ts` |
| 子代理列表 | `GET /v1/sessions/:id/subagents` → `{ id, title, phase, createdAt, agentType, taskDescription }`，含边路任务下的子代理，按创建时间倒序；`phase` 在会话相位为空或 `IDLE` 时回退为执行台账状态 | `session.routes.ts:929-951`、`session.service.ts:789-840` |
| 子代理 WS 事件 | 三类事件都按 userId 广播到该用户的**全部连接**：`subagent_session_created`（只在 spawn 时发）、`subagent_followup_created`（追问）、子会话自己的 `session_status`（带 `sessionType: 'SUBAGENT'`，启动 / 审批 / 终态都发）。CLI 的 runner 在 `acceptEvent` 按 sessionId 把子会话事件滤掉了，追问事件在 `routeStream` 落到 default | `subagent-visibility-service.ts:60/:87/:166`、`background-subagent-manager.ts:121/:146`、`task-terminal.service.ts:164-181`、`streaming-ws-registry.ts:509-511`、`session-runner.ts:457/:674-687` |
| CLI REST 客户端 | 仅登录 / Agent / 模型 / 会话 / 消息 / 云项目；只支持 JSON body；默认 30 秒超时，非幂等方法不自动重试 | `rest-client.ts:55-109`、`:130`、`:135`、`:146-153`、`:201-207` |
| 运行环境 | Node ≥ 20，依赖仅 `ink` / `react` / `ws` | `agent-cli/package.json` |
| 测试 | vitest，`test/**/*.spec.ts`，node 环境；REPL 用例直接调 `handleSlash` 并以假 runner / renderer 构造 `ReplOptions`，或用假 runner 驱动 `runRepl` | `agent-cli/vitest.config.ts`、`test/repl-slash.spec.ts:1-60`、`test/repl-queue-drain.bugcheck.spec.ts:57-110` |

### 1.2 为什么是现在

mao-agent 是 README 列出的一等客户端，但交互式 REPL 停在纯文本：终端里没法把一张报错截图、一份 Excel 交给 Agent，CLOUD 模式下连本地文件都引用不了。子代理跑完没有任何提示，要等主代理的下一段正文才知道结果。桌面端的两条链路和后端的两个接口都是现成的，终端侧只是没有接。

## 2. 需求描述

### 2.1 要做的

| # | 内容 |
|---|---|
| P1 | `session/attachments.ts`：分词器、路径规范化（含 MSYS 转换）、待发附件容器、正文拼接、CLOUD 上传编排（含大小预检） |
| P2 | `/attach` 及其子命令；`/help` 与命令面板同步 |
| P3 | `runOne` 接入上传与拼接；发送前失败的回填与回合收尾 |
| P4 | `RestClient`：`rawBody` / `timeoutMs`、`uploadIncomingFile`、`getUploadConfig`、`listSubagents` |
| P5 | `chat.ts` 注入：CLOUD 上传 / LOCAL 引用、子代理列表、WS 监听与刷新器 |
| P6 | `/subagents`、子代理状态刷新（WS 触发 + 轮询兜底）与状态变化提示；状态行「附件 N」「子代理 N 运行中」 |
| P7 | 测试、文档、变更碎片 |

### 2.2 明确不做

- 不做「只有附件、正文为空」的发送（D11）；`handleSubmit` 与 `InputController` 不改。
- 不做通配符展开；不做上传进度条与上传取消。上传期间两次 Ctrl+C 会退出进程（`main.ts:199-200` 拿到返回值立即 `process.exit`），已传完的文件留在会话 incoming 目录成为孤儿，随会话清理。
- 不做图片标注 / 裁剪、剪贴板截图粘贴。
- 不做子代理 / 边路任务的 attach、切换与详情流；`/resume` 仍只列主会话。子代理进入等待审批时 CLI 不弹窗、不出提示（归为「运行中」）。
- 不做编辑重发、Fork、引用溯源；文件变更维持现有摘要口径。
- 不改 WS 协议、后端、桌面端；不新增端点。
- 非交互模式不变：`-p` / CI / `local --serve` 不提供 `--attach` 之类参数。
- 图片 v1 不走 `images[]`；对象存储直传模式不在本期范围。
- CLI 不设独立的文件大小阈值，沿用服务端 `upload-incoming` 的校验与错误文案。
- 不对 LOCAL 附件做拷贝或快照（见 D6）。
- 不在本地持久化待发附件（只在进程内存里）。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| CLOUD：`/attach ./a.png ~/Desktop/b.xlsx` 后输入「看看这两个文件」 | 回显用户原文；提示「已附加 2 个文件：a.png、b.xlsx」；服务端收到正文 = 原文 + 换行 + `@{absA}@ @{absB}@`；Agent 能读到两个文件 |
| 首条消息前 `/attach` | 只登记，不建会话、不上传；第一条消息发出时完成上传 |
| 任务执行中 `/attach` 后再输入消息 | 消息进入队列，轮到它时随它一起上传并发出 |
| 路径带空格（拖入终端） | `"/path/with space/a.png"`、`/path/with\ space/a.png`、`"C:\Users\me\My Documents\a.png"` 均能登记；不带引号的含空格路径无法与多个路径区分，会被拆开（评审修正） |
| 路径含连续空格或 Tab | 原样登记（评审修正） |
| Git Bash（Windows）拖入 `/c/Users/me/a.png` | 按 `C:\Users\me\a.png` 登记；不带 `MSYSTEM` 的环境里 `/c/…` 不转换（评审补充） |
| 文件不存在 / 是目录 | 当时报「未登记 xxx：文件不存在或不是普通文件」，其余路径照常登记 |
| 超过服务端上限的文件 | 不发起上传，打「未加入 a.zip：文件大小超过限制: 1024MB」；取不到上传配置时照常上传、由服务端拒绝（评审补充） |
| 单个文件上传失败（网络） | 打一行「未加入 a.zip：<服务端原因>」，消息仍带其余附件发出 |
| 有待发附件、输入框为空时按回车 | 与现状一致：不提交、不发送，状态行显示「附件 N」（评审修正） |
| 建会话失败 / 会话忙 / WS 发送失败导致本轮未发出 | 附件回到待发列表，状态行数量恢复，状态行不再转圈（评审修正） |
| 消息已送达之后的 `FAILED` / `CANCELLED` | 附件不回填（评审修正） |
| `/attach`、`/attach rm 2`、`/attach clear` | 列表、移除、清空各自有回显；序号越界有提示 |
| `/resume` 切换到另一会话 | 待发附件清空并提示「待发附件已清空（切换会话）」 |
| LOCAL：`/attach ./a.png` 后发送 | 不发任何 HTTP 上传（含 `/v1/upload/config`）；正文引用 `a.png` 的绝对真实路径；Agent 可读，口径与桌面端 LOCAL 附件相同 |
| LOCAL 会话上直接调上传接口 | 仍被服务端拒绝（现状不变） |
| `/subagents` | 打印序号 / 标题 / 角色 / 状态 / 创建时间；没有子代理时提示「(当前会话没有子代理)」；会话未创建时提示先发消息 |
| 收到 `subagent_session_created` | 原提示后追加「，/subagents 查看」；状态行出现「子代理 1 运行中」 |
| 子代理完成 / 失败 / 取消 | 对应 WS 事件到达后立即各打一行「子代理「标题」已完成 / 失败 / 已取消」；全部结束后状态行恢复 |
| 主回合已结束、后台子代理仍在跑时 `resume` 进来 | 状态行直接显示运行中的数量（评审修正：不看主会话是否活跃） |
| 对已结束的子代理发起追问 | 打「子代理「标题」收到追问」；状态行重新出现运行数；之后结束照常提示（评审修正） |
| 子代理持续运行 | 定时轮询满 30 分钟后打一行「已超过 30 分钟，停止定时刷新；状态变化时仍会提示」；WS 触发的刷新不受限；`/subagents` 仍可手动查看（评审修正） |
| WS 断线重连 | 重连后自动刷新一次（评审补充） |
| 同一用户其它会话（如桌面端）的子代理状态变化 | 最多触发一次对当前会话的拉取，不输出任何行（评审补充） |
| 没有待发附件时发消息 | 发出的帧与现状逐字节一致（`images: []`、正文原样） |
| `-p`、`local --serve` | 行为不变 |
| 回归 | `cd agent-cli && npm run build && npm test`、`bash scripts/agent-cli-e2e.sh` 通过 |

## 3. 技术选型

- **上传放在 REPL 层**：REPL 是「一条用户消息」这个概念唯一清晰的地方；runner 的重发循环、打印模式、`local --serve` 都不经过它。桌面端的注释也写明附件处理「发送时、`ensureSession` 之后」（`chatLocalAttach.ts:20-21`），这里是同一时机。
- **全局 `fetch` + `FormData` + `fs.openAsBlob`**：Node 20 自带，不新增依赖；Blob 可重复读取，401 刷新后重发同一份表单没有问题。中文文件名：Node 以原始 UTF-8 写入 `filename="…"`，`@fastify/busboy` 默认 `defCharset='utf8'` 回转，与浏览器是同一种线上格式（评审已核实，见 §8.1）。
- **路径校验分两步**：登记时校验一次（用户能马上改），发送时按结果再报一次（文件可能在中间被删）。
- **大小预检用服务端配置而不是本地阈值**：服务端要收完整份文件才做大小校验，超限文件白传一遍；`GET /v1/upload/config` 是桌面端已在用的接口，取不到时跳过预检（评审补充）。
- **子代理刷新以 WS 事件为主、轮询兜底**（评审修正）：后端有推送，只是被 runner 滤掉了。WS 事件回答「何时刷新」并保证即时性；REST 是「数据是什么」的唯一来源；轮询只在有运行中子代理时进行，兜住断线期间错过的事件。不做成纯 WS：`session_status` 不带父会话 id、也不带标题，且断线期间会丢。
- **回调注入而不是在 REPL 里 import REST**：`repl.ts` 现在不依赖 `rest-client`（只依赖类型），保持这个边界，单测继续用假对象。子代理监听直接用 `ws.on()`（`ws-client.ts:141-148` 支持多个 handler），所以 `session-runner.ts` 的事件映射也不用动。

## 4. 详细设计

### 4.1 `agent-cli/src/session/attachments.ts`（新增）

```ts
export interface PendingAttachment { path: string; name: string; size: number }
export type NormalizeResult =
  | { ok: true; item: PendingAttachment }
  | { ok: false; input: string; reason: string };

/** 把 /attach 的参数串切成路径数组：支持单双引号与引号外的转义。 */
export function splitAttachArgs(input: string): string[]
/** 展开 ~、按 cwd 解析相对路径、stat + realpath；失败给出中文原因。 */
export async function normalizeAttachPath(
  input: string, deps: { cwd: string; home: string; platform?: string; msystem?: string },
): Promise<NormalizeResult>
/** 与桌面 uploadPendingFiles 同一规则：有正文则换行追加，多个引用以空格相连。 */
export function buildAttachedMessage(text: string, refs: readonly string[]): string
/** 进程内的待发附件列表：序号从 1 开始。 */
export class PendingAttachments {
  constructor(opts?: { caseInsensitive?: boolean })
  get size(): number
  add(item: PendingAttachment): boolean   // 同一路径已存在返回 false
  list(): readonly PendingAttachment[]
  remove(index: number): PendingAttachment | null
  drain(): PendingAttachment[]
  restore(items: readonly PendingAttachment[]): void
  clear(): PendingAttachment[]
}
/** `/attach` 列表与 CLOUD 上传编排（逐个上传 + 大小预检），见 §4.5。 */
export function formatAttachList(items: readonly PendingAttachment[]): string
export async function uploadAttachments(
  items: readonly PendingAttachment[],
  deps: { sessionId: number; upload: (absPath: string) => Promise<{ absolutePath: string }>; maxBytes: () => Promise<number | undefined> },
): Promise<{ refs: Array<{ path: string; name: string }>; failures: Array<{ name: string; reason: string }> }>
```

**分词规则**（`splitAttachArgs`）：

- 引号外的空白是分隔符；`"…"` / `'…'` 内的空白与另一种引号是普通字符，引号本身去掉。
- 引号外的反斜杠只在后跟 `\`、`"`、`'`、空格、Tab 时是转义（对应 bash / zsh 拖入文件产生的 `My\ Files/a.png`）；其余情况保留原样，`C:\Users\me\a.png` 不受影响。
- 不解释 `\n`、`\t` 等转义序列；未闭合的引号按「到行尾都在引号内」处理。
- 不带引号的含空格路径（`C:\Users\me\My Documents\a.png`）会被拆成两个路径，无法与「一次登记多个文件」区分，不做启发式合并。

**路径规范化**（`normalizeAttachPath`）：

1. 空 → 「路径为空」。
2. 以 `~` 开头（`~` 或 `~/`）→ 替换为 `home`。
3. （评审补充）`platform === 'win32'` 且 `msystem` 非空、路径匹配 `^/([a-zA-Z])/(.+)$` → 转成 `<大写盘符>:\<余下部分>`。Git Bash / MSYS2 拖入的是 `/c/Users/…`，Node 在 Windows 上会把它解析成当前盘符根下的 `\c\Users\…`，不转必登记失败。只在带 `MSYSTEM` 环境变量时生效，cmd / PowerShell 下 `/c/…` 仍按字面处理。
4. `path.resolve(cwd, p)` 得到绝对路径。
5. `fs.stat`：不存在 → 「文件不存在或不是普通文件」；非普通文件（目录、设备等）→ 同一文案（不区分，避免泄露多余信息）。
6. `fs.realpath` → 最终引用路径（符号链接解析到真实文件；LOCAL `read_file` 用 `resolvePathLenient`，绝对路径直达、不限定工作区内，但 `assertNotSymlink` 拒绝软链，取真实路径正好规避，`sandbox.ts:73-98`）；`name` 取真实路径的 `basename`，`size` 取 `stat.size`。

`PendingAttachments` 的去重键在 `win32` / `darwin` 上不区分大小写（`chat.ts` 按 `process.platform` 传 `caseInsensitive`），其余平台按原样比较。

**正文拼接**（`buildAttachedMessage`）：`refs` 为空返回原文；否则 `refs.map((r) => `@{${r}}@`).join(' ')`，有正文则 `${text}\n${refs}`——与 `chatFileUpload.ts:59` 逐字一致（正文不可能为空，见 D11）。

大小展示复用 `local/tools/files.ts:55` 的 `formatSize`：把它搬到 `util/format-size.ts` 并导出，`files.ts` 改为引用（纯搬运，无行为变化）。

**Agent 如何看到附件**（评审补充）：服务端不解析 `@{…}@`，靠系统提示让 Agent 用文件工具按绝对路径读取。CLOUD 有「用户上传的文件」说明段（`prompt-engine.ts:820-834`）；LOCAL 没有这一段（`incomingFileHint` 对 LOCAL 返回空），Agent 对引用的理解靠模型自行推断——与桌面端 LOCAL 附件是同一现状，本方案不改后端、不补提示。图片：两端 `read_file` 都按扩展名识别图片并以视觉输入返回，模型不支持视觉时得到「当前模型不支持图片输入」的明确错误（CLOUD `read-file-tool.ts:64/:100-133` + `ToolImageResultProcessor`；LOCAL `local/tools/files.ts` 的 `readImage`）。所以附图要求模型支持视觉，并且比桌面端的 `images[]` 多一次工具调用。

### 4.2 `/attach` 命令（`src/repl/repl.ts`、`src/ui/slash-complete.ts`）

`SLASH_ITEMS` 追加两项（`/help` 与命令面板同源，自动出现）：

```ts
{ cmd: 'attach', hint: '附加文件到下一条消息', needsArg: true, usage: '[路径… | clear | rm <序号>]', help: '登记待发附件，随下一条消息发送；无参数列出' },
{ cmd: 'subagents', hint: '查看子代理' },
```

`slashPalette` 里为 `attach` 增加子命令补全（与 `queue` 的写法一致，:120-131）：`clear`、`rm`。

`handleSlash` 的 `switch` 追加 `case 'attach'`。**参数取原始串**（评审修正）：`handleSlash` 顶部的 `text.slice(1).split(/\s+/)` + `join(' ')`（:223-224）会把连续空白压成一个空格、把 Tab 变成空格，带连续空格或 Tab 的路径在进入分词器前就已经坏了，所以这一支不走折叠后的 `arg`：

```ts
case 'attach': {
  if (!opts.attachments) { io.print('当前模式不支持附件。', 'warn'); return; }
  const raw = text.slice(1 + cmd.length).replace(/^\s+/, '');
  if (!raw) { io.print(formatAttachList(opts.attachments.list())); return; }
  if (raw === 'clear') {
    const n = opts.attachments.clear().length;
    io.hint(n ? `已清空 ${n} 个待发附件。` : '(没有待发附件)');
    syncAttachmentCount(opts); return;
  }
  const rm = /^rm\s+(\d+)$/.exec(raw);
  if (rm) { /* 越界提示；成功提示「已移除 name」；同步状态行 */ return; }
  const inputs = splitAttachArgs(raw);
  const cwd = process.cwd();
  for (const input of inputs) {
    const res = await normalizeAttachPath(input, {
      cwd, home: os.homedir(), platform: process.platform, msystem: process.env.MSYSTEM,
    });
    if (res.ok) {
      const added = opts.attachments.add(res.item);
      io.print(added ? `  已登记 ${res.item.name}  (${formatSize(res.item.size)})` : `  已在待发列表中：${res.item.name}`);
    } else {
      io.print(`  未登记 ${input}：${res.reason}`, 'warn');
    }
  }
  io.hint(`待发附件 ${opts.attachments.size} 个，随下一条消息发送。/attach 查看，/attach clear 清空。`);
  syncAttachmentCount(opts);
  return;
}
```

- 会话未创建时同样可登记（此时不上传）。
- `/resume` 分支在 `switchSession` 成功之后（:373-376 之间）追加：有待发附件则 `clear()`、同步状态行、`io.hint('待发附件已清空（切换会话）')`。
- `syncAttachmentCount(opts)` 是 `repl.ts` 内的小工具：`opts.renderer.setPendingAttachmentCount?.(opts.attachments.size)`。
- `handleSubmit` 不改（评审修正）：空输入在 `InputController` 一层就不会到这里来。

### 4.3 发送链路（`src/repl/repl.ts` 的 `runOne`）

```ts
const runOne = async (text: string) => {
  draining = true;
  opts.renderer.clearTransient();
  const attachments = opts.attachments;
  // 没有待发附件、或调用方没有注入准备逻辑：下面走的路径与现状逐字一致。
  const pending = attachments && attachments.size > 0 && opts.prepareAttachments ? attachments.drain() : [];
  const restore = () => {
    if (pending.length > 0) attachments?.restore(pending);   // 发送前失败：回到待发列表
    opts.renderer.setPendingAttachmentCount?.(attachments?.size ?? 0);
  };
  opts.renderer.noteUser(text);
  opts.renderer.startRound();
  try {
    await opts.ensureSession?.(opts.modelId);
    let content = text;
    if (pending.length > 0) {
      opts.renderer.setPendingAttachmentCount?.(0);
      opts.renderer.setStatusText?.(`正在附加 ${pending.length} 个文件…`);
      let refs: Array<{ path: string; name: string }> = [];
      let failures: Array<{ name: string; reason: string }> = [];
      try {
        ({ refs, failures } = await opts.prepareAttachments!(pending));
      } finally {
        opts.renderer.setStatusText?.('思考中…');   // 上传阶段结束，状态行回到回合初始文案
      }
      for (const f of failures) print(`未加入 ${f.name}：${f.reason}`, 'warn');
      if (refs.length > 0) print(`已附加 ${refs.length} 个文件：${refs.map((r) => r.name).join('、')}`);
      content = buildAttachedMessage(text, refs.map((r) => r.path));
    }
    const result = await opts.runner.runPrompt(content, opts.modelId);
    if (result.error === SEND_FAILED_ERROR) {
      // WS 没能把消息发出去：服务端没收到，附件可以安全放回
      print(`消息未发出，${pending.length} 个附件已放回待发列表。`, 'warn');
      return;   // finally 里 restore()
    }
    pending.length = 0;   // 消息已送达服务端：之后无论什么终态都不回填
  } catch (err) {
    print(err instanceof Error ? err.message : String(err), 'err');
    opts.renderer.abortRound?.();   // 没进入执行（或执行抛错）：收掉 startRound 开的回合
  } finally {
    restore();
    clearCancelHint();
    draining = false;
  }
};
```

- **`runPrompt` 正常返回不等于消息已发出**（评审修正）。`sendMessage` 失败时 `runPrompt` 走 `finishWith('FAILED', '发送失败')` 正常返回（`session-runner.ts:171-174`），原设计「正常返回即视为已发出」会让附件被静默丢掉。改为：`result.error === SEND_FAILED_ERROR` 时回填并提示；其余终态（消息已送达服务端，之后 `COMPLETED` / `FAILED` / `CANCELLED`）一律不回填——宁可让用户重新 `/attach`，也不让同一条消息重复带附件。`SEND_FAILED_ERROR` 是从 `session-runner.ts` 导出的字面量常量（纯重构，无行为变化，见 §6.3）。
- 「等待占用方结束期间用户取消」也是消息未发出，但结果与「发出后取消」同为 `CANCELLED`、无法区分，按「已送达」处理（不回填）。
- 排队消息走的是同一个 `runOne`（:117-131 的排水循环），所以「随下一条实际发出的消息」自动成立；`runPrompt` 内部因会话忙而重发时用的是同一个 `content`，不会重复上传。
- 单个文件失败不回填（避免超限文件反复跟着发送），用户按需重新 `/attach`。
- **上传进度走状态行**（评审修正）。`announce()` 写入的行只在下一个 `runOne` 开头的 `clearTransient()` 才清空（`ink-renderer.ts:530-534`），原设计用 `announce('正在附加 N 个文件…')` 会让这行提示挂满整轮、直到用户发下一条消息；同时状态行显示的是不准确的「思考中…」。改用新增的 `setStatusText()`，由状态行（带 spinner 与计时）显示上传进度。
- **发送前失败的回合收尾**（评审补充）。`startRound()` 置 `running = true` 并起 tick，而 `finish()` 只在 runner 里调用：建会话失败、上传整体抛错、`runPrompt` 因会话忙抛错时没人收回合，spinner 会一直转到下一条消息——这是现状就有的小毛病，上传步骤让它更容易被碰到。`catch` 里调 `abortRound()` 收掉。
- 没有待发附件时：不调用 `prepareAttachments`，`noteUser(text)`、`runPrompt(text)` 与现状一致。

`ReplOptions` 新增（均可选，缺省时相关命令提示不支持）：

```ts
/** 待发附件（仅交互模式由 chat.ts 注入）。 */
attachments?: PendingAttachments;
/** 把待发附件变成消息里的引用：CLOUD 上传后返回服务端绝对路径，LOCAL 返回本机绝对路径。单文件失败进 failures。 */
prepareAttachments?: (items: readonly PendingAttachment[]) => Promise<{
  refs: Array<{ path: string; name: string }>;
  failures: Array<{ name: string; reason: string }>;
}>;
/** 当前会话的子代理列表（供 /subagents）。 */
listSubagents?: (sessionId: number) => Promise<SubagentVO[]>;
```

### 4.4 REST 客户端（`src/rest/rest-client.ts`、`src/rest/types.ts`）

`request` 的选项增加两项，既有调用点不变：

```ts
rawBody?: BodyInit;   // multipart 等：原样作为 fetch body，不设 Content-Type、不 JSON.stringify
timeoutMs?: number;   // 覆盖本次请求的超时
```

- `:130` 的 `Content-Type` **不用改**（评审修正）：它本来就是「`body !== undefined` 才设」，`rawBody` 路径没有 `body`，自然不设，由 `fetch` 按 `FormData` 自动补带 boundary 的 `Content-Type`。
- `:132` 的调试日志对 `rawBody` 只记 `rawBody: multipart`，不记内容。
- `:135` 的定时器改用 `options.timeoutMs ?? this.timeoutMs`；仍覆盖到 body 读取结束（保持 :157-167 的既有修复）。`:154`、`:164` 两处 `classifyNetworkError` 传的超时值一并改用同一个生效值，否则超时文案里的毫秒数是错的（评审修正）。
- `:141` 的 `body` 改为 `options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body))`。
- 重试规则不变：POST 不自动重试网络错误与 5xx；401 → `onUnauthorized` → 用同一份 `options` 重发一次（`FormData` 持有的是 Blob，可重复发送）。

新增方法：

```ts
/** 上传到会话 runtime incoming（CLOUD）。超时按文件大小放宽，见下。 */
async uploadIncomingFile(sessionId: number, absPath: string): Promise<FileVO & { absolutePath: string }> {
  const { size } = await fs.promises.stat(absPath);
  const blob = await fs.openAsBlob(absPath);            // Node ≥ 20；mimetype 按扩展名自动判定
  const form = new FormData();
  form.append('file', blob, path.basename(absPath));
  form.append('sessionId', String(sessionId));
  return this.request('POST', '/v1/files/upload-incoming', {
    rawBody: form,
    timeoutMs: uploadTimeoutMs(size),
  });
}

/** 上传配置（桌面端同款接口）；上传前的大小预检用。 */
async getUploadConfig(): Promise<{ storageMode?: string; baseUrl?: string | null; maxSizeMb: number }> {
  return this.request('GET', '/v1/upload/config');
}

async listSubagents(sessionId: number): Promise<SubagentVO[]> {
  return this.request('GET', `/v1/sessions/${sessionId}/subagents`);
}
```

超时规则（评审修正）：`max(60s, 30s + 文件大小 ÷ 200KB/s)`。这是「防挂死」的时间，不是限速：服务端默认允许 1024MB，慢速链路上传满需要一个多小时，原设计的 10 分钟上限会把合法的大文件掐断。按这个公式 1GB 约 88 分钟；等不及可以两次 Ctrl+C 退出（见 §2.2）。

`SubagentVO`：`{ id: number; title: string | null; phase: string; createdAt: string | null; agentType?: string | null; taskDescription?: string | null }`。下文的 `SubagentRow` 与它是同一个类型。

### 4.5 `chat.ts` 注入（`src/commands/chat.ts`）

在 `runRepl({...})`（:399-439）里追加：

```ts
attachments,                                  // new PendingAttachments({ caseInsensitive: win32 || darwin })，仅交互模式
prepareAttachments: (items) => localMode
  ? Promise.resolve({ refs: items.map((i) => ({ path: i.path, name: i.name })), failures: [] })
  : uploadAttachments(items, {
      sessionId,                              // runner.getSession()?.id；取不到先抛 CliError('会话未就绪，无法上传附件。')
      upload: (absPath) => rest.uploadIncomingFile(sessionId, absPath),
      maxBytes: async () => {
        const mb = await maxUploadMb();       // 读 rest.getUploadConfig()，成功才在进程内缓存
        return mb == null ? undefined : mb * 1024 * 1024;   // 取不到返回 undefined：跳过预检
      },
    }),
listSubagents: (id) => rest.listSubagents(id),
```

- **大小预检**（评审补充）：`uploadAttachments` 对每个文件先比 `maxBytes()`，超限的直接记一条失败、不发请求，文案沿用服务端的「文件大小超过限制: NMB」。服务端是先 `part.toBuffer()` 读完整份再 `assertUploadable`（`file.routes.ts:1235`、`file.service.ts:139-148`），不预检的话超限文件要白传一遍。`maxUploadMb()` 来自 `rest.getUploadConfig()`，成功才缓存，失败不缓存也不报错。
- `uploadAttachments` 的逐文件 `try/catch` 保证单个失败只进 `failures`；LOCAL 分支不发任何 HTTP 请求。
- `-p` 打印模式在进入 `runRepl` 之前就已返回（`chat.ts:276-290`），不受影响。
- `onExit` 里追加 `unsubSignals?.()` 与 `watcher.stop()`（见 §4.6）。

### 4.6 子代理（`src/session/subagent-watcher.ts`、`src/ui/subagent-table.ts` 新增）

**状态归类**（纯函数 `subagentBucket(phase)`）：

| 归类 | 判定 | 文案 |
|---|---|---|
| 运行中 | `isRunningPhase(phase)`（`RUNNING` / `RESUMING` / `WAITING_APPROVAL` / `CANCELLING`，`event-types.ts:40`）或 `RECOVERING`（执行台账的恢复中状态，`subagent-execution.mapper.ts:154`） | 运行中 |
| 已完成 / 失败 / 已取消 | `COMPLETED` / `FAILED` / `CANCELLED` | 已完成 / 失败 / 已取消 |
| 空闲 | `IDLE`（会话空闲且没有执行台账）（评审补充） | 空闲 |
| 其它 | 原样显示 `phase` | `phase` 原文 |

接口的 `phase` 在会话相位为空或 `IDLE` 时回退为执行台账状态（`session.routes.ts:937-941`），所以两类取值都要认。台账状态只有 `RUNNING` / `RECOVERING` / `COMPLETED` / `FAILED` / `CANCELLED` 五种（`subagent-execution.mapper.ts:144`），原 §8.4 的待核对项可以结案（评审补充）。

**`/subagents`**（`handleSlash` 追加 `case 'subagents'`）：

- 会话未创建 → 「尚未创建会话：发送第一条消息时创建。」；`listSubagents` 缺省 → 「当前模式不支持查看子代理。」
- 成功 → `io.print(formatSubagentTable(rows, Date.now()))`：

```
子代理（3）：
  1. 调研竞品定价      [research]   运行中     2 分钟前创建
  2. 汇总数据          [general]    已完成     10 分钟前创建
  3. 生成图表          [general]    失败       8 分钟前创建
```

  列：序号、标题（截断 40 列，空标题显示 `#<id>`）、角色（`agentType`，无则 `-`）、状态、创建时间（复用 `formatRelativeTime`）。列表为空 → 提示「(当前会话没有子代理)」。
- 请求失败 → 打印原因，不影响 REPL。
- 列名是「创建」而不是「开始」（评审修正）：追问复用同一子会话、只是新建一条执行台账，`createdAt` 不会变；追问越久，写成「开始」就越不准。
- 展示口径（评审补充）：`indexSubagentExecutions` 对每个子会话取**第一条**台账（`session-vo.ts:932-940`），所以追问场景下 `agentType` / `taskDescription` / 回退用的 `phase` 都来自最早那次执行。只影响展示，不改后端。

**刷新器** `SubagentWatcher`（`session/subagent-watcher.ts`）：

```ts
/** 是否为「该刷新子代理列表了」的 WS 信号（纯函数，chat.ts 的 ws.on 里用）。 */
export function isSubagentSignal(evt: WsEvent, currentSessionId: number | null | undefined): boolean {
  if (evt.type === 'subagent_session_created' || evt.type === 'subagent_followup_created') {
    return evt.sessionId === currentSessionId;       // 这两类事件的 sessionId 是父会话
  }
  // 子会话自己的 session_status：sessionId 是子会话，带 sessionType=SUBAGENT。
  // 同一用户其它会话的子代理也会命中——刷新只针对当前会话，不会产生输出。
  return evt.type === 'session_status'
    && evt.sessionId !== currentSessionId
    && evt.data?.sessionType === 'SUBAGENT';
}

export class SubagentWatcher {
  constructor(private readonly opts: {
    fetch: () => Promise<SubagentRow[]>;                 // 由 chat.ts 绑定到当前会话；没有会话时返回 []
    onRow: (line: string, tone: 'ok' | 'err' | 'warn' | 'dim') => void;
    onCount?: (running: number) => void;
    intervalMs?: number;    // 定时轮询间隔，默认 5000
    pollMaxMs?: number;     // 定时轮询最长持续时间，默认 30 分钟；只限制定时轮询，不限制 kick()
    now?: () => number;
    setTimer? / clearTimer?  // 测试注入
  })
  /** 立即刷新一次：300ms 内的多次调用合并；有刷新在进行时只记一次待办。WS 事件、进入 / 切换会话、重连都走这里。 */
  kick(): void
  /** 清定时器与基线。切换会话、退出进程时调用。 */
  stop(): void
}
```

每次刷新（评审修正）：

1. 拉列表 → `onCount(运行中数量)`。
2. 没有基线（首次，或 `stop()` 之后）：只建基线，不输出。
3. 有基线：按 `id` 比较归类，变为已完成 / 失败 / 已取消的各输出一行（`子代理「标题」已完成` 等）；新出现的 `id` 只在已是终态时输出；变为运行中、空闲或其它归类不输出（创建与追问另有提示）。
4. 刷新后：有运行中的子代理 → 安排下一次定时轮询；定时轮询自启动起满 `pollMaxMs` 就不再安排，并输出一次「子代理状态跟踪已超过 30 分钟，停止定时刷新；状态变化时仍会提示」。没有运行中的 → 清定时器，**基线保留**，之后的 `kick()` 照样能输出变化。
5. 拉取失败：第一次打一行「子代理状态获取失败：原因」并继续；连续 3 次失败清定时器（之后的 WS 信号照常 `kick()`）。
6. 定时器 `unref()`，不阻止进程退出。

原设计的 30 分钟是整个跟踪的硬上限，到点后状态行会摘掉「运行中」、完成时也不再提示，而后台子代理跑超过 30 分钟很正常。改成上限只约束定时轮询、WS 触发的刷新不受限（评审修正）。原设计的「宽限期」不再需要：创建事件发出时执行台账已经是 `RUNNING`，首次刷新就能看到。

**接线**（`chat.ts`）：

- 创建 `watcher`：放在 `ws` 之后、`setOnReconnect`（:222）之前；`fetch` 读 `runner.getSession()?.id`，为空返回 `[]`；`onRow` → `inkRenderer?.print(line, tone)`；`onCount` → `inkRenderer?.setRunningSubagentCount(n)`。打印模式没有任何地方 `kick()` 它，是惰性对象。
- `ws.on()` 再挂一个只读 handler（仅交互分支注册）：`isSubagentSignal(evt, runner.getSession()?.id)` 为真时 `watcher.kick()`；事件是 `subagent_followup_created` 时先打一行 `子代理「标题」收到追问，/subagents 查看`（评审补充：追问事件 runner 不映射，原设计看不到它）。不加 `SubagentNotifier` Renderer（评审修正）。
- `ws.setOnReconnect` 的回调改为 `() => { runner.markReconnected(); if (!cfg.print) watcher.kick(); }`，补上断线期间错过的事件（评审补充）。
- **进入 REPL 时先做一次基线拉取**：`if (attached) void watcher.kick()`，放在 `runner.attach(session)` 之后（:268），异步执行不阻塞启动（评审修正）。原设计只在 `snapshotIsActive` 为真时启动，但 `snapshotIsActive` 看的是**主会话**是否活跃；主回合已结束、后台子代理还在跑的会话进来后什么都不会显示，而原设计自己在差异 3 里强调过这种情况。
- `switchSession`（:327-397）：第 7 步 `runner.switchTo` 之前 `watcher.stop()`；第 8 步 `resetSessionMetrics()`（它会清掉子代理计数）之后 `void watcher.kick()`。
- `onExit` 里 `unsubSignals?.()`、`watcher.stop()`。

**`ink-renderer.ts` 与状态行**：

- 新增 `setPendingAttachmentCount(n: number)`、`setRunningSubagentCount(n: number)`，各存一个私有字段并 `this.render()`；`resetSessionMetrics()`（:761-767）里清零子代理计数（待发附件由 REPL 在 `/resume` 时清，这里不重复处理）。
- 新增 `setStatusText(text: string)`：写入 `statusText` 并 `this.render()`。
- 新增 `abortRound()`：`running = false`、`statusText = ''`、`tail = ''`、`liveTools = []`、`stopTick()`、`this.render(true)`。
- `FooterMeta`（`tui/types.ts:30-36`）新增 `attachments?: string`、`subagents?: string`；`footerMeta()` 填「附件 N」「子代理 N 运行中」（为 0 时不填）；`FooterBar`（`widgets.tsx:99-115`）在 `todo` 之后各加一段。
- `subagent_session_created` 的提示（:444）改为「（已创建子代理会话 #id: 标题，/subagents 查看）」。`side_session_created`（:441）不动。

### 4.7 测试（vitest，`agent-cli/test/`）

| 文件 | 覆盖 |
|---|---|
| `attachments.spec.ts`（新增） | 分词：单双引号、引号外转义、Windows 反斜杠、未闭合引号、空串；路径：`~` 展开、相对路径、不存在、目录、符号链接取真实路径（临时目录里造文件）、MSYS 转换的三种组合（`win32` + `MSYSTEM` 转换 / `win32` 无 `MSYSTEM` 不转 / 非 Windows 不转）；`PendingAttachments` 增删查、去重（含大小写不敏感）、`drain` / `restore`；`buildAttachedMessage` 有正文 / 多引用；`uploadAttachments`：逐个上传、单文件失败进 `failures`、超限不发请求、`maxBytes` 取不到时跳过预检、空列表 |
| `repl-attach.spec.ts`（新增） | `handleSlash`：登记成功与失败并存、列表、`rm` 越界、`clear`、路径含连续空格 / Tab 原样登记、`/resume` 成功后清空；`runRepl` + 假 runner：调用顺序为 `ensureSession` → `prepareAttachments` → `runPrompt(拼接后的正文)`；无附件时 `prepareAttachments` 不被调用且正文原样；`ensureSession` 抛错时附件回填并调用 `abortRound`；`prepareAttachments` 整体抛错时回填；部分失败时带其余附件发送；`runPrompt` 返回 `error === SEND_FAILED_ERROR` 时回填；已送达后的 `FAILED` / `CANCELLED` 不回填；上传期间 `setStatusText` 的调用顺序 |
| `rest-client-upload.spec.ts`（新增） | mock 全局 `fetch`：请求体是 `FormData`，含 `file`（文件名、类型）与 `sessionId`；没有 `Content-Type: application/json`；带 `Authorization`；`timeoutMs` 生效且超时文案用生效值；超时公式（含 1GB 不被 10 分钟截断）；401 → `onUnauthorized` → 用同一表单重发一次；5xx 与网络错误不重试；`code !== 0` 映射为 `CliError`；`getUploadConfig` 与 `listSubagents` 的 URL 与返回值 |
| `subagent-watcher.spec.ts`（新增） | 假定时器：`kick` 合并与进行中合并；首次只建基线不输出；归类变化各输出一行、未变化不输出、追问后重新变为运行中不输出；新出现的子会话只在终态时输出；定时轮询满上限后输出说明且 `kick` 仍生效；没有运行中时清定时器；连续 3 次失败清定时器；`isSubagentSignal` 全表（创建 / 追问 / 子会话状态 / 同 id 的普通 `session_status` / 非 `SUBAGENT` 类型）；`subagentBucket` 全表；`formatSubagentTable` 空列表与各状态 |
| `ui.spec.ts` / `slash-resume.spec.ts`（追加） | `/attach`、`/subagents` 出现在 `SLASH_ITEMS` 与 `/help`；`/attach ` 的面板补全给出 `clear`、`rm` |
| `ink-renderer.spec.ts`（追加） | 状态行显示「附件 2」「子代理 1 运行中」；`resetSessionMetrics` 后子代理计数消失；子代理创建提示含「/subagents 查看」；`setStatusText` 改写状态行；`abortRound` 后 spinner 与计时消失 |
| `input-controller.spec.ts`（追加） | 空草稿回车不触发 `onSubmit`（现状护栏，D11） |
| `session-runner.spec.ts` | 不新增用例，仅确认现有用例全绿（runner 只多了常量导出） |

回归：`cd agent-cli && npm run build && npm test > /tmp/x.log 2>&1; echo exit=$?`（按 AGENTS.md 落盘后 grep 摘要），再跑 `bash scripts/agent-cli-e2e.sh`。

### 4.8 文档与变更碎片

- `skills/mao-cli/reference/mao-agent.md` §「斜杠命令」表追加 `/attach`、`/subagents` 两行；§「交互 REPL」补一条「待发附件随下一条消息发送、CLOUD 上传 / LOCAL 引用、切换会话清空；附图要求模型支持视觉；状态行显示附件数与运行中的子代理数」。
- `changelog/unreleased/2026-12-26-mao-agent-attach-and-subagents.md`：一节 `### 终端 CLI（mao-agent）`。
- `README.md`、`SKILL.md` 只做路由，不涉及具体命令，无需改动。

## 5. 实现步骤

1. 基础件（约 0.5 人日）：`attachments.ts` + `formatSize` 搬运 + `attachments.spec.ts`。
2. REST（约 0.5 人日）：`request` 两个选项、三个方法、`SubagentVO` + `rest-client-upload.spec.ts`。
3. 附件链路（约 0.5 人日）：`slash-complete`、`/attach`、`runOne`、`chat.ts` 注入、状态行与 `abortRound` + `repl-attach.spec.ts`。
4. 子代理（约 1 人日）：`subagent-watcher.ts`、`subagent-table.ts`、`/subagents`、WS 监听与基线拉取、`/resume` 与进入时的启停 + `subagent-watcher.spec.ts`。
5. 验证与文档（约 0.5 人日）：按 §2.3 在 CLOUD 与 LOCAL 各走一遍（含抓包与拖入路径形态）；`npm run build && npm test`；`scripts/agent-cli-e2e.sh`；文档与变更碎片。

合计约 3 人日。

## 6. 落地清单

### 6.1 代码文件

| 文件 | 改动 |
|---|---|
| `agent-cli/src/session/attachments.ts` | 新增 |
| `agent-cli/src/util/format-size.ts` | 新增（从 `local/tools/files.ts:55` 搬入并导出） |
| `agent-cli/src/local/tools/files.ts` | `formatSize` 改为引用（纯搬运） |
| `agent-cli/src/session/subagent-watcher.ts` | 新增（`isSubagentSignal` + `SubagentWatcher`） |
| `agent-cli/src/ui/subagent-table.ts` | 新增（归类与表格格式化） |
| `agent-cli/src/repl/repl.ts` | `ReplOptions` 三项、`/attach`、`/subagents`、`runOne`、`/resume` 清空 |
| `agent-cli/src/ui/slash-complete.ts` | 两个命令项与 `attach` 子命令补全 |
| `agent-cli/src/rest/rest-client.ts`、`rest/types.ts` | `rawBody` / `timeoutMs`、三个方法、`SubagentVO` |
| `agent-cli/src/commands/chat.ts` | 注入三个回调、WS 监听、`SubagentWatcher` 创建与启停 |
| `agent-cli/src/tui/ink-renderer.ts`、`tui/types.ts`、`tui/widgets.tsx` | 四个方法（两个计数 setter、`setStatusText`、`abortRound`）、状态行两段、一句提示文案 |
| `agent-cli/src/session/session-runner.ts` | 仅把 `'发送失败'` 提成导出常量 `SEND_FAILED_ERROR`（纯重构） |
| `agent-cli/test/{attachments,repl-attach,rest-client-upload,subagent-watcher}.spec.ts` | 新增 |
| `agent-cli/test/{ui,slash-resume,ink-renderer,input-controller}.spec.ts` | 追加用例 |

### 6.2 文档与发布

见 §4.8。随 mao-agent 下一个版本发布，无后端依赖。

### 6.3 明确不动的文件与行为（回归护栏）

- `agent-cli/src/session/session-runner.ts`：除 `SEND_FAILED_ERROR` 常量导出外不改。`sendMessage` 的载荷结构、`runPrompt` 的重发逻辑、事件映射保持原样。
- `agent-cli/src/repl/repl.ts` 的 `handleSubmit`、`agent-cli/src/tui/input-controller.ts`：不改（评审修正：原设计要改 `handleSubmit`）。
- `agent-cli/src/ws/*`、`src/local/*`（除 `formatSize` 搬运）、`src/local/daemon*`：不改。
- 打印模式 `-p`、`local --serve`、`mao-agent resume <id>` 等子命令：不经过新代码。
- 后端 `file.routes.ts`、`session.routes.ts`、multipart 配置：不改。
- `desktop/src/utils/chatFileUpload.ts`、`chatLocalAttach.ts`：不改，仅作为拼接规则的参照。
- 没有待发附件、没有子代理时：`/help` 多两行、状态行与现状一致，其余交互逐字不变。

### 6.4 完成定义

- §2.3 全部场景在 CLOUD 与 LOCAL 各过一遍；新增与追加的用例全绿；`npm run build && npm test` 与 `scripts/agent-cli-e2e.sh` 通过。
- 用抓包或后端日志确认：没有待发附件时 `send_message` 帧与改动前逐字节一致。

## 7. 风险与回退

| 风险 | 对策 |
|---|---|
| 大文件上传让发送显得卡住 | 状态行显示「正在附加 N 个文件…」与计时；超时按大小放宽到足以传完服务端允许的最大文件；失败原样展示服务端原因 |
| 上传中断后重试造成重复文件 | POST 不自动重试；只有用户重新发送才会再传一次；发送前失败回填后重传会在 incoming 目录留下一份重名副本（服务端 `uniqueIncomingName` 自动区分） |
| 超限文件白传一遍 | 发送前按 `/v1/upload/config` 预检；取不到配置时退回服务端校验 |
| 文件在登记后被删或改动 | 发送时再报一次；CLOUD 以发送时刻的内容为准，LOCAL 引用路径、不做快照（已在 D6 说明） |
| 拖入路径的转义形态因终端 / shell 而异 | 分词规则对 bash / zsh / PowerShell 的常见形态都有用例；MSYS 盘符路径单独转换；识别不了时登记阶段就报错，用户可改用引号 |
| 附图读不出来 | 图片走文件引用，要求模型支持视觉，并比 `images[]` 多一次工具调用；文档写明，`images[]` 列为后续项 |
| LOCAL 下 Agent 不认 `@{本机路径}@` | LOCAL 系统提示没有「用户上传的文件」说明段，口径与桌面端 LOCAL 附件相同；本方案不改后端 |
| 命令名与代码里的 `attach`（挂载到会话）撞词 | 帮助文案固定写「附加文件」；日志与提示里不单独使用「attach」一词 |
| 轮询增加服务端压力 | 只在确有子代理运行时轮询，5 秒一次、30 分钟封顶；连续失败即停；同一用户其它会话的子代理事件最多多触发一次拉取 |
| 长时间运行的后台子代理被 30 分钟上限截断 | 上限只管定时轮询；状态变化仍由 WS 事件触发提示 |
| 轮询输出打断流式阅读 | 只在归类变化时输出一行；完整列表仅 `/subagents` 打印 |
| 多端同时操作同一会话时子代理列表口径 | 只读展示，不参与任何控制流；与桌面端用的是同一个接口 |
| 回退 | 除 `formatSize` 搬运与常量导出外全部为新增代码；回退后无残留数据（待发附件只在内存里） |

## 8. 实现前需核对的事项

评审已按代码结案的保留编号并注明依据，其余落地第一步先实测：

1. **中文文件名经 Node `FormData` 上传后的落盘结果**：已核实可行（评审）。Node 的 `FormData` 把文件名以原始 UTF-8 写进 `filename="…"`（本机 Node 24 实测），`@fastify/busboy` 默认 `defCharset='utf8'` 按 UTF-8 回转，与浏览器同一线上格式。实现时用中文文件名真实上传一次即可。
2. **`fs.openAsBlob` 在 Windows 与 Node 20 各小版本上的行为**：文件句柄的释放时机、非 ASCII 路径；该 API 在 Node 20 仍标为实验特性，确认不会向 stderr 打 ExperimentalWarning。
3. **超限错误的形态**：multipart 层超限由 `@fastify/multipart` 抛 413，业务层是 `code=4001`；预检后正常不会走到，实测一次确认 CLI 打出来的文案。另确认 Node `fetch` 发 `FormData`（不带 `Content-Length`）经线上反代上传正常。
4. **子代理 `phase` 的完整取值集合**：已结案（评审）。台账只有 `RUNNING` / `RECOVERING` / `COMPLETED` / `FAILED` / `CANCELLED`（`subagent-execution.mapper.ts:144`），会话相位按 `isRunningPhase` + 终态三种 + `IDLE` 归类。
5. **`subagent_session_created` 是否总会到达 CLI**：已结案（评审）。`registry.send(userId, …)` 是用户级广播、与订阅无关，该用户的每个连接都收得到；但只有 spawn 发它，追问发的是 `subagent_followup_created`（`background-subagent-manager.ts:121/:146`）——所以本方案两类事件都监听。
6. **拖入路径的实际形态**（评审补充）：Windows Terminal、mintty（Git Bash）、PowerShell、zsh 各拖一次带空格、带中文的文件，确认 §4.1 的分词与 MSYS 转换规则覆盖。
7. **`createdAt` 的时区**（评审补充）：`javaLocalDateTimeString` 输出的是服务端本地时间、不带时区（`common/datetime.ts:5-24`），CLI 按本机时区解析；服务器与用户不同时区时「N 分钟前创建」会有偏差。会话选择面板已有同样的问题，不在本方案解决，实测确认线上偏差大小。

## 9. 评审记录（2026-12-26）

**结论：需求成立、方案可行。** 按 `574ecdfc` 逐条核对了现状结论与两条链路：`upload-incoming` 对 CLOUD 会话可直接复用，LOCAL `read_file` 用 `resolvePathLenient`、绝对路径可读；`@{…}@` 引用靠系统提示约定，图片经 `read_file` 以视觉输入返回；子代理列表接口与 WS 事件都是现成的。不改 WS 协议、后端、桌面端的前提成立。

**修正**（原设计有缺陷或与代码不符）：

| # | 位置 | 问题 | 修正 |
|---|---|---|---|
| M1 | D11、§2.2、§2.3、§4.3、§6.3 | 「仅附件、空正文可发送」在现有 TUI 下不可达：`InputController.submit()` 对空输入直接返回（`input-controller.ts:341-346`），`handleSubmit` 的放行是死代码，且要支持必须改 `input-controller.ts`（未列入改动面） | 撤回该增强；`handleSubmit`、`InputController` 均不改，相关验收行删除 |
| M2 | D3、§4.2 | `/attach` 的参数先被 `handleSlash` 的 `split(/\s+/)` + `join(' ')` 折叠（`repl.ts:223-224`），带连续空格 / Tab 的路径在分词前已损坏 | `attach` 分支取原始参数串 |
| M3 | §2.3 | 验收行把不带引号的 `C:\Users\me\My Documents\a.png` 列为「能登记」，与分词规则自相矛盾 | 改为带引号形式，并写明不带引号的含空格路径会被拆开 |
| M4 | §4.3、§4.6 | `announce('正在附加…')` 的行只在下一个 `runOne` 才清，会挂满整轮；状态行同时显示不准确的「思考中…」 | 新增 `setStatusText()`，上传进度走状态行 |
| M5 | D7、§4.3 | `sendMessage` 失败时 `runPrompt` 以 `FAILED` + `'发送失败'` 正常返回（`session-runner.ts:171-174`），「正常返回即视为已发出」会让附件被静默丢弃 | 识别 `result.error === SEND_FAILED_ERROR`，回填并提示 |
| M6 | §4.4 | 上传超时 10 分钟上限在 500KB/s 下只够约 280MB，而服务端默认允许 1024MB，慢速链路上合法的大文件会被 CLI 自己掐断 | 改为 `max(60s, 30s + 大小 ÷ 200KB/s)` |
| M7 | §4.4 | 写了要改 `rest-client.ts:130`，实际它本来就是「有 body 才设 Content-Type」；`:154` / `:164` 的超时文案仍用默认值 | `:130` 不改；超时文案改用生效值 |
| M8 | D4、D9、§3、§4.6 | 「后端没有子代理状态变化推送」不成立：`subagent_session_created`、`subagent_followup_created`、子会话 `session_status`（`sessionType: 'SUBAGENT'`）都按 userId 广播到全部连接，只是被 runner 的 `acceptEvent` 滤掉。只靠 `subagent_session_created` 触发会漏三种情况：主回合已结束后 `resume` 进来（`snapshotIsActive` 为假）、追问（发的是另一个事件）、断线期间错过 | WS 事件触发刷新（`chat.ts` 用 `ws.on()` 独立监听）+ 进入 / 切换时基线拉取 + 重连后刷新；轮询降为兜底；撤掉 `SubagentNotifier` Renderer |
| M9 | D9、§4.6 | 30 分钟是整个跟踪的硬上限，到点后状态行摘掉「运行中」、完成不再提示，而后台子代理跑超过 30 分钟很正常 | 上限只约束定时轮询，WS 触发的刷新不受限 |
| M10 | §4.6 | `createdAt` 是子会话创建时间，追问复用同一子会话，「N 分钟前开始」会越来越不准 | 列名改「创建」 |
| M11 | §1.1、§8.5 | §8.5 把「created 是否总到达」列为未知，未注意追问走的是另一个事件 | 已核实并结案，见 §8.5 |
| M12 | 文首、§1.1 | 后端行号已过期（`session.routes.ts` 848→929、`session.service.ts` 703→813、`create-app.ts` 318→313/:327），`subagent-visibility-service.ts` 在 `harness/delegate/` | 按 `574ecdfc` 复核更新 |

**补充**（原设计未覆盖）：

| # | 位置 | 补充内容 |
|---|---|---|
| S1 | D5、§4.4、§4.5 | 上传前大小预检：服务端先 `toBuffer()` 再校验大小，超限文件会白传；用桌面端同款 `GET /v1/upload/config` 预检，取不到时跳过 |
| S2 | D3、§4.1 | Git Bash / MSYS2 拖入的 `/c/…` 路径转盘符（仅 `win32` + `MSYSTEM`） |
| S3 | §4.3、§4.6 | 发送前失败的回合收尾 `abortRound()`：`startRound` 之后没人调 `finish` 时 spinner 会一直转 |
| S4 | D8、§4.1 末、§7 | 图片走文件引用的前提（视觉模型、多一次工具调用）与 LOCAL 无提示段的口径 |
| S5 | §4.6、§2.3 | 追问事件的处理与提示、重连后刷新 |
| S6 | §4.6、§8.4 | `phase` 取值结案、`IDLE` 归为空闲、台账取首条的展示口径 |
| S7 | §2.2、§4.1、§7、§8 | 「不做」补通配符、上传进度与取消、子代理等待审批提示；`clear` 同名文件的写法、去重键大小写、`createdAt` 时区 |
