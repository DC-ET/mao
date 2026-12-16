-- V239: 云端任务智能审批（技术方案 docs/plan/2026-12/2026-12-16-cloud-tool-approval-technical-design.md）
-- 1) user 表加三态列：INHERIT 跟随全局（默认）/ FORCE_ON 强制开启 / FORCE_OFF 强制关闭。
--    存量用户与新用户均跟随全局；全局默认关闭，存量行为不变。
-- 2) 全局策略单键 JSON（enabled/decisionModelId/threshold/两段规则）。
--    repository 无 insert 能力，新键必须由迁移建立；初始 decisionModelId 为空 = 关闭态无需模型。

ALTER TABLE `user`
  ADD COLUMN `cloud_approval_mode` VARCHAR(12) NOT NULL DEFAULT 'INHERIT'
  COMMENT '云端智能审批覆盖: INHERIT跟随全局/FORCE_ON强制开启/FORCE_OFF强制关闭' AFTER `runtime_mode`;

INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('cloudApproval.policy', '{"enabled":false,"decisionModelId":null,"threshold":80}',
 '审批',
 '云端任务智能审批策略（JSON：enabled 开关、decisionModelId 决策模型 id、threshold 阈值 0-100、highRiskCriteria/lowRiskCriteria 可选规则文本）',
 1, 0);
