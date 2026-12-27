-- 用户自定义设备名：重命名后展示 custom_name；NULL 表示未重命名，仍展示 device_name（设备自报 hostname）。
-- 设备每次 WS 重连都会 upsert device_name，但不能覆盖用户设置过的 custom_name。
ALTER TABLE `user_local_device`
  ADD COLUMN `custom_name` VARCHAR(128) NULL COMMENT '用户重命名的显示名；NULL 表示未重命名，展示 device_name' AFTER `device_name`;
