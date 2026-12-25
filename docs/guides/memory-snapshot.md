# 长期记忆会话级快照（排障与运维）

> 面向：运维 / 客服 / 排障。关键词：memory snapshot、前缀缓存塌陷、长期记忆、会话冻结、session_memory_snapshot。

## 1. 一句话说明

每个会话第一次装载长期记忆时，后端会把「长期记忆」这一节的注入内容（`MemoryHint[]`，用户级 ≤8 条 + 项目级 ≤12 条）**冻结**下来并落库到 `session_memory_snapshot`。同一会话后续每一轮都用这份冻结内容，**会话内自动抽取、编辑、淘汰记忆都不会立刻在本会话生效**。

背景：该节位于 system prompt 中部，只要变一个字节，其后的 system 尾部、工具定义与全部历史消息都要重算，前缀缓存整体塌陷。长会话（数十万 token、每小时触发一次）里，记忆库每轮被自动抽取写入一条新记忆，就足以让该会话的轮首调用稳定命中 0 缓存。与「工作区规则会话级快照」（`docs/guides/workspace-rules-snapshot.md`）是同一套机制。

## 2. 用户可见的行为变化（客服话术）

| 场景 | 现在的行为 |
|---|---|
| 会话内自动抽取了新记忆 | 本会话继续用旧快照；**新开会话**才注入新记忆 |
| 在设置页手动新增 / 编辑 / 停用 / 删除记忆 | 本会话同样不生效（与工作区规则同语义）；新开会话生效 |
| 会话内触发一次**压缩**（上下文写满自动压缩 / 手动压缩） | 压缩提交成功后立即解冻，下一轮重新查库并冻结，新记忆马上生效 |
| 删除会话 | 快照随之删除 |
| 边路任务提升为主会话 | 旧边路会话的快照在同一事务内物理删除；新主会话首次执行重新冻结 |
| 群聊换人发言（运行身份变化） | 快照按 `user_id` 校验，不一致时重查并覆盖写回，**不会把 A 的记忆注给 B** |
| 单会话关闭「长期记忆注入」开关 | 下一轮起不再注入（原语义不变）；重开后沿用已有快照 |
| 后端重启 / 蓝绿发布 | 快照在 MySQL 里，重启后沿用同一份内容，不会塌陷 |
| 跨天 | 不主动刷新（有意：跨天仍能命中前缀缓存） |

如果用户反馈「我刚改了记忆，Agent 没按新的做」：让用户**新开一个会话**，或把当前会话聊到触发一次压缩。

## 3. 排障日志

日志模块为 `harness`，均是一条 info：

| 日志内容（前缀） | 含义 |
|---|---|
| `memory snapshot pinned session=… userId=… projectKey=… count=…` | 该会话冻结（或失效/换身份后重新冻结）。`count=0` 也会冻结（空记忆同样不随库变化） |
| `memory snapshot invalidated session=… reason=compaction-committed` | 压缩提交成功，已解冻，下一轮重新查库 |
| `Failed to resolve memory snapshot session=…, falling back to live lookup: …`（warn） | 快照读写异常（DB 抖动等），该轮退化为实时查库，不阻断会话 |

与既有 `prefix changed session=… changedSections=[memories]` 告警的分工：那条来自 `prompt-prefix-monitor`，说明**实际发出的前缀真的变了**；上线后它只应出现在「新会话首次」与「压缩提交后」。若频繁出现且不是这两种时机，说明快照没生效，先查 `Failed to resolve memory snapshot`。

## 4. 数据库与运维操作

表：`session_memory_snapshot`（一行一会话，主键 `session_id`；迁移 `V260`）。

```sql
-- 看某会话冻结了什么
SELECT session_id, user_id, project_key, JSON_LENGTH(memories_json) AS memories,
       memories_hash, created_at, updated_at
  FROM session_memory_snapshot WHERE session_id = 3695;

-- 强制让某会话下一轮重新查库冻结（无需重启后端）
DELETE FROM session_memory_snapshot WHERE session_id = 3695;
```

行数 ≈ 启用了长期记忆注入的活跃会话数，随会话删除 / 边路提升自动回收。不设 TTL。

## 5. 失效与降级

- **数据库不可用**：该轮退化为一轮实时查库（行为回到改造前），打 warn `Failed to resolve memory snapshot`，不阻断对话。
- **快照 JSON 损坏 / 结构非法**：按未命中处理，下一次用实时查询结果覆盖修复。
- **解冻失败**：压缩照常成功，只打 warn `Failed to invalidate memory snapshot`。
- **代码回滚**：回滚代码 + 重新部署即回到「每轮实时查库」的旧行为；表残留无副作用，需要时 `DROP TABLE session_memory_snapshot;`。
