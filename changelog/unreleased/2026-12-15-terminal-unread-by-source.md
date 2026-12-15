### 后端

- **修复通道工作区里的桌面端会话完成后不进聚焦「待查看」**：终态未读（红点）此前按 workspace 路径判定，只要 workspace 在 `/feishu-chat/`、`/dingtalk-chat/` 下就一律不计未读，于是从桌面端在一个飞书 / 钉钉群工作区里新建的会话执行完成后直接落到「已完成任务」，「待查看」永远为空。现在 DB 写入（`updatePhase`）与 WS 推送（`session_status`）共用 `countsUnreadOnTerminal` 口径：只有 `source` 为 feishu / dingtalk / weixin / signal，或 projectKey 是通道私聊 / 微信 Bot 固定值（兜住未写 source 的历史会话）才不计未读；desktop / web / cli / android / embed / openapi 等来源即使在通道工作区里也照常计未读。
