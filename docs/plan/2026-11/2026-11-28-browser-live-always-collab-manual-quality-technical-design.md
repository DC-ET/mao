# 浏览器直播：常开协作 + 用户手动画质/帧率 技术方案（定稿）

- 日期：2026-11-28
- 状态：已实施（2026-11-28）。四项拍板见 §2；实施与方案的偏差均为收敛（§9）
- 一句话：删除直播 Tab 的「协作操作」显式开关——满足能力条件即常开输入协作（PiP / 回放保持只读）；删除帧龄自适应 QualityReporter 与输入定向提帧 / boost 限速三层自动逻辑——画质（流畅/标清/高清）与帧率（4/8/12fps）改为直播 Tab 内用户手动两旋钮，设备级持久化，旧 sidecar / 旧壳 / 旧后端四象限全兼容。
- 关联：
  - `2026-11-27-browser-live-collab-input-technical-design.md`（交互层 / 坐标映射 / IME / 键表——本方案整体沿用，只改生命周期与开关）
  - `2026-11-28-browser-live-frame-binary-technical-design.md`（帧二进制通道——不动）
  - `2026-11-28-browser-live-on-demand-streaming-technical-design.md`（观看意图 / 挂起——不动；挂起期切档安全已核实）

## 1. 背景

2026-11-27 协作方案把输入协作定为显式开关（决策记录：开关不记住状态，理由「粘滞开启容易忘了自己在操作」）。产品定案反转该决策：直播 Tab 对用户就是一个真实浏览器——Agent 与用户都能看到且都能操作，无需先声明意图。画质侧，自适应三层（客户端 QualityReporter 帧龄升降档、sidecar 输入定向提帧 activeIntervalMs、后端 boost 帧限速放宽 (6,12)→(12,24)）对用户不可见也不可控；改为用户按自身网速手动决定两个参数。

## 2. 决策记录（2026-11-28 用户拍板）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 自适应去留 | **彻底移除**，只留手动档；默认标清 + 8fps（弱网用户自行降档） |
| 2 | 输入活跃提帧 | **严格锁定所选帧率**——操作期不提帧（sidecar activeIntervalMs / 后端 boost 整体删除） |
| 3 | Esc 语义 | **转发给远端**（真浏览器语义）；本地键盘通过焦点自然归还（点画布=远端键盘，点聊天框=本地键盘），不再有「退出协作」逃逸口 |
| 4 | 锁定输入按钮 | **不加**——纯真实浏览器语义；误触风险由 ghost cursor + 「Agent 执行中」徽标提示兜底 |

已接受的行为变化：默认带宽从 L0（720p/4fps）变为标清（960×540/8fps，量级相当）；Esc 不再是本地逃逸键；低帧率档操作延迟感明显。

## 3. 档位定义

| 旋钮 | 档位 | 参数 | 默认 |
|---|---|---|---|
| 画质 | 流畅 / 标清 / 高清 | 640×360 q30 / 960×540 q45 / 1280×720 q60 | 标清 |
| 帧率 | 4 / 8 / 12 fps | intervalMs 250 / 125 / 83 | 8 |

- 画质档索引与 legacy level 表同源（高清→0 / 标清→1 / 流畅→2），`QUALITY_LEVELS` 保留作参数源；
- legacy `{level}` 单形态的帧率 = 该档 `legacyIntervalMs`（旧 sidecar / 旧客户端的线上形态，行为与今天完全一致）。

## 4. 协议（contracts ws.ts）

- 新增 `BrowserFpsLevel = 4|8|12`、`BrowserQualityControl { level?; quality?; fps? }`（双形态互斥，都不合法整包丢）；
- `WsBrowserLiveQualityFrame` / `WsRunnerQualityFrame` data 改为 `BrowserQualityControl`（后端只做形状门禁，data 原样转发，档位语义归 sidecar 单一事实源）；
- `BrowserLiveStartedData` 加 `manualQuality?: boolean`（能力声明，与 control 同范式 D6）：sidecar → 后端透传（存储 + `{...live}` 重放自动带出）→ hub 快照回填 → store。

## 5. 分端改动

### 5.1 sidecar（`skills/bundled/browser-use/scripts/`）

- `browser-live-input.mjs`：新增 `resolveQualityParams(payload)` 双形态解析（新 `{quality,fps}` 优先，intervalMs=1000/fps；legacy `{level}` 用 legacyIntervalMs；非法 null）；`validQualityLevel` / `frameIntervalFor` / `INPUT_BOOST_WINDOW_MS` / `activeIntervalMs` / `page.lastInputAt` 全删。
- `browser-live-host.mjs`：`qualityLevel` → `qualityParams`（分解后参数，挂起→恢复沿用同一状态）；`syncScreencast` / `applyQuality` 重发 startScreencast 用参数直读；emitFrame 节流 `intervalMs` 恒定；started.data 加 `manualQuality: true`。

### 5.2 后端（`streaming-ws-handler.ts`）

- `handleBrowserLiveQuality`：`parseBrowserQualityControl` 双形状门禁（与 sidecar 同矩阵）→ 属主 → 限速 (1,5) → data 原样转发。
- **帧限速重构**：删 boost（`browserFrameRateLimiterBoost` / `browserInputActiveAt` / `BROWSER_INPUT_BOOST_WINDOW_MS`）；新增 per-session 桶 `browserFrameRateLimiters: Map<sessionId, WsRateLimiter>`，quality 携带 fps 时按 **(fps+4, fps×2+4)** 配置（4→(8,12)，8→(12,20)，12→(16,28)）；legacy `{level}` 删自定义桶回默认 (6,12)。清理：runner 断开（既有清理处）+ stopped 分支双保险；新一场由客户端重报恢复。
- started 存储 `manualQuality: data.manualQuality === true`。

### 5.3 Electron（`desktop/electron/`）

- 新 IPC `browser-live-quality-control`：**透传整个 control 对象**（不做 level 抽取）；LOCAL `postQuality(body)` body 即 control；CLOUD 走新 relay 通道 `browser-live-quality-control-relay`（载荷 `{sessionId, data}`）。
- **legacy 通道保持原形**：`browser-live-quality`（载荷恒 `{level}`）与 `browser-live-quality-relay`（载荷恒 `{sessionId, level}`）不动——「旧 renderer + 新壳」的线上形态，改形会把旧 renderer 的 relay 处理（读 payload.level）扭断。
- hub 状态：`manualQuality` 随 started（非 replay 定值 / replay 显式校准，P2-1 同语义）入 state 与快照。
- `setCollabKeys` IPC 名称不改（语义已是焦点驱动；preload/hub 与 renderer 分开发布，改名会断「新 renderer + 旧壳」）。

### 5.4 前端（`desktop/src/`，三端共用）

- **BrowserLiveView.vue 常开协作**：
  - 删协作按钮 / toggleCollab / collabActive / collabTooltip；新 computed `inputOverlayActive`（tab + live + isLive + startedControl + 未降级 + `!tabDeactivated`），overlay / ghost cursor / 涟漪 / 软键盘 v-if 全部跟随；
  - `enterCollab` / `exitCollab` → `setupInputSender` / `teardownInputSender`，由 `watch(inputOverlayActive)` 驱动（直播结束 / 切回放 / 降级 / KeepAlive 停用全部收敛到条件翻转）；会话切换显式重建（sender 绑定创建时 sid，评审 P1-1 同语义）；onBeforeUnmount 显式 teardown；
  - **Esc 删退出分支**（IME 守卫保留），`VK_BY_CODE.Escape=0x1b` 既有，走 translateKeyEvent 正常转发；
  - **overlay 不再 autofocus**：常开下抢焦点会劫持聊天输入；键盘模式=焦点，onOverlayPointerDown 既有 focus 承担；
  - frameStale 统一 1500ms（4fps 正常间隔 250ms 远低于阈值，只有真断流触发）；staleTimer 只剩提示职责（QualityReporter 心跳删除）；
  - 只读降级角标：直播中但交互层不可用时显示「采集端版本过旧，暂不支持操作 / 采集端升级后支持操作」（承接原按钮 tooltip 语义）。
- **显示设置弹层**（头部原协作按钮位，`aria-label="显示设置（画质与帧率）"`）：画质 / 帧率两行 el-segmented；仅 tab+live 渲染（PiP / 回放不显示）；帧率行在 `manualQuality` 能力缺失时禁用 + tooltip「采集端升级后支持帧率调节」。
- **偏好**：`src/utils/browserLiveDisplayPrefs.ts`——localStorage key `mao.browserLive.display`，`{quality:1, fps:8}` 默认，损坏逐字段回退；`qualityControlOf(prefs, manualQuality)` 按能力构造双形态载荷。应用时机：Tab 激活且在播、会话切换、started 到达（isLive 翻转）、用户改档（后端 1/s+burst5 限速容忍幂等重报）。
- **stores/browserLive.ts**：`sendQuality(control)`——Electron 走 `qualityControl` 通道，旧壳无该方法回退 `quality(control.level ?? 0)`（P0-1「按通道可用性声明能力」范式；manualQuality 须经 hub 中继，旧壳必然收不到该标记，故回退路径载荷恒为 legacy 形态）；per-session `manualQuality` 状态（started 定值 / replay 显式校准 / stopped、absent、新一场复位 / 快照回填）。
- **useStreamWS.ts**：新 relay 监听 `onQualityControlRelay`（data 整体透传 WS）；legacy `onQualityRelay` 保留；Web requester 签名改 control。
- **QualityReporter 类删除**（含测试）。

## 6. 兼容矩阵（四象限 + 壳倾斜）

| 客户端 | 后端 | sidecar | 行为 |
|---|---|---|---|
| 新 | 新 | 新 | 双旋钮全功能（目标态） |
| 新 | 新 | 旧 | started 无 manualQuality → 画质档走 `{level}`（行为=今天档位），帧率旋钮禁用 |
| 新 renderer + 旧 hub/preload | 任意 | — | qualityControl 通道缺失 → 同上回退（旧壳快照也无 manualQuality，双重收敛） |
| 旧 | 新 | 任意 | 旧 `{level}` 校验转发照旧；帧限速默认 (6,12)；旧 renderer 的 relay 形态未动 |
| 新 | 旧 | — | quality 控制帧被旧校验丢弃 → 档位不可调、不黑屏（先发后端即消解，仓库发布惯例） |

## 7. 发布组合

1. backend-ts：build + test + 部署 restart（全向后兼容，先行）。
2. skills / sidecar：随仓库分发，新会话生效；旧 sidecar 在新链路下按协商走 legacy level。
3. desktop dist：Web / 安卓 / 桌面 renderer 刷新即得（常开协作 + 设置 UI 全生效；桌面 LOCAL 的 control 通道需新壳）。
4. 桌面安装包：LOCAL 画质/帧率 control 通道改了主进程 / preload，**需重打**；未重打时 renderer 自动回退 legacy level（帧率旋钮禁用），无故障态。
5. APK：壳无变更，刷新 / OTA 即得。

## 8. 测试计划（已实施）

- contracts：类型随 backend/desktop 编译期消费；无独立单测包（该包 types-only，运行时导出已有对拍机制）。
- 后端 spec（runner）：双形态校验（合法/缺半边/越界 fps/混合丢包）、per-session 帧限速 (fps+4, fps×2+4) + legacy 回默认、**严格锁帧回归**（输入到达不再放宽）、started manualQuality 透传+重放、清理口径改名。
- sidecar node --test：resolveQualityParams 双形态/非法/混合优先级、档位表单调性、lastInputAt 删除回归、触摸/日志纪律既有回归（69/69）。
- hub node --test：control 透传（LOCAL body 原样 / CLOUD 新 relay 通道）、非法载荷丢弃、started.manualQuality 快照（21/21）。
- 前端 vitest：sendQuality 双通道+旧壳回退、manualQuality 生命周期（started/replay/stopped/新一场）、displayPrefs 读写/脏数据回退/双形态构造（2655）。
- 手工验收：CLOUD 直播 Tab 常开操作 / 焦点切换 / Esc 到远端、PiP 只读回归、档位切换即时生效、挂起恢复参数保持、旧 sidecar 帧率禁用。

## 9. 实施记录（2026-11-28）

- 全部按 §5 落地；与方案的偏差：
  - 偏好模块即 `qualityControlOf` 一并承担「能力 → 载荷形态」映射（方案里该逻辑散在视图）；
  - 组件偏好持有为响应式 `prefs`（模板 segmented 直读），存档时机=用户改档（方案口径一致）；
  - `tabDeactivated` 参与常开条件（KeepAlive 停用即收转发），比方案「显式 teardown」更收敛；
  - 顺手修复 **HEAD 既有编译错误**（787a9d02 引入）：`evaluateSuspensionForUser` 把 runnerBindings 的 key（socket id 字符串）误传给 `evaluateLiveSuspension(sessionId: number)`——main 上 `npm run build` 实际不过；按语义改为 `binding.sessionId`。
- 回归：backend build + 7227 spec、desktop `vue-tsc -b` + 2655 vitest、sidecar node --test 69/69、hub node --test 21/21。

## 10. 工作量

实际 ~2.5 人日（契约 0.25 / sidecar 0.5 / 后端 0.5 / Electron 0.25 / 前端 1 / 文档与回归 0.5，含 HEAD 编译错误修复）。
