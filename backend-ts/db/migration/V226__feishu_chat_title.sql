-- 飞书群名称：桌面端通道工作区展示名（群名，替代 chatId 推导名）。
-- 写入时机：建群会话、群入站消息附带刷新（TTL 24h）、展示名接口读取时补拉；
-- 读取失败不回填、前端回退路径推导名。存量行 title 为 NULL，按需补拉。
ALTER TABLE `feishu_chat`
  ADD COLUMN `title` VARCHAR(255) NULL COMMENT '飞书群名称（展示用，TTL 刷新）' AFTER `workspace`,
  ADD COLUMN `title_updated_at` DATETIME NULL COMMENT '群名称最近一次拉取成功时间' AFTER `title`;
