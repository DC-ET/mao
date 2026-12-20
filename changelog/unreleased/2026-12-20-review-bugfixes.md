### 后端

- **修复管理分析「上周」时间窗偏移**：`lastWeek` 之前用上周一计算结束偏移，导致统计窗口整体前移 6 天；现在按上周一至上周日换算，并修正回归用例。
- **修复发送工具失败摘要误报成功**：`send_image/send_file` 收到非 JSON 的 `Tool execution failed` 文本时不再显示“(成功)”，改为展示失败原因或中性名称兜底。

### 管理后台

- **修复工具预览截断 emoji 乱码**：`http_call`、页面填写、命令/搜索/delegate 摘要等分支改用码点安全截断，避免把 emoji 代理对切成 U+FFFD。

### 终端 CLI（mao-cli）

- **修复发布失败后暂存残留**：`mao release upload` 在 commit 失败时会尽力调用 `DELETE /admin/releases/stage/:token` 取消暂存，与文档和后端契约一致。
