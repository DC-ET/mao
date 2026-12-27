# 提案：mao-agent 交互式终端补齐 —— 附件输入与子代理可见

> mao-agent 是 README 列出的一等客户端，作为 LOCAL 执行端（`local --serve`、中继终端、技能同步）一直在持续跟进，但交互式 REPL 停在「纯文本对话」：发消息帧里的 `images` 是写死的空数组，整个 `agent-cli/src` 没有一行上传 / 附件代码——终端里没法把一张报错截图、一份 Excel 交给 Agent，CLOUD 模式下连本地文件都引用不了；后台子代理与边路任务创建时只打一行「本 CLI 不 attach」，跑完没有提示，要等主代理的下一段正文才知道结果。桌面端对应的两条链路早已成熟：文件上传到会话 runtime 后以 `@{绝对路径}@` 引用随消息发出，LOCAL 直接引用本机路径，图片走 `images[]`；子代理列表也有现成 REST。本提案只在终端侧接入这些既有接口，补 `/attach` 与 `/subagents` 两条命令和一行状态提示；不改 WS 协议、不动后端与桌面端。

- 状态：已实施（2026-12-26，按评审修订后的技术方案落地，见其 §9 评审记录）
- 日期：2026-12-26
- 技术方案（已评审并实施）：[docs/plan/2026-12/2026-12-26-mao-agent-attach-and-subagents-technical-design.md](../../plan/2026-12/2026-12-26-mao-agent-attach-and-subagents-technical-design.md) —— 设计与评审阶段修正了本提案 6 处口径（附件放在 REPL 层而不进 `session-runner`、空正文不放行、子代理刷新由 WS 事件触发而非纯轮询等），见该文档 §0「与提案的差异」与 §9「评审记录」
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 2-3 人日；0 迁移；0 后端；agent-cli 约 300 行 + 单测：2 条斜杠命令、待发附件解析与拼接、REST 客户端 2 个方法、状态行与子代理提示）
- 关联：`agent-cli/src/session/session-runner.ts`（`sendMessage` 写死 `images: []` :393-404）、`agent-cli/src/ui/slash-complete.ts`（命令表 :11-29）、`agent-cli/src/tui/ink-renderer.ts`（子代理提示 :440-445）、`desktop/src/utils/chatFileUpload.ts`（CLOUD 附件链路 :21-60）、`backend-ts/src/file/file.routes.ts`（`upload-incoming` :201）、`backend-ts/src/session/session.routes.ts`（子代理列表 :848）

## 1. 背景与现状

| 场景 | 现状 | 代码证据 |
|---|---|---|
| 消息发送 | `send_message` 帧带 `images` 字段，CLI 恒发 `images: []` | `agent-cli/src/session/session-runner.ts:393-404` |
| 附件 / 上传 | CLI 全源码无上传、附件、multipart 代码 | `agent-cli/src` 搜索 `upload|attachment|/files/|multipart|FormData` 零命中 |
| 斜杠命令 | 15 条：help / session / resume / model / todo / context / verbose / thinking / queue / cancel / clear / copy / agent / exit / quit；无附件、无子代理 | `agent-cli/src/ui/slash-complete.ts:11-29`、`agent-cli/src/repl/repl.ts:230-388` |
| 子代理 / 边路任务 | 创建时只打印「本 CLI 不 attach」；无列表、无完成提示 | `agent-cli/src/tui/ink-renderer.ts:440-445` |
| 桌面：CLOUD 文件附件 | `POST /v1/files/upload-incoming`（multipart `file` + `sessionId`）→ 返回 `absolutePath` → 消息文本追加 `@{absolutePath}@` | `desktop/src/utils/chatFileUpload.ts:21-60`、`backend-ts/src/file/file.routes.ts:201` |
| 桌面：LOCAL 文件附件 | 文件不出本机，拷贝到 `~/.mao/attachments/` 后以绝对路径引用 | `desktop/src/utils/chatLocalAttach.ts:19-20` |
| 桌面：图片 | `GET /v1/upload/config` 判存储模式；本地上传走 `POST /v1/files/upload`，对象存储走票据直传；结果 URL 填入 `images[]` | `desktop/src/utils/imageUpload.ts:11-53`、`desktop/src/utils/storageMode.ts:19-30`、`file.routes.ts:226`、`config/upload.routes.ts:6` |
| 子代理列表 REST | `GET /v1/sessions/:id/subagents` 现成 | `backend-ts/src/session/session.routes.ts:848` |
| CLI REST 客户端 | 仅登录 / Agent / 模型 / 会话 / 消息 / 云项目，无上传、无子代理 | `agent-cli/src/rest/rest-client.ts:55-107` |
| 会话创建时机 | 交互模式延迟到第一条消息才建会话 | `skills/mao-cli/reference/mao-agent.md:134` |

文件变更不是缺口：`file_change` 事件已逐条打印 `±行数 路径`（`ink-renderer.ts:391-393`），回合结束另有汇总（`:498-501`）。

## 2. 目标 / 非目标

**目标**

1. **`/attach <路径…>`**：把本机文件登记为「待发附件」，随下一条消息一起发出。
   - CLOUD：发送时逐个 `POST /v1/files/upload-incoming`，成功后按桌面同一规则把 `@{absolutePath}@` 追加到正文末尾（有正文则换行追加，多个引用以空格相连）。单个文件失败不阻断发送，行内提示文件名与原因，该文件不随消息发出。
   - LOCAL（`--local`）：不上传，直接以 `@{绝对路径}@` 引用原路径；文件不存在或不是普通文件时当场报错。
   - 路径支持 `~` 展开与相对当前目录；终端拖入文件带上的引号与转义自动去掉。
2. **待发附件可见可撤**：`/attach` 无参数列出；`/attach clear` 清空；状态行显示附件数。首条消息发出后清空；首条消息发出前切换会话则清空并提示。
3. **子代理可见**：`/subagents` 打印当前主会话的子代理（序号、标题、角色、状态、耗时），数据取 `GET /v1/sessions/:id/subagents`。收到 `subagent_session_created` 时在现有提示后追加「/subagents 查看」；存在运行中的子代理时状态行显示「子代理 N 运行中」，任一子代理进入终态时打一行「子代理『标题』已完成 / 失败」。主会话进入终态或切换会话即停止刷新。
4. **`/help` 与文档同步**。

**非目标**

- 不做图片标注 / 裁剪、剪贴板截图粘贴（终端无图形界面）。
- 不做子代理 / 边路任务的 attach、切换与详情流；`/resume` 仍只列主会话。
- 不做编辑重发、Fork、引用溯源；文件变更维持现有摘要口径。
- 不改 WS 协议、后端、桌面端；不新增端点（全部复用桌面已在用的接口）。
- 非交互模式不变：`-p` / CI / `local --serve` 不提供 `--attach` 之类参数。
- 图片 v1 一律按文件引用处理（Agent 用读文件工具查看，上限沿用服务端校验），不走 `images[]`。

## 3. 与已落地 / 已否决方向的边界

| 方向 | 本提案为何不是它 |
|---|---|
| Electron 壳补完（批次 16 已落地，含 LOCAL 附件） | 那是桌面壳的本地附件；本提案是终端端同一能力的入口，复用其引用拼接规则 |
| 输入效率包（批次 28 已立项） | 那是桌面输入区的富文本粘贴与标注；终端不做标注，不重叠 |
| 后台子代理异步唤醒（已落地） | 不改执行与唤醒语义，只补终端侧的展示 |
| 子代理增量同步与半成品回拷（批次 21 否决） | 不涉及任何文件同步 |
| 失败任务重跑（批次 21 否决） | 不涉及续跑 |

## 4. 方案设计

- **待发附件状态**：`session-runner` 增加 `pendingAttachments`（仅交互模式写入）。`sendMessage` 前按模式解析为引用文本拼到 `content` 末尾，规则与桌面 `uploadPendingFiles` 一致。会话未创建时只登记不上传，发送时再上传——兼容「延迟到第一条消息才建会话」。
- **REST**：`rest-client.ts` 新增 `uploadIncomingFile(sessionId, absPath, name)`（multipart，沿用既有鉴权与超时）与 `listSubagents(sessionId)`。
- **路径处理**：展开与去引号放在 `util/` 下的纯函数（兼容 `~/a.png`、`./x.xlsx`、`"/path/with space/f.csv"` 与 `\"` 转义），单文件大小沿用服务端 `/files/upload-incoming` 的既有校验，CLI 不另设阈值。
- **子代理刷新**：`ink-renderer` 在 `subagent_session_created` 后启动一个有界轮询（5 秒一次，最长 30 分钟），只在状态变化时输出一行；`/subagents` 触发一次即时拉取并完整打印。
- **回归控制**：非交互模式与 `local --serve` 不经过新逻辑；没有待发附件时 `sendMessage` 载荷与现状完全一致（`images: []`、`content` 原样）。

## 5. 改动面

| 端 | 改动 |
|---|---|
| agent-cli | `ui/slash-complete.ts`（两条命令的补全与帮助）、`repl/repl.ts`（分发）、`session/session-runner.ts`（待发附件解析与拼接）、`rest/rest-client.ts`（两个方法）、`tui/ink-renderer.ts`（状态行与子代理提示）、`util/` 路径纯函数；单测 |
| backend-ts / admin / desktop | 无 |
| 文档 | `skills/mao-cli/reference/mao-agent.md` 斜杠命令表与 REPL 说明；`changelog/unreleased/` 碎片 |

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 上传失败或超时让发送卡住 | 逐文件串行；单文件失败只提示不阻断；沿用 REST 客户端既有超时；每个文件打印大小与结果 |
| 大文件没有进度 | 终端不便画进度条：打印「上传中 name（xx MB）」，完成后打勾；超限失败原样展示服务端原因 |
| LOCAL 引用原路径后文件被改动 | 与桌面 LOCAL「拷贝到 ~/.mao/attachments」不同，CLI 不拷贝：发送前校验存在性，发送后按既有文件引用语义处理 |
| 子代理刷新打断流式输出 | 只在状态变化时打一行；完整列表仅 `/subagents` 打印；会话终态即停 |
| 首条消息前 `/attach` | 只登记路径；此时切会话则清空并提示，不悄悄带去别的会话 |

## 7. 待决策点

1. **LOCAL 是否与桌面一致拷贝到 `~/.mao/attachments/`**：建议 v1 不拷贝（终端用户给的就是确切文件，拷贝反而让人找不到实际发出的是哪份）。
2. **图片是否 v1 就走 `images[]`**：本地上传模式只需多调一次 `POST /v1/files/upload`，非视觉模型也能收到图；对象存储直传模式需实现票据直传，建议列为 P2。

## 8. 测试要点

1. 路径：`~` 展开、相对路径、带引号 / 反斜杠转义的拖入路径、不存在的文件。
2. 拼接：有正文 / 无正文、多文件、部分上传失败（失败文件不进正文且有提示）。
3. 没有待发附件时 `sendMessage` 载荷与现状逐字节一致。
4. LOCAL：不上传、引用为绝对路径；CLOUD：调用 `/files/upload-incoming` 并使用返回的 `absolutePath`。
5. 子代理：`/subagents` 输出；刷新只在存在运行中子代理时启动，终态停止。
6. 回归：`cd agent-cli && npm run build && npm test`、`bash scripts/agent-cli-e2e.sh`。
