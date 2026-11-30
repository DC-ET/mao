-- 待绑定消息生命周期统一（飞书 / 钉钉同一套口径，技术方案 2026-11-30 pending-binding-lifecycle）：
-- 1) 记录有效期 = 绑定链接有效期（ECP 5 分钟 / 密码 15 分钟），过期后再给 1 小时救援窗口，之后置 EXPIRED；
-- 2) 启动恢复只救「补投中断」（CLAIMED 卡住 / 绑定成功但补投丢失），不再重启重发绑定卡、不再重跑超期消息；
-- 3) 两侧字段对齐：飞书补 expires_at，钉钉补 message_id / card_message_id，均补 (status, expires_at) 索引。

ALTER TABLE `feishu_pending_binding_message`
    ADD COLUMN `expires_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '绑定链接有效期（过期后不再参与 claim/恢复）';

-- 存量行没有有效期语义：按创建时间回填并直接判过期，避免上线后仍被恢复重放。
UPDATE `feishu_pending_binding_message` SET `expires_at` = `created_at`;
UPDATE `feishu_pending_binding_message` SET `status` = 'EXPIRED' WHERE `status` IN ('PENDING', 'SENT', 'CLAIMED');

ALTER TABLE `feishu_pending_binding_message`
    ADD KEY `idx_feishu_pending_binding_status_expires` (`status`, `expires_at`);

ALTER TABLE `dingtalk_pending_binding_message`
    ADD COLUMN `message_id` VARCHAR(128) NULL COMMENT '原始入站消息 id',
    ADD COLUMN `card_message_id` VARCHAR(128) NULL COMMENT '绑定卡片实例 id',
    ADD KEY `idx_dingtalk_pending_binding_status_expires` (`status`, `expires_at`);

-- 钉钉存量行同样直接判过期（该表当前为空，执行安全）。
UPDATE `dingtalk_pending_binding_message` SET `status` = 'EXPIRED' WHERE `status` IN ('PENDING', 'SENT', 'CLAIMED');
