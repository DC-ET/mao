# 提案：LOCAL 技能同步可靠性优化 —— 凭据过期自愈与长连接闪断兜底

> 2026-12-20 晚连续两次 LOCAL 会话因「技能同步」在任务起跑前失败：session 2330（mac，access token 刚好过期，技能同步裸 fetch 用旧 token 收到 401）与 session 2419（Windows，客户端 106 秒才完成同步回报，撞上服务端 60 秒等待上限）。两次都表现为「点重试就好」——因为重试路径有意跳过技能同步，问题被绕过而不是被修好；而且每次新发消息/新起一轮仍会再撞。本提案只补这条起跑前链路的健壮性：客户端在同步前/401 时自动刷新凭据、服务端对闪断重连补发仍 pending 的同步指令、投递失败判定与耗时可观测性。

- 状态：已立项（2026-12-21 评审通过并实施；修订要点：§4.2 补发帧增加 userId 匹配、明确 P2 不解决慢客户端、§5 补结果缓存与广播路径、§4.3 增服务端 elapsed 观测）
- 日期：2026-12-21
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 2-3 人日；0 迁移；desktop + backend-ts；无 admin / agent-cli 业务改动）
- 关联证据：2026-12-20 线上日志（session 2330 21:49 段、session 2419 21:51-21:53 段）；`docs/code-review/2026-07/2026-07-24-code-review-01.md` BUG-07（同步完成回执在 WS 重连时丢失，已做客户端 pending 队列补偿）

## 1. 背景与线上证据

LOCAL 会话每次真正开跑前，服务端 `syncSkillsToClient` 会先向执行端下发 `skill_sync_required`，等执行端下载技能包、解压、回报 `skill_sync_done`；**60 秒内等不到就把整轮判失败**（`streaming-ws-handler.ts:3755-3814`）。这条链路有两个线上暴露过的薄弱点。

### 1.1 session 2330 —— access token 过期，技能同步不会自动刷新

| 时间 | 事件 |
|---|---|
| 21:49:41.852 | 服务端向 mac 端发起技能同步（session 2330） |
| 21:49:42.096/099 | mac 端两个 REST 轮询返回 401（access token 过期，默认 24h） |
| 21:49:42.124 | axios 拦截器自动 `POST /api/v1/auth/refresh` → 200（refresh token 默认 7 天） |
| 21:49:42.150 | 排队请求带新 token 重放成功 |
| 21:49:42.178 | mac 端**主进程用旧 token** 请求 `POST /api/v1/skills/sync-package` → 401 |
| 21:49:42.193 | 回报 `skill_sync_done success=false` → 会话失败 |
| 21:49:49 | 用户点重试，`runRetryExecution` 跳过技能同步，直接起跑成功 |

根因：REST 走 axios（401 自动刷新+重放，`desktop/src/api/index.ts:91-126`），而技能同步下载由 Electron 主进程裸 `fetch` 发起（`desktop/electron/localSkills.cjs:108-121`），token 是 renderer 收到 `skill_sync_required` 时直接 `getToken()` 塞进去的（`desktop/src/composables/useStreamWS.ts:1868-1872`）。WS `connect()` 已有「过期/快过期先换票」的前置判断（`useStreamWS.ts:534-539`、`desktop/src/utils/token-expiry.ts`），技能同步没有接上。

### 1.2 session 2419 —— 客户端慢，撞 60 秒上限

| 时间 | 事件 |
|---|---|
| 21:51:32.544 | 服务端发起技能同步，开始 60 秒倒计时 |
| 21:52:15.484 | Windows 客户端才发起 `sync-package`（延迟 43 秒） |
| 21:52:15.762 | 服务端 200 吐出 zip（仅 277ms，技能包 1-2MB 量级） |
| 21:52:32.544 | 60 秒到点，判失败（前端报「客户端 60 秒内未回报技能同步结果」） |
| 21:53:18.937 | 客户端才回报 `success=true`（距发起 106 秒），服务端已无 pending，打 `No pending skill sync` 丢弃 |

对照同一用户 mac 端当天多次同步均在 0.4-1.3 秒内完成，慢发生在 Windows 客户端侧（或链路）；具体卡在哪一步（IPC、解压写盘、网络）目前没有客户端耗时日志可定位。

### 1.3 长连接闪断的影响（用户 Windows 端网络有瞬断重连）

| 闪断时机 | 结果 |
|---|---|
| 同步指令已送达、下载/解压中 WS 断线，60 秒内重连 | **可自愈**：客户端 `pendingSkillSyncDones` 队列在重连鉴权成功后 `flushPendingSkillSyncDones()`，带原 `syncId` 补发，服务端按 `syncId` 匹配 pending 放行（`useStreamWS.ts:285-340,805-806`、`streaming-ws-handler.ts:3660-3672`）。重连退避 1s 起、封顶 30s，瞬时闪断一般几秒内恢复 |
| 下发瞬间旧连接半开（服务端未检测到断线，`readyState=OPEN`） | **60 秒超时**：`sendToDeviceFamily` 直接 `socket.send`，半开时发送不报错（`streaming-ws-registry.ts:500-524`），客户端实际收不到也不知情；服务端 `pendingSkillSyncs` 没有重连补发机制（全文件只在 sync / done / cancel 三处用到），必然空等满 60 秒 |
| 下发时服务端已检测到目标设备连接不在 | **立即失败**，不等 60 秒：返回「没有可用的本地执行端连接（桌面端 / mao-agent 未连接或已掉线）」（`streaming-ws-handler.ts:3795`），与超时文案可区分 |
| 断线/退避拖过 60 秒才重连完成 | 超时；迟到的 `skill_sync_done` 被 `No pending skill sync` 丢弃 |

补充：服务端空闲回收 90s、每 15s 协议层 ping（`attach-websocket.ts:30`、`ws-idle-watch.ts`），客户端 5s 心跳、30s 无服务端消息主动断开重连（`useStreamWS.ts:110,826-852`）；半开状态可能持续到心跳/空闲检测发现，这段窗口就是丢帧窗口。

## 2. 现状问题拆解

| 编号 | 缺口 | 位置 |
|---|---|---|
| P1 | 技能同步下载不接 token 刷新：过期 access token 直接 401 判任务失败 | `useStreamWS.ts:1868-1872`、`localSkills.cjs:108-121` |
| P2 | 同步帧无 ack、重连不补发；半开连接丢帧只能等 60s 超时 | `streaming-ws-handler.ts:3755-3814,3895`（`pendingSkillSyncs` 用法）、`streaming-ws-registry.ts:500-524` |
| P3 | 投递判定只看 `targetCount`：`session.send` 抛错（`successCount=0`）仍空等 60s；超时后迟到的成功回执只打一行日志丢弃 | `streaming-ws-handler.ts:3790-3802,3660-3672` |
| P4 | 同步各阶段无耗时打点，慢客户端无法定位；错误文案直接带原始 401 JSON，用户不可读 | `localSkills.cjs:121`、done 上报 payload |

不列为本次缺口：
- 重试路径跳过技能同步是有意设计（`streaming-ws-handler.ts:2976`）；重试能成功正是当前「兜底」，不作为 bug 改。仅在「首次同步确实失败（非超时）/未完成」时，重试后本地技能目录可能旧或缺失，属已知边界（初期只记录不阻塞）。
- MCP 同步走的是另一套超时降级路径（超时只清本地 MCP 快照，不判整轮失败），不在本提案范围。

## 3. 目标 / 非目标

**目标**

1. access token 过期但 refresh token 仍有效时，技能同步能自动换票并完成，不再把会话打断（§2 P1）。
2. WS 长连接闪断/瞬时重连后，仍 pending 的技能同步能被可靠完成，不需要用户点重试（§2 P2）。
3. 没有可投递连接时尽快失败且文案可读；超时/迟到成功可观测（§2 P3、P4）。
4. 不改变现有成功路径的语义与耗时：正常同步仍是「一次下发 → 一次回报」。

**非目标**

- 不改 60 秒阈值的业务语义（可选参数化作为待决策项，见 §8-3）。
- 不做「任务失败后自动重启」；失败后的恢复仍由用户重试或再发消息。
- 不改技能包内容、压缩/解压算法与本地目录布局。
- 不改 CLOUD 模式技能同步（`skillSyncService.syncToSession`）。

## 4. 方案

### 4.1 客户端凭据自愈（对应 §2 P1，解决 2330 类）

1. **下发前置换票**：`skill_sync_required` 处理处取 token 时，若 `isTokenExpiring(token)`（提前 5 分钟，与 WS `connect()` 同口径）或 token 为空，先 `await refreshAccessToken()`（单飞，`desktop/src/utils/token-refresh.ts`），拿到新 token 再调用 `electronAPI.skillSync`。换票失败则仍用旧 token 试一次，由服务端裁决，避免刷新接口偶发失败就提前放弃。
2. **401 重试一次**：`localSkills.cjs` 的 `skill-sync` 返回结构化失败（至少携带 HTTP 状态码，如 `{ sessionId, success: false, status: 401, error }`）；renderer 收到 `status=401` 时 `refreshAccessToken()` 成功后**重试一次** `skillSync`（同一 `syncId` 不变）。这只覆盖「预检与请求之间刚好过期」的窗口。
3. **REFRESH 也失效时**：不重试、直接回报失败，但文案改成可读提示（如「登录已过期，请重新登录后重试」），不再把 401 JSON 塞进会话失败原因。
4. 不引入新的刷新机制：复用现有 `refreshAccessToken()` 的单飞与 `setTokens` 写主进程权威存储（`auth-storage.ts`）。

### 4.2 服务端重连补发与幂等（对应 §2 P2，解决半开丢帧）

- **保留 pending 载荷**：`pendingSkillSyncs` 的值从 `{ syncId, resolve, reject }` 扩为含 `{ userId, deviceId, event }`（下发时的会话归属用户、目标设备与 `skill_sync_required` 帧）。userId 必须存入并参与匹配：deviceId 来自客户端自报的 `~/.mao/agent-cli/device.json`，可被复制；仅按 deviceId 匹配会让其他用户的连接收到他人会话的同步帧（泄漏 sessionId、workspace、removed 技能名）。
- **重连补发**：WS 连接首帧鉴权通过、`registry.register` 完成并回 `connected` 之后（`streaming-ws-handler.ts:950-980`），若该连接带 deviceId 且存在 **userId 与 deviceId 同时匹配**、仍处于 pending 的技能同步，则把原 `skill_sync_required`（**同一 syncId**）重发一次。重发不重置 60 秒计时（避免闪断续命导致无限等待）；若重发时 60 秒已过，pending 已不在，自然不补发。
- **明确预期**：本项只解决「帧丢失/半开丢帧」导致的 60 秒空等（2330/半开类）；session 2419 类「客户端确实慢、重连后剩余窗口不够」的场景**本期不修复**——剩余时间不足以完成下载解压时仍会超时，依赖 §4.3 的耗时观测与 §8-3 的阈值决策。若观察期数据显示需要，可考虑「重发时把剩余等待时间一次性补到不低于 30 秒（只补一次、带标记）」，作为待决策项不默认实现。
- **客户端幂等**：renderer 按 `syncId` 去重——已收到过同一 `syncId` 且正在同步，忽略重发；若已完成，直接重发缓存结果（带该 `syncId`），不再重复下载解压。
- **服务端重复 done 兼容**：同一 `syncId` 的重复 `skill_sync_done` 若 pending 已删除，维持现状打 `No pending skill sync` 即可（不报错、不影响会话）。
- 仅对 `LOCAL_CAPABLE_CLIENTS`（electron / cli）且带 deviceId 的连接补发，与 `sendToDeviceFamily` 同口径；其他用户/设备不会收到。

### 4.3 投递判定与可观测性（对应 §2 P3、P4）

1. `syncSkillsToClient` 判空改为「`successCount === 0`（含 `targetCount === 0`）即立即失败」，不再对 send 抛错的连接空等 60 秒。**须覆盖广播兜底路径**：未绑定设备的旧会话回退 `sendToLocalClients` 时返回值当前被丢弃、delivery 硬编码 `{ targetCount: 1, successCount: 1, failureCount: 0 }`；`sendToLocalClients` 需改为返回 `WsDeliveryResult`，否则广播路径的 send 异常仍会空等。
2. 客户端 `skill_sync_done` 可选带 `durationMs`（从收到 `skill_sync_required` 到回报完成）与失败阶段（`download` / `extract` / `report`）；**服务端侧同步补一条零客户端改动的观测**：`sync-package` 请求到达时按 pending 创建时刻算 elapsed（`serverWaitingMs = 下发到收到请求的延迟`）打日志，可直接回答 2419 类「延迟在客户端还是链路」，不必等客户端埋点。
3. 阶段耗时成功路径也带（`downloadMs` / `extractMs`），仅失败时带阶段无法画耗时分布。
4. 超时后若收到同 `syncId` 的迟到成功回执，日志从 `No pending skill sync` 升级为可检索的「迟到成功 + 耗时」记录（仍不放行已失败会话），作为 60 秒阈值是否需要调整的依据。

### 4.4 可选：ack 与超时策略（待决策，不默认实施）

- **ack**：客户端收到 `skill_sync_required` 立即回 `skill_sync_ack { sessionId, syncId }`；服务端 3 秒未收到 ack 且目标设备在线时重发一次。能覆盖「未断线但单帧丢失」的极小概率场景；代价是多一条帧类型与客户端兼容判断，建议如 §4.2 落地后仍观察不到需求则不做。
- **超时参数化**：60 秒是否放宽（如 90/120 秒）取决于 §4.3 的耗时分布；不建议先调大，因为同步阻塞整轮起跑。

## 5. 改动清单（预估）

| 文件 | 改动 | 量级 |
|---|---|---|
| `desktop/src/composables/useStreamWS.ts` | 下发前换票；401 重试一次；按 syncId 去重；已完成结果缓存（带 TTL/容量上限，done 发出后现有 Map 即删，需新增结构承载「已完成可重放结果」）；401 文案处理 | ~90 行 |
| `desktop/electron/localSkills.cjs` | 失败结果带 HTTP 状态码与失败阶段；成功/失败均带 `downloadMs` / `extractMs`；可选 `durationMs` | ~40 行 |
| `desktop/electron/preload.cjs` / `types/electron.d.ts` | 透传扩展字段（若采用结构化返回） | ~10 行 |
| `backend-ts/src/session/ws/streaming-ws-handler.ts` | pending 存 userId/deviceId/event；鉴权成功后按 userId+deviceId 补发；`successCount` 判空；`sync-package` 服务端 elapsed 日志；done 日志加耗时/阶段；迟到成功日志 | ~90 行 |
| `backend-ts/src/session/ws/streaming-ws-registry.ts` | `sendToLocalClients` 改为返回 `WsDeliveryResult`（广播路径 send 异常纳入判空） | ~10 行 |
| 单测 | desktop：换票前置、401 刷新重试、幂等去重；backend：重连补发（含跨用户不命中）、send 失败立即失败（定向+广播）、迟到 done 别名、重复 done 兼容 | ~200 行 |

不涉及数据库迁移、契约（`shared/contracts`）变更与管理后台。

流程项：失败原因文案与「登录已过期」提示属用户可见变化，同任务补 `changelog/unreleased/` 碎片并同步 README / mao-cli 文档（`skills/mao-cli/` 涉及同步排障章节时）。

## 6. 验收与测试

| 场景 | 期望 |
|---|---|
| access token 过期、refresh token 有效，收到 `skill_sync_required` | 自动换票后同步成功，会话不失败；无 401 失败记录 |
| 预检后请求瞬间过期（服务端回 401） | 刷新后重试一次成功；仍 401 则回报可读的登录过期原因，不循环重试 |
| refresh token 已过期/被登出 | 回报「登录已过期，请重新登录」，不触发无限 401 循环 |
| 同步指令送达后 WS 断线，60 秒内重连 | 重连后补发 done，同步成功（回归现有 BUG-07 行为） |
| 下发瞬间旧连接半开、客户端实际未收到；随后重连 | 鉴权成功后收到同 syncId 重发，同步成功，会话不再 60 秒超时 |
| 重连补发时客户端已完成同 syncId | 不重复下载解压，直接回报结果 |
| 下发时目标设备无可用连接 | < 1 秒失败，文案为「没有可用的本地执行端连接」；`session.send` 抛错同样立即失败 |
| 下发到别的用户/设备的重连 | 不会收到补发帧 |
| 正常同步路径 | 与现状一致，一次下发一次 done，不增加往返 |

单测按 §5 覆盖；不新增 Playwright 用例（可复用现有 LOCAL 同步单测与 `desktop/electron/localSkills.test.cjs`）。上线后按 §4.3 日志观察一周 60 秒超时是否归零、迟到成功与客户端耗时分布。

## 7. 风险与回退

- **重连补发导致重复同步**：用「同一 syncId 客户端去重 + 服务端不重置计时 + 只在 pending 期间补发」控制；最坏是同一会话重复下载一份小 zip，不影响正确性。
- **换票与现有 axios 刷新并发**：共用 `refreshAccessToken()` 单飞，不会出现两次刷新互相覆盖 token；主进程链路 401 重试耗尽后**不得复用 axios 拦截器的 `forceRelogin()`**（那会把进行中的会话连带踢回登录页），只回报可读失败原因。
- **补发帧发给了错误的连接**：只在 auth 后拿到 deviceId 且与 pending 的 `userId`、`deviceId` **同时**一致的连接上发；无 deviceId（浏览器/安卓）不会命中；他用户连接即使伪造相同 deviceId 也因 userId 不匹配收不到帧。
- 回退：三处改动均在现有同步路径分支内，可逐项回退；无迁移与数据结构变更。

## 8. 待决策点

1. 401 重试采用「renderer 预检换票 + main 返回状态码让 renderer 重试一次」两项都做，还是只做预检换票（更小改动）？建议两项都做：预检覆盖绝大多数，重试兜住边界。
2. `skill_sync_ack`（§4.4）是否本期一起做？建议先不做，观察 §4.2 上线后的线上数据。
3. 60 秒阈值是否参数化/调整？建议等 §4.3 拿到 `durationMs` 分布后再定。
4. 重试入口「首次同步确未完成」时是否补一次同步检查？涉及给执行增加阻塞风险，建议单独立项，不在本期。
