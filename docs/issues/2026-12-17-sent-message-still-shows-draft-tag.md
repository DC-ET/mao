# 【前端】已发送消息在会话列表仍显示「草稿」标签：KeepAlive 缓存的旧 ChatInput 把已发送文本写回同一草稿键

> 发现时间：2026-12-17 17:44
> 现象载体：桌面端 / Web / 安卓共用聊天 UI（`desktop/`）；现场会话 `#4322`（模型切换兼容报错）
> 严重程度：低（仅列表展示错误：已发送并已开始执行的消息，左侧副标题仍带「草稿」标记；不影响消息落库、执行与重发）
> 当前状态：**已修复**（dirty + 写入版本号双重守卫 + KeepAlive 重激活恢复；回归单测 `ChatInput.dual-instance-draft.test.ts`）
> 现场截图：https://ai-agent-mao.obs.cn-east-3.myhuaweicloud.com/uploads/2/1797501169845_image.png

---

## 1. 现象

会话 `#4322` 右侧已显示用户消息「发布测试/预发/生产」（17:44），下方 Agent 也已开始回复（「开始发布。我先检查分支的集成区、发布区状态。」），输入框为空（显示「正在运行，消息将进入队列…」占位），但左侧列表该会话行副标题仍是 **「草稿 发布测试/预发/生产」**（`draft-tag` + 草稿正文）。

即：**消息已经发出且服务端已落库执行，本机草稿槽位里却还有同一段文本。**

## 2. 现场证据（生产只读核对）

| 时间（2026-12-17） | 事实 |
| --- | --- |
| 17:30:35 → 17:30:36 | `message_queue` 最后一条排队消息（`id=962`「统一压缩到 2048 吧，等比例缩小」）入队并被消费 |
| 17:33:50 | 上一轮 ASSISTANT 收尾消息落库（`id=1675892`），会话回到空闲 |
| 17:44:12.559 | USER 消息落库（`id=1676435`「发布测试/预发/生产」）；`message_queue` 无对应行 → **空闲态直发**，走 `sendMessageAndWaitForSave`，不是排队路径 |
| 17:44:17.969 | ASSISTANT「开始发布。我先检查分支的集成区、发布区状态。」落库（`id=1676440`）→ `user_message_saved` 已确认、`clearDraft` + `clearInput` 已执行过 |

时间线说明发送链路本身正常：`user_message_saved` 确认回来了（否则助手不会开始执行），草稿也已清除；列表里的「草稿」是**清除之后被本机另一个输入框实例重新写回**的。

## 3. 触发条件

需要「同一会话同时存在两个存活的 `ChatInput` 实例、共用同一个草稿键 `s:<sessionId>`」：

1. 用过**分屏**，或把聊天页签在 Pane 之间移动过（`splitPane('chat')` / `moveTabToPane('chat')` / `collapseToPane` / `closeSplit`）；
2. 旧的那个 `MainChatPane` 被 `KeepAlive` 缓存（停用但未卸载），其 `ChatInput` 编辑器里还留着同一段文本；
3. 在新实例里发送该消息（只清了发送实例的编辑器与草稿槽位）；
4. 旧实例之后发生下列任一动作，把旧文本「兜底保存」回草稿槽位：
   - **切会话 / 进入新建任务**：`draftKey` 变化 → `watch(draftKey)` 里 `saveDraft(oldKey)`；
   - **KeepAlive 淘汰或所在 Pane 容器卸载**：`onBeforeUnmount` 里 `saveDraftBeforeEditorDestroy()`。

若旧实例在停用期间被触发（未被挂载恢复），发送实例的 `draftKey` 没变、不会重新 `restoreDraft`，于是可见输入框保持空白、左侧却出现草稿 —— 即截图状态。
（若同时触发会话切换/收起分屏后的重新挂载，`restoreDraft` 会把写回的文本重新填回输入框，表现为输入框里又出现已发送的那句话。）

## 4. 根因

**草稿键只有会话维度 `s:<sessionId>`（全局 `activeSessionId`），不区分 ChatInput 实例；分屏/跨 Pane 移动后旧实例被 KeepAlive 缓存且仍在监听 `draftKey`，它的「切键保存 / 卸载兜底保存」不校验自己是否是当前活跃输入框，也不校验内容是否已被发送清除，于是把旧文本写回已清掉的槽位。**

链路：

1. 草稿键：`desktop/src/components/chat/ChatPanel.vue:594-597`
   ```ts
   const currentDraftKey = computed<string | null>(() => {
     if (isNewTaskMode.value) return 'new'
     return sessionStore.activeSessionId ? `s:${sessionStore.activeSessionId}` : null
   })
   ```
   分屏设计文档 `docs/plan/2026-12/2026-12-02-desktop-tab-split-view-technical-design.md:377` 的假设是「草稿键已经是会话维度，无需加 pane 维度」——该假设成立的前提是**同一时刻只有一个输入框实例在写这个键**，分屏/跨 Pane 移动后不成立。

2. 会产生两个 `MainChatPane`（各自一个 `ChatInput`）的路径：
   - `CenterTabContainer.vue:3-4`：`<KeepAlive :max="20">` 内 `MainChatPane` 按 `${paneId}:chat:0` 缓存；Pane 切走非 chat 页签时只是停用（不卸载），实例与 watcher 仍存活。
   - `useCenterTabs.ts:732-746` `splitPane('chat')`：`chatPaneId` 转到新 Pane，旧 Pane 的 `MainChatPane` 被停用缓存、新 Pane 挂载第二个 `MainChatPane`。
   - `useCenterTabs.ts:780-796` `moveTabToPane('chat')`：同理，源 Pane 的 chat 实例被缓存、目标 Pane 挂载/复用另一实例。
   - `useCenterTabs.ts:831-858` `collapseToPane` / `closeSplit`：被移除 Pane 的 `CenterPane` 卸载，其 `KeepAlive` 里的缓存实例会走 `unmount`。

3. 发送只清「当前实例」：
   - `ChatPanel.vue:22`（居中态）与 `:222`（docked）两个 `ChatInput` 共用同一 `ref="chatInputRef"`，`handleSend` 里 `clearDraft(draftKeyAtSend)`（`:862` / `:875`）与 `clearInputIfUnedited` → `chatInputRef.clearInput()`（`:904-909`）只作用于当前挂载的输入框；
   - `ChatInput.vue:1318-1328` `clearInput()` 只清自己的编辑器并 `draftStore.clearDraft(props.draftKey)`；另一个实例的 `editorContent` 原封不动。

4. 旧实例的兜底保存把文本写回：
   - `ChatInput.vue:830-839`：`watch(() => props.draftKey, (newKey, oldKey) => { saveDraft(oldKey); ... })` —— 停用的缓存实例也会跑（KeepAlive 只停用渲染，不停用响应式 watcher），`saveDraft(oldKey)` 用**自己的旧编辑器内容** `setDraft(oldKey, ...)`；
   - `ChatInput.vue:537-546` + `:761`：`onBeforeUnmount → saveDraftBeforeEditorDestroy → saveDraft(props.draftKey)`，KeepAlive 淘汰（`:max="20"`）或所在 Pane 卸载时触发同样逻辑；
   - `ChatInput.vue:751-755` `persistEditor` 的防复活判断只有 `draftStore.isCleared(key)`，而 `clearedKeys` 只有 `clearDraftAndMark`（删除会话/边路任务，`draft.ts:316-320`）会置位；发送路径用的 `clearDraft`（`draft.ts:306-314`）按设计不置位（`changelog/2026/08.md:20` 修过「发送后草稿永久失效」，`setDraft` 会解除标记）——所以旧实例的 `saveDraft` 一路绿灯写入。

5. 列表立即反映：`TaskSidebarSessionRow.vue:171-176` 的 `draftText` 读 `draftStore.getDraft(key) ?? getDraftMeta(key)`（`key = s:<id>`，`:94-96` 渲染 `<span class="draft-tag">草稿</span>`）；`setDraft` 内 `touch()` 递增 `revision` → 行内 computed 重新求值 → 已发送消息重新挂上「草稿 发布测试/预发/生产」。

同类根因的其他表现：停用/卸载的旧实例写回的内容如果与用户新输入不同，还会**覆盖**用户刚打的草稿（同一键后写覆盖先写）。

## 5. 组件级复现（已验证）

用现有 `ChatInput` 组件测试写法（jsdom + `createApp`，`draftKey` 用 `ref` 驱动）挂两个共享 `s:1` 的实例：

```ts
// A（旧实例）先输入，草稿 s:1 = "发布测试/预发/生产"
// B（新实例）挂载时 restoreDraft 读到同一份草稿，编辑器里也有这段文本
draftStore.clearDraft('s:1')
b.input!.clearInput()               // 模拟从 B 发送：清草稿 + 清编辑器
expect(draftStore.getDraft('s:1')).toBeUndefined()

keyA.value = 's:2'                  // 切走会话：A 的 draftKey 变化 → watch 里 saveDraft(oldKey)
// 结果：draftStore.getDraft('s:1')?.text === '发布测试/预发/生产'  ← 已发送文本被写回
```

卸载路径同样命中：`a.destroy()`（模拟 KeepAlive 淘汰 / Pane 卸载）后 `draftStore.getDraft('s:1')?.text` 重新等于「发布测试/预发/生产」。

两条用例在当前 `main` 上均实测通过（临时用例，验证后已删除，未入库）。

## 6. 影响范围

- 仅影响左侧会话列表副标题的「草稿」标记（以及草稿槽位内容）；不影响消息发送、落库、执行。
- 需要「分屏/跨 Pane 移动过聊天页签」这一前提；单 Pane、未分屏的使用方式不会出现第二个实例，不受影响。
- 附带风险：旧实例写回还会覆盖用户在发送后新输入的同会话草稿（同一键后写覆盖先写）。
- 与以下非缺陷情况区分：
  - **乐观上屏窗口**：`prepareAndSendMessage` 先 `addUserMessage` 再等 `user_message_saved`，确认前草稿本来就还在（正常 ≪1s 消失，不属于本缺陷）；
  - **多窗口/多标签不同步**：草稿只存本机内存 + IndexedDB，无跨窗口同步（设计如此）；
  - **保存确认超时 60s 按失败处理**：`waitForMessageSaved` 超时保留草稿，若服务端实际已落库会出现同样观感（已知既有机制，见 `docs/code-review/2026-08/2026-08-22-code-review-01.md:44`）。

## 7. 修复建议

> **落地记录（2026-12-17）**：已按方案 A 增强 实现，比文档多一层保护——仅 dirty 挡不住主场景（旧实例 A 的 dirty 在发送前就是 true：用户先在 A 里打的字），故再加「写入版本号比对」：
> - `draft.ts`：`getDraftGeneration(key)` 暴露 store 内部 `generation` 计数（`setDraft`/`clearDraft`/`rekey` 推进）。
> - `ChatInput.vue`：`dirty`（`onUpdate` 避开 `restoringDraft` 置位；`restoreDraft`/`clearInput` 复位）+ `observedGenerations`（本实例观察的各键版本号）；切键 `saveDraft(oldKey)` 与 `onBeforeUnmount` 的兜底保存改走 `saveFallback`（dirty + 版本号双守卫）；`onActivated` 重新 `restoreDraft`（首次挂载触发的 activated 跳过）；程序化填充（`restoreContent`/`insertText`）置 dirty。
> - 回归单测：`ChatInput.dual-instance-draft.test.ts`（5 条：切键写回、卸载写回、覆盖新草稿、正常流不丢草稿、KeepAlive 重激活恢复；修复前 3 条失败、修复后全过）。

**方案 A（推荐）：ChatInput 记录「脏」标记，兜底保存只在用户于本实例真实编辑过时才写**

- 组件内维护 `dirty`（`onUpdate` 置 `true`；`restoreDraft`、`clearInput` 后置 `false`）。
- `watch(draftKey)` 的 `saveDraft(oldKey)` 与 `onBeforeUnmount` 的 `saveDraftBeforeEditorDestroy` 只在 `dirty === true` 时执行；`onUpdate` 的防抖持久化不受影响（本来就意味着用户正在该实例输入）。
- 停用缓存的旧实例未再编辑（`dirty === false`），切键/卸载不会再写回旧文本；重新激活（`onActivated`）时按当前 `draftKey` 重新 `restoreDraft`，对齐 store 最新状态（避免旧编辑器内容重新露出）。
- 优点：不依赖 KeepAlive 的停用语义，也顺带挡住「旧实例后写覆盖新草稿」。

**方案 B（配合 A 或单独）：停用态实例禁止保存**

- `onDeactivated → active = false`、`onActivated → active = true` 并 `restoreDraft(props.draftKey)`；`persistEditor` 增加 `if (!active) return`。
- 仅覆盖 KeepAlive 场景，卸载瞬间（`onBeforeUnmount`）需结合 `active` 判断；不如方案 A 通用。

**不建议**：给 `clearDraft` 加 `clearedKeys` 标记（会导致该会话之后再也保存不了草稿——`persistEditor` 先于 `setDraft` 判断 `isCleared`，正是 `changelog/2026/08.md:20` 修过的老问题）；给草稿键加 pane 维度也不可取（设计要求跨 Pane 移动后草稿仍可恢复）。

**回归用例**：把第 5 节的组件测试固化为正式单测（两个 `ChatInput` 共享同一 `draftKey`：A 输入 → B 恢复后发送清除 → A 切键 / A 卸载，断言 `draftStore.getDraft('s:1')` 为空；并断言 A 重新激活后按 store 最新内容恢复）。

## 8. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 列表「草稿」标记渲染 | `desktop/src/components/task/TaskSidebarSessionRow.vue:94-96`、`:171-176` |
| 草稿键（仅会话维度） | `desktop/src/components/chat/ChatPanel.vue:594-597` |
| 发送清草稿（两条路径） | `desktop/src/components/chat/ChatPanel.vue:858-867`（队列）、`:871-878`（等保存确认）、`:904-909`（`clearInputIfUnedited`） |
| 清输入框（只清当前实例） | `desktop/src/components/chat/ChatInput.vue:1318-1328` |
| 切键兜底保存（缺陷点 1） | `desktop/src/components/chat/ChatInput.vue:830-839` |
| 卸载兜底保存（缺陷点 2） | `desktop/src/components/chat/ChatInput.vue:537-546`、`:761` |
| 保存防复活判定（只挡 `clearedKeys`） | `desktop/src/components/chat/ChatInput.vue:751-755`、`desktop/src/stores/draft.ts:153`、`:306-320` |
| hydrate 跳过已清除键（同样只看 `clearedKeys`） | `desktop/src/stores/draft.ts:388` |
| KeepAlive 缓存聊天面板 | `desktop/src/components/center/CenterTabContainer.vue:3-4` |
| chat 页签拆分/跨 Pane 移动/收起 | `desktop/src/composables/useCenterTabs.ts:732-746`、`:780-796`、`:831-858` |
| 双 Pane / 单 Pane 两个 slot 出口 | `desktop/src/components/center/CenterPaneLayout.vue:4-33`、`:35-47` |
| 分屏设计假设（「无需加 pane 维度」） | `docs/plan/2026-12/2026-12-02-desktop-tab-split-view-technical-design.md:377` |
| 发送乐观上屏 / 保存确认 | `desktop/src/composables/useChat.ts:601-608`（`addUserMessage`）、`desktop/src/composables/chatSessionActions.ts:79`（`waitForMessageSaved`） |
