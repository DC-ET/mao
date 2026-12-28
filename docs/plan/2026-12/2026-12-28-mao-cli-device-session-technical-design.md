# mao-cli 通用会话能力补齐（设备查询 / 创建会话 / 发送消息 / 提问回答）技术方案

- 日期：2026-12-28（设计）
- 状态：已评审（需求与技术路径均可行）；评审发现的缺口已直接修正补充，待实施
- 评审范围：本轮仅评审/修正方案文档，不进入功能开发
- 关联代码：
  - `skills/mao-cli/lib/commands/session.js`、`skills/mao-cli/lib/cli.js`、`skills/mao-cli/reference/session.md`
  - `backend-ts/src/session/session.routes.ts`、`backend-ts/src/session/session-vo.ts`
  - `backend-ts/src/session/ws/streaming-ws-handler.ts`（消息发送、提问回答）
  - `backend-ts/src/harness/tool/tool-dispatcher.ts`、`backend-ts/src/harness/tool/ask-user-questions-registry.ts`
  - `backend-ts/src/harness/tool/tool-call-context.ts`、`backend-ts/src/harness/core/agent-loop.ts`
  - `backend-ts/src/app-routes.ts`、`backend-ts/src/common/error-code.ts`
  - `backend-ts/src/device/device.routes.ts`、`backend-ts/src/device/device.service.ts`
  - `desktop/src/composables/useChat.ts`、`desktop/src/stores/session/messages.ts`、`desktop/src/components/chat/ToolCallCard.vue`

## 0. 结论与决策记录

目标不是「设备专用命令」，而是补齐 `mao-cli` 的通用会话链路：设备查询是配套能力，创建会话与发送消息对 CLOUD 和 LOCAL（本机或指定设备、任意允许的工作区）同一套命令。

| # | 议题 | 定稿 |
|---|---|---|
| D1 | 设备命令 | `mao device list / rename / workspaces`，只封装现成的 `/v1/users/me/devices*` 接口，不改服务端设备逻辑 |
| D2 | 创建会话默认审批 | 只改 CLI：`mao session create` 未显式传 `--permission-level` 时默认上报 `PROXY`（替我审批）；后端默认值不动。切换审批模式沿用已有 `mao session update --permission-level` |
| D3 | 发送消息 | 不做 WebSocket。后端新增 `POST /v1/sessions/:id/messages`，受理成功即返回（异步），CLI 可选 `--wait` 轮询 `session get` 等终态 |
| D4 | CLI 创建信息 | `session create` 未传 `--source` 时按 `cli` 上报；本机存在 `~/.mao/agent-cli/device.json` 时自动填 `currentDeviceId`（仅在 `--target-device-id` 相同时触发已有本机工作区豁免） |
| D5 | 提问可发现 | `requestId` 直接对齐 `toolCallId`（缺失、非法字符或超长才回退随机 UUID）；`GET /v1/sessions/:id` 增加 `pendingQuestions`；`GET /v1/sessions/:id/messages` 最新页让待答问题可见，不产生重复卡片；同时修正前端/管理端工具调用解析对 `function` 形态 `status` 的忽略 |
| D6 | 提交回答 | 新增 `POST /v1/sessions/:id/questions/:requestId/answer`，与 WS `ask_user_questions_result` 共用同一完成路径与广播副作用；`requestId` 路径参数由 CLI URL 编码 |
| D7 | 进程重启 | 待答问题与等待 Promise 仍在内存 registry，不落库。后端重启后旧提问不可补答，会话走既有失败恢复；本方案不解决跨重启续答 |
| D8 | 既有消费方 | `session get` 新增字段为加法；`messages` 只在最新页叠加/标注待答信息。桌面端需避开与 WS 待答面板重复，其余调用方按只读容忍原则回归 |

## 1. 要做 / 不做

### 1.1 要做

1. `mao device list`、`device rename`、`device workspaces` 三个命令及对应文档。
2. `mao session create`：默认 `PROXY`、默认 `source=cli`、本机 `currentDeviceId` 自动探测。
3. 后端 `POST /v1/sessions/:id/messages`（异步受理、校验、落库、提交执行、向既有订阅端广播事件）。
4. `mao session send --id <id|current> --content <文本> [--wait] [--timeout]`：默认异步返回，`--wait` 轮询到终态。
5. `requestId = toolCallId`；`session get` 输出 `pendingQuestions`；`messages` 最新页体现待答问题（标 running / 缺失时补合成消息）。
6. 后端 `POST /v1/sessions/:id/questions/:requestId/answer` 与 `mao session answer --id <id|current> [--request-id] --answers <JSON> [--wait]`。
7. 同步 `skills/mao-cli/` 文档、README 相关描述、changelog 碎片；补单测与 CLI 单测。

### 1.2 不做

- 不把消息发送、审批投票、提问回答接进 WebSocket 客户端模式，CLI 不维护长连接。
- 不做交互式审批投票、不做排队消息的定向等待（见 §3.2 边界）、不新增 `session messages` 命令；CLI `session send` 首版只发文本，不暴露 `images` / `localSkills` / `agentsMdContent`（后端请求字段保留，后续可加）。
- 不改后端 `createSession` 的 `permissionLevel` 默认值（仍是 `READ_ONLY`），其他客户端不受影响。
- 不改设备登记/移除/管理后台在线设备页，不做设备删除命令。
- 不把待答问题落库，不做后端重启后的续答。
- 不改 WS `send_message` / `ask_user_questions_result` 的协议与字段；WS 路径继续可用。
- 不新增 `session wait` 独立命令；阻塞等待只是 `send` / `answer` 的可选开关。

## 2. 现状

| 环节 | 现状 |
|---|---|
| 设备 REST | `GET/PATCH/DELETE /v1/users/me/devices*` 已有，设备列表含在线态、默认工作区、可远程创建标记；`mao-cli` 完全未封装 |
| 会话创建 | `mao session create` 支持 `--target-device-id/name`、`--current-device-id`、`--source`，但默认 `permissionLevel` 省略由后端落 `READ_ONLY`，且不自动填 `source/currentDeviceId` |
| 发送消息 | 只有 WS 帧 `send_message`（`StreamingWsHandler.handleSendMessage`）：校验、排队/占位、保存 USER 消息、`user_message_saved` 事件、提交执行、代际广播。REST 没有入口 |
| LOCAL 路由 | 发送时 `prepareLocalTarget` 先看内存/DB 绑定的 `targetDeviceId`，无绑定才依赖 WS 连接认领；HTTP 无连接身份，不能走惰性认领 |
| 会话状态 | `GET /v1/sessions/:id` 已有 `phase`、`running`、`pendingApprovalCount`、`pendingQuestionCount`、`dispatch`、`targetDeviceOnline` |
| 消息列表 | `GET /v1/sessions/:id/messages` 由 DB 读出；事务①（两段式落库）在工具执行前已落 ASSISTANT(toolCalls) 行，等待提问期间这条 `ask_user_questions` 调用其实已在库里；但 `MessageVO.toolCalls` 仍是 OpenAI 形态的 JSON 字符串（条目 `{ id, function: { name, arguments }, summary? }`），没有 running 状态；`requestId` 是 dispatch 时的随机 UUID，与 `toolCallId` 无关 |
| 管理端待答补丁 | `admin-session` 最新页先用 `toPendingAskUserQuestionsMessageVOs` 追加合成消息，又追加 `toInFlightToolCallsMessageVOs`（`InFlightToolRegistry` 在等待提问期间也会登记该 `ask_user_questions` 调用），与事务①落库行存在重复；本次统一收口 |
| 前端工具调用解析 | `desktop/src/utils/chatMessage.ts` 与 `admin/src/views/session/utils/chatMessage.ts` 的 `normalizeApiToolCall` 在条目为 `function` 形态时只取 `overrides?.status`，会忽略条目自身的 `status: 'running'`；仅给库中存量条目补 `status` 不会生效 |
| 提交回答 | 只有 WS 帧 `ask_user_questions_result`：`registry.complete` 后广播 `ask_user_questions_cancelled`、`session_status`、`session_list_update` 与树信号 |
| 消费方 | 桌面端通过 WS 的 `ask_user_questions` 渲染 QuestionPanel；契约 `MessageVO.id` 已允许 `number \| string`；`agent-cli` / `mao-cli` 读取消息列表 |

## 3. 后端方案

### 3.1 `requestId = toolCallId`（不新增迁移）

- `ask-user-questions-registry.ts` 的 `register(sessionId, questions, metadata, preferredRequestId?)`：仅当 `preferredRequestId` 是非空字符串、长度 ≤128 且匹配安全字符集 `^[A-Za-z0-9._:-]+$` 时采用，否则回退随机 UUID；若 `(sessionId, requestId)` 已在等待（模型极端复用同一 id），记 warn 并回退随机值。采用安全字符集的额外原因：`requestId` 会成为 REST 路径参数、飞书卡片 action value、任务通知 eventKey，工具调用 id 来自模型/网关，不能假设它不含 `/`、`?`、控制字符或过长。`complete/getPendingForSession` 不变。
- `tool-dispatcher.ts` 的 `dispatchAskUserQuestions`（`:559`）：`const requestId = this.askUserQuestionsRegistry.register(sessionId!, questions, metadata, ToolCallContext.getToolCallId())`。`AgentLoop` 在 `executeToolCalls -> runOne` 已用 `ToolCallContext.run(tc.id, ...)` 包裹（`:1027`），且 `tc.id` 缺失时在流拼接阶段合成 `call-<uuid>`，正常非空；由 registry 统一做空值/非法值/碰撞回退。
- 影响面：WS `ask_user_questions` 帧、飞书提问进度卡、桌面 `sendAskUserQuestionsResult` 都只把 `requestId` 当不透明字符串，改值不改协议；`session_vo.ts` 的 `MessageVO.id` 注释只说明消息主键允许数字/`pending-ask-*` 字符串，**不构成 `requestId` 取值依据**，安全性以本条安全字符集/长度约束为准。回退随机 UUID 时，库中 `toolCalls[].id` 与新 `requestId` 不一致，§3.4 自动走合成消息兜底。单测覆盖显式 id 命中、空值回退、非法字符/超长回退、同会话碰撞回退。

### 3.2 `POST /v1/sessions/:id/messages`

- 路径与现有 `GET /v1/sessions/:id/messages` 对称；鉴权、属主校验、审计沿用现有用户 REST 拦截器与 `requireOwnedSession`，不新增权限码。路由在 `session.routes.ts` 注册，内部通过 `SessionRouteDeps` 注入 `sendSessionMessage` 回调调用 `StreamingWsHandler` 暴露的核心方法（`app-routes.ts` 已有 `wsHandler`，与 `hasDeviceConnection` / 后续 `answerSessionQuestion` 同款回调注入；HTTP 层不直接依赖 WS 实现）。
- 请求体沿用 WS `send_message.data` 的字段子集：`{ content: string, eventId?: string, images?: string[], modelId?: number, localSkills?: unknown, agentsMdContent?: string }`。校验口径对齐 WS（`content` 非空或 `images` 非空；图片数量/视觉模型校验照旧，仅 REST 校验失败抛 `BusinessException`；`content` 类型不符先按 `PARAM_INVALID` 处理）。
- 成功响应 `Result<{ sessionId, eventId: string | null, messageId: number | null, executionId: string, queued: boolean, queueId?: number }>`：受理并提交后即返回，不等执行完成。`eventId` 回显本次传入值（未传为 `null`，执行 id 看 `executionId`）；`messageId` 在直接受理时是落库 USER 消息 id；排队时为 `null` 并返回 `queueId`（取 `messageQueueService.enqueue` 返回项的 `id`）。
- 实现落点：把 `handleSendMessage` 的 WS 无关核心抽为 `sendSessionMessage(input: { userId, sessionId, data, clearTodos: true, reportMissingLocalExtras?: boolean }) -> Promise<SessionSendResult>`，不依赖 `socket`；错误以结构化 `{ ok: false, code, message, details? }` 返回。核心只保留对所有订阅端可见的副作用：预算准入、`session_already_running` 时入队（有 dispatch 时）、USER 消息落库、`user_message_saved`/队列事件广播、`prepareMessage`、cancel flag 与提交执行、相位推进 `promotePhaseToRunning`。
- **错误帧绝不能由 HTTP 路径广播**：`requireOwnedSession` 失败、校验分支（视觉/图片数量/LOCAL 离线等）、`busy()` 无 dispatch、`submitExecution` 线程池拒绝这几处原本会调用 `registry.send(userId, wsEvent('error' | 'session_already_running' ...))`，抽取后必须改为返回结构化错误；由 WS 适配器保持原样发帧（`handleSendMessage` 的既有 WS 行为不变），由 REST 适配器抛对应 `BusinessException`。否则 CLI 发一条非法消息会让用户所有桌面端弹出幽灵报错。
- 错误码建议（落地时按 `error-code.ts` 最新顺延）：`QUESTION_NOT_PENDING`（建议 3067）、`SESSION_ALREADY_RUNNING`（建议 3068，无 dispatch/无法入队时忙碌）；其余复用既有码：属主/不存在沿用会话鉴权错误，预算超限复用 `BUDGET_EXCEEDED`，模型不支持图片/图片超限/目标设备离线/未绑定设备用 `PARAM_INVALID` 并透传中文原因（若后续需要 CLI 程序化区分再拆独立码）。
- 响应返回前必须完成相位推进（直接受理时执行已提交且相位已推进为 RUNNING），保证紧跟的 `session get` 不会读到旧 `IDLE`，`--wait` 第一次轮询即语义正确。
- LOCAL 会话：HTTP 路径没有连接身份，不走 WS 的惰性认领。要求先解析到明确绑定设备（`resolveTarget(sessionId)?.deviceId ?? session.targetDeviceId` 非空；若仅 DB 有 `targetDeviceId` 而 registry 缓存未同步，先 `setTargetForSession` 同步），且 `hasDeviceConnection(userId, deviceId)` 在线；**不能只靠 `localToolSessionRegistry.isConnected(sessionId)` 判定**——未绑定会话在 registry 里会回退到「用户级任一本地连接在线」而放行历史广播路径。未绑定旧会话直接返回明确错误（「该历史本地任务未登记执行端，请先在桌面客户端打开一次完成登记」），不广播假执行。CLOUD 走既有逻辑。
- LOCAL 扩展信息的缺省语义：WS 侧保持现状（每次按上报值 `report`，缺省即清空）；REST 侧 `localSkills` / `agentsMdContent` 字段省略时**不调用 report**，保留桌面端此前上报的值，避免 CLI 远程给 LOCAL 会话发消息时把本地技能 / AGENTS.md 注入清掉；显式提供时才更新（`reportMissingLocalExtras` 参数区分两种口径）。CLI 首版不提供这两个字段。
- 并发/忙碌：直接受理、排队、服务器繁忙拒绝三种结局与 WS 完全一致；REST 排队成功返回 `queued:true` + `queueId`，无队列能力/提交被线程池拒绝返回业务错误码，不向桌面端广播本次 HTTP 调用的 `error` 帧。
- 排队边界：`--wait` 只在 `queued=false`（本次消息直接启动执行）时轮询；返回 `queued=true` 时 CLI 打印排队结果并结束等待，不通过 queueId 追排队任务（后续有需要再加）。

### 3.3 `GET /v1/sessions/:id` 增加 `pendingQuestions`

- 仅详情接口（`GET /v1/sessions/:id`）返回新增字段，列表/分组接口仍只带 count，避免列表膨胀。
- 形状：`pendingQuestions: Array<{ requestId: string; questions: unknown[]; metadata: Record<string, unknown> | null }>`，来自 `askUserQuestionsRegistry.getPendingForSession(id)`；无待答时为 `[]`。`pendingQuestionCount` 保留，口径不变。仅返回当前会话自身的待答项，不含边路/子代理（它们的 `treePendingQuestionCount` 语义不变）。
- 来源为内存态：字段含义是「当前进程里正在等待回答的问题」，与 `pendingQuestionCount` 一致；后端重启后自然为空。

### 3.4 `GET /v1/sessions/:id/messages` 体现待答问题

- 只在最新页派生：用户端未传 `beforeMessageId / aroundMessageId / afterMessageId`，管理端未传 `beforeMessageId`（管理端当前没有 around/after）；翻页时不做。
- 现状纠正：`MessageVO.toolCalls` 目前是库中 JSON 字符串（条目 OpenAI 形态 `{ id, function: { name, arguments }, summary? }`），`toMessageVO` 未展开成 `{ name, input }`；现有 `toPendingAskUserQuestionsMessageVOs` 生成的是扁平形态 `{ id, name: 'ask_user_questions', input, summary, status:'running' }` 的 JSON 字符串。共享 helper（`session-vo.ts`）必须同时解析字符串/数组、识别两种条目形态，并保持 `MessageVO.toolCalls` 仍回序列化为 JSON 字符串（不改既有契约形态）。
- 新增共享 helper（输入 `MessageVO[]` 与 `pending`），行为：
  1. 若 `pending.requestId` 命中本页某条 ASSISTANT 消息 `toolCalls` 条目的 `id`（事务① 已落库且 `requestId=toolCallId` 时天然命中）：给该条目补 `status: 'running'`、`summary: '向用户提问（等待回复，N 个问题）'`，不追加新消息。**同时必须修改 `desktop/src/utils/chatMessage.ts` 与 `admin/src/views/session/utils/chatMessage.ts` 的 `normalizeApiToolCall`：`function` 分支也要读取条目自身的 `tc.status`**（现只读 `overrides?.status`，否则 `status` 标注被忽略）；或者 helper 在输出时把命中条目规范化为扁平形态——推荐前者，避免改动既有存储载荷。
  2. 仅对**未命中的** `pending` 子集调用 `toPendingAskUserQuestionsMessageVOs(unmatched)`，追加一条 `id: pending-ask-${unmatched[0].requestId}` 的伪消息；不要把已命中的 pending 也传给该函数造成双份。未命中场景包括事务①落库失败降级、旧数据、requestId 回退随机值、或分页窗口未包含该行。
- 用户端路由在 `enrichMessageSenders` 之后叠加 helper（伪消息不在 `visibleMessages` 中，先叠加会造成发送人数组错位）；管理端用 helper 替换现有 `toPendingAskUserQuestionsMessageVOs` 追加逻辑，并**从 `toInFlightToolCallsMessageVOs` 中排除 `ask_user_questions`（或至少排除本页被 pending 命中的 id）**，因为 `InFlightToolRegistry` 在等待提问期间同样登记了该调用，否则会是「事务①行 + in-flight 合成行 + pending 合成行」重复。
- 待答问题内容位置：库中标注行的参数在 `function.arguments` JSON（解析后为 `input.questions`），合成行直接在 `input.questions`；桌面/管理端现有 `normalizeApiToolCall` 会把 `function.arguments` 转成 `input`，CLI 与直接消费 REST 的脚本需同时兼容两种形态（解析失败时仅展示状态摘要，不崩）。
- 桌面端 `useChat`/消息 store 入库时忽略 `pending-ask-*` 伪消息与底层工具卡展示；但若最新页存在 running 的 `ask_user_questions`（或伪消息）且当前 WS 待答列表没有该 `requestId`，按 `requestId` 调 `appendAskQuestion` 恢复 `QuestionPanel`，保证刷新/弱网下仍可作答；正常 WS 待答（含订阅重放）已存在时按 `requestId` 去重。

### 3.5 `POST /v1/sessions/:id/questions/:requestId/answer`

- `requestId` 走路径参数，CLI 必须 `encodeURIComponent`；后端 `pathParam` 解码后再按 §3.1 安全字符集校验（非法值按 `QUESTION_NOT_PENDING` 或 `PARAM_INVALID` 返回，不进入 registry 查询）。
- 请求体 `{ answers: Array<{ question?: string; selectedLabels?: string[]; customInput?: string | null }> }`；只做 JSON 形状校验（非数组/元素非对象/字段类型明显不符 → `PARAM_INVALID`），不做问答语义完整性校验，沿用 WS 口径；不新增数据库表或字段。
- 成功：`Result<{ requestId, answered: true }>`；`requireSessionOwner` 先做属主校验（与既有用户会话接口同口径，越权/不存在按既有错误返回）。
- 失效（不存在、已回答、已取消、后端重启过、requestId 非法）：返回新错误码 `QUESTION_NOT_PENDING`（建议 3067，按落地时最新顺延；文案「问题已失效或已回答」）。并发两个回答只有一个 `registry.complete` 成功，另一个得到该错误。
- 完成路径与 WS 共用：在 `StreamingWsHandler` 抽出公开方法 `completeAskUserQuestions(sessionId, requestId, answers): Promise<'answered' | 'not_pending'>`，**只做** `registry.complete` + 广播 `ask_user_questions_cancelled`、`session_status(RUNNING, executionId)`、`session_list_update(RUNNING)` + `treeSignalPublisher.publishForSession`，不做属主校验/不发 WS 错误帧（由调用方前置校验：WS 的 `handleAskUserQuestionsResult` 保持现有 `requireOwnedSession`；REST 路由用 `requireSessionOwner`）。等待方 `waitForAnswer` 自然恢复后，tool-dispatcher 现有收尾会抑制待发通知、清理飞书表单并 publish 树信号，不需要 REST 重复处理。
- REST 通过 `SessionRouteDeps` 新增回调 `answerSessionQuestion` 注入，`app-routes.ts` 注入 `wsHandler.completeAskUserQuestions`（与 `sendSessionMessage` 同款回调注入，HTTP 层不直接依赖 WS 实现）；WS `handleAskUserQuestionsResult` 委托同一方法，`false` 仍静默。

## 4. CLI 设计（`skills/mao-cli`）

新增 `lib/commands/device.js` 并在 `cli.js` 注册 `device`、在全局帮助的模块清单补充 `device`；`session.js` 增补 `send`/`answer` 子命令与帮助文本，统一走既有 `request()` / `outputResult()` / `createCliError()`。会话子命令沿用既有 `--id` 风格并复用 `requireSessionId`（支持 `current` 读取 `MAO_SESSION_ID`）；**不要用位置参数接内容**：`parseArgs` 会把 `--` 开头的 token 当选项，`mao session send 12 --hello` 会被吞成 flag；`--content=--hello` 可安全传递以 `-` 开头的文本。

| 命令 | 请求与行为 |
|---|---|
| `mao device list [--current-device-id <id>]` | `GET /v1/users/me/devices`（query `deviceId` 可选，对应后端计算 `current`），原样输出 `localDevices` 与 `onlineClients` |
| `mao device rename <deviceId> --name <新名称> [--current-device-id <id>]` | `PATCH /v1/users/me/devices/:deviceId`（query `deviceId` 可选即当前设备），body `{ deviceName }`，`deviceName` 必填且非空，长度/归一化由后端校验（1～64、NFC），错误直接透传 |
| `mao device workspaces <deviceId>` | `GET /v1/users/me/devices/:deviceId/local-workspaces`，返回该设备已有工作区与默认目录 |
| `mao session create` | 未传 `--permission-level` 时 `body.permissionLevel = 'PROXY'`；未传 `--source` 时 `source = 'cli'`；未传 `--current-device-id` 且本地存在 `~/.mao/agent-cli/device.json` 时读取其 `id`（按 agent-cli 同款 `^[A-Za-z0-9_-]{1,64}$` 校验后填入；文件不存在/JSON 解析失败/字段缺失或非法均忽略，不影响请求）；显式传值一律优先，现有参数校验不变。仅 LOCAL 创建会使用 `currentDeviceId` 触发本机工作区豁免，CLOUD 由后端忽略 |
| `mao session send --id <会话 id\|current> --content <文本> [--event-id <id>] [--model-id <n>] [--wait] [--timeout <sec>]` | `POST /v1/sessions/:id/messages`，body `{ content, eventId?, modelId? }`；本地校验 `content` 非空（除非未来支持图片）。`eventId` 可选，未传由后端 `prepareMessage` 生成 `executionId`，CLI 不默认伪造；显式传 `--event-id` 原样透传。默认输出受理结果并退出 0；`--wait` 进入轮询 |
| `mao session answer --id <会话 id\|current> [--request-id <rid>] --answers <JSON> [--wait] [--timeout <sec>]` | 未传 `--request-id` 时先 `GET /v1/sessions/:id`：`pendingQuestions` 恰好 1 条则取它，0 条报错「当前没有待回答问题」，多条要求显式指定；`--answers` 必须是 JSON 数组，解析失败本地报错。然后 `POST /v1/sessions/:id/questions/:requestId/answer`（requestId `encodeURIComponent`），成功输出 `{ requestId, answered: true }`；`--wait` 继续轮询 |

- `--wait` 轮询器（供 `send`/`answer` 复用，纯 CLI 侧实现，不新增后端接口）：每 2 秒 `GET /v1/sessions/:id`，`--timeout` 单位为秒、默认 600、`0` 表示不限时。判定顺序：`pendingQuestions` 非空，或 `pendingApprovalCount > 0`，或 `phase === 'WAITING_APPROVAL'` → 输出待处理信息（非 `--json` 文本 / `--json` 结构化对象）并退出码 `3`，提示用 `mao session get --id <id>` 取 `requestId` 后 `session answer` 或到对应端处理审批；`phase === 'COMPLETED'` → 取最新一页 `messages` 中最后一条可见 ASSISTANT 非空文本（跳过 `pending-ask-*` 伪消息与工具行）作为 `lastMessage` 一并输出，退出码 `0`；`phase` 为 `FAILED` / `CANCELLED` → 输出 `failureReason` 等并退出码 `1`；`phase` 为 `RUNNING` / `RESUMING` / `IDLE` / `CANCELLING` 且无待处理 → 继续轮询；超时退出码 `124`。收到 `queued: true` 时不进入等待，直接输出受理结果并提示已排队。轮询中的等待日志走 stderr，避免污染 `--json` 的 stdout。
- 退出码约定沿用既有：`0` 成功、`1` 业务/参数错误、`3` 需要人工介入、`124` 超时。
- 文档同步补充（当前文档存在过期表述，必须一并改）：`skills/mao-cli/lib/cli.js` 的 `GLOBAL_HELP` 去掉「明确不支持：消息发送」并保留「消息队列写操作 / WebSocket Agent 运行」；`skills/mao-cli/SKILL.md` 第 65 行附近「不要发送对话…用 mao-agent」改为「交互式流式对话用 mao-agent；`mao session send/answer` 支持异步发送与提问回答，不维护 WS」，第 77 行附近「设备清单 CLI 暂不封装」改为指向 `device`；`reference/session.md` 增加 send/answer 与 `pendingQuestions` 说明；新增 `reference/device.md` 并在 `SKILL.md` 路由表登记；同步 README 与 changelog 碎片。

## 5. 既有消费方影响与同步调整

| 消费方 | 影响 | 调整 |
|---|---|---|
| 桌面端 / Web / 安卓（共用前端） | `messages` 多出标注为 running 的 `ask_user_questions` 或 `pending-ask-*` 合成消息；`session get` 多 `pendingQuestions` | `desktop/src/utils/chatMessage.ts` 的 `normalizeApiToolCall` 在 `function` 分支读取条目自身 `tc.status`（与 `override` 优先级明确）；`useChat`/消息 store 入库忽略 `pending-ask-*` 伪消息（WS 的 QuestionPanel 仍是实时待答主入口），但最新页 running 的 ask 条目在无 WS 待答时按 `requestId` 调 `appendAskQuestion` 恢复面板，已有则不重复；`ToolCallCard`/`ToolCallGroup`/`runIndicator` 对无结果且 running 的 `ask_user_questions` 不渲染常规工具卡、不计入工具数（等待态统一由 QuestionPanel 承担）；补 store 去重与解析单测 |
| 管理端会话详情 | 同样走最新页待答叠加，现有 `toPendingAskUserQuestionsMessageVOs` + `toInFlightToolCallsMessageVOs` 可能重复 | 改用 §3.4 共享 helper，并从 in-flight 补丁排除 `ask_user_questions`（或 pending 命中 id）；`admin/src/views/session/utils/chatMessage.ts` 同样修 `function` 分支 `status`；显示 running 卡片但不渲染交互，无其他改动 |
| 嵌入 SDK / 安卓壳 | 复用桌面前端 | 随前端自动获得去重规则；REST 契约仍为加法，`MessageVO.id` 已允许字符串 |
| `mao-cli` | 新增设备命令、send/answer、`session get` 新字段 | 见 §4，同步 `reference/session.md` 新增 `reference/device.md` 与 `SKILL.md` 索引，改掉 `cli.js`/`SKILL.md` 的过时「不支持消息发送」描述 |
| `agent-cli` | 读取 `messages` 时可能遇到字符串 id / 空 content / running ask 调用 | `agent-cli/src/rest/types.ts` 的 `MessageVO.id` 放宽为 `number \| string`；`formatHistorySummary` 等展示跳过 `pending-ask-*` 伪消息和空 ASSISTANT 行，不改协议 |
| 飞书提问进度卡 | `requestId` 值从随机 UUID 变为 `toolCallId`（已受 §3.1 安全字符集/长度约束） | 回归提问/回答流程；卡片 action value 仍按不透明字符串使用，长 id 已被回退随机 UUID 兜住 |
| 其他直接调用 `GET /sessions/:id` 脚本 | 多 `pendingQuestions: []` | 加法兼容，无需改 |

## 6. 测试与验证

- 后端 Vitest：`requestId=toolCallId`（命中/空值/非法字符/超长/碰撞回退）；`session get` 待答列表与 count 一致（含 metadata、直接会话口径）；`messages` 标注已有事务①行不新增、保留 OpenAI `function` 形态且 status 生效、缺失/回退 UUID 时只对未命中 pending 合成、翻页页不叠加、管理端去掉 in-flight ask 重复；REST send 成功（返回时已 RUNNING、USER 消息落库、订阅端事件照发）、`queued:true` 返回 queueId、忙时无 dispatch 拒绝、LOCAL 已绑定设备在线/离线/未绑定旧会话（尤其验证不会因 `isConnected` 用户级回退放行）、模型视觉校验、REST 各类拒绝不广播 `error`/`session_already_running`、LOCAL 省略 localSkills/agentsMdContent 保留旧值；REST answer 成功副作用齐全、`QUESTION_NOT_PENDING`（不存在/已答/并发第二次/非法 answers/非法 requestId）、URL 编码路径；WS 既有 `send_message` / `ask_user_questions_result` 用例保持全绿。`session_vo` / normalizer 相关单测覆盖 function 形态 status 读取。
- `mao-cli`：`cd skills/mao-cli && npm test`，新增 device 三命令请求映射与错误透传、create 默认 `PROXY`/`source=cli`/currentDeviceId 探测（含文件缺失/坏 JSON）、send `--id|current`/异步与 `--wait` 各终态退出码/IDLE/CANCELLING/超时/待答退出 3/`queued:true`、answer 自动选唯一 requestId 与多/零条报错、requestId 编码、`--answers` 非法 JSON；同步测试 `cli.js` 帮助文本不再声明不支持消息发送。
- 桌面端：`cd desktop && npm run build` + 相关单测（`normalizeApiToolCall` function+status、`useChat` 忽略伪消息与按 requestId 恢复 QuestionPanel 去重、ToolCallCard/Group/runIndicator 抑制）。
- `agent-cli`：`cd agent-cli && npm test` 与 `bash scripts/agent-cli-e2e.sh` 回归消息读取（字符串 id / 跳过 `pending-ask-*`）。
- 文档与变更记录：changelog 碎片（skills/mao-cli→终端 CLI（mao-cli）；backend-ts→后端；desktop 共用 UI→前端），同步 `skills/mao-cli/SKILL.md`、`reference/session.md`、新增 `reference/device.md`、README 中 mao-cli 能力说明；重新核对 `cli.js`/`SKILL.md` 过期的不支持声明。

## 7. 风险与边界

1. **重启不可续答**：待答问题只在内存，重启后 `pendingQuestions` 为空、回答收到 `QUESTION_NOT_PENDING`，执行走既有失败恢复；已明确不做落库。
2. **重复卡片**：若不按 §3.4/§5 调整桌面端与管理端，标注行与 QuestionPanel、in-flight 合成行与 pending 合成行可能同时出现；落地时后端与两端一起回归，前端以 `requestId` 去重，并修正 function 形态 `status` 解析。
3. **`--wait` 与排队**：排队消息不提供定向等待，返回 `queued:true` 即结束；若后续需要按 queueId 追踪再扩展 CLI 与服务端关联信息。
4. **LOCAL 旧会话**：HTTP 发送不做惰性认领，未绑定执行端的旧 LOCAL 会话会被拒绝，提示先在对应客户端打开一次；新命令创建或已绑定的会话不受影响。实现必须显式检查绑定设备 id + `hasDeviceConnection`，不能复用 `isConnected` 的用户级回退。
5. **HTTP 发送复用 WS 核心**：`handleSendMessage` 体量大，抽取时以行为等价为准，保留排队、取消窗口、执行占位与相位推进细节；同时把所有 `registry.send(error)` 出口改成结构化返回，靠现有 WS 测试与新增 REST 用例双覆盖（尤其是「REST 失败不产生桌面幽灵错误帧」）。
6. **`requestId` 回退**：模型 toolCallId 出现非法字符/超长/同会话重复时回退随机 UUID，此时库中 `toolCalls[].id` 与 pending 的 `requestId` 不一致，`messages` 只能走合成消息兜底；CLI/前端需同时兼容两种形态，属预期降级。
7. **LOCAL 扩展信息**：REST 省略 `localSkills`/`agentsMdContent` 时不覆盖已有上报值，避免 CLI 远程发送清掉桌面端技能/AGENTS.md 注入；若后续 CLI 支持本地扩展上报，再改为显式覆盖。

## 8. 评审结论（2026-12-28）

- **需求可行性**：可行。设备接口已存在，`session create/update` 已有基础能力；CLI 不需要长连接即可通过 REST 完成异步发送与提问回答，`--wait` 以轮询 `session get` 闭环。
- **技术可行性**：可行，但需按本评审修正后的范围实施：`handleSendMessage` 可抽核心复用（内部排队消费路径本就传 `socket=undefined`），`AskUserQuestionsRegistry` 可承载 `toolCallId`，`GET messages` 可在最新页统一派生待答状态。
- 本次评审修正的重点：① `requestId` 增加安全字符集/长度与 URL 编码约束，纠正「现有注释允许」的误判；② REST 发送明确注入方式、错误码与「HTTP 失败不得广播 WS 错误帧」的硬约束；③ LOCAL 校验禁止依赖 `isConnected` 用户级回退，并定义缺省扩展信息语义；④ `messages` 标注必须面对库中 OpenAI `function` 形态与前端/管理端 `normalizeApiToolCall` 忽略 `status` 的事实，同时去掉管理端 in-flight 重复；⑤ CLI 命令改为既有 `--id`/`current` 风格，避免位置参数吞内容，并明确文档中过时的「不支持消息发送/设备暂不封装」表述要同步修改；⑥ 补齐 `--wait` 全相位处理、agent-cli 类型与伪消息跳过、测试与风险清单。
