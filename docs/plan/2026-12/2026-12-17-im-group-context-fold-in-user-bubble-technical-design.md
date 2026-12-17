# 用户气泡内呈现 IM 群上下文（群内最近消息折叠块）

- 日期：2026-12-17 · 状态：已评审可行（2026-12-17 评审修订：§3.2 补恒等语义与规范合规声明、§3.3 补两个边界用例、§4.2 修正默认展开判定口径并把状态管理明确为 auto/manual 状态机、§5/§7/§8 相应补充）。本文仅做设计，不含实现或发布。
- 代码基线：工作区 `main`，`02d4992d`。下文路径相对仓库根目录，新增函数与类型均为提案。
- 核心决策：**气泡正文仍然只显示用户本人写的话；但当本轮输入带入了群内消息时，在气泡上方提供一个可折叠块展示带入原文。默认不打扰，只有正文仅是 @ 提及（或为空）时默认展开。**

## 1. 背景与目标

### 1.1 问题实例

2026-12-17，飞书话题群内，用户先发一条 OCR 告警卡片正文（「累计数量: 318 … unsupportedImageFormat …」），再发「能查到这个报错的根本原因吗？是 BUG 吗？」，然后单独发一条 `@梁子` 触发任务。

桌面端会话 #4350 中，用户消息气泡只有「@梁子」四个字。用户无法确认模型到底有没有看到前面两条消息，第一反应是「消息丢了 / 是不是 bug」。

实际落库文本（生产会话 #4350 首条用户消息，截断）：

```
【群内最近消息】
[2026-12-17 16:55] 杨佳毅：base-in-one [...] 累计数量: 318 [...] unsupportedImageFormat ...
[2026-12-17 16:55] 杨佳毅：能查到这个报错的根本原因吗？是 BUG 吗？

【用户消息】
杨佳毅：@梁子
```

模型确实看到了两条前置消息（会话标题「排查OCR报错根因」就是从这段上下文里提炼的），只是展示层按既定口径把「给模型看的」包装段整段剥掉了（2026-12-07 `4a2f08b0`，随 0.0.545 发布）。这不是缺陷，是口径与可见性之间的落差。

### 1.2 目标

1. 用户能在会话里直接看到「本次触发带入了哪些群内消息」，不必查库或回翻飞书。
2. 正文口径不变：编辑回填、复制、Fork、会话标题、列表副标题、run 轨迹、通知预览继续只取用户正文。
3. 纯前端改动，不改后端、不改落库结构、不做数据迁移；历史消息直接受益。
4. 默认态克制：正文本身有内容时不增加视觉噪音，只有裸 @ 触发才默认展开。

### 1.3 非目标

- 不把群上下文拆成独立的「上下文消息」渲染进会话流（会改变轮次计数、Fork 切点、压缩边界与编辑语义）。
- 不改变会话分享快照的数据结构（分享 payload 中群消息文本的存在与否，属数据层边界，见 §8.1）。
- 不做「点击某条群消息跳回飞书」；不做方案 C 的结构化落库（`message.metadata.im`）；不做气泡菜单里的「查看模型输入」（均在 §9 列为后续项）。

## 2. 现状

| 位置 | 现状 | 本次是否改动 |
|---|---|---|
| `backend-ts/src/feishu/agent-inbound-handler.ts` `composePromptText` | 飞书群聊按「【群内最近消息】→【引用的消息】→【用户消息】{发送人}：」拼接入库 | 否 |
| `backend-ts/src/dingtalk/agent-inbound-handler.ts` | 钉钉群聊只有「【引用的消息】→【用户消息】」两段，无群内最近消息；本次解析规则同样覆盖，行为不变 | 否 |
| `backend-ts/src/feishu/message.service.ts` `buildGroupContext` | 增量注入：只注入上次触发后新增、未 @ 机器人、已富化的普通消息；窗口 20 条 / 120 分钟，窗口外做溢出摘要 | 否 |
| `desktop/src/utils/promptSections.ts` `stripPromptSectionsForDisplay` | 有【用户消息】标记时取其后并剥发送人前缀，前置背景段整段丢弃 | **是**（拆出分段函数，行为不变） |
| `desktop/src/utils/imageUrlAnnotation.ts` `userVisibleText` | 先剥 IM 段落，再剥图片注入行；气泡/编辑/复制共用的唯一口径 | 否（间接受益） |
| `desktop/src/components/chat/MessageBubble.vue` 用户气泡 | `userText` 只渲染正文；上方已有 `user-reply-quotes` 引用条样式可复用 | **是**（新增折叠块） |
| `desktop/src/views/share/ShareView.vue` | 只读分享页复用 `ChatRoundList` → `MessageBubble`，`readonlyLinks=true` 透传 | **是**（按此隐藏折叠块） |
| `backend-ts/src/session/util/prompt-sections.ts` | 后端展示位（run 轨迹、列表副标题等）同口径 | 否 |

## 3. 展示口径契约

### 3.1 落库文本结构

三类稳定形态，解析必须逐字节对齐：

- **飞书群聊（带引用时三段）**：`【群内最近消息】\n{ctx}\n\n【引用的消息】\n{quoted}\n\n【用户消息】\n{发送人}：{正文}`
- **群聊无群上下文（钉钉群聊 / 飞书无新增群消息）**：`【引用的消息】\n{quoted}\n\n【用户消息】\n{发送人}：{正文}`，或只有 `【用户消息】` 一段
- **私聊（带引用时）**：`【引用的消息】\n{quoted}` + 用户正文（无【用户消息】标记）
- **其余**：用户原文，无任何包装段。

### 3.2 新增 `splitPromptSections`

在 `desktop/src/utils/promptSections.ts` 新增：

```ts
export interface PromptSections {
  /** 【群内最近消息】段原文（含「[更早历史消息摘要]」等子段）；不存在为 null */
  groupContext: string | null
  /** 【引用的消息】段原文；不存在为 null */
  quoted: string | null
  /** 用户正文（已剥「发送人：」前缀）；无包装段时为原文 */
  body: string
}

export function splitPromptSections(text: string): PromptSections
```

切分规则（顺序固定）：

1. 找**第一个** `【用户消息】\n`；仅当其前缀为空、或前缀由已知背景段（`【群内最近消息】\n` / `【引用的消息】\n`）开头时，才认定它是包装段标记——沿用现有 `isOnlySectionPreamble` 判定，防止用户正文里自己写出的标记被误当包装段。
2. 认定成立时：`body` = 标记之后、剥掉首个 `^[^\n：]*：` 发送人前缀；`preamble` 按两个背景段标记顺序切出 `groupContext` 与 `quoted`，各自 `trim()`，空串归为 `null`。
3. 未认定成立、但文本以 `【引用的消息】\n` 开头（私聊带引用的旧形态）：`quoted = null`，`body` = 去掉标记行后的全文——**与现状逐字节一致**（私聊引用正文继续平铺显示，不折叠）。
4. 其余情况：`groupContext = quoted = null`，`body` = 原文（尾随空行不裁，保持恒等，沿用 BUG-5 约束）。

`stripPromptSectionsForDisplay` 改为 `return splitPromptSections(text).body`，保持单一实现，避免两条解析逻辑各自演进。恒等性注意：现状实现里「有【用户消息】段」与「仅【引用的消息】开头（私聊旧形态）」两条路径返回的是**新构造的字符串**（`slice`/`replace` 产物），只有无包装段路径返回原引用；拆分后的 `splitPromptSections` 对这三条路径同样都返回新串即可，`stripPromptSectionsForDisplay` 从来没有「命中包装段时返回原引用」的契约，`body` 无需刻意维持引用恒等，只需**值恒等**（§3.3 表格 + 既有单测全绿即为验收口径）。尾随空行只对「无包装段」路径承诺恒等（BUG-5 约束的适用面就是它）；有包装段时现状本就会 `slice` 丢弃包装段后的尾随空白结构，`body` 不额外 trim 尾部即可与现状逐字节一致。

规范合规声明（AGENTS.md「IM 入站消息」条款）：本需求的用户消息新增展示位即折叠块，其文本来源必须且只来自 `splitPromptSections`（`stripPromptSectionsForDisplay` 的同源委托），不在组件里另写剥离逻辑——折叠块读 `splitPromptSections(content).groupContext`，正文读 `.body`，两者同一次解析产出，天然不会出现「入口显示 A、正文剥出 B」的口径漂移。两端 `stripPromptSectionsForDisplay`（desktop 与 backend）行为仍保持镜像，本次只改 desktop 侧为委托实现，后端不动（后端展示位不渲染折叠块，无需 `splitPromptSections`）。

`quoted` 本次只解析、不渲染：飞书 / 钉钉群聊里的引用段现状就被丢弃，UI 不展示即行为不变；字段先返回，为 §9 的「引用块」预留，避免下次再改一遍解析层。

### 3.3 边界用例

| 输入 | groupContext | quoted | body |
|---|---|---|---|
| `【群内最近消息】\nA：1\n\n【用户消息】\n张三：@梁子` | `A：1` | null | `@梁子` |
| `【群内最近消息】\nA：1\n\n【引用的消息】\nB：2\n\n【用户消息】\n张三：看下` | `A：1` | `B：2` | `看下` |
| `【引用的消息】\n告警内容\n\n看下这个`（私聊） | null | null | `告警内容\n\n看下这个` |
| `请把下面这段贴给模型：\n【用户消息】\n张三：x` | null | null | 原文（前缀不是背景段，不切） |
| `普通消息\n` | null | null | `普通消息\n`（恒等） |
| `【群内最近消息】\n[更早历史消息摘要]\n摘要正文\n[16:55] A：1\n\n【用户消息】\n张三：@梁子` | `[更早历史消息摘要]\n摘要正文\n[16:55] A：1` | null | `@梁子`（溢出摘要子段留在 groupContext 原文里，不单独拆） |
| `【用户消息】\n未知用户：@梁子` | null | null | `@梁子`（发送人前缀剥法与发送人名内容无关；`senderLabel` 为空时后端落 `未知用户`，格式同形） |

两点补充说明：

- **钉钉群聊发送人前缀**：钉钉落库用 `context.senderLabel?.trim() || context.senderName`（`dingtalk/agent-inbound-handler.ts`），发送人名可能含空格或英文（如 `Yang Jia Yi:`）——`SENDER_PREFIX_LINE = /^[^\n：]*：/` 以第一个全角冒号为界，只要求前缀行内无换行，与名字字符集无关，两种渠道同一条正则即可覆盖。发送人名里恰好含全角冒号（极端：昵称叫「王：五」）会剥多一层（body 变成 `五：@梁子`）——这是现状 `stripPromptSectionsForDisplay` 已有的边界，本次拆分不引入新风险，不扩大修复面。
- **正文首行无发送人前缀的防御**：若历史/异常数据里 `【用户消息】\n` 后首行不带 `：`，`SENDER_PREFIX_LINE` 不命中、`body` 保留整段原文——宁可多留也不误切，与现状一致。

## 4. 交互设计

### 4.1 位置与结构

折叠块放在 `.user-text` **之前**、`.message-content` 之内：

```
[群内消息 · 展开]            ← 折叠按钮（右对齐，小字，次要色）
┌────────────────────────┐
│  [16:55] 杨佳毅：...     │  ← 展开后：原文 pre-wrap，限高滚动
└────────────────────────┘
@梁子                        ← 现有气泡，不变
```

放在 `.user-text` 内会被 `.user-text.collapsed .user-text-content` 的 `-webkit-line-clamp` 一并截断（长会话里正文折叠时会把展开的上下文也裁掉），因此必须放在气泡外、`message-content` 内，独立成块。

### 4.2 默认展开规则

仅当 `groupContext != null` 时渲染折叠块，默认态按正文判断：

- `body.trim()` 为空，或「剥掉前导 @ 提及与空白后不剩任何字符」（正文只由 @ 提及和空白构成）→ **默认展开**。这正好覆盖「裸 @ 触发、真正需求在上文」的主场景。
- 其余 → **默认收起**，只留一行入口。

判定实现必须是「剥前导 @ 段后判空」，不能写成「剥掉全部 @ 词元后还有非 @ 内容就收起」以外更宽松的形式，也不能写成 `^(@\S+\s*)+$` 这种全匹配正则直接当唯一条件后忘掉 `body.trim()===''` 分支：两条路径（纯空白 / 纯 @）都是默认展开，合起来才是「正文没有实质内容」。注意飞书落库的 @ 形如 `@梁子`（text 原文保留 `@展示名`），`groupCommandTextOf` 一侧剥的是机器人名、落库文本不剥，所以正文里 @ 的是机器人昵称，判定按 `^(@[^\s]+)(\s+@[^\s]+)*\s*$` 逐个吃掉前导提及即可，无需理解提及指向。

**状态管理（评审修订：原稿「watch content 首次出现时初始化一次 + 手动操作后不覆盖」的描述有缺陷）**：组件用单一 `ref<DefaultExpandState>` 做状态，类型为：

```ts
/** auto = 默认态快照：groupContext 存在、按当时正文判定，用户尚未手动操作，随 groupContext
 *  变化重算；manual = 用户点击后的终态，不再被后续 content 变化覆盖。 */
type DefaultExpandState = { kind: 'auto'; expanded: boolean } | { kind: 'manual'; expanded: boolean }
```

转移规则：

1. **初值**按挂载当时的 content 判定：IM 落库消息经 REST 历史首次渲染时 groupContext 即已存在，直接得 `auto` 快照；乐观消息 content 无包装段（`groupContext == null`），折叠块整个不渲染，状态值不参与 UI，但 ref 仍初始化为 `auto` 快照（纯收起），避免后续 transfer 落空。
2. **`groupContext` 从 `null` 变为非空**（`user_message_saved` 回显、REST 重拉替换 content，或乐观消息被服务端文本覆盖）：状态为 `auto` 时按新 content 重算快照；状态为 `manual` 时保持用户选择。
3. **`groupContext` 从非空变为 `null`**（编辑重发后 `updateMessageContent` 原地改写 content，包装段随编辑消失）：重置回按新 content 判定的 `auto` 快照（新正文无群上下文，折叠块不渲染；若用户再次编辑带回了包装段，从干净快照重新开始，不复活旧展开态）。
4. 组件实例随消息列表重建（换会话、翻页加载）时状态自然回归默认，不做跨会话持久化——与现有 `userCollapsed` 同做法，刷新后回到默认态。

实现上就是一个 `watch(() => splitPromptSections(props.message.content).groupContext)`（`immediate: true`），分支按上述 2/3 转移；用户点击只把当前态改写为 `manual` 终态。不需要「已初始化」标志位，也不需要监听整个 `content`。

### 4.3 文案与无障碍

- 按钮主文案：`群内消息`；状态词：`展开` / `收起`。
- `title` / `aria-label`：`查看本次触发带入的群内消息（不含更早轮次已带入的上下文）`。
- 按钮带 `aria-expanded` 与 `aria-controls`，内容块 `id` 由 `message.id` 派生保证唯一；按钮是原生 `<button>`，键盘可操作。
- **不显示条数**：注入文本是「[时间] 发送人：内容」的整段拼接，单条消息内容本身可含换行，客户端无法可靠数出条数；显示错误条数比不显示更糟。若要条数，只能走结构化落库（§9 第 3 项）。

### 4.4 视觉与适配

- 复用既有变量：`--panel-line-strong`（左边框）、`--panel-muted`（次要文字）、`--aw-text-fine`（字号）、`--aw-radius-xs`，不新增主题色；深色主题自动跟随。
- 展开内容：`white-space: pre-wrap`、`font-size: var(--aw-text-fine)`、`max-height: 240px`、`overflow-y: auto`、`overscroll-behavior: contain`；长告警文本不撑爆会话。
- 收起时内容用 `v-if` 不渲染，避免 20 条群消息的 DOM 常驻。
- ≤768px 保持同样结构，按钮触控区域 ≥28px；折叠块宽度跟随 `message-content`（用户气泡 `max-width: 75%`）。

### 4.5 分享页与只读场景

`readonlyLinks === true`（只读分享页）时不渲染折叠块：

- 群上下文含群内其他同事的消息，匿名分享链接不应把别人的话暴露给外部访问者。
- 与其他只读差异（`hideSubagentProcess`、`show-user-copy=false`）同一处理位置，不加新 prop。

## 5. 改动清单

| 文件 | 改动 | 规模 |
|---|---|---|
| `desktop/src/utils/promptSections.ts` | 新增 `PromptSections` 类型与 `splitPromptSections`；`stripPromptSectionsForDisplay` 委托其 `body` | ~60 行 |
| `desktop/src/components/chat/MessageBubble.vue` | 新增 `imSections` / `imDefaultExpand`（§4.2 状态机）/ `contextExpanded` computed + watch；`.user-text` 前插入折叠块；新增样式段 | ~90 行 |
| `desktop/src/utils/promptSections.test.ts` | 补 `splitPromptSections` 用例（§3.3 全部边界 + 与 `stripPromptSectionsForDisplay` 结果恒等） | ~50 行 |
| `desktop/src/components/chat/MessageBubble.imContext.test.ts`（新） | jsdom 挂载断言（§6 出口 + 默认态 + 分享页隐藏 + §7 状态机转移） | ~110 行 |
| `tests/desktop-session-list-navigation.spec.ts` | 已 mock 带包装段的用户消息，补「气泡不出现包装段 + 出现群消息入口」断言 | ~10 行 |
| `skills/mao-cli/reference/desktop.md` | 在「飞书 / 钉钉群聊消息只显示用户正文」段落后补一句：气泡上方可展开查看本次带入的群内消息 | ~3 行 |
| `changelog/unreleased/2026-12-17-im-context-fold-in-bubble.md`（新） | 用户可见改动记一条（前端小节） | ~4 行 |

后端零改动，无数据库迁移。`desktop/src/components/task/sidebarVisual.ts` 与 `desktop/src/utils/imageUrlAnnotation.ts` 都经 `stripPromptSectionsForDisplay`/`userVisibleText` 间接受益，无需改动。

## 6. 受保护出口（必须继续只取正文）

| 出口 | 取值方式 | 回归断言 |
|---|---|---|
| 编辑回填 `editContent` | `userVisibleText(content)` | 编辑框不含 `【群内最近消息】`；重发后落库消息只被包装一次 |
| 复制 `displayText` | 用户消息走 `userText` | 剪贴板只有正文与图片注入行剥离结果 |
| 选中引用 `userAskExcerpt` / `userVisibleText` | 同口径 | 引用摘录只有正文 |
| 会话列表副标题 / 吸顶问题条 / 分叉标签 | `stripPromptSectionsForDisplay` | 不出现包装段 |
| Fork / 编辑重发 / 标题生成 | 服务端按原 content | 不受本次改动影响 |
| 会话首屏渲染 | 折叠块默认 `v-if` 不渲染正文 | 渲染用例断言 DOM 无群消息文本 |

## 7. 测试计划

1. **单元测试**：`splitPromptSections` 覆盖 §3.3 七种输入；额外断言 `stripPromptSectionsForDisplay(x) === splitPromptSections(x).body`（防两套逻辑漂移）；正文含 `【用户消息】` 字面量不误切；尾随空行恒等；既有 `promptSections.test.ts` 全部用例不改一行仍绿（委托重构的行为回归护栏）。
2. **组件测试**（jsdom，`MessageBubble.imContext.test.ts`；范式沿用 `MessageBubble.citations.test.ts` 的真挂载 + mock 桩）：
   - 群聊落库文本 + 裸 @ → 气泡正文为 `@梁子`，折叠块存在且默认展开，展开内容含告警文本；
   - 正文有实质内容 → 默认收起，点击后展开，再点收起；
   - `readonlyLinks=true` → 折叠块不渲染；
   - 进入编辑态 → 编辑框值与 `userVisibleText` 全等，不含包装段；
   - 非 IM 消息（无包装段）→ 不渲染折叠块，其余样式与现状一致；
   - **状态机转移**（§4.2）：挂载后 content 从无包装段变为带包装段（模拟 `user_message_saved` 回显）→ `auto` 快照按新正文重算；手动展开后 content 再变 → 保持 `manual`；content 从带包装段变回纯正文（模拟编辑重发）→ 折叠块消失、入口连带展开态重置，再次变回带包装段时从干净 `auto` 快照开始；
   - 正文纯空白（IM 纯图片消息 `【用户消息】\n杨佳毅：\n\n[图片 1] …`）→ 折叠块不渲染（groupContext 为 null），气泡行为与现状一致。
3. **E2E**：`tests/desktop-session-list-navigation.spec.ts` 的 mock 消息已带 `【群内最近消息】`，补「气泡不含包装段、出现入口」两条断言。
4. **手工检查**：深色/浅色主题；≤768px 窄栏；长上下文（20 条）展开后限高滚动；键盘 Tab 可达并可用 Enter 切换。

## 8. 风险与已知边界

1. **分享 payload 仍含群消息**：本次只在只读分享页隐藏 UI，分享快照（服务端返回的 `messages[].content`）里仍带群上下文文本。数据层的收口（分享快照生成时剥离或剔除上下文段）需单独评估，不作为本次范围；现状不因本次改动而扩大。
2. **文案歧义**：折叠块展示的是「本次触发新增的群内消息」，不是模型看到的全部上下文（更早消息随历史轮次保存）。用 title 明确说明，避免用户以为「模型只看到这几条」。
3. **误裁风险**：切分沿用 `isOnlySectionPreamble`，只有包装段在最前才生效；正文里贴 IM 日志不会被改写。单测覆盖。
4. **长文本性能**：收起态 `v-if` 不渲染；展开态限高滚动，不引入虚拟列表。
5. **历史脏数据**：旧版本落库结构一致，无需清洗；无包装段的旧消息自然不显示入口。
6. **与正文折叠叠加**：折叠块在 `.user-text` 外，不受 `isUserLong` 的 10 行 clamp 影响（实现时必须验证，勿放进 `user-text-content`）。
7. **Web / 安卓共用组件**：`MessageBubble.vue` 是桌面 Electron / Web / 安卓壳三端共用 UI（AGENTS.md 五端架构），本改动零平台分支代码，自动覆盖三端；无需 `Capacitor.isNativePlatform()` 守卫。
8. **乐观消息短暂无入口**：桌面端自己往 IM 绑定的会话发消息（多端场景）时，乐观气泡无包装段、无折叠块；`user_message_saved` 帧到达（或 REST 重拉）后 content 被带包装段的落库文本替换，入口按 §4.2 转移规则出现。这一瞬间的无入口是既有口径（乐观消息本来就只显示正文），不算回归。
9. **无障碍口径**：折叠按钮为原生 `<button>` + `aria-expanded`/`aria-controls`，满足 AGENTS.md「图标按钮必须带 aria-label 或 title」条款；本按钮有可见文字（`群内消息 展开/收起`），aria-label 仍按 §4.3 提供完整语义。

## 9. 工作量与后续

- 工作量：前端约 0.5–1 人日（含测试与文档），后端 0。
- 后续可选：
  1. **引用块**：群聊里 `【引用的消息】` 目前也被丢弃，可在同一折叠块内以「引用的消息」标签展示（解析已返回 `quoted`，UI 成本≈0），默认收起。
  2. **气泡菜单「查看模型输入」**：只读弹窗展示完整落库文本（含图片注入行），排查用。
  3. **结构化落库（方案 C）**：`message.metadata.im = { groupContext, quoted, body, count }`，展示不再依赖文本解析，可显示准确条数，并支持跳转飞书。成本约 1–2 人日，需前后端同改与历史回退解析。

## 10. 验收清单

- [ ] 用会话 #4350 那条「@梁子」的落库文本构造消息复现：气泡上方出现「群内消息」入口，裸 @ 默认展开，内容为告警与「能查到…是 BUG 吗？」两条。
- [ ] 展开内容与库中 `content` 的群上下文段逐字一致（仅做首尾 trim）。
- [ ] 编辑该消息时输入框只有 `@梁子`；复制只得到 `@梁子`。
- [ ] 只读分享页不出现该入口。
- [ ] 非 IM 会话的用户气泡渲染与改动前一致（无入口、无样式变化）。
- [ ] 深浅色主题与 ≤768px 窄栏显示正常，无横向溢出。
