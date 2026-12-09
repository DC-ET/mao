# 过度防御代码审查报告（全仓）

- **状态**：2026-12-08 完成静态审查，**未改任何产品代码**，等待评审后决定实施范围与顺序。
- **R1 复核（2026-12-08）**：主会话对 **OD-1、第九节**逐条对照源码复核，并抽查 OD-2/3/5/6/7/9/11/19/23/25/26/29/30/32。已更正 3 处会导致功能回归的误判：OD-1 把「throw→null 友好降级」误当成死分支、OD-26 把两个互补校验误当成重复、OD-7 被误归入「零行为变化」；另修正若干计数与行号。
- **日期**：2026-12-08
- **基线**：`main @ 952b9f4b`（2026-12-08 拉取，`b41c0f0a..952b9f4b` fast-forward）。
- **审查方式**：量化扫描（全仓 grep 统计）+ 3 个只读审计代理并行分区（backend-ts / desktop / admin+agent-cli+contracts）+ 主会话对高风险项逐条对照源码复核。
- **范围**：`backend-ts/src`、`desktop/src`、`admin/src`、`agent-cli/src`、`shared/contracts/src`；`sdk/embed` 仅做类型重复核对；`android` 原生仅做规模核对（未深挖）。
- **判定口径**：本文只收录「过度防御导致代码臃肿」的三类问题——① 同一契约/字段被多层重复防御；② 类型上不可达的防御分支；③ 防御工具/归一化逻辑复制粘贴。**边界防御本身不算问题**：LLM 输出解析、WS 帧解析、DB 行映射、工具入参校验、SSRF/路径沙箱/权限校验必须保留，本文的建议均不触碰这些安全与边界校验。
- **证据等级**：
  - **A**：主会话逐行复核过源码；
  - **B**：代理扫描给出，主会话抽查同类模式成立；
  - **C**：代理扫描给出，尚未逐条复核（实施前需再确认行号与上下文）。

---

## 结论摘要

代码库在请求解析（`common/request.ts`）、Result 构造（`common/result.ts`）、admin 拦截器（`admin/src/api/index.ts`）等位置已有良好收口；过度防御主要集中在 **6 个根因**：

1. **契约比实现宽**：`getSession` 实现只抛错、6 处依赖类型却声明可空（其中 1 处是有意的测试缝）；`AgentVO`/`MessageVO` 全字段可选；`ApiProtocol` 联合不落到字段；`PageResult` 定义后 0 消费者。调用方只能双轨防御。
2. **类型层没有「已解包 / 已归一化」的入口**：admin axios 返回类型仍是 `AxiosResponse`；desktop `window.electronAPI` 声明为不可选；WS 入口是 `any`。每层各自补 `as any` / `?.` / `??`。
3. **防御工具复制粘贴**：`parseJson` 9 份、`asRecord` 5 份、`isPlainObject` 5 份、`toNumber` 4 份、错误消息三元 167（backend）+ 31（agent-cli）+ 9（admin）、`isElectronClient` 9 份、`parseObject ?? {}` 14 份。
4. **同一请求 route + service 双重归一化**：`createSession` 的 agentId/modelId/targetDevice、trace id、cron 预览。
5. **类型上不可达的防御分支**：`.catch` 外包 try/catch、非空参数判空、`typeof` 已声明 `string`、`Array.isArray` 自己产出的数组、`Promise.allSettled` 外 catch。
6. **默认值掩盖错误**：`fetchAgent`→null、`loadSession` 静默、版本读取→`0.0.0`、历史加载→`[]`、`fetchWorkspaceReferences`→`[]`。

**建议**：按「零行为变化的纯删除/合并」先行；**会改变用户可见行为的项**（掩盖错误的默认值、`parseArgsOrError` 的错误口径）单独立项、单独评审。OD-1 是收益最大但最容易被误做成行为回归的一项——先读该条的 A/B 类划分再动手。

---

## 量化基线（非测试源码，2026-12-08）

| 指标 | backend-ts | desktop | admin | agent-cli |
|---|---:|---:|---:|---:|
| 源文件数（ts/vue） | 1240 | 703 | 203 | 70 |
| 非测试源码行 | ~141k | ~110k | ~48k | — |
| `try {` | 1419 | 617 | 253（catch 块） | 78（catch 块） |
| `?? []` / `?? {}` | 134 / 82 | 172 / 10 | — | — |
| `?? null` | 1194 | 145 | — | — |
| `typeof x === 'string'` | 398 | — | — | 116 |
| `Array.isArray` | 287 | 97 | 76 | — |
| `as any` | 7 | 83 | 80（`: any` 为主） | — |
| `@ts-ignore` | 0 | — | — | — |
| 静默 catch（`catch {` 后直接 return/continue，约数） | ~225 | ~132 | — | — |

> 说明：上表用于后续治理对照，不代表「都要删」。其中 WS/LLM/DB/JSON 边界防御占大头且必要；真正的问题是下文的重复与不可达分支。

---

## 一、契约比实现宽，逼所有调用方双重防御

### OD-1【A】`getSession` 契约分裂（throw vs null）——当前最大系统性冗余

**已核实**：生产实现只有一种——`session/session.service.ts:799-805` 查不到即抛 `BusinessException(SESSION_NOT_FOUND)`；`app-openapi-services.ts:164`、`signal` 装配都直接委托该实现，没有生产适配器把异常转成 null。问题在**类型声明与调用方**，不在实现。

- 依赖接口声明可空共 6 处，但**分两类，处理方式不同**：
  - 5 处 `Promise<Session | null>`：`schedule/scheduled-task.service.ts:121`、`openapi/webhook-trigger.service.ts:38`、`openapi/open-run.service.ts:17`、`harness/deps.ts:173`、`session/ws/streaming-ws-handler.ts:102`。
  - 1 处 `Promise<WatcherSessionLookup | null>`：`signal/watcher.service.ts:89`。**这是有注释的测试缝**（注释明说生产实现抛异常、null 分支在生产 wiring 下不可达），单测有专门注入 null 的用例（`watcher.service.spec.ts:1113`）。**不要把它收窄成非空**，否则测试替身与回归用例一起失效。
- 规模（非测试源码）：`getSession` 引用 **175** 处、`.getSession(` 调用表达式 **91** 处。其中：
  - **15 处** `.catch(() => null)`：`feishu-cards.ts:288`、`app-feishu-handler.ts:173,498,557,584`、`app-utils.ts:263,293`、`dingtalk/runtime.ts:275,530,532,541,575,681,724,735`；
  - **8 处** `(await …getSession(…))?.x`（其中 6 处无 catch）：`create-app.ts:900,901`、`app-feishu-handler.ts:192,196`、`dingtalk/runtime.ts:275,298,302,530`；
  - 其余是 try/catch + `if (session == null)`。

- **关键：双轨要分成 A/B 两类，不能一律「删 null 分支」**：

  - **A 类（死 null，可删）**：catch 提前 return/throw，后面的 null 判断不可达。
    - `harness/core/agent-loop.ts:143-151`：`session?.phase` 与 catch `SESSION_NOT_FOUND` 同时写；生产下 `session` 非空，`?.` 是死代码。但删 `?.` 前必须先把依赖类型收窄，否则 tsc 会报「可能为 null」。
    - `openapi/open-run.service.ts:205-207`：`after?.phase` 死代码——会话被删时 `getSession` 直接抛，`after` 永远非空。
    - `signal/watcher.service.ts:1339-1352`：catch 已 `return false`，后面的 `session == null` 不可达；**但接口可空性不要动**（见上，测试缝）。

  - **B 类（throw→null 适配，必须保留判空）**：catch 把 `SESSION_NOT_FOUND` 转成 null，随后的 `if (session == null)` 是**有意的友好错误/降级路径**，删了会改变用户可见行为。
    - `schedule/scheduled-task.service.ts:920-927`：catch 转 null 后抛「绑定会话已不存在，无法执行」；删掉判空会退化成泛化 3002。**原报告把它写成「死 null 分支」是误判，已更正。**
    - 同文件 `:650`（周期路径停档期）、`:989`（executeTask 收口 FAILED）、`:1494`（reconcileOpenRun）同型。
    - 上述 **15 处 `.catch(() => null)` 全部是 B 类**（飞书/钉钉降级、取消幂等、接力消费），**不能直接删**。
    - `harness/tool/impl/send-media-tool.ts:856-865` 也是 B 类：`SendMediaSessionLookup` 注释写明「测试替身可返回 null」，`session == null` 是测试路径；要收窄需连测试替身一起改。

- **建议（保持行为不变的正确改法）**：
  1. `SessionService` 新增 `findSession(id): Promise<Session | null>`（内部 `sessionRepo.findById`，不抛）。
  2. 把 15 处 `.catch(() => null)` 与 4 处 scheduled-task 的 try/catch **替换成 `findSession(...)`**——语义等价、少一层 catch，且保留原有降级。
  3. 5 个 `Promise<Session | null>` 接口按调用点逐个收窄：先确认该模块没有 B 类用法，再改类型。注意 `open-run`/`webhook-trigger` 的 deps 是 `as unknown as` 强转（`app-openapi-services.ts:97,128`），**收窄不会让真实装配编译报错**，只能靠对应 spec 兜底。
  4. 收窄后删 A 类的 `?.` / 判空（tsc 不会把多余的 `?.` 当错误，需手工清理）。
- **风险**：**低-中**（原报告写「低」偏低）。`npm run build` 会抓大部分类型问题；但 133 个 spec 里的 `getSession:` 替身会因收窄而报错，需逐个更新；B 类若误删，功能不报错，但用户看到的错误文案/降级行为会变。
- **验收**：`cd backend-ts && npm run build && npm test`；另确认 `grep -rn "getSession(.*)\.catch" backend-ts/src --include="*.ts" | grep -v spec` 为空（全部换成 `findSession`）。

### OD-2【A】`MessageHistoryNormalizer.normalizeEntities` 可空签名传染 7 个调用点

- 签名：`harness/core/message-history-normalizer.ts:10`，输入输出均为 `Message[] | null | undefined`。
- 7 个调用点全部传非空数组，再统一写：
  ```ts
  (MessageHistoryNormalizer.normalizeEntities(messages, parseToolCallsJson) ?? messages) as Message[]
  ```
  位置：`session/session.service.ts:1329,1397,1458,1523,1586,1644`、`harness/core/session-history-loader.ts:37`。
- **R1 更正**：`:1644` 的 `?? []` 是死代码（入参非空时 normalizer 不会返回 null），但它**并不能**把 normalizer 异常伪装成空消息——`??` 只处理 null/undefined，异常会直接抛出。原写「静默数据丢失风险」不准确，实际只是冗余。
- `ensureContentPresent`（`:30-37`）对 `ChatMessage[]` 元素判 `msg != null`，元素类型不可能为 null。
- **建议**：函数改为 `normalizeEntities(messages: Message[]): Message[]`，内部 `messages.length < 2` 直接返回；`ensureContentPresent` 删除元素判空；7 处 `?? + as` 一并删除。
- **同型遗漏（R1 补充）**：`normalizeChatMessages`（`:39`）签名同样是 `ChatMessage[] | null | undefined`，2 个调用点（`session-history-loader.ts:50`、`prompt-engine.ts:225`）都写 `?? 入参`。建议同一批一起收窄，否则下次仍会以同样形式长回来。

### OD-3【A/B】route 与 service 对同一请求字段重复归一化

| 字段 | route | service | 结论（R1 已核实） |
|---|---|---|---|
| `agentId` / `modelId` | `session/session.routes.ts:295,297` 已 `parseEntityId` | `session/session.service.ts:162,173` 再 `parseEntityId` | 两处互为冗余，但**要删 route 的、保留 service 的**：飞书/钉钉/open-run 走同一 service 且直接传原始值（`openapi/open-run.service.ts:149-166`），删 service 会破坏内部渠道（A） |
| trace `llmCallId` / `messageId` | `session/session.routes.ts:890,901` 非法值改写成 `0` | `session/run-trace-record.service.ts:73,96` 再判 `isInteger` | 删 route 的 clamp 是安全的：`NaN`/`Infinity`/小数在 service 同样落到空态 VO，行为一致；删后两处 `isSafeInteger` vs `isInteger` 口径差消失（A） |
| `targetDeviceId/Name` | `session/session.routes.ts:291-292` 已 normalize（白名单 + trim） | `session/session.service.ts:181-186` 又 trim | **route 的白名单/长度校验是安全校验，不能随「去重」删**；可删的是 service 的二次 trim（内部渠道都传 `undefined`）。若想保留 service 兜底，则删 route 的 trim、留 route 的白名单（二选一，勿两边都改）（A） |
| cron `expression` | `schedule/scheduled-task.routes.ts:66-72` 已保证 string | `schedule/scheduled-task.service.ts:280-284` 又 `cronExpression ?? ''` | `?? ''` 死代码，删 service 侧（B） |

- **建议（按字段给方向，不是一句「只留一层」）**：
  - `agentId`/`modelId`：删 route 的 `parseEntityId`，service 保留（唯一归一化点）。
  - trace id：删 route 的 clamp，service 保留空态判定。
  - `targetDeviceId/Name`：**route 的白名单校验必须保留**（`normalizeTargetDeviceId` 会抛 400，是安全边界）；只删 service 的重复 trim。
  - cron：删 service 的 `?? ''`。
- **风险**：低，但**不是零**：`targetDeviceId` 白名单一旦被当成「重复归一化」删掉，就是安全回归。改完跑 `session.routes` / `scheduled-task` 相关 spec。

### OD-4【A/B】桌面端 `sessionId` 类型模型不一致，制造 60+ 次纯转换

- 契约：WS 事件 `sessionId: number`（`shared/contracts/src/ws.ts` 多处）。
- 桌面 store：`Session.id: string`（`desktop/src/stores/session/types.ts:11,71`）。
- 结果：`desktop/src/composables/useStreamWS.ts` 内 **37 处 `Number(sessionId)`** + 23 处 `String(...)`（R1 复核：`String(` 恰 23 处）；`routeEvent` 开头 `String(rawSid)`，下游再 `Number()` 转回（如 `:1215` `const sid = Number(sessionId)` 紧接 `:1216` `String(data.parentSessionId)`）。
- **建议**：WS 边界只转一次，定义 `toSessionKey(raw: unknown): string` / `toSessionWireId(key: string): number`；store 内部统一 string。或在 contracts 定义 `SessionId = string | number` 并只在一处归一化。
- **风险**：中-高。`useStreamWS` 是实时链路，`routeEvent` 单函数约 900 行；只做边界 helper 风险可控，全量把 store 统一成 string 会牵动 `stores/session/*` 与所有事件 case。建议**先 helper、后类型**，并用手工链路验收（发消息→流式→工具调用→刷新重连），单测覆盖不到 WS 时序。

---

## 二、复制粘贴型防御工具

### OD-5【A】同一语义的解析/守卫函数多份实现

| 工具 | 份数 | 位置 |
|---|---:|---|
| `parseJson` / `parseJsonObject` / `parseJsonTitle` | 9 | `dingtalk/card-callback.ts:22`、`settings/settings-test.service.ts:365`、`harness/core/no-progress-notice.ts:358`、`harness/core/todo-state-notice.ts:75`、`harness/tool/ask-user-questions-normalize.ts:23`、`session/run-trace.service.ts:547`、`session/session-title.service.ts:340`、`session/message-citations.ts:26`、`session/util/tool-result-summarizer.ts:1` |
| `asRecord` / `asObj` | 5 | `dingtalk/card-callback.ts:26`、`dingtalk/event-normalizer.ts:109`、`feishu/event-normalizer.ts:235`、`feishu/monitor.service.ts:335`、`session/util/tool-result-summarizer.ts:12` |
| `isPlainObject` | 5 | `harness/llm/json.ts:11`、`harness/llm/anthropic-llm-adapter.ts:1151`、`harness/llm/responses-llm-adapter.ts:1298`、`harness/core/no-progress-notice.ts:366`、`harness/core/todo-state-notice.ts:83` |
| `toNumber` | 4 | `admin/admin-analytics.service.ts:1706`、`usage/llm-call.repository.ts:113`、两个 LLM adapter |
| `hasText` | 2 | `common/case.ts:34` 已导出，`harness/core/harness-service.ts:1119` 又写私有版 |

- **建议**：新建 `common/safe-json.ts`（`parseJson` 判别联合、`asRecord`）与 `common/object.ts`（`isPlainObject`），先替换高频文件；`hasText` 统一 import。
- **风险**：低。注意各份 `parseJson` 签名不同（返回 `unknown | null` / 判别联合 / 直接抛），合并时统一成判别联合，调用点显式处理 `ok: false`。
- **R1 补充**：`harness/llm/json.ts:11` 的 `isPlainObject` 目前**未 export**，替换前先导出；另各份对「空串 / 非法 JSON / `null`」的返回不一致（有的返回 `unknown | null`，有的 `{ok:false}`），合并时保留这些区分，不要顺手按 OD-7 的口径把空串判成非法。

### OD-6【A】错误消息提取散落 210+ 处

- backend：`instanceof Error` 220 处，其中取 message 的三元 **183 处**（`e instanceof Error ? e.message :` 同型 74 处，R1 重数，原写 77）。
- 已有私有 helper 但互不复用：`usage/recording-llm-adapter.ts:63` `errorMessage`、`file/send-file.service.ts:501` `errText`、`feishu/monitor.service.ts:138` `describeError` 等。
- agent-cli：31 处逐字相同（`main.ts:55,192,202`；`repl/repl.ts:106,156,207,384,401`；`local/executor.ts` 8 处；`local/terminal-host.ts` 5 处）。
- admin：9 处 `e?.response?.data?.message || e?.message || '…'`；但 `views/release/ReleasePublishView.vue:127,158,205` 用 `err.message`，会丢掉后端 `data.message`（拿到英文 `Request failed with status code 500`）。
- **建议**：backend `common/errors.ts` 导出 `errorText(e: unknown): string`；agent-cli `src/util/errors.ts`；admin `src/utils/apiError.ts` 导出 `apiErrorMessage(e, fallback)`。三端语义统一为「有 `response.data.message` 取之，否则 `Error.message`，否则 `String(e)`」。
- **行为差异提示（R1）**：backend/agent-cli 把逐字相同的三元换成 helper 是零行为变化；但 `ReleasePublishView.vue:127,158,205` 从 `err.message` 换成 `apiErrorMessage` 会**改变用户看到的文案**（英文 `Request failed with status code 500` → 后端中文 message）。这是可见改进，但如果这一批要求严格零行为，先把这三处拆到批次 8。

### OD-7【B】`parseObject(argumentsJson) ?? {}` 在 11 个工具文件复制 14 份

- 位置：`harness/tool/impl/scheduled-task-tools.ts:93,150,242,279`；`shell-session-tool.ts:165`；`send-media-tool.ts:850`；`feishu-tools.ts:134`；`generate-image-tool.ts:229`；`open-web-page-tool.ts:97`；`page-tools.ts`；`web-search-tool.ts:53` 等。
- 每份都带「解析 + 空对象兜底 + try/catch→errorJson」样板；兜成 `{}` 后错误会变成「缺少参数 X」，掩盖「参数 JSON 非法」的真实原因。
- **R1 关键约束**：`parseObject('')` 返回 `null`（`harness/tool/json.ts:5-15`），而**无参工具常常就是空串**；多处已显式把空串当 `{}`（`mcp-call-tool.ts:125`、`mcp-describe-tool.ts:94`、`http-api-tools.ts:185,206`、`container-mcp-bridge.ts:188`）。因此统一入口必须区分：
  - `raw.trim() === ''` → `{}`（保持现状，不报错）；
  - 非空且 `JSON.parse` 失败，或解析结果不是普通对象（`null`/数组/标量）→ `errorJson('参数 JSON 非法: …')`。
  若直接按「parse 失败就报错」，所有无参工具会在 LLM 传空串时全部失败。
- **建议**：下沉到 `BaseTool.parseArgsOrError()`，按上面的两分支实现；逐工具替换并保留各工具自己的必填参数检查。
- **定级更正**：这不是「零行为变化」——错误文案会从「缺少参数 X」变成「参数 JSON 非法」，且参数全可选的工具会从「继续执行」变成「硬失败」。**不要放进批次 2**，应与第九节一起单独一批、每工具补成功/失败回归测试。

### OD-8【A/B】`SESSION_NOT_FOUND → null` 适配与飞书 client guard 复制

- `schedule/scheduled-task.service.ts:650,924,989,1494`：同一 `if (!(e instanceof BusinessException) || e.code !== ErrorCode.SESSION_NOT_FOUND.code) throw e;` 4 份（A）。这 4 处属于 OD-1 的 **B 类**（转 null 后走友好报错/停档期/收口 FAILED），**不要按「重复 if」直接删**；正确做法是用 OD-1 的 `findSession()` 替掉 try/catch，保留后面的判空与业务分支。
- `app-harness-engine.ts:288,296,316,324`：`飞书Bot不存在或未启用` 的 guard 4 份，连 `Number(appId)` 都重复（B）。
- **建议**：`getSessionOrNull()` 不再单独抽——由 OD-1 的 `findSession()` 覆盖；`requireFeishuClient(appId)` 抽一次。

### OD-9【B】`BaseTool.execute` 用 `arguments.length` 做运行时分派

- `harness/tool/tool.ts:41-72`：`execute(argumentsJson, a?, b?, c?, d?)` 按实参个数分派到 `executeWithUser` 的不同位置参数，配一串 `as` 强转；`tool.ts:108-129` 的 `callTool` 又按 `!== undefined` 决定传几个位置参数。
- 为兼容历史多 arity 调用，把类型安全换成了运行时猜参数位置；新增工具极易传错（sessionId/userId/workspace/agentId 全是 `unknown`）。
- **建议**：新增单一上下文入口 `execute(argumentsJson, ctx: ToolExecutionContext)`；旧签名保留薄适配层并标 `@deprecated`，禁止新代码使用。
- **R1 补充**：`execute` 的 2 参分支把「字符串」当 workspace、3 参当 `(sessionId,userId,workspace)`、4/5 参才带 agentId；`tool-dispatcher.ts:195-211` 又按实参个数二次分派。迁移必须**先加新入口 + 适配层、逐工具迁移、最后删旧签名**，不要与 OD-7 的 `parseArgsOrError` 同一批改——两处都动会让「参数错位」类问题无法归因。迁移期用 `npm test` + `scripts/agent-cli-e2e.sh` 之外，再手工验一个 LOCAL 工具（如 shell）与一个 CLOUD 工具（如 web_search）。

### OD-10【B】纯透传别名与重复计算

- `session/session.repository.ts:176` `selectById` → `findById`；
- `settings/settings.service.ts:976` `getSecretValue` → `getSecret`；
- `schedule/scheduled-task.service.ts:1107` `previewCron` → `buildCronPreview`；
- `session/session.service.ts:1337-1349` 三个一行透传 `messageRepo.*`；
- `session/session.service.ts:1743` 与 `:2123` 对同一 `startedAt` 解析两遍（先 `replace(' ', 'T')` 判有效性，再 `toIso` 重算）。
- **建议**：删除无语义别名；`toIso` 内联并只解析一次。

---

## 三、桌面端：类型声明被绕过，运行时防御补丁化

### OD-11【A】`(window as any).electronAPI` 78 处，类型声明早已存在

- `desktop/src/types/electron.d.ts:344` 有 249 行 `interface ElectronAPI`，`:610-612` 有 `declare interface Window { electronAPI: ElectronAPI }`（`electronAPI` 在 `:611`）。
- 26 个文件仍写 `(window as any).electronAPI`（共 **78** 处；桌面端非测试 `as any` 合计 83 处）；同时另有 **80** 处直接写 `window.electronAPI`，两种写法并存。
- 典型：`App.vue:24`、`composables/useStreamWS.ts:324,333,353,519,1039,1655,1707,1745`、`composables/useChat.ts:63,66,115,467,476`、`stores/browserLive.ts:256,273,378,394`。
- 缺失类型的成员只有 5 个：`mcpClose`、`mcpSync`、`readAgentsMd`、`watchSet`、`onWatchRelay`（R1 已在 d.ts 中逐个确认不存在）。
- **根因**：声明是非可选 `electronAPI: ElectronAPI`，Web/安卓下实际不存在，只能 `as any` 绕过。
- **建议**：声明改为 `electronAPI?: ElectronAPI`，补齐 5 个成员，全站改 `window.electronAPI?.x`；`utils/platform.ts:7` 的 `isElectronClient()` 一并去 cast。
- **风险**：低（纯类型），但**改动面大**：可选化后约 158 处（78 cast + 80 直写）需要补 `?.`，`npm run build` 会一次性报出来，按文件分批改。`useVersionCheck.ts:156` 直接 `return window.electronAPI`，返回类型会变成 `ElectronAPI | undefined`，调用方要处理。能力探测（如 `SkillManager.vue:261` 的 `listLocalSkills`）不要套用 `isElectronClient`，保留为具名能力判断。

### OD-12【A】axios 自定义 config 的 4 种 cast 写法

- `desktop/src/api/index.ts:345` `as any`；`:499-501`、`:1250-1251`、`:1265-1266` `as unknown as InternalAxiosRequestConfig`；`components/channel-binding/WeixinBotPanel.vue:214` `as any`。
- `skipErrorToast` / `skipBusinessCodes` 是文件内自认的内部约定字段，完全可以模块增强一次声明。
- **建议**：在 `api/index.ts` 增加 `declare module 'axios' { interface AxiosRequestConfig { skipErrorToast?: boolean; skipBusinessCodes?: number[] } }`，删除全部 cast。

### OD-13【A】`catch (e: any)` 72 处 + `toastShown` 手写 cast 23 处

- `catch (e: any)` / `catch (error: any)` 71 处（backend 为 0；R1 重数，原写 72），集中在 `workspace-file-provider.ts`、`workspace-git-provider.ts`、`useGitManager.ts`、`useFileManager.ts`、`useChat.ts` 等；随后各自写 `e?.message || '…'`、`(e as { response?: … }).response?.status`。
- `toastShown` 去重靠 23 处手写 `as Error & { toastShown?: boolean }`（如 `useChat.ts:629,676`、`useGitOperations.ts:75`、`workspace-file-write.ts:47`）。
- **建议**：定义 `ApiError`（`message`、`status`、`code`、`toastShown`）与 `toApiError(e: unknown)`；catch 保持 `unknown`。

### OD-14【A】其他 `as any` 逃逸

- `File.webkitRelativePath` 本就有 DOM 类型，`components/skill/SkillManager.vue:328,647,682` 仍 cast 三次。
- `stores/session/messages.ts:1114`：`call.status = (data.status as any) || 'success'`，任意字符串可进入 `'pending'|'running'|'success'|'error'` 联合。
- `useChat.ts:616,669,884`：`catch (error: any)` + `error?.response?.data?.message` 三层猜形状。

---

## 四、同一字段/数据跨层重复防御

### OD-15【A/B】桌面端跨层兜底

| 位置 | 重复情况 |
|---|---|
| `api/index.ts:554-556` + `WorkspaceOverviewPanel.vue:228` / `ScriptPathPickerDialog.vue:93` / `TaskView.vue:497` | `fetchWorkspaceOverview` 已 `data ?? { entries: [], error: null }`，3 个调用方再 `result.entries ?? []`；`entries` 本身是必填数组（A） |
| `stores/session/messages.ts:937` + `useChat.ts:820` + `useStreamWS.ts:1470` | `getMessages()` 已恒返回 `[]`，调用方仍 `?? []`（A） |
| `useChat.ts:267-273` / `SubagentChatPanel.vue:250-255` / `SideChatPanel.vue:819-824` | `compactionEvents/progressNotes` 的 `Array.isArray` 守卫复制 3 份，mapper 已接受 `undefined \| null`（B） |
| `useStreamWS.ts:209-211` + `chatSessionActions.ts:22-23` + `messages.ts:1519-1531` | 队列数据在 fetch 两层 + setter + getter 共 4 层 normalize（B） |
| `useStreamWS.ts:1934-1938` | `inbound_queue_updated` 内联解析 `data?.items || []`、`as 'feishu'\|'local'`，绕开 `utils/queue-view.ts:104` 的 `readInboundQueueSnapshot`（注释明说「避免两侧默认值漂移」）（A） |
| 9 处 | `isElectronClient` 本地重写：`useChat.ts:86,232`、`useEditorTagPanels.ts:109,282`、`SideChatPanel.vue:258`、`WorkspaceChip.vue:198`、`ChatInput.vue:301`、`WorkspaceConfigFields.vue:79`、`SkillManager.vue:261`；口径已分叉（B） |
| `useStreamWS.ts:1078` | `routeEvent(msg: any)`：59 个 case、26 处 `if (sessionId)`、20+ 处逐字段 `typeof`，单函数约 900 行（A） |
| `stores/session/messages.ts` | 19 处 `sessionMessages.value.get(sid) ?? []`（`:681,701,728,1024,1047,1075,1121,1156,1180…`），已有 `getMessages()` 未复用（A） |
| `stores/session/messages.ts` | 24 处 `getActiveSessionId() ?? ''`，45 处 `Map.get(...) ?? 默认值`（A） |
| `composables/workspace-file-provider.ts` | `...(typeof data?.workspaceRoot === 'string' ? { workspaceRoot: data.workspaceRoot } : {})` 原样 6 次；`mtime` 映射 2 次（A） |

- **建议**：
  - 每个数据形状只保留一个 normalize 边界（API 层或 store setter），调用方信任类型；
  - 抽 `activeValue(map, fallback)` / `sessionValue(map, sid, fallback)`；
  - `isElectronClient` 统一 import；能力探测单独命名（如 `supportsLocalSkills()`）；
  - `routeEvent` 定义 `WsStreamMessage` 判别联合并在边界做一次校验，按 type 拆 handler map；
  - `withWorkspaceRoot(data)` / `mapEntry()` 各抽一次。

### OD-16【A】WS `device_status` 双层校验

- `useStreamWS.ts:1092-1105` 先判 `deviceId`、`clientType`、`terminalHost` 类型；
- `stores/session/list.ts:802-808` 的 `applyDeviceStatus` 再判 `deviceId`、`clientType` 枚举、`terminalHost` 白名单。
- **建议**：只留 store 层（或只留边界层）一次。

### OD-17【A】必填值与 props 再兜底

- `ChatMessage.content` / `MessageSegment.content` 均为必填 `string`（`desktop/src/types/chat.ts:57-59,101`），全仓仍有 31 处 `content || ''` / `content ?? ''` / `content?.`；`MessageBubble.vue` 单文件 10 处（`:18,393,405,523,668,670,707,710,779,782`）。
- `ThinkingBlock.vue:52` `props.thinking || ''`（`thinking: string` 必填）；`TaskInspector.vue:1031` `props.title || ''`（`title: string` 必填）。
- `useChat.ts:626` `sessionStore.removeLastUserMessage?.(...)`——store action 恒存在。
- `utils/chatMessage.ts:505-508`：`normalizeMessageRole` 只会返回三个角色，后续 `if (role !== 'user' && ...)` 恒 false。
- `TaskView.vue:1540-1557`：`res?.data`（axios response 恒有 data）+ `Array.isArray(...) ? ... : []`；`:1477-1481` 对 `Session.executionMode` 等必填联合再 `|| 'CLOUD'`、`|| 'READ_ONLY'`。
- `TaskInspector.vue:691-694`：模板 `v-if="showTraceEntry"` 已保证 `sessionId` 非空，`openTrace` 内再判一次（注释自认双重防御）。
- **建议**：删 `|| ''` / `?.`；如确需防脏数据，在 `mapApiMessagesToChat` 一处收敛；必填 props 直接使用；模板已收窄的用非空断言或参数签名传递。

---

## 五、不可达的 try/catch 与 null 守卫（纯删除项）

### OD-18【A/B】backend

| 位置 | 问题 |
|---|---|
| `feishu/agent-inbound-handler.ts:381-385` | `await createProgress().catch(() => null)` 外层再包 `try/catch`，外层永远不可达（A） |
| `session/session.service.ts:1909-1914` | `session?.userId` 是死代码（`getSession` 保证非空）；`onAgentSwitched` 当前唯一实现 `app-container-runtime.ts:236-244` 是同步返回 + 内部 `.catch`，不会同步抛，故外层 `try/catch` 也不可达。但它是**可选注入点**（`(...) => void`），删 try/catch 前确认没有测试/未来装配会同步抛；只删 `?.` 是零风险的（A） |
| `harness/core/harness-service.ts:489-494` | 注释承认端口自身 fail-open，仍叠 `?.` + `.catch` + `?? null` 三层（A）——**R5 更正：`.catch` 不删**。回归 spec `progressNoteConfigSurvivesPortFailure` 明确钉住「端口实现抛异常时 buildContext 必须存活」，fail-open 是契约不是巧合；`?? null` 删（下游 `== null` 已归一），`?.` 因字段可选保留 |
| `harness/core/harness-service.ts:255-259` | 对自产普通对象 `JSON.stringify` 包 try/catch，catch 后静默走另一持久化分支（B） |
| `session/ws/streaming-ws-registry.ts:468,504,535,582,839` | 5 个方法参数均声明非空，却整组 `if (userId == null \|\| !deviceId \|\| event == null)`（A） |
| `settings/settings.service.ts:388,417` | `editable == null \|\| editable !== 1`，前半恒假（A） |
| `harness/tool/impl/scheduled-task-tools.ts:103` | `getSession` 返回非空（不存在即抛），`if (current)` 恒真（B） |
| `feishu/agent-inbound-handler.ts:97-100` | `text: string` 仍 `text ?? ''`；`names` 元素 string 仍 `name == null`（B） |

> **前置（R1 补充）**：本表里所有「`getSession` 恒非空」类判断（如 `scheduled-task-tools.ts:103`）都依赖 OD-1 先收窄 `harness/deps.ts` 的 `SessionService`；收窄前删 `if (current)` 会被 tsc 拦下（类型仍可空）。另外 `send-media-tool.ts` 的判空是测试缝，不在本表删除范围。

> **注意**：`harness/core/agent-loop.ts:770-776` 的 `loadContextAnchor` 空 catch 不属于纯冗余——它吞掉失败后压缩阈值会静默失效，建议单独修（至少 `harnessLog('warn', …)`），不要与批量删除混在一起。

### OD-19【A/B】desktop

| 位置 | 问题 |
|---|---|
| `components/task/TaskIndexPanel.vue:1876-1890` | `Promise.allSettled` 永不 reject，外层 catch 死代码，且与 `results.some(rejected)` 重复弹同一 toast（A） |
| `utils/trace-display.ts:254-259` | 包住纯查表函数 `getToolDisplayName`，不会抛（A） |
| `utils/android-server-config.ts:21-27` | `?.` 已处理缺失，`try/catch` 不可达（A） |
| `api/index.ts:129-139` | `if (error && typeof error === 'object')`——上方 `error.response` 已解引用，守卫恒真（A） |

---

## 六、类型上死的 `typeof` / `Array.isArray`

### OD-20【B】`typeof` 已声明为 `string` 的参数

- `file/workspace-write.service.ts:540,555`；
- `skill/staged-skill-writer.ts:23`；
- `release/release.service.ts:70,156`；
- `harness/local/local-file-fetch.service.ts:202`；
- `harness/tool/prompt-image-resizer.ts:260`——**R5 更正：不删**。IM 入站 payload 走 JS 层调用，bugcheck spec（store-compression-invariants）明确断言 `undefined` 按「原样返回」处理；这正是本条建议里「确需防 JS 调用方」的情形，`typeof` 是活契约；
- `harness/approval/approval-registry.ts:72`；
- `harness/experience/experience-index.service.ts:362`；
- `approval-rule/approval-rule.service.ts:222`；
- agent-cli `local/file-ops.ts:226-229`（`workspace: string` 仍 `typeof`）；
- agent-cli `ws/ws-client.ts:44-66`（自己 `JSON.stringify` 再 `JSON.parse` 回来做 `typeof`）。
  - **R5 更正：此条不是死代码，不删**。`clone` 是 `JSON.parse` 产物，`clone[key]` / `clone.data[key]` 类型为 `unknown`，`typeof` 是对它的真实收窄（截断二分需要它判断「该字段是不是字符串」）；stringify→parse 回读是为了拿到可变的索引化副本再按字节预算重序列化。原判「typeof 已声明 string」不适用于此（`payload: object` 本就没声明字段类型）。
- **建议**：删除 `typeof`，保留长度/`\0`/路径段等实质校验；若确需防 JS 调用方，在 route/tool 入口统一断言一次。

### OD-21【A/B】`Array.isArray` 对自身产出的数组

- `harness/core/composite-agent-event-listener.ts:12-14`：构造签名写成 `AgentEventListener[] | AgentEventListener[]`（**同型并集，源码笔误**，原意应为 `AgentEventListener | AgentEventListener[]`），所以 `Array.isArray` 恒真、`filter(l != null)` 多余。当前所有调用点都走 `CompositeAgentEventListener.of(...)` 传数组，**收窄成数组入参是安全的**；若想恢复「单个 listener 也可传」的原意，则把签名改成 `AgentEventListener | AgentEventListener[]` 并保留分支——二选一，不要只删分支（A）
- `permission/permission.service.ts:433` 与 `feedback/feedback.service.ts:320`：两份逐行相同的 `normalizeBatchIds`，参数已是 `number[]` 仍 `Array.isArray`（B）。
- `http-tool/http-tool.service.ts:421`：唯一调用点 `:356` 传 `draft.params ?? []`，`Array.isArray` 不可达（B）。
- `utils/chatMessage.ts:410,526`：`rawMsg?.fileChanges && Array.isArray(...)`，`Array.isArray` 已覆盖 null/undefined（B）。
- `views/task/TaskView.vue:1540-1557`：`res?.data` + `Array.isArray` 双保险（A）。

### OD-22【A/B】`admin` 行级重复清洗

- `admin/src/composables/useAgentRelations.ts:35-46`：`Array.isArray(data) ? data : []` → `Number(row?.id)` → `typeof row?.name === 'string'` → `Array.isArray(row?.skillNames)` → `.filter(...)` 五层。
- `views/skill/SkillListView.vue:455-464`：`(Array.isArray(data) ? data : [])` → 行级 `typeof` → `Number(row.agentId) || 0`。
- `views/agent/AgentListView.vue:391-395`：对 `skillNames/mcpServerIds/httpToolIds/featuredTools` 连做 4 次 `Array.isArray`。
- **建议**：API 层按端点做一次 `parseAgentRow` / `parseSkillGrant` 返回强类型；或 contracts 把后端 `toVO` 已保证的字段改必填。

---

## 七、admin：真正的问题是类型层没解包

### OD-23【A/B】axios 返回类型与实际 Result 信封不一致

- `admin/src/api/index.ts:59-80` 拦截器成功分支 `return response.data`（实际是 `Result<T>` 信封），但 TS 仍认为返回 `AxiosResponse<T>`。
- 结果：**115 处** `const { data } = await api...`、**51 处** `data || []`、**22 处** `data?.records || []`；`components/ReadinessBanner.vue:73` 只能用 `api.get<unknown, { data: ReadinessVO }>` 绕过。
- `views/analytics/composables/useScopeQuery.ts:88-95` 的 `res as unknown as { code?: number; data?: T | null }` 中 `code?` 声明后从未读取，`payload == null` 与拦截器成功语义重复。
- **建议**：增加 `apiGet<T>(url, config?): Promise<T>`（内部 `result.data`）或做模块增强把返回类型改成 `Result<T>`；全量替换 `const { data } = await api.get(...)`。
- **风险提示（R1）**：部分端点的 `data` 合法为 `null`（删除类、空态 VO），`apiGet<T>` 要允许 `T = null` 或另设 `apiGetVoid`，否则会把「空」错标成 `T`；另外 115 处替换量很大，建议先加 `apiGet` 再按 view 分批替换，不要一次性全局改（`admin` 没有 ESLint，只能靠 `vue-tsc -b` 兜底）。

### OD-24【B】admin 列表三层防御

- `views/session/BrowserReplayListView.vue:329-333`：`data?.records || []`、`data?.total || 0`——`records`/`total` 在 `contracts/browser-replay.ts:91-98` 是必填，这两处 `?.`/`||` 是冗余；**但 `truncatedCandidates` 在契约里是 `?: boolean`（可选）**，组件的 `data?.truncatedCandidates === true` 是正确处理，不算过度防御（R1 更正）。
- `views/settings/components/ContainerHostsPanel.vue:137-141`：`Array.isArray(data?.entries) ? data.entries : []`，注释自认是防「对象上取到 `Array.prototype.entries`（函数）」——这是 `any` 响应逼出来的原型级防御。
- **建议**：API 层保证非空 payload；组件直接赋值；确需防网关异常则在 API 层做一次形状断言并抛错。

### OD-25【A/B】admin 模板化 catch

- **284** 个 catch 块（R1 重数；原写 253），**102** 个带「拦截器已提示」注释（原写 96）；`finally` 块 141 个，其中相当一部分是 `catch {} finally { loading = false }` 同构。
- `views/user/UserDetailDrawer.vue:364-447`：`loadSessions/loadTasks/loadCommands/loadSkills/loadGitCredentials/loadEnvVariables/loadMcpServers` 七个函数结构完全相同，只有 URL、目标 ref、`loadingTabs` key 不同；每个都带 `if (!props.user) return` + try + `catch { /* 拦截器已提示失败 */ }` + finally。
- **建议**：抽 `useAsyncResource<T>(fetcher, { keepPrevious: true })`，内部统一处理 `loading/error/seq/吞掉拦截器错误`；`UserDetailDrawer` 七个 tab 改为一个 `loadTab(name, url)` 表驱动。

---

## 八、agent-cli 的重复校验与兜底

### OD-26【A】`local --serve` 校验：只有 1 处是死代码（原报告误判为 3 处重复）

- `agent-cli/src/args.ts:350-352`：`--serve` 但首个位置参数不是 `local` → 抛错。**这是独立约束，不是重复**：`mao-agent --serve`（不带 `local`）必须被拒绝，否则 `--serve` 会被静默忽略、落到默认命令。
- `agent-cli/src/args.ts:438-440`：`command === 'local' && !serve` → 抛同一句。**也是独立约束**：`mao-agent local`（不带 `--serve`）必须被拒绝。
- `agent-cli/src/commands/local.ts:85-88`：`if (!cfg.serve)` 第三次 `writeErr` + `return EXIT.GENERAL`。`cmdLocal` 只在 `main.ts:185-186` 的 `case 'local'` 进入，而该分支已被 `args.ts:438` 保证 `serve === true`——**这一处才是死代码**。
- **建议（更正）**：只删 `local.ts:85-88`；`cmdLocal` 的 `ctx.cfg` 可用 `CliConfig & { serve: true }` 让编译器保证。**不要删 `args.ts:350`**——删了会把「`--serve` 被静默忽略」变成新行为。
- **验证**：`cd agent-cli && npm run build && npm test`；手工跑 `mao-agent --serve`（应报「请使用 mao-agent local --serve」）、`mao-agent local`（应报同一句）、`mao-agent local --serve`（应正常启动）。

### OD-27【A】rest-client 三重兜底 + 非信封穿透

- `agent-cli/src/rest/rest-client.ts:210-218`：`hasOwnProperty('code')` 放行无 `code` 的 200 响应，再 `as unknown as T`、`?? (undefined as T)`；`null` 被洗成 `undefined` 后仍被类型系统当作 `T`。
- **建议**：200 且非 `Result` 信封直接抛 `CliError('响应缺少 Result 信封')`；删除 `as unknown as T` 与 `??`。

### OD-28【B】catch 后伪造默认值

- `commands/update.ts:60-67`、`util/version.ts:5-10`：读版本失败返回 `'0.0.0'`，`mao-agent --version` 会显示 0.0.0，update 会提示「已安装 0.0.0」。
- `commands/chat.ts:386`：历史加载失败 `.catch(() => [] as string[])`，被当成「无历史」。
- admin 同型：`views/settings/SystemSettingsView.vue:910-925`，`fetchAgents`/`fetchModels` 失败把 `agents`/`models` 清成 `[]`，一次网络抖动清空下拉选项。
- **建议**：catch 中至少 `logger.warn` 并保留上一次值；版本读取失败抛 `CliError`；历史加载失败给一行提示。**这类改动会改变用户可见行为，建议单独立项。**

---

## 九、掩盖错误的静默 catch（需单独评审）

以下不是纯冗余，而是「用默认值/空态掩盖真实故障」，修复会改变行为。R1 已逐条对照源码核实影响，并补上「改之前必须先解耦」的点——**这一节的风险不在「要不要改」，而在改的顺序**。

| 位置 | 现状（已核实） | 影响 | 改动前必须处理 |
|---|---|---|---|
| `desktop/src/stores/agent.ts:45-52` | `fetchAgent` catch 全部 `return null` | 返回值无法区分「不存在 / 401 / 403 / 500 / 网络错误」；但拦截器对 403/500/网络错误**已经弹过 toast**，用户并非完全无感知 | `TaskView.loadSession:1489` 在同一个 try 里 `await agentStore.fetchAgent(...)`，紧接着写 `lastViewedSession`（:1490-1506）。若改成抛错，会跳到 catch、**静默丢掉新建任务预填的 agentId/executionMode/workspace/permissionLevel/modelId**。先把它移出该 try 或单独 catch，再改语义 |
| `desktop/src/views/task/TaskView.vue:1503-1505` | `loadSession` 任何错误都静默 `setActiveSession(sid)` | 用户看到空白任务页；404（会话已删）与网络错误不可区分；`lastViewedSession` 也不会写 | 加错误态时**不要 return**：catch 之后还有 side task tab 恢复（:1507+），提前返回会让边路 Tab 不再恢复。建议只置 `loadError`，恢复逻辑照跑 |
| `desktop/src/components/chat/SubagentChatPanel.vue:256-258` | 历史加载失败空 catch | **不是空白**：模板在 `displayMessages.length===0 && !sending` 时显示「等待子代理开始输出…」（:14-17），失败会被误读成「子代理还没开始」 | `historyLoaded` 只用于「已加载则跳过重复拉取」（:234），不是错误态；新增错误态不要拿它兼作 loading 判断，否则会改变重进面板时的重拉行为 |
| `desktop/src/components/chat/SideChatPanel.vue:832-834` | 历史加载失败空 catch | 真实会话（`hasRealSession`）下消息区确实**空白**；未建会话时走 `side-chat-empty` 预览态，不会暴露失败 | 面板可能已有 WS 实时消息，错误态不能清空 `displayMessages`，只能追加提示 |
| `desktop/src/api/index.ts:576-583` | `fetchWorkspaceReferences` 除 400 外也吞成 `[]` | 删除确认弹层把「读取失败」显示成「无引用」；但后端删除接口对进行中引用仍会回 409，**不会真的误删**，属于误导性 UX | 弹层打开时已先 `deleteState.references = []`（`WorkspaceOverviewPanel.vue:251`），失败与「无引用」视觉一致。建议 API 返回 `{ok:false}` 或抛错，由弹层显示「引用清单读取失败，删除前请确认」 |
| `backend-ts/src/harness/core/agent-loop.ts:770-776` | `loadContextAnchor` 失败空 catch | `loadContextAnchor` 内部走 `getSession`，会话被删时抛 `SESSION_NOT_FOUND`；空 catch 让 `lastPromptTokens/contextAnchorMsgId` 保持 0，**压缩阈值静默失效**；DB 瞬断同样被吞 | 至少 `harnessLog('warn', ...)`。注意它每轮都会重试（`lastPromptTokens > 0` 才跳过），加日志后不要变成每轮刷屏 |
| `backend-ts/src/feishu-client.ts:120-125` | 轮次偏移查询失败静默返回 0 | `getMessages` 抛 `SESSION_NOT_FOUND`（会话已删）时返回 0 是合理的；但 DB 错误也返回 0，且无日志，出问题无法定位 | 区分 `SESSION_NOT_FOUND`（返回 0，静默）与其它错误（至少 warn）；不要直接改成抛错——进度卡片偏移失败不该阻断主流程 |

- **建议（R1 修订）**：
  1. **先分级，再改**：`SESSION_NOT_FOUND` / 404 → 空态或静默；其它错误 → 日志 + 错误态/冒泡。
  2. 桌面端**优先「置错误态」而不是「重新弹 toast」**：axios 拦截器已对 403/500/网络错误弹过 toast，再冒泡到调用方弹一次就是双 toast（`toastShown` 标记就是为此存在）。
  3. 后端静默 catch 至少补 `harnessLog('warn', '<场景> sessionId=…', e)`，但注意热路径（每轮/每批）的刷屏。
  4. 这批改动**必须逐条单独提交**，每条都能用「构造该错误 → 观察 UI/日志」验证；不要和纯删除项混在一个 commit。
  5. 本节的 6 条**不建议一次全改**：优先 `agent-loop`（只加日志，零 UI 风险）与 `feishu-client`（分级日志）；`fetchAgent`/`TaskView` 先解耦再改；两个聊天面板与 `fetchWorkspaceReferences` 放最后。

---

## 十、shared/contracts：冗余可选字段与双重类型

### OD-29【A】`PageResult<T>` / `PageQuery` 是死契约

- `shared/contracts/src/pagination.ts:5-15` 定义并导出，全仓 **0 个消费者**。
- 同时三个端点各自重抄同一形状：
  - `model.ts:58-63` `ModelPageResult`
  - `inbox.ts:37-42` `InboxListResult`
  - `browser-replay.ts:91-98` `BrowserReplayListResult`
- **建议**：三处改为 `extends PageResult<...>`（三个形状的 `records/total/page/size` 与 `PageResult<T>` 完全一致，`BrowserReplayListResult` 只是多一个可选 `truncatedCandidates`，可直接 `extends`）。`PageQuery` 与 `PageResult` 不同，**0 消费者且 `ModelListFilter` 没有 page/size 字段**，无法直接接入；没有实际分页查询契约就删除，不要为了「用上」硬塞进 filter。

### OD-30【A】`ApiProtocol` 联合未落到字段（R1 更正：收窄位置在写入 DTO，不在 VO）

- `shared/contracts/src/model.ts:20` 定义 `ApiProtocol = 'openai-compatible' | 'anthropic' | 'openai-responses'`；
- `:25` 却是 `apiProtocol?: string | null`，`:28` `effort?: string | null`（合法值只在注释里）。
- 消费端 `admin/src/utils/llmCallLabels.ts:59-74` 必须 `code as ApiProtocol | 'unknown'` + `?? protocol` 兜底。
- **R1 更正（重要）**：**不要把 `ModelVO.apiProtocol` 收窄成 `ApiProtocol | '' | null`**。契约注释明确「入库原样保留……联合内只声明显式 code」，历史行可能带联合外的脏值；`llmCallProtocolLabel` 的 `?? protocol` 是**有意的未知值回落**，不是防御冗余，收窄会让它变成死代码或被迫再加 `as`。
- **正确方向**：收窄**写入 DTO**——`backend-ts/src/model/model.routes.ts:22-23` 的 `apiProtocol?: string` / `effort?: string` 改为 `ApiProtocol | ''` / `EffortValue | ''`；service 已有 `apiProtocol 只能是…` 与 `normalizeEffort` 校验（`model.service.ts:193-201`），请求类型与运行时校验同口径后，调用方在编译期就能发现非法值。读 VO 保持 `string | null`，并在注释里写清「可能含历史脏值」。
- **收益**：新增/编辑模型的调用点不再能传任意字符串；消费端 `as` 保留（它是在收窄查找键，不是猜形状）。

### OD-31【B】全可选 + 注释表达判别联合

- `shared/contracts/src/ws.ts:515-519` `BrowserQualityControl` 三字段全可选，互斥关系只写在注释；后端只能手写 `parseBrowserQualityControl` 逐字段运行时探测（`streaming-ws-handler.ts:329-341`）。
- `ws.ts:431` `reason: BrowserLiveStopReason | string`，枚举形同虚设。
- `ws.ts:234-243` `WsRunnerConnectedData` 的 `binaryFrames?`/`watchGate?` 注释明确「仅为老 sidecar 保留，勿删」。
- **建议**：`BrowserQualityControl` 改判别联合或拆帧类型；`reason` 去掉 `| string`，未知值用 `'unknown'` 成员承接；老字段标 `@deprecated` 并设移除版本。

### OD-32【B】`AgentVO` 全可选 + `PageToolName` 三份定义

- `shared/contracts/src/agent.ts:25-63`：`AgentVO` 几乎全 `?`，是 admin 36 个 `ref<any[]>` 与行级清洗的根因。
- **R1 更正**：原写「`toVO` 全部赋值」不准确。`agent/agent.routes.ts:412-500` 里**条件赋值**的字段有 `creatorName`、`skillNames`、`mcpServerIds`、`httpToolIds`、`gitAllowedDomains`（行列为 null 时不写），这些必须保留可选；`id` 来自 `Agent.id?: number`（`agent/types.ts:13`）、`description` 来自 `Agent.description?: string | null`，改成必填要同时补 `?? null` / 处理 undefined。
- **可安全必填的字段**：`name`、`systemPrompt`、`avatarUrl`、`isDefault`、`enabled`、`clientVisible`、`experienceLibraryEnabled`、`defaultModelId`、`featuredTools`、`reportIssueEnabled`、`imageModelId`、`audioModelId`、`experiences`、`suggestedQuestions`、`createdAt`（`toVO` 均无条件赋值）。改前先用 `grep -rn "AgentVO" admin desktop backend-ts` 确认没有手写构造点。
- `PageToolName` 三份：`contracts/ws.ts:123`、`sdk/embed/src/page/types.ts:110`、`contracts/page.ts:18-34`（读/写拆分）。
- **建议**：`AgentVO` 按上面的白名单分批必填（先改 `name`/`systemPrompt`/布尔开关，跑三端 build；再改其余）；`PageToolName` 由 `PageReadToolName | PageWriteToolName` 组合生成，SDK 直接 `import type`。

---

## 十一、建议实施顺序（待评审确认）

> 原则：先做「零行为变化的删除/合并」，再做「改变错误呈现」的修复；每批独立可回滚。

| 批次 | 内容 | 涉及编号 | 验证 |
|---|---|---|---|
| **0. 基线** | 先确认 `main @ 952b9f4b` 三端 build+test 全绿，记录基线 | — | backend `npm run build && npm test`；desktop/admin `npm run build`；agent-cli `npm run build && npm test` |
| **1. 后端契约收口** | 新增 `findSession`；15 处 catch 与 4 处 scheduled-task 适配改用它；5 个接口收窄；`normalizeEntities`/`normalizeChatMessages` 收窄 | OD-1、OD-2 | `cd backend-ts && npm run build && npm test`（会暴露 133 个 spec 替身） |
| **2. 防御工具收口** | `common/errors.ts`、`common/safe-json.ts`、`hasText` 复用 | OD-5、OD-6、OD-8 | 同上 |
| **3. 桌面类型恢复** | `electronAPI?`、axios config 模块增强、`ApiError`/`toApiError` | OD-11、OD-12、OD-13、OD-14 | `cd desktop && npm run build` + 受影响单测 |
| **4. admin 解包收口** | `apiGet<T>` + 列表直赋 + `useAsyncResource` | OD-23、OD-24、OD-25 | `cd admin && npm run build` |
| **5. 纯删除死分支** | 不可达 catch/null/typeof/Array.isArray、route-service 重复归一化 | OD-3、OD-18、OD-19、OD-20、OD-21、OD-22 | backend `npm test` + desktop `npm run build`；OD-3 先跑 session/schedule spec |
| **6. 跨层归一化** | 单一 normalize 边界、`sessionId` 边界转换、`routeEvent` 拆分 | OD-4、OD-15、OD-16、OD-17 | desktop `npm run build` + 相关单测 |
| **7. contracts 收口** | `PageResult`、`ApiProtocol`（只改写入 DTO）、`BrowserQualityControl`、`AgentVO`、`PageToolName` | OD-29～OD-32 | 三端 build（契约改动会触发 tsc 穷尽检查）；`AgentVO` 按字段白名单分批 |
| **8. 行为变化（单独评审）** | 静默 catch 分级、默认值伪造、`parseArgsOrError` 错误口径 | OD-28、OD-7、第九节清单 | 逐条单独提交 + 构造错误验证；每工具补成功/失败回归测试 |

**建议顺序**：批次 1 → 2（纯后端，可全量测试验证）→ 3 → 4（纯类型/解包）→ 5 → 6 → 7 → 8。批次 8 不要与前面任何一批合并提交。

**每批的前置纪律**：
- 批次 1 的 `findSession` 是后续所有「删 null 分支」的前提；**没有 `findSession` 就不要删 `.catch(() => null)`**（那是 B 类降级，不是冗余）。
- 批次 5 的 OD-3 先改 route 侧；`targetDeviceId` 白名单属于安全校验，不参与「去重」。
- 批次 7 的契约必填化先用 `grep -rn "<VO 名>"` 找全构造点，再改类型；只靠 tsc 会漏掉 `as` 断言的写入点。
- 每批结束都落盘看摘要（`npm test > /tmp/x.log 2>&1; echo exit=$?`），不要用 `tail` 截断。

---

## 十二、不建议动的地方（边界防御）

以下防御是必要成本，不应按本文思路删除：

- LLM 输出解析与工具入参校验（`harness/llm/*`、`harness/tool/impl/*` 的 `parseObject`/必填参数检查）；
- WS 帧解析与鉴权（`session/ws/*`、`useStreamWS.routeEvent` 的边界 `typeof`）；
- DB 行映射（`Number(row.x)` / `String(row.x)`，`session.repository.ts` 等）；
- 安全校验：SSRF（`common/ssrf.ts`、`signal/probe-client.ts`）、路径沙箱（`harness/safety/path-sandbox.ts`）、权限（`@RequirePermission`、`requireSessionOwner`）、文件名清洗；
- 兼容旧客户端/旧 sidecar 的可选字段（需按 `@deprecated` 计划移除，而非立即删除）。

---

## 附录：审查覆盖与未覆盖范围

- **已覆盖**：backend-ts 的 session/ws/harness/settings/schedule/feishu/dingtalk/openapi/file/agent/admin 域；desktop 的 composables/stores/api/大组件（`useStreamWS`、`messages`、`MessageBubble`、`TaskInspector`、`TaskView`、`TaskIndexPanel`）；admin 的 api 层与主要 views；agent-cli 的 args/commands/rest/ws/local；shared/contracts 全量。
- **未深挖**：android 原生 Java（仅规模核对，2044 行）、sdk/embed 运行时逻辑、scripts 部署脚本、Playwright 测试代码。
- **复核提醒**：标注 B/C 的条目在实施前需再确认行号（本轮为 2026-12-08 基线，后续提交可能漂移）。

### R1 复核记录（2026-12-08）

**逐条对照源码确认成立**：OD-1 的 15 处 `.catch(() => null)` / 8 处 `?.` / 生产唯一抛错实现；OD-2 的 7 个调用点与 `:1644` `?? []`；OD-3 的 route/service 双重归一化（含 trace clamp 行为等价）；OD-5 的 9/5/5 份重复定义；OD-6 的 backend 220 处 `instanceof Error`、183 处三元、agent-cli 31 处逐字同型、admin 9 处；OD-9 的 arity 分派；OD-11 的 78/80 处与 5 个缺失成员；OD-19 的 `Promise.allSettled` 死 catch、`trace-display` 纯查表、`android-server-config` 的 `?.`；OD-23 的 115/51/22 计数；OD-25 的 `UserDetailDrawer` 七个同构 loader；OD-29 的 `PageResult` 0 消费者且三个形状可 `extends`；OD-30 的 `apiProtocol?: string | null`；OD-32 的 `AgentVO` 条件赋值字段。

**R1 更正（会影响实施安全）**：
1. **OD-1**：原「6 个接口收窄 + 删除 `.catch(() => null)` 与死 null 分支」会把 B 类降级路径（飞书/钉钉/取消幂等/定时任务友好报错）删掉，造成行为回归。改为「新增 `findSession`、替换 catch、只删 A 类死分支」；`signal/watcher` 与 `send-media` 的可空类型是测试缝，不收窄。
2. **OD-1 计数**：`getSession` 引用 102 → **175**（非测试）；`?.` 8 处（6 处无 catch）经复核无误，`scheduled-task:920-927` 从「死 null 分支」改判为 B 类。
3. **OD-26**：三处并非同一约束；`args.ts:350` 与 `args.ts:438` 是互补校验，只有 `local.ts:85` 是死代码。删 `args.ts:350` 会让 `mao-agent --serve` 被静默接受。
4. **OD-7**：`parseObject('')` 返回 null，而无参工具常传空串；统一入口必须保留「空串→{}」，否则所有无参工具失败。该项从「零行为变化」改列为批次 8。
5. **OD-32**：`toVO` 并非全部赋值；`creatorName`/`skillNames`/`mcpServerIds`/`httpToolIds`/`gitAllowedDomains` 条件返回，`id`/`description` 需处理 undefined。
6. **OD-11/OD-25 计数**：`(window as any).electronAPI` 70→78、直写 76→80、d.ts 行号 610→611；admin catch 253→284、带注释 96→102。
7. **OD-30**：收窄位置从 `ModelVO.apiProtocol` 改到**写入 DTO**。契约注释明说「入库原样保留、联合内只声明显式 code」，历史脏值可能不在联合内；`llmCallProtocolLabel` 的 `?? protocol` 是有意回落，不能按「删兜底」处理。

**仍建议实施前再看一眼**（B/C 且本轮未逐行复核）：OD-15 的 `routeEvent` 拆分、OD-23 的 `apiGet<T>` 全量替换、OD-24 的 admin 列表三层防御、OD-31 的 WS 判别联合。

### R2 实施记录（2026-12-08）

**批次 1 已实施并提交**（commit `3bb90e64`，backend build + 576 文件 / 7647 用例全绿）：
- OD-1：`SessionService.findSession` 落地；15 处 `.catch(() => null)` 全部替换（验收 grep 清零）；5 个接口收窄为 `Promise<Session>`（watcher / send-media 测试缝未动）；A 类死分支删除 20+ 处；B 类降级全部保留。
- OD-2：`normalizeEntities` 改泛型收窄（原 `as Message[]` 在掩盖 `harness/deps.Message` 与 `session/types.Message` 的必填性差异）、`normalizeChatMessages` 收窄，9 个调用点 `?? 兜底` 删除。
- spec 替身对齐生产契约：会话已删由 `findSession` 返回 null 表达（scheduled-task 两个 spec 共 49 个用例先红后绿）。

**批次 2 已实施**（backend build + 全量测试通过后提交）：
- OD-5：新增 `common/object.ts`（`isPlainObject`）与 `common/safe-json.ts`（`parseJsonSafe` 判别联合 / `parseJsonObjectSafe` / `asRecord`→null）。**9 份 parseJson 全部收口**（card-callback 的「吞成 {}」与 ask-user-questions 的前缀过滤、session-title 的围栏剥壳作为本地薄包装保留，内核统一）；**5 份 isPlainObject 全部收口**（含 harness/llm/json.ts 原未导出的一份）；`hasText` 2→1。**asRecord 收口 3/5**：card-callback（本地薄包装保留「吞成 {}」语义）、tool-result-summarizer、dingtalk/event-normalizer（调用点显式 `?? {}`）已统一；**feishu/event-normalizer 与 feishu/monitor.service 两份保留本地**——它们的实现不排除数组（`typeof value === 'object'` 即通过），feishu 事件值可能为数组，改用 common 版会把数组误判成 null，属语义分歧不是重复。
- OD-6（backend 部分）：新增 `common/errors.ts` `errorText`；**168 处逐字同型三元**（86 error + 66 e + 16 其余变量名）机械替换 + 3 份私有 helper（`errorMessage` / `errText` / `describeError`，语义逐字一致）收口。admin 的 `apiErrorMessage`、agent-cli 的 `src/util/errors.ts` 属跨端改动，留待对应端批次。
- OD-8：`requireFeishuClient` 抽取完成（4 处 guard → 1）；`getSessionOrNull` 不再单独抽，由批次 1 的 `findSession` 覆盖。

### R3 实施记录（2026-12-08，批次 3 桌面类型恢复）

- **OD-11 完成**：`Window.electronAPI` 改可选 + 23 个源文件去 `(window as any)` cast（测试文件的 mock 赋值保留原样）；`npm run build` 暴露 69 处「可能 undefined」并逐一修复（`?.` / 守卫提取常量 / `isElectron` 布尔化 / 回调注解对齐 d.ts）。**d.ts 缺失成员实际是 6 个而非 5 个**：原列 5 个之外，扫描还暴露 `flashFrame`（等待审批任务栏闪烁，preload :196 真实存在）未声明；另 `toolExecute` 的 `sessionId` 实参只有 number（主进程自行 `Number()`），声明由 string 改 number；`BrowserLiveStateSnapshot` 快照条目补齐 preload 实际下发的 `manualQuality/inputUnsupported/watching/frame` 四字段（缺了会让 renderer 内存态被 Object.assign 抹掉）。修复范式分层：LOCAL 专属 provider（workspace-git-provider）用抛错访问器；守卫内热路径（useTerminal 8 处）用非空断言；守卫不闭合处（useStreamWS 本地字节/投递链）先解构再入闭包避免窄化丢失。
- **OD-12 完成**：`declare module 'axios'` 增强一次，5 处 cast（api/index.ts ×4、WeixinBotPanel.vue ×1）删除。
- **OD-13 部分完成**：新增 `utils/apiError.ts`（`ApiError`：code/toastShown/response 三层形状 + `toApiError` 视图断言），10 处手写 cast（`as Error & { toastShown?: boolean }` ×8、`as { toastShown?: boolean }` 变体 ×2，原报告记 23 处口径为全部 toastShown 相关模式）收口。**72 处 `catch (e: any)` 全量替换未做**，留待后续子批（需逐处确认 `e?.message || '…'` 与 `response?.status` 的兜底语义）。
- **OD-14 完成**：SkillManager 三处 `webkitRelativePath` 去 cast（DOM 类型本就存在）；`messages.ts:1114` 的 `(data.status as any) || 'success'` 改枚举白名单（WS 任意字符串不再进入 `'pending'|'running'|'success'|'error'` 联合）；useChat 三处三层猜形状归入 OD-13 后续。

### R4 实施记录（2026-12-08，批次 4 admin 解包收口）

- **OD-23 完成**：admin `api/index.ts` 新增 `apiGet/apiPost/apiPut/apiPatch/apiDelete<T = any>` 五个信封解包包装（显式声明拦截器「成功分支返回 Result 信封本体」的语义；blob 与 returnHeaders 通道不走包装）。**121 处** `const { data } = await api.get/post/put/patch/delete(...)` 机械替换为 `const data = await apiXxx(...)`（含 `const { data: x }` 重命名变体、两泛型绕过点 `api.get<unknown, { data: ReadinessVO }>` → `apiGet<ReadinessVO>`、跨行调用点）。泛型缺省 any 与旧行为的 any 完全一致——替换零行为变化，后续按端点逐个补类型。51 处 `data || []` / 22 处 `data?.records || []` 兜底**保留**（它们掩盖的类型缺口属契约补类型范畴，本批不动）。
- **OD-24 完成**：`BrowserReplayListView` 的 `data?.records || []` / `data?.total || 0` 改为必填字段直取（`truncatedCandidates === true` 保留——契约里是可选字段）；`ContainerHostsPanel` 的 `Array.isArray(data?.entries)` 原型级防御改为 apiGet 显式类型 + 直赋（非数组属后端契约破坏，让错误显性化而非组件层猜形状）。
- **OD-25 完成（实现方式偏离原建议，已论证）**：UserDetailDrawer 七个同构 loader 收敛为 `tabLoaders` 取数表 + 单个 `loadTab(name)`（loading 置位/复位、`if (!props.user) return`、吞拦截器错误统一处理）。**未抽共享 `useAsyncResource` 组合式**——当前只有一个消费者，先抽组合式是过早抽象；待第二个消费者出现再上提（分页 handler `@current-change` 改为 `() => loadTab('sessions')` 保持事件签名）。
- **验证**：admin build 全绿；全量 Playwright 带 `MAO_ADMIN_PASS=admin123` 通过（含本批触碰的全部 admin 视图）。

### R5 实施记录（2026-12-08，批次 5 纯删除死分支）

- **OD-3 完成（4 处，含 3 处 spec 同步）**：route 删 `parseEntityId(body.agentId/modelId)`（service 成唯一归一化点，route body 类型本就是 `number | null`）；trace `llmCallId/messageId` 删 route clamp，service `isInteger + >0 → 空态 VO` 是唯一判定（session.routes.spec 两处断言改为「原样透传 + service 判定」，空态 VO 本就有 service spec 覆盖）；`targetDeviceId/Name` 删 service 二次 trim（route 白名单保留——normalizeTargetDeviceId/Name 空值归 null、从不返回 `''`，内部渠道均不传设备字段，等价性逐一核实）；cron 删 `?? ''`（route 已保证 string）。session.service.spec 的设备用例按新契约重写（route 归一化、service 原样落库）。
- **OD-18 完成（8 处，1 处实施后回调）**：feishu 外层 try/catch 删（`.catch(() => null)` 已兜）；`onAgentSwitched` 只删 `session?.` 的 `?.`（try/catch 保留——可选注入点，按文档谨慎处理）；harness-service progressNote：**`.catch` 保留**（实施后全量测试发现 `progressNoteConfigSurvivesPortFailure` 回归 spec 钉住「端口实现抛异常必须存活」——fail-open 是契约不是巧合，原判 A 类不成立，已按此更正 OD-18 表；只删了 `?? null`），toolCalls `JSON.stringify` 的 try/catch 删（自产无环对象）；streaming-ws-registry 5 处参数守卫删（类型契约保证非空；`''` deviceId 等运行时值经下游 lookup 同样落空结果，等价核实；`sendRaw` 是测试缝——streaming-ws-auth.spec 在用——方法保留只删守卫）；settings `editable == null ||` 删（对 null/undefined 与 `!== 1` 真值完全等价）；scheduled-task-tools 删 `if (current)`（OD-1 收窄后恒真；spec 的 null 桩按生产契约改为 rejecting——getSession 不存在即抛，工具 catch 转 errorJson，原断言的是死分支）。
- **OD-19 完成（4 处）**：TaskIndexPanel `allSettled` 外层 catch 删（allSettled 永不 reject，`some(rejected)` toast 保留）；trace-display `getToolDisplayName` 纯查表去 try/catch；android-server-config 可选链全覆盖去 try/catch；api/index 两处 `error && typeof error === 'object'` 删（`error.response` 已解引用）。
- **OD-20 完成（11 处，2 处更正不删）**：backend 9 处 `typeof x !== 'string'` 删、实质校验保留；agent-cli file-ops 删 `typeof workspace !== 'string'`（保留 `!workspace` 空串判断）；**prompt-image-resizer.ts:260 更正为不删**（bugcheck spec 断言 undefined 原样返回——「防 JS 调用方」情形，见 OD-20 表内 R5 更正）；**ws-client.ts 更正为非死代码不删**（typeof 收窄的是 JSON.parse 产物 unknown，见 OD-20 表内 R5 更正）。
- **OD-21 完成（5 组）**：composite-agent-event-listener 构造签名修正笔误并集 → 只收数组（调用点全走 `.of`，filter 收敛到 of 内）；permission/feedback 两份 normalizeBatchIds 删 `Array.isArray`；http-tool normalizeParamsInput 删 `Array.isArray`（唯一调用点传 `?? []`）；desktop chatMessage 两处 `x && Array.isArray(x)` 收敛为单 `Array.isArray`；TaskView `res?.data` 去可选链（拦截器成功分支返回信封对象，res 恒非空；`Array.isArray` 形状判定保留作契约兜底）。
- **OD-22 未动**：按计划挪批次 7（与 AgentVO 契约收口同根）。
- **验证**：backend build + OD-3 定向 spec（248/248）+ 全量 vitest；desktop `vue-tsc -b && vite build`；agent-cli build + test。

### R6 实施记录（2026-12-08，批次 6 跨层归一化）

- **OD-15 部分完成（5 项）**：`fetchWorkspaceOverview` 三个调用方的 `entries ?? []` 删（api 层已兜）；`getMessages()` 两处 `?? []` 删（getter 恒返回数组）；compactionEvents/progressNotes 三份 `Array.isArray` 守卫删（mapper 签名 `undefined | null` 且内部 `!raw?.length` 兜底）；`inbound_queue_updated` 内联解析改走 `readInboundQueueSnapshot`（与 fetchSessionQueue 同口径；附带修正了旧内联路径对非数组 items 不设防的口径差）；workspace-file-provider 抽 `workspaceRootField()`（6 处原样展开收敛）并复用既有 `mapCloudEntries`（cloud listDirectory 的内联 mtime 映射删除）。
- **OD-16 完成（1 处删，1 处保留并说明）**：routeEvent 侧 `terminalHost` 的 typeof 预判删（store.applyDeviceStatus 的白名单校验更严）；`clientType` 枚举判断**保留**——它同时定义 `device_status` CustomEvent 的 `detail.clientType` 契约，不是纯重复（store 校验只为落库，事件 detail 仍需边界收窄）。
- **OD-17 完成（6 组）**：MessageBubble 10 处 `content || ''` / `content?.` 删（ChatMessage.content 必填 + mapApiMessagesToChat 全路径产出 string，已核实）；ThinkingBlock `props.thinking || ''`、TaskInspector `props.title || ''` 删（必填 props）；TaskInspector openTrace 改非空断言（v-if showTraceEntry 已保证，调用点唯一已核实）；useChat `removeLastUserMessage?.` 去可选链；chatMessage `normalizeMessageRole` 后恒假过滤删（函数只返回三角色，已核实）；TaskView `executionMode || 'CLOUD'` / `permissionLevel || 'READ_ONLY'` 删（两列均 NOT NULL DEFAULT，已核实迁移）。`MessageBubble.imageUrl.test.ts` 的源码钉桩断言同步更新。
- **本批暂缓（不删，原因如下）**：
  - **OD-4 整项 + OD-15 routeEvent 判别联合拆分**：900 行实时链路单函数，文档明确要求「手工链路验收（发消息→流式→工具调用→刷新重连）」，自动化测试覆盖不到 WS 时序；待有手工验收条件再做。
  - **OD-15 `isElectronClient` 9 处统一**：口径已分叉（有的含 electronAPI 判定、有的只判 platform），统一 import 会改变部分站点行为——按批次 8 行为变更纪律逐站点评审。
  - **OD-15 队列 4 层 normalize、`get(sid) ?? []` ×19、`getActiveSessionId() ?? ''` ×24**：机械替换面大且在 store 热路径，收益是纯去重；留待下一个可验证批次。
  - **OD-17 剩余 `content || ''` 全仓 ~21 处**：同 MessageBubble 口径可删，但分散在多个文件，下一批顺手扫。
- **验证**：desktop `vue-tsc -b && vite build` + vitest 291 文件 3064 用例全绿（含更新后的源码钉桩）。

### R7 实施记录（2026-12-08，批次 7 contracts 收口）

- **OD-29 完成**：`ModelPageResult` / `InboxListResult` / `BrowserReplayListResult` 改 `extends PageResult<T>`（后者含 `truncatedCandidates` 扩展）；`PageQuery` 删除（0 消费者，无真实分页入参契约可套），index.ts 同步去掉 re-export。
- **OD-30 完成（按 R1 更正方向）**：contracts 新增 `EffortValue`；`model.routes.ts` 写入 DTO `apiProtocol?: ApiProtocol | ''`、`effort?: EffortValue | ''`（与 service 运行时校验同口径）；`ModelVO.apiProtocol/effort` 读侧保持 `string | null` 并补「历史脏值」注释；消费端 `as ApiProtocol | 'unknown'` 保留（收窄查找键非猜形状）。
- **OD-31 完成（无线上形状变化）**：`BrowserQualityControl` 改**存在性判别联合** `{quality,fps} | {level}`（wire key 不变，sidecar 兼容）；`BrowserLiveStopReason` 增 `'unknown'` 成员（客户端兜底态，不上线）并去掉两帧 `reason` 的 `| string`；`WsRunnerConnectedData.binaryFrames/watchGate` 标 `@deprecated`（老 sidecar 兼容面，勿删不变）。消费端三处随联合收窄：backend `handleBrowserLiveQuality` 改 `'fps' in control`、desktop `sendQuality` 改 `'level' in control`、electron.d.ts 两个内联形状改为同构联合（该文件按设计自包含，不引 contracts 包）。
- **OD-32 完成**：`AgentVO` 按白名单 15 字段改必填（name/systemPrompt/avatarUrl/isDefault/enabled/clientVisible/experienceLibraryEnabled/defaultModelId/featuredTools/reportIssueEnabled/imageModelId/audioModelId/experiences/suggestedQuestions/createdAt；toVO 无条件赋值已逐一核实），id/description/creatorId/creatorName 与四个条件赋值数组保持可选；唯一构造点 toVO、唯一类型消费者 desktop stores/agent（只读）均核实。`PageToolName` 三份手抄收敛：contracts/page.ts 组合 `PageReadToolName | PageWriteToolName` 生成，ws.ts 与 sdk/embed 均改为 `import type`；SDK 运行期名单改 `Record<PageToolName, true>` 派生（吃编译期穷尽，与 PAGE_WRITE_TOOLS 同纪律）。
- **OD-22 完成（3 处，AgentVO 收口解锁）**：useAgentRelations 改 `apiGet<AgentVO[]>` + 信任必填字段（skillNames/mcpServerIds/httpToolIds 可选缺省回空，parseIdList 删除）；SkillListView loadRoleGrants 按 listAll 的 INNER JOIN 投影内联强类型（roleName/skillName 由 NOT NULL 列保证），typeof 过滤删；AgentListView capabilitySummary 收 `row: AgentVO`。
- **验证**：backend build + vitest 7647 全绿；admin build 全绿；desktop build + vitest 3064 全绿（三端契约穷尽检查全部通过）。

### R8 实施记录（2026-12-08，批次 6 延后池）

- **OD-17 content 兜底清完（9 处删、8 处保留）**：messages.ts 快照比对 ×2、LiveBackgroundNotice content、queue-view truncateQueueSegments、chatMessage appendTextDelta/segments 回拼 ×2、ChatRoundList/StickyRoundQuestion 摘要——均已核实消息全路径 content 为 string（mapper 收敛 + WS 边界 `typeof` 归一 + 流式创建点显式 `content: ''`）。**保留**：workspace-file-provider ×3（API→ReadFileResult 接口边界的唯一归一化点）、chatMessage:480（原始记录边界）、backgroundNotice ×2 与 sidebarVisual（参数签名可选）、useInboxSystemNotify / OnboardingOverlay / CommandEditDialog（其他域的可选入参）。
- **OD-15 `get(sid) ?? []` ×20 收敛到 getMessages()**：语义等价（getter 即 `get(String(sid)) ?? []`）；undefined 判定类调用点（不带 `?? []` 的 6 处）与 `getActiveSessionId() ?? ''`（activeValue helper 场景）未动。
- **验证**：desktop `vue-tsc -b && vite build` + vitest 3064 全绿。

### R9 实施记录（2026-12-09，批次 8 行为变更——用户确认后按梯队逐项提交）

- **梯队一（纯日志，`7f8b3a90`）**：agent-loop `ensureContextAnchorLoaded` 空 catch → 分级（SESSION_NOT_FOUND 静默 / 其它 warn，每轮至多一条）；feishu-client 轮次偏移同分级（warn 后仍返回 0，不阻断主流程）。
- **梯队二（agent-cli `89dd5e15` / admin `34d4132c`，OD-28）**：getCliVersion 抛 CliError（MCP clientInfo 元数据走 getCliVersionSafe 回退）；update readPkgVersion 抛 CliError；chat.ts 历史摘要失败 warn + 留痕一行；admin 设置页 fetch 失败保留现有下拉选项（拦截器已 toast）。
- **梯队三-OD-7（`b98fb18b`）**：BaseTool.parseArgsOrError 两分支（空串→`{}`；非空解析失败/非对象→抛「参数 JSON 非法」由既有 catch 转 errorJson）；13 处替换；page-tools / http-api / mcp 助手本就实现两分支不替换；新增 parse-args-or-error.bugcheck.spec 10 工具 × 3 断言 30 用例。**实施偏离说明**：原计划「每工具一个 commit」合并为单 commit——变更内聚、独立可回滚，14 个 commit 的粒度收益不及碎片化成本。
- **梯队三-第九节 7-10（`e48d7108`）**：fetchAgent 只吞 404/3001（ChatPanel fire-and-forget 补 catch；TaskView.loadSession 先解耦 fetchAgent 出主 try——失败不丢新建态预填回落）；TaskView loadError 错误卡（复用 index-error-card 样式，不提前 return）；两聊天面板历史加载失败提示条（不清 displayMessages、historyLoaded 不兼作错误态）；fetchWorkspaceReferences 返回 `{ok:false}` + 弹层「读取失败」提示（两个面板测试桩同步）。
- **梯队三-11（`b2bed488`）**：9 处 isElectronClient 内联重写统一 import。**R1「口径已分叉」的更正**：8 处语义完全相同（纯重复），统一为零行为变化；真正的分叉只有 SkillManager 一处——它判的是 `listLocalSkills` 能力而非客户端形态，按「能力探测单独命名」建议改为 `supportsLocalSkills`，未并入统一口径。
- **验证**：四端 build 全绿；backend vitest 7677 全绿；desktop vitest 3064 全绿；agent-cli vitest 801 全绿。admin vitest 有 13 个既有失败（menuNav / RolePermissionView / useWorkspaceFiles）——经 worktree 在基线 a7cc725d 复现确认与本批无关（admin 单测不在 CI 门禁，历史遗留）。
- **手工验收清单（本批 UI 行为变化，需人工过链路）**：会话加载失败错误卡（改 URL 到不存在的会话 id）；边路面板历史加载失败提示；删除确认弹层「引用清单读取失败」；OD-7 的「参数 JSON 非法」新文案（对任一受影响工具传非法 JSON）。
