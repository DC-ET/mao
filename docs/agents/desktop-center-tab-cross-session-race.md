# 桌面端中心 Tab：跨会话打开页签的时序陷阱（浏览器直播 chip 为例）

## 现象

在 A 会话点输入框上方的「浏览器」chip：会话被切到 B 会话，浏览器 Tab 却没开；手动切回 A 再点一次才正常。另外，只要有一个会话用过浏览器，所有进行中的会话都亮起同一个「浏览器」入口，点开都进同一个 Tab。

## 根因（两条独立）

1. **入口绕了主进程一圈，撞上「路由已切、会话未激活」的竞态**
   点击只调 `electronAPI.browserLive.expand()`（不带 sessionId）→ 主进程 `browserLive.cjs` 的 `expandToTab()` 用 hub 自己的 `activeSessionId`（最近活跃直播）回发 `browser-live-expand { sessionId }` → `App.vue` 先 `router.push('/tasks/<sid>')` 再派发事件。
   但 `sessionStore.activeSessionId` 是在 `TaskView.loadSession()` 里 `await api.get('/sessions/:id')` **之后**才切；`useCenterTabs` 的 `currentSessionId` 又靠 `watch(activeSessionId)` 异步同步。于是 `openBrowserLiveTab()` 里的 `getSessionState()` 拿到的仍是旧会话，Tab 被写进旧会话并写脏它的 `localStorage` 激活态记录，目标会话里只有 `chat`。
   只在「不在该会话的任务页点击」时触发，所以在对应会话里点是正常的——这就是「有时」的来源。

2. **chip 用全局 `hasAnyLive`**
   `showBrowserLiveChip = hasAnyLive || 本会话回放可用`，任一会话直播就让所有会话亮同一个入口；Tab 又渲染 `<BrowserLiveView>` 时不传 sessionId（跟随 hub 最近活跃直播），于是点哪个会话都落到同一场。

## 修法（已落地）

- `Tab` 增加 `browserLiveSessionId`；`openBrowserLiveTab(liveSessionId?)` 支持显式会话；新增**模块级** `openBrowserLiveTabFor(sid, liveSessionId)`，直接从模块级 Map 取状态，不依赖组件实例与 `currentSessionId`。
- `TaskView` 用 `provide('openBrowserLive', (liveSessionId) => openBrowserLiveTab(liveSessionId))` 把入口交给 `ChatPanel` / `SideChatPanel`，点击即在本会话建 Tab，画中画 hub 那条链路不再参与常规点击。
- `App.vue` 的画中画放大改为**先** `openBrowserLiveTabFor(target, target)` **再** `router.push`；`TaskView` 不再监听 `browser-live-expand`（该事件的生命周期 bug 是审计问题 29 的另一半）。
- chip 改会话级：`本会话 isLive || 本会话回放可用`；其他会话在直播时另出文案明确的「其他会话浏览器运行中」，点击先用 `openBrowserLiveTabFor` 建 Tab 再跳路由。
- `CenterTabContainer` 把 `activeTab.browserLiveSessionId` 传给 `BrowserLiveView`，Tab 内画面不再靠「谁最近产帧」。

## 可复用的判断

- 凡是「主进程 / 全局事件 → 决定在哪个会话开 Tab」的链路，都不要在 `router.push` 之后依赖 `activeSessionId`：它要等会话详情请求回来。要么显式传会话 id，要么改成模块级按 id 落表。
- `useCenterTabs` 的 `getSessionState()` 无参调用隐含「当前会话」，脱离 TaskView 上下文（App.vue、路由切换中）必须用带 sid 的模块级函数。
- 页面级 chip 的可见性一律用会话级条件；要用全局条件时必须换文案，不能让用户以为那是自己会话的入口。

## 验证

`cd desktop && npm run build`（vue-tsc 全量）＋ `npx vitest run`，289 个文件 / 2988 个用例通过。回归用例：`useCenterTabs.test.ts`（显式会话落表、旧会话不被污染、重复打开只激活）、`browser-live-chip-order.test.ts`（chip 会话级、点击不再走 hub expand、跨会话先建 Tab 后跳路由）。
