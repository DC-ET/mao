# 浏览器直播帧通道二进制化技术方案（审计问题 26 终局修复）

- 日期：2026-11-28
- 状态：已实施（2026-12-09 按代码核实）；原状态：待实施
- 一句话：把浏览器直播帧在 CLOUD WS 链路（sidecar→后端→客户端）上的传输形态从「base64-in-JSON 文本帧」整体迁移为「JSON 元数据帧 + WS 二进制帧（头带 sessionId+seq）按会话配对」，录制/回放/渲染链路同步直用字节，LOCAL SSE 回环保持 base64 不动；新旧四象限全容错，无需协调发布。
- 关联：
  - `docs/plan/2026-11/2026-11-28-browser-live-collab-replay-audit.md` 问题 26（本次的动因，问题定级 P1）
  - `docs/plan/2026-11/2026-11-27-browser-live-collab-input-technical-design.md`（上行输入帧、能力协商 pageEnabled/control 先例）
  - `docs/plan/2026-11/2026-11-22-browser-live-replay-technical-design.md`（录制/回放）

## 1. 背景：问题 26 的完整成本

当前直播帧（`browser_frame`）在 CLOUD 模式的每一跳都以「JPEG base64 文本塞进 JSON」传输：

```
sidecar                                  后端                                     客户端渲染进程
Buffer(CDP jpeg)                         JSON.parse(~500KB 字符串)                 JSON.parse(~500KB 字符串)
 → base64 字符串 (+33% 体积)               → 改 pageUrl/cliSession                   → state.frame = jpeg(base64)
 → JSON.stringify                         → JSON.stringify（每用户一次）             → atob → 字节
 → ws.send(文本帧)                        → ws.send(文本帧)                          → Blob → createImageBitmap
        ↓ 1.33×                                   ↓ 1.33×                                  ↓ base64 解码
```

按典型 1280×720 桌面页 2~6 fps、单帧 JPEG 100~500KB 估算：

| 成本项 | 现状 | 数量级 |
|---|---|---|
| 带宽（公网 WS，最大的一跳） | base64 膨胀 4/3 | 每秒多 0.3~2MB 纯开销 |
| 后端 CPU | 每帧 JSON.parse + JSON.stringify ≈ 1MB 字符串处理 | 3fps 时 ~4.5MB/s 字符串处理/会话，多会话线性放大 |
| 渲染进程 GC 垃圾 | 每帧产生 ~500KB-1MB 的临时字符串（parse 结果 + atob 副本），全在主线程 | 3fps 时 ~6MB/s 垃圾，安卓 WebView 弱机明显卡顿 |
| Electron IPC | base64 字符串整串拷贝（main→renderer、main→PiP） | 每帧 ~500KB-1MB |
| 录制链路 | sidecar 已有原始字节，仍先 base64、录制器再 `Buffer.from(jpeg,'base64')` 解回来 | 每帧一次无意义编解码 |
| 回放取帧 | `fetchBrowserReplayFrame` 已拿到 arraybuffer，再 `arrayBufferToBase64` 转回字符串给 drawFrame | 每帧一次无意义编解码 |

关键观察：**base64 只在传输层有价值，在每一跳的端点上都是纯浪费**。且 JSON 文本帧使后端与客户端为拿到一张图片付出了两次全量字符串解析。

## 2. 目标与非目标

### 目标

1. CLOUD WS 链路（sidecar→后端→客户端）帧载荷零 base64、零 JSON 包裹：后端二进制透传，客户端直接拿字节。
2. 后端对二进制帧零 parse/零 re-stringify（只读 4 字节 seq 头），限速/属主/转发语义不变。
3. Electron IPC、渲染、录制写盘、回放取帧全链路直用字节，消除 base64 编解码与主线程大字符串垃圾。
4. 新旧四象限（新/旧 sidecar × 新/旧后端 × 新/旧客户端）全容错，各端独立发布无需协调。
5. 协议规范（字节布局 + 解码器）下沉 `@mao/contracts`，跨端单一事实源。

### 非目标

- 协作输入上行（`browser_live_input`）二进制化：小 JSON、低频（≤30/s 突发），收益为零。
- 控制/状态帧（started/stopped/absent/quality/stop）二进制化：小 JSON、低频、语义需要 JSON 可扩展性。
- LOCAL SSE 链路二进制化：SSE 是文本协议，且走 127.0.0.1 回环，base64 开销不出机器（见 §4.3）。
- sidecar 增加二进制多路复用/分片重组：单帧 ≤512KB 限制不变，WS 单帧承载足够。
- 帧率/画质策略调整、视频编码（webm/H.264）：另行立项。

## 3. 现状事实（2026-11-28 逐点核实）

| # | 事实 | 位置 |
|---|---|---|
| F1 | 帧数据字段：`{ seq, ts, jpeg(base64,≤512KB), width, height, pageUrl?, cliSession?, meta? }`，meta 是 CDP screencastFrame.metadata 子集（协作坐标映射依据，逐帧可缺省沿用上一个） | `shared/contracts/src/ws.ts:343` `BrowserFrameData` |
| F2 | sidecar 出口：`emitFrame` 构造 data → `emit({type:'browser_frame', data})` → sink 为 `ws.send(JSON.stringify(evt))`（CLOUD runner WS）/ `res.write('event: …\ndata: {json}')`（LOCAL SSE）；录制 tee 在出口之前（`recorder.onFrame(data)`，内部 `Buffer.from(jpeg,'base64')` 写盘） | `browser-live-host.mjs:507-521`、`:603`、`:137`、`:667`；`browser-live-recorder.mjs:170-175` |
| F3 | 后端转发：`handleRunnerEvent` 收 `browser_frame` → 限速前更新 live 态（pageUrl/cliSession，空串也算真实状态）→ `browserFrameAllow(sessionId)`（6/12 与 boost 12/24 限速，只计数不读内容）→ `sendToClientTypes(userId, wsEvent('browser_frame', …, data), BROWSER_LIVE_CLIENT_TYPES)` | `streaming-ws-handler.ts:882-895`、`:396/:405` |
| F4 | registry 出站队列：`OutboundItem{event|rawJson}` 入 per-user 队列，flush 时 `JSON.stringify` **每 item 一次**，同一 item 对多个目标连接循环 `session.send(json)`；`browser_frame` 有意不进 CRITICAL_EVENT_TYPES（可丢） | `streaming-ws-registry.ts:81-131`、`:867-905` |
| F5 | runner 握手回执：`connected` 帧 `{ runner: true }`；sidecar 由此判定握手成功 | `streaming-ws-handler.ts:867`；`browser-live-host.mjs:657` |
| F6 | 客户端 WS：`new WebSocket(url)` 未设 `binaryType`（默认 `'blob'`，二进制帧会以 Blob 抵达且现在根本没有二进制帧）；onmessage 全按文本 JSON 处理 | `useStreamWS.ts:348` |
| F7 | 客户端类型集合：`BROWSER_LIVE_CLIENT_TYPES = {electron, browser, android}`（安卓也在列，帧全量下发） | `streaming-ws-handler.ts:313` |
| F8 | Electron hub：LOCAL SSE → JSON.parse → `broadcast()` 以 IPC（structured clone）发 `browser-live-event` 给主窗/PiP 窗；`lastFrames` Map 缓存最新 base64 供迟到消费者快照 | `browserLive.cjs:112-124` |
| F9 | 渲染端 store：`msg.type==='browser_frame'` 分支已具备 `seq < lastSeq 乱序丢`、`data.jpeg 存在才更新`、`meta 缺失沿用上一个` 三条容错语义 | `browserLive.ts:131-141` |
| F10 | 回放取帧：`fetchBrowserReplayFrame` `responseType:'arraybuffer'` → `arrayBufferToBase64(buffer)` → 交 drawFrame（base64 字符串） | `desktop/src/api/index.ts:1264-1272` |
| F11 | WS 服务端消息入口已按 `raw: Buffer \| string` 接收；Node 22 内置 WebSocket 客户端（sidecar 在用）支持发送二进制（ArrayBufferView）；Nest/Fastify 底层是 `ws` 库，二进制天然支持 | `attach-websocket.ts:44/:81` |
| F12 | 能力协商先例：auth 帧携带 `pageEnabled` 布尔，started 帧携带 `control` 布尔；旧端收到多余字段自然忽略 | 2026-11-27 协作方案 D6 |

## 4. 方案选型

### 4.1 帧形态：元数据 JSON 帧 + 数据二进制帧，按 seq 配对（选定）

一条逻辑帧拆成两条物理消息，同一连接内先后发出：

1. **元数据帧**（JSON 文本，~200B）：`{ type: 'browser_frame_meta', data: { seq, ts, width, height, pageUrl?, cliSession?, meta? } }` —— 承载今天 `BrowserFrameData` 里除 `jpeg` 外的全部字段。
2. **数据帧**（WS 二进制）：`[u32 seq BE][jpeg 原始字节]`（§5 字节布局）。

选这个而不是「单条二进制帧把可变长元数据也塞进头」的理由：

- meta 含变长字符串（pageUrl/cliSession）与可选嵌套对象，塞二进制头就要自造 TLV 编码 + 每端手写解析——正是 zero-dep sidecar 最容易写错的地方；
- 拆开后元数据仍是普通 JSON：契约类型、调试日志、旧端忽略语义（unknown type → ignore）全部免费；
- meta 与 binary 按 seq 配对，配对失败（meta 早到/迟到、帧被限速丢）时客户端已有「meta 沿用上一个」语义兜底（F9）。

**二进制头必须自带 sessionId（§5）**：客户端 WS 是 per-user 连接（`sendToClientTypes(userId,…)`），多会话并行直播（主线 + 边路任务）是既支持场景（store 的 LIVE_SWITCH_FRAMES 去抖即为此设），二进制帧只带 seq 无法路由到会话——seq 跨会话必然重叠（各自从 1 计数）。也不能靠「meta 相邻到达」的连接序推断路由：队列满拆散 meta/binary 对时会串台。头内 sessionId 让路由只依赖帧自身，拆对后仅退化为 meta 缺帧而非串台。

顺序保证：sidecar 同一连接先 meta 后 binary（WS 保序）；后端把 meta 入 JSON 队列、binary 入同一队列相邻位置，flush 保序投递，客户端收到的相对顺序不变。binary 先于 meta 抵达（理论乱序）时客户端按会话查 meta 缓存，查不到沿用上一个已知 meta——与今天 meta 缺帧的行为一致，不新增故障面。

### 4.2 为什么不给 sidecar 手写 WS 服务器 / 不改 LOCAL 传输

LOCAL 模式 sidecar 通过 HTTP SSE 把帧推给 Electron hub。备选是 sidecar 起原生 WS 服务器走二进制——**否决**：sidecar 是 zero-npm-dep（Node 内置模块 only），Node 没有内置 WS **server**，手写握手+帧编解码属于审计意义上的自造协议风险；且 SSE 走 127.0.0.1 回环，base64 的带宽成本不出机器。hub 拿到 base64 后**在 main 进程解码一次**（`Buffer.from(jpeg,'base64')`，此时已有 Node Buffer 能力），IPC structured clone 传 Buffer 给 renderer/PiP——base64 的 编/解码各只剩一次且不出机器。**LOCAL 传输层永久保持现状，改动收敛在 hub 解码一次。**

### 4.3 每跳形态终态

| 链路 | 帧载荷 | 改动 |
|---|---|---|
| sidecar → 后端（CLOUD runner WS） | meta JSON + `[seq][jpeg]` 二进制 | §6.1 |
| 后端 → 客户端（CLOUD 客户端 WS，能力协商通过） | meta JSON（`browser_frame_meta`）+ `[seq][jpeg]` 二进制 | §6.2 |
| 后端 → 旧客户端（能力协商未通过） | 组装还原为今天的 `browser_frame` JSON（jpeg=base64），行为与今天完全一致 | §6.2 |
| 旧 sidecar → 后端（无协商） | 今天的 `browser_frame` JSON（jpeg=base64），后端按 legacy 路径原样转发 | §6.2 |
| sidecar → hub（LOCAL SSE） | 今天的 `event: browser_frame\ndata: {json}` 不变 | §6.1 |
| hub → renderer / PiP（Electron IPC） | Buffer（字节），structured clone | §6.3 |
| 录制写盘（sidecar 内） | 原始字节直写，跳过 base64 往返 | §6.1 |
| 回放 REST 取帧 | HTTP 本就返回 image/jpeg 字节，客户端去掉 arrayBufferToBase64 | §6.5 |

## 5. 字节布局规范（跨端单一事实源）

```
浏览器直播二进制帧（browser frame binary payload）
┌────────────┬──────────────────────────────────────┐
│ 偏移 0..3   │ seq: u32 大端（big-endian）           │
│ 偏移 4..11  │ sessionId: u64 大端（DB BIGINT 原值） │
│ 偏移 12..   │ jpeg: JPEG 原始字节（≤512KB）         │
└────────────┴──────────────────────────────────────┘
总长 = 12 + jpeg.length；最短 12 字节（0 字节 jpeg 合法，等同今天 jpeg 空串）
```

- `seq` 与同一逻辑帧的 `browser_frame_meta.data.seq` 相同，会话内单调递增（今天 `++seq` 语义不变）；u32 上限 4.29e9，按 6fps 需 22.8 年连续直播才回绕，不考虑回绕。
- **sessionId 进头的理由见 §4.1**：客户端路由键必须由帧自带；后端同时校验头内 sessionId 与 runner 绑定一致（防御）。u64 对齐 DB BIGINT 域无截断。
- 大端选择：与网络字节序一致，`Buffer.readUInt32BE/readBigUInt64BE`、`DataView.getUint32/getBigUint64(…, false)` 都是一行；**客户端解码用 hi/lo 两个 u32 组数（`hi * 2**32 + lo`）回 number，不依赖 BigInt**（老 WebView/桌面 Safari 兼容；sessionId < 2^53 在安全整数内）。
- **规范解码器/编码器放 `shared/contracts/src/ws.ts`**（新增 `encodeBrowserFrameBinary` / `decodeBrowserFrameBinary` / `BROWSER_FRAME_BINARY_HEADER_SIZE = 12`，纯函数、无 DOM 依赖；decode 对 <12 字节返回 null 不抛），desktop / android 经 `@mao/contracts` 引用（exports 增加 `import` 运行时条件供 vite/vitest 解析，`types` 仍居首）。
  **实现期偏差（2026-11-28）**：backend-ts 运行时（`node dist/main.js`，CJS require）无法加载 contracts 的 TS 源——contracts 此前是 types-only 消费，运行时解析路径不存在；给 contracts 加构建产物超出本次范围。故后端运行时解码用本地等价实现 `backend-ts/src/session/ws/browser-frame-binary.ts`（仅 decode），contracts 对 backend 保持 type-only。防漂移由 `browser-frame-binary.spec.ts` 三方对拍兜底：contracts ↔ sidecar `.mjs` ↔ 后端本地实现，同一组测试向量 + 字节等值断言。
- sidecar 是 zero-npm-dep 纯 .mjs，不能 import TS contracts：编解码器独立成 `browser-frame-binary.mjs`（零副作用可 node --test 直载，host.mjs 引用）。**契约注释里给出一组测试向量**（seq=7、sessionId=42、jpeg=[0xFF,0xD8] → 前 12 字节必须恰为 `00 00 00 07 00 00 00 00 00 00 00 2A`），后端 spec 直接 import sidecar .mjs 的编码器对拍 contracts 解码器，防止两份实现漂移。

## 6. 分端改动清单

### 6.1 sidecar（`skills/bundled/browser-use/scripts/`）

**host.mjs**

1. `emitFrame` 持有原始字节：CDP screencast 的 `frame.data` 本就是 base64，入口处一次性 `Buffer.from(data,'base64')` 得 `jpegBytes`，之后所有路径用字节，不再让字符串版本贯穿全函数。
2. `emit` 拆分：新增 sink 包装层——对 `browser_frame` 事件：
   - sink 收到 `{ kind:'frame', sessionId, meta, jpegBytes }`（sessionId 取 MAO_SESSION_ID，与 runner_auth 同源）；
   - sink 若为 runner WS：若协商通过（§6.1.3）发 `ws.send(JSON.stringify({type:'browser_frame_meta', data: meta}))` + `ws.send(encode(sessionId, meta.seq, jpegBytes))`；未协商通过（旧后端）发今天的 JSON `browser_frame`（`jpegBytes.toString('base64')` 仅此处发生）。
   - sink 若为 LOCAL SSE：发今天的格式（`JSON.stringify` 里 jpeg 用 base64），**格式与字段一字不变**（hub 兼容旧/新 hub 无痛）。
3. 录制 tee：`recorder.onFrame` 改传 `{ seq, ts, jpegBytes, pageUrl, cliSession }`，recorder 直接 `writeFile(bytes)`，删除其内部 `Buffer.from(jpeg,'base64')`（LOCAL/legacy 路径字节也已在手，不再依赖传输形态）。
4. **协商**：runner_auth 收到 `connected` 回执后，`data.binaryFrames === true` 才启用二进制发送（F5：今天回执是 `{runner:true}`，旧后端无此字段 → 自动走 legacy JSON）。在回执到达前缓存的帧按协商结果决定形态（回执先于首帧，与今天「等回执再发帧」的时序一致）。

**recorder.mjs**：`onFrame` 入参 jpeg 字段改为字节（与 3 同步），写盘直写；截断/超限/节流逻辑不动。

### 6.2 后端（`backend-ts/src/session/ws/`）

**streaming-ws-handler.ts**

1. 消息入口分流（`attach-websocket.ts` 把 `Buffer` 直接交给新方法 `processBinaryMessage(socket, raw)`，不再 `toString` + JSON.parse）：
   - **形态防御前置：`raw.length < 12` → 丢弃并按 D7 口径记计数日志，不得抛**——异常在 message 回调里会成为 uncaughtException 拖垮进程（contracts decode 返回 null 不抛，§5）。
   - 连接是 runner（`runnerBindings` 有此 session）→ 视为 `browser_frame` 数据帧：读 `seq = raw.readUInt32BE(0)`、`sid = raw.readBigUInt64BE(4)`，**sid 与绑定 sessionId 不一致 → 丢帧记日志**（防御，正常时序不会发生）；走既有 `browserFrameAllow(sessionId)` 限速（限速对象仍是「一条逻辑帧」，与今天计数口径一致），通过则投递（见 3）；不通过则丢弃 **连同该 seq 对应的暂存 meta**。
   - 非 runner 连接收到二进制（含 runner_auth 尚未完成的窗口）：忽略不断连。**实施收敛（2026-11-28 评审）**：不做原设的「记计数日志」——未鉴权连接的垃圾帧速率不可控，计数日志同样会被刷满；畸形帧（runner）的日志走每连接限频聚合（首条即报 + 每 100 条 / 间隔 ≥30s 一条）。
   - 限速丢弃时用 `droppedSeq` 逻辑：binary 丢弃后，该帧 meta 也不再转发（meta 在 binary 到达前只是暂存，见 2）。
   - **同轮同步约束**：meta 文本帧与 binary 两条处理路径都必须保持全同步（现 runner 事件路径 `handleRunnerEvent` 全同步，attach 层 fire-and-forget 并发分发不影响——每个 message 事件在同一事件循环轮内处理完）。任一路径未来引入 await（如属主查库）会静默破坏 meta→binary 相邻入队，spec 锁定入队顺序（§11）。
2. 文本帧新增 `browser_frame_meta` 处理：runner 连接收到后更新 `browserLiveStates` 的 pageUrl/cliSession（语义与今天帧到达时的「限速前更新」完全一致，F3），然后把 meta 作为**暂存** `pendingMeta[sessionId]`（新的只覆盖旧的），不立即转发；started/stopped/runner 断开随 `browserLiveStates` 一并清理 `pendingMeta[sessionId]`，防陈旧 meta 跨场复活。
3. binary 帧投递：限速通过后，取出 `pendingMeta[sessionId]` 并清空，组装投递：
   - **新客户端连接**（auth 帧带 `binaryFrames:true`，§6.4）：入队 `OutboundItem{ rawBinary: raw }`（直接透传字节，零 parse/re-stringify）。
   - **旧客户端连接**：用 contracts 的 `decodeBrowserFrameBinary` 拆 seq/sessionId（校验与 meta.seq 一致，不一致丢帧记日志，不做部分应用）+ `jpegBytes.toString('base64')` 组装今天的 `browser_frame` JSON 入队（每用户每 flush 至多一次 stringify，与今天成本相同——legacy 窗口期的过渡成本）；pendingMeta 缺失（理论时序）时以 `browserLiveStates` 的 width/height/pageUrl/cliSession 兜底组装，字段可缺（客户端沿用上一个）。
   - 目标集合仍为 `BROWSER_LIVE_CLIENT_TYPES`（F7），同一用户的连接按各自能力分流：二进制帧与 legacy JSON 帧同 flush 周期入队，天然保序（meta 入队 → binary 入队相邻）。
4. legacy JSON `browser_frame`（旧 sidecar，F3 路径）原样保留：旧 sidecar 无协商、永远发 JSON，后端按今天的路径转发给所有客户端（新客户端双路径都吃，§6.4）。**这条路径是「旧 sidecar + 新后端」象限的支撑，不删除。**
5. `browser_frame_meta` 转发到客户端时也作为 `wsEvent('browser_frame_meta', sessionId, meta)` 入队（新客户端消费；旧客户端 unknown type 忽略，无害）。二进制数据帧**只**发给 binary 能力连接，legacy 客户端收组装帧。meta 事件实现期可只投 binary 能力连接（legacy 组装帧已含全部 meta 字段，旧客户端无需该事件），非强制。

**streaming-ws-registry.ts**：`OutboundItem` 增加 `rawBinary?: Buffer`；`deliver()` 对 `rawBinary != null` 的 item 跳过 stringify、直接 `session.send(rawBinary)`；能力分流用 item 上挂的 `clientTypes` + 新增 `legacyOnly`/`binaryOnly` 谓词。队列满丢弃语义不变（browser_frame_meta/binary 均非 critical，可丢——与今天同口径）。

**streaming-ws-handler.ts（auth 处理）**：auth 帧读取 `binaryFrames === true` 存入连接元数据（`ConnectionAuth` 或旁表），作为该连接的二进制能力位。安卓 WebView 的 WS 支持 arraybuffer（现代 WebView 全支持），安卓端发版后即具备能力。

### 6.3 桌面 Electron hub（`desktop/electron/browserLive.cjs`）

1. LOCAL SSE 解析后：`browser_frame` 且 `data.jpeg` 为字符串 → `Buffer.from(data.jpeg,'base64')` 得字节，IPC payload 里 frame 字段改传 Buffer；`lastFrames` Map 同改存 Buffer（内存省 25%，快照 IPC 不变）。hub 对外（renderer）的 frame 字段从此**只有字节**，不再有 base64。
2. **CLOUD 回灌路径同改（不能只算 LOCAL 账）**：Electron 下 CLOUD 帧由 renderer useStreamWS 经 `relayEvent` 回灌 hub 再广播给主窗/PiP（useStreamWS.ts:1688-1702「renderer 不自吃」范式），hub 的 ingest/broadcast/`lastFrames`（现缓存 `evt.data.jpeg` 字符串，browserLive.cjs:115）对回灌帧同样改收字节（Uint8Array/Buffer 均收、存 Buffer）。漏改则 CLOUD 模式画中画/主窗静默停帧。
3. hub 不直连 CLOUD WS，入路只有 LOCAL SSE + renderer 回灌两条，对外 IPC 形态统一字节。
4. `getState` 快照的 frame 字段随 Buffer 序列化（structured clone 自动转 Uint8Array 给 renderer，见 6.4.2 的类型归一）。

### 6.4 前端（`desktop/src/`，Web/安卓/Electron 三端共用）

1. **useStreamWS.ts**：socket 创建后设 `ws.binaryType = 'arraybuffer'`（F6）；onmessage 分流：`typeof e.data === 'string'` → 既有 JSON 路径不动；`ArrayBuffer` → contracts 解码器取 sessionId/seq 与 jpeg 字节，按平台既有范式分流：**Electron 合成字节载荷走既有 `relayEvent` 回灌 hub**（useStreamWS.ts:1688-1702「renderer 不自吃」——直喂 store 会与 hub 广播双份 ingest）；**Web/安卓注入 browserLive store 的二进制入口**。auth 首帧带 `binaryFrames: true`（独立布尔字段，参照 pageEnabled 先例；现有 `capabilities` 数组仅 Electron 发送、语义是设备能力，勿混用）。
2. **stores/browserLive.ts**：
   - `state.frame` 类型 `string` → `string | Uint8Array | null`（迁移期内三态并存：CLOUD 二进制 = Uint8Array，LOCAL hub IPC / legacy JSON = string|Uint8Array——hub 已传 Buffer，structured clone 到 renderer 是 Uint8Array；同步归一：所有入口把 string 形态统一保留、字节形态统一 Uint8Array）。
   - 新增 `metaBySession` 小 Map（容量 8，LRU 淘汰），**按 sessionId 键、不用 seq**：多会话并行直播（主线 + 边路，LIVE_SWITCH_FRAMES 场景）时 seq 跨会话重叠，seq 键必然串台（评审补充）。`browser_frame_meta`（信封含 sessionId）到达入 map；二进制帧按头内 sessionId 取该会话 meta（取不到沿用该会话 `state.frameMeta`——F9 既有语义）。
   - `browser_frame`（legacy JSON）分支不动（含 jpeg 检查、乱序丢）——双路径永久共存，旧后端场景靠它活着。
   - `syncFromSnapshot` 的 frame 字段类型随 1 扩展（Electron getState 快照来自 hub Buffer → Uint8Array）。
3. **BrowserLiveView.vue `drawFrame`**：入参接受 `string | Uint8Array`；`Uint8Array → new Blob([bytes], {type:'image/jpeg'})`，string 走既有 Blob 路径；`createImageBitmap` 之后的绘制、`lastDrawnCanvas` 去重不动。**去重键同步改**：现 `frame === lastDrawnFrame` 字符串相等判重对 Uint8Array 恒不成立（引用不等），字节形态改按 seq 判重（store 已有 lastSeq）。
4. **回放**（`api/index.ts` + `BrowserLiveReplay.vue`/provider）：`fetchBrowserReplayFrame` 删除 `arrayBufferToBase64`（F10），返回 `Uint8Array`；provider.frame 类型同步；drawFrame 复用 3 的双形态支持。回放文件本身是 JPEG 字节（服务端直写），本改动只是客户端解码路径去弯路。
5. 安卓：与 Web 共用上述代码（Capacitor 远程加载），无原生改动；Android WebView 的 `WebSocket.binaryType='arraybuffer'` 支持（Chromium 55+，Capacitor WebView 远高于此）。

### 6.5 契约（`shared/contracts/src/ws.ts`）

1. 新增 `BrowserFrameMetaEventData`（= 今天 `BrowserFrameData` 去掉 `jpeg`）与 runner 帧联合 `WsRunnerEventFrame` 增加 `'browser_frame_meta'` 成员。
2. 新增 §5 的编码/解码函数与常量、测试向量注释。
3. `BrowserFrameData`（legacy JSON 形态）保留不删——它仍是「旧 sidecar→后端」与「后端→旧客户端」两个象限的线上形态，删除条件是这两个象限彻底消失（另行清理任务，本方案不动）。

### 6.6 不改动项（明确列出，防止蔓延）

- 协作输入 `browser_live_input` / 画质 `browser_live_quality` / 停止 `browser_live_stop`：全部 JSON 不变（sidecar 的 `ws.send(JSON.stringify(frame))` 控制帧、hub 的控制路由均不动）。
- started/stopped/absent/subscribe 重放：JSON 不变。
- `no-progress-notice.ts` / `toolDisplay.ts`：帧不是工具结果，无关。
- 回放服务端（catalog/时间轴/文件读取）：文件本就是字节，无改动。
- 限速参数（6/12、boost 12/24）：计数口径不变（一条逻辑帧计一次，binary 到达时计）。

## 7. 兼容矩阵（四象限 + 边角）

| sidecar | 后端 | 客户端 | 行为 |
|---|---|---|---|
| 新 | 新 | 新 | 全二进制 ✅（目标态） |
| 新 | 新 | 旧 | 后端按连接能力 legacy 组装 JSON（jpeg=base64），旧客户端无感 ✅ |
| 新 | 旧 | 任意 | sidecar 未收到 `binaryFrames:true` 回执 → 全程发今天的 JSON，后端/客户端无感 ✅（协商保证，绝不发旧后端不认识的 binary/meta） |
| 旧 | 新 | 任意 | 旧 sidecar 发 JSON，后端 legacy 转发（今天路径保留，6.2.4）✅ |
| 旧 | 旧 | 旧 | 完全今天的系统，不受任何影响 ✅ |
| 新客户端 | 旧后端 | — | 客户端 auth 带 `binaryFrames:true`，旧后端忽略未知字段、只发 JSON；客户端双路径吃 JSON 无感 ✅ |

结论：**任一端先行/滞后发布都不产生故障态**，唯一代价是「新后端 + 旧客户端」窗口期内后端为这些连接做 base64 组装（见 §9 成本预期——这正是今天每一帧的常态成本，窗口期只是回到常态）。

LOCAL 线：sidecar SSE 格式不变 → hub 新旧 ↔ sidecar 新旧任意组合均可用（hub 只多一步「base64 字段在则解码」的判断；旧 hub + 新 sidecar = 今天的字节流，照常工作）。

## 8. 发布组合

按「先服务端、后客户端、sidecar 随新会话」的顺序（任何顺序都安全，此顺序把 legacy 组装窗口压到最短）：

1. **backend-ts**：build + 测试 + 部署 restart-backend（新增 meta/binary 处理与能力协商，全部向后兼容）。
2. **desktop dist 部署 + APK OTA**：客户端获得 `binaryFrames:true` 能力与二进制渲染路径（刷新即生效；APK 壳未变更走 OTA/刷新）。桌面安装包（Electron dist）下次随发版重打。
3. **skills 同步**：sidecar 随仓库 skills 分发；服务器侧新开的浏览器直播会话即用新 sidecar（上线后端之前开的进行中会话继续旧形态，自然终结）。

每步独立可回滚（回滚 = 回退对应端代码，四象限保证其余组合不受影响）。

## 9. 成本与收益预期

| 指标 | 现状 | 迁移后（全二进制象限） |
|---|---|---|
| CLOUD WS 帧带宽 | 1.33× JPEG 体积 | 1×（省 ~25%，公网最大一跳） |
| 后端每帧 CPU | JSON.parse ~500KB + JSON.stringify ~500KB | 读 4 字节头 + `ws.send(Buffer)`（legacy 连接在场时才组装） |
| 渲染进程主线程垃圾 | 每帧 ~1MB 临时字符串 | 每帧一份字节视图（Blob 转移零拷贝），GC 压力下降一个数量级 |
| Electron IPC | ~500KB-1MB 字符串拷贝 ×(主窗+PiP) | 字节拷贝（-25%），且不再有字符串形态 |
| sidecar 录制 | base64 → 解码 → 写盘 | 字节直写 |
| 回放取帧 | arraybuffer → base64 → 字符串 → Blob | arraybuffer → Blob |

安卓 WebView（最弱端点）是最大受益者：主线程 JSON.parse 大字符串是卡顿的直接来源。

## 10. 风险与对策

| 风险 | 对策 |
|---|---|
| sidecar 本地编码器与 contracts 解码器漂移 | 后端 spec 直接 import sidecar .mjs 对拍（§5）；向量注释锁定字节 |
| **多会话并行直播串台**（客户端 WS 为 per-user 连接，seq 跨会话重叠无法路由） | 二进制头自带 sessionId（§5）；meta 缓存按会话键（6.4.2）；后端校验头 sid 与 runner 绑定一致 |
| 短帧/畸形二进制在 message 回调抛 RangeError → uncaughtException 拖垮进程 | `processBinaryMessage` 长度守卫前置（<12B 丢弃记数不抛）；contracts decode 返回 null 不抛 |
| meta/binary 处理路径未来引入 await → 同轮同步被破坏，配对静默乱序 | 两条路径保持全同步为显式约束（6.2.1）；spec 锁定 meta→binary 相邻入队顺序 |
| meta/binary 乱序或单边丢失（限速丢弃、队列满丢帧） | 配对按 sessionId+seq + `metaBySession` 缓存 + 「沿用上一个 meta」既有语义兜底（F9）；后端限速丢 binary 时同弃 meta，避免孤儿 meta 让旧帧元数据「复活」；拆对后仅退化为 meta 缺帧，路由仍正确（头内 sessionId 不依赖连接序） |
| 后端 binary 先于其 meta 入队导致客户端拿到无 meta 的新帧 | 同 flush 周期相邻入队保序；客户端侧查不到 meta 时沿用上一个（今天 meta 缺帧即此行为，非新增故障面） |
| 旧客户端（未刷新标签页/APK 滞后）混连同一用户 | 按连接能力分流，legacy 组装仅对 legacy 连接付出（窗口期成本 = 今天常态成本） |
| Electron structured clone 的 Buffer 在 renderer 侧形态差异（Uint8Array vs Buffer 垫片） | store 入口统一归一为 Uint8Array（6.4.2），drawFrame 对 `string|Uint8Array` 双形态防御 |
| 安卓 WebView 二进制 WS 兼容 | Chromium 55+ 全支持；且能力位只在 auth 显式声明后才启用二进制，WebView 不支持时客户端根本不会声明（可在 isNativePlatform/UA 探测后决定声明与否——保守实现可先对所有端声明，出问题再收敛） |
| 队列满时 binary 被丢但 meta 已转发（新客户端看到 meta 更新无画面） | meta 转发推迟到 binary 通过限速后（6.2.3 的 pendingMeta 机制），meta 与 binary 同生共死 |
| seq 校验失败（meta.seq ≠ binary 头 seq） | 以 binary 头为准记日志、丢该帧（防御性，正常时序不会发生） |
| 回放 provider 返回类型改动波及既有测试 | provider.frame 调用点收敛于 BrowserLiveReplay/BrowserLiveView 两处，类型双形态过渡 |

## 11. 测试计划

1. **contracts 单测**：encode/decode 往返、测试向量字节断言、空 jpeg、越界 seq（0 与 0xFFFFFFFF）。
2. **后端 spec**（`streaming-ws-handler.spec.ts` / registry spec）：
   - runner 发 binary + meta → 具备能力连接收到 `Buffer`（字节比对）与 `browser_frame_meta`；legacy 连接收到组装 JSON（字段与今天逐字段一致）；
   - 限速窗口内 binary 被丢 → meta 也不转发；限速前 pageUrl 已更新；
   - 非 runner 连接发 binary → 忽略不断连；
   - 旧 sidecar JSON `browser_frame` → 原样转发（回归，今天路径不破）；
   - meta.seq 与 binary 头不一致 → 丢帧 + 日志；
   - 畸形二进制（<12B、头 sid 与 runner 绑定不符）→ 丢帧记数、不断连、不抛；
   - 多会话并行：同一用户连接交错收两场直播的 meta/binary → 各自会话路由正确不串台；meta→binary 相邻入队顺序断言；
   - 对拍：import sidecar host.mjs 的本地编码器产物能被 contracts 解码器正确解开。
3. **electron hub 测试**（`browserLive.test.cjs`）：LOCAL SSE base64 → IPC payload frame 为 Buffer；lastFrames 存 Buffer（LOCAL SSE 与 CLOUD 回灌两路都验）；PiP 隐藏门控不回归。
4. **前端单测**：store 双路径 ingest（legacy JSON 字符串、binary Uint8Array、meta-only、binary 先于 meta）、**多会话并行 ingest 不串台**；drawFrame 双形态绘制（BrowserLiveView 现有 canvas 测试扩展）；provider.frame 返回 Uint8Array；`syncFromSnapshot` 三态 frame；useStreamWS Electron 分流（binary → relayEvent 而非 store 直喂）。
5. **Playwright 回归**：现有 admin/desktop 全量（直播 Tab、回放、协作入口均不应受影响——双路径保证旧形态仍可用）。
6. **手工验收**：CLOUD（生产）直播观感对比、安卓真机弱网直播、PiP 放大/隐藏再显示、录制→回放全流程、桌面双会话并发直播。

## 12. 工作量拆分（估 3.5~4.5 人日）

| 步骤 | 内容 | 量 |
|---|---|---|
| 1 | contracts：字节布局函数 + 类型 + 向量 + 单测 | 0.5d |
| 2 | 后端：binary 入口、meta 暂存/配对、registry rawBinary、auth 能力位 + spec | 1d |
| 3 | sidecar：emitFrame 字节化、sink 分流、协商、recorder 直写 + 本地测试（node --test） | 0.5d |
| 4 | hub：SSE 解码一次 + IPC Buffer + lastFrames + 测试 | 0.5d |
| 5 | 前端：useStreamWS binaryType + store 双路径 + drawFrame + 回放 provider + 单测 | 1d |
| 6 | 回归（后端/前端/Playwright 全量）+ 发布三步 + 生产验证 | 0.5~1d |

## 13. 实施记录（2026-11-28，4 子代理评审通过后的已知缺口）

- 已补：后端多会话交错不串台 spec、稳态跳过 legacy 组装 spec（评审 P1-1）、畸形日志限频聚合（P1-2）、store started 清 meta 缓存（P2-1）。
- 已知测试缺口（记后续任务，非阻塞）：「限速前 pageUrl 已更新」断言、BrowserLiveView drawFrame 双形态 canvas 测试（仓库本无 canvas 测试基建）、useStreamWS 的 binary 分流与 auth `binaryFrames` 声明、sidecar runner 侧协商/分流逻辑（host.mjs 闭包不可直载，需先抽模块）。
- sidecar sink 分流逻辑写在 host.mjs 闭包内，靠 hub 测试（SSE 消费侧）+ 后端 spec（binary 消费侧）+ 手工验收兜底「新 sidecar→旧后端」自动降级。
