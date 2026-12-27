# 提案：会话深链唤起客户端 —— `mao://tasks/{id}` 协议与「在客户端中打开」

> 收件箱拆除后（0.0.546），面向人的站外触达只剩飞书 / 钉钉 / 邮件推送（出站订阅面向系统），飞书 / 钉钉卡片的落点都是「会话详情」——由 `createSessionDetailUrlResolver` 统一生成的 `{站点根}/tasks/{id}` 网页地址。点开它落在系统浏览器：装了桌面客户端或安卓 App 的用户每次都被带离自己常用的客户端，要么在浏览器里重新登录，要么同一个任务在两个界面各开一份。协议地基其实已埋下一半——安卓壳注册了 `mao://` scheme，但注释写明「壳不解析参数」，只用来把 App 拉回前台；Electron 主进程没有注册协议处理器，`second-instance` 只唤起窗口、启动参数直接丢弃。而 Electron 早有「主进程 → 渲染层打开会话」的现成通道（托盘菜单在用），安卓也有「原生事件 → 前端监听」的自研插件先例。本提案补一个**严格受限的会话深链契约**和一条浏览器端轻提示；IM 卡片链接保持不变，零后端改动。

- 状态：已立项（2026-12-27 已实施，待发版：协议注册与安卓解析需随新安装包 / 新 APK 生效）
- 日期：2026-12-26
- 技术方案（已评审·修订稿，已按其实施）：[docs/plan/2026-12/2026-12-26-session-deep-link-technical-design.md](../../plan/2026-12/2026-12-26-session-deep-link-technical-design.md) —— 相对本提案修正了 4 处口径（Electron 改用专用通道而非「渲染层零改动」、协议注册按平台分工、打开会话统一走 `navigateToSession`、深链不携带站点），见该文档 §0「与提案的差异」；评审明细见其 §9，实现与伪代码的差异及验证情况见其 §10
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：小-中（约 2 人日；0 迁移；0 后端；Electron main + 打包配置 + 单测，安卓新增 1 个自研插件约 30 行 + `MainActivity` 1 行，渲染层深链处理约 80 行，Web 提示条约 100 行；协议注册与安卓解析需随新安装包 / 新 APK 生效）
- 关联：`backend-ts/src/feishu/progress-card.ts`（会话详情链接 :113-145）、`desktop/electron/main.cjs`（单实例 :44-58、托盘打开会话 :1249-1259）、`desktop/src/composables/useDesktopShell.ts`（`onTrayOpenSession` :38-57）、`android/android/app/src/main/AndroidManifest.xml`（`mao` scheme 与「壳不解析参数」注释 :28-37）、`desktop/src/utils/app-return.ts`（`mao://return` 现状 :1-7）

## 1. 背景与现状

| 场景 | 现状 | 代码证据 |
|---|---|---|
| 「会话详情」链接 | 统一 `{站点根}/tasks/{id}` 网页地址，飞书 / 钉钉卡片共用同一解析器 | `feishu/progress-card.ts:113-121`（`feishuSessionDetailUrl`）、`:137-145`（`createSessionDetailUrlResolver`）、`app-lifecycle.ts:53-60` |
| 桌面会话路由 | `/tasks/:sessionId`；未登录由路由守卫转登录并带回跳地址 | `desktop/src/router/index.ts:79`、`desktop/src/utils/login-redirect.ts:12-42` |
| Electron 协议入口 | 未注册协议处理器；`second-instance` 只还原并聚焦窗口，argv 被忽略；无 `open-url` 处理 | `electron/main.cjs:44-58`；`main.cjs` 内 `setAsDefaultProtocolClient` / `open-url` 零命中 |
| Electron 打开会话通道 | 托盘菜单点会话 → `tray-open-session` → 渲染层 `router.push('/tasks/:id')`（边路任务另走 `openSideTaskTabFor`） | `electron/main.cjs:1249-1259`、`electron/preload.cjs:207`、`composables/useDesktopShell.ts:38-57` |
| 安卓 `mao://` | 已声明 VIEW + BROWSABLE 的 intent-filter，但「壳不解析参数」，只把 App 带回前台（`mao://return`）；`MainActivity` 为 `singleTask` | `AndroidManifest.xml:28-37`、`desktop/src/utils/app-return.ts:1-7` |
| 安卓原生 → 前端事件桥 | 自研插件已用 `notifyListeners` → 前端 `addListener` 模式 | `MainActivity.java:173-176`（插件注册）、`BackNavPlugin.java:43`、`TaskIndexPanel.vue:1477/:1518` |
| Web 端平台探测 | 「下载客户端」入口已能区分桌面 / 手机浏览器，Electron / 安卓壳不显示 | `desktop/src/utils/client-download.ts:127-138`、`components/common/TopNav.vue:73-120` |
| 外链打开 | 三端统一 `openExternalUrl`（Electron IPC / 安卓插件 / Web 新标签） | `desktop/src/utils/capacitor.ts:19-47` |

## 2. 目标 / 非目标

**目标**

1. **深链契约**：只认 `mao://tasks/{sessionId}`（`sessionId` 为正整数）。其余 `mao://` 路径不在契约内，行为与现状一致（安卓只是回到前台，Electron 忽略）。
2. **Electron 接入**：注册 `mao` 协议；macOS 走 `open-url`，Windows / Linux 从冷启动 argv 与 `second-instance` 携带的 argv 里取协议串。解析命中后调用与托盘菜单**完全相同**的 `tray-open-session` 通道——渲染层零改动；未登录时由既有路由守卫转登录，登录后回跳到 `/tasks/{id}`。
3. **安卓接入**：在自研插件里解析 VIEW intent 的路径，命中契约后 `notifyListeners('openSession', { sessionId })`；前端在 `isAndroidCapacitor()` 守卫下监听并 `router.push('/tasks/{id}')`。旧 APK 不认识新路径，点击后只是回到前台，与现状等价。
4. **浏览器端「在客户端中打开」**：用浏览器访问 `/tasks/:id`、且不在 Electron / 安卓壳内时，顶栏下方出现一条可关闭的轻提示「已安装 Mao 客户端？在客户端中打开」。点击后：桌面触发 `mao://tasks/{id}`；安卓 Chrome 用 `intent://tasks/{id}#Intent;scheme=mao;package=cn.etarch.mao.app;end`。1.5 秒内页面没有失焦或隐藏即视为未唤起，提示条就地变为「未检测到客户端」并提供「不再提示」。
5. **卡片链接不变**：飞书 / 钉钉卡片与推送里的地址仍是 https 站内地址，纯浏览器用户零感知。

**非目标**

- 不改任何卡片 / 通知里的链接，不做用户级「链接打开方式」偏好，不做服务端重定向中转页。
- 不做 App Links / Digital Asset Links 式的 https 自动唤起（要往站点根放校验文件，且校验可达性不可控）。
- 不覆盖分享页、设置页、定位到具体消息等其它深链形态。
- 不新增后端端点、迁移、契约；不改 `tray-open-session` 的载荷与渲染层处理。
- 不做「电脑上打开、手机上继续」的跨设备接力。

## 3. 与已落地 / 已否决方向的边界

| 方向 | 本提案为何不是它 |
|---|---|
| 运维事件 IM 推送（批次 35 已立项） | 它让卡片带上处置链接；本提案只接住这些链接的落点，不碰推送本身 |
| 多会话并行状态可见性（批次 29 已落地） | 那是「哪里在等我」的可见性；本提案是看到之后「回到任务」的入口 |
| Electron 壳补完（批次 16 已落地） | 那是托盘 / 快捷键 / 自启 / 通知；本提案是壳的协议入口，并复用它建好的打开会话通道 |
| 通知静默与投递路由（批次 35 否决） | 不涉及投递路径、偏好与静默 |
| 登录会话与设备治理（批次 30 否决） | 不涉及设备与会话治理；未登录只沿用既有登录回跳 |

## 4. 方案设计

- **契约解析**：`parseAppDeepLink(raw)` 纯函数，要求 host 为 `tasks`、路径恰为一段正整数，不允许 query / hash / 用户信息 / 多余路径段，返回 `{ sessionId }` 或 `null`。`mao://return` 等既有用法不进契约、行为不变。
- **Electron**：electron-builder `protocols` 声明 `mao`（macOS 写入 Info.plist 的 URL types，Linux 由 .desktop 的 scheme handler 承接），运行时再调 `app.setAsDefaultProtocolClient('mao')` 兜底。macOS 的 `open-url` 可能早于 app ready：先暂存，主窗 `did-finish-load` 后再经 `sendToRenderer('tray-open-session', { sessionId })` 发出；Windows / Linux 从 `process.argv` 与 `second-instance` 回调的 argv 中挑出第一个命中契约的参数，其余参数忽略。
- **安卓**：自研插件实现新意图回调（Capacitor `Plugin` 基类的 `handleOnNewIntent`，落地时按当前 Capacitor 版本核对签名）并在首次加载时读取启动 intent；`singleTask` + 既有 intent-filter 已保证唤起复用现有实例，不重建页面。命中契约才发事件，其余路径静默。
- **Web 提示条**：只在 `/tasks/:id` 路由、非 Electron、非安卓壳时渲染；桌面 / 安卓按 `detectClientPlatform()` 与 UA 区分。唤起结果用 `window` 的 `blur` 与 `visibilitychange` 判定；「不再提示」按浏览器本地记忆（按版本重置一次）。
- **回归控制**：渲染层 Electron 路径不新增任何代码；安卓新增监听挂在 `isAndroidCapacitor()` 守卫内，Web / Electron 不受影响；提示条为纯新增挂载点，不改动 TopNav 既有入口。

## 5. 改动面

| 端 | 改动 |
|---|---|
| desktop/electron | 协议注册与 `protocols` 打包配置；`parseAppDeepLink` 纯函数；`open-url` / argv / `second-instance` 接线；`mainShell.test.cjs` 补用例 |
| android | 自研插件扩展 intent 解析与 `openSession` 事件；需出新 APK |
| desktop | `parseAppDeepLink` 复用同一实现（或共享到 `utils/`）；安卓监听约 20 行；「在客户端中打开」提示条组件 |
| backend-ts / admin / agent-cli | 无 |
| 文档 | `skills/mao-cli/reference/electron.md`、`android.md` 补深链说明；`feishu-bot.md` / `dingtalk-bot.md`「会话详情」处补一句可唤起客户端；`changelog/unreleased/` 碎片 |

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 飞书 / 钉钉内置浏览器对自定义 scheme 的策略不受控 | 不依赖其行为：卡片链接不变，提示条用「是否失焦」判定结果，未唤起就明说并允许永久关闭 |
| 未升级的客户端没有注册协议，点了没反应 | 同上，提示条会转成「未检测到客户端」；最坏情况与现状完全一致 |
| 深链被当成开放重定向 | 契约只携带会话 id，不接收任意 URL / 路径；归属校验仍走既有会话接口 |
| 多参数 / 冷启动时序 | 解析只取第一个命中项；窗口未就绪时暂存，加载完成再补发 |
| 提示条打扰 | 默认只在任务页出现一次；可关闭、可「不再提示」 |

## 7. 测试要点

1. 解析：`mao://tasks/123` 命中；`mao://return`、`mao://tasks/`、`mao://tasks/12x`、带 query / hash / 多段路径均不命中。
2. Electron：Windows / Linux 模拟 argv（冷启动与 `second-instance`）各触发一次 `tray-open-session`；macOS 模拟 ready 前的 `open-url`，窗口加载后补发；非契约参数不触发。
3. 未登录唤起：落登录页，登录后回到 `/tasks/{id}`。
4. 安卓：新 APK 打开指定会话且不重建页面；`mao://return` 仍只是回到前台；旧 APK 点击 `mao://tasks/{id}` 仅回前台、不报错。
5. Web：Electron / 安卓壳内不渲染提示条；浏览器内点击后失焦 → 提示条收起；模拟未失焦 → 显示「未检测到客户端」；「不再提示」后不再出现。
6. 回归：`cd desktop && npm run build`；托盘打开会话、登录回跳既有用例全绿。
