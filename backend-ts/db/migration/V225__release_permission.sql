-- V225: 管理后台客户端发布工作台权限。上传/列出/删除 releases 目录中的安装包与更新清单。
-- 只授予系统管理员角色（role_id = 1），仿 V215 权限种子范本。
INSERT INTO `permission` (`name`, `code`, `description`)
SELECT '发布客户端', 'release:write', '上传 / 列出 / 删除客户端发布目录中的安装包与更新清单'
WHERE NOT EXISTS (SELECT 1 FROM `permission` WHERE `code` = 'release:write');

INSERT IGNORE INTO `role_permission` (`role_id`, `permission_id`)
SELECT 1, id FROM `permission` WHERE `code` = 'release:write';
