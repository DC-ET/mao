### 后端

- **修复飞书触发进度卡按钮鉴权**：建卡时把属主绑定 `union_id` 解析成 `open_id` 写入按钮与活跃映射，属主本人可正常点「取消任务 / 重试 / 点踩」；存量 union_id 卡由回调侧换算兼容。
- **修复飞书触发卡失败后无法重试**：FAILED 终态保留 `feishu_progress_card` 活跃映射（与入站路径、钉钉一致），失败卡「重试」不再恒回「任务已更新，此卡片已失效」；COMPLETED / CANCELLED 仍清理映射。
- **发布清单解析告警**：删除文件的引用保护遇到非法更新清单时输出告警，不再静默忽略解析错误。

### 前端（桌面 / Web / 安卓）

- **修复搜索命中会话的归档与改名**：过滤结果行右键「归档 / 编辑标题」与行内「归档 → 确认归档」补齐过滤旁路表实体兜底，不再静默无效。
- **修复任务栏 Esc 双消费**：确认弹窗在场时 Esc 只关闭弹窗，不再连带丢多选或退层；分组重命名输入的 Esc 不再顺带退出折叠页。
- **修复非安全上下文复制失败**：设备 ID、信号哨兵轮询记录与运行轨迹复制按钮统一走 `copyText` 的 `execCommand` 回退，通过 http://IP 访问时也能复制。

### 安卓原生

- **修复 OTA 清单生成非法 JSON**：`build-apk.sh` 改用 `node` 的 `JSON.stringify` 生成 `android-latest.json`，changelog 含双引号 / 反斜杠不再破坏清单。

### 终端 CLI（mao-agent）

- **修复 daemon 工作区信任门禁误伤**：`local --serve` 按 2026-12-23 方案不做工作区信任限制，空 `trustedWorkspaces` 时也能执行会话下发的工具（默认拒绝清单仍生效）；交互式 `--local` 的信任门禁保持不变。

### 终端 CLI（mao-cli）

- **修复脚本探针的 `--json-path` 被丢弃**：`signal-watcher create/update --probe-type SCRIPT` 现在保留共用的 `--json-path`，SCRIPT + JSON_FIELD 哨兵可正常创建与更新。
- **修复 `--timeout-ms` 不覆盖响应体**：超时定时器覆盖到 `text()` / `arrayBuffer()` 读取完成，响应头到达后 body 挂死或慢速传输也会按超时报错。
