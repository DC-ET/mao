# 飞书群聊多机器人共享工作区（方案 A：扁平共享）技术设计

日期：2026-12-04
状态：待实施
决策记录：群聊内多个机器人由「按 bot 隔离」改为「同群扁平共享」一个工作区（`feishu-chat/{chatId}`）。备选的「群级根 + bot 子目录」（方案 B）与「维持隔离 + 跨 bot 只读工具」（方案 C）已评估，产品侧选择完全共享以最大化协作流（A 写代码 → B review → C 出文档）。

## 1. 现状与问题

- 群工作区路径：`{workspaceRoot}/feishu-chat/{accountId}/{chatId}`（`feishu-media.ts` `resolveFeishuChatWorkspace`， accountId 为机器人表自增 id；encodeURIComponent + 符号链接防护 + 越界校验）。
- 私聊路径：`{workspaceRoot}/feishu-chat/{accountId}/private-{userId}`，同一私聊多会话（`---`）共享根工作区。
- 群活跃会话按 `(appId, chatId)` 存于 `feishu_chat` 表，缓存 `sessionId / ownerUserId / workspace`。
- 问题：同群两个机器人工作区分属两棵子树，互不可见；群内文字上下文全量互通（每个 bot 各自收到全量群消息）而文件上下文断裂；同一文件被多 bot 各下载一份。

## 2. 目标路径

| 场景 | 现路径 | 新路径 |
|------|--------|--------|
| 飞书群聊 | `feishu-chat/{accountId}/{chatId}` | `feishu-chat/{chatId}` |
| 飞书私聊 | `feishu-chat/{accountId}/private-{userId}` | 不变 |
| 钉钉群聊（二期） | `dingtalk-chat/{botId}/{conversationId}` | `dingtalk-chat/{conversationId}` |
| 钉钉私聊（二期） | `dingtalk-chat/{botId}/p2p-{userId}` | 不变 |

无碰撞：群 chatId 为 `oc_` 前缀（钉钉 conversationId 为 `cid` 前缀，实施前用线上 DB 验证），bot accountId 为纯数字，`private-`/`p2p-` 前缀互斥。

语义变化（记录在案，已接受）：
- 群内所有成员触发的所有机器人的会话共用一个目录，互相可读写；无 ACL，隔离从「物理」降级为「约定」。
- 并发任务写同一目录（两个 bot 同时跑构建/git 会冲突）——提示词与文档缓解，不引入子目录。
- 群会话 projectKey 显式传参 `feishu-chat-{accountId}-{chatId}` 不变（`app-feishu-messaging.ts` sessionFactory 第 12 参）；`deriveProjectKey` 取路径末段，扁平前后都是 chatId，不受影响。

## 3. 代码改造点（一期：飞书 + 公共层）

### 3.1 路径解析拆分（feishu-media.ts）

- 新增 `resolveFeishuGroupWorkspace(root, chatId)`：`{root}/feishu-chat/{encodeURIComponent(chatId)}`，复用现有符号链接防护与越界校验（抽公共 guard）。
- `resolveFeishuChatWorkspace(root, accountId, leaf)` 保留仅服务私聊（leaf 固定 `private-{userId}`），或拆为 `resolveFeishuPrivateWorkspace`。
- 调用点替换：
  - `app-feishu-messaging.ts` sessionFactory 群分支 → `resolveFeishuGroupWorkspace`。
  - `feishu-media.ts` `resolveMergeWorkspace` 群分支、`downloadFeishuGroupImage`、`downloadFeishuGroupFile` → 新函数。

### 3.2 群媒体定位改为「行优先」（feishu-media.ts）

`resolveMergeWorkspace` / `downloadFeishuGroupImage` / `downloadFeishuGroupFile` 目前按公式重算路径。改造后与 `resolveQuotedWorkspace`（已读 `feishu_chat.workspace`，`feishu-media.ts:215-216`）统一口径：**先读 conversation 行的 workspace，无行才按新公式计算**。避免迁移被 RUNNING 跳过的会话出现「行里旧路径、公式新路径」的分裂。

### 3.3 channel-workspace.ts（容器挂载与总览公共层，最大隐性改动）

`parseChannelWorkspace` 现硬性要求 `{account}/{leaf}` 两级（depth≥2，防把账号目录整体挂进容器）。扁平后群目录只有一级，需扩展解析规则：

- depth=1 且 leaf 匹配群 id 形态（飞书 `oc_` 前缀 / 钉钉 `cid` 前缀）→ group 工作区，`accountId = null`（接口 `ChannelWorkspaceRef.accountId` 改 `string | null`）。
- depth=1 且 leaf 为 `private-*` / `p2p-*` / 纯数字 → 不是工作区（返回 null），账号目录仍不可挂载，隐私约束不破。
- depth=2 维持现状（存量 legacy 群 + 私聊），transition 期两套并存均合法。
- 更新文件头注释的布局说明。

消费者逐一回归（全部 grep 已定位）：
- `container-mount-planner.ts:177-182`：确认 depth-1 群目录可正常挂载（群工作区本就 ownerUserId=null 多人共享，挂载判定逻辑不变，只改深度）。
- `container-registry.ts:531/586/707/881`、`app-container-runtime.ts:136`：`isChannelWorkspace` 布尔判断，随 parse 自动生效。
- `workspace-overview.service.ts:140-177` `listManagedChannelDirs`：现为「账号目录 → leaf」两级枚举，改为「顶层项：群 id 形态 → 直接算群工作区；否则按账号目录展开 leaf」。`ChannelEntryRef.accountId` 传给前端展示处（工作区总览）适配 null → 显示「群工作区」。
- `session.routes.ts:908` `assertOwnedSessionWorkspace`：群工作区走「本人参与过」判定（`existsSessionUnderWorkspace` 前缀匹配），与 accountId 无关，扁平路径天然兼容，补一条单测确认即可。

### 3.4 会话创建失败回滚守卫（session.service.ts，安全修复）

`rollbackCreatedSession`（:351-360）失败即 `rmSync(workspace, recursive)`。共享后会把整个群目录（含其他 bot 与历史会话的文件）删光。注意该雷**今天就存在于私聊**（`private-{userId}` 多会话共享，任一会话创建失败回滚会删光共享目录）。

修复：删除前查 `sessionRepo` 同 workspace 引用数，仅当**仅本会话引用**时才删；否则跳过删除（残留空目录无害）。`:320` 的 `initializeCloudWorkspace` 回滚属另一流程（cloud 项目路径），核对后同款处理。

### 3.5 启动迁移（新模块 `feishu/workspace-migration.ts`，钉钉二期同构）

挂载点：create-app 装配序列中，**早于机器人 WS 连接建立、早于 CrashRecoveryRunner 续跑**（`app-lifecycle.ts`）。启动即跑、幂等、best-effort：

```
对每条 feishu_chat 行（chatId 不含 'p2p:' 前缀）：
  old = row.workspace；仅当 old 形如 …/feishu-chat/{accountId}/{chatId}（两级）时处理，否则 continue（幂等）
  new = resolveFeishuGroupWorkspace(root, row.chatId)
  busy = 该 old 路径下存在 status ∈ {RUNNING, QUEUED} 的会话
  if busy → 整行跳过（下次重启再迁；期间行优先口径保证媒体读写一致）
  if dir(old) 存在 且 dir(new) 不存在 → rename(old → new)（同盘原子、内容与相对路径不变），newForRow = new
  elif dir(new) 已存在（另一 bot 先到）→ rename(old → new/bot-{appId})，newForRow = new/bot-{appId}
  else（旧目录已不在）→ 仅改 DB，newForRow = new
  UPDATE session SET workspace = newForRow WHERE workspace = old   // 覆盖活跃 + /new 遗留 + 话题会话
  UPDATE feishu_chat SET workspace = newForRow WHERE id = row.id
逐行 try/catch，失败记日志继续；未迁移行在旧路径继续可用（parse 保留 depth-2 legacy）。
```

- 群目录内标准子目录 `chat-files/`、`quoted/` 随整目录搬移，历史消息里的相对路径引用继续有效。
- 后到 bot 的活跃会话落在 `bot-{appId}` 子目录，其下次 `/new` / 新话题 / 新触发建会话时落扁平根（`/new`「工作区与原会话同目录」的表述在 transition 期对这部分 bot 有一次例外，写进文档说明，旧目录清空后自然消失）。
- 入站文件落盘命名天然兼容共享：图片 `feishu-image-{messageId}{ext}` 同消息重复下载为同内容覆写；普通文件走 `resolveChatFileTarget` 同名避让（`feishu/chat-files.ts`），补跨 bot 同名用例。

### 3.6 运行时回退开关（可选，建议保留）

`FEISHU_GROUP_WORKSPACE_MODE` = `shared`（默认）| `per-bot`。`per-bot` 时 sessionFactory 与媒体公式回退两级路径、迁移整体跳过。价值：线上异常时无需回滚代码（纯代码回滚会让已扁平的存量会话在 docker 模式下重新判为非通道工作区）。约 20 行 + 迁移一个分支；若嫌配置矩阵重可在验证稳定后移除。

## 4. 二期：钉钉同构

- `dingtalk/workspace.ts` 拆 `resolveDingtalkGroupWorkspace`；`dingtalk/runtime.ts:138` sessionFactory 群分支替换；`resolveDingtalkWorkspace` 留私聊。
- channel-workspace.ts 解析补 `cid` 前缀 depth-1 分支（先以线上 DB 验证 conversationId 形态）。
- 迁移模块钉钉侧同构（`dingtalk-chat/{conversationId}` + `bot-{botId}` 碰撞子目录）。
- `DINGTALK_GROUP_WORKSPACE_MODE` 同款开关（与 3.6 同步裁剪）。

## 5. 测试计划（Vitest，`cd backend-ts && npm test`）

- 路径函数：扁平形状、encodeURIComponent、符号链接拒绝、越界拒绝；私聊不变。
- `parseChannelWorkspace`：depth-1 `oc_`/`cid` → group + accountId=null；depth-1 数字/`private-`/`p2p-` → null；depth-2 legacy 群与私聊不变。
- 迁移：首迁 rename、双 bot 碰撞落 `bot-{appId}`、RUNNING/QUEUED 跳过、p2p 行不动、幂等重跑、旧目录缺失仅改 DB、per-bot 模式整体跳过。
- sessionFactory：群会话落扁平路径；话题会话同；私聊回归不变。
- `rollbackCreatedSession`：共享 workspace（引用数 >1）不删、独占才删。
- 媒体：群文件定位行优先；跨 bot 同名文件不覆盖。
- 回归：现有 `app-feishu-messaging.spec.ts`、`feishu-session.spec.ts`、`feishu/chat-files.spec.ts`、message.service 相关 spec 全绿。

## 6. 发布与文档（按 AGENTS.md 流程）

1. 工作区提交并推 origin/main；后端 `npm run build && npm test`。
2. 线上操作全部在 `/opt/mao`：pull → 构建 → `restart-backend.sh`。纯后端变更，admin/desktop 无需部署。
3. `changelog/unreleased/2026-12-04-feishu-group-shared-workspace.md`（### 后端：群工作区共享、迁移行为、回退开关、回滚守卫修复）。
4. 文档同步：`skills/mao-cli/reference/feishu-bot.md`（新增「多机器人共享群工作区」小节：相互可见、并发风险、`bot-{appId}` 迁移子目录、`/new` 同目录 transition 例外、环境变量）、`reference/container.md`（挂载深度规则变化）、`reference/config.md`（新环境变量）、`reference/dingtalk-bot.md`（二期）。桌面/管理后台无 UI 改动。

## 7. 实施前需线上确认的三件事

1. `chat_id` 前缀：`SELECT DISTINCT LEFT(chat_id, 3) FROM feishu_chat WHERE chat_id NOT LIKE 'p2p:%'` 确认 `oc_`（钉钉 conversationId 形态同理）。
2. `/opt/mao` 是否启用 docker 容器运行模式：是则重点回归 container-mount-planner 对 depth-1 群目录的挂载。
3. 迁移前备份 `feishu_chat` 表与 `feishu-chat/` 目录（rename 不可逆窗口极短，但备份是零成本保险）。

## 8. 明确不做

- 不加跨 bot 只读工具、不加 ACL/审批（共享即产品语义）。
- 不动会话隔离模型：活跃指针、防抖、水位线、群消息日志仍按 bot 独立。
- 不迁移 p2p 布局；不做磁盘去重专项。
