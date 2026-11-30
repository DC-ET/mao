# 浏览器直播按需推流技术方案（定稿）

- 日期：2026-11-28
- 状态：已实施（2026-11-28）。定稿拍板：迟滞 8s / visibility 本期不做 / 节省量先只日志 / LOCAL（原 Phase 2）并入本期；可行性评审补充 §12（R1/R2 为 P0 前置缺口，已随本期实施）
- 一句话：给直播帧引入「观看意图」——客户端只在直播 Tab / 画中画窗真正打开时声明观看；CLOUD 链路后端按会话记账，零观看者时丢弃帧载荷（权威过滤）并向 sidecar 发挂起帧停采；LOCAL 链路 SSE 恒连保控制面、帧采集改由 hub 的 `POST /watch` 开关驱动；录制开启视为恒有观众；新旧四象限兼容（旧客户端在场视为观看）。
- 关联：
  - `docs/plan/2026-11/2026-11-28-browser-live-frame-binary-technical-design.md`（帧通道二进制化，已实施——帧形态、能力协商范式、pendingMeta 语义均基于该方案之后的世界）
  - `docs/plan/2026-11/2026-11-27-browser-live-collab-input-technical-design.md`（控制帧转发范式：stop/input/quality）

## 1. 背景与问题

帧通道二进制化已把每帧传输成本降 ~25%，但「不看也在传」未解决。现状事实（2026-11-28 逐点核实）：

| # | 事实 | 位置 |
|---|---|---|
| F1 | sidecar 的「零观众不采」门控（`consumers > 0` 才 startScreencast）计数的是**下游连接**而非观看 Tab | `browser-live-host.mjs:416` |
| F2 | CLOUD：runner WS 一接入即持有 consumer 槽、永不清零 → 恒采帧 | `browser-live-host.mjs:707` |
| F3 | LOCAL：hub 由 shell 工具触发发现 live.json 即连 SSE 并计一个 consumer，与观看无关 | `main.cjs:1827/:1857`、`browserLive.cjs` startSse |
| F4 | 后端帧下发是 userId 级广播（electron/browser/android 全量），不检查任何观看状态 | `streaming-ws-handler.ts:919/:975` |
| F5 | 客户端 store 无论 Tab 是否挂载都 ingest（Electron 经 hub 一路 IPC；Web/安卓直喂） | `useStreamWS.ts`、`browserLive.ts` |

**浪费量级（CLOUD 公网）**：基础档 6fps（协作窗口 12fps）× L0 档单帧 100~500KB ≈ 每在线端 0.6~3MB/s ≈ **2~10 GB/小时**。典型受害场景：安卓手机后台挂着 WS（移动流量）、桌面开着但没看直播 Tab、多设备同账号各自收一份。LOCAL 链路走回环不出机器，公网零消耗，但采集/编码的**本机 CPU** 同样白烧。

## 2. 目标与非目标

### 目标

1. **按观看推送**：后端只向「声明了观看该会话」的连接下发帧载荷（frame/meta）；零观看者时不产生任何帧下行流量。
2. **按观看采集（CLOUD + LOCAL 双链路）**：零观看者时 sidecar 停采（复用既有 stopScreencast 路径），有人观看即时恢复（首帧 ≤ 恢复往返 + ~250ms 采集节拍）。
3. **控制面不受影响**：started/stopped/absent/subscribe 重放照发（chip 与直播态永远准确）；协作输入、画质反馈、停止通道全部不变。**LOCAL 的 SSE 恒连语义保留**（chip 靠它）。
4. **录制优先**：操作录制开启时视为恒有观众，采集不受观看状态影响（录制是产品目的）。
5. **四象限兼容**：旧客户端在场视为观看（绝不能因升级把旧端正在看的直播掐死）；新客户端连旧后端、新 hub 遇旧 sidecar 均安全降级为今天的恒推。

### 非目标

- Web 页面 visibilitychange 级别的暂停（浏览器 tab 切走仍算观看——live Tab 组件仍挂载即观看；拍板：本期不做，后续按数据决定）。
- 帧率/画质策略本身（三档自适应已在，观看时的降档不叠加新逻辑）。
- 按会话多路差异化帧率、按端差异化画质。
- 节省量的运维统计面板（拍板：本期只有限频日志，有运维诉求再加）。

## 3. 方案总览：双层语义 + 双链路对称

**A 层（权威过滤，CLOUD 后端）**：观看意图记账 + 零观看丢帧。无论 sidecar 是否成功挂起，后端都是帧下发的唯一权威——零观看时 frame/browser_frame_meta 直接不入队（started/stopped/absent 等控制帧除外）。

**B 层（挂起采集，sidecar 统一「观看槽」）**：新增 watchSlot（独立于录制槽），由两条链路的开关驱动：
- **CLOUD**：后端零观看持续达迟滞阈值（8s）→ 向 runner 下发 `browser_live_suspend`；恢复立即。
- **LOCAL**：hub 聚合观看源 → `POST /watch`（与既有 /stop、/input、/quality 同范式）增减槽。

**结构对称性（本方案的核心结构决策）**：LOCAL 的 SSE **恒连**（控制面 started/stopped 永远到 hub，chip 语义不变，审计 7/9/27/11/15 的 SSE 生命周期守卫全部不动），但 SSE 连接**不再自动成为帧 consumer**——帧采集改由 `POST /watch` 显式驱动。否决了「无人看就断 SSE」的备选：断 SSE 会丢新一场直播的 started，chip 永远不亮，用户不知道在直播。

## 4. 协议设计

### 4.1 上行：观看意图

```
WS（CLOUD）：{ type: 'browser_live_watch', sessionId, data: { watch: true | false } }
HTTP（LOCAL）：POST /watch?token=…，body { "watch": true | false }   // per sidecar（sidecar 即会话）
```

- 载体选择：不复用 subscribe（那是会话聊天快照订阅，`useStreamWS.ts:544` 重连重订主+边任务，与直播 Tab 无关），新帧语义独立。
- 能力声明：
  - 客户端 auth 帧新增 `watchIntent: true`（与 binaryFrames 同范式）；未声明 = 旧客户端 = 恒视为观看。
  - sidecar live.json `caps` 数组新增 `'watch'`（D6 caps 先例，现值 `['input']`）；旧 sidecar 无此 cap → hub 不发 POST，恒采降级。
- 幂等：watch=true 重复声明 no-op；WS 断开即自动清除后端全部记账。
- 限速：低频边沿事件，按连接 1/s + burst 5（与 browser_live_quality 同口径）防刷。
- **Electron 上行统一经 hub 聚合**（定稿修正：不再 Tab 直发）：
  - 观看源两个：主窗直播 Tab 挂载（renderer → 新 IPC `browser-live-watch-set { sessionId, watch }`）+ PiP 显示（hub 自知 `pip.isShowing()` 边沿，PiP 观看的会话 = activeSessionId）；
  - hub per-session 聚合（Tab OR PiP），态翻转后分流：**CLOUD 转请主窗 renderer 发 WS watch 帧**（新增 `browser-live-watch-relay` 转请通道，与 stop-relay 同范式）；**LOCAL 迟滞 8s 后 POST /watch**（迟滞在 hub）；
  - Web/安卓：Tab 组件挂载/卸载 → store 注入 requester 直发 WS 帧。
- **WS 重连重放观看声明**：useStreamWS 重连补订阅点（`resubscribe`，useStreamWS.ts:544 附近）同时重发 store 持有的全部 watch=true——否则断线重连后后端清账挂起、用户看着却断流。

### 4.2 下行：挂起控制（后端 → runner，仅 CLOUD）

```
{ type: 'browser_live_suspend', data: { suspend: true | false } }
```

- sidecar 收到：释放/持有观看槽（watchSlotHeld）。
- **CLOUD runner 槽语义改造**：今天 `connected` 即持有 consumer（F2），改为 connected 回执带 `watchGate: true` 的新 sidecar 才启用槽模式（连接后默认不持有，等观看）；旧 sidecar（回执无字段）→ 恒持有观看槽（今天行为）。**防止新 sidecar 连旧后端时无人发 resume 直接断流**——与 binaryFrames 协商同构。
- 兼容（均已核代码）：sidecar `onmessage` if/else 链无 else → 未知帧静默忽略（新后端→旧 sidecar 无破坏无收益）；后端 dispatch `default: break` → 新客户端 watch 帧发旧后端被静默忽略。

### 4.3 后端记账与迟滞（CLOUD）

- `Map<userId, Map<sessionId, Set<socketId>>>`（观看连接集合，register/unregister/断开清理）。
- **零观看判定**：声明能力的连接中无人观看，**且**该用户不存在任何未声明 `watchIntent` 的直播端连接（electron/browser/android）——旧客户端在场恒视为观看（混连保守正确）。
- **迟滞**：观看者归零后延迟 8s 才发 suspend=true；期间观看者出现即取消定时器。**恢复无迟滞**（立即 suspend=false + 恢复下发）。挂起状态下后端持续丢帧（A 层权威），丢帧与挂起互不依赖。
- 观看者出现（0→1）：立即恢复下发 + suspend=false。Tab 打开后的画面恢复时延 ≈ watch 上行 + suspend=false 下行 + startScreencast + 首帧采集节拍（≤250ms）——秒级体验达标。

### 4.4 LOCAL：hub 聚合与 POST /watch

- hub per-session 观看态 = 主窗 Tab（IPC 上报）OR PiP 显示（isShowing 边沿）。
- 观看归零迟滞 8s → `POST /watch {watch:false}`；恢复立即 `{watch:true}`。
- 降级：live.json `caps` 不含 `'watch'`（旧 sidecar）→ 不发 POST、视作恒观看。
- sidecar 侧 SSE 连接不再 addConsumer（改观看槽驱动）——**这是 sidecar SSE 槽位的语义变化，是 Phase LOCAL 改动里唯一触碰既有行为的地方**；其余 SSE 生命周期（重连预算、端口归属、started 补发、背压）零改动。
- POST 404（竞态：旧 sidecar）→ 视作已开启（恒采），与旧 sidecar 无 /input 的 404 降级同思路。

## 5. 场景矩阵

| 场景 | CLOUD | LOCAL |
|---|---|---|
| 直播 Tab 打开（任意端） | 推帧 + 采集 | 采集（SSE 恒连照推） |
| Tab 关闭 / PiP 隐藏，仅剩后台连接 | 不推 + 挂起（8s 迟滞） | 不采（8s 迟滞，SSE 仍在但无帧） |
| 多端混连，一端观看 | 推帧仅到观看端 | 本机采集恢复 |
| 一端观看中另一端 Tab 又打开 | 各自独立推；挂起取消 | 同一 sidecar，watch 槽已开 |
| 协作操作进行中 | 观看必然成立（入口在 Tab/PiP），不挂起 | 同 |
| 录制开启、无人观看 | 采集不停（recorder 槽），后端仍按观看过滤下发 | 采集不停 |
| 观看端断线 | 记账清除 → 迟滞 → 挂起 | hub 观看清（renderer 断 = Electron 整体重载）→ 迟滞 → 停采 |
| Web/安卓 Tab 后台（组件仍挂载） | 仍算观看（拍板） | —（Web 无 LOCAL） |
| 旧客户端（未升级）在场 | 恒推 + 不挂起（今天行为） | — |
| 新客户端 + 旧后端 | watch 帧被忽略 → 恒推 | — |
| 新 hub + 旧 sidecar（LOCAL） | — | caps 无 'watch' → 恒采（今天行为） |
| 新一场直播开始、无人观看 | started 照发（控制面），不采帧（**§12.1 R1**：现状 started 随首帧惰性发射，须先解耦才成立） | started 经恒连 SSE 照到 hub，chip 亮，不采帧（同左依赖 §12.1） |

## 6. 分端改动清单

### 6.1 后端（`streaming-ws-handler.ts` / registry，仅 CLOUD）

1. auth 帧解析 `watchIntent === true` 存连接元数据（与 binaryFrames 同范式，registry 旁表 + register 参数）。
2. `browser_live_watch` 处理：属主校验（requireOwnedSession，与 stop 同口径）→ 记账/清账 → 状态翻转时评估挂起定时器 / 立即恢复；按连接限速 1/s + burst 5。
3. 帧下发门（A 层）：`handleRunnerEvent` 与 `processBinaryMessage` 的 frame/meta 投递前查观看记账；零观看（且无 legacy 连接在场）→ 丢弃（frame+meta 同 gate），限频计数日志。控制帧（started/stopped/absent/subscribe 重放）不过门。
4. 挂起定时器：会话级 `Map<sessionId, timer>`；零观看持续 8s → `sendToConnection(runner, suspend=true)`；观看恢复 → 取消定时器 + `suspend=false`。runner 断开 / `browser_live_stopped` / 会话终态清理定时器与记账。
5. runner `connected` 回执加 `watchGate: true`；**且协商通过时按当前有效观看态立即下发一次 suspend**（§12.2 R2：首连/重连都做状态对齐，不得只靠边沿驱动）。

### 6.2 sidecar（`browser-live-host.mjs`，CLOUD/LOCAL 共用）

1. 新增观看槽 `watchSlotHeld`，两个驱动源：CLOUD 的 `browser_live_suspend` 帧、LOCAL 的 `POST /watch`。置/释走同一对 addConsumer/removeConsumer。
2. CLOUD：`connected` 回执含 `watchGate === true` 时不再自动持有 consumer 槽（改槽驱动）；无字段（旧后端）恒持有。LOCAL：SSE 连接不再 addConsumer（恒连保控制面，帧由 /watch 驱动）。
3. 新增 `POST /watch` 路由（token 校验、体积上限与 /quality 同防洪水姿势、404 兼容旧 hub）；live.json `caps` 写入 `'watch'`。
4. suspend/watch 转换打 `log`（host.log 可查挂起史，本期唯一的观测口径）。
5. 录制槽、SSE 重连、背压、焦点单流：零改动。
6. **started 发射与首帧解耦（§12.1 R1）**：首个 page target attach 即发射（width/height 置 0/缺省，两端 ingest 已容忍），与既有首帧发射共用 `startedEmitted` 闩锁；`recorder.onStarted` 保持在首帧处不动（录制时间轴语义不变）。

### 6.3 Electron hub（`desktop/electron/browserLive.cjs` / `pipWindow.cjs` / `main.cjs` / `preload.cjs`）

1. 新 IPC `browser-live-watch-set { sessionId, watch }`（主窗 Tab 上报）+ PiP show/hide 边沿回调进 hub。
2. hub per-session 聚合（Tab OR PiP），态翻转分流：CLOUD → `sendToMainWindow('browser-live-watch-relay', { sessionId, watch })` 转请主窗 renderer 发 WS 帧；LOCAL → 迟滞 8s 定时器 + `postWatch(state, watch)`（http.request 既有范式）。
3. caps 探测：live.json 无 `'watch'` → LOCAL 恒观看降级。
4. preload 暴露 watch-set；主窗 renderer 收 watch-relay 合成 WS 帧。
5. **SSE（重）连成功或收到 started（含 replay）时对账观看态并补发 watch=true**（§12.3 R3）；**聚合观看态随 getState 快照全量下发**，供 renderer 刷新后重放 CLOUD 声明（§12.4 R4）。

### 6.4 前端（`desktop/src/`，三端共用）

1. auth 帧带 `watchIntent: true`。
2. store 新增 `setWatchIntent(sessionId, watching)` + 观看态持有 + **重连重放**（resubscribe 点重发全部 watch=true）；注入通道分流：Web/安卓直发 WS；Electron 走 hub IPC（6.3.1）。
3. 直播 Tab 组件（BrowserLiveView tab 形态）观看钩子挂 **onActivated/onDeactivated**（不是 mounted/unmounted）：CenterTabContainer 包 `KeepAlive max=20` 且组件 key 恒为 `'browser-live'`，切 Tab/切会话只 deactivated 不 unmount，LRU 逐出/页面刷新才真正卸载；激活中 activeSessionId 变化时对新会话 set true、旧会话 set false。组件现有清理逻辑本就挂 onDeactivated/onBeforeUnmount 双路径（BrowserLiveView.vue:765-786），范式现成。WS 断连由后端清账兜底。
4. contracts：新增 `WsBrowserLiveWatchFrame`、`WsRunnerSuspendFrame`；`WsAuthFrame`（ws.ts:15-30）**补上线上已流通但类型缺失的 device/capabilities/binaryFrames 三字段（既有漂移）**，并加 `watchIntent?: boolean`；runner connected 回执今天无 contracts 类型（线上形状 `{ runner: true, binaryFrames: true }`，streaming-ws-handler.ts:880），新建类型并带 `watchGate?: boolean`；live.json caps 无共享类型，新建（含 `'watch'`）——详见 §12.6。

## 7. 关键边界与风险

| 风险/边界 | 对策 |
|---|---|
| **旧客户端在场被掐死**（最危险） | legacy 连接（未声明 watchIntent 的直播端）在场 → 恒推 + 不挂起；spec 锁定 |
| 新 sidecar + 旧后端断流 | connected 回执 `watchGate` 协商；无字段 → 恒持有观看槽（今天行为） |
| 新 hub + 旧 sidecar | caps 无 `'watch'` → LOCAL 恒观看；POST 404 竞态同口径 |
| **LOCAL 丢 started / chip 不亮**（备选方案的坑，已规避） | SSE 恒连保控制面；只有帧 consumer 受 /watch 驱动 |
| 观看/挂起抖动（Tab 快速开关） | CLOUD 后端 8s 迟滞、LOCAL hub 8s 迟滞；恢复立即；stop/start screencast 廉价 |
| 挂起中 subscribe 重放 started | 照常重放（控制面不过门）；画面等首帧自然恢复（既有「不缓存帧」语义） |
| 挂起期间 seq | 不产帧 seq 不增长，恢复从上次 +1 继续；sidecar 崩溃重启归零走 started 完整重置（既有） |
| WS 断连重连后观看态丢失 | 后端断开清账 + 重连 resubscribe 点重放全部 watch=true（4.1） |
| hub / 主进程重启 | renderer 随 Electron 重载重挂载 → watch-set 重发；SSE 经既有 live.json 发现恢复 |
| 协作输入到达但无人观看（Tab 已关输入在途） | 输入照常转发（协作链路独立）；boost 窗口照旧；无观看者本就不推帧 |
| 录制 + 零观看 | recorder 槽恒在 → 采集不停；后端过滤不影响录制（录制在 sidecar 侧 tee） |
| watch 帧洪泛 | 1/s + burst 5 按连接限速；属主校验失败静默丢弃 |
| 记账/定时器泄漏 | 连接断开 / unregister / runner 断开 / stopped 四处清理；会话终态清定时器 |
| Android 后台断连 | WS 断 → 记账自动清；重连后 Tab 若仍挂载组件重发 watch（含重连重放） |

## 8. 发布组合

1. **backend-ts**：build + 测试 + 部署 restart（watchGate/suspend/watch 记账，全向后兼容，可先行）。
2. **sidecar（skills）**：随仓库分发，新会话生效；旧 sidecar 在新后端/新 hub 下按协商恒采（无收益无破坏）。
3. **桌面安装包（Electron dist + 主进程）**：本方案改了 Electron 主进程（hub/IPC/preload），**必须重打安装包**；只发 `desktop/dist` 时 Web/安卓（远程加载）全功能生效，桌面 LOCAL 按需推流不生效、CLOUD 经 renderer 直发路径也不生效（renderer 旧代码无 watch 通道）→ 后端按 legacy 恒推（兼容但无收益）。
4. **APK OTA**：壳无变更，随 dist 刷新生效。

每步独立可回滚；任一端滞后均落入四象限的「今天行为」象限，无故障态。

## 9. 测试计划

1. **后端 spec**：watch 记账/幂等/限速/属主校验；legacy 连接在场恒推 + 不挂起（关键回归）；零观看丢帧（frame+meta 同 gate、控制帧不过门）；迟滞定时器（fake timers：8s 内恢复不挂起、超时挂起、挂起中恢复立即）；断连/终态清账清定时器；watchGate 回执。
2. **sidecar（node --test）**：watchGate 协商（旧回执恒持槽）；suspend / POST /watch 两源驱动同一槽（置/释幂等）；recorder 槽在场时观看槽释放不归零 consumers；SSE 连接不再自动计 consumer（回归：新语义）；/watch 路由 token 校验与体积上限。
3. **electron hub 测试**（node --test，真实 sidecar 桩扩展 /watch 路由与 caps）：聚合（Tab OR PiP）→ LOCAL postWatch / CLOUD watch-relay 分流；迟滞定时器；caps 降级恒观看；旧 sidecar 404 降级。
4. **前端单测**：store setWatchIntent 分流（Web 直发 / Electron IPC）；重连重放观看声明；Tab 挂载/卸载联动。
5. **Playwright 手工验收**：观看→挂起→恢复全链路（CLOUD + LOCAL 各一轮）、录制 + 零观看、多端混连、旧 sidecar/旧客户端降级、真机弱网恢复时延体感。
6. **§12 缺口回归**：零观看开播 started 照发（R1）；runner 瞬断重连 + 观看在场恢复推帧与 started（R2）；LOCAL sidecar 重启后 hub 观看态对账（R3）；renderer 刷新 + PiP 在场 CLOUD 声明重放（R4）。

## 10. 决议记录（2026-11-28 拍板）

1. 迟滞时长：**8s**（CLOUD 后端与 LOCAL hub 各自实现，常量 `WATCH_SUSPEND_DELAY_MS`）。
2. Web visibilitychange：**本期不做**（组件挂载即观看），后续按数据决定。
3. 节省量统计：**本期只有限频日志**；运维诉求出现再加计数。
4. **LOCAL 并入本期**（原 Phase 2）；SSE 恒连 + POST /watch 结构（§4.4），不动 SSE 生命周期守卫。

## 11. 工作量（估 4~5 人日，含 §12 增量）

| 步骤 | 内容 | 量 |
|---|---|---|
| 1 | contracts：watch/suspend 帧 + 类型 + 单测 | 0.5d |
| 2 | 后端：watchIntent 能力位、记账/限速、下发门、挂起定时器、watchGate 回执 + spec | 1d |
| 3 | sidecar：观看槽（双源驱动）、watchGate 协商、POST /watch、caps、SSE 槽语义 + node --test | 0.5d |
| 4 | hub：观看聚合、迟滞、postWatch、watch-relay 转请、caps 降级 + 测试 | 0.5d |
| 5 | 前端：auth 声明、store 通道与重放、Tab/PiP 联动 + 单测 | 0.5~1d |
| 6 | 回归（后端/前端/Playwright 全量）+ 发布 + 生产验证 | 0.5~1d |

§12 增量已摊入：R1→步骤 2/3，R2→步骤 2，R3→步骤 4，R4→步骤 4/5。

## 12. 评审补充（2026-11-28，四路代码核实后的缺口与修正）

### 12.0 核实结论：事实与范式全部属实，方案主体成立

- F1–F5 逐点核实无误：consumers 门（`browser-live-host.mjs:416`）、connected 即持槽（`:707`）、SSE 连接即 addConsumer（`:626`）+ shell 触发发现即连（`main.cjs:1824-1858`）、userId+clientTypes 全量广播（`streaming-ws-handler.ts:919`、二进制 `:968-1013`）、ingest 分流（`useStreamWS.ts:1705-1736`）。
- 引用的既有范式全部存在、可直接复用：`WsRateLimiter`（quality 正是 1/s+burst5，handler:413）、`requireOwnedSession`（handler:3443）、runner connected 回执 `{runner,binaryFrames}`（handler:880）、sidecar `onmessage` 无 else 静默忽略（host.mjs:682-721）、后端 dispatch `default: break`（handler:829）、live.json `caps:['input']`（host.mjs:650）、POST token+体积上限范式（/input 256K host.mjs:565-577、/quality 4K :580-598）、录制槽（host.mjs:465-488）、stop-relay（browserLive.cjs:624 → useStreamWS.ts:276-278）、PiP `isShowing()`（pipWindow.cjs:119-121）。
- A 层门的插入点现成：registry 的 frameRouting 谓词（streaming-ws-registry.ts:924-925 binaryOnly/legacyOnly）旁再加一个「观看」谓词即可，投递语义完全对称。
- 服务端无其它 screencast 帧消费方（harness 截图走 embed page_tool 通道、signal watcher 只做 HTTP/SCRIPT 探针），挂起采集不影响任何其它功能；录制在 sidecar tee，与后端过滤天然解耦。

**结论：需求可行（浪费真实、量级估算与二进制化方案 §1 同源可信），方案主体可行；以下缺口补齐后方可实施。**

### 12.1 R1（P0）：started 是首帧惰性发射——零观看开播永远不发 started

现状 started 只在 `emitFrame` 内 `if (!startedEmitted)` 发射（host.mjs:515-521），今天能工作恰因恒采保证首帧 ~250ms 内必到。按方案语义（watchGate 下零观看不持槽→不采集→无帧），新一场直播零观看开播时 **started 永不发射**：chip 在所有端都不亮，用户不知道在直播也不会去开 Tab——观看意图永远不来，死锁。矩阵行「started 照发」、目标 3、risk 表「挂起中 subscribe 重放 started」、SSE 补发（host.mjs:631 `lastStartedEvt`）、后端 `browserLiveStates` 建立（不建立则 subscribe 校准走 absent）全部落空。

**修复（已补进 §6.2.6）**：started 与首帧解耦——首个 page target attach 即发射，与既有首帧发射共用闩锁；attach 时 width/height 未知可置 0/缺省，两端 ingest 已容忍（store `data?.width ?? 0` browserLive.ts:146，replay 分支按类型判断 :160-161；hub 同 browserLive.cjs:181-182）；`recorder.onStarted` 保持在首帧处。测试：零观看开播 started 仍发。

### 12.2 R2（P0）：runner WS 瞬断重连后，后端不重放挂起态——观看中用户画面死锁

方案只覆盖了**观看端** WS 重连（resubscribe 重放 watch），没覆盖**生产端** runner WS 重连。现状恢复路径 = 「connected 即持槽」（host.mjs:707）+ `startedEmitted` 复位（:690）+ 首帧补发 started。改槽驱动后：sidecar onclose 清槽（:723-725）→ 重连成功（≤3 次×2s，:727-731）→ watchGate 协商通过则不持槽；而观看者一直在场、后端记账无任何边沿 → **永不下发 suspend=false** → 永不采集；且 WS 瞬断不触发 page attach（R1 的发射点），>5s 断线后端还合成 stopped（handler:578-582）把客户端打成「已结束」——用户看着 Tab，画面永死，只能关开 Tab 才能救。

**修复（已补进 §6.1.5）**：后端在 runner connected（watchGate 协商通过）时按当前有效观看态立即下发一次 suspend——有观看→false（sidecar 持槽→恢复采集→首帧→闩锁复位重发 started，既有恢复链路保留）；零观看→true（与新 sidecar 默认无槽幂等；旧 sidecar 不发，走协商门）。重连状态对齐与 R1 是同一类错误的两个面：**生产侧/消费侧重连点都必须全量对齐，不能只靠边沿**。测试：瞬断重连 + 观看在场恢复。

### 12.3 R3（P1）：LOCAL sidecar 重启/换实例，hub 观看态不重发

hub 对 sidecar 重启已有适配（scheduleReconnect 重读 live.json 换端口/token，browserLive.cjs:317-323），但 POST /watch 只在边沿发。观看中 sidecar 重启：新 sidecar（caps 含 'watch'）默认无槽，hub 聚合态仍=观看中、无新边沿 → 永不 POST watch=true → chip 亮而画面死。

**修复（已补进 §6.3.5）**：hub 在 SSE（重）连成功或收到 started（含 replay）时对账——聚合态=观看中且能力具备 → 补发 watch=true（POST 幂等，sidecar `watchSlotHeld` 守卫）；聚合态=不观看则无需动作（新 sidecar 默认无槽恰为挂起态）。

### 12.4 R4（P1）：renderer 重载（主进程不重启）+ PiP 在场，CLOUD 观看声明丢失

该路径真实存在：version.json 轮询后用户点击刷新（TopNav.vue:433-453 → `location.reload()`）、菜单 reload role（main.cjs:589-590）——主进程长驻、PiP 窗口存活，hub 本就按「主窗会刷新、hub 长驻」设计（browserLive.cjs:89-93、:186-188）。刷新后 store 清空、直播 Tab 不自动恢复（restoreActiveTab 不重建 browser_live，useCenterTabs.ts:774-796）：Tab 会话侧自然无人观看（自洽）；但 **PiP-only 场景** hub 聚合态仍=观看中，watch-relay 是边沿驱动，重载后的 renderer 永远收不到 → CLOUD 无人发 watch=true → 后端清账挂起 → PiP 黑屏（LOCAL 不受影响，hub 直发 POST）。

**修复（已补进 §6.3.5）**：聚合观看态随 getState 快照全量下发（快照本就是刷新恢复的既定载体），store `syncFromSnapshot` 时据此对 PiP 观看中的会话补发 WS watch=true。

### 12.5 R5（P2）：观看钩子生命周期选错——KeepAlive 下「挂载/卸载」不成立

CenterTabContainer 包 `KeepAlive max=20`、BrowserLiveView key 恒为 `'browser-live'`（CenterTabContainer.vue:3/:75-79）：切 Tab/切会话只 onDeactivated，LRU 逐出/页面刷新才 unmount。原 6.4.3「挂载/卸载 → setWatchIntent」「会话切换可靠发 false」与实际生命周期不符（会话切换根本不卸载）。**已就地修正 6.4.3**：钩子挂 onActivated/onDeactivated + 激活中 activeSessionId 变化逐会话增减（组件现有清理逻辑本就挂 onDeactivated/onBeforeUnmount 双路径，BrowserLiveView.vue:765-786，范式现成）。

### 12.6 R6（P2）：contracts 措辞与既有漂移

「BrowserLiveCaps 加 'watch'」——该类型今天不存在（contracts 与 desktop/src 均无）；「connected 回执类型加 watchGate」——runner 回执今天无 contracts 类型（线上形状只在 handler:880）；`WsAuthFrame`（ws.ts:15-30）缺线上已在流通的 device/capabilities/binaryFrames 三字段（既有漂移：useStreamWS.ts:378-388 恒发 binaryFrames）。**已就地修正 6.4.4**：本次一并补齐/新建，不新增漂移字段。

### 12.7 R7（P2，可选简化）：'watch' 能力声明可搭 started.data 车

hub 今天根本不读 live.json caps（readLiveFile 只取 httpPort/token，browserLive.cjs:243-252；electron 全目录无 caps 消费）——6.3.3 的「caps 探测」是全新文件格式消费方。备选：sidecar 在 started.data 加 `watch: true`（与 `control: true` 完全同范式，D6 先例 host.mjs:520，hub 侧 :185-193 已有解析位），hub 以 started 时刻判定能力——时序上必先于任何 POST /watch 的需求（无 started 即无直播可看）。两法皆可；若保留 caps 路线，caps 数组从此才有第一个真实消费方。**此条为可选优化，不改拍板结论。**

### 12.8 R8（P3）：PiP 显隐边沿钩子是新增件，需覆盖 close→hide

pipWindow 今天只回 `{show, hide, isShowing, send, shutdown}`，无显隐回调（pipWindow.cjs:137）；6.3.1 的「isShowing() 边沿」需新增钩子，且窗口关闭按钮走 close→hide（:91-97），hide 边沿必须在这条路径同样触发。

### 12.9 其它锁定项（不改设计，防实现走样）

- legacy 在场判定保持**用户级**粒度是唯一正确口径（旧连接按 F4 全量观看其名下全部会话，无法按会话收窄），spec 锁定勿「优化」。
- A 层门必须**单点判定**：meta（handler:993）/binary（:995）/legacy 组装（:1012）三个投递点共用同一「零观看」布尔，避免分别查账产生 frame/meta 配对撕裂。
- resubscribe 重放 watch=true 与 1/s+burst5 限速共存：重放批量通常 ≤2（Tab+PiP），burst 5 够用；若未来多会话同看，重放路径应绕过限速而非调大 burst。
- 挂起恢复后画质档 `qualityLevel` 在 sidecar 内存保持（host.mjs:411），resume 后按原档 startScreencast（:413-426），无需额外同步。
- 服务端无其它 screencast 消费方已核实（12.0），「协作操作进行中 → 观看必然成立」成立（协作入口在 Tab/PiP，两端任一在即已声明观看）。

### 12.10 结论

需求可行；方案的双层语义、四象限兼容、SSE 恒连决策、发布组合均成立且无需改动。R1/R2 为 P0 前置缺口（不补则违背目标 3 与矩阵行 12），R3/R4 为 P1（重连点状态对齐的另外两面），均已补进对应章节；R5-R8 已就地修正或标注。工作量修正为 4~5 人日。

## 13. 实施记录（2026-11-28）

- 全部按 §6 分端清单 + §12 缺口实施：contracts（watch/suspend 帧、auth 补齐既有漂移字段、runner connected 回执类型、`BrowserLiveCapability`）、后端（记账/限速/A 层门单点判定/8s 迟滞状态机/watchGate 对齐）、sidecar（`browser-live-watch.mjs` 观看槽模块 + R1 started 解耦 + POST /watch + caps）、hub（Tab OR PiP 聚合、PiP 显隐边沿回调含 close→hide、postWatch 404 降级、R3 对账、R4 快照观看态）、前端（auth `watchIntent`、store 记账/去重/重连重放、Tab activated/deactivated 生命周期联动）。
- 实施收敛（与方案的偏差，均为收紧）：
  - R7 维持拍板的 caps 路线，未改走 started.data。
  - 后端 R2 状态对齐在零观看时也显式下发 `suspend=true`（与新 sidecar 默认无槽幂等，状态机显式化）；有观看下发 `suspend=false`。
  - hub 观看迟滞时长经 factory 参数 `watchSuspendDelayMs` 注入（生产默认 8000，测试注入短时长避免真实等待）。
  - store `setWatchIntent` Web 路径在记账前查重（状态未变化的重复声明 no-op，省限速桶）；Electron 路径保持只上报边沿（hub 聚合权威）。
  - A 层门丢帧日志：首条即报 + 每 600 条（6fps ≈ 100s）或间隔 ≥30s 一条，随 runner 断开/终态清理。
- 测试：后端 `streaming-ws-handler.watch.spec.ts`（8 用例：记账/门/legacy 恒推回归/限速/迟滞/断连/R2 对齐/重连重建）+ binary spec 零观看同 gate 用例 + runner/binary/auth 相关断言随新行为更新；sidecar `browser-live-watch.test.mjs`（4 用例）+ host.mjs 既有 65 用例回归；hub `browserLive.test.cjs`（+5：LOCAL 开关与迟滞 / caps 降级 / 404 降级 / PiP 边沿与画面切换跟随 / R3+R4）；前端 store +4 用例（分流/去重/重放/R4 回填）。全量回归：backend build+test、desktop build+vitest（2654）、admin build、agent-cli build+test、sidecar/hub node --test、Playwright 全量。
- 子代理代码评审（2026-11-28，4 维度深查）后修复 6 项，均已带回归用例落地：
  - **P0-1 发布模型反转**：Electron 主窗远程加载 SPA——renderer 随 dist 即刻更新而 preload 等重装壳，「新 renderer + 旧 preload」是默认发布态。auth 帧的 `watchIntent` 改为按观看通道可用性声明（Electron 需 `watchSet`+`onWatchRelay` 齐备，Web/安卓恒真），通道不完整保持缺省 = 后端恒推（今天行为），否则 IPC 上报落空 + A 层门拦帧 = CLOUD 黑屏。§8.3 的「renderer 旧代码无 watch 通道」象限分析据此修正。
  - **P1-2 LOCAL B 层漏改**：SSE 自动持槽初版未删（「旧 hub + 新 sidecar」裸删会全灭）。改为 SSE 槽桥（`createSseConsumerBridge`）：默认自动持槽（旧 hub 恒采兼容），首个 `/watch` 请求到达即证明 hub 升级——释放全部 SSE 槽且不再自动持有，采集由观看槽独占驱动；watch=true 先持观看槽再释放桥槽，consumers 不经过 0。补 3 个 node --test 用例。
  - **P1-3 挂起后旧客户端接入黑屏**：`hasEffectiveWatchers` 的 legacy 项只放行 A 层门，不触发 resume——挂起后旧客户端接入将持续无帧且无法自愈。auth 注册后对 `clientType ∈ BROWSER_LIVE_CLIENT_TYPES && !watchIntent` 的连接按用户全量重估挂起状态机（legacy 在场 → 立即 resume）。补 2 个 spec。
  - **P2-4 R4 主窗不可达**：watch requester 原只在非 Electron 注册，主窗快照回填后无法直发——Electron 也注册（PiP 窗不实例化 useStreamWS，恒 null 只记账不发送）。
  - **P2-5/6 hub 条目回收**：回收守卫增加 `watching/tabWatch/watchTimer`（观看中条目不回收——KeepAlive 内组件无新激活边沿，回收丢观看态）；观看翻转归零时调度回收（watch-only 残留条目不再长驻泄漏）；TTL 经 factory 参数可注入。
  - **P3-7 重连拆场**：`recorderStarted` 随 connected 一并复位，维持改动前「WS 重连拆场开新 liveId」的录制行为。
  - 评审其余维度（记账清理完备性、A 层门单点判定、KeepAlive 配对、sidecar 闩锁生命周期、安全滥用面）明确未发现问题；评审时 changelog/文档尚未写入，本条目之后已补齐（`changelog/unreleased/`、DEPLOY.md 特性矩阵、mao-cli deploy 参考）。


## 14. 修复记录（2026-11-30）：浏览器重开后直播永久空窗 / 终态残留绿点

线上实况（会话 1351）：任务执行完成后直播 Tab 一直「等待 Agent 打开浏览器」、chip 小绿点不变灰，但历史回放正常。定位到四处与本方案相关的缺陷，均已修复并带回归用例：

1. **同一 runner 连接内浏览器重开，观看槽状态机失效**：sidecar 浏览器重启只发 `stopped`→`started`，不重新 `runner_auth`；`browser_live_stopped` 清掉 `liveWatchGateSessions` 后无人补回，后续 `browser_live_watch` 在 `evaluateLiveSuspension` 早退，`suspend=false` 永远发不出去 → sidecar 观看槽恒 0、直播与录制全停。修复：抽出 `alignRunnerSuspendState()`（auth 与 started 共用），`started` 时重新武装能力标记并按当前观看态显式对齐一次 suspend；`stopped` 仍按 §6.1.4 清理（由 started 重新武装，不改变既有清理语义）。
2. **终态会话订阅校准静默残留**：`calibrateBrowserLiveStateOnSubscribe` 对「终态 + 直播缓存仍在」只 `return`，客户端断线/刷新后残留的 `isLive` 清不掉（chip 绿点与直播 Tab 永久「直播中」）。修复：该分支改下发 `browser_live_absent`；缓存仍保留到 stopped 回执/runner 断开（收尾期帧照常更新缓存）。
3. **IM 通道收尾不停直播**：`notifyRunnerStop` 只在 WS 执行路径调用，飞书/钉钉/开放 API 触发的任务完成时浏览器一直挂到 sidecar 2h 上限。修复：钩子收敛到 `TaskTerminalService.finishExecution`（新增 `setBrowserLiveStopHandler`，`create-app` 晚绑定到 `StreamingWsHandler.stopBrowserLiveForSession`），WS `finish*Session` 里的三处显式调用删除以免重复下发。
4. **采集端录制槽不随浏览器重开恢复**：录制槽只在 sidecar 进程启动持有一次，首场 settle 后释放；同一进程内浏览器重开后 `consumers=0` → 不开 screencast → 没有帧 → 录制永不重启。修复：页面 `Target.attachedToTarget` 时按需重新持槽（`recorder.canRecord() && !recorderStarted`，截断/写失败的「本场不再重录」语义不变）；同时开启 `Target.setDiscoverTargets`，修复 `Target.targetInfoChanged` 从未送达导致的 pageUrl 恒 `about:blank`（Tab 标题显示 blank）；`targetInfoChanged` 只更新 URL、不再 mark 焦点，避免后台页重定向抢走直播画面。

已知未覆盖/后续项：子代理 recovery 直接 `updatePhase` 的补救路径不经过 `finishExecution`，不会触发停直播（与改动前一致）；「任务终态立刻关浏览器」与队列接力下一轮执行之间存在既有竞态（WS 路径原本如此），如需彻底消除可给 `browser_live_stop` 加 liveId/executionId 归属校验。
