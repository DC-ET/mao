# 【后端】在飞书通道工作区新建的 web 会话被误判为飞书通道会话：提示词称「已绑定飞书」，send_image/send_file 报「飞书会话未绑定」

> 发现时间：2026-12-18 10:42（agent 问题上报 #27）
> 现象载体：所有客户端在飞书通道工作区新建的会话（web / desktop / android，`source ≠ feishu`）；现场会话 `#4378`
> 严重程度：中（系统提示词误导 + `send_image` / `send_file` 返回「飞书发送失败」；快照仍保存在对话页，不影响消息落库与执行。另有 `ask_user_questions` 被屏蔽、任务终态 inbox 记录被跳过等连带影响）
> 当前状态：**已修复**（有 `session.source` 时以它判定飞书 / 钉钉通道会话；未传 source 的调用仍按 projectKey / workspace 兜底。记忆侧 `isRobotChannelProjectKey` 未改）

---

## 1. 现象

会话 `#4378`（用户 51 caihanzhi，Agent 5 梁子，标题「对比澳新履约报价」，2026-12-18 10:17 创建）里：

- 系统提示词带有「- 当前会话绑定了飞书：图片仅支持 PNG/JPG/JPEG/GIF/WebP 且不超过 10MB，文件不超过 30MB。…」；
- 但 `send_image` / `send_file` 返回 `channelStatus=failed`：
  `已放入当前对话，飞书发送失败：飞书会话未绑定，无法推送到飞书`
- 该会话在飞书侧没有任何群聊 / 私聊绑定（不是从飞书机器人消息创建的会话）。

## 2. 现场证据

`mao admin-session get --id 4378`：

| 字段 | 值 |
| --- | --- |
| source | `web` |
| projectKey | `feishu-2-private-51` |
| workspace | `/opt/mao-data/workspace/feishu-chat/2/private-51` |
| executionMode | CLOUD |
| createdAt | 2026-12-18T10:17:20 |

会话消息里命中 34 处 `飞书会话未绑定，无法推送到飞书` 的工具返回（形如 `已放入当前对话，飞书发送失败：飞书会话未绑定，无法推送到飞书；下载链接…`）。

## 3. 触发条件

1. 客户端（web / desktop / android）新建会话时，选到「飞书通道工作区」（`GET /v1/sessions/cloud-projects` 会返回 `kind: 'channel'` 的通道工作区给新建会话下拉共用）；
2. `createSession` 对通道工作区用 `parseChannelWorkspace` + `channelWorkspaceProjectKey` 自动推导出 `projectKey=feishu-{botId}-private-{userId}`（群聊为 `feishu-chat-{botId}-{chatId}`），但 `source` 仍是客户端自报的 `web` / `desktop` / `android`；
3. 后续判断是否「飞书通道会话」的 `isFeishuChannelSession()` 只看 `projectKey` 正则与 `workspace` 路径，不看 `session.source` → 误判。

## 4. 根因

`backend-ts/src/harness/tool/feishu-channel-tool.ts:13-16`：

```ts
export function isFeishuChannelSession(projectKey: string | null | undefined, workspace: string | null | undefined): boolean {
  if (projectKey != null && /^feishu-\d+-private-\d+$/.test(projectKey)) return true;
  return (workspace ?? '').replace(/\\/g, '/').includes('/feishu-chat/');
}
```

它只凭 `projectKey` / `workspace` 判断，不读 `session.source`。而真正由飞书入站创建的会话在建会话时写入 `source: 'feishu'`（`backend-ts/src/app-feishu-messaging.ts:90-96`），且都在 `feishu_session_channel` 有映射行；在通道工作区里由客户端新建的会话 `source` 是 `web` / `desktop` / `android`，没有该映射行。

误判链路：

| 步骤 | 位置 | 结果 |
| --- | --- | --- |
| 1 | `harness/core/prompt-engine.ts:904` `mediaToolHints()`：`isFeishuChannelSession(context.projectKey, context.workspace)` 为 true | 注入「当前会话绑定了飞书：…」（本次误导文案） |
| 2 | `harness/tool/impl/send-media-tool.ts:260-267` `detectSendChannel(session)` 返回 `feishu` | 走 `FeishuSendStrategy` |
| 3 | `FeishuSendStrategy.resolveTarget` → `feishuMessageService.findSessionChannel(sessionId)`（`feishu/message.service.ts:108-110`）返回 null | `{ ok: false, error: '飞书会话未绑定，无法推送到飞书' }` |
| 4 | `combineSendResult`（`send-media-tool.ts:430-470`）快照成功 + 通道失败 | `success=true`、`channelStatus=failed`、`error=已放入当前对话，飞书发送失败：…` |

### 连带误判（同一个 helper，全部只看 projectKey / workspace）

| 位置 | 影响 |
| --- | --- |
| `harness/core/harness-service.ts:826-840` `filterToolsForSession`（调用处 `:528`） | 这类会话的 `ask_user_questions` 被过滤掉 |
| `harness/tool/tool-dispatcher.ts:527`, `:535` | `ask_user_questions` 兜底返回「当前通道不支持向用户提问」 |
| `session/task-terminal.service.ts:303-304` | 跳过任务终态 inbox 记录（完成通知不落） |
| `memory/memory.service.ts:52-59` `isRobotChannelProjectKey` | 记忆按机器人通道项目处理 |
| `harness/tool/dingtalk-channel-tool.ts:10-13` `isDingtalkChannelSession` | 钉钉同构问题（`dingtalk-{botId}-private-{uid}` / `/dingtalk-chat/`） |

## 5. 数据佐证（生产只读）

`session` 表（deleted=0，`feishu-` 前缀 projectKey / `/feishu-chat/` 工作区）：

| 维度 | 数量 |
| --- | --- |
| `source='feishu'` | 2661 |
| `source='web'` | 653 |
| `source='desktop'` | 87 |
| `source='android'` | 9 |
| `source='web'` 且有 `feishu_session_channel` 行 | 0 |
| `source='feishu'` 且无 `feishu_session_channel` 行 | 233（全部是 SUBAGENT / SIDE_TASK 子会话） |

即：`session.source` 是判断「是否飞书通道会话」的可靠信号（`session.repository.ts:388` 注释亦写明 `session.source` 是「唯一渠道事实源」）；`source ≠ feishu` 却有飞书 projectKey / workspace 的会话共 749 条，都会命中同款误判。

## 6. 修复建议

**核心：以 `session.source === 'feishu'` 作为「是否飞书通道会话」的判据。**

1. `harness/tool/feishu-channel-tool.ts` / `dingtalk-channel-tool.ts`：`isFeishuChannelSession(projectKey, workspace, source?)` 增加第三参 `source`；传入时返回 `source === 'feishu'`（dingtalk 为 `source === 'dingtalk'`），不传时保持旧逻辑（兼容旧调用）。
2. 调用点传 `session.source`：
   - `prompt-engine.ts:904`：`AgentExecutionContext` 增加 `source?: string | null`，`harness-service.ts` 的 `buildContext` 里 `context.source = session.source`（同类先例：`:505` 的 `progressNoteExcluded` 已用 `session.source === 'weixin'`）；
   - `send-media-tool.ts`：`SendMediaSession` 增加 `source?: string | null`，`detectSendChannel` 传 `session.source`；
   - `harness-service.ts:528` 调 `filterToolsForSession(..., session.source)`；
   - `tool-dispatcher.ts:527,535`、`task-terminal.service.ts:303-304`、`dingtalk/runtime.ts:585,764` 直接从 session 读 `source`；
   - `memory.service.isRobotChannelProjectKey` 单独评估（建议本次不动）。
3. 测试：
   - `test/...` `send-media-tool.spec.ts:1045-1050` 的 `detectSendChannel` 用例增加 source 维度（`{ source: 'web', workspace: '/root/feishu-chat/1/x' }` → `chat`；`{ source: 'feishu', ... }` → `feishu`）；
   - 新增 `isFeishuChannelSession` 单测与 `mediaToolHints` / `filterToolsForSession` 断言。
4. 验证：
   - 用 `feishu-chat/2/private-51` 工作区新建 web 会话 → 提示词应变成「当前会话没有绑定外部通道：…」，`send_image` 返回 `channel=chat` / `channelStatus=skipped`；
   - 真飞书私聊 / 群聊回归：提示词仍为飞书限制，`send_image` `channel=feishu` 推送成功。

## 7. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| 误判 helper | `backend-ts/src/harness/tool/feishu-channel-tool.ts:13-16`、`harness/tool/dingtalk-channel-tool.ts:10-13` |
| 提示词注入（本次现象） | `backend-ts/src/harness/core/prompt-engine.ts:894-910`（`mediaToolHints`） |
| 通道检测（本次现象） | `backend-ts/src/harness/tool/impl/send-media-tool.ts:260-267` |
| 飞书会话映射查找 | `backend-ts/src/feishu/message.service.ts:108-110`、`feishu/message.repository.ts:382` |
| 结果合并（快照成功 + 通道失败） | `backend-ts/src/harness/tool/impl/send-media-tool.ts:430-470` |
| 通道工作区推导 projectKey | `backend-ts/src/session/session.service.ts:206-221`、`harness/container/channel-workspace.ts:61-110` |
| 客户端可选通道工作区 | `backend-ts/src/session/session.routes.ts:308-330` |
| 飞书创建会话写 `source='feishu'` | `backend-ts/src/app-feishu-messaging.ts:90-96` |
| `session.source` 渠道事实源说明 | `backend-ts/src/session/session.repository.ts:388` |
| 连带：工具过滤 | `backend-ts/src/harness/core/harness-service.ts:826-840`（调用处 `:528`） |
| 连带：提问兜底 | `backend-ts/src/harness/tool/tool-dispatcher.ts:527`, `:535` |
| 连带：任务终态 inbox | `backend-ts/src/session/task-terminal.service.ts:303-304` |
| 连带：记忆渠道判定 | `backend-ts/src/memory/memory.service.ts:52-59` |
