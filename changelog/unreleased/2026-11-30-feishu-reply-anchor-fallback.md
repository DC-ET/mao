### 后端

- **飞书回复锚点失效时自动改发普通消息**：触发消息被撤回（`230011`）或机器人已不在该会话（`230002`）时，`reply` 会被飞书拒绝并返回 400；此前 `send_image` / `send_file` 及群文本回复会整次失败，现在自动降级为 `message.create()` 正常送达。网络超时等未知结果仍不降级，避免重复发送。
- **发送失败原因透出给 Agent**：飞书 SDK 对 HTTP 4xx 只抛「Request failed with status code 400」，现统一从 `response.data` 提取业务码与原因并注入异常（如 `飞书图片消息发送失败 (code=230011 msg=The message was withdrawn.)`），`send_image` / `send_file` 的工具返回值与日志不再只有模糊的 400；图片/文件上传失败同样带 `code/msg`。
