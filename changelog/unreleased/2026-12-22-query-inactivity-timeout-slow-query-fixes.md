### 后端

- **修复「执行异常 / Query inactivity timeout」背后的全表扫描慢查询**：按 `tool_call_id` 取 TOOL / 助手消息的两条查询改为按会话复合索引提前结束（`message` 新增索引 `idx_message_session_deleted_role_toolcall`，迁移 V246），每次工具结果落库不再扫 177 万行；`session_activity` 的播报查询补 `(session_id, type, id)` 索引（迁移 V247）。
- **待绑定消息补投幂等标记改记在待绑定行上**：恢复巡检不再对 `message.metadata` 的 JSON 表达式做全表扫描（单次 ~20s）；补投落库后把用户消息 id 写入 `feishu_pending_binding_message` / `dingtalk_pending_binding_message` 新增的 `replayed_message_id` 列（迁移 V248），恢复时按 `state` 唯一索引读取。
- **下线 `message` 的 ngram 全文索引**：会话搜索早已改为有界 LIKE、运行时代码无 `MATCH(...) AGAINST(...)` 查询；迁移 V249 条件化 `DROP INDEX ft_message_content`，回收约 12GB FTS 辅助表并去掉每次写 `content` 的 ngram 分词开销（需低峰执行，`DROP INDEX` 会短暂排他 MDL）。
- **渠道终态回复不再全量加载会话消息**：飞书 / 钉钉 / 微信 / 定时任务推送 / 触发进度卡 / 崩溃恢复取「最后一条 ASSISTANT 回复」改为单条查询（走会话复合索引倒序取一条），长期单会话累积数万条消息时，每次执行完成不再整会话读库与反序列化。
- **尾部不完整工具清理只读尾部消息**：`cleanupIncompleteTail` 改为按 `session_id, deleted, id` 倒序取最近 200 条轻列消息（`selectRecentMessagesForTailCleanup`），取消 / 异常恢复时不再全量加载长会话。
- **补会话排序索引**：新增条件化迁移 V251 `idx_message_session_deleted_created_id (session_id, deleted, created_at, id)`，消除 `listBySession` 等按 `created_at, id` 排序的 filesort；已同步低峰 DDL 脚本与定时任务（V250 迁移号已被主线 TTS 语音占用，本迁移顺延为 V251）。
- **run 轨迹接口读查询有界化**：不再每次拉全会话活动行 / 全量用户消息时间戳 / 全会话助手 tool_calls：按本页 run 时间窗查活动与首条用户消息边界，迟到活动按本页声明的 tool_call_id 精确补查，跨页守卫只匹配候选 tool_call_id（`JSON_TABLE` 在库内过滤）；长期单会话轨迹轮询不再随会话规模线性读库。
- **边路分叉 / 提升主会话改为批量复制消息**：`forkParentMessages` 与 `promoteSideTaskToMainSession` 由逐条 INSERT 改为服务端 `INSERT ... SELECT` 一次搬运消息（仅回传旧 / 新 id 做映射），`message_file_change` 等随包数据改用 `insertMany` 分块多行写入，避免长会话数万次往返导致长事务与超时。
