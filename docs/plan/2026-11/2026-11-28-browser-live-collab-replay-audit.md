# 浏览器直播 / 协作操作 / 回放 —— 整体质量审计（2026-11-28）

- **基线代码**：`02dc391e`（含当日全部已发布修复）
- **审计方式**：4 个子代理并行分片（sidecar 采集端 / 后端转发与回放读取 / 前端观看·协作·回放 UI / Electron 主进程与安卓跨端）+ 人工逐条抽查核验（P0 与全部 P1 均经代码复核或模拟复现确认，非子代理孤证）
- **结论速览**：共 **41 个问题**（P0×1、P1×6、P2×34），另附测试覆盖缺口与「已核验无问题」清单。功能链路（录制→落盘→读取 API→列表/播放）在修掉 11-28 的 TDZ 后是通的，但采集端状态机、输入链路时序、跨端生命周期各有硬伤，其中一条 P0 为 11-28 焦点单流修复自身引入。

---

## 一、近期已修复问题（审计基线，勿重复排查）

| 提交 | 内容 |
|---|---|
| `02dc391e` | 回放列表恒空（immediate watch TDZ，V202 首发即坏） |
| `198f1b5a` | 多页混流闪切：焦点单流 + 1.5s 迟滞 + 会话 3 帧去抖（**引入问题 1**） |
| `947a0125` | 直播结束后状态残留三处（absent 校准 / chip 置灰 / 进行中徽标） |
| `c1b3285a`、`f94cfe6c` | 协作输入、画中画手动化、触控、画质三档 |

---

## 二、问题总览

| # | 级 | 域 | 一句话 |
|---|---|---|---|
| 1 | P0 | sidecar | 焦点切换在帧守卫里旁路完成但不 resync screencast → 双断流，画面永久冻结 |
| 2 | P1 | 后端/安全 | shell JWT 不绑定会话，任一 shell env 泄漏的 MAO_TOKEN 可劫持另一会话的协作输入流 |
| 3 | P1 | 后端 | 协作输入批间无连接级串行化，冷属主缓存时 keyDown/keyUp 可倒序转发 → 远端卡键 |
| 4 | P1 | 前端 | 「退出回放」回直播态黑屏（drawFrame 去重吞掉补画） |
| 5 | P1 | 前端 | 协作拖拽中窗口失焦不补 mouseReleased → 远端按压卡死 |
| 6 | P1 | 前端/隐私 | 登出/换号不清 browserLive store，上一用户定格帧跨账号残留 |
| 7 | P1 | Electron | LOCAL SSE 重连预算耗尽后永不复位，第二场直播一次首连失败即静默失联 |
| 8-16 | P2 | sidecar | fs.watch 失效（import 遗漏）、换端口重启孤儿化、CLOUD consumer 计数泄漏、LOCAL 新消费者不补 started、2h 退出不广播终态、CDP 回执死代码、recorder 截断后白跑、SSE 无背压、无进程级崩溃护栏 |
| 17-26 | P2 | 前端 | 回放加载失败渲染成「暂无」、IME 合成中 Esc 误退协作、时间轴拖拽不暂停/请求风暴/全量重渲、列表不随直播结束刷新、打开场次失败静默、availability 探测竞态、unsupported 不退协作、base64 双份 GC 压力 |
| 27-35 | P2 | Electron/安卓 | shell 工具每次执行拆健康 SSE、PiP 隐藏仍每帧 IPC、双击放大路由丢失、hub sessions 无界增长、退出 /stop 漏网窗口、安卓前台探测一次性、PiP 停止按钮误触面与 preload 全量暴露、安卓 CONNECTING 卡死 30s+、unsupported 刷新丢失 |
| 36-41 | P2 | 后端 | runner 鉴权窗口误杀、refresh 不回写缓存 + 无界扫描、回放 IO 全同步阻塞事件循环、DB 抖动缓存成负属主 60s、per-user 限速桶无界增长、TTL 清理活跃判定漏 IM 通道 |

---

## 三、P0（功能性破坏）

### 问题 1：焦点切换在帧守卫中旁路完成，无 screencast resync → 直播画面永久冻结

- **位置**：`skills/bundled/browser-use/scripts/browser-live-host.mjs:221`（帧守卫调用 `focus.current()`）；`:334-338` 与调用点 `:190/200/208/290`（`syncAllScreencasts` 仅由 attach / URL 变化 / detach / kill / consumer 变化触发，screencastFrame 分支内无任何 sync）；`browser-live-focus.mjs:36-42`（迟滞过期后「任一次 current() 调用即完成切换」）
- **现象与复现**：A 页直播中，在上次切换后 1.5s 内新开/导航 B 页——`mark(B)+sync` 被迟滞挡下保持 A；1.5s 窗口过后 A 的下一帧到达，帧守卫里的 `focus.current()` **完成切换**（current=B）并把该帧丢弃；此后 A 的 cast 仍开但帧全被守卫丢弃、B 的 cast 从未 start，**双断流**：画面定格，协作输入仍路由到 `lastActiveFrame=A`，出现「画面冻结但点击打在活页上」的错位。直到下一次 attach/detach/URL 变化/consumer 变化才自愈——若 Agent 开页后只滚动/输入不导航，冻结无限期持续。
- **根因**：`elect()` 是有副作用的选举（切换可在任意 current() 调用点完成），而 host 只在活动信号路径上补 sync；帧守卫是另一个高频 current() 调用点（实际上因 A 页 4-10fps 出帧，迟滞过期后的切换几乎总是发生在这里），切换在此完成后没有伴随 resync。为 `198f1b5a` 引入。
- **修复建议**：帧守卫改用纯比较——把当前焦点 key 缓存在 host 层（`let currentFocusKey`），守卫只比对不选举；或守卫检测到 `focus.current()` 结果与调用前不一致时调用 `syncAllScreencasts()` 补齐升降级。配套在 focus 宿主不变量测试中编码「切换完成必须伴随 resync」。
- **工作量**：小（~10 行 + 测试）

---

## 四、P1（明显缺陷 / 安全）

### 问题 2：shell JWT 不绑定会话，协作输入通道可被跨会话劫持（安全）

- **位置**：`backend-ts/src/crypto/jwt.service.ts:32-50`（shell token claims 仅 `{username, type:'shell'}` + `sub=userId`，无 sessionId / 用途声明）；`backend-ts/src/session/ws/streaming-ws-handler.ts:838-862`（handleRunnerAuth 只验 shell 类型 + 会话属主 + CLOUD，属主即「同 userId 的任意会话」）；`backend-ts/src/harness/terminal/terminal-manager.ts:519`（MAO_TOKEN 注入每个云端 shell 的 env）
- **现象与复现**：用户会话 A 在跑 shell、会话 B 在浏览器直播并协作输入。A 中任何被执行的命令（含被提示词注入驱动的）读走 env 里的 MAO_TOKEN，以 `runner_auth + sessionId=B` 接入 WS：真 runner 被踢（`Replaced by new runner`），此后用户在 B 画面敲的所有 `browser_live_input`（keyDown/char/insertText，可能含密码）转发到攻击者连接；攻击者还能注入伪造 `browser_live_started/browser_frame` 画面。真 sidecar 2s 后重连反向踢掉攻击者形成拉锯，但每个攻击者持槽窗口内的输入批均被截获。
- **根因**：runner_auth 的授权语义是「该用户任意 shell token 可绑定该用户任意 CLOUD 会话」，token 缺会话/用途绑定，而 shell token 本就大面积暴露给不可信命令执行面。
- **修复建议**：签发时嵌入用途与会话声明（如 `scope:'browser-live'` + `sid`），runner_auth 校验 sid 一致；或 sidecar 启动时由 harness 生成一次性短效 runner 票据；至少应校验「该会话当前确有浏览器工具在执行」再接受绑定。
- **工作量**：中（跨 harness/WS/契约三处）

### 问题 3：browser_live_input 批间无连接级串行化，冷属主缓存时事件倒序 → 远端卡键

- **位置**：`backend-ts/src/session/ws/attach-websocket.ts:44-48`（`socket.on('message', ... void handleTextMessage(...))` 不 await，注释宣称的「handler 内部按连接串行」仅覆盖首帧 auth）；`streaming-ws-handler.ts:938-952`（handleBrowserLiveInput 的 `await isBrowserLiveOwner` 是链上第一个挂起点）；`:974-995`（属主缓存未命中 → 并发 DB 查询；`:565` runner 断开清缓存）
- **现象与复现**：runner WS 闪断重连后缓存被清，客户端紧连发两批：批1 `keyDown(a)`、批2 `keyUp(a)`。批1 在查库处挂起后批2 同步推进到同一挂起点，连接池内两条查询完成顺序无保证——批2 先回来则 keyUp 先转发，远端按压永不释放；点击坐标同理可互换。
- **根因**：入站帧不 await，handler 只对 auth 帧排队；输入语义要求严格保序（sidecar 注入与限速都按到达序），属主校验的异步查库打断了保序。现有 spec 全为单帧顺序调用，无并发顺序用例。
- **修复建议**：每连接维护入站串行链（`p = p.then(() => processTextMessage(...))`），或至少对 `browser_live_input` 按连接 FIFO；属主缓存未命中用 in-flight promise 去重（同 key 并发查询合并），既保序又省打库。
- **工作量**：小-中

### 问题 4：「退出回放」返回直播态画面黑屏（结束后路径必现）

- **位置**：`desktop/src/components/browser/BrowserLiveView.vue:243-244`（drawFrame 首行 `if (!frame || frame === lastDrawnFrame || !canvasRef.value) return`）、`:278-286`（exitReplay 用 nextTick 补画）、`:77-82`（canvas 随 v-if 销毁重建）
- **现象**：直播结束后进回放 → 退出回放 → canvas 重挂但纯黑（ended banner 照常浮在黑屏上）。直播仍在推流时退出正常（新帧触发重画），唯独「结束后」这条主路径必现。
- **根因**：进回放前画的正是定格帧，`lastDrawnFrame` 从不重置，补画被自身去重短路；watch 源只在 frame 变化时触发，结束后永不再来帧。
- **建议**：补画前 `lastDrawnFrame = null`（或 drawFrame 加 force 参数 / 把「canvas 元素身份」纳入去重）；补「结束后进回放再退出」挂载级回归测试。
- **工作量**：小

### 问题 5：协作拖拽中窗口失焦不补 mouseReleased → 远端鼠标按压卡死

- **位置**：`desktop/src/components/browser/BrowserLiveView.vue:662-666`（onOverlayBlur 只补触摸/键盘）；`desktop/src/utils/browserLiveInput.ts:187/272-284`（pressedKeys 仅键盘、releaseAll 无鼠标版）
- **现象**：协作中按住左键拖拽 → 不松手 Cmd+Tab 切走 → pointerup 落在别的窗口、本层收不到（pointer capture 在窗口失焦时失效）→ 远端 Chrome 持续按住拖拽（自动选择/滚动），切回后继续，直到用户再点一次。
- **根因**：代码已把「停止转发全路径防远端卡键」当纪律（键盘有登记补 keyUp、触摸有全量 touchEnd），唯独鼠标按压态无跟踪、失焦路径无补发。
- **建议**：sender 增加鼠标按压登记（mousePressed 记 button+位置），blur/visibilityChange/exitCollab 与 releaseAllKeys 同址补发 `mouseReleased`；补「blur 全释放」用例。
- **工作量**：小

### 问题 6：登出/换号不清 browserLive store，上一用户直播帧跨账号残留（隐私）

- **位置**：`desktop/src/stores/browserLive.ts:64-78`（sessions/activeSessionId/replayAvailability 等跨登录存留）；`desktop/src/stores/auth.ts:63-87`（clearLocalSession 清了 session/draft/centerTabs/sideTasks 等一整串，唯独漏 browserLive）
- **现象**：公用设备上用户 A 直播中断线或登出 → 用户 B 登录 → chip 因残留 `hasAnyLive` 显示绿点闪烁；点开直播 Tab 画布渲染的是用户 A 的浏览器截图（渲染不依赖订阅）。replayAvailability 缓存同样跨用户，sessionId 碰撞时 chip 误报。
- **建议**：clearLocalSession 对 browserLive 整体复位（或 store 提供 reset()），补换号残留回归测试。
- **工作量**：小

### 问题 7：LOCAL SSE 重连预算耗尽后永不复位——第二场直播只剩一次连接机会

- **位置**：`desktop/electron/browserLive.cjs:254-261`（超限置 `live=null` 且不通知 renderer）、`:227`（reconnectTries 唯一重置点 = SSE 200）、`:281-296`（attachLocalSession「新一轮」路径只重置 stoppedReason/pollTries，漏 reconnectTries）
- **现象**：第一场直播断流 ≥60s 耗尽预算（画面冻结、renderer 不知情）→ Agent 开第二场 → attach 找到新端口但 reconnectTries 仍为 31：首连只要失败一次（live.json 落盘与端口可连之间的毫秒级竞态）立即再超限，本场彻底失联，直播 Tab 停在「等待 Agent 打开浏览器…」。
- **建议**：新一轮路径补 `state.reconnectTries = 0`；超限分支广播 `browser_live_stopped`（reason 如 `reconnect_exhausted`）或 absent 校准帧让 renderer 收敛 isLive。
- **工作量**：小

---

## 五、P2（缺陷 / 优化，按域分组）

### 采集端 sidecar（`skills/bundled/browser-use/scripts/`）

**问题 8：`watch` 未从 node:fs 导入，fs.watch 从未生效**。`browser-live-host.mjs:18` import 列表无 `watch`，`:277-279` `watch(CDP_DIR,...)` 抛 ReferenceError 恰被 catch 吞掉——注释「fs.watch 不可用时依赖轮询」实际是永远纯 2s 轮询，低延迟文件监听从未存在。修复：补 import，catch 收窄为 ENOSYS/EINVAL 类。附带影响：崩溃恢复 `no_live_browser` 与 2s 轮询纯拼相位。

**问题 9：端口文件「内容变更」不处理，换端口重启的浏览器被无视甚至误删端口文件**。`:264` 条目存活即跳过且从不比对文件端口与 `entry.port`；死探针 `:303` 只探旧端口；`killBrowserEntry` `:292` 与 doStop `:616-619` 无条件删端口文件。Chrome 崩溃后 wrapper 换新端口拉新浏览器 → sidecar 视而不见 → 死探针失败后把新端口文件删掉并 emitStopped → 新浏览器成为无直播孤儿（同 profile 可能撞锁）。修复：scanPortFiles 比对端口不一致且旧端口探活失败时重建连接；删文件前校验内容归属。

**问题 10：CLOUD consumer 计数只增不减**。`:568-569` 'connected' 每次 addConsumer，`:585-594` onclose 只 `sinks.clear()` 不减（removeConsumer 唯一调用点 `:522` 是 SSE 的）。重连 3 次计数漂到 4；断线窗口内 cast 不停照产帧照落盘，与 LOCAL「断开即停采」口径不一致。修复：onclose 成对 removeConsumer。

**问题 11：LOCAL 新 SSE 消费者不补发 started**。`:427-433` 闩锁只在首帧发一次；桌面崩溃/重启（sidecar detached 存活）后重连 SSE 只收帧不收 started → hub/renderer isLive 恒 false，直播 Tab 进不了直播态。CLOUD 在重连 'connected' 已复位闩锁（`:567`），LOCAL 无对等处理。修复：/live 新连接若是首个本地消费者则复位 startedEmitted。

**问题 12：2h 硬上限退出不广播 browser_live_stopped**。`:629` `exitSoon(0,'timeout_2h')` 只 log+exit 不 emitStopped（对比 `:95` exitNow 会先发）。LOCAL 客户端 isLive 卡真、画面定格无终态信号（hub 重连 30 次后静默放弃）。修复：改走 exitNow 或先 emitStopped。

**问题 13：CDP 命令响应/错误全部静默丢弃**。`:149` pending Map 从未被 cdpCall（`:121-125` fire-and-forget）填充，`:153-159` 响应分支是死代码——startScreencast 失败时 `page.castOn` 已置 true，账面推流实际无帧零日志。修复：cdpCall 登记 id+method，命中 error 记方法名级日志（不涉内容，合 D7）；或删死代码。

**问题 14：recorder 截断停录后仍持 consumer 槽**。`:404-407` 启动时 addConsumer 一次永不释放；录满 maxBytes 截断后零观众仍按 4-10fps 编码 JPEG 到 2h。修复：recorder 回调通知 host 释放槽，或 consumers 改实时求值。

**问题 15：LOCAL SSE 写出无背压**。`:511-513` `res.write` 返回值被忽略——消费端（Electron 主进程）事件循环阻塞时 sidecar 内存无界增长（4-10fps × 最大 512KB/帧，分钟级数百 MB）。修复：write 返回 false 后丢帧（直播语义允许）或超阈值断开。

**问题 16：connectBrowser 的 `new WebSocket` 无 try/catch、全进程无 uncaughtException 护栏**。`:147`（对比 CLOUD 路径 `:551-556` 有防御）；一条畸形 CDP URL 即静默崩溃，host.log 只有启动行无死因。修复：补 try/catch + 进程级兜底（log 后 exitSoon）。

### 前端（desktop/src）

**问题 17：回放列表加载失败渲染成「暂无历史回放」**。`BrowserLiveReplay.vue:129/140-142` 的 `listFailed` 只用于抑制 autoOpenMissed，模板 `:10-14` 无失败分支——网络失败/500 显示「管理员开启录制…」引导，误导用户去开一个已开着的开关。修复：加 listFailed 分支 + 重试按钮；顺带 loadList 无请求序号守卫（设置页 loadSeq 同仓两种口径），一并补。

**问题 18：IME 合成中按 Esc 误退出协作**。`BrowserLiveView.vue:620-622`——Escape 分支排在 `composing/isComposing` 检查之前，拼音用户想清空候选串却退出整个协作模式。修复：composing 检查前移。

**问题 19：时间轴拖拽不暂停播放**。`BrowserLiveReplay.vue:333-338`（pointerdown 无 pause）+ `:299-315`（tick 持续推进）——按住不放播放头漂走。修复：pointerdown 记 wasPlaying 并 pause，pointerup 恢复。

**问题 20：直播结束不刷新 Tab 回放列表**。`:199-206` watch 只依赖 [sessionId, provider]——「进行中」徽标在直播结束后直接翻成「未正常结束」（endedAt 还是拉取时的 null），新结算场次不出现。修复：列表态 watch 当前会话 isLive 由 true→false 时重拉。

**问题 21：打开场次失败完全静默**。`:17` 行点击 → `:373-387` open 失败 return false 无任何反馈（无 loading/toast/行内错误）。修复：ElMessage 或行内 hint + 重试。

**问题 22：时间轴密度带全量渲染 + 每帧推进全组件重渲**。`:47-57`（v-for 全部 bars、fill 内联读 currentIdx）+ `:322`——30 分钟场次 ~1-2 万帧，播放时 ~8 次/s 触发 O(N) 重渲。修复：高亮改独立播放头游标元素，bar fill 摘除 currentIdx 依赖；密度带按像素桶聚合。

**问题 23：时间轴拖拽引发帧请求风暴**。`:340-343`（pointermove 每次 seek→drawAt）+ `:263-267`（每次 ±1/±2 预取）+ `:216-233`（in-flight 去重但不取消）——扫过 200 位置 = 数百个整帧 JPEG 请求，慢网下真正要播的帧被拖死，缓存（上限 50）被中段帧挤出。修复：拖拽中只记目标索引不发 drawAt，pointerup 才拉；预取只朝播放方向；frame 支持 AbortSignal。

**问题 24：ensureReplayAvailability 在途探测回写覆盖 invalidate 过期标记**。`stores/browserLive.ts:296-302`——停止事件与在途探测竞态时 `checkedAt: Date.now()` 把 0 覆盖，chip 最长 30s 显示旧状态。修复：回写前检查被 invalidate 过则丢弃结果（或只更新 available 保留 checkedAt=0）。

**问题 25：协作中收到 unsupported 只禁用入口不退出协作**。`BrowserLiveView.vue:23/678-681`（失效 watch 依赖不含 inputUnsupported）——旧 sidecar 下 overlay 仍在捕获输入、全部被吞，只有 Esc 能逃。修复：watch 加依赖，置位即 exitCollab()。

**问题 26：直播每帧两份 base64 大字符串 + new Image 的稳态 GC 压力**。`BrowserLiveView.vue:246-259`——10fps 大帧时每秒 ~4MB 垃圾 ×（Tab + PiP）双 renderer。中期方案：帧通道改 ArrayBuffer → `createImageBitmap` 直绘（LOCAL 回放的 bytesToBase64 同样受益）。

### Electron 主进程 / 安卓

**问题 27：每次 shell 工具执行都无条件拆毁健康 SSE 重建**。`browserLive.cjs:282`（`state.live` 非空即 startSse → `:212-214` 先 stopSse）——browser-use 每步跑 shell wrapper，每步一次帧间隙；间隙内 sidecar 发出的 stopped 事件会丢（假 sidecar 测试证实事件只广播当前订阅者）→ isLive 卡 true。修复：`state.sseReq` 在途时直接 return。

**问题 28：PiP 隐藏后仍每帧 IPC + JPEG 解码照跑**。`browserLive.cjs:92`（broadcast 无条件 pip.send）、`pipWindow.cjs:123-127`（只查 isDestroyed 不查可见性）、`BrowserLiveView.vue:243-260`（无可见性守卫）——隐藏画中画后 4-10fps 空烧 CPU。修复：`pip.isShowing()` 门控或 renderer 按 visibilityState 短路。

**问题 29：PiP 双击放大在非任务路由下入口丢失**。`browserLive.cjs:613-616`（先 hide 再通知）+ `TaskView.vue:799/1818`（监听随路由共存亡，Layout 无 keep-alive）——在 /settings 双击放大：PiP 消失、Tab 没开、直播「看似没了」。修复：监听上移 App.vue 层（持 router push 后开 Tab），或 Tab 打开成功再收窗。

**问题 30：hub sessions 状态无生命周期管理**。`browserLive.cjs:49-76`（stateOf 惰性建、永不删，snapshot 全量序列化）+ `useStreamWS.ts:1691-1700`（CLOUD 每会话每条事件都 relay 建条目）——长驻进程跨多会话后 IPC payload 随会话数线性膨胀。修复：stopped 后延迟回收 / 保留最近 K 个；snapshot 只下发活跃会话。

**问题 31：退出时 /stop 补发按 isLive 过滤留漏网窗口**。`browserLive.cjs:654-676`——「live.json 已落盘、SSE 未连上」或问题 7 的耗尽态（live=null 但 sidecar 活着）时 isLive=false，/stop 被跳过 → 孤儿 sidecar 等到 2h。修复：shutdown 对 local 会话统一重读 live.json，文件在即补发。

**问题 32：安卓回前台冻结自愈探测是一次性的**。`MainActivity.java:253-257`（progress<100 直接 return 不重排）+ `:238-246`（onStart 只排一次）——弱网整页 reload 期间回前台恰逢 progress<100，本轮前台再无探测；真冻结要再切一次前后台。修复：progress<100 时 postDelayed 重排（带 probing 守卫）。

**问题 33：PiP「只读窗」设计与实际能力不一致**。`BrowserLiveView.vue:31`（停止按钮无 variant 门控，PiP 小窗同样可点——384×252 头部 34px 高里的破坏性按钮）；`preload.cjs:210-240`（PiP/server-picker 与主窗共用同一 preload，暴露全量 stop/input/relay）；`browserLive.cjs:544-547`（relayRendererEvent 无事件类型白名单——注入脚本可伪造 started{control:true}）。修复：停止按钮加 tab 门控；relay 加白名单；PiP preload 裁剪只读子集。

**问题 34：安卓后台冻结后 WS 卡 CONNECTING 半开，回前台不刷新静默冻结 30s+**。`useForegroundRecovery.ts:38`（CONNECTING 视为健康不刷新）+ `useStreamWS.ts:554-560`（心跳 30s 判死）+ 提示缺失（帧龄提示仅协作态 `:109/691-703`）。修复：记录进入 CONNECTING 时刻，回前台超 10s 也走刷新；非协作观看在 isLive 且无新帧 >2s 时也提示。

**问题 35：LOCAL 协作 unsupported 标记不随快照恢复**。`stores/browserLive.ts:73/175-185`（renderer 内存态，快照不含）——刷新后按钮恢复可点，再点一次才再弹一次同样的警告。修复：hub state 增 inputUnsupported 字段随 snapshot 下发。

### 后端（backend-ts/src）

**问题 36：runner_auth 异步校验窗口内到达的直播帧被误杀**。`streaming-ws-handler.ts:716-728`（userId==null 且无 binding 时非 auth 帧直接 closeConnection）+ `:845-866`（binding 在异步回调末尾才落表）——随仓库发布的 sidecar 等回执规避了此窗口，但协议无保护（用户连接同问题已修 authInFlight 排队 `:471-472`，runner 路径未同步）。修复：runner 握手也进 in-flight 排队。

**问题 37：refresh=1 绕过缓存但不回写 + owner 候选无上限 + 路由无频控**。`browser-replay-catalog.service.ts:121-137`（refresh 既不读也不写缓存——「刷新」对缓存零影响，翻页回来仍吃旧结果）、`:182-192`（owner 候选无上限，admin 侧有 5000 上限）、路由无频控——认证用户可 `refresh=1&page=1..k` 无界全量磁盘扫描（每会话一次 readdir + ≤2000 manifest 读）。修复：refresh 也 cacheSet；owner 候选加时间窗预过滤；refresh 加每用户频控。

**问题 38：回放读取 API 全同步文件 IO 阻塞事件循环**。`browser-replay.service.ts:1/52/97-98/107/117`（readdirSync/statSync/readFileSync；timeline 整个 ndjson 读成单字符串再 split）——逐帧播放 × 多用户并发时放大 9080 全部 API/WS 尾延迟；同域 catalog 刻意用了 fs/promises + 32 并发上限，service 是另一套口径。修复：统一改 fs/promises，timeline 流式逐行，帧读取走流。

**问题 39：属主缓存把 DB 瞬时异常缓存成「非属主」**。`streaming-ws-handler.ts:983-994`（`catch { session = null }` → 负结果写入 60s TTL）——DB 抖动几秒内正当用户输入被静默黑洞一分钟（无任何提示，R3 纪律）。修复：catch 不缓存直接 return false 下一批重试。

**问题 40：browserInputOwnerLookupLimiter per-user 桶永不清理**。`:409/982`（每个 distinct userId 建桶）+ `:558-565`（断开清理只覆盖 per-session 桶）——systemd 常驻下与用户基数成正比只增不减。修复：加容量上限/LRU（复用属主缓存 1024 整清口径）。

**问题 41：回放 TTL 清理的活跃判定漏 IM 通道执行**。`app-lifecycle.ts:135-144`（用 hasExecutionClaim）vs handler 已提供 `hasCrossChannelBusy`（`:492-502`）——飞书/钉钉/微信通道驱动的直播录制窗口内目录 mtime 老 于 TTL 会被误删正在录制的场（回放残缺）。崩溃恢复窗口同理。修复：装配改用 hasCrossChannelBusy 或谓词含「存在已绑定 runner」。

---

## 六、测试覆盖缺口（多个问题的共同温床）

- **`browser-live-host.mjs`（633 行粘合层）完全没有测试文件**：问题 1/8/9/12/15/16 全落在这层——纯模块抽取策略把交互时序留成盲区。
- **focus 宿主不变量未编码**：`browser-live-focus.test.mjs` 只测纯选举语义，「切换完成必须伴随 screencast resync」无测试可拦（问题 1 因此逃过）。
- **BrowserLiveView.vue 零组件级测试**：协作 overlay 的 DOM 事件接线（blur 补发、Esc/IME 顺序、失效清理）只靠纯函数单测兜底——问题 5/18/25 恰好都在接线层。
- **BrowserLiveReplay 仅 1 个 TDZ mount 测试**：tick 推进、拖拽/暂停、frameCache 淘汰、listFailed/open 失败分支均无覆盖。
- **WS handler 无并发顺序用例**：spec 全为单帧顺序调用（问题 3 因此逃过）；无「登出复位」「availability 与 invalidate 竞态」用例。

---

## 七、已核验无问题项（防重复排查）

- 回放帧 token 不进 URL（CLOUD 全走 Authorization header；LOCAL `/live?token=` 仅 127.0.0.1 直连属设计内）。
- 路径穿越：liveId `^L\d+$` 白名单 + containment 双断言（service 40-45、hub 380-386）。
- 审计豁免形状唯一对应 frames 路由，无法借道豁免其它端点。
- 下行帧无乱序面（runner 帧处理全同步 + registry 队列 FIFO）；renderer 双份消费去重（CLOUD 只 relay 不自吃、PiP 不建 WS）成立。
- seq 重置 / live.json 换端口重连（hub 侧）/ host 模式录制 env 注入三处近期修复验证干净。
- 会话删除级联（runtimeSessionCleanup 全发言者目录 rmSync 含 .mao-browser）无问题。
- PiP 可拖拽可调尺寸（drag region + bounds 校验回默认位）；before-quit 与 PiP close 时序无卡死路径。
- LOCAL 回放跨端提示文案清楚（设置页 alert + Tab 占位 + 非过滤）。

---

## 八、修复优先级建议

**第一批（P0 + P1，均为小-中改动）**：
1. 问题 1（焦点 resync，~10 行）——当前线上焦点切换后存在永久冻结窗口，**优先级最高**
2. 问题 4/5/6（前端三个小修，合计半天）
3. 问题 7（Electron 重连预算，一行 + 广播）
4. 问题 3（输入保序串行链）
5. 问题 2（shell token 会话绑定，跨三处、约一天）

**第二批（高频体验 P2）**：17/18/20/21/25/27/35（回放失败态与刷新、IME Esc、unsupported 退出、SSE 拆建、降级持久化）

**第三批（性能/资源）**：22/23/26/28/30/38（渲染 O(N)、请求风暴、base64、PiP 空烧、hub 膨胀、同步 IO）

**第四批（边角加固 + 补测试盲区）**：其余 P2 + 第六节测试缺口（host 层时序测试优先，它是本审计近半问题的逃逸通道）
