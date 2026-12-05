### 终端 CLI（mao-cli）

- **`mao pref task-panel set` 同步任务面板新偏好契约**：分组排序（`groupOrder`）与分组展开收起（`collapsedGroups`）偏好已随桌面端「两级任务栏」改版废弃，后端不再存储，命令删除 `--group-order` / `--collapsed-groups`，新增 `--folded-groups`（折叠工作区集合，传空字符串显式清空、不传保留已有值）；三个数据字段（折叠集合 / 别名 / 头像）至少提供一个，只传 `--expected-version` 报错。参考文档 reference/pref.md 同步更新。
