# 浏览器回放（browser-replay / browser-live）

## 模块职责

云端会话里 Agent 操作浏览器的录制与回放：用户侧查看本人跨会话 / 单会话的场次与时间轴，管理端跨用户只读查看。录制由「系统设置 → 浏览器直播」控制（默认保留 7 天），数据源是 runtime 目录里的录制文件（无 DB 索引表）。

**LOCAL 会话的录制在用户设备上，服务端不可见**：管理端列表不出现，直接访问其回放会被拒；用户侧同样只覆盖 CLOUD 会话。

CLI 不封装本域（帧是二进制 JPEG，列表/时间轴为只读且页面已覆盖）；需要脚本化时直接调 REST（登录态 JWT）。

## 用户端端点（登录态 + 会话属主）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/browser-live/replays` | 本人跨会话回放列表。筛选 `userId`（忽略）/ `agentId` / `sessionId` / `keyword` / `range`（`1D` / `7D` / `30D` 等，默认 `30D`）/ `dateFrom` / `dateTo`（`YYYY-MM-DD`，显式日期优先）；分页 `page`（默认 1）/ `size`（默认 20）；`refresh=true` 跳过 30 秒缓存 |
| GET | `/v1/sessions/:sid/browser-live/replays` | 单会话场次列表 |
| GET | `/v1/sessions/:sid/browser-live/replays/:liveId/timeline` | 时间轴（播放驱动数据；帧序号不连续，按时间轴顺序取帧）；不存在 404 |
| GET | `/v1/sessions/:sid/browser-live/replays/:liveId/frames/:seq` | 单帧 JPEG（`image/jpeg`，`Cache-Control: private, max-age=86400`）；不存在 404 |

## 管理端端点（`session:read`）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/admin/browser-replays` | 跨用户列表，筛选同上（默认 `7D`），分页 `page` / `size`；`refresh=true` 跳过缓存 |
| GET | `/v1/admin/browser-replays/:sessionId/:liveId/timeline` | 时间轴（LOCAL 会话拒绝：`PARAM_INVALID`「本地执行会话的录制在用户设备上，服务端不可查看」） |
| GET | `/v1/admin/browser-replays/:sessionId/:liveId/frames/:seq` | 单帧 JPEG（同上，LOCAL 拒绝） |

管理端列表与时间轴各留一条 READ 审计；逐帧请求按路径豁免（避免一次播放刷几百条审计）。

## 相关页面与配置

- 管理后台「运行 → 浏览器回放」：见 [admin.md](admin.md#浏览器回放)。
- 桌面「设置 → 浏览器回放」：见 [desktop.md](desktop.md)。
- 录制开关 / 保留天数（`browserLive.*`）：见 [config.md](config.md) 与 [settings.md](settings.md)。
- 直播协作操作（`browser_live_input` WS 帧）：见 [deploy.md](deploy.md)。