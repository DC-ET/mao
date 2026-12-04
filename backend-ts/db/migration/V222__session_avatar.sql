-- 会话自定义头像（任务栏会话右键「更换头像」上传）。NULL = 默认磁贴（两字关键词）。
ALTER TABLE `session`
    ADD COLUMN `avatar_url` VARCHAR(500) NULL
        COMMENT '会话自定义头像 URL。NULL = 默认磁贴（两字关键词）' AFTER `title_mark`;
