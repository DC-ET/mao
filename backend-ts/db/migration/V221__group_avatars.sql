ALTER TABLE user_task_panel_preference
    ADD COLUMN group_avatars JSON NULL COMMENT '分组 key → 自定义头像 URL' AFTER group_aliases;
