### 后端

- **新增云端任务智能审批（默认关闭）**：CLOUD 任务的可审批工具调用（shell.exec / write_stdin、MCP 实际调用、浏览器 page_* 等）在执行前由管理员选定的决策模型评分，危险评分达到阈值（默认 80）即拒绝本次调用并提示改用安全方案；只读文件工具、文件写入、shell 轮询动作、等待协调型工具免审。评分失败 / 熔断（连续失败 3 次熔断 60 秒）/ 模型不可用时放行并告警，原有权限与黑名单限制不变；同执行内与已被拒调用完全一致的重试不再重复评分。实际 Jev 请求记 `llm_call`（场景：云端审批评估 / 云端审批测试）。
- **新增配置接口**：`GET/PUT /v1/cloud-approval/policy`（settings:read/write）、`GET /v1/cloud-approval/default-criteria`、`POST /v1/cloud-approval/test`（内置 12 案例批测，用草稿评分，不执行工具）、用户三态 `GET/PUT /v1/users/:id/cloud-approval`（user:read/write）；通用 settings PUT 与专用接口走同一校验，仍有强制开启用户时不可清空决策模型。
- ** Flyway V239**：`user.cloud_approval_mode`（INHERIT/FORCE_ON/FORCE_OFF，默认跟随全局）与 `system_setting` 键 `cloudApproval.policy`。全局与用户默认均关闭，升级后行为不变。
- **决策模型引用保护扩展**：被云端审批策略选中的 decision 模型拒绝删除 / 停用 / 改类型（此前仅覆盖本地前置决策）。
- **审批语义脱敏**：云端审批拒绝在实时事件、工具摘要、飞书进度卡、桌面与管理后台历史回放中统一显示为普通工具失败；评分与阈值只保留在内部工具消息（模型上下文）中。

### 管理后台

- **系统设置新增「云端智能审批」面板**：编辑开关、决策模型（decision 下拉）、阈值、高/低风险规则（支持恢复默认）；内置规则测试按钮按草稿批测 12 个样例，漏拦截/误拦截标红。全局关闭不会关闭「强制开启」的用户，界面有相应提示。
- **用户编辑新增「云端智能审批」三态**（跟随全局 / 强制开启 / 强制关闭）；用户列表 VO 返回 `cloudApprovalMode`。
