-- 共享工作区自定义头像：与名称一样归工作区所有，全部成员共用同一份（不再各存各的任务栏偏好）。
-- 空表示未设置，客户端回落默认剪影头像。长度留到 1024：对象存储公开地址可能带查询串。

ALTER TABLE `shared_workspace`
  ADD COLUMN `avatar_url` VARCHAR(1024) NULL COMMENT '自定义头像 URL（管理员可改；空为默认头像）' AFTER `name`;
