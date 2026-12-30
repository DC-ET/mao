# LOCAL 执行端自动放行（--yolo）透传与界面一致化技术方案

日期：2026-12-30　｜　源码基线：`mao/main@80bf6abc`　｜　状态：已实施（2026-12-30）

**目标：让服务端和界面知道「本次实际执行端会不会自动放行审批」。** 执行端（mao-agent）以 `--yolo` 启动时，服务端不再把要走人工审批的调用登记成待审批：不广播审批卡片、不进入 `WAITING_APPROVAL`；输入框权限级别旁如实标注「自动放行」。只在执行端整体自动放行时生效：不改变会话权限级别、不改变 yolo 语义；桌面端接管执行后立即恢复原行为。

## 1. 用户能看到什么

以 2026-12-30 的会话 2826 为例（LOCAL、`READ_ONLY`、绑定阿里云 ECS 的 `mao-agent local --serve --yolo`）：

| 环节 | 现状 | 改后 |
| --- | --- | --- |
| 每次 shell / 写文件前 | 弹「命令执行待审批」卡片，短暂 `WAITING_APPROVAL` 与待审批计数，命令却已执行 | 无卡片、无相位翻转、无待审批计数 |
| 工具行 | 无任何审批说明（实际放行无痕） | 「自动放行」徽标，悬停说明「执行端以 --yolo 启动，需审批项自动放行」 |
| 输入框权限 | 「只读」 | 「只读」+ 小徽标「自动放行」（悬停说明 yolo 与默认拒绝清单仍生效） |

执行端切换（「谁最后连接谁执行」）时实时跟随：mao-agent yolo 在执行 → 自动放行态；桌面客户端夺回执行权（不 yolo）→ 审批卡片恢复；设备离线或未绑定设备 → 恢复原行为。会话权限仍按用户选择：`FULL` 本就无审批，不显示「自动放行」徽标；切档只按原逻辑改变服务端 `needApproval` 判定（SMART / PROXY 仍会走 AI 评估），不会关掉执行端的 yolo。

## 评审结论（2026-12-30）

**结论：需求与方案均可行。** 卡片的根因成立：服务端把 `--yolo` 执行端本来就会立即放行的请求照样登记成待审批、广播卡片、进 `WAITING_APPROVAL`。主路径（执行端自报整体自动放行 → 服务端在解析出本次实际执行连接后降级 `needApproval` → 跳过 `ApprovalRegistry.register`）不写会话权限级别、不动多端审批协议、不新增 DB 列/开关；安全不变量在现状代码里本来就成立（`agent-cli/src/local/approval.ts` 的 `evaluateApproval` 先跑 `evaluateHardGates` 再判 `needApproval`，且 `!needApproval` 分支提前 allow）。

评审已按 `80bf6abc` 源码逐条核对调用链，并直接修订正文；修正/补充点（按重要度排序）：

1. **判定链路的参数通道写实（§3.3）**：`dispatchRequest` 本身不知道 `needApproval`（它在 `buildPayload` 闭包里），必须由 `sendToolRequest` 把 `needApproval` 传进去，才能算出 `autoApprove` 并回填 `pending.autoApproved`；离线早退路径按 falsy 处理；`file_fetch` / `delivery_read` 恒不传。
2. **管理后台卡片会错标成「AI 已批准」（§4）**：`admin/src/views/session/components/ToolCallCard.vue` 的 `approvalBadge` 只判 `jev` / `rule`，其余按 `approved` 落「AI 已批准」。只放开 `chatMessage.ts` 白名单而不加分支，自动放行会被后台显示成 AI 批准——必须同样加 `yolo` 分支。
3. **`--approve-rule` /「总是允许」/ `--on-approval=*` 的表述自相矛盾（§2 / §5）**：上报谓词只看整体 `--yolo/--force && !--strict-danger-check`；与这些局部策略同开时服务端照样降级 `needApproval=false`，执行端在 `!needApproval` 处提前 allow，局部策略不再被查询。只有单开局部策略（无 yolo）才完全走现行流程。已改写为准确表述。
4. **`device_status` 广播要覆盖全部分支，且 `autoApprove: false` 必须显式下发（§3.4）**：除「执行签名变化」与 `unregister` 回退外，`deviceWasOnline=false` 的「无 → 有」上线分支也要带当前自动放行态；`unregister` 前要先拿到关闭连接的签名（`connectionApprovalPolicy` 会在 `unregister` 里删）；`false` 要写进 `data.autoApprove`（前端靠它撤徽标）。`broadcastDeviceStatus` 的新参数追加在形参末尾（`terminalHost` 之后），避免现有位置调用错位。
5. **`executorAutoApprove` 的 null 口径（§3.4）**：与 `executorClientType` 同口径直接赋 `null`（`toJacksonJson` 会省略 null 字段，序列化结果里不出现该键；前端只认 `=== true`）。
6. **`executeWithMeta` 会撞到现有 dispatcher 单测桩（§6）**：`tool-dispatcher*.spec.ts` 的 `localToolExecutor` 桩只提供 `execute: vi.fn()`，`dispatchLocalShellAsync` 改签名后 async shell 断言也要动；已补到 §6 实施说明。
7. **`messages.ts` 行内 `approval_mark` 类型缺 `rule`（§4）**：`desktop/src/stores/session/messages.ts` 现为 `'llm' | 'jev'`，一并补 `'rule' | 'yolo'`，与 `ToolApprovalMark` 对齐。
8. **字段的信任边界与服务端登记范围（§2 / §3.2）**：`approvalPolicy` 是执行端自述、只影响「这次调用要不要登记人工审批」，不改会话权限、不绕过执行端硬门禁；服务端只为 `LOCAL_CAPABLE_CLIENTS`（`electron` / `cli`）连接登记，浏览器 / 安卓 / embed 声称 `yolo` 无效。
9. **补充边界**：`SUBAGENT` / `SIDE_TASK` 会话继承父会话绑定设备（`setTargetForSession` / `subagent-invocation.service` 已有），已写明自动放行按绑定设备解析、同口径生效；`yolo` 标记只在 `decision.needApproval === true` 时产生，此时 `decision.llmVerdict` 必为空，`approvalMark` 优先于 `llmVerdict` 的既有顺序不受影响。

## 2. 做什么 / 不做什么

**做什么**

1. **agent-cli 上报**：LOCAL 的 `auth` 帧新增可选字段 `approvalPolicy: 'yolo'`；仅 `--yolo/--force` 且未开 `--strict-danger-check` 时上报（daemon 与交互式 LOCAL 都报，CLOUD 不报）。
2. **服务端按连接存策略**：连接级（不入库、不跨重连粘滞）。下发工具时在**解析出本次实际执行连接之后**判定：`needApproval && 该连接 yolo` → `tool_execute` 帧带 `needApproval: false`、不登记审批、不广播卡片、不进 `WAITING_APPROVAL`；工具结果带 `approvalMark { mode: 'yolo', approved: true, reason }`。
3. **会话快照与实时广播**：会话 VO 新增 `executorAutoApprove?: boolean | null`；`device_status` 广播新增可选 `autoApprove`，执行连接的 `clientType` 或自动放行态变化时必发。
4. **桌面展示**：输入框 `PermissionLevelSwitcher` 在 `autoApprove` 时追加「自动放行」徽标与说明；工具行识别 `yolo` 徽标；`useStreamWS` / session store 跟随 `device_status` 更新。

**不做什么**

- **不写 `session.permission_level`**，不把 yolo 等同于 FULL。yolo 仍受执行端默认拒绝清单、`--strict-danger-check` 等硬门禁约束，文案也不写「完全权限」。
- **只为「整体自动放行」上报**：上报谓词只看 `--yolo/--force && !--strict-danger-check`。单开 `--approve-rule`、本会话「总是允许」、`--on-approval=fail|remote` 时不满足谓词，仍走现行流程（卡片照弹）。与 `--yolo` 同开时服务端照常降级 `needApproval=false`，执行端 `evaluateApproval` 会在「服务端未要求审批」处提前 allow（现状 yolo 本就先于这些局部策略放行，结果一致，只是不再查询它们）；不做命令粒度的免审（方案 B）。
- **不把 `approvalPolicy` 当鉴权**：它是执行端自述，只影响「这次调用要不要登记人工审批」；不改会话权限、不绕过执行端硬门禁（默认拒绝清单 / 工作区信任 / `--strict-danger-check`）。服务端只为 `LOCAL_CAPABLE_CLIENTS`（`electron` / `cli`）连接登记，浏览器 / 安卓 / embed 声称 `yolo` 无效。
- **未绑定设备的会话保持现状**：`targetDeviceId` 为空走用户级广播，可能多个连接都可执行，保守维持审批；CLOUD 会话不变；不改执行端选择规则。
- **不改多端审批协议**：裸 `tool_approval` 帧现有「ack / 无人决策」语义不动，不新增 DB 列、配置项或开关。
- **不做设备清单 / 管理后台会话列表的展示改造**（只同步 `approvalMark` 解析避免未知 mode 被丢弃；管理后台工具卡的 `yolo` 徽标文案与桌面同改，见 §4）。

## 3. 协议与判定

### 3.1 agent-cli 上报

`agent-cli/src/local/approval.ts` 新增纯函数：

```ts
export function isExecutorAutoApprovePolicy(policy: ApprovalPolicy): boolean {
  return (policy.yolo || policy.force) && !policy.strictDangerCheck;
}
```

排除 `strictDangerCheck`：存在 `dangerReason` 时它要求人工确认（daemon 无交互则拒绝），不属于整体自动放行。

- `agent-cli/src/ws/ws-client.ts`：`WsClientOptions` 增 `approvalPolicy?: 'yolo'`，`auth` 帧仅在取值非空时携带该字段（缺省不带，旧服务端忽略）。
- `agent-cli/src/commands/local.ts`（daemon）：`buildDaemonApprovalPolicy(cfg)` 后调用 `isExecutorAutoApprovePolicy`，经 `wsOpts.approvalPolicy` 传入。
- `agent-cli/src/commands/chat.ts`（交互式 LOCAL）：注意 `localMode` 判定在 `WsClient` 构造之前（`chat.ts:111-120`），而 `policy` 字面量现在写在后面的 `if (localMode)` 里——把上报谓词按 cfg 直接算（或把 policy 构造提到 `ws` 构造前），`localMode && isExecutorAutoApprovePolicy(policy)` 时经 `wsOpts.approvalPolicy` 传入。CLOUD（`localMode === false`）不传。
- 只上报策略类别，不上报规则、命令或环境内容。

### 3.2 服务端连接级存储

- `backend-ts/src/session/ws/streaming-ws-handler.ts` 新增 `parseApprovalPolicy(root)`：只接受字符串 `'yolo'`；缺省、未知值、非法形状一律 `null`，不报错、不拒绝连接（等同旧客户端）。只对 `LOCAL_CAPABLE_CLIENTS`（`electron` / `cli`）的连接登记，浏览器 / 安卓 / embed 上报的 `approvalPolicy` 丢弃（它们永远不会成为 `dispatchedSocket`）。
- `backend-ts/src/session/ws/streaming-ws-registry.ts`：新增 `connectionApprovalPolicy: Map<socketId, string>`；`register(..., approvalPolicy?: string | null)` 写入（追加在现有参数末尾，缺省 `null`）；`unregister` 同步删除；新增 `getConnectionApprovalPolicy(socket): string | null` 与 `isConnectionAutoApprove(socket): boolean`（`=== 'yolo'`）。
- 策略属于连接而非设备：同一设备上桌面端与 mao-agent 可同时在线，只有当前执行连接（`deviceExecutors` 槽位）的策略生效；重连必须重新上报，不缓存。

### 3.3 放行判定时机（关键）

判定必须发生在 `dispatchRequest` 已解析出本次实际执行连接之后，不能提前在 `ToolDispatcher` 入口查一次（从入口到投递之间执行连接可能被桌面端夺回，提前判定会带来「降级后投给不 yolo 的连接」的竞态）：

```text
ToolDispatcher.dispatchFullOutcome（LOCAL）
  shouldRequireApproval(...) → decision.needApproval          // 按最新 session.permissionLevel，不变
  LocalToolExecutor.executeWithMeta(...)
    LocalToolSessionRegistry.sendToolRequest → dispatchRequest
      resolveTarget(sessionId) → { userId, deviceId }
      dispatchedSocket = deviceId ? getDeviceExecutorSocket(userId, deviceId) : null
      autoApprove = needApproval && dispatchedSocket != null
        && registry.isConnectionAutoApprove(dispatchedSocket)
      payload.needApproval = needApproval && !autoApprove
      返回 pending { requestId, future, ackFuture, directed, autoApproved: autoApprove }
    pending.autoApproved === true
      → 跳过 approvalRegistry.register（不广播、不 enterWaitingApproval、不更新待审批计数）
      → effectiveNeedApproval = false，进入现有 ack 窗口（`if (!needApproval)` 分支）
    否则
      → 现行登记 / 广播 / 等待 / 收卡逻辑完全不变
    返回 { raw, approvalMark: autoApproved ? { mode: 'yolo', approved: true,
       reason: '执行端自动放行（--yolo）' } : null }
  DispatchOutcome 携带 approvalMark（与 rule / llm 同位置）
```

落地要点：

- `PendingLocalToolRequest` 增 `autoApproved?: boolean`（离线/投递失败早退返回的对象不带该字段，消费方按 falsy 处理）。`dispatchRequest` 不知道 `needApproval`（它在 `buildPayload` 闭包里），所以新增可选入参 `needApprovalForDispatch = false`：`sendToolRequest` 把 `needApproval` 传进去；`dispatchRequest` 在 `dispatchedSocket` 解析之后计算 `autoApprove = needApprovalForDispatch && dispatchedSocket != null && streamingWsRegistry.isConnectionAutoApprove(dispatchedSocket)`，再以 `buildPayload(requestId, autoApprove)` 构造 payload（`sendToolRequest` 用它算 `needApproval: needApproval && !autoApprove`，并回填 `pending.autoApproved = autoApprove`）。`file_fetch` / `delivery_read` 不传该参数、回调忽略第二参，恒 `autoApprove=false`。
- `LocalToolExecutor.execute` 内部把 `needApproval` 的 ack 窗口与审批登记条件都换成 `effectiveNeedApproval = needApproval && !pending.autoApproved`；`finally` 的 `unregister` 仅 `approvalRegistered` 时执行（`autoApproved` 时为 false）。
- 新增 `LocalToolExecutor.executeWithMeta(...)` 返回 `{ raw, approvalMark }`；原 `execute(...)` 保留返回 `raw` 供 `dump-user-messages-tool` 等调用点（零改动）。`ToolDispatcher` 改调 `executeWithMeta`，`dispatchLocalShellAsync`（`shell` 的 `async:true` 后台路径）同样透传 `approvalMark`（返回值改成 `{ raw, approvalMark }`，两处调用点一并改）；V135 规则命中直通路径的 `rule` 标记优先级不变（READ_ONLY 本就规则免疫）。
- `yolo` 标记只会在 `decision.needApproval === true` 时产生：此时 `decision.llmVerdict` 必为空（PROXY 的 AI 放行 / SMART 的 Jev 低风险已把 `needApproval` 置 `false`），`dispatchInvocation` 里 `if (outcome.approvalMark) … else if (outcome.llmVerdict)` 的既有优先级不变。
- `autoApprove` 时不登记审批，`approvalHint` 不再被消费（已随帧下发的 hint 字段无害，执行端按 `needApproval:false` 不会弹卡片）。
- **安全不变量**：执行端 `evaluateApproval` 先跑 `evaluateHardGates`（默认拒绝清单）再判断 `needApproval`，所以降级成 `false` 后 `~/.ssh`、`rm -rf /` 等仍会被拦截（与现状一致，已被 2026-12-30 的 `.ssh` 实测反证）。

### 3.4 会话快照与实时广播

- `backend-ts/src/session/session-vo.ts`：新增 `executorAutoApprove?: boolean | null`（与 `executorClientType` 相邻，不入库；未绑定 / 离线 / 非 LOCAL / 未注入判定时直接赋 `null`，与 `executorClientType` 同口径——`toJacksonJson` 会省略 null 字段，响应 JSON 里不出现该键；前端只认 `=== true`）。
- `backend-ts/src/session/session.routes.ts`：`enrichSessions` 内在 `getExecutorClientType` 旁新增 `deps.getExecutorAutoApprove?: (userId, deviceId) => boolean | null` 读取并赋值（覆盖列表、详情、分组、看板、搜索结果）；`app-routes.ts` 的类型与透传、`create-app.ts` 注入实现：`socket = wsRegistry.getDeviceExecutorSocket(userId, deviceId); return socket ? wsRegistry.isConnectionAutoApprove(socket) : null`。`create-app.ts` 里 `session_created` 的 VO 补字段同口径。`local-workspaces` 摘要本期不要求（不做）。
- 实时切换：`streaming-ws-handler.ts` 的 `broadcastDeviceStatus(userId, deviceId, deviceName, online, clientType?, terminalHost?, autoApprove?)` 在形参**末尾**追加可选 `autoApprove?: boolean | null`（`notifyTerminalHostChanged` 等位置参数调用不错位），为布尔时写入 `device_status.data.autoApprove`——`false` 也要写，前端靠它撤徽标。把现有 `currentExecutorClientType` 扩成 `currentExecutorSignature(userId, deviceId)`，返回 `{ clientType, autoApprove }`（无执行连接时 `null`），所有广播分支按签名判定：
  - 「无 → 有」上线分支（`deviceWasOnline === false`）：上线广播带上新执行连接的 `clientType` 与 `autoApprove`（不能只带 `clientType`）；
  - auth 注册前记 `previousSignature`（注册前读旧执行连），注册后读新签名，二者不同即广播（含同为 `cli` 但 yolo 态变化）；
  - `afterConnectionClosed`：`unregister` 前先取 `closingSignature`（`connectionApprovalPolicy` 会在 `unregister` 里删），`releaseDevice` 回退到另一条连接后读新签名，不同即广播（同设备 `cli` → `cli` 回退仅 yolo 态不同也广播）；
  - `notifyDeviceRenamed` 带当前签名里的 `autoApprove`；`notifyTerminalHostChanged` 不带 `autoApprove`（缺省即不改）。
  - 设备离线帧不带 `autoApprove`，由前端按离线清空。

## 4. 前端展示

- `desktop/src/composables/useStreamWS.ts` `device_status` 分支解析 `autoApprove`（只接受布尔，否则 `undefined`），追加传给 `sessionStore.applyDeviceStatus(...)`；`CustomEvent detail` 增加可选 `autoApprove`。
- `desktop/src/stores/session/list.ts` `applyDeviceStatus` 末尾追加可选 `autoApprove` 参数：离线 → `null`；帧有值 → 用它；帧缺省（如终端主机/重命名帧）→ 保留原值。变化时 `upsertSessionEntity` 并计入 `changed`。`stores/session/types.ts` 的会话实体 / VO 类型补 `executorAutoApprove?: boolean | null`。REST 快照这条路不用加映射：`normalizeSession` 直接 `{ ...s }` 展开 VO，字段自动带进实体。
- `desktop/src/components/chat/SideChatPanel.vue` 的 `sideSessionDevice` / `sourceSessionMeta` 与 `handleDeviceStatus` 同步补 `executorAutoApprove`（与 `executorClientType` 同一路径），供边路输入栏使用。
- `ChatPanel.vue` → `ChatInput` → `ChatInputToolbar` → `PermissionLevelSwitcher` 逐层传一个 `executorAutoApprove?: boolean`（默认 `false`）：主会话取 `currentSession?.executorAutoApprove === true`，边路取边路自身/来源会话的快照；新建任务态无会话，传 `false`。
- `PermissionLevelSwitcher.vue`：`autoApprove === true` 且 `currentLevel !== 'FULL'` 时在级别文字后追加小徽标「自动放行」（非交互的 `<span>`，不改变下拉选项与切档行为）；tooltip 在原有 `levelDescriptions[currentLevel]` 后追加「；执行端以 --yolo 启动，需审批项自动放行（默认拒绝清单仍生效）」。`compact`（移动端仅图标）按既有布局只保留 tooltip 说明、不追加徽标文字，避免挤压输入栏。沿用既有 `level-badge.read_only` 等配色，徽标用中性/成功色小号字。
- **工具行 `yolo` 徽标**（与现有「AI 已批准 / 低风险放行 / 规则放行」同族）：
  - `shared/contracts` 新增 `ToolApprovalMarkMode = 'llm' | 'jev' | 'rule' | 'yolo'` 与 `TOOL_APPROVAL_MARK_MODES` 常量并从 `index.ts` 导出；后端 `tool-result.ts`、桌面 `types/chat.ts`、管理后台 `types/chat.ts` 统一引用，`utils/chatMessage.ts` 的解析白名单改用常量（避免三处手写漏改）。
  - `desktop/src/components/chat/ToolCallCard.vue` 的 `approvalBadge` 增加 `mode === 'yolo'` 分支：label「自动放行」、`kind: 'yolo'`、绿色系图标（`Unlock`），悬停展示 `reason`；`stores/session/messages.ts` 的 `approval_mark` 行内联合类型现为 `'llm' | 'jev'`（本就漏了 `rule`），一并补成共享的 `ToolApprovalMarkMode`；`useStreamWS` 下发字段同步。
  - `backend-ts/src/session/run-trace.service.ts` 的 `approvalMarkLabel` 增加 `yolo → '自动放行'`；管理后台 `views/session/utils/chatMessage.ts` 白名单接受 `yolo`（改用共享常量）。
  - **管理后台 `admin/src/views/session/components/ToolCallCard.vue` 同样加 `yolo` 分支**：其 `approvalBadge` 只判 `jev` / `rule`，其余落到 `mark.approved ? 'AI 已批准' : 'AI 已拒绝'`；不加分支会把自动放行错标成「AI 已批准」，不能沿用现有映射。admin `views/session/types/chat.ts` 的 `mode` 联合改引共享 `ToolApprovalMarkMode`。

## 5. 兼容与边界

| 情形 | 行为 |
| --- | --- |
| 旧 mao-agent（不上报字段）或桌面端 Electron 执行 | `autoApprove` 恒 `false`，现状不变 |
| 新 mao-agent + 旧后端 | 字段被忽略，现状不变（仍弹卡 + 客户端 yolo 放行）；两端同时升级后消失 |
| 未绑定设备的会话（`targetDeviceId` 为空，用户级广播） | `dispatchedSocket` 为 `null` → `autoApprove=false`，保持人工审批 |
| 执行连接不可写、走同设备回退连接 | `getDeviceExecutorSocket` 对不可写连接返回 `null` → 不降级，保守维持审批 |
| 检查后、投递前执行连接被桌面端夺回 | 判定在 `dispatchRequest` 解析出实际 `dispatchedSocket` 之后、构造 payload 之前完成，与投递目标一致 |
| SMART / PROXY 档 | 服务端 Jev / LLM 评估与 PROXY 拒绝照旧先执行；只是在「要问人」的最后一步被 yolo 免除（与 `--yolo` 客户端本就自动放行的现状一致） |
| 已有 pending 审批挂着时执行端切成 yolo | 不追撤已挂起的审批，仍按原超时/投票流程收敛 |
| 会话切到 `FULL` | 服务端 `needApproval=false`，与现状一致；输入栏不显示「自动放行」 |
| 单开 `--approve-rule` / 「总是允许」/ `--on-approval=fail\|remote`（无 `--yolo`） | 不满足上报谓词，不上报，现行流程完全不变 |
| 同时带 `--yolo` 与 `--approve-rule` / 「总是允许」/ `--on-approval=*` | 上报 `yolo` → 服务端照常降级 `needApproval`；执行端在「服务端未要求审批」处提前 allow，局部策略不再被查询（结果与现状一致：yolo 本就先于它们放行） |
| `SUBAGENT` / `SIDE_TASK` 会话 | 继承父会话绑定设备（`setTargetForSession` 已写入），按同一设备当前执行连接判定 `autoApprove`，与主会话同口径 |
| 浏览器 / 安卓 / embed 连接自称 `approvalPolicy` | 不为非 `LOCAL_CAPABLE_CLIENTS` 连接登记，无效 |
| 管理后台会话列表 / 设备清单 | 不新增列表展示；解析白名单兼容 `yolo`、工具卡同样显示「自动放行」；未知 mode 仍被忽略 |

## 6. 实施验证与回退

下表为实施阶段验证计划，不代表已经执行。

| 层级 | 关键验收 |
| --- | --- |
| agent-cli 单测 | `isExecutorAutoApprovePolicy`：`--yolo`、`--force`、`--strict-danger-check`（false）、默认 remote（false）；`ws-client` auth 帧带 / 不带 `approvalPolicy`；daemon 与交互式 LOCAL 组装一致 |
| 后端单测（spec） | `parseApprovalPolicy`（`'yolo'` / 缺省 / 未知 / 非字符串 → null；非 `LOCAL_CAPABLE_CLIENTS` 连接不登记）；registry 存 / 取 / 清理；`dispatchRequest` 在 yolo 绑定设备（payload `needApproval=false`、`autoApproved=true`）、非 yolo、未绑定、执行连接不可写回退四类目标；`LocalToolExecutor` 不 `register`、按 ack 窗口、`finally` 不误 `unregister`；`dispatchInvocation` 返回 `approvalMark.mode='yolo'`；`enrichSessions` 回显 `executorAutoApprove`（未绑定/离线为 `null`）；`device_status`：yolo 态变化广播、上线（无→有）带 `autoApprove`、执行连接回退仅 yolo 态变化也广播、`autoApprove:false` 显式下发、离线不带；`run-trace` 文案 |
| 桌面单测 | `useStreamWS` 解析 `device_status.autoApprove`；`applyDeviceStatus` 更新 / 缺省保留 / 离线清空；`PermissionLevelSwitcher` 徽标与 tooltip（FULL 不显示、false 不显示）；`ToolCallCard` yolo 徽标；`chatMessage` 解析 `yolo` |
| 管理后台单测 | `views/session/utils/chatMessage` 解析 `yolo`（未知 mode 仍忽略）；`ToolCallCard` yolo 显示「自动放行」而非「AI 已批准」 |
| 联调 | 按 §1 场景：`mao-agent local --serve --yolo` + 只读会话执行 shell / 写文件 → 无审批卡片、无 `WAITING_APPROVAL`、工具行「自动放行」；仅终止 daemon 改由桌面端接管（不 yolo）→ 恢复弹卡；未绑定设备会话仍弹卡；`~/.ssh` 等默认拒绝项仍被拦截 |

实施时先补回归用例，再改 agent-cli 上报、服务端判定 / 快照、前端展示；跑 `cd agent-cli && npm test`、`cd backend-ts && npm test`、`cd desktop && npm run build`（管理后台改动则同跑 `admin` 构建）。**无 DB 迁移**。回退可分段：只回退前端不影响判定；回退后端 / Agent 任一即恢复弹卡现状；协议字段可选、旧端兼容。

实施注意：`ToolDispatcher` 改调 `executeWithMeta`、`dispatchLocalShellAsync` 改返回 `{ raw, approvalMark }` 后，`backend-ts/src/harness/tool/tool-dispatcher*.spec.ts` 里只桩了 `execute: vi.fn()` 的 `localToolExecutor` 假对象要补 `executeWithMeta`（多处），async shell 用例的返回值断言也要跟着改；`localToolExecutor.execute` 保持原签名的调用点（`dump-user-messages-tool` 等）不动。

## 7. 文档与变更记录

- `skills/mao-cli/reference/mao-agent.md`（常驻本地执行端一节）：补充 `--yolo` 会在连接时上报「自动放行」，桌面 / Web 不再弹审批卡片并显示自动放行标记；只开 `--approve-rule`、按会话「总是允许」等局部策略（无 yolo）时不上报，仍按现行流程弹卡。
- 新增 `changelog/unreleased/2026-12-30-yolo-auto-approve-ui.md`，含 `### 后端`、`### 前端`、`### 终端 CLI（mao-agent）` 三节（用户可见：只读会话配 yolo 执行端不再弹无用审批卡，输入框与工具行标注自动放行）。
- 本方案落地时同步更新 `docs/plan/2026-12/` 该文档的状态行（已实施 / commit）。

