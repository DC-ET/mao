### 后端

- **长会话历史不再内联图片 base64**：用户端消息接口 `GET /v1/sessions/:id/messages`（含向上翻页、搜索定位、向后补页）默认启用与管理端同口径的附件紧凑投影，剥离工具截图 / 图片附件的 `metadata.attachments[].data_uri`，避免几十张截图把首屏历史响应撑到十余 MB、长时间停在“正在加载历史对话”。工具结果、思考内容、文件 diff 文本不套用管理端那套截断（桌面端需要完整展示），工具超大输出仍走既有 `resultTruncated` 机制。
- **新增用户端附件按需下载端点**：`GET /v1/sessions/:id/messages/:messageId/attachments/:index`，属主校验后返回附件原始字节；`<img>` 无法带 Authorization 头，支持 `?token=` query 鉴权（与 `/files/workspace-download` 同通道），并带 `Cache-Control: private, max-age=86400` 私有缓存一天。字节仍完整保留在 DB，列表剥离 base64 不删除附件。

### 前端（桌面 / Web / 安卓）

- **历史工具截图改为按需加载**：工具卡图片预览在紧凑历史载荷下使用后端注入的 `downloadUrl` 拉取（实时事件与旧消息里的内联 base64 仍直接兼容），长会话打开更快、响应体与内存占用更小；子代理、边路任务等复用同一消息映射的面板自动生效。
