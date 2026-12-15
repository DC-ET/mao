### 后端

- **新增用户级 Agent 默认模型偏好**：新增 `user_agent_model_preference` 表与 `/v1/users/me/agent-models`、`/v1/users/:id/agent-models` 接口，支持按用户 × Agent 设置个人默认模型；系统设置新增 `userModelPreference.enabled` 总开关（缺省开启）。

### 前端（桌面 / Web / 安卓）

- **设置页新增「模型设置」**：可为每个 Agent 选择个人默认模型或跟随后台默认，支持偏好模型失效提示与开关关闭只读态；新建任务预填优先使用个人偏好。

### 管理后台

- **用户详情新增「模型偏好」Tab**：管理员可查看并代改/清除指定用户的 Agent 模型偏好，支持 `user:read` / `user:write` 权限控制与开关关闭只读提示。
