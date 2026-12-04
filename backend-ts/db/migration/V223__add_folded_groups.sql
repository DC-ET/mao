ALTER TABLE user_task_panel_preference
    ADD COLUMN folded_groups JSON NULL COMMENT '折叠的工作区 key 列表' AFTER group_avatars;
