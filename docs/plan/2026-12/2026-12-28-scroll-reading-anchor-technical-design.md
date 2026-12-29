# 上滑阅读态滚动锚定技术方案（视口上方高度变化不跳走）

- 日期：2026-12-28 · 状态：已实施（2026-12-28）· 2026-12-28 评审修订（重映射对齐基准、完成态 footer/thinking、handleScroll 插入点、reconcile 语义等）· 2026-12-29 修复（重映射目标 Markdown 正文异步渲染未完成时先等待就绪，不按空正文对齐）
- 背景：Agent 执行完成时会自动折叠执行过程（`activeRound` → 历史折叠轮）。用户此时已上滑正在阅读最终回复，折叠会把视口上方的执行步骤高度瞬间减掉，正文被顶到视口上方；若减掉的高度大于用户距底距离，浏览器钳制 `scrollTop` 后还会触发跟随复位，看起来像「自动滚到底部」。
- 关联代码（行号对应 `main@1771585a`，2026-12-28 拉取）：
  - `desktop/src/composables/useChatScroll.ts`（`:45` `useChatScroll`、`:52` `userScrolledUp`、`:127` `pinPrependAnchor`、`:146` `restorePrependPin`、`:173` `compensateOlderLoad`、`:197` `trackPrependPinOnScroll`、`:280` `reconcileFollowState`、`:297` `writeBottom`、`:331` `scrollToBottom`、`:354` `resumeFollow`、`:372` `restoreAfterActivate`、`:440` `handleMarkdownRendered`、`:536` `handleScroll`、`:561` `contentShrank`、`:623` `scrollToMessage`、`:647` `bindObservers`、`:652` `ResizeObserver`、`:666` `MutationObserver`）
  - `desktop/src/composables/useMessageRounds.ts:361-369`（最终回复落库且无 live 消息后 `activeRound` 归 `null`）
  - `desktop/src/components/chat/ChatRoundList.vue:2`（历史轮次始终折叠）、`:166`（当前轮次执行中平铺）、`:45`（`已执行 N 个步骤` 折叠按钮）、`:49/:599`（`.steps-detail`）
  - `desktop/src/components/chat/ChatPanel.vue:1298`、`desktop/src/components/chat/SideChatPanel.vue:1638`（`.messages { overflow-anchor: none }`）
  - `desktop/src/components/chat/ChatPanel.vue:538`、`SideChatPanel.vue:1043`、`SubagentChatPanel.vue:281`（三个面板共用 `useChatScroll`）
  - `desktop/src/components/chat/MessageBubble.vue:2-5`（根节点 `:id="messageDomId"` 与 `message-bubble` class）、`:485-489`（`msg-<id>`）
  - `desktop/src/composables/useChatScroll.test.ts:770-913`（现有上拉锚点测试与布局桩）

## 0. 结论与拟定决策

本方案只做**第一层：通用视口锚定**——用户上滑阅读期间，`useChatScroll` 持续记住视口顶部正在看的那条内容；任何布局变化（自动折叠、手动展开/收起上方的步骤、上方图片/Markdown 迟到撑高、压缩分隔线插入等）导致上方高度变化后，把同一条内容拉回原视口位置。用户在底部跟随时（`userScrolledUp === false`）行为保持不变，仍自动贴底。

| # | 议题 | 拟定结论 |
|---|---|---|
| D1 | 改动范围 | 只改 `desktop/src/composables/useChatScroll.ts` 及其单测。不改 `ChatRoundList.vue` 的折叠模板/触发时机，不改 `useMessageRounds.ts`，不改 `.messages { overflow-anchor: none }`，不做第二层「正在读过程本身则不折叠」。 |
| D2 | 锚点模型 | 仅在上滑阅读态（`userScrolledUp === true`）维护一个「阅读锚点」：视口顶部第一个与视口相交的内容直接子元素，以及它相对容器顶边的偏移。 |
| D3 | 锚点字段 | `node`（元素引用）、`id`（稳定标识，如 `msg-<id>`）、`offset`（`rect.top - 容器 top`，节点路径按它对位）、`bottomOffset`（`rect.bottom - 容器 top`，metrics 刷新用）、`contentBottomOffset`（气泡「正文下沿」偏移，重映射按它对位）、`tailBubble`（捕获时是否为最后一个 `.message-bubble`）、`distanceFromBottom`（距底距离）、`index`（仅用于下次捕获的扫描起点）、`awaitingContent`（重映射目标正文仍在异步渲染，等待就绪）。 |
| D4 | 采集时机 | 上滑态下每次被接受的 `scroll` 后重采；`stopFollowing()` / `pauseFollow` 立即采；`restoreAfterActivate()` 回写阅读位置后采；`scrollToMessage()` 定位后采。 |
| D5 | 释放时机 | `resumeFollow()`、滚回底部（`userScrolledUp` 复位，含 `reconcileFollowState()` 复位时）、`beginRestore()` / `cancelRestore()`、`dispose()`、容器重建切换、锚点解析失败时释放。 |
| D6 | 还原优先级 | ① 原节点仍连接且仍在容器内 → 用原节点，按**顶边**对齐；② 节点断开但 `id` 非空 → 在容器直接子元素中按同名 `id` 重找；③ 节点断开、找不到同名 `id`、且捕获时 `tailBubble` 为真 → 用新的最后一个 `.message-bubble`，再没有气泡则退到保持 `distanceFromBottom`；**②③ 重映射到新节点时一律按「正文下沿」对齐**（旧 `contentBottomOffset`，见 §3.2/§3.4），同时吸收完成态新增的 `.message-footer` 与 `hide-thinking` 收起的 thinking 段；若目标气泡正文还在异步渲染（`data-md-pending`，首帧高度 ≈ 0）则**先不写 scrollTop、不重采锚点**（`awaitingContent = true`），等渲染完成（RO / `mao:markdown-rendered`）再按旧 `contentBottomOffset` 绝对对齐；④ 都不行 → 释放锚点、不做补偿（保持现状，交给第二层）。 |
| D7 | 触发点与顺序 | `ResizeObserver`、`MutationObserver`、`handleMarkdownRendered()`、loadOlder settle、`handleScroll()` 的收缩分支统一先 `restoreReadingAnchor()`；RO / MO / `handleMarkdownRendered` 随后照常 `reconcileFollowState()` / `scheduleFollow()`（补偿成功时距底已还原，reconcile 只在真的贴底/不足一屏时复位，**不**因补偿成功而跳过）；`handleScroll()` 的收缩分支在 restore 返回 true 时调一次 `reconcileFollowState()`、`syncBaseline`、`noteVisiblePosition` 并提前 return，跳过其后的无条件贴底复位（`:556-558`）、`contentShrank` 分支（`:561-571`）、手势判定与上拉分页。 |
| D8 | 与现有 `prependPin` 的关系 | `pinPrependAnchor` / `restorePrependPin` / `trackPrependPinOnScroll` 升级合并为通用阅读锚点（本来就只在 loadOlder 时建一次，口径相同）；`compensateOlderLoad` 的「按 scrollHeight 差兜底」保留，供无锚点时使用。 |
| D9 | 写 scrollTop 的约定 | 复用 `restorePrependPin` 的做法：`programmatic = true` → 一次写 `scrollTop` → `syncBaseline(el)` → 更新 `savedScrollTop` → `requestAnimationFrame` 复位 `programmatic`。 |
| D10 | 失败与降级 | 无布局 API（node 测试桩）、无子元素、锚点解析失败一律 no-op 或释放，不抛错；无锚点时的既有跟随/复位判据保持原样。 |
| D11 | 与第二层的边界 | 用户正在阅读的若是**被折叠掉的执行步骤本身**，内容已从 DOM 移除，第一层无法保留（锚点节点断开且非 `tailBubble` 时释放、不做补偿；若收缩把 `scrollTop` 钳到新底，仍按既有逻辑复位到跟随，与现状一致）；「不折叠正在读的步骤」属于第二层，本方案不做。 |

## 1. 问题与现状

### 1.1 复现链路

1. 执行中：`activeRound` 存在，`ChatRoundList.vue:166` 的当前轮模板把步骤（工具调用/思考）与最终回复平铺展示，全部计入 `.messages` 的高度。
2. 完成：最终回复已落库且没有仍在流式的临时气泡，`useMessageRounds.ts:369` 让 `activeRound` 返回 `null`；这一轮转入 `historyRounds`，`ChatRoundList.vue:2-45` 默认折叠——步骤区塌成一行 `已执行 N 个步骤`，高度差 H 全部位于最终回复上方，且在一帧内完成，没有过渡。
3. `.messages` 显式设置 `overflow-anchor: none`（`ChatPanel.vue:1298`、`SideChatPanel.vue:1638`，防止上拉加载历史时把视口粘在底部），浏览器滚动锚定被关闭，不会替我们补 `scrollTop`。
4. `useChatScroll` 只有「上方撑高」的补偿（`pinPrependAnchor` / `restorePrependPin`，且只在 `loadOlder` 时建立），没有「上方收缩」的补偿：`scrollTop` 数值不变，上方少了 H px → 正在看的正文整体上移 H px。
5. 若 H 大于距底距离，浏览器先把 `scrollTop` 钳到新底部；接着下面任意一条都会把跟随打开，`scheduleFollow()` / `writeBottom()` 写到底部——表现为「自动滚到底部」：
   - `handleScroll` 顶部与手势窗口无关的「真·贴底」复位（`:556-558`，只看 `distanceFromBottom <= 2`，钳制后必然命中）；
   - 手势窗口内的 `contentShrank` 分支（`:561-571`）；
   - `ResizeObserver` 回调里的 `reconcileFollowState()`（`:280-296`，距底 ≤ 2px 或不足一屏就复位 `userScrolledUp`）。

### 1.2 现有滚动机制盘点

| 机制 | 位置 | 作用 | 本次关系 |
|---|---|---|---|
| `userScrolledUp` | `:52` | 上滑阅读态 / 底部跟随态的唯一状态 | 锚点只在此为真时工作 |
| 手势判定与 `stopFollowing` | `:270`、`:500-535` | 滚轮/触摸/键盘/指针上滑 → 停止跟随 | 进入上滑态时触发锚点采集 |
| `prependPin` 锚点 | `:127-220` | 上拉加载历史前记下视口顶上那条，上方插入/撑高后拉回 | **升级合并**为通用阅读锚点（D8） |
| `reconcileFollowState` | `:280` | 布局变化后校准是否还在底部（收缩到不足一屏/贴底时复位按钮） | 必须在锚点补偿之后调用；补偿成功时距底已还原，只在真的贴底/不足一屏时复位 |
| `writeBottom` / `scheduleFollow` | `:297-330` | 跟随态贴底 | 不变 |
| `ResizeObserver` / `MutationObserver` | `:647-678` | 子元素尺寸变化 / 直接子元素增删的统一入口 | 统一先 `restoreReadingAnchor()` 再 reconcile/schedule |
| `handleMarkdownRendered` | `:440` | Markdown 异步渲染完成 | 同上 |
| `restoreAfterActivate` / `cancelRestoreAfterActivate` | `:372-405` | KeepAlive 切回恢复阅读位置 | 恢复后采集锚点（上滑态分支） |
| `programmatic` / `syncBaseline` / `savedScrollTop` | `:58-70`、`:214` | 抑制程序写入产生的 scroll 事件、维护基准 | 补偿写回沿用同一套约定 |

### 1.3 为什么不能只靠原生 `overflow-anchor`

- 两处 `.messages` 明确设为 `none`，是为了解决「往下补后续轮次时浏览器把视口粘到新底部」的历史问题，放开会回归旧 bug。
- 自动折叠的切换会让 `activeRound` 与 `historyRounds` 两套模板整子树重建（流式临时气泡 `msg_<ts>_assistant` 还会变成持久化数字 id），Chromium 的原生锚定在锚点节点被移除后会自行重选，选区不可控，且 node 环境/单测无法断言。
- 仓库已经有一套自研锚点（`prependPin`），升级它比切换浏览器默认行为风险小、可测试。

## 2. 目标与非目标

### 2.1 做什么

1. `useChatScroll` 维护一个上滑阅读态锚点（D2/D3），覆盖三类变化：
   - 自动折叠执行步骤（视口上方收缩）；
   - 手动展开/收起上方任意 `已执行 N 个步骤`（上方撑高/收缩）；
   - 上方图片 / Markdown / 高亮迟到撑高、压缩分隔线插入等所有「视口上方高度变化」。
2. 还原后视口位置误差 ≤ 1px（现有 `restorePrependPin` 使用同一阈值），不改变 `userScrolledUp` 状态（仍显示「回到最新」按钮）。
3. 折叠发生在视口下方（用户在看更早历史）时不做任何滚动写入（偏移差为 0）。
4. 跟随态（`userScrolledUp === false`）完全保持现有行为。
5. 三个复用 `useChatScroll` 的面板（主会话 / 边路 / 子代理）一次生效。

### 2.2 明确不做

- 不改折叠触发时机、折叠模板、`roundsExpanded` 默认值；不做第二层「正在读折叠段本身时不自动折叠」。
- 不改 `overflow-anchor: none`；不引入 CSS 滚动锚定。
- 不改 `reconcileFollowState` / `handleScroll` 在**无锚点**或**跟随态**下的既有判据（现有「内容收缩到不足一屏复位按钮」等用例必须继续通过）。
- 不改 `scrollToBottom` / `resumeFollow` / 分页加载（loadOlder / loadNewer）的行为与契约。
- 不改 `ChatPanel` / `SideChatPanel` / `SubagentChatPanel` / `ChatRoundList` / `useMessageRounds` / 后端 / `@mao/contracts`。
- 不做折叠动画；不做滚动条显隐变化。

### 2.3 验收口径

| 场景 | 期望 |
|---|---|
| 上滑停在最终回复中部，Agent 完成触发自动折叠 | 正在看的正文在视口内位置不变（≤1px）；仍处于上滑态，「回到最新」按钮保持可用；不跳底 |
| 上滑停在最终回复靠近底部处（折叠高度大于距底距离），触发折叠（浏览器会把 scrollTop 钳到新底） | 先按锚点补回原阅读位置，不触发跟随复位、不滚到底 |
| 停在最终回复的任意位置，其中包含流式气泡换 id / 节点重建 | 按 id 重找或 `tailBubble` 兜底，按「正文下沿」对齐（不计完成态新增的 footer、吸收 thinking 收起），位置不变（≤1px） |
| 上滑停在更早历史，本轮折叠发生在视口下方 | `scrollTop` 不变，视口内容不动 |
| 上滑态手动展开/收起上方某个「已执行 N 个步骤」 | 阅读内容位置不变（向下展开时当前正文不被推走） |
| 上滑态上方图片/Markdown 迟到撑高（含 loadOlder 既有场景） | 与现有锚点行为一致，不回退 |
| 底部跟随时完成折叠 / 手动展开收起 | 仍贴底（现有 `writeBottom` 行为不变） |
| 点击「回到最新」/ 滚回底部 | 锚点释放，恢复跟随 |
| KeepAlive 切走到设置页再回来（上滑态） | 恢复离开时位置，且后续折叠仍有锚点保护 |
| 搜索定位到某条历史消息后发生上方高度变化 | 定位点保持，不被折叠拽走 |
| 用户正在阅读被折叠的执行步骤本身 | 第一层不保证（内容被移除）；不出现错误补偿、不抛错；若浏览器钳制到新底仍按既有逻辑回到跟随（与现状一致）；第二层另案 |

## 3. 方案设计

### 3.1 总体思路

把 `useChatScroll` 里「上拉加载历史时专用」的 `prependPin` 升级为一个一直存在的**阅读锚点**（`readingAnchor`），只在 `userScrolledUp === true` 时工作：

- 上滑态下，锚点记录「视口顶部第一个相交的内容直接子元素」以及它的视口偏移；
- 每次布局变化（`ResizeObserver` / `MutationObserver` / `handleMarkdownRendered` / `handleScroll` 的塌陷分支）都先调 `restoreReadingAnchor()`：若该内容因上方高度变化偏离了原偏移，就用一次 `scrollTop += delta` 把它拉回原处；
- 锚点节点仍在时（手动展开/收起、图片撑高等绝大多数场景）走几何对齐，位移为 0；自动折叠导致流式气泡被整棵替换时走降级规则（D6）；
- 底部跟随态（`userScrolledUp === false`）不建锚点、不还原，完全走现有 `scheduleFollow` / `writeBottom`。

数据流：

```
用户手势上滑 / pauseFollow / 定位 / 切回
        │
        ▼
stopFollowing() 或 handleScroll 接受滚动 ──► captureReadingAnchor(el)
        │
布局变化（RO / MO / markdown-rendered / handleScroll 收缩分支）
        │
        ▼
restoreReadingAnchor()  ── 节点/ id / tail 兜底 ──► scrollTop += delta（programmatic）
        │
        ├─► reconcileFollowState()（补偿成功则距底不变，不会误复位）
        └─► scheduleFollow()（仅跟随态生效）
```

### 3.2 数据结构与锚点选取

```ts
interface ReadingAnchor {
  node: HTMLElement
  /** 直接子元素的 id（MessageBubble 根节点为 msg-<id>）；无 id 为空串 */
  id: string
  /** 锚点顶边相对容器顶边（视口顶部）的偏移，通常 ≤ 0（元素顶部已滚出视口）；同一节点路径按它对齐 */
  offset: number
  /** 锚点下沿相对容器顶边的偏移（metrics 刷新用） */
  bottomOffset: number
  /**
   * 仅气泡锚点：气泡「正文下沿」相对容器顶边的偏移 —— .message-content 内 footer 前最后一个元素的底边
   * （无 footer 取 .message-content 最后一个元素；无该结构退到气泡底边）。
   * 节点被重建后的重映射按它对齐，自动吸收完成态新增的 .message-footer 与 hide-thinking 收起的 thinking 段。
   */
  contentBottomOffset: number
  /** 捕获时是否为容器内最后一个 .message-bubble（尾部兜底用；时点快照，不随后续 DOM 变化更新） */
  tailBubble: boolean
  /** 最近一次观测到的距底距离（尾部兜底再退路） */
  distanceFromBottom: number
  /** 捕获时在 el.children 中的下标，仅用于下一次捕获的扫描起点 */
  index: number
}
```

选取口径与现有 `pinPrependAnchor`（`:127-145`）保持一致并推广：

1. 只在 `userScrolledUp && !disposed && !positionFrozen && !loading && el.clientHeight > 0` 时采集；`typeof el.getBoundingClientRect !== 'function'` 或 `!el.children?.length`（node 测试桩）直接返回。**这里的 `loading` 是会话恢复加载（`beginRestore` 置位），不是 `loadOlder`**：`loadOlder` 挂起期间照常按 scroll 重采，正好取代被删掉的 `trackPrependPinOnScroll`（旧逻辑只在小幅滚动时改 `offset`，超出 80px 释放）。
2. 查找第一个与视口相交的直接子元素：从上次 `anchor.index`（没有则 0）出发，先向后找到第一个 `rect.bottom > rootTop + 1` 的候选，再向前回退到不满足该条件的前一个为止（前插/前删会让 index 漂移，必须双向局部调整；常见 O(1)，最坏 O(子元素数)）。跳过 `isPrependChrome`（`PREPEND_CHROME` 名单不变）与没有 `getBoundingClientRect` 的节点。
3. 计算 `offset = rect.top - rootTop`、`id = node.id || ''`、`bottomOffset = rect.bottom - rootTop`、`distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight`。
4. `contentBottomOffset = bubbleContentBottom(node) - rootTop`（仅 `node.classList?.contains('message-bubble')` 时按 §3.4 计算；非气泡锚点取 `bottomOffset`）。
5. `tailBubble`（时点快照）：`node.classList?.contains('message-bubble')` 且 `el.children` 里从后往前第一个 `.message-bubble` 就是 `node`（MessageBubble 根节点带 `message-bubble` class 与 `id="msg-<id>"`，见 `MessageBubble.vue:2-5/:485-489`）。
6. 找不到任何相交子元素（空列表/全部在视口上方）→ 释放锚点。

辅助 `refreshAnchorMetrics(el, anchor, node, rootTop)`：锚点保持对齐（delta ≤ 1）时刷新 `offset` / `bottomOffset` / `contentBottomOffset` / `distanceFromBottom`。流式正文在视口下方增长时（RO 回调）锚点顶边不动，只刷新这份 metrics（其中 `contentBottomOffset` 随气泡长高而增大，是尾部/重映射对齐的基准），不写 `scrollTop`。

### 3.3 采集与释放时机

| 时机 | 动作 | 说明 |
|---|---|---|
| `stopFollowing()`（`:265`） | 先置 `userScrolledUp = true`，再 `captureReadingAnchor(el)` | 滚轮/触摸/键盘上滑、`pauseFollow` 进入上滑态时先采一次；后续 `scroll` 会覆盖 |
| `handleScroll()` 被接受的滚动分支（非 `programmatic`、非恢复期，`:536` 起） | 判定结束后：`userScrolledUp` 为真 → `captureReadingAnchor(el)`；为假 → `releaseReadingAnchor()` | 每次用户滚动后锚点跟随最新视口；贴底复位时释放。位置见下方注意（须早于上拉分页早返回） |
| `reconcileFollowState()` 把 `userScrolledUp` 复位为 false 时（`:289`） | `releaseReadingAnchor()` | 跟随态不保留上滑锚点 |
| `restoreAfterActivate()`（`:372`） | `userScrolledUp` 分支写回 `savedScrollTop` 后，在同一个 `rAF` 里采集 | KeepAlive 切回后锚点立即可用 |
| `scrollToMessage()`（`:623`） | `scrollElementToMessage` 后的 `rAF` 里采集 | `stopFollowing` 已在定位前置上滑态；定位落稳后锚住该条 |
| `resumeFollow()`（`:354`） | `releaseReadingAnchor()` | 显式回到最新，随后贴底 |
| `beginRestore()` / `cancelRestore()` / `dispose()` / 容器重建 `watch(container)` | `releaseReadingAnchor()` | 会话切换/卸载不残留旧锚点 |
| 锚点解析失败（D6 ④） | `releaseReadingAnchor()` | 不保留失效引用 |

> 注意：`handleScroll` 的 `programmatic` 分支（`:546-550`）与恢复期分支保持提前返回，不得采集/覆盖锚点——程序写 `scrollTop` 不是用户阅读位置。
>
> - **采集点**放在 `syncBaseline(el); noteVisiblePosition(el)`（`:585-586`）之后、`if (loading || !userScrolledUp.value || el.scrollTop > 120 || !options.canLoadOlder()) return`（`:588`）之前：必须早于上拉分页的早返回，否则滚到顶部附近那次 scroll 采不到锚点。
> - `restoreAfterActivate()` 的采集写在 `apply()` 里写完 `scrollTop` / `savedScrollTop` 之后（同一 rAF，`programmatic` 尚未复位；`positionFrozen` 此时已清）；`scrollToMessage()` 的采集写在它现有的 rAF 里、`programmatic = false` 之前，并核对 `current === generation` 与 `userScrolledUp`。

### 3.4 还原算法

所有入口统一调用 `restoreReadingAnchor(): boolean`（返回 `true` 表示「有锚点且本次仍有效」）：

```ts
function restoreReadingAnchor(): boolean {
  if (disposed || positionFrozen) return false
  if (!userScrolledUp.value) { releaseReadingAnchor(); return false }
  const el = container.value
  const a = readingAnchor
  if (!el || el.clientHeight <= 0 || !a) return false
  if (typeof el.getBoundingClientRect !== 'function') return false
  const rootTop = el.getBoundingClientRect().top

  // ① 原节点仍连接且仍在容器内：按「顶边」对齐（手动展开/收起、图片撑高等绝大多数场景）
  if (a.node.isConnected !== false && (typeof el.contains !== 'function' || el.contains(a.node))) {
    const delta = (a.node.getBoundingClientRect().top - rootTop) - a.offset
    if (Math.abs(delta) > 1) applyReadingScroll(el, el.scrollTop + delta)
    refreshAnchorMetrics(el, a, a.node, rootTop)
    return true
  }

  // ②③ 节点被重建：按同名 id 重找；找不到且捕获时是最后一个气泡 → 新的最后一个 .message-bubble
  const target = findChildById(el, a.id) ?? (a.tailBubble ? findLastMessageBubble(el) : null)
  if (target) {
    // 新气泡的 Markdown 正文是异步渲染的：首帧 html 为空、高度 ≈ 0（根节点挂 data-md-pending）。
    // 这时按「正文下沿」对齐会算出巨大负 delta 被钳到 0（跳顶）并重采锚点丢掉位置：
    // 先保持旧锚点不动，等渲染完成（RO / mao:markdown-rendered）再来对齐。
    if (target.querySelector?.('[data-md-pending]') != null) {
      a.awaitingContent = true
      return true
    }
    a.awaitingContent = false
    // 重映射按「正文下沿」对齐：自动吸收完成态新露出的 .message-footer 与 hide-thinking 收起的 thinking 段
    const delta = (bubbleContentBottom(target) - rootTop) - a.contentBottomOffset
    if (Math.abs(delta) > 1) applyReadingScroll(el, el.scrollTop + delta)
    captureReadingAnchor(el) // 按新 DOM 重新锚定（新 id 已稳定）
    return true
  }
  if (a.tailBubble) {
    // 尾部兜底再退：连一个 .message-bubble 都没有了 → 保持距底距离
    const desired = el.scrollHeight - el.clientHeight - a.distanceFromBottom
    if (Math.abs(desired - el.scrollTop) > 1) applyReadingScroll(el, desired)
    captureReadingAnchor(el)
    return true
  }

  // ④ 节点消失且无从映射：释放锚点，保持现状（读的若是被折叠的步骤，交给第二层）
  releaseReadingAnchor()
  return false
}

function findChildById(el: HTMLElement, id: string): HTMLElement | null {
  if (!id) return null
  for (const child of Array.from(el.children ?? [])) {
    if ((child as HTMLElement).id === id) return child as HTMLElement
  }
  return null
}

function findLastMessageBubble(el: HTMLElement): HTMLElement | null {
  const children = Array.from(el.children ?? [])
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i] as HTMLElement
    if (child.classList?.contains('message-bubble') && typeof child.getBoundingClientRect === 'function') return child
  }
  return null
}

/** 气泡「正文下沿」（视口坐标）：.message-content 内 footer 前的最后一个元素（无 footer 取最后一个元素）的底边 */
function bubbleContentBottom(node: HTMLElement): number {
  const content = node.querySelector?.('.message-content') as HTMLElement | null
  if (!content) return node.getBoundingClientRect().bottom
  const children = Array.from(content.children ?? [])
  const footer = children.find(c => (c as HTMLElement).classList?.contains('message-footer'))
  const last = (footer ? footer.previousElementSibling : content.lastElementChild) as HTMLElement | null
  if (!last || typeof last.getBoundingClientRect !== 'function') return node.getBoundingClientRect().bottom
  return last.getBoundingClientRect().bottom
}

/** 写 scrollTop 的统一出口：与 restorePrependPin 同约定 */
function applyReadingScroll(el: HTMLElement, targetTop: number): void {
  programmatic = true
  el.scrollTop = targetTop // 越界由浏览器钳制
  syncBaseline(el)
  if (el.clientHeight > 0) savedScrollTop = el.scrollTop
  requestAnimationFrame(() => { if (!disposed) programmatic = false })
}
```

- **方向验证**：上方收缩 H（例如折叠前 `scrollTop=3000`、步骤高 `H=2000`），锚点元素上沿偏移从 `-200` 变成 `-2200`，`delta = -2000`，`scrollTop` 写回 `1000`，视口内文字不动。若用户原本停得更靠下、浏览器已把 `scrollTop` 从 4500 钳到新底 3200（折叠同样 2000px），锚点偏移差 `delta = -700`，`3200 + (-700) = 2500 = 4500 - 2000`，同样回到正确阅读位置。
- **折叠在视口下方**（读更早历史）：锚点元素位置不变，`delta = 0`，不写 `scrollTop`。
- **像素阈值**：沿用 `Math.abs(delta) <= 1` 视为已对齐，避免亚像素抖动反复写。
- **重映射对齐（D6 ②③）**：节点被重建（流式气泡换持久化 id、按 id 重找）时不再按顶边对齐——完成态同一气泡内部还会变两处：`.message-footer` 在末尾露出（`MessageBubble.vue:208`；active 模板传 `:show-copy="false"` 所以流式态没有，history 默认 `showCopy: true` 且 `!replyLive` 时出现）、history 最终回复 `:hide-thinking="true"` 会收起 active 时显示的 thinking 段（`ChatRoundList.vue:88` vs `:156`，active 传 `hideThinking` 默认 false）。改按「正文下沿」`bubbleContentBottom`（`.message-content` 内 footer 前最后一个元素 / 无 footer 取最后一个元素的底边）对齐旧 `contentBottomOffset`：footer 在基准下方不算进来，thinking 在基准上方被收起会体现为位移并被补回；下方新增的 `ChatDeliveryBar` / `FileChangePanel` 等兄弟元素也不会被算进来。
  - 不直接减 `footer.getBoundingClientRect().height`：`.message-footer` 带 `margin-top: 4px`（`MessageBubble.vue:1611-1615`）且会与前一元素的 margin 折叠，扣高度会差 0–4px，超过 1px 阈值。
  - 旧锚点是带 footer 的历史气泡（按 id 重映射）时同一公式仍成立：旧 `contentBottomOffset` 取的是 footer 前元素底边，新气泡同样取 footer 前元素底边。

### 3.5 与既有逻辑的接线（全部在 `useChatScroll.ts`）

| 位置 | 现状 | 改动 |
|---|---|---|
| `prependPin` 变量与 `pinPrependAnchor` / `restorePrependPin` / `trackPrependPinOnScroll`（`:127-220`） | loadOlder 专用：加载前记锚点、滚回新消息时偏移更新/释放 | 删除，并入 `readingAnchor` 与 `captureReadingAnchor` / `restoreReadingAnchor` / `refreshAnchorMetrics`（选取口径、`PREPEND_CHROME` 跳过保留；`trackPrependPinOnScroll` 的小幅滚动偏移更新/超出 80px 释放由「每次 scroll 重采」取代） |
| `compensateOlderLoad`（`:173-195`） | `prependPin` 存在走 `restorePrependPin`，否则按 `scrollHeight` 差补 | 先 `restoreReadingAnchor()`；返回 `true` 则不重复补；否则保留原高度差兜底（无锚点/测试桩场景） |
| `reconcileFollowState()`（`:280`） | 距底 ≤2px/无滚动范围 → 复位 `userScrolledUp` | 函数本体不动（仅在把 `userScrolledUp` 置 false 时补 `releaseReadingAnchor()`）；调用方保证先 `restoreReadingAnchor()`。补偿成功后距底回到原值，`!hasScrollRange` / 贴底的合法清理仍照常生效；`readingAnchor.awaitingContent` 为真（重映射目标正文未渲染完，当前高度只是临时态）时直接返回，避免误复位丢掉锚点 |
| `ResizeObserver` 回调（`:652-664`） | `restorePrependPin(); reconcileFollowState(); scheduleFollow()` | `restoreReadingAnchor(); reconcileFollowState(); scheduleFollow()`（不因 restore 返回 true 跳过 reconcile）；前置的 `clientHeight<=0 → freezePosition` 与 `positionFrozen` 守卫顺序不变 |
| `MutationObserver` 回调（`:666-677`） | `observeTargets(); restorePrependPin(); reconcileFollowState(); scheduleFollow()` | `observeTargets(); restoreReadingAnchor(); reconcileFollowState(); scheduleFollow()` |
| `handleMarkdownRendered()`（`:440-448`） | `restorePrependPin(); scheduleFollow(); if (restoring) settleRestore()` | `restorePrependPin` 换成 `restoreReadingAnchor`，其余不变 |
| `handleScroll()` 收缩前置分支（`:536-600`） | 顶部与手势窗口无关的「真·贴底」复位（`:556-558`）；手势窗口内 `contentShrank` 分支（`:561-571`）都会把 `userScrolledUp` 复位 | **插在 `programmatic \|\| (restoring && ...)` 早返回（`:546-553`）之后、`distanceFromBottom <= AT_BOTTOM_TOLERANCE` 无条件贴底复位（`:556`）之前**：`userScrolledUp && lastScrollHeight >= 0 && el.scrollHeight < lastScrollHeight - 2` 时先 `restoreReadingAnchor()`；返回 `true` → `reconcileFollowState(); syncBaseline(el); noteVisiblePosition(el); return`（视为布局产物：不判手势、不触发上拉分页、不走 `contentShrank` 分支）。返回 `false` 时按原逻辑继续（保持「内容收缩到不足一屏复位按钮」等既有行为）。**放在 `:556` 之前是关键**：钳制后 `distanceFromBottom` 已是 0，`:556-558` 会先把 `userScrolledUp` 置回 false |
| `handleScroll()` 正常分支末尾 | `syncBaseline; noteVisiblePosition;` 之后才是上拉分页早返回 | 在 `:585-586` 之后、`if (loading \|\| !userScrolledUp.value \|\| el.scrollTop > 120 \|\| !options.canLoadOlder()) return`（`:588`）之前：`userScrolledUp` 为真 → `captureReadingAnchor(el)`；为假 → `releaseReadingAnchor()` |
| `restoreAfterActivate()` / `scrollToMessage()` | 写回位置/定位后复位 `programmatic` | 在对应 `rAF` 里补 `captureReadingAnchor(el)`（仅 `userScrolledUp` 时生效；`scrollToMessage` 需核对 `current === generation`） |
| `resumeFollow` / `beginRestore` / `cancelRestore` / `dispose` / `watch(container)` | 清 `prependPin` 等 | 同步清 `readingAnchor` |

**为什么 `handleScroll` 也要先还原**：DOM 收缩后浏览器可能在 `ResizeObserver` 回调前就派发一次 scroll（`scrollTop` 被钳制）。若这次 scroll 直接走进现有的 `distanceFromBottom <= AT_BOTTOM_TOLERANCE` 无条件复位（`:556-558`）或 `contentShrank` 分支（`:561-571`），`userScrolledUp` 会在锚点补偿前被置回 `false`，接着 `scheduleFollow` 就贴底。提前到 `handleScroll` 里做「收缩 → 先还原锚点」，可覆盖浏览器时序差异；恢复成功后 `syncBaseline` + return，避免同一事件再触发 `loadOlder()`。成功路径里仍调一次 `reconcileFollowState()`：正常情况下补偿后距底已还原（不会复位），但补偿目标被浏览器钳制（实际已到底 / 内容已不足一屏）时能照旧把按钮清掉，不残留一个无滚动可做的「回到最新」。

### 3.6 性能与数值边界

- 锚点只在 `userScrolledUp === true` 时采集/还原；跟随态（绝大部分流式展示时间）零额外读取。
- 采集扫描从上次 `index` 向两侧局部调整，通常 1–2 次 `getBoundingClientRect`；`restoreReadingAnchor` 都是先读后写一次 `scrollTop`，不与现有 `programmatic`/rAF 机制叠加写入。
- 用户上滑阅读时流式内容继续在下方增长：RO 每帧触发 `restoreReadingAnchor`，`delta = 0` 时只更新 metrics（含 `contentBottomOffset`），不写 `scrollTop`，不打断阅读。
- 阈值统一用 1px（与现有 `restorePrependPin` 一致）；写入后重新读取实际 `offset`（被浏览器钳制时以实际值为准），避免反复尝试。重映射路径（按 id / 尾部兜底）同样先读后写，且以 `bubbleContentBottom` 为准，不再估算 footer 高度。

## 4. 改动文件清单

| 文件 | 改动 |
|---|---|
| `desktop/src/composables/useChatScroll.ts` | 新增 `ReadingAnchor` 与 `captureReadingAnchor` / `restoreReadingAnchor` / `findChildById` / `findLastMessageBubble` / `bubbleContentBottom` / `applyReadingScroll` / `refreshAnchorMetrics` / `releaseReadingAnchor`；移除 `prependPin` 专用实现并接入上表接线点 |
| `desktop/src/composables/useChatScroll.test.ts` | 新增「上滑阅读锚定」describe 与布局桩（见 §5） |
| `desktop/src/components/common/MarkdownContent.vue` | 正文已有内容但首帧 `html` 为空时在根节点挂 `data-md-pending`，供阅读锚点重映射等待正文渲染完成 |
| `changelog/unreleased/2026-12-28-scroll-reading-anchor.md` | 实施时补用户可见说明（“上滑查看回复时执行过程折叠不再把阅读位置跳走”） |

不改：`ChatRoundList.vue`、`useMessageRounds.ts`、`ChatPanel.vue`、`SideChatPanel.vue`、`SubagentChatPanel.vue`、`MessageBubble.vue`、`overflow-anchor: none`、后端、admin、`@mao/contracts`。三个面板共用 `useChatScroll`（`ChatPanel.vue:538`、`SideChatPanel.vue:1043`、`SubagentChatPanel.vue:281`），无需各自接线。

## 5. 测试与验证

### 5.1 单测（`desktop/src/composables/useChatScroll.test.ts`）

沿用 `:770-913` 的布局桩写法（mock `children`、`getBoundingClientRect`、`scrollHeight`、`scrollTop` 钳制、`stubResizeObserver`），新增：

| # | 用例 | 断言 |
|---|---|---|
| T1 | 上滑读历史，上方元素仍在但高度收缩 400px（`contentY -= 400`、`scrollHeight -= 400`）后触发 RO | `scrollTop` 减少 400（锚点偏移保持）、`userScrolledUp` 仍为 true |
| T2 | 上滑在最终回复附近（距底 < 折叠高度），DOM 收缩后浏览器把 `scrollTop` 钳到新底，`handleScroll` 收到钳制后的 scroll（`lastScrollHeight` 还是收缩前值） | 先按锚点还原到原阅读位置；`userScrolledUp` 不复位；不写到底；不调用 `loadOlder` |
| T3 | 锚点节点被替换但新节点有同名 `id`（模拟历史轮次重建） | 按 `id` 找到并按正文下沿对齐旧 `contentBottomOffset`（≤1px） |
| T4 | 旧流式气泡（`tailBubble`）被移除、无同名 `id`，新的末尾 `.message-bubble` 出现（含 `.message-footer` + `margin-top:4px`，且旧气泡可见的 thinking 段在新气泡被隐藏） | 新气泡「正文下沿」（footer 前元素底边）对齐旧 `contentBottomOffset`，误差 ≤1px；`userScrolledUp` 保持 |
| T5 | T4 中 DOM 里没有新的 `.message-bubble` | 退到保持 `distanceFromBottom` |
| T6 | 上方收缩发生在视口下方（锚点元素位置不变） | `scrollTop` 不变 |
| T7 | 跟随态（`userScrolledUp === false`）上方收缩 | 不走锚定，仍按现有 `writeBottom`/`scheduleFollow` 贴底 |
| T8 | 无锚点（无几何桩）时内容收缩到不足一屏 | 既有「复位正在显示的按钮」行为保持（现有用例继续过） |
| T9 | 既有 `上拉历史后正文异步撑高仍停在原处` 三条用例 | 合并为通用锚点后结果不变 |
| T10 | `restoreAfterActivate` 上滑分支写回位置后触发上方收缩 | 锚点生效，位置不被折叠带走 |
| T11 | 锚点气泡按 id 重映射、新旧气泡都带 footer（历史轮次重建） | 按正文下沿对齐，`scrollTop` 不动（高度未变） |
| T12 | 上滑态手动展开上方某个 `.execution-steps-collapse`（锚点节点仍在，上方高度 +H） | `scrollTop` 增加 H，锚点偏移保持 `userScrolledUp` 仍为 true |
| T13 | 收缩补偿目标被浏览器钳制（补偿后实际已到底） | `restoreReadingAnchor` 返回 true，但成功路径里的 `reconcileFollowState()` 仍把按钮复位（不残留） |
| T14 | 重映射目标气泡正文异步渲染未完成（`data-md-pending`，高度 ≈ 0），文档临时不足一屏被钳到顶 | 不写 `scrollTop`、不复位跟随、不重采锚点；正文渲染完成后（`handleMarkdownRendered`）按旧 `contentBottomOffset` 对齐到原阅读位置 |
| T15 | 等待正文期间触发收缩 `handleScroll` 分支（`lastScrollHeight` 还是收缩前值） | 收缩分支提前返回不复位；`markdown-rendered` 后仍对齐到原位置，`userScrolledUp` 保持 true |

### 5.2 手动验收（桌面端开发态）

1. 发起一个会持续执行多层工具的会话；在最终回复流式出现后上滑停在回复中部，等待执行完成触发折叠 → 回复文字在屏幕原位不动，按钮仍显示「回到最新」。
2. 同上，上滑停在回复最底部附近（距底小于折叠高度）→ 不跳到最底。
3. 上滑停在更早的历史轮次，等待本轮完成折叠 → 视口不抖、不动。
4. 上滑态点开/收起上方某个「已执行 N 个步骤」→ 当前正文位置不动。
5. 底部跟随态完成折叠 → 仍自动停在底部。
6. 边路任务面板与子代理面板重复 1–2（共用 `useChatScroll`）。

### 5.3 命令

```bash
cd desktop
npx vitest run src/composables/useChatScroll.test.ts
npx vitest run
npm run build   # vue-tsc -b + vite build + chunk checks
```

## 6. 风险与边界

- **正在阅读被折叠的步骤本身**：内容被移除，任何锚定都无法保留；锚点是流式气泡（`tailBubble`）时会落到尾部兜底（视口趋向新的底部），非尾部时释放锚点不做补偿（若收缩把 `scrollTop` 钳到新底，仍按既有逻辑回到跟随）。第一层不承诺此场景，留待第二层「正在读过程/当前轮暂不折叠」处理。
- **完成态气泡内部结构变化**：流式气泡在完成态会露出 `.message-footer`（带 `margin-top: 4px`），且 history 最终回复 `hide-thinking="true"` 会收起 active 时显示的 thinking 段。重映射路径（D6 ②③）统一按 `bubbleContentBottom`（`.message-content` 内 footer 前最后一个元素底边）对齐旧 `contentBottomOffset`，不估 footer 高度，所以两者都被吸收；若后续 `MessageBubble` 大改结构（`.message-content` / `.message-footer` class 或 footer 不在末尾），需同步 `bubbleContentBottom`，否则正文会差一个 footer / thinking 高度。
- **完成态新气泡正文异步渲染**（2026-12-29 修复）：active→history 模板整棵重建时，新挂载的 `MarkdownContent` 首帧 `html` 为空、高度 ≈ 0（`renderMarkdown` 是 async，含 Markdown 解析与代码高亮）。此时按「正文下沿」对齐会算出巨大负 delta、被浏览器钳到 `scrollTop = 0`（跳顶），随后 `captureReadingAnchor` 又按顶部重采、永久丢掉原阅读位置。现由 `MarkdownContent` 在「有内容但 `html` 为空」时给根节点挂 `data-md-pending`，`restoreReadingAnchor` 重映射到带该标记的气泡时只置 `awaitingContent = true`、不写 `scrollTop` 不重采，并让 `reconcileFollowState` 跳过（临时高度不足一屏不代表已到底）；正文渲染完成（`data-md-pending` 移除 → `mao:markdown-rendered` / RO）后再按旧 `contentBottomOffset` 绝对对齐。待渲染期间 `scrollTop` 可能被浏览器临时钳制（文档变短），渲染完成后按绝对目标一次写回；用户此时若手动滚动，正常分支重采锚点即可解除等待。
- **锚点是直接子元素粒度**：同一子元素内部、视口顶边之上的高度变化（如长回复气泡内的图片迟到加载、同一气泡内 thinking 收起）不改变气泡顶边，节点路径读出 `delta ≈ 0`，不会补偿——这是现有 `prependPin` 口径的延续（不回退），要覆盖需把锚点下沉到元素内部，另案。
- **无 id 直接子元素重建**：锚点是 `CompactionMarker` / `SubagentWakeupDivider` / `final-reply-time` / `.execution-steps-collapse` 等无 `id` 的直接子元素时，active→history 模板切换会重建节点，D6 ② 按 id 重找失败且非 `tailBubble` → 释放（D6 ④），行为与现状一致；如需覆盖需给这些节点稳定 id（本次不改）。
- **流式气泡后还有 trailingMessages**：若最终回复之后还有通知 / 系统消息气泡，anchor 捕获时不是最后一个 `.message-bubble`，`tailBubble` 为 false，临时 id 失效后映射不到 → 释放，行为与现状一致。没有采用「按从尾部序号映射」的兜底：被折叠的步骤气泡也满足 `.message-bubble`，序号映射可能落到无关气泡上，产生错误补偿。
- **SubagentChatPanel 没有 `overflow-anchor: none`**：Chromium 原生滚动锚定可能在折叠时先调一次 `scrollTop`；`restoreReadingAnchor` 以绝对偏移比对、`delta ≤ 1` 不写，不会双重补偿（浏览器调完刚好对齐就是 no-op，选错锚点则由本锚点纠正）。本次不改其 CSS。
- **测试环境无布局引擎**：所有几何逻辑通过布局桩单测覆盖；`typeof el.getBoundingClientRect !== 'function'` 或 `el.children` 为空时静默降级，不能影响现有 913 行单测里无几何桩的用例（`setup()` 桩无 `children` / `getBoundingClientRect`，`captureReadingAnchor` 必须直接返回）。
- **不改变跟随态**：`userScrolledUp === false` 时锚点不工作，`reconcileFollowState` / `writeBottom` 行为与现状完全一致。

