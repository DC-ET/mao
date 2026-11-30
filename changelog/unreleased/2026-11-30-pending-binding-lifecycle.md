### 后端

- **待绑定消息统一生命周期（飞书 / 钉钉）**：以绑定链接有效期为边界（ECP 5 分钟、密码 15 分钟），过期后再给 1 小时救援窗口，之后置 `EXPIRED` 并回收。启动恢复只处理「补投中断」——`CLAIMED` 卡住、或发送者已绑定但补投丢失；未绑定用户的记录不再在每次重启时重发绑定卡，也不会再把两个月前的旧消息当新任务重跑。
- **补投幂等**：补投落库时在会话消息 metadata 写入 `pendingBindingState`，恢复前先查标记，避免「补投成功但终态更新丢失」导致重复执行。
- **钉钉补齐待绑定恢复**：此前启动完全不恢复，进程在绑定与补投之间崩溃会永久丢失原消息；现与飞书共用同一套恢复与过期回收逻辑，并统一 `expires_at` TTL 口径。
- **数据库迁移 V216**：`feishu_pending_binding_message` 增加 `expires_at` 与 `(status, expires_at)` 索引，`dingtalk_pending_binding_message` 增加 `message_id` / `card_message_id` 与索引；存量超期行置 `EXPIRED`，不再参与重放。
