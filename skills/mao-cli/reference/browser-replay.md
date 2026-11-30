# 浏览器回放（browser-replay / browser-live）

## 模块职责

云端会话里 Agent 操作浏览器的录制与回放：用户侧查看本人跨会话 / 单会话的场次与时间轴，管理端跨用户只读查看。录制由「系统设置 → 平台与运维 → 浏览器直播」控制，内置默认本地保留 7 天（以管理后台配置为准）。录制文件先保存在 runtime 本地热存储；开启归档后，本地 TTL 到期的场次先归档到对象存储，上传并校验成功后才删除本地。V218 创建 `browser_replay_archive` 索引表，随 TS 启动自动执行，无历史数据回填。

**LOCAL 会话的录制在用户设备上，不参与服务端归档**：管理端列表不出现，直接访问其回放会被拒；服务端回放 API 只覆盖 CLOUD。Electron 用户侧仍可扫描本机 LOCAL 录制，详见 [desktop.md](desktop.md#浏览器回放)。

CLI 不封装本域（帧是二进制 JPEG，列表/时间轴为只读且页面已覆盖）；需要脚本化时直接调 REST（登录态 JWT）。

## 归档与保留

| 设置键 | 默认 | 语义 |
|---|---|---|
| `harness.cleanup.browserReplayTtlDays` | 7 | **本地保留天数**（0–365）；只描述本地热存储，不是总保留期 |
| `browserReplay.archive.enabled` | `false` | 独立归档总开关；不复用 `upload.storageMode`，不随附件存储模式隐式开启 |
| `browserReplay.archive.provider` | 空 | 归档存储：`oss` / `cos` / `obs`；复用对应 provider 的 region / AK / SK 配置 |
| `browserReplay.archive.bucket` | 空 | 留空复用 provider bucket；**强烈建议独立私有 bucket** |
| `browserReplay.archive.extraRetentionDays` | 90 | 本地到期后额外保留天数（1–365）；总保留 = 本地 TTL + 该值 |

- **本地 TTL=0**：不按天删除本地文件，本地永久保留；因为没有到期点，即使归档开关打开也**不会自动归档**。已有归档仍按自身到期时间清理。
- 归档开启时，TTL 到期先上传对象并校验，成功后才删本地；失败保留本地、退避重试，不影响录制 / 直播。关闭开关只停止新增归档，不删除已有归档；已有归档继续可回放，直到归档到期或会话删除。
- 只对开启后新到期的录制生效；上线前已被 TTL 删除的场次无法恢复。
- 读取本地优先，本地缺失时只回源 DB 状态为 `archived` 且未过期的记录；对象存储只由后端代理读取，不生成公网直链。
- 列表 / 时间轴返回 `storage='local' | 'archive'` 与 `archived`：`local` 表示当前从本地读取，`archive` 表示本地已无、从对象存储读取；`archived=true` 表示对象存储已有副本，本地副本可能仍在。
- provider / bucket 在首次创建归档任务时固化，切换配置不迁移旧对象；旧归档过期前必须保留旧 provider 的整组 region / endpoint / AK / SK / bucket 配置。

## 用户端端点（登录态 + 会话属主）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/browser-live/replays` | 本人跨会话回放列表（本地场次与未过期归档合并）。筛选 `userId`（忽略）/ `agentId` / `sessionId` / `keyword` / `range`（`1D` / `7D` / `30D` 等，默认 `30D`）/ `dateFrom` / `dateTo`（`YYYY-MM-DD`，显式日期优先）；分页 `page`（默认 1）/ `size`（默认 20）；`refresh=true` 跳过 30 秒缓存 |
| GET | `/v1/sessions/:sid/browser-live/replays` | 单会话场次列表，含 `storage` / `archived` 标记 |
| GET | `/v1/sessions/:sid/browser-live/replays/:liveId/timeline` | 时间轴（播放驱动数据；帧序号不连续，按时间轴顺序取帧）；本地优先、归档兜底。不存在或已清理返回 404，归档暂时不可用返回 503 |
| GET | `/v1/sessions/:sid/browser-live/replays/:liveId/frames/:seq` | 单帧 JPEG（`image/jpeg`，`Cache-Control: private, max-age=86400`）；不存在 404，归档网络 / 鉴权 / 5xx 返回 503 |

## 管理端端点（`session:read`）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/admin/browser-replays` | 跨用户列表，筛选同上（默认 `7D`），分页 `page` / `size`；`refresh=true` 跳过缓存；「存储」列显示本地 / 已归档 / 归档 |
| GET | `/v1/admin/browser-replays/:sessionId/:liveId/timeline` | 时间轴（LOCAL 会话拒绝：`PARAM_INVALID`「本地执行会话的录制在用户设备上，服务端不可查看」）；不存在 404，归档暂时不可用 503 |
| GET | `/v1/admin/browser-replays/:sessionId/:liveId/frames/:seq` | 单帧 JPEG（同上，LOCAL 拒绝）；不存在 404，归档暂时不可用 503 |

管理端列表与时间轴各留一条 READ 审计；逐帧请求按路径豁免（避免一次播放刷几百条审计）。归档暂不可用错误码为 `3061`（`BROWSER_REPLAY_ARCHIVE_UNAVAILABLE`），前端展示「归档暂不可用，请稍后重试」，不能误判为回放不存在。

## 归档存储测试（`settings:write`）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/v1/system-settings/test/browser-replay-archive` | 用表单 overrides 与已存配置的合并结果测试归档存储，可测未保存的修改 |

探针写入 `browser-replays/.mao-probe`（1 字节），依次验证：

1. 预签名 PUT 成功，确认 bucket 存在且凭证可写；
2. **带签名 GET** 成功且内容正确，确认凭证有读取权限、归档可播放；
3. **不带签名 GET** 必须非 2xx（通常 403 / 404）；任何 2xx 都表示前缀可匿名读取，须改用私有 bucket 或收紧 bucket policy；
4. 预签名 DELETE 清理探针；删除失败会返回清理警告，但不推翻读写 / 私有性结论。

保存设置只校验配置完整性，不把一次网络探测作为硬门禁；**开启归档前应完成上述测试**。归档 bucket / `browser-replays/` 前缀必须私有读；若复用附件桶，必须精确拒绝该前缀的匿名读，不能沿用 `uploads/*` 的公共读策略。建议同时开启服务端默认加密，并为 `browser-replays/` 前缀配置 lifecycle 过期规则作为孤儿对象兜底。详见 [deploy.md](deploy.md#浏览器回放对象存储归档)。

## 隐私、删除与灾备边界

- 回放含登录态页面内容（邮箱、后台、令牌等），归档会延长保留期；保留期内管理员可按既有权限查看。
- 用户仍须通过会话归属校验，管理员仍须 `session:read` 且仅 CLOUD；不提供公开链接、匿名访问或按对象 key 直取的管理端接口。
- **删除会话会同步删除本地回放与归档**：归档先隐藏并隔离在途写者，再异步删除对象；对象删除失败会重试，不能把已删会话的归档继续展示给管理员。
- 本能力是 TTL 到期后的**冷归档**，不是实时灾备：TTL 到期前仍只有服务器本地一份数据，主机故障可能丢失近期录制。若要求近期录制也不丢，需另行设计录制结束后的提前归档。
- 归档失败会阻止本地删除，可能持续占用磁盘；生产须保留 `/opt/mao-data/runtime` 的磁盘监控与告警。

## 相关页面与配置

- 管理后台「运行 → 浏览器回放」：见 [admin.md](admin.md#浏览器回放)。
- 桌面「设置 → 浏览器回放」：见 [desktop.md](desktop.md#浏览器回放)。
- 录制开关 / 本地 TTL / 归档配置：见 [config.md](config.md#浏览器回放对象存储归档v218-新增) 与 [settings.md](settings.md#浏览器回放归档browserreplayarchive)。
- 对象存储 bucket 策略与上线检查：见 [deploy.md](deploy.md#浏览器回放对象存储归档)、[oss.md](oss.md#注意事项)。
- 直播协作操作（`browser_live_input` WS 帧）：见 [deploy.md](deploy.md#浏览器直播协作操作)。
