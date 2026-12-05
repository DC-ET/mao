-- 双层列表重构（9d606bad）后分组不再有拖拽排序与「展开/收起」交互：
-- group_order 只存不用（渲染排序事实源是最近活跃），collapsed_groups 零引用，两列均为死数据。
ALTER TABLE user_task_panel_preference
    DROP COLUMN group_order,
    DROP COLUMN collapsed_groups;
