-- V241: 会话关键词搜索覆盖索引（让「时间窗 + 只 USER」真正落到索引上）。
--
-- 背景：/v1/sessions/search 与 /admin/sessions 的关键词召回，消息命中子查询形状为
--   WHERE session_id=? AND deleted=0 AND role='USER' [AND role IN (USER,ASSISTANT)]
--     AND created_at>=? AND created_at<? AND content LIKE '%kw%'
-- 此前可用索引只有 idx_message_session_deleted_id (session_id, deleted, id)，
-- 不含 role / created_at：MySQL 只能按会话把「整段全部角色消息」读出来再过滤，
-- created_at 时间窗形同虚设（实测同一会话 7 天与 120 天窗口都扫 8512 行）。
-- 用户消息本身仅占全部消息约 2.2%，把 role 与 created_at 纳入索引后，
-- 单会话扫描即可从「整段消息」收敛到「窗口内的 USER 消息」，才谈得上放开更长窗口。
--
-- 索引设计：(session_id, deleted, role, created_at)
--   session_id / deleted / role 为等值前缀，created_at 收尾做范围——等值在前、范围在后。
-- 说明：message 表约 211 万行 / 9GB，ADD INDEX 走 InnoDB 在线 DDL（ALGORITHM=INPLACE,
-- LOCK=NONE，不阻塞读写），但构建期间会有一定写放大与耗时。条件化 PREPARE 保证可重入，
-- 生产上线前按部署文档评估构建时长与数据目录空间。
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'message'
    AND INDEX_NAME = 'idx_message_session_deleted_role_created'
);
SET @ddl := IF(@idx_exists = 0,
  'ALTER TABLE `message` ADD INDEX `idx_message_session_deleted_role_created` (`session_id`, `deleted`, `role`, `created_at`), ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需回滚）：
--   ALTER TABLE `message` DROP INDEX `idx_message_session_deleted_role_created`;
