# 飞书群聊多机器人共享工作区（方案 A：扁平共享）技术设计

日期：2026-12-04（2026-12-07 评审补充 §9）
状态：**搁置**（2026-12-07：是否实施尚未决策；§9 仅补齐迁移口径，不代表排期）
决策记录：群聊内多个机器人由「按 bot 隔离」改为「同群扁平共享」一个工作区（`feishu-chat/{chatId}`）。备选的「群级根 + bot 子目录」（方案 B）与「维持隔离 + 跨 bot 只读工具」（方案 C）已评估，产品侧选择完全共享以最大化协作流（A 写代码 → B review → C 出文档）。
补充决策（2026-12-07）：① `project_key` 统一为 `feishu-chat-{chatId}`（去掉 bot 维度）；② 磁盘空间紧张，迁移**不做任何备份**（不 dump 表、不复制目录），回滚仅依赖迁移映射表；③ 同群多 bot 的目录**做文件级合并，不建 `bot-{appId}` 子目录**。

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

> **2026-12-07 评审补充**：线上盘点后本节被判定不完整（迁移面漏表、蓝绿并发、projectKey 口径等），实施以 **§9** 为准，本节伪代码仅保留最初思路。

挂载点：create-app 装配序列中，**早于机器人 WS 连接建立、早于 CrashRecoveryRunner 续跑**（`app-lifecycle.ts`）。启动即跑、幂等、best-effort：

```
对每条 feishu_chat 行（chatId 不含 'p2p:' 前缀）：
  old = row.workspace；仅当 old 形如 …/feishu-chat/{accountId}/{chatId}（两级）时处理，否则 continue（幂等）
  new = resolveFeishuGroupWorkspace(root, row.chatId)
  busy = 该 old 路径下存在 status ∈ {RUNNING, QUEUED} 的会话
  if busy → 整行跳过（下次重启再迁；期间行优先口径保证媒体读写一致）
  if dir(old) 存在 且 dir(new) 不存在 → rename(old → new)（同盘原子、内容与相对路径不变），newForRow = new
  elif dir(new) 已存在（另一 bot 先到）→ rename(old → new/bot-{appId})，newForRow = new/bot-{appId}   // 已废弃：2026-12-07 改为文件级合并，见 §9.3
  else（旧目录已不在）→ 仅改 DB，newForRow = new
  UPDATE session SET workspace = newForRow WHERE workspace = old   // 覆盖活跃 + /new 遗留 + 话题会话
  UPDATE feishu_chat SET workspace = newForRow WHERE id = row.id
逐行 try/catch，失败记日志继续；未迁移行在旧路径继续可用（parse 保留 depth-2 legacy）。
```

- 群目录内标准子目录 `chat-files/`、`quoted/` 随整目录搬移，历史消息里的相对路径引用继续有效。
- ~~后到 bot 的活跃会话落在 `bot-{appId}` 子目录，其下次 `/new` / 新话题 / 新触发建会话时落扁平根~~。**已废弃（2026-12-07）**：改为文件级合并，迁移后目录内不存在 `bot-{appId}`，所有 bot 的新旧会话都落在扁平根。
- 入站文件落盘命名天然兼容共享：图片 `feishu-image-{messageId}{ext}` 同消息重复下载为同内容覆写；普通文件走 `resolveChatFileTarget` 同名避让（`feishu/chat-files.ts`），补跨 bot 同名用例。

### 3.6 运行时回退开关（可选，建议保留）

`FEISHU_GROUP_WORKSPACE_MODE` = `shared`（默认）| `per-bot`。`per-bot` 时 sessionFactory 与媒体公式回退两级路径、迁移整体跳过。价值：线上异常时无需回滚代码（纯代码回滚会让已扁平的存量会话在 docker 模式下重新判为非通道工作区）。约 20 行 + 迁移一个分支；若嫌配置矩阵重可在验证稳定后移除。

## 4. 二期：钉钉同构

- `dingtalk/workspace.ts` 拆 `resolveDingtalkGroupWorkspace`；`dingtalk/runtime.ts:138` sessionFactory 群分支替换；`resolveDingtalkWorkspace` 留私聊。
- channel-workspace.ts 解析补 `cid` 前缀 depth-1 分支（先以线上 DB 验证 conversationId 形态）。
- 迁移模块钉钉侧同构（`dingtalk-chat/{conversationId}`，多 bot 同样走文件级合并，不建子目录）。
- `DINGTALK_GROUP_WORKSPACE_MODE` 同款开关（与 3.6 同步裁剪）。

## 5. 测试计划（Vitest，`cd backend-ts && npm test`）

- 路径函数：扁平形状、encodeURIComponent、符号链接拒绝、越界拒绝；私聊不变。
- `parseChannelWorkspace`：depth-1 `oc_`/`cid` → group + accountId=null；depth-1 数字/`private-`/`p2p-` → null；depth-2 legacy 群与私聊不变。
- 迁移：首迁 rename、多 bot 目录文件级合并（同内容去重、不同内容改名 `{stem}.bot-{id}{ext}`、`.git`/`node_modules` 不逐文件合并）、RUNNING/QUEUED 跳过、p2p 行不动、幂等重跑、旧目录缺失仅改 DB、per-bot 模式整体跳过。
- sessionFactory：群会话落扁平路径；话题会话同；私聊回归不变。
- `rollbackCreatedSession`：共享 workspace（引用数 >1）不删、独占才删。
- 媒体：群文件定位行优先；跨 bot 同名文件不覆盖。
- 回归：现有 `app-feishu-messaging.spec.ts`、`feishu-session.spec.ts`、`feishu/chat-files.spec.ts`、message.service 相关 spec 全绿。

## 6. 发布与文档（按 AGENTS.md 流程）

1. 工作区提交并推 origin/main；后端 `npm run build && npm test`。
2. 线上操作全部在 `/opt/mao`：pull → 构建 → `restart-backend.sh`。纯后端变更，admin/desktop 无需部署。
3. `changelog/unreleased/2026-12-04-feishu-group-shared-workspace.md`（### 后端：群工作区共享、迁移行为、回退开关、回滚守卫修复）。
4. 文档同步：`skills/mao-cli/reference/feishu-bot.md`（新增「多机器人共享群工作区」小节：相互可见、并发风险、**存量目录按文件级合并（同内容去重、冲突文件改名 `{stem}.bot-{id}{ext}`、`.git` 不合并）**、环境变量）、`reference/container.md`（挂载深度规则变化）、`reference/config.md`（新环境变量）、`reference/dingtalk-bot.md`（二期）。桌面/管理后台无 UI 改动。

## 7. 实施前需线上确认的三件事

1. `chat_id` 前缀：`SELECT DISTINCT LEFT(chat_id, 3) FROM feishu_chat WHERE chat_id NOT LIKE 'p2p:%'` 确认 `oc_`（钉钉 conversationId 形态同理）。
2. `/opt/mao` 是否启用 docker 容器运行模式：是则重点回归 container-mount-planner 对 depth-1 群目录的挂载。
3. ~~迁移前备份 `feishu_chat` 表与 `feishu-chat/` 目录~~。**2026-12-07 决策：磁盘空间紧张，不做任何备份**（不 dump、不复制目录）；回滚只依赖迁移映射表，详见 §9.4。

## 8. 明确不做

- 不加跨 bot 只读工具、不加 ACL/审批（共享即产品语义）。
- 不动会话隔离模型：活跃指针、防抖、水位线、群消息日志仍按 bot 独立。
- 不迁移 p2p 布局；不做磁盘去重专项。

## 9. 存量迁移补充（2026-12-07 评审，实施以本节为准）

§3.5 的方向（启动期、幂等、rename 优先）成立，但**不足以覆盖线上存量**：缺 3 个 P0（迁移面漏表、蓝绿并发、projectKey 口径）与 5 个 P1。以下为补齐后的完整口径。

### 9.1 线上实测基线（2026-12-07：生产库 + 工作区实盘 + 飞书 OpenAPI 交叉核对）

| 项 | 实测 |
|---|---|
| 群工作区目录 | **140 个**（`feishu-chat/{botId}/{chatId}`，4 个 bot 有群会话） |
| 不同群 `chat_id` | **137 个**（全部 `oc_` 前缀，1870 条群会话无例外） |
| 磁盘占用 | **51.6 GB / 2,059,754 文件**；空目录 25 个 |
| 群会话 | 1,870 条（未删 1,814） |
| `feishu_chat` 群行 | 140 行，`workspace` 与公式 100% 一致（0 行偏差），与磁盘目录 1:1，无孤儿 |
| 多 bot 同群 | **3 个群 / 6 个目录**（见下表） |
| 当前仍 2 bot 在群 | 1 个（"试一下"，两侧目录均为空） |

| 群 | chat_id | 目录 | 会话 | 体积 |
|---|---|---|---|---|
| AI 开发群（梁子快跑） | `oc_4c6eb79e5d184dfab08b35e77ba73b12` | bot1 + bot2 | 5 已删 + 4 已删 | 2.5GB + 空 |
| 前台业务告警群P1 | `oc_b3a49775d13272939091d56ee2d9438f` | bot1 + bot2 | 1 已删 + 1 活跃 | 22.7MB + 35.6MB |
| 试一下 | `oc_974407c25bdaede0abb4855ec4a361c5` | bot1 + bot2 | 各 1 已删 | 空 + 空 |

两个已验证前提：

- `chat_id` / `message_id` 在同一租户内**跨应用稳定**（告警群两个 bot 的日志出现同一条 `message_id`、同一秒、同一句人类消息），按 chat_id 聚合并群可靠；但**群名不可用于聚合**（叫"余杰"的群有 15 个不同 chat_id）。
- `open_id` 按应用隔离（同一人在两个 bot 下 open_id 不同）。共享工作区后，成员身份、上传归属必须统一按 `union_id` / Mao userId 归一，否则同一个人会被当成两个人。

结论：**数据量不是风险**（rename 同盘原子），风险全在"路径引用面"——而引用面比 §3.5 写的大。

### 9.2 §3.5 的缺口

**P0-1 迁移面漏了三类同路径引用（均有实测行数）**

| 表 | 行数 | 处理方式 |
|---|---|---|
| `session_workspace_rules` | 1,610 | `workspace` 精确替换；`source_path`（全部指向 `{workspace}/AGENTS.md`）按前缀替换，否则工作区规则源失效 |
| `workspace_env_variable` | 5 | `workspace_path` 精确替换。唯一键 `(workspace_path, user_id, env_key)`，两个 bot 目录合并时可能撞键：保留 `updated_at` 最新，其余写冲突报告（**禁止静默丢弃**，这些是 AK/SK 类变量） |
| `feishu_group_message_log.content` | 1,988 | 历史消息里的 `@{/opt/.../feishu-chat/{botId}/{chatId}/chat-files/...}@` 绝对路径按 `(app_id, chat_id)` 前缀替换；**多 bot 合并群必须先按 `workspace_file_map` 逐文件精确替换**（文件可能被去重/改名），否则迁移后全部 404 |

次要建议一并处理：`scheduled_task.prompt`（62 行含旧绝对路径）、`feishu_chat.context_summary`（1 行）。
已确认无需处理：`session.context_manifest_json` / `steps_json` / `runtime_status_json` / `summary`、`signal_watcher.script_path`；`memory_item` 当前 0 行，但迁移脚本仍要按 §9.3 第 5 步覆盖 project_key。

**P0-2 蓝绿双实例并发迁移**：后端蓝绿（9080↔9081）两个进程都会在启动时跑迁移，rename / UPDATE 会竞争。必须用 `SELECT GET_LOCK('mao_feishu_ws_migrate', 0)`（`db/flyway.ts:240` 已有先例）串行化；拿不到锁的实例直接跳过并记日志。不能依赖"先启动的实例一定先跑完"。

**P0-3 `channelWorkspaceProjectKey` 的 null 分支未定义**：§3.3 只把 `ChannelWorkspaceRef.accountId` 改成 `string | null`，但 `channelWorkspaceProjectKey` 仍拼 `feishu-chat-${accountId}-${leaf}`，会产出 `feishu-chat-null-{chatId}`。影响 `session.service.ts:222`（工作区选择器新建会话）与 `session.routes.ts:360`（`/projects` 的 name，前端建会话时原样回传）。**2026-12-07 已决策统一口径**：群 project_key 一律 `feishu-chat-{chatId}`（无 bot 维度），需要同步改动的点：

- `channel-workspace.ts:111` 与 `app-feishu-messaging.ts:93`：群分支改为 `feishu-chat-{chatId}`（私聊不变）。
- `memory.service.ts:55`：`/^feishu-chat-\d+-/` 只认 bot 维度旧格式，新格式必须补 `^feishu-chat-oc_`，否则 `isRobotChannelProjectKey(projectKey, null)` 会把群聊键当成真实项目键，渠道会话会写进 PROJECT 级记忆。
- 前缀型消费方不受影响：`app-feishu-handler.ts:219` 的 `['feishu-chat-']`、`session.repository.ts:390` 的群聊过滤都按前缀匹配，新格式同样命中。
- 迁移时同步改写历史 `session.project_key`（`feishu-chat-{botId}-{chatId}` → `feishu-chat-{chatId}`）与 `memory_item.project_key`（当前 0 行，脚本仍要覆盖）。

**P1-1 缺迁移后对账**：仅靠 `feishu_chat` 行驱动且无收尾断言，发现不了孤儿目录与残留引用。补齐见 §9.3 第 6 步。

**P1-2 多 bot 合并的路径失配（2026-12-07 决策：改为文件级合并）**：不做 `bot-{appId}` 子目录后，"历史路径继续有效"只对单 bot 的整目录 rename 成立；被合并目录里的文件会因"内容相同去重"或"内容冲突改名"改变路径，历史绝对路径必须按**逐文件映射**改写（不能只做目录前缀替换）。实测唯一需要真实合并的群 `oc_b3a49775…`：bot1 2059 文件 / bot2 4247 文件，同名 2054 个（2015 个内容完全相同、1 个同大小不同内容），不同大小 38 个 → 预计改名 39 个文件。合并规则见 §9.3 第 4 步。

**P1-3 容器未处理**：常驻容器创建时把旧路径 bind mount 进容器；rename 后容器内旧路径仍指向同一 inode（看似可用），而宿主新路径要等 `ensureWorkspaceMounted` 触发重建才可见。迁移后需按映射涉及的 `(user, agent)` 去重后主动回收重建容器，否则容器内外路径分裂。

**P1-4 备份方式不可行（2026-12-07 决策：不做备份）**：§7.3 的目录备份是 51.6GB / 206 万文件，磁盘空间不足。最终决策是**不备份**：用「mapping 表 + 可逆替换」替代快照，迁移逻辑先在测试环境用样本数据演练后再上生产；另保留 `df` 同盘校验（跨盘 rename 会退化成复制，反而更耗空间）。

**P1-5 busy 跳过无补偿**：只写"下次重启再迁"，长期不重启就永久滞留旧路径。至少加进程内延迟重试（如每 10 分钟重扫 busy 清单），并保留待迁清单日志。

**P2-1 删除类守卫审计结论**：`deleteWorkspaceDirectory` 目前只被 `rollbackCreatedSession`（`session.service.ts:369`）与 git clone 失败回滚（`:331`，仅 projects 路径）调用；会话删除只清 `mao-runtime-` 前缀（`:866-880`）。即 **§3.4 的守卫是唯一必须补的删除点**，其余无需改，实施时不必重复审计。

### 9.3 迁移规格（替代 §3.5 伪代码）

```
0) 前置（一次性）
   - GET_LOCK；确认 chat_id 均为 oc_ 前缀；确认新旧目录同盘（stat -f）
   - 建映射表（不做备份，见 9.4）
     workspace_migration_map(batch, bot_id, chat_id, old_path, new_path, moved,
       rows_session, rows_rules, rows_env, rows_msg, status, created_at)
     workspace_file_map(batch, chat_id, bot_id, old_abs, new_abs, action)   // 仅多 bot 合并群，用于历史路径改写与回滚
1) 迁移集 = 三方并集（以磁盘为准）
   A = select distinct app_id, chat_id from feishu_session_channel where chat_type='group'
   B = select app_id, chat_id from feishu_chat where chat_id not like 'p2p:%'
   C = 磁盘 {root}/feishu-chat/*/ 中第二段匹配 ^oc_ 的二级目录
   只出现在 C 的目录同样要迁（孤儿目录 rename，DB 无行可改）
2) 目标路径唯一：new = {root}/feishu-chat/{encodeURIComponent(chatId)}
   （2026-12-07 决策：不再有 bot 子目录，多 bot 走第 4 步文件级合并）
3) busy：一条 SQL 批量取 (app_id, chat_id) 是否存在 phase in
   (RUNNING, QUEUED, RESUMING, CANCELLING) 的会话（不要逐目录 140 次查询）
4) 目录（文件级合并）
   4.1 该群只有 1 个 bot 有目录：new 不存在 → rename(old → new)；new 已存在 → 逐文件续并
   4.2 该群 >=2 个 bot 有目录：
       base = max(last_activity_at)（并列取 app_id 小）；base 为空且 new 不存在时，
              直接 rename 任一非空目录 → new，其余空目录删除
       new 不存在 → rename(base → new)；new 已存在（中断续跑）→ 沿用
       其余每个 Di 按相对路径逐条处理：
         目录：new/rel 不存在 → rename 整目录（同盘零拷贝）；new/rel 是目录 → 递归
         文件：new/rel 不存在 → rename(Di/rel → new/rel)
               new/rel 存在，size 相同且内容 hash 相同 → 删除 Di/rel（去重，释放空间）
               new/rel 存在但内容不同 → rename(Di/rel → new/{stem}.bot-{botId}{ext})
               new/rel 是目录（目录/文件冲突）→ Di 侧改名 {name}.bot-{botId}
       .git / node_modules：不逐文件合并，Di 侧整体改名 {dir}.bot-{botId}
              （如 material/.git → material/.git.bot-2；避免两个 git 仓库的对象库/索引搅在一起）
       合并完成的 Di 空树删除；非"直接搬移"的文件写
       workspace_file_map(chat_id, bot_id, old_abs, new_abs, action=kept|renamed|deduped)
   old 不在（目录已缺失）→ 仅改 DB
5) DB（每个 (bot, chat) 一个事务）：
   session.workspace（精确 old → new）
   session.project_key（feishu-chat-{botId}-{chatId} → feishu-chat-{chatId}）
   feishu_chat.workspace（app_id + chat_id）
   session_workspace_rules.workspace + source_path 前缀
   workspace_env_variable.workspace_path（撞唯一键按 P0-1 规则）
   feishu_group_message_log.content（where app_id = ? and chat_id = ?；
     多 bot 合并群按 workspace_file_map 长路径优先精确替换，命中不到再按目录前缀替换）
   memory_item.project_key 同款前缀替换（当前 0 行，仍要覆盖）
   scheduled_task.prompt / feishu_chat.context_summary（前缀替换，可选）
   写 mapping（带各行影响行数）
6) 收尾断言（失败即报错，不静默）
   - session 中群路径的二级残留 = 0（busy 白名单除外）
   - 磁盘上 feishu-chat/*/oc_*/ 二级群目录 = 0
   - 六处引用的旧前缀残留 = 0（workspace / project_key / rules+source_path / env / 消息 / memory）
   - 每个 new 目录文件数/字节数 = 迁移前记录值
7) 失败：逐条 try/catch 写 mapping.status；启动不阻塞；日志前缀 [feishu-ws-migrate]
8) 容器：按 mapping 涉及的 (agent, 会话 user) 去重后逐个重建容器
```

### 9.4 回滚（无备份前提）

- **不做任何备份**（2026-12-07 决策：磁盘空间紧张）：不 dump 表、不复制目录。目录用 rename 原子操作，DB 侧的每一步都必须是**可逆的确定性前缀/精确替换**（旧值完整写入 mapping 表）。
- mapping 表是唯一回滚依据：反向脚本按 `workspace_file_map` 逆序把文件搬回原 bot 目录（含把 `{stem}.bot-{id}{ext}` 还原为原名、把去重删掉的文件无法还原——这是不备份的既定代价），再按 `workspace_migration_map` 逆序 rename 目录 + 对六处引用（`session.workspace` / `session.project_key` / `feishu_chat.workspace` / `session_workspace_rules` / `workspace_env_variable` / `feishu_group_message_log.content`）做逆向替换。
- 代价必须写清：**没有快照可回到"迁移前原点"**。如果迁移逻辑本身写错（例如替换范围过宽），只能按 mapping 逐条反推；因此迁移逻辑必须先在**测试环境**用等结构样本数据（3 个多 bot 群 + 若干单 bot 群）演练并核对每一步影响行数，再上生产。
- `FEISHU_GROUP_WORKSPACE_MODE=per-bot` 只回退"新会话落点"，**不会**把已迁移目录搬回去——避免误以为一键回滚。

### 9.5 决策记录（均已定）

1. **`project_key` 统一（2026-12-07 已决策）**：群聊统一为 `feishu-chat-{chatId}`，去掉 bot 维度。理由：会话列表虽已按 workspace 合并分组（`session-group-key.ts` 用 workspace 做 key），但记忆域（`memory_item.project_key`）等口径仍按 bot 分裂，"共享"不彻底。改动点见 P0-3；`memory_item` 当前 0 行，迁移成本为零。
2. **多 bot 目录合并方式（2026-12-07 已决策：文件级合并，不建子目录）**：同群每个文件在共享目录里只保留一份；同内容去重，不同内容以 `{stem}.bot-{id}{ext}` 并存。实测代价：3 个多 bot 群中 2 个一侧为空（整目录搬移即可），唯一真实合并的 `oc_b3a49775…` 是 2054 个同名文件、39 个需改名、2015 个可去重（同时释放空间）。方案整体仍搁置，本决策只锁定口径。

### 9.6 文件级合并的实测规模与边界

| 群 | bot1 文件 | bot2 文件 | 仅一侧 | 同名 | 其中同内容 | 需改名 | 处理方式 |
|---|---|---|---|---|---|---|---|
| `oc_b3a49775…`（告警群P1） | 2,059 | 4,247 | 5 + 2,193 | 2,054 | 2,015 | 39 | 真实合并 |
| `oc_4c6eb79e…`（AI 开发群） | 51,109（51 个 `.git`） | 0 | 51,109 | 0 | 0 | 0 | bot2 为空，整目录搬移 |
| `oc_974407c2…`（试一下） | 0 | 0 | 0 | 0 | 0 | 0 | 直接建空目录 |

边界规则（必须实现，否则会损坏用户数据）：

- **`.git` 不逐文件合并**：两个 bot 各自的 git 仓库对象库/索引/refs 语义互斥，逐文件合并会把仓库搞坏。实测 `oc_b3a49775…` 两侧都有 `material/.git`。规则：base 侧保留 `{repo}/.git`，另一侧整体改名 `{repo}/.git.bot-{id}`（保留可追溯，验证后可人工删除）。
- **`node_modules` 同理**整体改名，不做逐文件合并（量大且无价值）。
- **目录 vs 文件同名**：一侧是目录、另一侧是文件时，非 base 侧改名 `{name}.bot-{id}`。
- **去重判定**：size 相同 + 内容 sha1 相同才删源副本；只比 size 不够（实测有 1 个同大小不同内容的文件）。
- **合并顺序按相对路径字典序**，保证多次执行结果一致（幂等）；中断后重跑靠"目标已存在"分支继续。

### 9.7 上线后验收

- 抽查 3 个多 bot 群：目录内**不存在 `bot-*` 子目录**；两侧历史消息里的文件链接可打开；新会话 cwd 为扁平根。
- `oc_b3a49775…`：`material/.git` 仍是可用仓库（`git status` 可执行），另有 `material/.git.bot-{id}`；改名文件（`.bot-{id}` 后缀，告警群 base 是 bot2，实际为 `.bot-1`）能在历史消息里定位到。
- `workspace_env_variable` 5 条在管理后台仍可见且能注入（最容易静默丢失的一项）。
- 任取一个群：`session_workspace_rules` 的 AGENTS.md 规则仍生效（改一处规则能触发重读）。
- project_key 已统一：`select distinct project_key from session where workspace like '%/feishu-chat/oc_%'` 只应出现 `feishu-chat-{chatId}` 形态；群会话不再写入 PROJECT 级记忆（`isRobotChannelProjectKey` 命中）。
- docker 模式：容器内 `pwd` 与宿主工作区路径一致，无旧路径残留。
