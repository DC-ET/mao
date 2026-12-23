### 前端（桌面 / Web / 安卓）

- 消息通知设置页新增「客户端在线时也推送」开关，开启后无论桌面端是否在线都会发送 Webhook 通知（默认关闭，保持原有仅离线时推送行为）。

### 后端

- 任务通知：`user_task_notification_preference` 表新增 `notify_when_online` 字段；开启时 `resolveWebSocket` 不抑制 Webhook 投递。
