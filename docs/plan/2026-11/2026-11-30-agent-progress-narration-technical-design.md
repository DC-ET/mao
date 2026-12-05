# Agent 执行进展播报（静默轮旁路摘要）技术方案

日期：2026-11-30　|　范围：backend-ts（harness / feishu / dingtalk / session）+ desktop + agent-cli + admin + contracts　|　状态：已评审修订（2026-11-30 评审结论：D5 冷却与每执行上限改为管理后台动态配置、D6 微信与子代理场景不生成、**D2 改判为 C——播报落 `session_activity` 并随消息历史返回、按锚点内联渲染，刷新/重开/换设备后可见**，其余按推荐决策）；2026-11-30 二轮代码走查（对照实现逐条核实）结论：核心挂点与引用基本属实，补 4 处必补缺口——锚点改取该轮 assistant 消息 id（`max(message.id)` 是工具消息 id，桌面端被合并、按锚点渲染会静默失效）、IM 卡片补终态守卫、桌面实时/历史双通道补去重规则、修正 §3.2 每执行计数重置矛盾与 CLI 移除机制；另有多处路径/行号/措辞校正，修订记录见 §8

## 0. 结论

在 harness 主循环里新增「静默轮播报」：当 Agent 连续 N 轮（默认 15）只调工具、不输出任何正文说明时，用**当前会话的模型与上下文前缀**旁路发一次非流式 LLM 调用，生成一句简短进展说明；该说明**只用于展示**，不进任务上下文、不进消息表，在飞书/钉钉进度卡、桌面/Web 流式气泡与历史消息流、mao-agent TUI 里以「Agent 自己在说话」的形态出现。播报同时落一条 `session_activity`（`type='progress_note'`，`detail_json` 带消息锚点），随 `GET /v1/sessions/:id/messages` 首页返回并按锚点内联渲染——**刷新、重开、换设备后都看得到**。开关与各项参数走管理后台 `system_setting`，默认开启。

五条已定需求作为设计前提：

- **R1 前缀复用**：旁路调用复制主循环刚构建的同一个 `ChatRequest`（同 system / tools / messages / `promptCacheKey`），仅在尾部追加一条 synthetic user 消息——最大化命中 provider 前缀缓存，输入按缓存读价计，不为省 token 另配轻量模型、不自建压缩提示词。
- **R2 无感展示 + 持久化（评审改判 C）**：不新增展示模块、标签或角标。实时态：IM 卡片占正文槽（与模型自述同一位置、同一渲染），桌面端渲染为流式 assistant 气泡时间线内的合成文本节点（与真实 content 同一 `MarkdownContent` 样式）。历史态：播报落 `session_activity` 并随消息首页返回，按锚点消息内联渲染在同款文本样式里——用户感知始终是「Agent 自己说过的话」。
- **R3 触发口径**：按「轮」计（一轮可并行多个工具调用，按次会过早触发）；默认 15 轮；管理后台可配开关与阈值，默认开。
- **R4 全 knobs 后台可配**（评审 D5）：除阈值外，冷却轮数与单次执行上限同为 `system_setting` 运行时可调项，默认 5 轮 / 20 条；只有旁路调用超时（45s）与文本长度上限（200 字）是代码级防爆阀，不进后台。
- **R5 渠道门禁**（评审 D6）：微信来源会话（`session.source='weixin'`）与子代理执行（`sessionType='SUBAGENT'`）不生成播报——两者都没有可展示播报的交互面，纯增成本。

无新表（复用 `session_activity`）、无主循环热路径阻塞、无任务上下文侵入。

## 1. 现状与根因

现象（2026-11-27 飞书会话，见当日截图）：95 步的长任务里，卡片正文停留在很久以前的一句说明，下方工具行无限增长（`执行 cd …（99 行输出）` 之类），用户无法回答「整体干到哪了、卡在哪」。

根因链：

- IM 进度卡的正文槽来自 `FeishuCardProgressListener.displayContent()`（`backend-ts/src/feishu/card-progress-listener.ts:208-213`）：本轮有 assistant content 用本轮的，否则回退 `carriedContent`（上一轮收尾留下的正文，`onRoundEnd` :154-164）。纯工具轮没有任何机制刷新这个槽位，于是正文长期陈旧。工具行由 `ToolResultSummarizer` 产出（`backend-ts/src/session/util/tool-result-summarizer.ts:99`），是机械的「工具名+结果摘要」，不含任务级综合。
- Web/桌面端能看到 thinking 与逐轮工具记录，痛感较轻；IM 端两者都不展示，问题被放大。
- 部分模型（及把 narrate 写进 reasoning 的网关）整场执行零正文。harness 侧现存的 `NoProgressGuard`（`backend-ts/src/harness/core/no-progress-guard.ts`）检测的是**「同参数同结果的退化循环」**（第 5/10 轮注入提醒、第 15 轮中止，`no-progress-notice.ts:15-17`），与「模型不说话」正交，覆盖不到本问题——这是机制空白，不是配置遗漏。

## 2. 目标与非目标

### 2.1 目标

- G1：连续 15 轮（可配）无正文说明的工具轮之后，IM 卡正文槽出现一句任务级进展说明；按冷却轮数（默认 5）可再出一条，单次执行上限（默认 20）条。
- G2：播报调用复用当前会话模型 + 同一请求前缀（含 `promptCacheKey`，`prompt-engine.ts:254`），命中前缀缓存；成本按新 LLM 场景入用量流水，超支/失败静默跳过。
- G3：播报文本与 Agent 自述视觉等同（IM 正文槽 / 桌面流式气泡 / 历史锚点内联 / CLI mdline），无标签、无独立模块；不进入 `context.messages`、不进消息表、不进压缩边界判定；落库形态为 `session_activity` 一行（非消息表），刷新/重开/换设备后经消息接口原样可见。
- G4：管理后台可全局开关（默认开）、调阈值（默认 15）、冷却轮数（默认 5）与单次执行上限（默认 20），下一轮会话即时生效，无需重启。
- G5：旁路调用即发即忘（超时 45s、随会话取消），任何失败路径不影响主循环。
- G6：微信来源会话与子代理执行不生成播报（`buildContext` 一处门禁，见 §3.5.4）。

### 2.2 非目标

- 不把播报注入任务上下文（会击穿前缀缓存并随任务时长线性放大 token，no-progress notice 的注入教训见 `no-progress-notice.ts:8-11`）。
- 不做根因修复（系统提示词引导模型 narrate）：不可靠、增 token、拖慢任务，另行评估。
- 不改 `NoProgressGuard` / 压缩 / 工具摘要器 / `tool-result-summarizer` 展示链。
- 不做 per-Agent 粒度配置（全局一项，与 `agentReport.enabled` 一致）。
- 不做微信进度卡（微信无进度卡，`weixin/` 无 listener）、不做播报的编辑/删除/管理端独立视图（落库行只服务历史渲染与审计）。
- CLI 只做实时态（ink TUI）；`/resume` 后不重放历史播报（D7 结论，CLI 的 transcript 重建不走消息分页协议）。
- 不按「边路任务 / 定时任务 / 信号哨兵」等其余来源设门禁：它们都有桌面侧展示面（侧任务面板 / 任务收件箱 / 会话视图），播报对其可见即有价值；微信与子代理是仅有的两个零展示面场景（R5）。

## 3. 方案

### 3.1 总览

```
agent-loop 轮收尾（closeRound 之后）
  ├─ 静默轮判定：本轮有 tool_calls 且 content.trim() === '' → streak++；有正文 → streak=0
  ├─ 无进展止损（既有，不动）
  ├─ mid-loop 压缩（既有，不动）——播报触发点在其后，保证快照是压缩后的前缀
  └─ streak ≥ 阈值 且冷却满足且未达上限且无在途播报（即发即忘，不 await）
        └─ ProgressNoteService.generate()
             ├─ 快照 = context.preparedRequest（仅压缩成功后才非空，agent-loop.ts:589）?? buildRequest(context)
             ├─ sideRequest = { ...快照, stream:false, temperature:0.3, reasoning:'none',
             │                   thinking disabled, messages: [...快照.messages, syntheticUser] }
             ├─ LlmCallContext.runAsync({ scene:'session_progress' }) → llmAdapter.chat(sideRequest, session.modelConfig)
             ├─ cleanProgressNote(raw) → ≤200 字、剥 Markdown/标签；空 → 丢弃
             ├─ 落库：session_activity{ type:'progress_note', summary:text,
             │        detail_json:{ anchorMsgId, round } }（anchorMsgId = 触发时刻该轮 assistant 消息 id，见 §3.2 锚点取值）
             └─ listener.onProgressNote?.({ id, text, round, anchorMsgId })
                  ├─ FeishuCardProgressListener：progressNote 字段 + 刷新卡（飞书/钉钉共用）
                  ├─ WsStreamingEventListener：send('progress_note', {id, text, round, anchorMsgId}) → 桌面/Web
                  └─ （CLI 经 WS 同一事件，见 3.5.3）
```

关键不变量：

- **单向**：播报文本只经 listener 旁路出口，`context.messages`、消息表、压缩摘要均无感知。
- **前缀一致**：sideRequest 与主请求同源（同 `promptCacheKey = mao-session-{sessionId}`，`json.ts:104-108` 序列化），仅尾部多一条 user 消息——provider 侧前缀缓存命中共享部分，尾部一小段未命中。
- **热路径零阻塞**：触发判定是同步的 streak 比较；`buildRequest` 与 LLM 调用都在即发即忘的异步闭包里，主循环不等。

### 3.2 静默轮判定与触发（纯函数 + 执行级状态机）

新增 `backend-ts/src/harness/core/progress-note.ts`（纯模块，仿 `no-progress-notice.ts` 分层）+ spec。

```ts
/** 每次执行一个实例；压缩不重置（播报针对的是模型行为，不是窗口内容）。 */
export interface ProgressNoteConfig {
  /** 连续静默轮阈值。 */
  threshold: number;
  /** 两次播报的最小间隔轮数。 */
  cooldownRounds: number;
  /** 单次执行内播报条数上限。 */
  maxPerExecution: number;
}

export class ProgressNoteTrigger {
  observeRound(hadNarration: boolean): void;          // 有正文 → streak=0 且重置冷却基点（每执行计数不在此重置，仅随执行实例销毁重置）
  takeAction(config: ProgressNoteConfig): boolean;    // streak≥threshold 且距上次触发≥cooldown 且未达上限才 true
  get streak(): number;
}
export function buildProgressNoteRequest(request: ChatRequest): ChatRequest; // 见 3.3
export function cleanProgressNote(raw: string | null | undefined): string | null;
export const PROGRESS_NOTE_PROMPT: string;   // synthetic user 文案
export const PROGRESS_NOTE_TIMEOUT_MS = 45_000;
export const PROGRESS_NOTE_MAX_CHARS = 200;
```

- 判定口径：一轮「有说明」= 该轮 assistant content 去空白后非空（`agent-loop.ts:316` 的 `content`）。thinking 不算（IM 不展示）；空响应轮（无 content 无 tool_calls，走退避重试 `continue`，`agent-loop.ts:418-430`）不进入 observe——observe 只挂在工具轮路径。
- `takeAction` 的 config 三项全部来自 §3.4 的后台配置（执行开始时快照进 `context.progressNote`），默认值由 settings getter 兜底；`maxPerExecution` 命中后本次执行不再播报（计数随执行实例销毁重置）。
- `cleanProgressNote`：剥行首标签（`进展：`/`当前进展：`/`**进展**` 等）、Markdown 标题与列表标记、包裹引号；连续空白折叠；超 200 字按码点截断加 `…`（复用 `clipByCodePoints`）；结果为空返回 null（调用方丢弃；上限计数在 `takeAction` 触发时已记，空结果同样占额度——限额针对 LLM 调用次数而非展示条数）。

**agent-loop 挂点**（`backend-ts/src/harness/core/agent-loop.ts`）：

- `execute()` 内与 `noProgress`（:191）同排建 `const progressNote = new ProgressNoteTrigger()`；`context.progressNote == null`（关/门禁）时整个机制短路，连状态机都不建。
- 工具轮收尾 `closeRound()`（:500）后调 `progressNote.observeRound(hadNarration)`；`hadNarration` 在 `onComplete` 里取（`content.trim() !== ''`，:316）。
- 触发判定放在 mid-loop 压缩块（:541-602，其后 :603-608 是无进展 epoch 重置）**之后**：同步执行 `takeAction(context.progressNote)`，命中则先在热路径上同步取两样东西——`anchorMsgId = sessionId != null ? await this.sessionService.getLastAssistantMessageId(sessionId) : null`（新增方法，仿 `getMaxMessageId`/`getLastUserMessage`，一次索引查询，15 轮一次可忽略）与 `snapshot = context.preparedRequest`（仅压缩成功后才非空；为 null 时闭包里 `buildRequest` 现取，前缀更新鲜仍命中缓存）。随后 `void` 一个异步闭包跑 `generate()`，主循环不等。
- **锚点取值（二轮走查修订，必守）**：锚点必须是「该轮 assistant 消息 id」，不能是 `max(message.id)`。工具轮落库顺序是先 ASSISTANT 后各 TOOL 消息（`harness-service.ts:311-340` `persistToolRound`），`max(id)` 永远是最后一条工具消息；而桌面端历史把 TOOL 消息合并进 assistant 消息（`mapApiMessagesToChat`，docstring「合并 TOOL 结果」），工具消息 id 在桌面消息列表里不存在——按它做锚点，§3.5.2 历史通道的 `notesAfter` 将永远匹配不上、静默失效。IM 卡片不按锚点渲染（只取 text），不受影响；实时通道的锚点只用于 §3.5.2 的去重判定。备选：让 `onSaveToolRound` 回传 assistantId（`persistToolRound` 事务已返回该 id）由 agent-loop 捕获，可省一次查询，但要改 `MessagePersistenceCallback` 返回类型；推荐 `getLastAssistantMessageId`，契约零改动。
- `noteInFlight` 布尔防重入（上一枚播报的 LLM 调用还没回来就不触发下一枚）；闭包 `.catch()` 吞底，与 `afterStream` 的 unhandledRejection 教训（:272-280）同规。

### 3.3 旁路 LLM 调用与落库（`ProgressNoteService`，新增）

文件：`backend-ts/src/harness/core/progress-note.service.ts` + spec。依赖：`LlmAdapter`（agent-loop 已有同实例）、`ActivityService`（`session/activity.service.ts`，新增 `recordProgressNote` / `listProgressNotes` 两个方法）。**不**注入 settings（配置经 context 传入，见 3.4）。

```ts
async generate(input: {
  sessionId: number | null;
  request: ChatRequest;          // 触发点同步捕获的快照（可能为 null，由调用方保证非空）
  modelConfig: LlmModelConfig;   // context.modelConfig，即当前会话模型
  listener: AgentEventListener;
  round: number;
  /** 触发时刻的 max(message.id)：本轮消息已落库，锚点即轮边界；取不到时为 null（仅实时展示，不进历史）。 */
  anchorMsgId: number | null;
  cancelFlag: { get(): boolean } | null;
}): Promise<void>
```

执行流（全程 try/catch，任何失败只 `harnessLog('warn')`，绝不向上抛）：

1. `buildProgressNoteRequest(request)`：浅拷贝 request，覆盖 `stream:false`、`temperature:0.3`、`reasoning:{effort:'none'}`、`thinking:{type:'disabled'}`、`enableThinking:false`（关思考，避免为一句摘要烧 reasoning token；与 `session-title.service.ts:226-237` 同款）；`messages` 为 `[...request.messages, { role:'user', content: wrapNotice(PROGRESS_NOTE_PROMPT) }]`。`wrapNotice` 复用 `no-progress-notice.ts:262`。system / tools / `promptCacheKey` 原样保留——tools 留在请求里是为了前缀逐字节一致（缓存友好）；响应若带 tool_calls 直接忽略，只取 `choices[0].message.content`。
2. `PROGRESS_NOTE_PROMPT`（synthetic user 内容，`<system-notice>` 包裹）：

```text
请基于以上对话，以 Agent 的第一人称（我）用 1-2 句话向用户简述当前任务进展：正在做什么、已经得到什么结果、下一步做什么。
要求：使用第一人称（我），不要称呼自己为 Agent；不超过 80 字；跟随用户消息的主要语言；不要复述密钥、token 等敏感信息；
不要输出标题、列表、Markdown 标记或任何解释，只输出进展说明本身。
```

3. 调用：`LlmCallContext.runAsync({ scene: LLM_CALL_SCENES.SESSION_PROGRESS, userId, sessionId, agentId }, () => llmAdapter.chat(sideRequest, modelConfig, cancelFlag))`，与 45s 超时 `Promise.race`（超时置 cancelFlag；Promise.race + 本地 cancelFlag 的模式同 `session-title.service.ts:210-244`，其超时为 30s，本方案取 45s）。注意 `chat(request, config, cancelFlag?, callback?)` 的参数序与 `stream(request, config, callback, cancelFlag?)` 相反（`chat-request.ts:227-235`），勿错位。cancelFlag 传会话级 flag（`agent-loop` 的 `getCancelFlag(sessionId)`），会话取消即中止旁路调用。**无进展中止路径（`NoProgressLoopException`，agent-loop.ts:519-531）不置会话 cancelFlag**，在途播报只能靠 §3.5.1 的卡片终态守卫丢弃。
4. 清洗后为空 → 直接返回（不落库、不通知；上限计数在 `takeAction` 触发时已记，空结果同样占额度——限额针对 LLM 调用次数而非展示条数，避免模型持续返空时每阈值轮都白烧一次调用，见 §3.2 注）。
5. **落库**（在通知 listener 之前，保证实时事件携带 id）：`sessionId != null` 时 `activityService.recordProgressNote(sessionId, text, anchorMsgId, round)`——`type='progress_note'`、`target=null`、`summary=text`、`detail_json={"anchorMsgId":n,"round":r}`、`status='SUCCESS'`。落库失败只记 warn 并继续（`id=null`，该条仅实时可见，不进历史）。
6. 通知：`listener.onProgressNote?.({ id: activityId, text, round, anchorMsgId })`；调用前再查一次 cancelFlag，取消则丢弃（已落库的行保留——它如实记录了当时的进展，历史渲染按锚点定位，无害）。

监听器载荷随之从 `(text, round)` 改为对象 `ProgressNote { id: number | null; text: string; round: number; anchorMsgId: number | null }`；`FeishuCardProgressListener` 只取 `text`，其余忽略。

预算与成本：

- 准入检查在入口已过（`streaming-ws-handler.ts:1624` 等），旁路调用不走准入；其用量经 `LlmCallContext` 场景入流水，计入周期花费，影响后续准入——播报超支风险由「后续会话被拦」兜底，本调用自身失败即静默跳过。
- 缓存经济性：主请求刚写过同一前缀（5m/1h TTL，`anthropic-llm-adapter.ts:76-95`），播报调用按 0.1× 读价命中；仅 TTL 过期时付一次 1.25× 写价。前缀缓存的机制按协议分化（二轮走查校正）：OpenAI/Responses 侧靠 `promptCacheKey`（`json.ts:106-108`、`responses-llm-adapter.ts:868-869`）；Anthropic 侧**不读** `promptCacheKey`，靠 `autoCacheEnabled` + `cache_control` 断点（`anthropic-llm-adapter.ts:642-644`）。两者均与 `stream` 无关（同一 `buildRequestBody` 产出），「旁路非流式调用照样命中主请求刚写的前缀」的结论对两种协议都成立，无需为播报单独处理。频率 ≤ 1/冷却轮数、单次执行 ≤ 上限（默认 5 轮 / 20 条），写放大有硬顶。全局关缓存（`harness.llm.anthropicAutoCache=false`）时不报错，只是按全价读一次前缀——这是默认开启该功能的可接受成本，运维可用开关止损。
- 落库成本：每次播报一条 `session_activity` INSERT（≤20/执行），相对工具活动行（每次工具调用一行）可忽略；`session_activity` 无时间清理策略（会话本身不过期），随会话生命周期累积，有 `(session_id, created_at)` 索引。

### 3.4 配置（管理后台，默认开）与渠道门禁

四个键（沿用 `agentReport.enabled` 的运行时生效范式，非 `harness.*` 重启生效那一类）：

| key | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `harness.progressNote.enabled` | bool | `true` | 全局开关；行缺失/非 false 一律视为开（fail-open，`settings.service.ts:250-253` 同款） |
| `harness.progressNote.silentRounds` | 正整数 | `15` | 连续静默轮阈值；clamp [3, 100] |
| `harness.progressNote.cooldownRounds` | 正整数 | `5` | 两次播报最小间隔轮数；clamp [1, 50] |
| `harness.progressNote.maxPerExecution` | 正整数 | `20` | 单次执行播报条数上限；clamp [1, 100] |

- 迁移 `backend-ts/db/migration/V217__progress_note_settings.sql`：`INSERT IGNORE INTO system_setting (setting_key, value, category, description, editable)`，四行，category `Agent 与模型`，description 注明「下次会话即时生效，无需重启」（模板见 `V215__agent_report.sql:52-53`）。
- `settings.service.ts`：四个导出常量 + 四个 getter——`progressNoteEnabled()`（fail-open）、`progressNoteSilentRounds()` / `progressNoteCooldownRounds()` / `progressNoteMaxPerExecution()`（读库失败或非法值回落各自默认并 clamp）；三个 int 键加入 `HARNESS_INT_KEYS`（:143-152）吃正整数校验（:916-918），clamp 在 getter 内做（settings 校验只管正整数，区间防呆在读取侧）。
- 装载点：`harness-service.ts` `buildContext` 内与 `context.compactionConfig = effectiveConfig`（:471-472）同排：

```ts
// 渠道门禁（评审 D6）：微信无进度卡、子代理无交互展示面——两者不生成播报。
// 子代理执行同样走 buildContext（harness/delegate/background-subagent-manager.ts:1046），sessionType 即判据；
// 微信会话 source 在建会话时写入（weixin/session.service.ts:131；agent-inbound-handler.ts:495 是消息事件的 source 字段，勿混）。
// 门禁命中直接置 null，连设置都不读。
const excluded = session.sessionType === 'SUBAGENT' || session.source === 'weixin';
context.progressNote = excluded ? null : {
  enabled: await this.settings.progressNoteEnabled(),
  silentRounds: await this.settings.progressNoteSilentRounds(),
  cooldownRounds: await this.settings.progressNoteCooldownRounds(),
  maxPerExecution: await this.settings.progressNoteMaxPerExecution(),
};
```

  语义与 `agentReportEnabled` 一致：admin 改完，下一轮会话生效；执行中不改（执行开始快照进 context）。
- admin UI：三个 int 键加入 `SystemSettingsView.vue` 的 `NUMERIC_KEYS`（:466）即自动渲染 `el-input-number`；开关键以 `enabled` 结尾，`isBooleanSetting`（:634）自动渲染 `el-switch`。新行随类别卡与搜索自动出现（`settingsLocator.ts:150`），无需改路由。
- 其它来源不设门禁：边路任务（侧任务面板可见）、定时任务（任务收件箱/会话视图可见）、信号哨兵（会话视图可见）都有桌面展示面；微信与子代理是仅有的零展示面场景。若后续要按来源收紧，在同一处 `excluded` 表达式扩展即可。

### 3.5 展示层（无感）

#### 3.5.1 飞书 / 钉钉进度卡（改一个类，覆盖两渠道）

`FeishuCardProgressListener`（飞书与钉钉共用，`dingtalk/agent-inbound-handler.ts:441`/:508 构造）新增：

- 字段 `private progressNote: string | null = null`。
- `onProgressNote(note)`：**先判终态 `if (this.finished) return;`**（见下条），再 `this.progressNote = note.text` 并 `queue('RUNNING', displayContent(), toolValues(now), round)` 立即刷卡（搭既有 `pending` 串行链，飞书侧还有 250ms 节流 `patched-progress.ts:23`，不新增通道压力；`id/anchorMsgId` 忽略——IM 卡片无历史协议）。
- **终态守卫（二轮走查补充，必填）**：播报是即发即忘的 45s 旁路调用，完全可能在 `complete()/cancel()/fail()` 之后才回来；而 `queue`/`safeUpdate`/`progress.update` 全链都不检查终态（`finished` 标志只被 `tick`/`ensureTicker` 消费，置位在 :167/:174/:183/:191），终态后再 queue 一个 RUNNING 会把已完成的卡片打回运行态（丢弃 terminalElapsedMs，飞书侧 `lastSubagents`/`clearAsks` 按运行中重算，`patched-progress.ts:114-120`）。因此 `onProgressNote` 入口必须 `if (this.finished) return;`（`complete()` 内的 `flush()` 只排空此前入队的更新，挡不住之后到来的）。该守卫同时覆盖无进展中止路径（`NoProgressLoopException` 不置 cancelFlag，在途播报只能在此拦截）。可选加固：`queue`/`safeUpdate` 对非终态 status 做断言。
- `displayContent()`（:208-213）优先级改为：**本轮真实 content > progressNote > carriedContent > 思考占位**。真实 content 到达即自然接管；`complete()/cancel()/fail()` 传终态正文，播报自然退场（:173-196）。
- 语义：播报是「最近一次已知状态」，跨轮保留，被新播报替换。卡片状态行已有「第 n 轮」，文本内无需再带轮次。

槽位即正文：飞书 `progress-card.ts:190` 是无标签 markdown 块，钉钉 `card-body.ts:54` 的 `detail` 同槽——播报与模型自述逐像素一致，无任何新 UI 概念。**卡片构建器零改动**，`progress-card.spec.ts` / `card-body.spec.ts` 不受影响（播报经 `content` 参数流入）。

#### 3.5.2 桌面 / Web（实时时间线合成节点 + 历史锚点内联，双通道同源）

**协议**：`WsStreamingEventListener.onProgressNote` → `this.send('progress_note', { id, text, round, anchorMsgId })`（仿 `compaction_marker`，`ws-streaming-event-listener.ts:211`）。

**实时通道**（执行中，无刷新）：

- desktop `useStreamWS.ts`：`routeEvent` switch（:924）加 `case 'progress_note'`；类型登记进 `STREAM_EVENT_TYPES`（:156）以复用陈旧执行门禁（:134-154）——旧执行的播报不能覆盖新执行。门禁按 `data.executionId` 与 `activeExecutionIds` 比对，而后端 `send()` 对每个事件统一盖章 `executionId`（`ws-streaming-event-listener.ts:292`），`progress_note` 走同一 `send` 即自动获得门禁；**载荷勿使用 `executionId` 键名**（会被盖章覆盖）。
- store（`stores/session/messages.ts`）：新增 `sessionProgressNotes: Map<sid, Map<noteId, ProgressNote>>`（按 id upsert，实时事件与 REST 返回天然去重）+ `upsertProgressNote(sid, note)` + `setProgressNotes(sid, list)` + 计算属性 `activeProgressNote`（取当前会话 id 最大的一条，即最新）。实时来源单独记录为 `sessionWsProgressNoteKeys` / `sessionLiveProgressNoteKeys`：只有 WS 事件进入 live 集合，REST 历史条目的默认状态永远是历史态；`setProgressNotes` 只合入历史，并保留 WS origin 中尚未被快照确认的条目，避免请求竞态闪丢。**不写入 `ChatMessage.content`/`segments`**——`discardAbortedStreamTail`（`utils/chatMessage.ts:246-280`）会按 text 段重算 content，合成段会被折叠进持久内容。
- 渲染（`MessageBubble.vue`）：当该消息是当前 tracked 流式 assistant 气泡且 `activeProgressNote` 非空时，在气泡 `renderSegments` 中渲染一个**合成 `MarkdownContent` 节点**（与 text 段同一组件、同一 `assistant-text markdown-body` 类、同一 streaming 光标）。**不能固定挂在气泡底部**：一次执行共用一个 tracked 气泡，`segments` 会累积多轮思考 / 正文 / 工具，后到内容会把播报顶到上面。实现改为 `useStreamWS` 在 `round_start` 把轮次写入 store，流式追加 helper 给 text / thinking / tool segment 打上仅展示用的 `round`；`MessageBubble` 合并时间线时按轮拆开相邻工具组，再用 `insertProgressNoteAtRound` 把播报作为合成渲染段插在「第一条更晚轮次 segment」之前。播报可能晚到，但每次渲染都按当前 `segments` 重算位置；缺少轮次元数据（历史 / 重放兜底）时才维持末尾展示。合成段不写进 `message.segments`，因此不会落库或被 `discardAbortedStreamTail` 折叠进持久内容。
- 实时节点的去重与让位（二轮走查补充）：实时节点必须同时满足「WS origin 的 live 集合包含该条」与「未被历史通道认领」——`anchorMsgId == null` 或锚点消息不在当前已加载消息列表里。正常执行中锚点是持久化 assistant id、本地只有合成 id 的气泡，实时节点显示；**执行中刷新**（`fetchMessages({ preserveLiveStream })`，useChat.ts:1078）后 REST 带回锚点消息，实时节点必须让位、由历史节点接管——否则同一条播报同屏两份（原表述「实时/历史生命周期不重叠」在该场景不成立）。`MessageBubble` 不得仅凭 `isAssistantRunning` 放行节点：长会话首屏只加载最近 5 轮、而播报返回最近 200 条，旧执行的高轮次播报常因锚点不在窗口而被误认成实时条，新执行从 round=1 开始后会被它持续垫底。另按 2026-12-05 修正：桌面实时节点不再「收到正文即隐藏」——隐藏后历史锚点尚未加载时没有任何节点接管，播报会当场闪没；同轮正文到达时由 `insertProgressNoteAtRound` 排到正文之后，IM 卡片 `content > note` 的口径只保留在 IM 侧。实时节点还要按条固定绑定触发时的 tracked 气泡 id（`message_end` 后保留执行宿主，供迟到播报绑定），REST 刷新不得改绑；没有明确宿主的条目不进入实时集合，避免同会话多个空 assistant 气泡重复渲染或新执行继承旧播报。
- 实时通道清理（保证不残留）：新流式气泡创建（`ensureStreamingAssistantMessage`，:519-550）、`setMessages`（:223-238）`/clearMessages`（:807-813）、以及 `applyFetchedMessages` 的各条路径（:253-325；执行中刷新带 `preserveLiveStream` 时旧气泡连注册一起保留在尾部，useChat.ts:259-261，实时节点按上面两条规则重判即可，不构成残留）。气泡生命周期事实：一次执行共用一个 tracked 气泡（:533 复用条件；`message_end` 注销注册，若该帧丢失则由 `COMPLETED` / `IDLE` 终态兜底注销——轮次边界不开新气泡），所以「新一轮让位」的表述不成立，实际让位发生在新执行/会话切换/REST 覆盖。播报的 live 驻留标记**不在** `message_end` / `llm_stream_reset` / 终态上清除——播报已落库，清了反而在下次 fetch 前出现空窗；执行结束后驻留直到被 REST 消息列表替换（与 D1「跨轮驻留」一致）。

**历史通道**（刷新 / 重开 / 换设备 / 加载更早轮次）：

- `GET /v1/sessions/:id/messages` 首页响应新增 `progressNotes` 数组（与 `compactionEvents` 完全同款，见 §3.7）；桌面 `useChat.fetchMessages`（useChat.ts:242-281）读入后 `setProgressNotes(sid, list)` 合入 store map。
- 渲染（`ChatRoundList.vue`）：新增 prop `progressNotes`（与 `compactionEvents` 并列，:208），新增 `notesAfter(messageId)`（仿 `markersAfter`，:260-264：按 `anchorMsgId` 匹配），在既有 `<CompactionMarker>` 的各个挂点（:17/:45/:55/:83/:111/:134/:151/:181）旁渲染 `<ProgressNoteLine>`——一个只含 `MarkdownContent` 的无标签小组件（assistant 文本同款样式），播报文本跟在锚点消息（轮边界）之后，视觉上就是 Agent 在该轮说的话；任务完成后播报随执行步骤一起折叠，展开步骤后才显示，不再单独露在折叠区外；轮次末尾若仍是纯工具消息，`useMessageRounds` 必须把它归入执行步骤而非 `finalReply`，否则锚在该消息上的播报刷新后会掉到最终回复区外；连续工具消息合并时，播报锚点必须是合并边界，不能跨锚点合并，否则播报会从对应工具调用中间掉到整组工具调用之后。`ProgressNoteLine` 必须自带 assistant 同款字号 / 行高 / 字距与 `p { margin: 0 }`：`MessageBubble` 的基础排版是 scoped 样式，跨不过组件边界，漏掉会回退到浏览器默认段间距，导致刷新后播报上下留白明显过大。
- 锚点缺失兜底：`anchorMsgId` 为空、或对应消息不在当前已加载消息里（更早轮次未加载 / 被 `filterUserHiddenToolMessages` 剥除）时，该条不渲染——不错插到别的位置。已加载范围内的锚点必中（分页加载更早轮次后自动出现，与 `markersInMessages` 同思路）。
- 双通道关系：实时节点管「执行中看得到」，历史节点管「刷新后看得到」；两者按 note id 去重，不会同屏出现两条相同播报。历史锚点不在当前加载窗口时该条不渲染，等加载更早轮次后由 `ChatRoundList` 补出，绝不能回退成实时节点挂到当前执行气泡。

#### 3.5.3 mao-agent（TUI）

- `agent-cli/src/render/types.ts`（:3-31）CliEvent 联合加 `{ type:'progress_note'; id: number | null; text: string; round: number; anchorMsgId: number | null }`（CLI 只用 `text`，其余字段随事件带，类型与 WS 载荷一致）；`session-runner.ts` `routeStream`（:510-682）加映射 case。`ws/event-filter.ts` 只按 sessionId/executionId 过滤、**无需改**；但 `routeStream` 的 `default: break`（:679-680）会静默丢弃未知事件，因此联合成员与映射 case 是必改而非可选（可参照的 CLI 先例是 `compaction_start`/`compaction_end`——CLI 从不处理 `compaction_marker`）。
- `ink-renderer.ts`：走 **mdline 路径**（`appendContent` :529-543 同款：`classifyMdLine` 逐行 `pushStatic`），以 assistant 文本形态入 transcript。**不做 per-item 移除**（二轮走查修订）：transcript item 一旦定稿写入 `staticBlocks` 就不再重绘且没有移除 API（`tui/types.ts:7-8`）；`llm_stream_reset`（:412-416）只丢未定稿尾巴 `this.tail`，已定稿的播报行不会被丢——在 reset 处移除反而会在下一轮开跑时删掉合发播报，与跨轮驻留矛盾。`/clear` 走 `clearAll()`（:219-229）整体清空，天然覆盖（原引的 `clearTranscript` 不存在，:521-525 实为只清 announce/status 的 `clearTransient`；`resetSessionMetrics` :752-757 也不碰 transcript）。
- `TextRenderer`（`text-renderer.ts:8-26`，仅 finish 时一次性写）与 json 渲染器 v1 不改（D7 结论）。

#### 3.5.4 渠道与子代理门禁（R5）

微信与子代理在 §3.4 的 `buildContext` 一处置 `context.progressNote = null`，agent-loop 触发点见 null 即跳过——不生成、不发 WS 事件、不计成本。飞书/钉钉/桌面/Web/CLI/边路任务/定时任务/信号哨兵不受影响。

### 3.6 契约与记账（三处同改，AGENTS.md 强制）

新增 `LlmCallScene` 成员 `session_progress`：

1. `shared/contracts/src/usage.ts:16-29` 联合加 `'session_progress'`；
2. `backend-ts/src/usage/llm-call-context.ts:12-26` `LLM_CALL_SCENES` 加 `SESSION_PROGRESS: 'session_progress'`（穷尽断言自动守住）；
3. desktop `desktop/src/utils/llmCallLabels.ts` 与 admin `admin/src/utils/llmCallLabels.ts` 的 `Record<LlmCallScene,string>` 加中文 `session_progress: '执行进展播报'`（漏改任一端 tsc 即报错）。

成本明细/饼图/筛选自动获得该项，与 `compaction`、`session_title` 同权。

### 3.7 持久化与历史协议（评审改判 C）

**存储**：复用 `session_activity`（`V010__session_activity.sql`：`type VARCHAR(32)` 实际按自由字符串使用、`summary VARCHAR(512)` 容纳 200 字上限、`detail_json JSON` 存锚点、`(session_id, created_at)` 索引现成）。不新建表、不加迁移（除设置种子行）。

- 行形态：`{ session_id, type:'progress_note', target:null, summary:<播报文本>, detail_json:{"anchorMsgId":<n|null>,"round":<r>}, status:'SUCCESS', duration_ms:null }`。
- `ActivityService` 新增两方法（其余调用方不受影响）：`recordProgressNote(sessionId, text, anchorMsgId, round): Promise<{id}>` 与 `listProgressNotes(sessionId, limit = PROGRESS_NOTE_HISTORY_LIMIT): Promise<SessionActivity[]>`（按 id 倒序取最近 N 条，`PROGRESS_NOTE_HISTORY_LIMIT = 200`——压缩事件全量返回是因为低频，播报按执行次数累积必须设顶，防长生命周期会话把首屏载荷撑爆；VO 映射后按 id 升序返回客户端）；`SessionActivityRepository` 加 `selectBySessionAndType(sessionId, type, limit)`。查询走现成 `(session_id, created_at)` 索引 + type 过滤（首屏一次，可接受）；若后续出现活动行数很大的会话，可在 V217 顺带加 `(session_id, type)` 索引。

**历史协议**：`GET /v1/sessions/:id/messages`（`session.routes.ts:590-620`）首屏响应（`beforeMessageId == null && aroundMessageId == null`，与 `compactionEvents` 同一条件）新增：

```ts
progressNotes?: Array<{ id: number; anchorMsgId: number | null; round: number; text: string; createdAt: string }>;
```

- 映射函数 `toProgressNoteVO(row)`（仿 `toCompactionEventVO`）：`text` 取 `summary`，锚点与轮次从 `detail_json` 解析（坏 JSON 降级 `anchorMsgId=null`）。
- 分页语义与压缩事件一致：全量（封顶 200）只在首屏返回，客户端存入 store；加载更早轮次时不再请求，锚点命中即渲染。
- 站内脱敏视角：播报文本是模型生成的展示文案，与消息正文同层级，不做二次脱敏（`$MAO_REDACTED` 若出现即原样返回，与压缩摘要端点同口径）。
- 管理端 `GET /v1/sessions/:id/activities`（:679）随之包含播报行（当前无前端消费方；管理端会话详情若展示活动流，`progress_note` 以原样类型串出现，可接受，不额外做汉化）。

## 4. 改动文件

| 文件 | 改动 |
| --- | --- |
| `backend-ts/src/harness/core/progress-note.ts`（新增） | 纯模块：`ProgressNoteTrigger` / `buildProgressNoteRequest` / `cleanProgressNote` / 常量 / PROMPT |
| `backend-ts/src/harness/core/progress-note.service.ts`（新增） | 旁路调用 + 落库：快照→sideRequest→scene 记账→超时/取消→清洗→`recordProgressNote`→listener 通知；全失败路径静默 |
| `backend-ts/src/harness/core/agent-loop.ts` | 执行级 `ProgressNoteTrigger` + `noteInFlight` 在途标志；工具轮收尾 observeRound；压缩块后触发（同步判定 + 同步取锚点 `getMaxMessageId` + 异步闭包即发即忘）；构造函数追加可选 `progressNote?: ProgressNoteService \| null` |
| `backend-ts/src/harness/core/agent-event-listener.ts` | 接口加 `onProgressNote?(note: ProgressNote): void`，`ProgressNote = { id: number \| null; text: string; round: number; anchorMsgId: number \| null }` |
| `backend-ts/src/harness/core/composite-agent-event-listener.ts` | `forEach('onProgressNote', …)` 一行扇出 |
| `backend-ts/src/harness/core/agent-execution-context.ts` | 新增 `progressNote?: { enabled: boolean; silentRounds: number; cooldownRounds: number; maxPerExecution: number } \| null`（null = 关闭或渠道门禁命中） |
| `backend-ts/src/harness/core/harness-service.ts` | `buildContext` 读四键 + 渠道门禁写入 `context.progressNote`（:471-472 同排） |
| `backend-ts/src/app-harness-engine.ts` | `ProgressNoteService` 装配并注入 `AgentLoop`（唯一生产构造点 :391；`app-llm-engine.ts` 不构造 AgentLoop，另有 4 处 spec 构造点） |
| `backend-ts/src/feishu/card-progress-listener.ts` | `progressNote` 字段 + `onProgressNote` + `displayContent` 优先级 |
| `backend-ts/src/session/ws/ws-streaming-event-listener.ts` | `onProgressNote` → `send('progress_note', {id, text, round, anchorMsgId})` |
| `backend-ts/src/session/session.service.ts`（+ `deps.ts`、`message.repository.ts`） | 新增 `getLastAssistantMessageId`（仿 `getMaxMessageId`）供触发点取锚点 |
| `backend-ts/src/session/activity.service.ts` | 新增 `recordProgressNote` / `listProgressNotes` |
| `backend-ts/src/session/activity.repository.ts` | 新增 `selectBySessionAndType(sessionId, 'progress_note', limit)` |
| `backend-ts/src/session/session.routes.ts` | `/messages` 首屏响应加 `progressNotes` 数组 + `toProgressNoteVO`（条件与 `compactionEvents` 一致） |
| `backend-ts/src/settings/settings.service.ts` | 四键常量 + 四个 getter（含 clamp）+ `HARNESS_INT_KEYS` 加三个 int 键 |
| `backend-ts/db/migration/V217__progress_note_settings.sql`（新增） | 四行 `INSERT IGNORE`（模板 `V215__agent_report.sql:52`） |
| `shared/contracts/src/usage.ts`、`backend-ts/src/usage/llm-call-context.ts`、`desktop|admin/src/utils/llmCallLabels.ts` | 三处同改（§3.6） |
| `desktop/src/composables/useStreamWS.ts` | `STREAM_EVENT_TYPES` + `routeEvent` case → `upsertProgressNote` |
| `desktop/src/composables/useChat.ts` | `fetchMessages` 把响应里的 `progressNotes` 送入 `setProgressNotes` |
| `desktop/src/stores/session/messages.ts` | `sessionProgressNotes: Map<sid, Map<noteId, ProgressNote>>` + upsert/set + `activeProgressNote`（最新一条）+ 新气泡/REST 覆盖时清理实时节点 |
| `desktop/src/components/chat/MessageBubble.vue` | 流式气泡 `renderSegments` 内合成 `MarkdownContent`（实时通道，无标签，按 round 插回触发轮） |
| `desktop/src/components/chat/ChatRoundList.vue` | 新增 `progressNotes` prop + `notesAfter(messageId)` 锚点匹配 + 各挂点渲染 `<ProgressNoteLine>`（历史通道，仿 `markersAfter`） |
| `desktop/src/components/chat/ProgressNoteLine.vue`（新增） | 无标签小组件：仅一个 assistant 同款 `MarkdownContent` |
| `desktop/src/types/chat.ts` | `ProgressNote` 类型（id / anchorMsgId / round / text） |
| `admin/src/views/settings/SystemSettingsView.vue` | `NUMERIC_KEYS` 加三个 int 键 |
| `agent-cli/src/render/types.ts`、`session-runner.ts`、`tui/ink-renderer.ts` | CliEvent + routeStream case + mdline 渲染与重置移除 |
| 对应 spec（新增/扩展） | 见 §5 |

单期交付，无分期。

## 5. 测试与验收

单测（`cd backend-ts && npm test`，输出先落盘再 grep 摘要；前端 `npm run build`；CLI `npm test`）：

- `progress-note.spec.ts`：`ProgressNoteTrigger`——连续静默 14 轮不触发、15 轮触发一次、按冷却（默认 5）到 20/25 轮再触发；`maxPerExecution` 命中后不再触发；中间出现有正文轮 → streak 归零、冷却基点重置，**每执行计数不重置**（上限只随执行实例销毁重置，否则间歇性正文的执行可无上限产出播报）；`observeRound` 只认工具轮语义（空响应轮不进状态机，由 loop spec 覆盖）；阈值/冷却/上限均从 config 入参读取（改任一项即改变触发节奏）。`buildProgressNoteRequest`——保留 system/tools/`promptCacheKey`，messages 恰好追加一条 user 且原消息数组不被 mutate；`stream:false`、思考关闭。`cleanProgressNote`——剥标签/Markdown/引号、折叠空白、200 字截断、空结果返 null、同输入逐字节确定。
- `progress-note.service.spec.ts`：scene 经 ALS 注入为 `session_progress`（mock adapter 捕获）；超时与 cancelFlag 中止；LLM 抛错/超时/空文本均不抛且不通知 listener；工具型响应（带 tool_calls）被忽略；**落库行形态**（type/summary/detail_json 锚点/round）与 `recordProgressNote` 先于 listener 通知（事件携带 id）；落库失败仍通知实时 listener 且 `id=null`；`anchorMsgId=null` 时仍落库（历史不渲染、实时可见）。
- `agent-loop.spec.ts`：静默 15 轮恰好触发一次且主循环不被阻塞（mock service 记录调用）；有正文轮重置；压缩发生后触发所用请求是压缩后前缀（preparedRequest 快照）；触发时锚点取自 `getLastAssistantMessageId`（该轮 assistant 消息 id——不是 `max(message.id)`，工具消息 id 在桌面端无对应消息）；`context.progressNote` 为 null（全局关 / 微信 / 子代理）或未装配 service 时零调用；播报进行中不重复触发（在途标志）；后台改阈值/冷却/上限后新执行按新值触发。
- `harness-service.spec.ts`（或既有 buildContext spec）：`sessionType='SUBAGENT'` 与 `source='weixin'` 时 `context.progressNote` 为 null 且不读设置；其余来源四项齐填。
- `settings` 相关 spec：四键 getter 的 fail-open / 非法值回落与 clamp 边界（0、负数、超界、非数字）。
- `activity` 相关 spec：`listProgressNotes` 按 id 倒序封顶 200；`selectBySessionAndType` 不混入工具活动行。
- `session.routes` 相关 spec：`/messages` 首屏含 `progressNotes`（锚点/轮次/文本）；`beforeMessageId` / `aroundMessageId` 分页响应**不含**该字段（与 compactionEvents 同条件）；`toProgressNoteVO` 对坏 `detail_json` 降级 `anchorMsgId=null` 不抛。
- `card-progress-listener.spec.ts`：`displayContent` 优先级（content > note > carriedContent > 思考占位）；`onProgressNote` 立即 queue 一次 RUNNING；**终态（complete/cancel/fail/onError）之后到达的 `onProgressNote` 不得 queue 任何 update**（`finished` 守卫）；播报跨轮保留至被替换。
- `ws-streaming-event-listener` 相关 spec：`progress_note` 事件载荷 `{id, text, round, anchorMsgId}`。
- desktop：`useStreamWS.test.ts` case 分发 + 陈旧执行门禁 + REST/实时按 id 去重（同 id 两次 upsert 只有一条）；messages store spec——实时节点在新气泡创建 / `setMessages` / `clearMessages` 时清理、`message_end` 后**不**清（驻留至 REST 覆盖）、**执行中刷新（preserveLiveStream）后同一条播报不得同屏两份**（锚点已加载 → 实时节点让位、历史节点接管）、当前气泡保留全部未认领实时播报（正文/新播报不隐藏上一条）；`ChatRoundList` spec——`notesAfter` 按锚点渲染、锚点消息未加载时不渲染、加载更早轮次后补渲染；`MessageBubble` spec——流式气泡渲染实时兄弟节点、非流式消息不渲染。
- agent-cli：`session-runner.spec.ts` routeStream 映射；`ink-renderer.spec.ts` mdline 入 transcript、`llm_stream_reset` 后播报行**保留**（只丢未定稿尾巴）、`clearAll`（/clear）后清空。
- 回归：`no-progress` 既有 spec 全绿（机制隔离证明）；`progress-card.spec.ts` / `card-body.spec.ts` 不应有 diff（卡片构建器未动）——若有 diff 即实现跑偏。

验收口径：

- 集成用例（复用 agent-loop.spec 压缩脚手架）：构造「15 轮纯工具执行」→ 断言恰好一次旁路 chat、请求前缀与主请求同源（同 promptCacheKey、messages 为前缀+1）、落库一行（锚点=该轮 assistant 消息 id）、listener 收到播报、主循环轮次与落库消息零变化。
- **刷新恢复用例（C 方案核心验收）**：执行中产生播报 → 调 `GET /v1/sessions/:id/messages` → 响应含该播报且锚点正确；桌面重建消息列表后播报渲染在锚点消息之后；刷新前执行已结束的场景同样可见。
- 手工验收（发版前）：飞书/钉钉长任务卡片在静默 15 轮后正文槽出现播报，随后真实正文/新播报自然替换；桌面端实时可见、刷新/重开/切设备后仍可见且位置不错；加载更早轮次时更早的播报按锚点出现；admin 关开关后新会话不再播报、改阈值/冷却/上限立即影响下一会话；微信会话与子代理执行全程无播报、无对应用量行；用量明细出现「执行进展播报」行。

## 6. 风险与已决策

风险：

- **模型复述敏感信息**：prompt 已约束 + 200 字封顶；暴露面与卡片已在展示的命令同级。若实测出事故，收敛为「仅工具名级摘要」的确定性降级（零 LLM 调用）。
- **播报质量漂移**：弱模型可能输出「正在处理中…」类空话。`cleanProgressNote` 只做形式清洗，不做语义质检（误杀成本高于空话成本）；接受为已知限制。
- **无缓存网关的全价前缀读**：自托管网关若无前缀缓存，每阈值轮多一次全价大上下文读。缓解：默认阈值 15、单次执行上限（默认 20）、全局开关；极端部署可关。
- **配置过小的自伤**：运维把阈值调到 3、冷却调到 1、上限调到 100 时，播报频率与成本都会上来——getter 已 clamp 下限（3/1/1），上限不设顶由预算与开关兜底；description 里写明代价。
- **子代理门禁的误伤面**：`sessionType='SUBAGENT'` 只覆盖后台子代理；若未来出现新的无展示面执行形态（如纯 API 触发），在同一 `excluded` 表达式扩展。
- **锚点漂移**：锚点在触发时刻取 `max(message.id)`；若该轮消息落库与触发之间插入了别的写入（后台任务结果注入不产生消息，风险极低），锚点可能落后一条——渲染位置偏一条消息，不影响语义。取消路径下已落库的播报保留（如实记录），不级联删除。
- **历史渲染锚点缺失**：锚点消息被用户隐藏工具过滤（`filterUserHiddenToolMessages`）或不在已加载范围时不渲染（不错插）；更早轮次加载后自动补出。`anchorMsgId=null`（取不到 max id）的播报只实时可见。
- **双通道过渡**：执行结束到下一次 REST 覆盖之间，实时节点继续驻留（与 D1 一致）；REST 覆盖后由历史节点接管，同 id 去重，不同屏两份。
- **载荷增长**：`progressNotes` 首屏返回封顶 200 条（长生命周期会话按执行次数累积）；超出封顶的最旧播报不渲染——与压缩事件全量返回的差异是有意为之（压缩事件低频，播报可高频）。若实际出现「200 条仍不够」的会话，再改为按 `beforeMessageId` 范围查询。
- **CLI text/json 模式与 resume 无播报**：v1 仅 ink TUI 实时态（D7 结论）；CLI 的 transcript 重建不走消息分页协议，不重放历史播报。
- **执行重启不续计**：崩溃恢复续跑是一次新执行，streak 从 0 起（D3 结论）。
- **在途播报越过终态**（二轮走查补充）：即发即忘的旁路调用可能在 complete/cancel/fail 或无进展中止之后才回来。缓解：IM 卡片 `onProgressNote` 入口 `finished` 守卫（§3.5.1）；桌面实时节点只挂 tracked 气泡、终态后随 `message_end` 注销自然退场；已落库的 `session_activity` 行保留（如实记录，历史渲染按锚点定位，无害）。

已决策项（2026-11-30 评审口径，实现按此执行，不再回开）：

| # | 事项 | 结论 |
| --- | --- | --- |
| D1 | 桌面播报生命周期 | 跨轮驻留；实时气泡保留全部未认领条目（新播报不替换上一条，正文不隐藏播报），仅被历史接管/清理收回（2026-12-05 修正） |
| D2 | 持久化与审计 | **改判 C：落 `session_activity`（`type='progress_note'`，detail_json 带锚点）+ 随消息首页返回按锚点内联渲染**——刷新/重开/换设备后可见；实时通道（流式气泡兄弟节点）保留，双通道按 note id 去重 |
| D3 | 崩溃恢复续跑 seed | 不 seed，从 0 计 |
| D4 | 配置粒度 | 全局 |
| D5 | 冷却/上限可配性 | **进管理后台**（`cooldownRounds` 默认 5、`maxPerExecution` 默认 20，clamp [1,50] / [1,100]） |
| D6 | 渠道门禁 | **微信（`source='weixin'`）与子代理（`sessionType='SUBAGENT'`）不生成**；其余来源不设门禁 |
| D7 | CLI 渲染器范围 | v1 仅 ink TUI |
| D8 | 播报语言 | 跟随用户消息语言 |

解读确认（R2 落地形态）：桌面端「无感」= 双通道同源——实时态是流式 assistant 气泡 `renderSegments` 中的合成 `MarkdownContent` 节点，历史态是锚点消息后的无标签 `ProgressNoteLine`（均与 Agent 自述同款渲染、独立事件；实时节点只进渲染数组，不写 `ChatMessage.segments`/`content`）；**不**并入 `content_delta` 流（那会导致 `message_end` 后气泡内容缩水，需额外兜底，已否决）。历史通道的协议与渲染完全复用 `compactionEvents` 既有模式（首屏随消息返回 + 按边界/锚点消息内联），不发明第二种历史协议。

## 7. 文档同步（实现时执行）

- `changelog/unreleased/2026-11-30-agent-progress-narration.md`：backend-ts 小节（触发、落库、后台四项配置、渠道门禁）+ 前端（桌面 / Web / 安卓共用 UI 小节：实时与刷新后均可见，IM 播报属 backend-ts 侧渠道卡）+ 终端 CLI（mao-agent）小节；只写用户可见效果。
- `skills/mao-cli/SKILL.md` 及 `reference/`：核对会话/进度卡相关描述，补播报行为、后台开关位置与「刷新后仍可见」的说明。
- README.md / DEPLOY.md：无部署变化则不改（配置经管理后台，无新环境变量）。
- 本文件为历史设计文档，后续修改不回溯同步。

## 8. 二轮代码走查修订记录（2026-11-30）

对照实现逐条核实后的修订（已内联到上文各节，此处汇总备查）：

**必补缺口（不补则按原方案实现会坏）**

1. **锚点取值**（§3.1 / §3.2 / §4 / §5）：`max(message.id)` 是工具消息 id——`persistToolRound` 先写 ASSISTANT 后写各 TOOL 消息（`harness-service.ts:311-340`），而桌面端历史把 TOOL 消息合并进 assistant 消息（`mapApiMessagesToChat`，docstring「合并 TOOL 结果」），工具消息 id 在桌面消息列表里不存在，按它做锚点，`notesAfter` 永远匹配不上、历史通道静默失效。改为该轮 assistant 消息 id（新增 `getLastAssistantMessageId`，仿 `getMaxMessageId`）。
2. **IM 卡片终态复活**（§3.5.1 / §5 / §6）：`onProgressNote` 缺 `finished` 守卫；`queue`/`safeUpdate`/`progress.update` 全链不检查终态，终态后 queue 一个 RUNNING 会把已完成卡片打回运行态。即发即忘的 45s 旁路调用使该竞态高概率发生，无进展中止路径（`NoProgressLoopException`）也不置 cancelFlag，只能靠此守卫拦截。
3. **桌面双通道重复**（§3.5.2 / §5）：执行中刷新后同一播报会同时出现在历史锚点与实时气泡（原「生命周期不重叠」表述在该场景不成立）。补「锚点消息已加载则实时节点让位」规则；实时气泡保留全部未认领播报（新播报不替换上一条、正文不隐藏播报），避免历史接管前的空窗。
4. **§3.2 规格矛盾**：`observeRound` 注释与测试 bullet 的「重置计数」与 `maxPerExecution`「随执行实例销毁重置」冲突——按后者修正，否则间歇性正文的执行可无上限产出播报。
5. **桌面实时播报乱序 / 历史间距**（§3.5.2）：一条 tracked 流式气泡会累积多轮 segment，固定挂在气泡底部的兄弟节点会被后轮思考 / 工具顶到上面；改为给实时 segment 打 `round`，按「第一条更晚轮次」插回触发轮。历史 `ProgressNoteLine` 是独立组件，吃不到 `MessageBubble` 的 scoped 排版，需在同组件补齐 assistant 字号 / 行高 / 字距并清零 `p` 默认外边距。

**引用 / 行号 / 措辞校正**

- AgentLoop 唯一生产构造点是 `app-harness-engine.ts:391`（`app-llm-engine.ts` 零命中；§4 原「llm-adapter-facade.ts 或 app-llm-engine.ts」有误）。
- `session-title.service.ts` 超时为 30s（45s 是本方案自选值，「模板同款」指 Promise.race 模式）；`chat()` 参数序 `(request, config, cancelFlag?, callback?)` 与 `stream()` 相反（`chat-request.ts:227-235`）。
- Anthropic 侧前缀缓存不读 `promptCacheKey`（`autoCacheEnabled` + `cache_control`，`anthropic-llm-adapter.ts:642-644`），OpenAI/Responses 侧才读（`json.ts:106-108`）；两者均与 `stream` 无关，缓存结论不变。
- `preparedRequest` 仅压缩成功后才写入（`agent-loop.ts:589`），非常驻；压缩块实际为 :541-602（:603-608 是无进展 epoch 重置）。
- `setMessages` 是 messages.ts:223-238（:253-325 是 `applyFetchedMessages`）；`llm-retry-bar` 实际渲染在气泡底部；一次执行共用一个 tracked 气泡（`message_end` 才注销注册，:798），不存在「新一轮开新气泡」。
- 路径笔误：`background-subagent-manager.ts` 在 `harness/delegate/`；`harness-service.ts` 在 `harness/core/`；微信 session.source 赋值在 `weixin/session.service.ts:131`（`agent-inbound-handler.ts:495` 是消息事件的 source 字段）。
- CLI：`clearTranscript` 不存在（实为 `clearAll()` :219-229；:521-525 是只清 announce/status 的 `clearTransient`）；`llm_stream_reset` 只丢未定稿尾巴，已定稿播报行不会被丢；`event-filter.ts` 无需改，但 `routeStream` 的 `default: break` 要求联合成员与映射 case 必改。
- `listProgressNotes` 倒序取数、映射后升序返回客户端；可选加 `(session_id, type)` 索引。

**已核实无误、实现可直接依赖的核心假设**

agent-loop 挂点（:191 / :316 / :249-250 / :272-280 / :418-430 / :500）；`preparedRequest` 字段（agent-execution-context.ts:87）；`getMaxMessageId` / `getCancelFlag` / `wrapNotice`（no-progress-notice.ts:262）/ `clipByCodePoints`（common/utf8.ts:25）；`LlmCallContext.runAsync` 与 AsyncLocalStorage；composite `forEach` 扇出；`session_activity` 列（V010，`type VARCHAR(32)` / `summary VARCHAR(512)` 容量充足）；`/messages` 首屏 `compactionEvents` 条件（session.routes.ts:615-617）；V217 为空号、category `Agent 与模型`；admin `NUMERIC_KEYS` / `isBooleanSetting` 自动渲染与 settingsLocator 搜索；`HARNESS_INT_KEYS` 正整数校验与 agentReport fail-open；门禁值 `SUBAGENT` / `weixin`；buildContext 唯一装载点（含 background-subagent-manager.ts:1046）；WS 陈旧执行门禁按 `payload.executionId` 比对且后端 `send` 统一盖章（ws-streaming-event-listener.ts:292）；contracts 无需为 WS 载荷加类型（`WsServerEvent.type` 为 string，既有惯例）；`LlmCallScene` 三处同改足够（analytics 按 DB 行动态聚合）；CLI event-filter 无需改；admin `/activities` 无前端消费者（播报行不破坏任何展示）；崩溃恢复续跑不 seed 与 loop 结构无冲突。
