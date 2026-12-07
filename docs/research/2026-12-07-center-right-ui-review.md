# 中间主模块 / 右侧边栏 UI 与交互评估

- 日期：2026-12-07
- 范围：`desktop/src` 中间主模块（`components/center/*`、`components/chat/*`）与右侧边栏（`components/task/TaskInspector.vue`、`components/file-browser/*`、`components/task/GitChangeList.vue` 等）
- 参照系：左侧任务栏 2026-12 的美化重构（`components/task/task-index-panel.css` + `TaskIndexPanel.vue` 及 4 个子组件）
- 方法：3 个只读审计分区（左侧栏设计语言 / 中间主模块 / 右侧边栏）+ 主会话对关键结论逐条回源码复核 + 对照用户提供的实机截图
- 性质：**只做评估，不改代码**；所有建议均以「不删现有功能」为前提
- 证据标注：文中 `文件:行号` 均来自实际源码；标 ✅ 的条目为本人复核过代码，标 ⚠️ 的为审计代理报告、本人未逐行复核（结论方向可信，落地前建议再确认行号）

---

## 一、总体判断

左侧栏好看，不是，因为它用了更多装饰，而是因为它**先建立了一套局部规则，再让所有部件服从它**：一套语义 token（`--sb-*`）、一种行结构（头像 + 主标题/时间 + 副标题/状态）、一种选中态（淡主色底 + 主色标题，不加粗不描边）、一种状态徽标（胶囊 + 5px 圆点）、一种 hover（4.5% 黑透明叠加 + 140ms 过渡）、一种浮层（毛玻璃 + 110ms 入场）、隐藏滚动条但配头部阴影。

中间主模块与右侧边栏的问题，本质是**同一个语义在同一个应用里有 3～8 种实现**，且大量样式脱离 token 体系直接写死数值。截图里的「土味」观感可以拆成三条根因：

| 根因 | 表现 | 典型证据 |
|---|---|---|
| **① 没有表面层级** | 左栏暖灰底（`#f5f5f7`）+ 白卡片，中间与右栏全是纯白，三栏并排时右栏像「没上色的草稿区」 | `task-index-panel.css:2` vs `TaskInspector.vue:1192`（`--aw-canvas` = `#ffffff`，`style.css:19`）✅ |
| **② 同一语义多套实现** | 页签 3 种、状态徽标 5 种、计数 4 种、按钮 3 种、右键菜单 4 套、阴影 8+ 套、spinner keyframes 7 处 | 见第五节 |
| **③ 排版缺约束** | 助手正文撑满整宽（2560px 屏一行 200+ 字）、`line-height: 2`、19 字符绝对时间戳、消息操作图标贴死无间距 | `MessageBubble.vue:1001-1004, 1062, 1548-1552` ✅ |

另有一类不是审美问题，而是**真实缺陷**（激活态在亮色下失效、工具卡状态样式是死代码、无「回到最新」按钮、Git 树键盘不可达、侧栏一步提交无确认），列在第二节与第六节 P0。

---

## 二、截图逐项对照（用户实机样图 → 代码定位）

| # | 截图现象 | 代码定位 | 性质 |
|---|---|---|---|
| 1 | 顶部标签栏激活项只有一条 2px 蓝线，看不出「谁被选中」 | `CenterTabBar.vue:368` 栏底 `--aw-canvas`(#fff)，`:402-405` 激活项 `--aw-surface`(#fff) —— **亮色下两者同色，激活底色等于没有**；且 hover 用 `--aw-canvas-parchment`(#f5f5f7) 比 active 更重，层级倒置 | 缺陷 ✅ |
| 2 | 蓝色「我的问题」胶囊压在正文上，遮住半行文字 | `StickyRoundQuestion.vue:92-94`（`top:6px; right:8px; z-index:4`）与 `RoundDirectory.vue:110`（`z-index:5`）浮在同一区域，浮层与正文之间无遮罩/留白 | 层级 |
| 3 | 助手正文从左到右撑满，行距很松 | `.message-content { min-width:100%; max-width:100% }`（`MessageBubble.vue:1001-1004`）+ `line-height: 2`（`:1062, 1093, 1173, 1186, 1336`）✅ | 排版 |
| 4 | 消息下方 4 个图标挤在一起、语义不明 | `.message-footer` 无 `gap`（`MessageBubble.vue:1548-1552`）✅；按钮样式被复制 6 份，图标 12px 与 13px 混用；5 个按钮只有 `title` 没有 `aria-label` ✅ | 缺陷 |
| 5 | 「思考完成 / 2次读取文件 / 读取文件、执行命令」全是一排灰字 + 箭头，没有层级、状态、耗时 | 三处折叠头 padding 各不相同（`ToolCallCard.vue:862` `2px 0px` / `ToolCallGroup.vue:108` `5px 5px` / `ThinkingBlock.vue:103` `5px 5px`）；`.status-running/.status-error` 只设 `border-color` **没有 `border-width`**，是死代码（`ToolCallCard.vue:824-860`）✅ | 缺陷 |
| 6 | 用户气泡浅蓝 + 「【用户消息】」标签 + `2026-12-07 11:09:12` 全量时间 | 气泡 18px 圆角 + 单角切 5px（`MessageBubble.vue:1100-1110`）；时间戳 `yyyy-MM-dd HH:mm:ss` 19 字符、无 `tabular-nums`（`:1012-1020`） | 排版 |
| 7 | 「＋ 边路任务」灰色小按钮挤在消息区右下、随内容上下移动 | `ChatPanel.vue:187-203` 是**普通文档流**不是浮层；文案是字面量 `"+ 边路任务"` 用字符冒充图标 | 范式 |
| 8 | 右侧竖排「目 录」把手伸进右栏 | `RoundDirectory.vue:105-136`：`right: -20px` 溢出面板 + `writing-mode: vertical-rl` 竖排文字；`:138-144` 注释自承出现过「重影」bug，用 `color-mix` 打补丁 | 范式 |
| 9 | 输入框：排队说明写在 placeholder 里、模型名是纯文本、只有红色停止钮 | `ChatInput.vue:423` placeholder = 「正在运行，消息将进入队列...」（打字即消失，且是唯一排队提示）；`ModelSelector.vue:5-7` 触发器是 `<span @click>`，不可键盘访问 | 交互 |
| 10 | 右栏页签纯文字 + 下划线，Git 页看不到分支/上游 | `TaskInspector.vue:6-27, 1207-1228`（2010 年代底部粗下划线页签，无 `role="tab"`/`aria-selected`、无计数）；侧栏 Git 页只有仓库下拉，分支信息只在中央 `GitManagerPanel.vue:31-89` | 范式 |
| 11 | 「变更 11」+ 4 个无标签图标挤在一行 | `GitChangeList.vue:5-53`：24px 图标钮（`--aw-btn-height`）无分组无分隔；计数胶囊与左栏 `.count-pill` 不同款 | 范式 |
| 12 | Git 文件树行是浏览器默认观感、「M」字母方块、**文件名被右边缘裁切且无省略号、`+14` 这样的 diff 数字被裁掉** | `GitChangeTreeNode.vue:184-201`（14px 方块 + 10px/700 字母）；`:203-212` `white-space: nowrap` + `.git-tree-inner { width: max-content }`（`GitChangeList.vue:684-687`）靠横向滚动兜底，而滚动条被 `TaskInspector.vue:1846-1849` 隐藏 → **用户不知道能横向滚，也看不到被裁的数字** | 缺陷 ✅ |
| 13 | 左栏暖灰、右栏与中间纯白 | 见第一节根因① | 层级 |

---

## 三、参照系：左侧栏已经定下的设计规则（可直接复用）

左侧栏的完整 token 与范式见 `task-index-panel.css:1-58`（`--sb-*` 亮/暗双套）。可复用的规则压缩成 10 条：

1. **局部语义 token 层**：面板在容器上声明 `bg / surface / surface-subtle / hover / hover-strong / selected / ink / ink-2 / muted / muted-light / line / line-strong / 语义色 + -soft / shadow-*`，规则里只引用语义名，不写十六进制；暗色只在 `[data-theme="dark"] &容器` 上整体覆写同一批 token。
2. **强调色只走 `rgba(var(--aw-accent-rgb), α)`**，α 档位固定：hover 0.045/0.06 → hover-strong 0.075/0.10 → selected 0.09/0.16 → ring 0.12 → context-target 0.52。
3. **hover 用透明度叠加**（`rgba(0,0,0,0.045)` / 暗 `rgba(255,255,255,0.06)`），不用实色；行底色切换统一 `140ms ease`。
4. **选中态 = 淡主色底 + 标题转主色**，不加粗、不描边、不加左侧指示条；未读靠 7px 圆点。
5. **行结构固定 4 槽**：`[头像+角标] [主标题 … 时间/快捷动作（同位叠放）] / [副标题 … 状态胶囊]`；行 `padding: 9px 10px; gap: 11px; radius: 10px`，右侧预留 `min-width: 46px` 防 hover 抖动。
6. **状态 = 胶囊（`radius:999px; 11px/550; padding:1px 6.5px`）+ `::before` 5px 圆点取 `currentColor`**；四态语义色固定（running=accent / waiting=amber / question=violet / failed=red），各配 `-soft` 底。
7. **计数 = 灰底胶囊**（11px/550 + `tabular-nums`）；头像右上计数 = 16px 主色底白字。
8. **头部 54px 固定高 + 17px/650 标题 + 28×28 图标钮（`radius:7px`）**；主 CTA 是 34px 高、白底描边 + 1px 投影的按钮，不是实心主色。
9. **滚动条隐藏 + 头部滚动阴影**（`.is-scrolled` + 180ms）表达「下面还有」；窄容器用具名 `@container` 做响应式降级。
10. **浮层统一毛玻璃**：`rgba(252,252,254,0.88)` + `backdrop-filter: saturate(190%) blur(24px)` + 10px 圆角 + 三层阴影 + `110ms cubic-bezier(0.2,0,0,1)` 入场 + `prefers-reduced-motion` 兜底；菜单项 28px 高、hover 铺满主色白字；进行中动效全站只有一个 `mao-running-breath`（1.6s）。

**关键事实**：`--sb-*` 全仓仅 `task-index-panel.css` 使用（136 处），中间与右侧**零引用**。左栏也没用 `--aw-text-* / --aw-radius-* / --aw-space-*`，因此设置里的 `html[data-font-scale]` 三档字号对左栏无效、对中右有效 —— 这是双向的体系割裂。

---

## 四、中间主模块问题清单

### 4.1 顶部标签栏（`CenterTabBar.vue`）

- ✅ 激活态亮色失效 + hover/active 层级倒置（见截图 #1）。
- 溢出处理：`overflow-x: auto` + 滚动条全隐藏（`:369-375`），**无左右箭头、无渐隐遮罩、无「更多」菜单**，Tab 多了只能盲滚。
- ✅ 整条 Tab 栏不可键盘访问：`.tab-item` 是 `<div @click>`（`:10-29`），无 `role="tab"`/`tabindex`/`aria-selected`/`@keydown`；`.tab-close` **既无 `title` 也无 `aria-label`**（`:57-63`，违反项目规范）。
- 关闭按钮 `opacity: 0` 仅 hover 显现（`:456-470`），键盘用户不可见；触屏靠 `@media (hover: none)` 兜底 —— 说明该设计已被证明对部分设备不可用，桌面仍保留。
- 图标语义重叠：`side_task` 与 `subagent` 都用 `ChatDotRound`（`:37, 39`）；Tab 上没有运行中/未读/错误指示（左栏有 `status-pill` + `unread-dot`）。
- `v-if="tabs.length > 1"` 才渲染整条栏（`TaskView.vue:30-31`）→ 打开第 2 个 Tab 时聊天区整体下移 36px。
- 右键菜单是第 3 套实现（`:509-546`）：无 blur、无图标、无分隔、菜单项 `padding: 6px 16px` 的 Element 默认观感；且在**非 scoped** 块里声明裸 `.context-menu-item`，与 `.task-context-menu .context-menu-item` 争抢同名属性。
- 细节：`is-drag-over` 用 `outline: 2px dashed`（全站唯一 dashed outline）；Tab 栏 36px 是裸数字，与 `--aw-nav-height`(44px) 无法对齐；`.tab-title { max-width: 120px }` 无 clamp；同排图标 13/14/18px 三种尺寸；Chrome 品牌 SVG 内联 5 个高饱和硬编码色，在灰白界面里非常跳。

### 4.2 消息流（`MessageBubble.vue` / `ChatRoundList.vue`）

- ✅ **无阅读行宽上限**（`min-width/max-width: 100%`）+ `line-height: 2` —— 「平庸感」的最大来源。
- ✅ **无头像/角色标识**：`.message-bubble` 留着 `gap: 12px`（`:992-995`）但模板只有一个子元素，是删头像后的死代码；用户/助手只能靠左右对齐和底色区分。
- ✅ 消息操作栏：`.message-footer` **无 `gap`**、常驻 4~6 个图标（长会话满屏按钮噪音）、5 个按钮样式复制 6 份、图标 12/13px 混用（用 `margin-top: 1px` 手动对齐）、`.copy-btn.copied` 复制成功后**从 24px 圆钮变宽成胶囊**导致整排位移（`:1584-1590`）。
- ✅ 5 个图标按钮（编辑/添加到指令/点踩/Fork/分享）只有 `title` 无 `aria-label`；引用条目 `<li @click>` 不可聚焦。
- 时间戳：19 字符绝对时间、无相对时间、无 `tabular-nums`。
- 引用块 `.user-reply-quote` 只有颜色 + 单行省略，**无左边线/底色/引号**（`:1127-1133`），与输入框里的引用条（有 2px 左边线）不一致。
- Markdown：代码块头/体两档灰 + 3 个描边按钮（次级动作在左栏是「无描边 + hover 淡底」）；**表格是全框线 + 无圆角无斑马纹**（`:1349-1367`），且表格工具条是全项目唯一混用 `--el-*` token 的地方（`style.css:994-1033`）；用户图片附件缩略图仅 60px（`:1535-1546`），看不清内容；正文图片无 loading 占位。
- 全局非 scoped 规则 `.message-bubble { margin-bottom: 2px }` / `.user { margin-bottom: 20px }`（`style.css:787-793`）会泄漏到分享页等宿主。

### 4.3 思考块与工具调用卡（`ThinkingBlock.vue` / `ToolCallCard.vue` / `ToolCallGroup.vue`）

- ✅ **状态样式是死代码**：`.tool-call-card { transition: border-color }` 但没有 `border`；`.status-running { border-color: primary }` / `.status-error { border-color: danger }` 同样无 `border-width` → **运行中/失败态在视觉上没有任何区别**，只靠 14px 转圈 / 红叉。
- 三个折叠头 padding 三套（`2px 0px` / `5px 5px` / `5px 5px`），同一列里三种缩进；`tool-header` 热区约 18px 高，低于 24px 命中区。
- 状态图标尺寸位置全同、只有颜色不同；成功态常驻绿勾，长会话满屏绿勾噪音；审批/截断徽标反而是唯一有底色的元素（信息密度分配倒置）。
- 「思考」用对话气泡图标 `ChatDotRound`（`ThinkingBlock.vue:6`），与 Tab 栏的会话图标语义冲突。
- 思考中预览 `opacity: 0.65` 叠在 `#7a7a7a` 上 → 对比度约 2.6:1；展开正文无底色无左边线，与正文无层级差；`max-height: 400px` 硬编码、无截断提示。
- 卡片内混用三种按钮语言（描边按钮 / 裸文字链接 / 图标按钮）；`.result-label` 对中文标签加 `text-transform: uppercase`（无效残留）；`.result-content { max-height: 200px }` 用浏览器默认滚动条（与消息列表隐藏滚动条不一致）。
- 4 处复制按钮只有 `title` 无 `aria-label`，且**复制成功无任何视觉反馈**。

### 4.4 输入区（`ChatInput.vue` / `chat-input.css` / `ChatInputToolbar.vue` / `ModelSelector.vue`）

- ✅ 排队提示只写在 placeholder（`ChatInput.vue:423`），用户开始打字就消失；快捷键提示只在 hover `title` 里（`ChatInputToolbar.vue:175`）。
- ✅ 模型选择器触发器是 `<span @click>`、选项是 `<div @click>`（`ModelSelector.vue:5-31`），完全不可键盘访问；加载中/空态是纯文字，无骨架；选中态只换底色，无勾选。
- ✅ 上传按钮是 `<label>` + `input display:none`（`ChatInputToolbar.vue:5-9`），**完全不可聚焦**；只有 `title` 无 `aria-label`；发送/停止/继续/保存 4 个按钮同样只有 `title`（`:76-117`）。
- 圆角 16px/20px 硬编码（不在 `--aw-radius-*` 阶梯）；focus ring 用 `--aw-primary-hover`(8%)，几乎看不见，且会话态与居中态强度不一致；阴影 `0 4px 24px rgba(0,0,0,0.04)` 硬编码三次。
- 拖拽悬停态 `outline: 2px dashed` + `outline-offset: -8px`（虚线浮在内容中间，与圆角不贴合）。
- 编辑器内标签 chip 用三个**实心高饱和色块**（`--aw-tag-skill #0066cc` / `--aw-tag-command #7c3aed` / `--aw-tag-file #0d9488`），与全站「淡底 + 主色文字」冲突。
- 发送按钮 5 个状态各写一套色 + `transform: scale(1.05)`，与全站 `button:active { scale(0.95) }` 是两套微交互；`transition: all 0.2s` 会过渡 transform/box-shadow。
- 混用 `--el-*` token（`chat-input.css:222`）；断点 640 与 768 混用；工具条 `gap` 8/8/10 三种。

### 4.5 浮层与通知

- ✅ **无「回到最新」按钮**：`userScrolledUp` 在 `ChatPanel.vue` 里只被写入（`:746, 825`）从未参与渲染，而 `.messages` 滚动条被隐藏（`:1405-1409`）→ 用户上滑后新内容在视口外产生，**双重不可见**。终端面板已有 `aria-label="回到底部"` 按钮（`TerminalPanel.vue:102-104`）可直接参照。
- `RoundDirectory`：竖排把手 + `right: -20px` 溢出 + `z-index: 5` 与 `StickyRoundQuestion`(4) 互相遮挡；浮层无 `role="dialog"`，当前轮次无高亮。
- `StickyRoundQuestion` 是中间模块**唯一精致**的浮层（毛玻璃 + 双层阴影 + hover 位移），恰好反证其它浮层的粗糙 —— 建议把它定为浮层范本。
- 「+ 边路任务」与 `browser-live-chip` 样式逐字复制（`ChatPanel.vue` / `SideChatPanel.vue` 各一份，共 4 份）；直播圆点用 `--el-color-success #67c23a` 而非 `--aw-success #34c759`。
- **30+ 处直接调 `ElMessage.warning/error/info/success`**：全部 Element 默认样式、语义混用（`info` 说「文件将在发送时复制」、`error` 说「请先选择工作区」）、无去重、无 `aria-live`。
- `QueuePanel.vue:11` 用 `⚠️` emoji（全站唯一）；`:635-666` 用 8 条 `!important` 深度改 `ElMessageBox`。

### 4.6 性能与滚动

- `ChatRoundList` 全量 `v-for` 渲染所有历史轮次，**无虚拟滚动**；100+ 轮会话 DOM 轻松破万。
- `StickyRoundQuestion.vue:50-72` 每次 scroll 都 `querySelectorAll('.message-bubble.user')` + `getBoundingClientRect()` → 每帧强制同步布局。
- `MarkdownContent` 在 `content` 变化时全量重跑 marked + sanitize + DOM 重建，流式期间每 token 一次；`useChatScroll` 的 ResizeObserver 又触发跟随 → O(n) 重排 × 高频。
- 流式期间跳过代码块高亮/折叠/复制按钮（`MarkdownContent.vue:103-140`），流结束后「啪」地补上 → 明显视觉跳变。
- `overflow-anchor: none`（`useChatScroll.ts:120`）后，图片/代码块异步撑高会直接推走已读内容，无补偿。

---

## 五、右侧边栏问题清单

### 5.1 框架（`TaskInspector.vue`）

- 页签是三个纯文字按钮 + 底部 2px 下划线（`:6-27, 1207-1228`），无 `role="tablist"/"tab"`/`aria-selected`、无方向键切换、无图标、无计数（Git 有 N 个变更、文件树有内容都不体现）；与 `GitManagerPanel.vue:838-856` 已有的分段控件范式（浅灰轨道 + 选中浮起白卡）**同屏两套页签语言**。
- `showTabBar` 只有一个页签时整条栏隐藏（`:6, 682`）→ 面板在有/无页签栏之间跳变。
- `MIN_WIDTH = 120`（`:1143`）下三个页签各 40px，而 `.inspector-tab` 是 `padding: 8px 12px` + `nowrap` → 文字必然被 `overflow: hidden` 裁掉；内容区只剩 88px。
- 拖拽宽度不持久化（`panelWidth` 是纯 `ref`，`:1147-1153`），刷新回 260px。
- `.resize-handle` 16px 热区、`left: -8px`、父级 `overflow: hidden` → **左半 8px 被裁，实际可拖区只有 8px**；hover 时整条可见带染成主色（`:1310-1313`），比左栏「只变色条」粗笨。
- 主滚动容器 `.inspector-tab-content` 隐藏滚动条但**没有**渐隐遮罩/滚动阴影（`:1230-1243`），内容被生硬腰斩；无 `user-select: none`。
- 任务页用 `v-show`、文件/Git 页用 `v-if`（`:32` vs `:269, 283`）→ 切走再切回会销毁重建 FileTree / GitChangeList，滚动位置、展开态、搜索词全丢并重新全量拉取。
- `togglePanel` 声明了 emit 但全文件 0 处 `emit('togglePanel')`（`:499`）→ `TaskView.vue:93` 是死绑定。**（注：右栏仍可由顶栏「右侧面板」开关展开，`TopNav.vue:65`；此条仅为代码卫生问题，不是功能缺陷。审计初稿曾判为「折叠后无法展开」，经复核排除。）** ✅

### 5.2 任务页签

- `.section-title` 对中文加 `text-transform: uppercase`（无效残留）+ `0.025em` 字距（`:1269-1277`）；左栏分组标签是 `11.5px/600` + muted，有明确的三级信息降级。
- 计数是裸等宽文字（`:1260-1268`），全项目「数量」语义有 4 种样式。
- `.phase-badge` 用 11px 圆角（`--aw-radius-md`）而非 999px 胶囊、无圆点、状态色硬编码 rgba（`:1745-1800`）；**`.phase-badge.idle { display: none }`（`:1792-1795`）→ 空闲态徽标整个消失，「空」与「空闲」不可区分**。
- 「查看运行轨迹」这个关键入口藏在状态徽标里，靠 300ms tooltip 才可见（`:55-70`）。
- 上下文徽标用等宽字体显示「上下文 79%」（`:1809-1846`），中文 + 等宽数字混排粗糙。
- 标题点击即编辑但零可发现性（`:44-51`）：无铅笔图标、无 hover 态、无 `title`、不可 Tab 聚焦。
- `.git-summary-row` 是 `role="button"` 内部又嵌 `<button>`（`:167-193`），交互控件嵌套；只绑 Enter 缺 Space。
- 复制按钮用 JS 模拟 hover 显隐（`:126-129` + `:1709-1735`），触屏永远看不到；hover 底色硬编码 `rgba(0,0,0,0.06)`。
- 上下文抽屉 `.ctx-*`（`:1916-2104`）整块硬编码：13px/11px/12px 字号、4px/8px 圆角、Tailwind 灰阶兜底（`#1f2937`/`#6b7280`/`#9ca3af`）—— 是右栏视觉最「土」的一块。
- 三个子列表空态都是一句裸文字；`SideTaskList` 的行是 `<div @click>` 不可键盘访问，而相邻的 `SubagentList` 用的是真 `<button>`；`TodoChecklist` 自造 `@keyframes pulse`（第三套进行中动效）。
- 切换会话时**无 skeleton / 无 loading**，区块逐个闪现消失导致布局上下跳动。
- 右侧栏**没有任何操作层**（审批/中断/重跑），只能看 —— 属于功能范围问题，本次不建议在美化里顺手加。

### 5.3 文件页签（`FileTree.vue` / `FileTreeNode.vue`）

- 工具栏三个控件高度不一致（`el-input` 32px + 两个 28px 按钮），图标 14px 与 16px 混用；工具栏与列表之间**无分割线**，滚动时内容从下方「漏」上来。
- 缩进 `depth * 14 + 8`（`FileTreeNode.vue:5-7`）而 Git 树是 `8 + depth * 14` —— 每层 46px 才到文字，右栏只有 260px，三层目录就把文字挤到 138px 处。
- 展开箭头 12px 配文件图标 14px（`:261-279`），Git 树两者都是 14px —— **两个树两套图标度量**。
- ✅ 树节点是 `<div @click>`，无 `tabindex`/`role="treeitem"`/`aria-expanded`（`FileTreeNode.vue:5-16`、`GitChangeTreeNode.vue:3-9`）→ **两棵树键盘完全不可达**。
- 长文件名靠横向滚动兜底但滚动条被隐藏（`FileTree.vue:869`），无省略号 → 用户不知道文件名是否完整。
- 空态是居中灰字，与 `FileManagerPanel` 的 40px 图标 + 双行文案不一致；错误态是纯红字 + 24px 描边按钮，与 Git 树的文字链接重试完全不同款。
- 右键菜单是第 4 套实现（`FileTreeContextMenu.vue`）：1px 边框 + 8px 圆角 + `0 4px 16px` 阴影、写操作全部无图标、**「删除」没有 danger 红色**、暗色硬编码 `#2a2a2a`、无 `role="menu"`/Esc/方向键；三个 ContextMenu 组件都在**全局**声明 `.context-menu-item`，`FileManagerContextMenu.vue` 甚至完全没有 style 块、靠别人的全局样式生效。

### 5.4 Git 页签（`GitChangeList.vue` / `GitChangeTreeNode.vue`）

- ✅ **侧栏一步提交无确认、无提交信息**：`GitChangeList.vue:13-17` 的 ✓ 直接 `$emit('commit')` → `TaskInspector.vue:328` `runGitOperation('commit')`（`useGitOperations.ts:60` 调 `p.commit()`）。中央 Git 管理器是两步提交 + LLM 生成提交信息（`GitChangeList.vue:56-79`）。一个裸 ✓ 图标既不表达「提交」语义，也没有二次确认 —— 与「撤销全部」有 `ElMessageBox.confirm` 形成反差。
- 侧栏 Git 页**没有分支/上游/ahead-behind 信息**（只有多仓库下拉），这些只在中央 Tab 的状态条里 → 右栏 Git 页信息密度低且不成体系。
- ✅ 状态标记 `.git-type` = 14px 方块 + 10px/700 等宽字母（`GitChangeTreeNode.vue:184-201`），10px 粗体字母在 14px 方块里几乎糊成一团；与左栏 5px 语义色点、边路任务 6px 圆点三套并存。
- ✅ **Git 树 hover 用 `--aw-primary-hover`，而文件树的「选中」也用 `--aw-primary-hover`**（`GitChangeTreeNode.vue:161-163` vs `FileTreeNode.vue:237-239`）→ 在 Git 树里 hover 看起来像「被选中」，但 Git 树**根本没有选中态**；两个树的 hover 底色也不同（parchment vs primary-hover）。
- 行高：文件树 26px / Git 树 28px；Git 树 hover 是直角通栏（无 `border-radius`），文件树是圆角块 —— 切页签手感突变。
- 「+N -N」在摘要行（`TaskInspector.vue:1655-1662`，`--aw-text-caption` + gap 6px）和列表里（`GitChangeTreeNode.vue:233-245`，mono 11px + gap 4px）**两个字号两个间距**；且列表里的 11px 来自 `var(--git-fs-code, 11px)` 兜底 —— `--git-fs-*` 只在 `GitManagerPanel.vue:558` 定义，**侧栏用 GitChangeList 时变量不存在，全走兜底**。
- 错误态与加载态都是 `--aw-ink-muted-48` 灰字（`GitChangeList.vue:82-86`），**视觉上完全一样**；空态是右栏唯一「有设计」的空状态（44px 图标 + 双行），却因 `max-height: 260px` 贴顶不居中。
- 提交框：✨ 按钮 28×28 绝对定位 + 硬编码 44px 让位宽度；提交按钮用拟物双层阴影（`0 1px 2px + inset 0 1px 0 rgba(255,255,255,0.12)`），与全站「只有两个阴影 token」冲突。
- `MAX_DISCARD_PATHS = 1000`（`:158`）说明千级变更是真实场景，而树是 `v-for` 全量渲染 + `width: max-content` 横向布局，**无虚拟化**（全库无 `virtual-list`）。

---

## 六、跨模块系统性问题

| 维度 | 现状 | 证据 |
|---|---|---|
| **阴影** | 8+ 套参数，全站原则只有 `--aw-shadow-product` / `--aw-shadow-popover` 两个 token（`style.css:88-90`） | `MessageBubble.vue:1143`、`CenterTabBar.vue:518/537`、`RoundDirectory.vue:125`、`StickyRoundQuestion.vue:106/117`、`ChatDeliveryBar.vue:266/317/326`、`FileViewer.vue:697/722`、`chat-input.css:23`、`GitChangeList.vue:605` |
| **z-index** | 无标尺，同模块内 1/2/4/5/10/20/100/3000/4000/9999 十个值 | `StickyRoundQuestion.vue:94`、`RoundDirectory.vue:110`、`QuickCommandPanel.vue:162`、`MessageBubble.vue:1137`、`CenterTabBar.vue:511` |
| **动效** | 时长 0.1/0.15/0.16/0.18/0.2/0.28s 至少 7 档；进行中动效 3 套（左栏 1.6s breath / 右栏 `.mao-breath` / TodoChecklist 1.5s pulse）；spinner keyframes 7 处（参数各不相同） | `style.css:1083-1102`、`TodoChecklist.vue:243`、`ToolCallCard.vue:927`、`ToolCallGroup.vue:157`、`ThinkingBlock.vue:138`、`ChatPanel.vue:1255/1287/1320`、`MessageBubble.vue:1755` |
| **图标** | EP 填充图标与手写 1.4/1.5 描边 SVG 混用；同排尺寸 12/13/14/16/18px；文字冒充图标（`"+ 边路任务"`、`⚠️`） | `TaskInspector.vue:135/155`、`GitChangeList.vue:13-52`、`SideTaskList.vue:131-180`、`ChatPanel.vue:201`、`QueuePanel.vue:11` |
| **徽标/计数** | 计数 4 种、状态 5 种、变更类型 3 种 | 见 5.2 / 5.4 |
| **滚动条** | 三种策略并存：全隐藏（消息列表、Tab 栏、右栏主容器、两个树）、浏览器默认（工具结果、思考正文、目录浮层、编辑器）、无 | `ChatPanel.vue:1405`、`CenterTabBar.vue:369`、`TaskInspector.vue:1238`、`ToolCallCard.vue:1115`、`ThinkingBlock.vue:183` |
| **对比度** | `--aw-warning #ff9f0a` 文字 ≈2.2:1；思考预览 ≈2.6:1；`--aw-ink-muted-40 #999` ≈2.8:1；placeholder / 未激活 Tab / 时间戳 ≈4.0:1 | `ChatPanel.vue:1282`、`MessageBubble.vue:1736`、`ThinkingBlock.vue:165`、`style.css:46-47, 63`；左栏对应 `--sb-muted #6e6e73` ≈5.3:1 |
| **状态表达** | 9 个「加载/错误/空」格有 6 种表达：裸文字、EP `v-loading`、红字 + 描边按钮、灰字 + 文字链接、图标 + 双行、spinner | 见 4.5 / 5.2 / 5.3 / 5.4 |
| **无障碍** | 中间模块仅 12 条 `:focus-visible`；Tab 栏、两个树、三个折叠头、模型选择、上传、工作区指示、引用条目全部不可键盘访问；19+ 处图标按钮只有 `title` 无 `aria-label`（违反项目规范）；三个 ContextMenu 无 `role="menu"`/Esc/方向键 | 见 4.1 / 4.2 / 4.4 / 5.3 |
| **重复代码** | `ChatPanel` 与 `SideChatPanel` 逐字复制 6 组样式；`MessageBubble` 内部 6 份按钮样式；`.git-repo-select` / `.git-state` / `.context-menu-item` / `.node-name-input` 多处同名重复定义；`side-task-context-menu` 是左栏菜单的逐字节复制 | `ChatPanel.vue:1344-1390` vs `SideChatPanel.vue:1330-1372`、`MessageBubble.vue:1556-1600`、`TaskInspector.vue:1577-1665` vs `GitManagerPanel.vue:570-656`、`SideTaskList.vue:849-1046` |
| **EP 默认组件** | `ElMessage` / `ElMessageBox` / `el-tag` / `el-progress` / `el-input` / `el-drawer` 直接用默认外观，与 `--aw-*` 体系割裂 | `MessageBubble.vue:1519`、`FileTree.vue:36`、`TaskInspector.vue:344` |
| **字号体系** | 全局 6 档（10/12/14/17/21/24…），中间与右侧出现 10.5px、11px、11.5px、13px、16px 等体系外值 15+ 处；左栏完全不参与 `data-font-scale` | `SideTaskList.vue:833`、`SubagentList.vue:274/512`、`TaskInspector.vue:1918-2104`、`FileTree.vue:814/824` |

---

## 七、优化方向

### 7.1 总原则

1. **不删功能**：中间模块 100 项、右侧栏 55 项现有能力全部保留（盘点见第八节）。所有建议都是「换表达」不是「减能力」。
2. **先建底座，再换部件**：不要逐处改 CSS。先补 1 套 token + 6 个基础件，再让各面板逐个接入，否则会造出第 9 套阴影、第 5 套菜单。
3. **左栏语言是既定事实**：中间与右侧向 `--sb-*` 靠拢，而不是反过来改左栏。唯一需要双向统一的是字号/圆角/间距（见 7.2 第 1 条）。

### 7.2 底座（一次性投入，后续所有改动都依赖它）

| # | 动作 | 说明 |
|---|---|---|
| B1 | 把 `--sb-*` 提升为三栏共享的 `--panel-*` 语义层 | 保留左栏现有取值不变（避免回归），中间/右侧新增自己的容器级 token（建议 `--chat-*` / `--ins-*`），规则里禁止十六进制。同时把字号/圆角/间距改为引用 `--aw-text-* / --aw-radius-* / --aw-space-*`，让左栏也吃上 `data-font-scale` |
| B2 | 6 个基础件 | `SegmentedTabs`（页签，参照 `GitManagerPanel.vue:838-856`）、`StatusPill`（胶囊 + 5px 圆点 + 四态语义色）、`CountPill`、`PanelListRow`（4 槽行 + hover 换位）、`GlassContextMenu`（毛玻璃 + Esc + 方向键 + danger）、`EmptyState`（图标砖 + 标题 + 说明 + CTA）。现有 4 套右键菜单、5 种状态徽标、4 种计数、6 种空态全部收敛到这 6 个 |
| B3 | 3 组标尺 token | 阴影（`--shadow-card / --shadow-popover / --shadow-scroll`）、z-index（`--z-sticky / --z-popover / --z-menu / --z-toast`）、动效（`--motion-fast 140ms / --motion-panel 280ms / --motion-pop 110ms` + 统一 `mao-running-breath` 与单一 spinner） |
| B4 | 图标规范 | 统一为 16px 网格线性描边（`stroke-width: 1.4~1.5`，round 端点），淘汰 EP 填充图标混用；同排尺寸只允许 14px（工具条）与 16px（导航）两档 |
| B5 | 滚动条策略 | 全站统一「隐藏 + 渐隐遮罩/头部阴影」或「统一细滚动条」二选一；现在同一屏里三种策略并存 |
| B6 | EP 组件主题化 | 给 `ElMessage` / `ElMessageBox` / `el-tag` / `el-progress` / `el-drawer` 做一层 `--aw-*` 主题覆盖或薄封装；顺带统一 toast 语义与去重 |

### 7.3 中间主模块

**排版（收益最大、风险最低）**
- 给助手正文加阅读行宽上限（`max-width: ~760–820px`，代码块/表格/图片可突破），`line-height` 从 `2` 降到 `1.6–1.7`；段落间距走 `--aw-space-*`。
- 时间戳改「今天只显示 HH:mm、昨天/更早显示日期」+ `tabular-nums`；左栏 `formatSidebarTime` 已有现成实现可复用。
- 引用块补 2px 左边线 + 淡底（与输入框引用条一致）；表格改「无竖线 + 表头底色 + 圆角外框 + 斑马纹」；图片附件缩略图从 60px 提到 96–120px 并补 loading 占位。
- 消息操作栏：加 `gap: 2px`、改 hover 揭示（触屏常驻）、统一 24px 命中区、复制成功用图标变化而不是宽度变化、补齐 5 处 `aria-label`。

**工具卡与思考块（当前最「平庸」的一段）**
- 让状态真正可见：给运行中/失败态加 `border-width` 或左侧色条/淡底（现在是死代码）；成功态弱化为灰色勾，只有失败/审批才用语义色 —— 减少长会话里的绿勾噪音。
- 三个折叠头统一 padding 与命中区（≥24px），改 `<button aria-expanded>`；给工具行补「耗时 / 状态」右侧列（`ToolCallElapsed` 已有组件），让「思考完成 / 2次读取文件」这类行有层级而不是一排灰字。
- 思考块：换掉对话气泡图标；展开正文加淡底 + 左边线；`max-height` 改 token + 底部渐隐提示；预览对比度提到 4.5:1。

**标签栏**
- 修激活态（底色与栏底同色问题），并让 hover 比 active 轻；补 `role="tablist"/"tab"`/`aria-selected`/方向键；`.tab-close` 补 `aria-label` 并在 focus 时可见。
- 溢出补左右渐隐 + 「更多」菜单；Tab 上补运行中/未读状态点（复用 `StatusPill` 语义）；`side_task` / `subagent` 换不同图标。
- `v-if="tabs.length > 1"` 改为常驻（单 Tab 时也保留 36px 栏或用占位），避免聊天区跳动。

**输入区**
- 排队状态做成输入框上方的常驻可见条（placeholder 只留一句「输入消息…」）；快捷键提示在工具条右侧以浅色文字常驻。
- 模型选择器改 `<button aria-haspopup="listbox">` + `role="option"`；上传按钮改成可聚焦 `<button>` 触发隐藏 input；4 个发送态按钮补 `aria-label`。
- 圆角/阴影/focus ring 走 token（focus ring 用 `--aw-primary-ring` 并加 1px 描边）；标签 chip 从实心饱和色改淡底 + 语义色文字；拖拽悬停态从 dashed outline 改淡主色底 + 实线内描边。

**浮层与滚动**
- 加「回到最新」悬浮按钮（参照 `TerminalPanel.vue:102-104`），与隐藏滚动条配套。
- `RoundDirectory` 把手收回面板内（不再 `right: -20px`）、竖排文字改图标钮或横向胶囊、当前轮次加 `aria-current` + 高亮；z-index 走 token。
- 以 `StickyRoundQuestion` 为范本统一浮层（毛玻璃 + 双层阴影 + 入场动效 + reduced-motion）。
- 性能：`StickyRoundQuestion` 的每帧 `querySelectorAll` 改缓存 + IntersectionObserver；`ChatRoundList` 引入虚拟滚动或「历史轮次折叠 + 卸载」；流式期间代码块改增量高亮以消除跳变。

### 7.4 右侧边栏

**框架**
- 页签换 `SegmentedTabs` + 计数（Git 变更数、文件树是否有内容）；补 `role`/方向键；`showTabBar` 常驻避免跳动。
- 面板底色与左栏对齐（建议右栏也用暖灰底 + 白卡片，或三栏统一「内容区最亮、两侧次亮」的层级）；补主滚动容器的渐隐/滚动阴影；`user-select: none`；宽度持久化到 localStorage；`MIN_WIDTH` 从 120 提到 ~200；修 resize handle 被裁一半的热区。
- 文件/Git 页签从 `v-if` 改 `v-show`（或 KeepAlive），保留滚动位置与展开态。

**任务页**
- `section-title` 去掉 `uppercase` 与字距、字号对齐左栏三级信息；计数改 `CountPill`；`.phase-badge` 换 `StatusPill` 并让 idle 态可见（「空闲」而不是消失）。
- 标题编辑补铅笔图标 + hover 提示 + 可聚焦；上下文徽标去掉等宽字体改 `tabular-nums`；`.ctx-*` 抽屉整块收敛到 token。
- 补 skeleton（切会话时）与区块占位（避免区块逐个闪现跳动）；三个子列表空态换 `EmptyState`；`SideTaskList` 行改 `<button>`；`TodoChecklist` 的自造 pulse 换成 `mao-running-breath`。

**文件页**
- 工具栏三个控件统一 28px、补分割线；缩进与图标列宽统一（建议每层 12px + 固定 16px 图标列），与 Git 树共用同一套行组件；两个树的 hover/选中/行高/圆角统一，Git 树补选中态。
- 长文件名改「中间截断保留扩展名 + title」而不是横向滚动（横向滚动 + 隐藏滚动条等于不可用）。
- 两棵树补 `role="tree"/"treeitem"` + `aria-expanded` + 方向键导航；右键菜单换 `GlassContextMenu`（补图标、danger、Esc、方向键）。

**Git 页**
- ✅ **一步提交改为与中央一致的两步**（提交信息输入 + 确认），或至少在侧栏点 ✓ 时弹确认并显示将使用的提交信息 —— 当前是一个裸 ✓ 直接提交全部改动。
- 侧栏 Git 页补分支/upstream/ahead-behind 摘要（复用中央 `GitManagerPanel` 的状态条数据），否则右栏 Git 页只有「变更列表 + 4 个图标」。
- 状态标记从 10px 字母方块改语义色点或 12px 线性图标；`+N -N` 统一字号并右对齐 + `tabular-nums` + 固定列宽（截图里被裁掉）；`--git-fs-*` 变量提升到侧栏可用。
- 工具条 4 个图标按「写操作 / 同步 / 视图」分组加分隔，或把次要操作收进「更多」；错误态与加载态必须可区分（错误加图标 + 描边卡片）。
- 千级变更文件加虚拟滚动。

---

## 八、现有功能盘点（保留基线）

优化过程中以下能力**一律保留**（只换表达，不减能力）：

- **标签栏**：9 种 Tab 类型（主会话/文件/差异/轨迹/边路任务/子代理/浏览器直播/Git/文件管理/工作区总览）、拖拽重排、关闭与右键菜单 4 项、工作区文件拖入、Agent 头像、标题 tooltip、激活态持久化、KeepAlive 20 实例。
- **消息流**：新建中心态 + StarterPrompts、历史加载/失败重试/上拉/向下补齐、轮次折叠、用户消息编辑（TipTap）、图片/文件/指令/引用标签、Markdown 全特性（代码高亮/复制/换行/折叠、表格复制 CSV、图片放大、Mermaid、KaTeX、任务列表）、引用溯源、消息操作栏 6 项、后台子代理通知卡、文件变更面板、LLM 重试条、压缩标记、进展播报、划选引用、定位闪烁、吸顶问题条、轮次目录、审批栈、提问面板、会话 ID 脚注、分享/指令对话框、移动端软键盘适配。
- **工具调用**：单工具/工具组折叠、4 种状态、审批与截断徽标、「查看过程」、12 个富视图（diff/shell/file/glob/grep/web search/web page/image gen/ask user/subagent progress 等）、原始 JSON 切换、表格/原文切换、CSV 复制、退出码徽标、表格虚拟滚动。
- **输入区**：TipTap 多行自适应、11 种动态 placeholder、@ 文件面板、/ 指令面板、附件上传（10 个）、图片标注、粘贴转文件、拖拽上传、回复引用、草稿持久化、工具条 7 项、新建任务配置条（CLOUD/LOCAL、Git 克隆、云项目、本地工作区）、快捷键体系、运行中入队。
- **队列 / 投递**：本地与飞书排队、拖拽排序、编辑/立即发送/删除、分组与「下一组」标注、>5 条折叠、失败滞留提示；图片网格与 9 种文件类型投递卡。
- **中心区其它面板**：FileViewer 10 种文件类型、FileDiffViewer、ArchiveBrowser、CSV/表格/文档/媒体预览、RunTrace（总览/时间带/记录抽屉/阈值/导出）、SideChatPanel（继承方式选择/Fork 预览）、SubagentChatPanel、BrowserLiveView、FileManagerPanel、GitManagerPanel、WorkspaceOverviewPanel。
- **右侧栏**：三页签、拖拽调宽、标题内联编辑、状态徽标 → 运行轨迹、上下文抽屉（容量水位/构成明细/手动整理/上次摘要）、智能体切换、工作区路径复制、环境变量抽屉、Git 摘要行、进度清单、边路任务列表（内联改名/二次确认删除/右键 5 项/长按）、子代理角色筛选、文件树（懒加载/搜索/多选/新建/重命名/删除/剪切复制粘贴/拖拽移动与上传/上传进度/下载 zip/复制路径/Finder/添加到聊天/定位）、Git（多仓库下拉/变更树/计数/提交/拉取/推送/刷新/撤销/diff/右键 4 项/空态/错误重试/阶段结束自动刷新）。

---

## 九、建议落地顺序

每批都可独立合并、独立验证（`cd desktop && npm run build`；左栏已有 `components/task/sidebarVisual.test.ts` 视觉对照用例，可扩展到中/右栏关键件）。

**批次 1 —— 缺陷与底座（建议优先）**
1. 修 P0：Tab 激活态亮色失效；工具卡状态死代码；消息操作栏无 `gap`；无「回到最新」按钮；侧栏 Git 一步提交；两个树键盘不可达；`.phase-badge.idle` 消失。
2. 补 B1 token 层 + B3 标尺 token（阴影/z-index/动效）。
3. 补齐 19+ 处 `aria-label`（项目规范硬性要求）与 Tab 栏 / 折叠头 / 模型选择 / 上传的键盘可达。

**批次 2 —— 范式收敛**
1. B2 六个基础件落地，替换 4 套右键菜单、5 种状态徽标、4 种计数、6 种空态、3 种页签。
2. 右栏两个树合并为同一行组件（统一缩进/行高/hover/选中/图标），长文件名改截断。
3. 中间：排版（行宽/行高/时间戳/引用/表格）+ 消息操作栏 hover 揭示 + 工具卡状态表达 + 排队常驻条。
4. B4 图标规范 + B5 滚动条策略 + B6 EP 组件主题化。

**批次 3 —— 打磨与性能**
1. 浮层统一（以 `StickyRoundQuestion` 为范本）、`RoundDirectory` 把手重做、z-index/阴影全部走 token。
2. 对比度达标（warning 文字、思考预览、muted-40、placeholder）。
3. 性能：轮次虚拟滚动、`StickyRoundQuestion` 每帧布局、流式增量高亮、Git 千级变更虚拟化。
4. 消除重复 CSS / keyframes（`ChatPanel`↔`SideChatPanel` 6 组、`MessageBubble` 6 份按钮、7 处 spinner）。

---

## 十、核验记录

- **已逐条回源码复核（✅）**：Tab 激活态同色、`.message-footer` 无 gap、工具卡 `border-color` 无 `border-width`、`line-height: 2` 与 `min/max-width: 100%`、无「回到最新」按钮（`userScrolledUp` 只写不读）、`.messages` 隐藏滚动条、两个树 `<div @click>` 无 `tabindex`/`role`、Git 树 hover 与文件树 selected 同色且无选中态、`.tab-close` 无 `title`/`aria-label`、消息操作 5 按钮与工具条 4 按钮只有 `title`、侧栏一步提交链路（`GitChangeList.vue:13` → `TaskInspector.vue:328` → `useGitOperations.ts:60`）、`--aw-canvas`/`--aw-surface`/`--aw-primary-hover` 取值、`ChatPanel` 无 `max-width`。
- **复核后排除**：「右侧栏折叠后无法再展开」不成立 —— `TopNav.vue:65` 有「右侧面板」开关调用 `toggleRight`；`TaskInspector` 的 `toggle-panel` 只是死绑定，属代码卫生问题。
- **未逐行复核（⚠️）**：第四节/第五节中未标 ✅ 的行号与数值来自审计代理报告，方向可信，落地前建议按图索骥再确认一次；第六节「8+ 套阴影 / 10 个 z-index / 7 处 spinner / 19+ 处 aria-label」等计数为审计统计值，量级可信、精确个位数可能有出入。
- **本次未改任何产品代码**，未新增 changelog 碎片（内部评估文档，无用户/运维可见行为变化）。
