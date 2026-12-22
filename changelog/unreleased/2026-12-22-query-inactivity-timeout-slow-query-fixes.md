### 后端

- **修复「执行异常 / Query inactivity timeout」背后的全表扫描慢查询**：按 `tool_call_id` 取 TOOL / 助手消息的两条查询改为按会话复合索引提前结束（`message` 新增索引 `idx_message_session_deleted_role_toolcall`，迁移 V246），每次工具结果落库不再扫 177 万行；`session_activity` 的播报查询补 `(session_id, type, id)` 索引（迁移 V247）。
- **待绑定消息补投幂等标记改记在待绑定行上**：恢复巡检不再对 `message.metadata` 的 JSON 表达式做全表扫描（单次 ~20s）；补投落库后把用户消息 id 写入 `feishu_pending_binding_message` / `dingtalk_pending_binding_message` 新增的 `replayed_message_id` 列（迁移 V248），恢复时按 `state` 唯一索引读取。
