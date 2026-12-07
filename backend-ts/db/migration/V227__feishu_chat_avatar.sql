-- 飞书群头像：桌面端通道工作区展示（群聊头像）。
-- 与群名同一次 chat.get 拉取、同一 TTL 刷新；拉取失败保留旧值，前端回退默认图标。
ALTER TABLE `feishu_chat`
  ADD COLUMN `avatar` VARCHAR(512) NULL COMMENT '飞书群头像 URL（展示用，TTL 刷新）' AFTER `title_updated_at`;
