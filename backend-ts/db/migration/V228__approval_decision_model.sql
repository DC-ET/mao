-- V228: 前置决策模型纳入模型管理
-- 仅新增选择项；旧 approval.jev.* 三行由一次性迁移脚本在数据搬迁完成后删除。

INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('approval.decisionModelId', '', '审批',
 '前置决策模型（模型管理 → 决策模型）；留空则关闭前置决策，直接由审批模型推理', 1, 0);
