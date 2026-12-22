-- V249: 下线 message 的 ngram 全文索引 ft_message_content（V146 遗留）。
--
-- 背景：会话/管理端关键词搜索已改为有界 LIKE（`SEARCH_FULLTEXT_ENABLED` 不影响搜索路径），
-- 运行时代码无任何 MATCH(...) AGAINST(...) 查询，库内也无视图/例程/触发器/事件依赖。
-- 该索引的 FTS 辅助表文件约 12GB（message 表本身 11G），且每次写 content 都要维护 ngram 分词。
-- 条件化 PREPARE 保证可重入；DROP INDEX 需短暂排他 MDL，并会删除约 12GB FTS 辅助表文件，
-- 请按大表 DDL 规范安排在低峰执行（先查 processlist 无长查询）。
SET @idx_exists := (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'message'
    AND INDEX_NAME = 'ft_message_content'
);
SET @ddl := IF(@idx_exists > 0,
  'ALTER TABLE `message` DROP INDEX `ft_message_content`',
  'SELECT 1');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 逆运算（如需恢复）：按 V146 重建 ADD FULLTEXT INDEX ... WITH PARSER ngram
-- （约 2 小时且 LOCK=SHARED 阻塞写入）；message_ft_stopword 表与每连接 stopword 设置可保留无害。
