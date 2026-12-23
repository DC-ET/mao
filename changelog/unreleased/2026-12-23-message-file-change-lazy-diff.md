### 后端

- **历史消息文件变更改为摘要下发**：`GET /v1/sessions/:id/messages`、`GET /v1/sessions/:id/fork-preview` 新增 `fileChangeMode=summary|full`（缺省 `full` 兼容旧客户端）。`summary` 只读 `message_file_change` 元数据与 diff 轻量字段、不读三个大文本列，长会话首屏不再一次读取数十 MB 快照；响应中的文件变更新增 `id` 与 `contentOmitted` 标记。
- **新增文件变更详情接口**：`GET /v1/sessions/:sessionId/file-changes?ids=1,2,3` 按变更记录 id 返回完整 diff（含内容字段），ids 去重后最多 50 个，校验会话归属，跨会话 / 不存在的 id 静默忽略。

### 前端（桌面 / Web / 安卓）

- **历史文件变更点击时按需加载 diff**：历史消息与 Fork 预览不再随首屏下发完整 diff，文件变更列表只显示路径/行数；点击某条变更时才按 id 拉取完整内容再打开 diff 页签，同路径多次编辑仍按原有快照/patch 口径合并，加载中显示状态、失败可重试，已加载的详情在面板内缓存避免重复请求。