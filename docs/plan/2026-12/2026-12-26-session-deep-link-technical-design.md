# 会话深链唤起客户端（`mao://tasks/{id}` 与「在客户端中打开」）技术方案

- 日期：2026-12-26（设计）；2026-12-26（评审修订）；2026-12-27（实施）
- 状态：已评审·修订稿，已按本方案实施（2026-12-27）；实现与伪代码的差异及验证情况见 §10，发版状态以提案台账为准
- 评审：2026-12-26 对照 `origin/main@574ecdfc` 逐条核对，依据取自本地安装的 Electron 28.3.3 / electron-builder 26.8.1 与 Capacitor 7.6.8 tag 源码。结论：需求与方案均可行；草稿有 7 处依据与代码不符、6 处会丢链接或行为分叉的缺口，已就地修正，明细见 §9
- 关联提案：[docs/proposals/2026-12/2026-12-26-session-deep-link.md](../../proposals/2026-12/2026-12-26-session-deep-link.md)
- 关联代码（行号对应 `origin/main@574ecdfc`）：
  - `desktop/electron/main.cjs`（单实例与 `second-instance` :44-58、`pipContentUrl` :156-161、`sendToRenderer` :321-325、`loadServerPicker` :945-948、`loadMainContent` :996-1014、服务器选择窗 :1110-1132、`createWindow` :1134、托盘打开会话 :1249-1264、`whenReady` :1455）
  - `desktop/electron/preload.cjs`（`onIpc` :3-7、托盘桥 :206-208）
  - `desktop/electron/mainShellHarness.cjs`（假 `app` :198-222、`loadMain` :52-85、`invoke` :347）
  - `desktop/electron/mainShell.test.cjs`（`second-instance` 用例 :24-36、`packaged` 的顾虑 :216）
  - `desktop/electron/pipWindow.cjs`（`loadURL(pipUrl())` :95）
  - `desktop/package.json`（`build`：只有 `mac` / `win` 目标，当前无 `protocols`）
  - `desktop/scripts/check-dynamic-imports.mjs`（禁止跨 chunk 动态 import entry chunk）
  - `desktop/src/types/electron.d.ts`（`RemoveListener` :273、`onTrayOpenSession` :527）
  - `desktop/src/composables/useDesktopShell.ts`（`ensureDesktopShellBridge` :21、`onTrayOpenSession` 处理 :38-48）
  - `desktop/src/composables/useStreamWS.ts:422`（桥接的懒触发点）
  - `desktop/src/utils/navigateToSession.ts`、`desktop/src/utils/sessionOpenTarget.ts`（按 id 打开会话的统一入口）
  - `desktop/src/utils/app-return.ts`、`desktop/src/utils/capacitor.ts`、`desktop/src/utils/platform.ts`、`desktop/src/utils/client-download.ts:127-141`、`desktop/src/utils/safe-storage.ts`
  - `desktop/src/composables/useForegroundRecovery.ts`（安卓回前台整页刷新 :34-60）
  - `desktop/src/components/common/Layout.vue`、`desktop/src/main.ts`、`desktop/src/router/index.ts:78-82/:226-236`
  - `android/android/app/src/main/AndroidManifest.xml:20-37`、`MainActivity.java:173-183/:224-230`
  - `backend-ts/src/feishu/progress-card.ts:116-145`（会话详情链接，只读不改）

## 0. 结论与拟定决策

本方案给三端补一条**严格受限的会话深链**：契约只有 `mao://tasks/{sessionId}`。Electron 注册协议并把命中的链接交给渲染层打开会话；安卓壳在既有 `mao://` intent-filter 上解析路径并通知前端；浏览器访问任务页时给一条可关闭的「在客户端中打开」提示。IM 卡片与推送里的 https 链接、`useDesktopShell` 的托盘桥、后端一律不改。

以下为本方案的拟定取值，评审时逐条确认：

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 契约 | 只认 `mao://tasks/{sessionId}`：整个链接串恰为 `^mao:\/\/tasks\/([1-9][0-9]{0,15})$`，host 必须是 `tasks`，路径恰为一段 `[1-9][0-9]{0,15}`，不允许 query / hash / 用户信息 / 尾斜杠 / 多段 / 大小写变体。其余 `mao://*` 一律视为未命中，行为与现状一致。三端（Electron 主进程、渲染层、安卓 Java）用**字面相同**的一条正则，并有一组共用的对照样例防止漂移。 |
| D2 | Electron 通道 | **新增专用 IPC 通道** `app-open-session`（载荷只有 `{ sessionId }`），不复用托盘的 `tray-open-session`。两条通道的渲染层处理互不影响，`useDesktopShell.ts` 零改动；两者最终都落到 `navigateToSession`。 |
| D3 | Electron 投递方式 | 主进程「暂存 + 推拉结合」：深链命中后先写入 `pendingOpenSession`；主窗当前文档已握手则立即推送，否则等主窗启动后调用 `desktop-take-pending-open` 拉取。就绪标记只在「主框架 + 产生新文档」的导航、建窗、窗口销毁时复位；拉取只认主窗的 `webContents`。原因见 §4.2.3。 |
| D4 | 协议注册 | macOS 靠打包配置 `build.protocols` 写入 Info.plist（electron-builder 26.8.1 已核对，§4.2.1）；Windows 的 NSIS 模板不注册协议，由应用运行时 `app.setAsDefaultProtocolClient('mao')` 写当前用户注册表（不需要管理员）。Linux 不是发布目标（`package.json` 无 linux target），相关分支只作自然覆盖、不验收。**只在打包态注册**（`app.isPackaged`），开发模式不抢占系统协议。 |
| D5 | Electron 入口 | macOS：模块顶层注册 `open-url`（早于 ready）；Windows：冷启动扫 `process.argv`，热启动取 `second-instance` 回调的 `argv`。三处都只做「逐项尝试解析，取第一个命中」，不做下标假设。 |
| D6 | 安卓 | 新增自研插件 `AppDeepLink`（约 30 行 Java）：只覆写 `handleOnNewIntent(Intent)`，命中后 `notifyListeners("openSession", data, true)`。Capacitor 7.6.8 的 `BridgeActivity` 在冷启动末尾自己调用 `onNewIntent(getIntent())`，热启动走同一回调；`retainUntilConsumed` 让 Bridge 在「监听尚未注册」时保留事件、注册时补发。`MainActivity` 只加一行 `registerPlugin`，不覆写 `onNewIntent`。`mao://return`（登录回跳）host 不是 `tasks`，不受影响。 |
| D7 | Web 提示条 | 新组件 `OpenInClientBanner.vue` 挂在 `Layout.vue` 的 `ConnectionBanner` 之后。只在「浏览器 + 已登录 + 路由为 `Task` + 平台为 win / mac / 安卓浏览器」时渲染。唤起结果用「3 秒内页面是否失焦或隐藏」判定，未唤起就地说明并可永久关闭；安卓的 `intent://` 带 `S.browser_fallback_url`，页面被带走后回到本页仍能看到失败态。Linux 浏览器不显示。 |
| D8 | 不动的东西 | 卡片 / 通知链接、`useDesktopShell.ts`、`tray-open-session`、后端、`@mao/contracts`、数据库全部不改。 |
| D9 | 发布 | Electron 需随新安装包发布（协议注册与 Info.plist 都在新包里）；安卓需出新 APK。前端部分对旧安装包 / 旧 APK 向后兼容（按接口存在性探测，不存在则整体空转）。 |
| D10 | 打开方式 | 渲染层统一走 `openSessionFromDeepLink`：已登录用 `navigateToSession`（与托盘同口径：边路任务 / 子代理回到根主会话并打开对应 Tab）；未登录直接推路由，由守卫转登录并带回跳。已收到但尚未落到会话页的深链记入 `sessionStorage`，整页重载后补做（§4.4）。 |
| D11 | 多窗口边界 | 同一份 preload 还挂在画中画窗（`/pip`）与服务器选择页上，画中画窗同样跑 Vue 应用。深链只在主窗初始化，主进程按 `event.sender` 拒绝非主窗的拉取。 |

**与提案的差异**（以本方案为准）：

1. 提案写「Electron 渲染层零改动、复用 `tray-open-session`」。调查后发现该监听由 `useStreamWS` 在登录后才注册（`useStreamWS.ts:422` → `useDesktopShell.ts:83`），冷启动与停在登录页时推送会丢。因此改为专用通道 + 启动时拉取握手，渲染层新增独立文件，不改既有桥接。
2. 提案未区分三端的协议注册方式。实际安装的 electron-builder 26.8.1 的 NSIS 模板不含协议注册逻辑，Windows 必须由应用运行时自己注册（§4.2.1）。
3. 深链不携带站点信息：桌面端支持多服务器，链接属于哪个站点无从得知，一律在「当前选中的服务器」里打开（§2.2）。
4. 提案写渲染层 `router.push('/tasks/{id}')`。现网代码按 id 打开会话已统一走 `navigateToSession`（托盘、通知深链、各设置页入口都是），深链沿用同一入口，不再另起一条直推路径（§4.4）。

## 1. 需求背景

### 1.1 现状

| 场景 | 现状 | 证据 |
|---|---|---|
| 「会话详情」链接 | 统一 `{站点根}/tasks/{id}` 网页地址，飞书 / 钉钉卡片共用同一解析器 | `feishu/progress-card.ts:116`、`:137-145`、`app-lifecycle.ts:53-60` |
| 桌面会话路由 | `tasks/:sessionId`（路由名 `Task`）；未登录由守卫转登录并带 `redirect` 回跳；直接打开子会话 id 时 `TaskView` 自己解析到根主会话并 `replace` | `router/index.ts:78-82`、`:244-255`、`utils/login-redirect.ts:12-42`、`TaskView.vue:1652-1671` |
| Electron 渲染层加载形态 | 生产是**远程 SPA**：`loadURL(当前服务器)`，未配置站点时加载本地服务器选择页。路由 history 只在 `file://` 与旧版内嵌包用 hash，**打包态是 web history**，`router.push` 是 pushState 同文档导航 | `main.cjs:996-1014`、`:945-948`、`router/index.ts:226-236` |
| Electron 协议入口 | 未注册协议；`second-instance` 回调只还原并聚焦窗口，argv 被忽略；无 `open-url` 监听 | `electron/main.cjs:44-58`；`main.cjs` 内 `setAsDefaultProtocolClient` / `open-url` 零命中 |
| Electron 打包配置 | `build` 无 `protocols`；NSIS `perMachine: true`；无 linux 目标 | `desktop/package.json`（`build.nsis`） |
| electron-builder 的协议支持 | macOS 与 Linux 都读 `build.protocols`（mac 写 `CFBundleURLTypes`，Linux 写 .desktop 的 `MimeType`）；NSIS 模板无协议注册逻辑；`AppxTarget` 读的是同一组 `protocols`，只用于 appx 包 | `app-builder-lib/out/electron/electronMac.js:143-156`、`targets/LinuxTargetHelper.js:133-139`、`targets/AppxTarget.js:303`；`templates/nsis/` 搜索 `protocol` 零命中 |
| `did-start-navigation` 的语义 | Electron 28 首参为 `details`，`isSameDocument` 表示「未更换文档」（锚点、pushState / replaceState、同页历史）；位置参数已废弃，其中 `isInPlace` 实际是「渲染进程发起」 | `node_modules/electron/electron.d.ts:18815-18841`、`:12633-12653` |
| Electron 托盘打开会话 | `tray-open-session` → 渲染层 `navigateToSession(router, id)`：主会话进 `/tasks/{id}`；边路任务 / 子代理沿父链回到根主会话并打开对应 Tab；会话不存在时只提示、不跳转 | `main.cjs:1249-1264`、`preload.cjs:207`、`useDesktopShell.ts:38-48`、`utils/navigateToSession.ts:66-90`、`utils/sessionOpenTarget.ts:54-94` |
| 托盘桥的注册时机 | `ensureDesktopShellBridge` 为幂等单例，**由 `useStreamWS()` 首次调用触发**（登录后 WS 活跃时），不是启动时 | `useDesktopShell.ts:14/:21/:83`、`useStreamWS.ts:422` |
| 渲染层自己发起的整页跳转 | 安卓回前台 WS 已断时 `location.reload()`；前端版本更新 `location.reload()`；钉钉绑定回跳 `location.replace` | `useForegroundRecovery.ts:34-60`、`useVersionCheck.ts:152`、`DingtalkBindRedirect.vue:18` |
| 共用同一 preload 的其它窗口 | 画中画窗加载 `{服务器}/pip`，与主窗同一份 `main.ts`、同样启动 Vue 应用；另有服务器选择窗，以及主窗未配置站点时的本地页 | `pipWindow.cjs:95`、`main.cjs:126/:156-161/:1120-1128` |
| 安卓 `mao://` | 已声明 VIEW + BROWSABLE，注释写明「壳不解析参数」，只把 App 带回前台；`MainActivity` 为 `singleTask` | `AndroidManifest.xml:20-37`、`utils/app-return.ts:1-7` |
| 安卓自研插件模式 | 插件在 `super.onCreate` 前注册；`MainActivity` 经 `bridge.getPlugin(name).getInstance()` 取实例直接调用；壳内不装 `@capacitor/app`，外链等能力都走自研薄插件 | `MainActivity.java:173-177/:224-230`、`BackNavPlugin.java:20-43`、`utils/capacitor.ts` |
| 安卓监听返回形态 | 壳内 `addListener` 同步返回 `{ remove }`（非 Promise），现有代码用 `Promise.resolve` 兼容 | `TaskIndexPanel.vue:1581-1589/:1639` 及其上方注释 |
| Capacitor 生命周期与保留事件 | `BridgeActivity.load()`（`onCreate` 末尾）自己调 `onNewIntent(getIntent())`，冷启动与热启动的 intent 都经 `Bridge.onNewIntent` 送到每个插件的 `handleOnNewIntent`；`notifyListeners(name, data, true)` 在无监听时保留事件、首次 `addListener` 时补发；每次页面开始加载 `Bridge.reset()` 清空全部监听 | Capacitor 7.6.8 tag：`BridgeActivity.java:42/:45-52/:197-206`、`Bridge.java:1303-1311/:574-579`、`Plugin.java:661-683/:712-736/:964`、`BridgeWebViewClient.java:68-70` |
| 安卓回前台恢复 | 回到前台时若 WS 已断（CLOSED / CLOSING）立即整页刷新，刷新后按 `mao_last_session_id` 还原最后会话 | `useForegroundRecovery.ts:1-18/:34-60` |
| Web 平台探测 | `detectClientPlatform()` 区分 win / mac / linux，**移动端一律返回 null**；`isAndroidBrowser()` 判安卓系统浏览器 | `utils/client-download.ts:127-141`、`utils/app-return.ts:14-16`、`utils/platform.ts:15-20` |
| 全局横幅位置 | `Layout.vue`：`TopNav` → `ConnectionBanner` → 主体 | `components/common/Layout.vue:3-8` |
| 构建守卫 | `check-dynamic-imports.mjs` 禁止跨 chunk 动态 import entry chunk（被 entry 吞掉的模块改静态 import） | `desktop/scripts/check-dynamic-imports.mjs` |

### 1.2 为什么是现在

收件箱在 0.0.546 拆除后，任务事件与运维事件面向人的触达只剩飞书 / 钉钉 / 邮件推送，卡片的落点都是「会话详情」。装了桌面客户端或安卓 App 的用户每次点开都被带进浏览器，要么重新登录，要么同一个任务在两个界面各开一份。托盘「打开会话」、登录回跳、平台探测这些地基都已存在，缺的只是协议入口与一条提示。

## 2. 需求描述

### 2.1 要做的

| # | 内容 | 对应提案 |
|---|---|---|
| P1 | 三端各自实现契约解析（D1），Electron 主进程抽成纯模块 `electron/appDeepLink.cjs`，渲染层抽成纯函数 `utils/appDeepLink.ts` | 目标 1 |
| P2 | Electron：注册 `mao` 协议（D4）；接入 `open-url` / 冷启动 argv / `second-instance` argv 三个入口（D5）；暂存与握手（D3，含就绪复位与 sender 校验）；专用通道 `app-open-session`（D2） | 目标 2 |
| P3 | Electron preload 暴露 `onAppOpenSession` / `takePendingOpen`，`electron.d.ts` 补类型 | 目标 2 |
| P4 | 渲染层新增 `composables/useAppDeepLink.ts`：`openSessionFromDeepLink`（D10）、推送监听、启动时拉取暂存、跨重载补做；`main.ts` 在挂载后调用，画中画窗不初始化（D11） | 目标 2、3 |
| P5 | 安卓：新增 `AppDeepLinkPlugin.java`（`handleOnNewIntent` + 保留事件）；`MainActivity` 只加一行注册；前端在 `isAndroidCapacitor()` 下注册监听 | 目标 3 |
| P6 | Web：新增 `OpenInClientBanner.vue` 与 `utils/openInClient.ts`（可见性判定、唤起地址构造为纯函数） | 目标 4 |
| P7 | 测试：Electron 主进程用例（node --test）、渲染层纯函数与组件用例（vitest）、三端正则对照样例；安卓手动验收矩阵 | — |
| P8 | 文档与变更说明同步（§4.7） | 目标 5 |

### 2.2 明确不做

- 不改卡片 / 通知 / 运维事件推送里的任何链接；不做用户级「链接打开方式」偏好；不做服务端重定向中转页。
- 不做 App Links / Digital Asset Links 式的 https 自动唤起。
- 不覆盖分享页、设置页、定位到具体消息等其它深链形态；载荷不携带 `parentSessionId`（子会话由 `navigateToSession` 在客户端自行解析）。
- 不在深链里携带站点地址，不做「按链接切换服务器」（另案）。
- 不改 `useDesktopShell.ts`、`tray-open-session` 通道及其渲染层处理。
- 不做「电脑上打开、手机上继续」的跨设备接力。
- 不为「客户端未配置站点 / 安卓首启」保留深链（边界见 §2.3）。
- 不发布、不验收 Linux 安装包的协议注册；Linux 分支只是 `process.platform` 的自然覆盖。
- 不新增后端端点、迁移、`@mao/contracts` 变更；不改 admin 与 mao-agent。
- 不新增 Playwright E2E 用例（沿用 `cd desktop && npm run test:unit` / `npm run build` 与手动验收）。
- 开发模式（`npm run dev:electron`）默认不注册系统协议。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| Windows，应用未运行时点 `mao://tasks/123` | 应用启动，登录态有效则直接进入会话 123；未登录则先到登录页，登录后进入会话 123 |
| Windows，应用在后台（含隐藏到托盘）时点链接 | 窗口还原并聚焦，进入会话 123；不新开实例 |
| macOS，应用未运行 / 在后台时点链接 | 同上；链接早于 app ready 到达也不丢 |
| 渲染层整页重载间隙到达的链接（Ctrl+R、前端版本更新触发的重载） | 重载完成后仍能打开 |
| 链接指向边路任务 / 子代理的会话 id | 进入其根主会话并打开对应 Tab（与托盘「运行中 / 未读」点击一致） |
| 画中画窗口打开期间点链接 | 主窗进入会话，画中画内容不变 |
| 非契约链接（`mao://return`、`mao://tasks/`、`mao://tasks/012`、`mao://tasks/123/`、带 query / hash / 多段） | 三端均不触发任何跳转；Electron 与安卓只是把窗口 / App 带到前台（与现状一致） |
| 客户端未配置站点时点链接（边界） | Electron：停在服务器设置页；配置完成并登录后进入会话。安卓首启：进入服务器设置流程，配置后重启进首页，不进入会话 |
| 安卓（新 APK），App 在后台且 WS 已超时断开时点链接 | 回到前台并进入会话 123（中途可能发生一次自愈整页刷新，刷新后仍落到 123） |
| 安卓（新 APK），App 前台 / 后台 WS 正常时点链接 | App 回到前台并进入会话 123；未登录则登录后回跳；不重建页面 |
| 安卓（新 APK）：App 未运行时由该链接冷启动 | 首屏加载完成后自动进入会话 123 |
| 安卓（旧 APK）：点 `mao://tasks/123` | 仅回到前台，不报错（与现状一致） |
| 安卓：飞书登录回跳 `mao://return` | 仅回到前台，登录流程不变 |
| Web：Windows / macOS 浏览器打开 `/tasks/123` | 顶栏下方出现「已安装 Mao 客户端？在客户端中打开」；点击后客户端打开会话，提示条收起 |
| Web：点击后 3 秒内页面未失焦 | 提示条变为「未检测到客户端响应」，提供「不再提示」；点后本浏览器不再出现 |
| Web：安卓 Chrome 未安装 App 时点击 | 页面被带回同一地址，提示条直接显示失败态，不停留在浏览器错误页 |
| Web：Electron / 安卓壳内 / 画中画窗、Linux 浏览器、非任务页、未登录 | 不渲染提示条 |
| 回归 | 托盘「运行中 / 未读 / 最近会话」打开、托盘新建任务、首次关窗提示行为不变；`cd desktop && npm run test:unit && npm run build` 通过 |

手动触发命令：Windows `Start-Process "mao://tasks/123"`，macOS `open "mao://tasks/123"`，安卓 `adb shell am start -a android.intent.action.VIEW -d "mao://tasks/123"`。

## 3. 技术选型

- **专用通道而不是复用托盘通道**：`tray-open-session` 的监听挂在懒注册的桥上。新开 `app-open-session` 可以让深链的注册时机与载荷完全独立，既有托盘路径一行不动；两条通道在渲染层最终都落到 `navigateToSession`。
- **打开会话复用 `navigateToSession`**：按 id 打开会话在现网已统一走这一层（边路任务 / 子代理回到根主会话并打开对应 Tab、不存在时提示）。深链另写 `router.push` 会与托盘分叉，子会话 id 的处理也会退回旧口径。它未登录时只提示不进登录页，所以未登录分支仍直接推路由。
- **暂存 + 推拉结合**：IPC 推送在渲染层没有监听时会直接丢。主进程始终先写 `pendingOpenSession`，再按「主窗当前文档是否已握手」决定推送还是等待拉取，兼顾热路径的即时性与冷启动的可靠性。就绪复位只认「主框架 + 产生新文档」，不依赖发起方。
- **已送达未落地的深链跨重载补做**：安卓回前台自愈刷新、前端版本更新刷新都是整页重载，可能抢在导航完成之前。渲染层把目标写进 `sessionStorage`，真正落到会话页才清除，新页面启动时补做一次。
- **协议注册按平台分工**：以 Electron 官方文档与本地安装的 electron-builder 26.8.1 实际代码为准——macOS 的 `CFBundleURLTypes` 由构建期写入、运行时再设默认处理器，NSIS 模板不处理协议（运行时写 HKCU）。
- **安卓沿用 Capacitor 既有的生命周期钩子与保留事件**：冷启动与热启动的 intent 本来就会送到插件的 `handleOnNewIntent`，`retainUntilConsumed` 本来就解决「事件先于监听到达」，自写一套暂存 / 拉取是重复造轮子。`MainActivity` 保持「只注册插件」。
- **唤起结果用焦点变化判定**：浏览器无法可靠得知自定义协议是否被处理；页面失焦 / 隐藏是各浏览器一致可观测的信号，据此给出明确反馈，不依赖对飞书 / 钉钉内置浏览器行为的假设。安卓的 `intent://` 额外带 fallback，覆盖「页面被带走」的情形。
- **不新增依赖、不改后端**：三端解析都是一条正则；渲染层与安卓壳新增代码按接口存在性探测，旧版本自动空转。

## 4. 详细设计

### 4.1 契约与解析

契约正则（三端字面相同）：

```
^mao:\/\/tasks\/([1-9][0-9]{0,15})$
```

- 整串匹配：host 必须紧跟 `://`，`mao://user@tasks/1` 不匹配；`$` 紧跟数字，query / hash / 尾斜杠 / 多段一律不匹配；大小写变体（`MAO://TASKS/1`）同样不匹配。
- 捕获组用 `[1-9]` 开头，排除 `0`、前导零；长度上限 16 位，再以 `Number.isSafeInteger` 兜底。
- 命中后只产生「数字会话 id」，渲染层跳转路径由数字拼出，不存在注入面。

| 位置 | 形态 | 说明 |
|---|---|---|
| `desktop/electron/appDeepLink.cjs` | `parseAppDeepLink(raw: unknown): number \| null` | CommonJS 纯模块，不依赖 electron；`main.cjs` 与测试共同引用 |
| `desktop/src/utils/appDeepLink.ts` | `parseAppDeepLink(raw: unknown): string \| null`（返回数字串）、`buildOpenInClientHref(input)` | 渲染层纯函数 |
| `android/.../AppDeepLinkPlugin.java` | `parseSessionId(Intent): String` | 对 `intent.getData().toString()` 跑同一条正则。**不要**用 `getPathSegments()` 逐段判定：Android 的 `Uri` 解析会吞掉尾斜杠、对 scheme / host 做大小写归一，三端结果会漂移 |

对照样例（命中 4 条、不命中 12 条）放 `desktop/electron/appDeepLink.cjs` 导出的 `DEEP_LINK_SAMPLES`：命中 `mao://tasks/1`、`mao://tasks/123`、`mao://tasks/9007199254740991`、15 位 id；不命中 `mao://return`、`mao://tasks`、`mao://tasks/`、`mao://tasks/012`、`mao://tasks/0`、`mao://tasks/123/`、`mao://tasks/123?x=1`、`mao://tasks/123#top`、`mao://tasks/1/2`、`mao://user@tasks/1`、`MAO://TASKS/1`、`https://x/tasks/1`。

- Electron 主进程与渲染层各自的用例把这组样例逐条断言；渲染层用例把 Electron 模块的样例 `require` 进来（vitest 可直接加载 `.cjs`），两份实现的结果必须一致。
- 安卓侧没有单测基建，同一组样例进手动验收矩阵（`adb shell am start` 逐条过）。

### 4.2 Electron 主进程（`desktop/electron/main.cjs`）

#### 4.2.1 协议注册

```js
function registerAppProtocol() {
  if (!app.isPackaged && process.env.MAO_DEV_REGISTER_PROTOCOL !== '1') return
  try {
    if (!app.setAsDefaultProtocolClient('mao')) {
      console.warn('[deep-link] setAsDefaultProtocolClient returned false')
    }
  } catch (e) {
    console.warn('[deep-link] protocol register failed:', e?.message)
  }
}
```

- 在 `app.whenReady().then(...)`（:1455）里、`createWindow()` 之前调用。每次启动都调用，幂等；安装路径变化后会被改写成新路径。
- `desktop/package.json` 的 `build` 增加：

```json
"protocols": [{ "name": "Mao", "schemes": ["mao"] }]
```

- macOS：electron-builder 把它写进 Info.plist 的 `CFBundleURLTypes`（`electronMac.js:143-156`，`CFBundleURLName` 取 `name`）；运行时调用把本应用设为默认处理器。`open-url` 要求 `CFBundleURLTypes` 与 `NSPrincipalClass=AtomApplication` 同时具备（Electron 文档），后者是 Electron 默认值，出包后核对一次（§8）。
- Windows：NSIS 安装为 `perMachine`，但协议注册由运行时写到当前用户的 HKCU，不需要管理员权限，也不受安装器是否清理影响。
- Linux：不发布；`.desktop` 的 `MimeType` 由构建期写入，运行时调用失败只记日志。
- 开发联调（`MAO_DEV_REGISTER_PROTOCOL=1`）必须显式传 `{ path: process.execPath, args: [app.getAppPath()] }` 形式的三参调用，否则注册的是裸 `electron.exe`，唤起后起不来应用。

#### 4.2.2 三个入口

```js
// 1) macOS：必须在 app ready 之前注册，否则会漏掉「因链接而启动」的那一次（Electron 文档 open-url）
if (process.platform === 'darwin') {
  app.on('open-url', (_event, url) => { queueDeepLink(url); revealMainWindow() })
}

// 2) 冷启动（Windows）：启动参数里带协议串。放在 §4.2.3 的状态变量声明之后，避免 TDZ
queueDeepLink(findDeepLinkInArgv(process.argv))

// 3) 热启动：第二个实例把 argv 交给主实例
app.on('second-instance', (_event, argv) => {
  queueDeepLink(findDeepLinkInArgv(argv))   // 新增，放在既有还原 / 聚焦逻辑之前
  revealMainWindow()                        // 由既有回调体原样抽出
})
```

- `findDeepLinkInArgv(argv)`：非数组直接返回 `null`（既有用例 `h.emitApp('second-instance')` 不带 argv，`mainShell.test.cjs:29/:36`）；否则逐项匹配契约，返回第一个命中的**原串**，再由 `queueDeepLink` 统一解析（实现期修正：伪代码里它返回解析后的数字，而 `queueDeepLink` 内部还会再解析一次，数字必得空，见 §10）。Electron 文档说明 `argv` 顺序不保证且可能附带 Chromium 额外参数（如 `--original-process-start-time`），因此不做下标假设。
- `revealMainWindow()`：把现有 `second-instance` 回调里的「未就绪直接返回 / 取窗或建窗 / 还原 / show / focus」原样抽成函数（:47-58），两处共用，行为不变。
- 既有回归用例「second-instance 先于 app ready 到达时不建窗」继续成立：`revealMainWindow` 保留 `if (!app.isReady()) return`。

#### 4.2.3 暂存与握手

```js
let pendingOpenSession = null   // number | null，后到覆盖先到
let rendererReady = false       // 主窗当前文档已注册监听并完成首次拉取

function queueDeepLink(raw) {
  const sessionId = parseAppDeepLink(raw)
  if (sessionId == null) return false
  pendingOpenSession = sessionId
  flushPendingOpen()
  return true
}

function flushPendingOpen() {
  if (pendingOpenSession == null || !rendererReady) return
  if (!mainWindow || mainWindow.isDestroyed()) return
  sendToRenderer('app-open-session', { sessionId: String(pendingOpenSession) })
  pendingOpenSession = null
}

ipcMain.handle('desktop-take-pending-open', (event) => {
  // 同一 preload 还挂在画中画窗 / 服务器选择页上：只认主窗，且不替它置就绪
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return null
  rendererReady = true
  const sessionId = pendingOpenSession
  pendingOpenSession = null
  return sessionId == null ? null : { sessionId: String(sessionId) }
})
```

- `createWindow()` 内新增：

```js
  rendererReady = false   // 新窗口：等新文档来拉取
  mainWindow.webContents.on('did-start-navigation', (details) => {
    // 只在主框架且产生新文档的导航上复位。路由内跳转是 pushState（同文档），不复位。
    // 不要用位置参数 isInPlace：它已废弃，语义是「渲染进程发起」，
    // 页面自己发起的整页重载（回前台自愈 / 版本更新）带的是 true，会被漏掉
    if (details.isMainFrame && !details.isSameDocument) rendererReady = false
  })
```

  并在既有的 `mainWindow.on('closed', ...)` 里追加 `rendererReady = false`。
- 为什么要握手：`onTrayOpenSession` 这类监听在 `ensureDesktopShellBridge` 里，而它由 `useStreamWS` 在登录后才触发；冷启动、停在登录页、页面重载间隙三种情况下推送都会丢。
- 为什么要按 `isSameDocument` 复位：打包态是 web history（远程 SPA），`router.push` 走 `history.pushState`，同样会触发 `did-start-navigation`，只是 `isSameDocument=true`。按文档切换判定后，路由内跳转不误伤，而所有产生新文档的导航（无论由谁发起）都会复位。
- 为什么要校验 `sender`：`takePendingOpen` 是全局 `ipcMain.handle`，任何带这份 preload 的渲染进程都能调。画中画窗跑的是同一份 `main.ts`，不拦的话它会取走暂存链接并在小窗里跳转会话页。
- 窗口被销毁重建（退出模式后 dock 复活）时，建窗即复位，新页面启动后重新拉取。
- 主窗停在服务器选择页（未配置站点或加载失败回落）时没有谁来拉取，暂存一直留到进入应用；这属于 §2.3 的边界，不另做超时。

#### 4.2.4 测试基建扩展（`desktop/electron/mainShellHarness.cjs`）

纯新增，不影响既有用例：

- `fakeElectron.app` 增加 `setAsDefaultProtocolClient(protocol) { state.defaultProtocolClients.push(protocol); return true }`，`state` 增加 `defaultProtocolClients: []`。
- `loadMain(options)` 支持 `options.argv`：`require(MAIN_PATH)` 之前临时替换 `process.argv`，之后还原，用于冷启动用例。
- 新增 `invokeFromMain(channel, ...args)`：以 `{ sender: win()?.webContents }` 作为假 event 调用 handler。既有 `invoke` 保持传 `null` event 不动，正好用来验证「非主窗拉取被拒」。

新用例文件 `desktop/electron/appDeepLink.test.cjs`（`node --test "electron/*.test.cjs"` 自动纳入）：

1. `parseAppDeepLink`：对照样例全表。
2. 冷启动：`platform: 'win32'` + `argv: ['Mao.exe', 'mao://tasks/123']` → `invokeFromMain('desktop-take-pending-open')` 返回 `{ sessionId: '123' }`，再次调用返回 `null`。
3. 热启动：先拉取一次（置就绪）→ `emitApp('second-instance', {}, ['Mao.exe', 'mao://tasks/456'])` → `state.sent` 恰有一条 `app-open-session`；未握手时 `second-instance` 不产生推送、等待拉取。
4. 无 argv 回归：`emitApp('second-instance')` 不抛异常、不产生推送。
5. 非主窗拉取被拒：未握手时 `invoke('desktop-take-pending-open')` 返回 `null`，随后的 `second-instance` 仍不推送（就绪标记未被置位）。
6. macOS：`platform: 'darwin'` + `holdReady: true` → `emitApp('open-url', {}, 'mao://tasks/1')` 不抛异常。握手后 `emitWebContentsOn('did-start-navigation', { isMainFrame: true, isSameDocument: false })` 复位就绪、不再推送；`{ isMainFrame: true, isSameDocument: true }`（pushState）不复位。
7. 非契约参数：以上入口传 `mao://return`、`https://x/tasks/1` 均无副作用。
8. 协议注册：`packaged: true` 时 `state.defaultProtocolClients` 为 `['mao']`；`packaged: false` 为空。该用例以 `packaged: true` 加载，`whenReady` 里 3 秒后的自动更新检查会一起排队（`mainShell.test.cjs:216` 的既有顾虑）；加载前把 `global.setTimeout` 对 3000ms 短路即可，不要为此改 `main.cjs`。

### 4.3 Electron preload 与类型

`desktop/electron/preload.cjs`（紧跟托盘桥，:206-208 之后）：

```js
onAppOpenSession: (callback) => onIpc('app-open-session', callback),
takePendingOpen: () => ipcRenderer.invoke('desktop-take-pending-open'),
```

`desktop/src/types/electron.d.ts`（`ElectronAPI`）：

```ts
/** 会话深链（方案 2026-12-26）：主进程在渲染层就绪后推送命中的 mao://tasks/{id} */
onAppOpenSession(callback: (data: { sessionId: string }) => void): RemoveListener
/** 渲染层注册监听后调用一次：取回早于监听注册到达的深链（无则返回 null） */
takePendingOpen(): Promise<{ sessionId: string } | null>
```

### 4.4 渲染层：`desktop/src/composables/useAppDeepLink.ts`（新增）

```ts
import router from '../router'
import { getToken } from '../utils/auth-storage'
import { isAndroidCapacitor } from '../utils/capacitor'
import { parseAppDeepLink } from '../utils/appDeepLink'
import { navigateToSession } from '../utils/navigateToSession'
import { safeSessionGetItem, safeSessionRemoveItem, safeSessionSetItem } from '../utils/safe-storage'

/** 已收到、尚未落到会话页的深链（整页重载后补做）。带时间戳，过期视为陈旧 */
const PENDING_KEY = 'mao-pending-open-session'
const PENDING_TTL_MS = 10 * 60 * 1000

/** navigateToSession 的默认文案是「会话不存在或已删除」；深链不携带站点，多服务器下也可能是站错了 */
const MISSING_MESSAGE = '会话不存在、已删除，或不属于当前服务器'

interface PendingOpen {
  sessionId?: unknown
  at?: unknown
}

/** 读启动时应补做的深链；过期或非法时顺手清掉 */
function readPendingSessionId(): string | null {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(safeSessionGetItem(PENDING_KEY) ?? 'null')
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pending = parsed as PendingOpen
  const sessionId = parseAppDeepLink(`mao://tasks/${String(pending.sessionId ?? '')}`)
  if (sessionId == null) return null
  const age = Date.now() - Number(pending.at)
  if (!Number.isFinite(age) || age < 0 || age > PENDING_TTL_MS) {
    safeSessionRemoveItem(PENDING_KEY)
    return null
  }
  return sessionId
}

/**
 * 深链统一出口（推送、拉取、启动补做三条路都走这里）。
 * - 未登录：直接推路由，由守卫转登录并带回跳。navigateToSession 未登录时只会提示
 *   「会话不存在」而不进登录页，所以这里不能走它。
 * - 已登录：navigateToSession，与托盘同口径（边路任务 / 子代理回到根主会话并打开对应 Tab）。
 */
export async function openSessionFromDeepLink(sessionId: unknown): Promise<void> {
  const id = parseAppDeepLink(`mao://tasks/${String(sessionId ?? '')}`)
  if (id == null) return
  // 先落暂存再做任何异步的事：安卓回前台自愈 reload 可能抢在导航完成前
  safeSessionSetItem(PENDING_KEY, JSON.stringify({ sessionId: id, at: Date.now() }))
  try {
    if (!getToken()) {
      await router.push(`/tasks/${id}`).catch(() => undefined)
      return
    }
    await navigateToSession(router, id, { missingMessage: MISSING_MESSAGE })
  } catch {
    /* 导航异常不阻断：暂存照常清除，避免过期前每次刷新都重试并重复提示 */
  } finally {
    // 走到这里说明导航已有结果（成功 / 不存在 / 已被守卫接管为登录回跳），清除暂存。
    // 若中途页面被整页重载，finally 不会执行，暂存留给新页面补做
    safeSessionRemoveItem(PENDING_KEY)
  }
}

let initialized = false

/** main.ts 在 app.mount 之后调用一次 */
export function initAppDeepLink(): void {
  if (initialized) return
  initialized = true
  // 画中画窗（/pip）与主窗共用 main.ts 与 preload：不参与深链
  if (window.location.pathname === '/pip') return

  // 整页重载前已收到、但没落到会话页的深链：补做一次（Electron 与安卓共用）
  const pending = readPendingSessionId()
  if (pending != null) void openSessionFromDeepLink(pending)

  const api = window.electronAPI
  if (typeof api?.onAppOpenSession === 'function' && typeof api.takePendingOpen === 'function') {
    api.onAppOpenSession((data) => { void openSessionFromDeepLink(data?.sessionId) })
    // 先注册推送再拉取：两者之间到达的链接要么被推送、要么被取回，不会落在缝里
    void api.takePendingOpen()
      .then((result) => { if (result?.sessionId) return openSessionFromDeepLink(result.sessionId) })
      .catch(() => undefined)
    return
  }
  if (!isAndroidCapacitor()) return
  // @ts-ignore Capacitor 7 运行时注入；旧 APK 没有该插件
  const plugin = (window as any).Capacitor?.Plugins?.AppDeepLink
  if (typeof plugin?.addListener !== 'function') return
  try {
    // 壳内 addListener 同步返回 { remove }，与 TaskIndexPanel 的 BackNav 用法同口径
    void Promise.resolve(
      plugin.addListener('openSession', (data: { sessionId?: string }) => { void openSessionFromDeepLink(data?.sessionId) }),
    ).catch(() => undefined)
  } catch {
    /* 插件不可用时忽略 */
  }
}
```

- `desktop/src/main.ts` 的 `bootstrap()` 在 `app.mount('#app')` 之后调用 `initAppDeepLink()`（与 `useForegroundRecovery().init()` 相邻）。
- 全部静态 import：本模块随 `main.ts` 进 entry chunk，`check-dynamic-imports.mjs` 禁止跨 chunk 动态 import entry，这里也没有按需加载的必要。
- `utils/safe-storage.ts` 按 `safeSetItem` 的同一写法补 `safeSessionGetItem` / `safeSessionSetItem` / `safeSessionRemoveItem`（`sessionStorage` 同样可能被隐私模式禁用）。
- 暂存只在「真正落到根会话页」时清除：导航在途时页面被整页重载，新页面启动会再补做一次并清除。未登录分支清得早一些，避免用户登录后在别的会话里刷新时被拽回。
- 用例（vitest，mock `electronAPI` / `Capacitor` / `navigateToSession`）：未登录推路由且守卫接管后清暂存；已登录走 `navigateToSession`；边路任务 id 落到根会话路径后清暂存；目标不存在时清暂存并提示；启动时存在有效暂存则补做、过期则丢弃；`/pip` 下不注册。

### 4.5 安卓

#### 4.5.1 `AppDeepLinkPlugin.java`（新增）

```java
@CapacitorPlugin(name = "AppDeepLink")
public class AppDeepLinkPlugin extends Plugin {
    /** 与 desktop/electron/appDeepLink.cjs、desktop/src/utils/appDeepLink.ts 字面相同 */
    private static final Pattern SESSION_LINK = Pattern.compile("^mao://tasks/([1-9][0-9]{0,15})$");

    /**
     * 冷启动与热启动都会到这里：Capacitor 7.6.8 的 BridgeActivity.load() 在 onCreate 末尾调
     * onNewIntent(getIntent())，Bridge.onNewIntent 再分发给各插件的 handleOnNewIntent。
     */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        String sessionId = parseSessionId(intent);
        if (sessionId == null) return;
        JSObject data = new JSObject().put("sessionId", sessionId);
        // retainUntilConsumed=true：页面还没注册监听（冷启动 / 整页重载间隙）时由 Bridge 保留，
        // addListener 时补发；已有监听则立即送达。这是 Capacitor 为「事件先于监听到达」提供的内建机制
        notifyListeners("openSession", data, true);
    }

    static String parseSessionId(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return null;
        Uri data = intent.getData();
        if (data == null) return null;
        Matcher m = SESSION_LINK.matcher(data.toString());
        return m.matches() ? m.group(1) : null;
    }
}
```

- 送达与保留由 Capacitor 保证互斥：有监听则 `call.resolve(data)`，没有则进 `retainedEventArguments`，首次 `addListener` 时取出补发并移除（`Plugin.java:661-683/:712-736`）。
- 页面整页重载时 `Bridge.reset()` 先清空全部监听（`BridgeWebViewClient.java:68-70`），所以「旧页面刚卸载、新页面还没注册」的间隙里到达的链接同样会被保留。
- 极少数情况下页面还没注册时连点到多条，会被一起保留并在注册时依次送达，渲染层按顺序处理、最终停在最后一条，可接受。
- 新 APK 配旧前端：事件一直没人取，只占一个小的内存对象，无副作用。

#### 4.5.2 `MainActivity.java`

只加一行：在既有四行 `registerPlugin(...)` 之后、`super.onCreate(...)` 之前追加 `registerPlugin(AppDeepLinkPlugin.class)`（:173-177）。不覆写 `onNewIntent`，不在 `onCreate` 里另递 intent。

- 插件实例在 `Bridge` 创建时即已构造，`super.onCreate` 返回前 `BridgeActivity.load()` 已把启动 intent 送到 `handleOnNewIntent`，不存在「插件还没加载」的时序问题。
- 首启未配置服务器时：`super.onCreate` 走完后 `MainActivity` 才拉起 `ServerPickerActivity`，此时链接已被保留；用户保存服务器后走 `AppRestart.restart`，进程重启、暂存丢失，落到首页。这是 §2.3 的边界。

#### 4.5.3 前端

见 §4.4 的安卓分支：注册 `openSession` 监听即可，不需要单独的「取暂存」调用。

**回前台自愈刷新与深链的先后**：App 在后台时被链接唤起，`onNewIntent` 先于 `onResume`，链接会立即送达旧页面；但回到前台同时触发 `useForegroundRecovery` 的 `visibilitychange`，若 WS 已超时断开，它会同步执行 `location.reload()`。深链这边的导航要先过一次接口请求，大概率输给这次刷新。所以渲染层在收到链接的**第一个同步语句**里就把目标写进 `sessionStorage`，刷新后的新页面启动时补做（§4.4）。WS 仍然正常时不会刷新，链接直接生效。

### 4.6 Web 提示条

**纯函数** `desktop/src/utils/openInClient.ts`：

```ts
export function resolveOpenInClientTarget(input: {
  clientKind: 'electron' | 'android' | 'browser'
  loggedIn: boolean
  routeName: unknown
  sessionId: unknown
  platform: 'win' | 'mac' | 'linux' | null
  androidBrowser: boolean
  dismissed: boolean
}): { kind: 'desktop' | 'android' } | null

export function buildOpenInClientHref(input: {
  kind: 'desktop' | 'android'
  sessionId: string
  currentUrl: string
}): string

/** 触发唤起：整页导航到协议地址。单独成函数是为了让组件用例能替身（jsdom 不能真正导航） */
export function launchOpenInClient(href: string): void
```

- `clientKind !== 'browser'`、`!loggedIn`、`routeName !== 'Task'`、`dismissed`、`sessionId` 不满足 `[1-9][0-9]{0,15}` → `null`。
- `androidBrowser` → `{ kind: 'android' }`（必须先于 `platform` 判断：`detectClientPlatform()` 对安卓 UA 返回 `null`）。
- `platform` 为 `win` / `mac` → `{ kind: 'desktop' }`；`linux` / `null` → `null`。
- 地址：`desktop` → `mao://tasks/{id}`；`android` → `intent://tasks/{id}#Intent;scheme=mao;package=cn.etarch.mao.app;S.browser_fallback_url={encodeURIComponent(currentUrl)};end`。应用包名见 `android/capacitor.config.json` 的 `appId`。

**组件** `desktop/src/components/common/OpenInClientBanner.vue`，挂在 `Layout.vue` 的 `<ConnectionBanner />` 之后：

- 渲染条件取自 `resolveOpenInClientTarget`（登录态用 `getToken()`）；会话 id 变化（切换会话）时把失败态 / 收起态复位为初始态。
- 点击「在客户端中打开」：
  1. 先往 `sessionStorage` 写一条尝试记录 `aw-open-in-client-attempt = { sessionId, at }`。
  2. `launchOpenInClient(href)`。
  3. 3 秒内出现 `window` 的 `blur` 或 `document` 的 `visibilitychange`（`hidden`）→ 清记录、收起（不写入关闭记忆）。
  4. 超时 → 清记录、撤监听、进入失败态「未检测到客户端响应。请确认已安装并升级到支持深链的版本；若客户端正在启动，稍候片刻即可。」并提供「不再提示」。
- 组件挂载时若存在 30 秒内、属于同一会话的尝试记录，说明是被安卓 Chrome 的 `S.browser_fallback_url` 带回了本页（未安装 App）：清记录并直接显示失败态。没有 fallback 时安卓 Chrome 会把标签页带到错误页，失败态在原页面上根本渲染不出来，所以这一条不能省。
- 组件卸载（只可能是站内路由切换）时撤监听并清掉在途的尝试记录：整页导航不走卸载钩子，所以不影响上一条；不清的话回到同一任务页会被误判成「被带回」。
- 窗口取 3 秒而不是 1.5 秒：客户端冷启动到窗口夺焦常常超过 1.5 秒，太短会把「正在启动」误报成未安装。
- 初始态带一个「×」，只收起本次、不写记忆；「不再提示」写入 localStorage 键 `aw-open-in-client-dismissed`（经 `safeSetItem`）。
- `role="status"`，动作按钮都是文字按钮；「×」无可见文本，带 `aria-label` / `title`「关闭提示」。样式沿用 `ConnectionBanner` 的令牌，窄屏折行。

### 4.7 文档与发布碎片

- `skills/mao-cli/reference/electron.md`：新增「会话深链」小节（协议、macOS / Windows 注册方式、未登录回跳、多服务器口径、开发联调开关）。
- `skills/mao-cli/reference/android.md`：在「登录授权返回」之后补「打开指定会话」小节，写明需新 APK；该页「壳不解析链接参数」一句改为「壳只解析 `mao://tasks/{id}`，其余 `mao://` 链接仍只回到前台」。
- `skills/mao-cli/reference/desktop.md`：补「在客户端中打开」提示条与关闭方式。
- `skills/mao-cli/reference/feishu-bot.md`、`dingtalk-bot.md`：「会话详情」处补一句「已安装客户端时可一键转到客户端打开」。
- 代码注释同步：`AndroidManifest.xml:28-30` 与 `desktop/src/utils/app-return.ts:1-5` 的「壳不解析参数」改为与新行为一致（仅注释，无逻辑变化）。
- `changelog/unreleased/2026-12-27-session-deep-link.md`：`### 前端（桌面 / Web / 安卓）`、`### 桌面 Electron`、`### 安卓原生` 三节。
- 根 `README.md`、`DEPLOY.md` 现无 `mao://` 或深链相关描述，不需要改。

## 5. 实现步骤

### 阶段一：Electron 主进程与测试（约 0.5 人日）

1. 新增 `electron/appDeepLink.cjs`（含对照样例）；`main.cjs` 接入注册、三个入口、暂存握手、`did-start-navigation` 复位、`revealMainWindow` 抽取；`package.json` 加 `protocols`。
2. harness 三处扩展；新增 `appDeepLink.test.cjs`；跑 `node --test "electron/*.test.cjs"`。

### 阶段二：渲染层与 Web 提示条（约 0.75 人日）

1. preload 两个桥接方法与 `electron.d.ts` 类型。
2. `utils/appDeepLink.ts`、`utils/openInClient.ts`、`utils/safe-storage.ts` 补函数、`composables/useAppDeepLink.ts`、`OpenInClientBanner.vue`；`main.ts` 与 `Layout.vue` 各一行挂载。
3. vitest：解析对照用例、`resolveOpenInClientTarget` / `buildOpenInClientHref` 全分支、`openSessionFromDeepLink` 各分支与暂存补做、提示条组件（假计时器 + 手派发 `blur` / `visibilitychange` + 尝试记录回访）。

### 阶段三：安卓（约 0.25 人日）

1. `AppDeepLinkPlugin.java` 与 `MainActivity` 一行注册；两处注释同步。
2. `cd android && bash build-apk.sh --dry-run` 过一遍构建，再按发布流程出包。注意脚本即使 `--dry-run` 也要求 keystore，只能在具备签名环境的构建机上跑；开发机核对 Java 编译的办法见 §10。

### 阶段四：整体验证（约 0.5 人日）

按 §2.3 手动验收三端；重点补测「冷启动 + 未登录」「隐藏到托盘后唤起」「安卓后台超过 WS 空闲超时后唤起」「重载间隙」「链接指向边路任务 id」「画中画窗打开期间」「多服务器下打开他会话 id」。

## 6. 落地清单

### 6.1 代码文件

| 文件 | 改动 |
|---|---|
| `desktop/electron/appDeepLink.cjs` | 新增：契约解析、对照样例、argv 查找 |
| `desktop/electron/main.cjs` | 协议注册、三个入口、暂存握手（sender 校验、就绪复位）、`revealMainWindow` 抽取、新 IPC |
| `desktop/electron/preload.cjs` | `onAppOpenSession`、`takePendingOpen` |
| `desktop/electron/mainShellHarness.cjs` | 假 `setAsDefaultProtocolClient`、`options.argv`、`invokeFromMain` |
| `desktop/electron/appDeepLink.test.cjs` | 新增用例 |
| `desktop/package.json` | `build.protocols` |
| `desktop/src/types/electron.d.ts` | 两个方法类型 |
| `desktop/src/utils/appDeepLink.ts`、`utils/openInClient.ts` | 新增纯函数与单测 |
| `desktop/src/utils/safe-storage.ts` | 补 `sessionStorage` 三个兜底函数 |
| `desktop/src/composables/useAppDeepLink.ts` | 新增，含单测 |
| `desktop/src/components/common/OpenInClientBanner.vue` | 新增与组件测试 |
| `desktop/src/components/common/Layout.vue` | 一行挂载 |
| `desktop/src/main.ts` | 挂载后调用 `initAppDeepLink()` |
| `android/android/app/src/main/java/cn/etarch/mao/app/AppDeepLinkPlugin.java` | 新增 |
| `android/android/app/src/main/java/cn/etarch/mao/app/MainActivity.java` | 仅加一行 `registerPlugin(AppDeepLinkPlugin.class)` |
| `android/android/app/src/main/AndroidManifest.xml`、`desktop/src/utils/app-return.ts` | 仅更新「壳不解析参数」注释 |

### 6.2 文档与发布

见 §4.7。AndroidManifest 的 intent-filter 已存在，不需要改声明。

### 6.3 明确不动的文件与行为（回归护栏）

- `desktop/src/composables/useDesktopShell.ts`、`useStreamWS.ts`：托盘桥注册时机与处理不变。
- `tray-open-session`、`tray-new-task` 等既有 IPC 的通道名、载荷、处理逻辑不变；`second-instance` 的还原 / 聚焦行为不变（仅抽函数）。
- `utils/navigateToSession.ts`、`utils/sessionOpenTarget.ts`：只调用，不修改。
- `backend-ts/src/feishu/progress-card.ts` 及所有卡片 / 通知链接生成：不变。
- `AndroidManifest.xml` 的 intent-filter、`BackNavPlugin.java`、`OpenUrlPlugin.java`、`mao://return` 登录回跳：不变。
- 画中画窗（`pipWindow.cjs`、`/pip` 路由）与服务器选择页：行为不变，只是不再可能误取深链。
- Web 端除任务页多一条可关闭提示外，其它页面零变化。

### 6.4 完成定义

- §2.3 全部场景在 Windows、macOS、安卓真机各过一遍；Electron 与渲染层单测全绿；`cd desktop && npm run test:unit && npm run build` 通过。
- 旧安装包 / 旧 APK 配新前端、新安装包 / 新 APK 配旧前端两种组合都不报错（接口存在性探测生效）。

## 7. 风险与回退

| 风险 | 对策 |
|---|---|
| 飞书 / 钉钉内置浏览器对自定义协议的处理不受控 | 卡片链接不变；提示条按「是否失焦」判定并给出明确失败反馈，可永久关闭；最坏情况与现状一致 |
| 用户装了旧版客户端（未注册协议） | 点击无反应 → 失败态文案引导升级；不反复打扰 |
| 浏览器的外部协议确认框（Chrome / Edge「要打开 Mao 吗？」、Safari「允许打开？」）本身会夺焦 | 用户取消也会被判成「已唤起」，提示条只是收起、不写关闭记忆，下次进任务页仍可见；不做更激进的推断 |
| 客户端冷启动慢于判定窗口 | 窗口放宽到 3 秒；失败态文案不把话说死（提示客户端可能正在启动） |
| 安卓回前台自愈刷新抢在导航之前 | 目标先落 `sessionStorage`，新页面启动时补做；§2.3 单列验收 |
| 多服务器下链接属于另一站点 | 会话在当前服务器里查不到时提示「不存在或不属于当前服务器」。若另一站点恰有同号会话且属于当前登录用户，会静默打开那个会话——这是 D1「不携带站点」的已知边界，另案处理 |
| 画中画窗 / 服务器选择页误取暂存链接 | 主进程按 `event.sender` 只认主窗，渲染层在 `/pip` 不初始化；各有单测 |
| Windows 运行时注册写在 HKCU，卸载不清理 | 残留键指向已删除的 exe，点击后系统提示找不到应用；不影响其它功能。后续可在卸载脚本或启动自检里清理，本期不做 |
| 客户端未配置站点 / 安卓首启时点链接 | Electron 等配置并登录后仍会进入会话；安卓重启后丢弃。边界行为，已在 §2.3 写明 |
| 深链被滥用 | 契约只携带会话 id，归属校验仍走既有会话接口；不接收任意 URL / 路径 |
| 开发机被开发版抢占协议 | 仅打包态注册；需要联调时显式设 `MAO_DEV_REGISTER_PROTOCOL=1` 并按 §4.2.1 传全三参 |
| 回退 | 全部为新增代码与配置。回退后系统里已注册的协议仍在，旧版本客户端收到链接只是被带到前台，无副作用；新 APK 配旧前端时保留事件无人消费，无副作用 |

## 8. 实现前需核对的事项

以下结论本地只能核对到源码 / 文档层，落地时在真机补实测：

1. **Windows 注册表实际写入**：`setAsDefaultProtocolClient('mao')` 写入的键位置（预期 HKCU）与命令行是否为 `"<exe>" "%1"`，在打包后的 Windows 环境实测；顺带记录卸载后残留键的表现。Electron 文档只说明内部使用注册表与 `LSSetDefaultHandlerForURLScheme`。
2. **macOS 出包后的 Info.plist**：`build.protocols` 产出 `CFBundleURLTypes` 已在 electron-builder 26.8.1 源码确认；出包后解包核对 `NSPrincipalClass` 为 `AtomApplication`，并在真机过一遍「应用未运行时点链接」。
3. **内置浏览器表现**：飞书 / 钉钉桌面端与移动端内置 WebView 里点 `mao://` / `intent://` 的实际表现，决定是否要按 UA 直接隐藏提示条。
4. **安卓 Chrome 的 fallback 行为**：未安装 App 时点 `intent://` 是被带到 `S.browser_fallback_url` 还是留在原页，决定失败态由「尝试记录回访」还是「3 秒超时」呈现。两条路径设计上都已覆盖，实测后保留实际生效的那条即可。
5. **安卓回前台刷新的时序**：`onNewIntent` 投递与 `visibilitychange` 触发的 reload 先后，用「后台超过 WS 空闲超时后唤起」验证 §4.4 的暂存补做能稳定落到目标会话。

## 9. 评审记录（2026-12-26）

对照 `origin/main@574ecdfc`、Electron 28.3.3、electron-builder 26.8.1（本地安装版）、Capacitor 7.6.8（tag 源码）。草稿的总体结构（专用通道 + 暂存握手、按平台注册、严格契约、Web 提示条）成立，以下为就地修正的内容。

**依据错误（与代码不符）**

| # | 位置 | 草稿写法 | 实际情况 | 修订 |
|---|---|---|---|---|
| 1 | §4.2.3 | 「Electron 打包后是 hash 路由」，同文档跳转不触发 `did-start-navigation` | 生产走 `loadURL(服务器)` 远程加载，路由是 web history（`router/index.ts:226-236` 只对 `file://` 用 hash）；`router.push` 是 pushState，同样触发该事件 | 依据改为「`isSameDocument` 为 true 的同文档导航」 |
| 2 | §4.2.3 | 用位置参数 `!isInPlace` 过滤复位 | `isInPlace` 已废弃且语义是「渲染进程发起」；页面自己发起的整页重载（`useForegroundRecovery.ts:59`、`useVersionCheck.ts:152`）带的是 `true`，会被漏掉，重载间隙的链接会被推进正在卸载的文档 | 改用 `details.isSameDocument`；建窗与窗口销毁时也复位 |
| 3 | §1.1、§4.2.1 | electron-builder 26.8.1「只有 Linux 目标读取 `build.protocols`」；`AppxTarget` 读的是另一组配置 | macOS 同样读取并写 `CFBundleURLTypes`（`electronMac.js:143-156`）；`AppxTarget` 读的是同一组 `protocols` | 改正表述；D4 的结论（mac 靠打包配置、Windows 靠运行时）因此成立 |
| 4 | §1.1、§3、§4.4 | 托盘打开会话是 `router.push('/tasks/:id')` + 边路任务分支；深链同样直接 `router.push` | 现网已统一为 `navigateToSession`（`useDesktopShell.ts:38-48`），按 id 打开会话的入口都是它 | 深链改走 `navigateToSession`；未登录保留推路由（它未登录时只提示不跳登录） |
| 5 | §4.5.2 | `MainActivity` 覆写 `onNewIntent` 并在 `onCreate` 另递启动 intent | `BridgeActivity.load()` 在 `onCreate` 末尾已调 `onNewIntent(getIntent())`，覆写后冷启动会投递两次 | 插件只覆写 `handleOnNewIntent`；`MainActivity` 只加一行注册 |
| 6 | §4.5.1 | 自写 `pendingSessionId` + `hasListeners` + `takePendingOpen` | Capacitor 内置 `notifyListeners(name, data, true)` 保留事件、`addListener` 时补发；页面加载时 `Bridge.reset()` 清监听 | 删除自写暂存，插件缩到约 30 行，前端不再调用取暂存接口 |
| 7 | 头部、§1.1 | 多处行号（`useStreamWS.ts:402`、`TaskIndexPanel.vue:1518`） | 拉取最新代码后已偏移 | 按 `574ecdfc` 更新 |

**设计缺口（会丢链接或行为分叉）**

| # | 位置 | 缺口 | 修订 |
|---|---|---|---|
| A | §4.4 | 安卓后台被唤起时，回前台自愈 `location.reload()` 会抢在深链导航之前，WS 已超时的常见场景下链接丢失 | 目标先落 `sessionStorage`，落到会话页才清除，新页面启动时补做 |
| B | §4.2.3、§4.4 | 画中画窗与主窗共用 preload 且同样跑 Vue 应用，`takePendingOpen` 不校验来源，PiP 窗可能取走暂存链接并在小窗里跳会话 | 主进程按 `event.sender` 只认主窗；渲染层在 `/pip` 不初始化 |
| C | §4.2.2 | `findDeepLinkInArgv(undefined)` 会抛异常，既有用例 `emitApp('second-instance')` 不带 argv | 非数组直接返回 `null`，并补回归用例 |
| D | §4.6 | 安卓 `intent://` 无 fallback，未安装 App 时标签页被带走，失败态在原页面渲染不出来 | 带 `S.browser_fallback_url`；尝试记录进 `sessionStorage`，回访时直接显示失败态 |
| E | §4.6 | 1.5 秒判定窗口对冷启动偏短；成功判定会被浏览器确认框误触发 | 窗口放宽到 3 秒，失败文案不把话说死；成功判定维持现状并写入风险表 |
| F | §4.1 | Java 用 `getPathSegments()` 判定，与正则口径不一致（`Uri` 会吞尾斜杠、归一大小写） | 改为对链接原串跑同一条正则；对照样例补尾斜杠等用例 |

另外两处范围收敛：Linux 不是发布目标，验收与协议注册说明里不再与 Windows 并列；开发联调开关需传全三参，否则注册的是裸 `electron.exe`（§4.2.1）。工作量仍为约 2 人日（安卓减少、渲染层增加，互相抵消）。

## 10. 实施记录（2026-12-27）

已按本方案实施。下表是实现与 §4 伪代码的差异——除第一行是伪代码自身的 bug 外，其余都是实现期的细化，不改变 §0 的任何决策；上文各节已同步成与实现一致。

| 位置 | 伪代码 | 实际实现 | 原因 |
|---|---|---|---|
| §4.2.2、§4.2.3 | `findDeepLinkInArgv` 返回解析后的数字，而 `queueDeepLink(raw)` 内部还会再解析一次 | `findDeepLinkInArgv` 返回命中的**原串**，统一由 `queueDeepLink` 解析 | 伪代码自相矛盾：数字再解析必得空，冷启动与 `second-instance` 两条入口会全部失效。主进程用例首轮即暴露 |
| §4.2.3 | 取暂存的 handler 直接读 `event.sender` | 先取 `event && event.sender` | 既有用例的假 event 为 `null`，顺便让「无来源」与「非主窗」走同一分支 |
| §4.4 | 已登录分支先 `resolveNavigateSessionTarget` 再 `navigateToSession`，按根会话路径判落地 | 直接用 `navigateToSession`，`try / finally` 清暂存 | 同一份会话详情不必请求两次；暂存的唯一职责是「导航在途时页面被整页重载」，导航有结果即清除 |
| §4.4 | `api?.onAppOpenSession && typeof api.takePendingOpen === 'function'` | 两个都判 `typeof === 'function'` | 与 `useDesktopShell.shellApi()` 同口径 |
| §4.6 | `resolveOpenInClientTarget` 入参没有登录态 | 增加 `loggedIn` | 任务页本身要求登录，但验收口径单列「未登录不渲染」，显式入参便于逐分支覆盖 |
| §4.6 | 唤起动作内联 `window.location.href = href` | 抽成 `launchOpenInClient(href)` | jsdom 不能真正导航，用例需要替身；不给组件加测试用 prop，避开 Vue 函数型 prop 的默认值语义 |
| §4.6 | 未写组件卸载行为 | 卸载时撤监听并清掉在途的尝试记录 | 见 §4.6；不清会让回到同一任务页被误判成「被带回」 |
| §5 阶段三 | `bash build-apk.sh --dry-run` 过一遍构建 | 开发机未跑该脚本，改做定向编译 | 脚本即使 `--dry-run` 也要求 keystore（只在构建机上有），且开发机 SDK 缺 `android-35` 平台。用 `javac -Xlint:all` 对新插件做定向编译（已装的 `android.jar` + 按 Capacitor 7.6.8 源码签名写的 `Plugin` / `JSObject` / 注解桩），零告警；完整构建留给发版流程 |

验证（开发机为 Windows）：

- `cd desktop && npm run build`：`vue-tsc -b` 零错误，`vite build` 通过，`check-main-chunk` 与 `check-dynamic-imports` 两个守卫通过。
- `cd desktop && npm run test:unit`：vitest 全过（新增 38 条——契约对拍 3、`openInClient` 8、`useAppDeepLink` 13、提示条组件 14）；Electron `node --test` 新增 17 条全过。
- 安卓只有定向编译。§8 的真机实测项都还没做，发版前需在 Windows、macOS、安卓真机各过一遍 §2.3。
