# 浏览器回放对象存储归档技术方案

- 日期：2026-11-30
- 状态：草案，待评审
- 一句话：把回放 TTL 明确为“本地热存储保留期”；新增独立的归档开关，TTL 到期的场次在归档成功后才删除本地；归档元数据落 DB 索引，本地删掉后用户和管理员仍可从对象存储回放。
- 关联：
  - `docs/plan/2026-11/2026-11-22-browser-live-replay-technical-design.md`（录制 / 回放基础）
  - `docs/plan/2026-11/2026-11-27-browser-replay-history-technical-design.md`（跨会话回放列表）
  - `docs/plan/2026-11/2026-11-28-browser-live-frame-binary-technical-design.md`（帧二进制传输）
  - `docs/plan/2026-11/2026-11-21-object-storage-multi-cloud-technical-design.md`（OSS / COS / OBS 预签名基础，见 `storage-signer.ts`）
- 决策摘要：
  - TTL 只负责本地文件，不再代表“总保留期”。
  - 归档是独立管理员开关，默认关闭；不复用 `upload.storageMode` 做隐式联动。
  - TTL 到期先归档，**归档成功并校验后才允许删本地**；归档失败本地保留、重试、告警。
  - 归档元数据落 DB 索引，解决“本地删了列表就找不到”的问题。
  - 读取本地优先、对象存储兜底；对象存储只允许后端代读，不暴露公网直链。
  - v1 只做 CLOUD；LOCAL 录制仍留在用户设备，不参与归档。

## 0. 背景与问题

### 0.1 现状核对

| 环节 | 现状 | 代码位置 |
|---|---|---|
| 录制 | browser-use sidecar 把每场直播节流（约 1fps）写成 `<runtimeDir>/.mao-browser/replay/<liveId>/`，含 `manifest.json`、`timeline.ndjson`、`f<seq>.jpg` | `skills/bundled/browser-use/scripts/browser-live-recorder.mjs` |
| CLOUD 落盘 | `runtimeDir = <MAO_RUNTIME_DIR>/<uid>/<sid>`，生产为 `/opt/mao-data/runtime/<uid>/<sid>` | `runtime-data-resolver.ts`、`session-envelope-builder.ts` |
| LOCAL 落盘 | `~/.mao/runtime/<hostKey>/<sid>/.mao-browser/replay/<liveId>/`，只在本机 | `desktop/electron/localRuntimePaths.cjs` |
| 读取 | 后端 / Electron 直接读本地目录；带会话归属校验 | `browser-replay.service.ts`、`browser-replay.routes.ts`、`browser-replay-admin.routes.ts` |
| 跨会话列表 | 扫本机 runtime 目录 / DB 候选会话 + 扫 manifest，30s 缓存 | `browser-replay-catalog.service.ts` |
| TTL 清理 | 每 24h + 启动即跑一轮；按场目录 mtime 超 TTL 后 `rmSync` 整场删除，无归档、无回收站 | `runtime-cleanup-scheduler.ts` |
| 会话删除 | `runtimeSessionCleanup` 递归删除 `runtime/*/<sid>`，回放目录立即消失 | `app-utils.ts` |
| 对象存储 | 已支持 OSS / COS / OBS 预签名与服务端流式 PUT/GET/DELETE；目前只用于附件上传（`uploads/`）和发送快照（`send-files/`） | `upload/storage-signer.ts`、`file/send-file.service.ts` |
| 当前生产 | `upload.storageMode=oss`，回放 TTL 15 天，录制开关已开启；本机实际只有一场 4.4MB 录制 | 2026-11-30 核对 |

### 0.2 问题

1. **本地盘是单点**：CLOUD 录制只存在服务器 `runtime` 目录，主机磁盘故障 / 误删 / 会话删除都会永久丢失。
2. **TTL 是硬删除**：现有 TTL 到期直接 `rm -rf`，没有任何归档或回收站；用户无法“保留更久”，管理员也无法做审计留存。
3. **对象存储能力已具备但未用于回放**：附件已跑通 OSS/COS/OBS，回放却完全没有冷存储出口。
4. **本地容量压力**：生产 `/data` 已用约 87%（剩 61G），录制长期开启后需要把冷数据移出热盘。
5. **列表与内容耦合**：列表依赖本地 `manifest.json` 扫描，本地一删，场次就从列表消失，无法支持“只存在对象存储”的回放。

### 0.3 目标与非目标

**目标**

- TTL 语义改为“本地保留天数”，到期后先归档、成功后再删本地。
- 对象存储已配置时，管理员可开启独立归档开关；默认关闭。
- 归档后的场次在本地删除后，用户和管理员仍能正常列表、时间轴、逐帧回放。
- 归档失败不影响录制/直播，不丢本地数据；可重试、可观测。
- 归档数据保持会话归属鉴权，不引入公网直链或越权入口。
- 支持归档保留期与会话删除级联，避免“归档变永久”。

**非目标（v1）**

- 不做 LOCAL 录制上传 / 归档（桌面端上传需要另一套授权模型，后续单独评估）。
- 不做帧转视频（ffmpeg / webm）或分享导出。
- 不把对象存储作为主存储：本地仍是热数据，归档是冷数据。
- 不做跨用户共享、公开链接、匿名访问。
- 不做录制结束即归档（v1 是 TTL 到期归档；提前归档作为后续可选项）。

## 1. 设计决策

| 编号 | 决策 | 理由 |
|---|---|---|
| D1 | `harness.cleanup.browserReplayTtlDays` 只表示**本地保留天数**，UI 文案同步修改 | 现有语义容易被误解为“总保留期”；归档后总保留由两段组成 |
| D2 | 新增独立归档开关 `browserReplay.archive.enabled`，默认关闭 | 归档涉及成本、敏感数据与跨机行为，不能因为配置了上传 OSS 就默认开启 |
| D3 | 归档存储单独选择 `oss / cos / obs`，不复用 `upload.storageMode` | `upload.storageMode` 只描述附件上传；两者生命周期、访问模型不同 |
| D4 | 归档触发点 = 本地 TTL 到期；归档成功后才删本地 | 成本最低，只归档本来要删除的数据；失败不会造成数据丢失 |
| D5 | 归档元数据落 DB 索引表 | 本地删除后列表仍需可查；管理端分页/筛选不能依赖扫 OSS |
| D6 | 读取本地优先，本地缺失回源对象存储；后端代理读取 | 热数据低延迟；冷数据可用；不把私有桶地址交给浏览器 |
| D7 | 对象 key 固定 `browser-replays/<uid>/<sid>/<liveId>/`，v1 按帧一个对象 | 与本地目录 1:1 对应，读取路径改动最小；1fps 量级对象数可接受，后续可打包 |
| D8 | 归档保留期 = 本地 TTL 到期后再保留 N 天；总保留 = 本地 TTL + N | 与“超出 TTL 后归档”的产品语义一致，UI 可直接展示总时长 |
| D9 | 会话删除默认同时删除归档；先隐藏、后异步删对象 | 尊重用户删除意图；避免对象删除慢阻塞会话删除，同时立即不可访问 |
| D10 | v1 仅 CLOUD；LOCAL 不归档 | 服务端无法读取用户设备上的 runtime，桌面直传需要新授权链路 |

## 2. 术语与保留期

### 2.1 三个时间概念

| 概念 | 定义 | 来源 |
|---|---|---|
| 本地到期时间 `localExpireAt` | 场目录最后写入时间（mtime）+ 本地 TTL | `stat(liveDir).mtimeMs + ttlDays * 86400_000` |
| 归档写入时间 `archivedAt` | 归档任务全部对象上传成功的时间 | DB `archived_at` |
| 归档到期时间 `archiveExpireAt` | `localExpireAt + extraRetentionDays` | DB `archive_expires_at` |

> 归档到期从“本地到期时间”起算，而不是从“上传完成时间”起算。这样用户看到的“本地 15 天 + 归档 90 天 = 共 105 天”是稳定的；即使归档任务排队延迟，也不会意外延长保留期。若因长时间故障导致上传完成时已经超过该时间，归档任务至少再保留 1 天并告警，避免刚归档就被下一轮删除。

### 2.2 TTL = 0 的语义

- 本地 TTL = 0：不按天删除本地文件，本地永久保留。
- 因为没有“到期点”，v1 **不会自动触发归档**；归档开关即使打开也不产生新归档。
- 已存在的归档记录仍按自身 `archive_expires_at` 清理，不受本地 TTL=0 影响。
- UI hint 必须写明：“本地保留设为 0 表示不按天清理，也不会自动归档”。

### 2.3 归档关闭后的语义

- 关闭归档只停止**新增**归档，不删除已有归档。
- 已有归档仍可回放，直到归档到期或会话删除。
- 尚未归档完成的 `pending / failed` 记录：按本地 TTL 直接删本地并清行（与当前行为一致）；正在进行的 `archiving` 允许本次完成，失败后按此处理；已产生的半套对象转 `deleting` 交给清理 worker，避免残留。
- 新产生的录制到期后按原逻辑直接删本地（与当前行为一致）。

## 3. 配置与开关

### 3.1 设置项

| 设置键 | 控件 | 默认 | 语义 |
|---|---|---|---|
| `harness.cleanup.browserReplayTtlDays` | number（0–365） | 现状 15，内置默认 7 | **本地保留天数**；0 = 不按天清理本地，也不自动归档 |
| `browserReplay.archive.enabled` | switch | 0（关） | 回放归档总开关；开启后 TTL 到期先归档再删本地 |
| `browserReplay.archive.provider` | select `oss / cos / obs` | 空 | 归档使用的对象存储；复用对应 provider 的凭证配置 |
| `browserReplay.archive.bucket` | text（可空） | 空 | 归档 bucket；空 = 使用 provider 配置里的 bucket；**强烈建议独立私有 bucket** |
| `browserReplay.archive.extraRetentionDays` | number（1–365） | 90 | 本地删除后额外保留天数；总保留 = 本地 TTL + 该值 |

### 3.2 开关校验

- `enabled=1` 时后端校验：
  - `provider` 非空；
  - 对应 provider 的 region / AK / SK / bucket 配置完整；
  - `extraRetentionDays` 在 1–365。
- 连通性与私有性通过 §8.2 的独立测试接口验证，建议在开启前执行；后端保存只做配置完整性校验，**不把一次网络探测作为保存硬门禁**（避免 OSS 抖动时连其它设置都无法保存），UI 在未测试/测试失败时给出强提示。
- 运行期 provider 配置失效（密钥过期 / bucket 被删）：归档任务失败，**本地保留不删**，按 §9 告警；不能静默退化为直接删除。
- 不新增 env 映射；这是后台设置，避免和 `upload.storageMode` 的环境变量迁移混在一起。

### 3.3 管理后台 UI

在「系统设置 → 集成配置 → 浏览器直播」分组新增字段：

- `启用操作录制`（现有）
- `本地保留天数`（原“回放保留天数”，文案修改）
- `启用回放归档`（switch；provider 未配置时置灰并提示）
- `归档存储`（select：阿里云 OSS / 腾讯云 COS / 华为云 OBS）
- `归档 Bucket`（可空；提示“留空复用 provider bucket；建议独立私有 bucket”）
- `归档额外保留天数`（number，1–365，默认 90）
- hint 必须写明：
  - 归档内容含登录态页面（邮箱、后台、令牌等），保留期内管理员可查看；
  - 删除会话会同步删除归档；
  - 总保留 = 本地保留 + 归档额外保留；
  - 归档只对开启后新到期的录制生效，已在本地删除的场次无法恢复。
- v1 开关只在管理后台；普通用户不可自行开启/关闭。若产品要求用户级 opt-out（不归档我的回放），另立用户偏好方案。

## 4. 数据模型

### 4.1 索引表

```sql
-- V218__browser_replay_archive.sql
CREATE TABLE `browser_replay_archive` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT NOT NULL COMMENT 'runtime 一级目录 uid（录制写入身份；群聊可能与会话归属者不同）',
  `session_id` BIGINT NOT NULL,
  `live_id` VARCHAR(32) NOT NULL COMMENT 'L<startedAt 毫秒>',
  `started_at` BIGINT NOT NULL COMMENT 'manifest.startedAt，epoch ms',
  `ended_at` BIGINT NULL COMMENT 'manifest.endedAt；null = 崩溃/超时未结算',
  `frame_count` INT NOT NULL DEFAULT 0,
  `duration_ms` BIGINT NULL,
  `approx_bytes` BIGINT NOT NULL DEFAULT 0,
  `truncated` TINYINT(1) NOT NULL DEFAULT 0,
  `page_url` VARCHAR(2048) NULL COMMENT 'manifest.urls[0]',
  `storage` VARCHAR(16) NOT NULL COMMENT 'oss | cos | obs',
  `bucket` VARCHAR(255) NOT NULL COMMENT '归档 bucket，写入时固化',
  `object_prefix` VARCHAR(512) NOT NULL COMMENT 'browser-replays/<uid>/<sid>/<liveId>',
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending|archiving|archived|failed|deleting',
  `attempts` INT NOT NULL DEFAULT 0,
  `next_retry_at` DATETIME NULL,
  `last_error` VARCHAR(1024) NULL,
  `archived_at` DATETIME NULL,
  `archive_expires_at` DATETIME NULL,
  `local_deleted_at` DATETIME NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_browser_replay_live` (`session_id`, `live_id`),
  KEY `idx_browser_replay_user_time` (`user_id`, `started_at`),
  KEY `idx_browser_replay_started` (`started_at`),
  KEY `idx_browser_replay_status_retry` (`status`, `next_retry_at`),
  KEY `idx_browser_replay_status_expire` (`status`, `archive_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='浏览器回放对象存储归档索引';
```

同一迁移中的设置种子（`browserReplay.archive.enabled` 显式默认关）：

```sql
INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('browserReplay.archive.enabled', '0', '运行环境', '浏览器回放归档开关：1=开启。TTL 到期先上传对象存储，成功后才删除本地；归档内容含登录态页面，按保留期清理。', 1, 0),
('browserReplay.archive.provider', NULL, '运行环境', '归档使用的对象存储：oss/cos/obs；复用对应 provider 凭证配置。', 1, 0),
('browserReplay.archive.bucket', NULL, '运行环境', '归档 bucket；空=使用 provider 配置的 bucket；建议独立私有 bucket。', 1, 0),
('browserReplay.archive.extraRetentionDays', '90', '运行环境', '本地删除后额外保留天数（1-365）；总保留=本地 TTL+该值。', 1, 0);

UPDATE `system_setting`
SET `description` = '浏览器回放本地保留天数：0=不按天清理本地（也不自动归档）；默认 7。保存后即时生效。'
WHERE `setting_key` = 'harness.cleanup.browserReplayTtlDays';
```

要点：

- `session_id + live_id` 唯一：同一场不会因蓝绿双进程 / 重试被插两条。
- `started_at / ended_at` 用 epoch ms，与 manifest 一致，列表排序不需要时区换算。
- `storage / bucket / object_prefix` 写入时固化：后续改 provider / bucket 不影响已归档对象的读取与删除（前提是旧 provider 凭证仍保留，见 §13）。
- `status=deleting` 的行在列表查询中直接排除，实现“先隐藏、后删对象”。
- `next_retry_at` 控制失败重试节奏，避免每 10 分钟无脑重试把 OSS 打爆。

### 4.2 状态机

```text
(无行)
  │ TTL 到期 + archive.enabled=1
  ▼
pending ──claim──▶ archiving ──成功──▶ archived ──本地 TTL──▶ archived + local_deleted_at
                      │                    │
                      │失败                 │归档到期
                      ▼                    ▼
                   failed ──退避重试──▶ archiving   deleting ──对象删完──▶ (删行)
                                              ▲
任何状态 ──会话删除───────────────┘（立即置 deleting，列表马上不可见）
```

- `pending / failed / archiving`：本地仍在，列表按本地场次展示；用户看不到“归档中”。
- `archived`：对象已完整上传；本地可能还在（热缓存），也可能已删（`local_deleted_at` 非空）。
- `deleting`：已隐藏，后台删对象；失败留在 `deleting` 重试，桶 lifecycle 兜底。
- 归档成功后本地删除失败：保持 `archived`，`local_deleted_at` 为空，下轮重试删本地；不影响回放（本地优先，缺失回源）。

### 4.3 对象存储布局

```text
<bucket>/browser-replays/<uid>/<sid>/<liveId>/
  f<seq>.jpg          # 与本地帧 1:1，JPEG
  timeline.ndjson     # 原样上传，行格式不变
  keys.ndjson         # 归档对象 key 清单（仅删除/排障用，一 row 一 key）
  manifest.json       # 最后上传，作为对象侧“提交标记”
```

- v1 按帧一个对象：与本地目录 1:1，读取路径不需要改帧索引格式；1fps 下 1 小时约 3600 个对象，当前量级可接受。
- 上传顺序：`keys.ndjson`（先生成完整清单）→ 帧（按 timeline 顺序）→ `timeline.ndjson` → `manifest.json`。`manifest.json` 最后成功，便于人工排障时判断前缀是否完整；`keys.ndjson` 先上传保证中途失败时仍能枚举并清理已上传的帧。
- `keys.ndjson` 是删除时的权威清单：避免 timeline 损坏 / 被误删后无法枚举帧对象；删除对象时不依赖 OSS ListObjects。格式为每行 `{ "key": "<bucket 内完整 key>" }`。
- DB `status=archived` 是读取的权威条件；即使对象前缀里有残留的半套文件，只要状态不是 `archived`，读取端不会暴露。
- 对象不设公开读；不生成 publicUrl；后端代理读取。

## 5. 归档写入链路

### 5.1 为什么由后端上传，而不是 sidecar 直传

- CLOUD sidecar 运行在工具容器内，若直传 OSS 需要把对象存储 AK/SK 注入容器，扩大凭据暴露面。
- LOCAL sidecar 运行在用户设备上，服务端无法读取其文件，也无法安全下发长期凭证。
- CLOUD 的 session runtime 目录本身已挂载到宿主机，后端可以直接读文件；上传点收敛到后端，凭证只在服务进程内。
- 因此：**sidecar 只负责本地录制，归档由后端异步完成**；LOCAL v1 不归档。

### 5.2 调度与扫描

新增 `BrowserReplayLifecycleService`（建议放 `browser-replay/` 领域），替代 `RuntimeCleanupScheduler` 里的回放 TTL 段：

- 启动即跑一轮，之后默认每 10 分钟一轮（`MAO_BROWSER_REPLAY_LIFECYCLE_INTERVAL_MS` 可调，默认 600000）。
- `running` 互斥，避免上一轮未结束又起一轮；单轮时间预算 5 分钟，剩余下一轮继续。
- 扫描 `<runtimeRoot>/<uid>/<sid>/.mao-browser/replay/L*`：
  - 只处理服务器 runtime（CLOUD）；LOCAL 录制在桌面 `~/.mao/runtime`，服务端扫描不到。
  - 只认纯数字 `uid/sid` 与 `L<数字>` 场目录，防误碰 `channels` 等目录；
  - 每个 session 只查一次 `hasCrossChannelBusy(sessionId)`，活跃会话整场跳过（与现有清理口径一致）；回调抛错按活跃处理并记 warn，不能因为忙判定失败误删。活跃判定是会话级而非场次级：长期活跃会话的旧场次会延后到会话空闲的下一轮，这是沿用现状的行为。
  - `stat(liveDir).mtimeMs >= now - ttlDays*86400_000` 的场次是热数据，跳过；
  - 到期的场次按 §5.3 处理。
- 归档前校验 session 存在且未删除（`sessionService` / `sessionRepo`）；已删除会话的残留本地目录直接删本地，不创建归档（防会话删除清理失败时把已删会话重新归档）；会话查询失败（DB 抖动）本轮跳过，不删也不归档。
- 读取设置每轮现读，后台改 TTL / 开关下一轮生效，无需重启。
- DB 抖动导致设置读取失败：本轮跳过归档与本地删除（宁可保留，不误删）。
- 对账：DB 中 `pending/failed/archiving` 行若对应本地场目录已不存在，`pending` 直接删行（尚未上传），`failed/archiving` 置 `deleting` 交给清理 worker；同时把 `session.deleted=1` 但归档行仍未 `deleting` 的记录置 `deleting`，兜底会话删除钩子失败。避免孤儿行长期占用统计与列表。

### 5.3 到期场次处理

```text
localExpireAt = liveDir.mtimeMs + localTtlDays * 86400_000
if now < localExpireAt: skip

if !archive.enabled:
    existing = repo.findBySessionLive(sessionId, liveId)
    if existing?.status === 'archiving' && updated_at > now-30min:
        continue                          # 允许正在进行的一次归档完成
    if existing?.status === 'deleting':
        deleteLocal(liveDir)              # 归档删除流程不管本地；本地 TTL 已到，照常删
        continue
    deleteLocal(liveDir)                  # 保持现状
    if existing?.status === 'archived':
        repo.markLocalDeleted(existing)
    else if existing?.status === 'archiving' || existing?.status === 'failed':
        repo.markDeleting(existing)       # 清理可能已上传的半套对象
    else if existing != null:
        repo.delete(existing)             # pending/损坏场：尚未上传任何对象，直接删行
    continue

# archive enabled
if manifest 不可读:
    log warn; 保留本地; 不创建/不推进归档; 下轮再试
    continue

existing = repo.findBySessionLive(sessionId, liveId)
if existing?.status === 'archived':
    deleteLocal(liveDir); repo.markLocalDeleted(existing); continue
if existing?.status === 'deleting':
    deleteLocal(liveDir)                  # 归档删除流程只删对象；本地 TTL 已到，照常删
    continue

row = repo.upsertPending(summary from manifest/timeline)   # 只插入/更新 pending|failed，不降级 archived|deleting
if !repo.claim(row, staleBefore=now-30min):
    continue                              # 别的进程/上一轮正在处理
try:
    upload keys.ndjson -> frames -> timeline.ndjson -> manifest
    archiveExpiresAt = localExpireAt + extraRetentionDays
    if archiveExpiresAt <= now:            # 长时间故障导致归档晚于保留期：至少再留 1 天并告警
        archiveExpiresAt = now + 86400_000
        log warn
    repo.markArchived(row, archiveExpiresAt)
    deleteLocal(liveDir)                  # 只有到这里才允许删
    repo.markLocalDeleted(row)
catch e:
    repo.markFailed(row, error, nextRetryAt = now + backoff(attempts))
    # 本地保留，不回滚已上传的零散对象；下次重试覆盖同 key
```

关键门禁：**`markArchived` 成功之前绝不删本地**。如果上传中途失败，本地完整保留；已上传的半套对象没有 DB `archived` 状态，读取端不会暴露。

### 5.4 归档任务细节

- 读取 `manifest.json` 校验 `liveId / sessionId / startedAt`；不合法按损坏场处理，保留本地并告警。
- 读取 `timeline.ndjson` 逐行容错；空 timeline / 零帧场：仍归档 `manifest + 空 timeline`，列表可见，播放为空。
- `frameCount / approxBytes / durationMs` 以 manifest 为准；manifest 缺失字段时用 timeline 兜底计算。归档 manifest 可重写一份规范化版本（补齐计数/字节数/时长），`endedAt` 仍保留 `null`，读取端按最后一帧 ts 兜底。
- 帧上传：按 timeline 行顺序，`f<seq>.jpg` 同 key 覆盖；单帧 PUT 失败重试 2 次；仍失败则整场失败。
- 生成并先上传 `keys.ndjson`：列出本场所有 `f<seq>.jpg` 与 `timeline.ndjson` 的完整 key（manifest / keys 自身是固定 key，不列入）；删除时优先用它，timeline 损坏也能删干净；中途失败也能按清单清理已上传帧。
- 上传并发：场级 2 路、场内帧级 4 路；单帧 10s 连接 / 60s 空闲超时；不做无界并发。
- 成功判定：所有对象 PUT 均 2xx，且 `manifest.json` 最后成功；v1 以“PUT 2xx + DB 状态 archived”为准，不逐对象额外 HEAD（避免请求翻倍）。
- 失败退避：`1min * 2^attempts`，上限 1h；`attempts` 只增不减，管理端可看。
- 幂等：对象 key 固定；重复上传覆盖；DB `upsertPending` 只插入/更新 `pending|failed`，不降级 `archived|deleting`；`claim` 用条件 UPDATE（`status IN ('pending','failed')` 或 `status='archiving' AND updated_at < staleBefore`）防双进程重复任务。
- 归档完成后的本地删除：`rmSync(liveDir, {recursive:true, force:true})`；失败记 warn，下轮重试；`replay/` 空目录保留不清理。

### 5.5 对象存储客户端复用

当前 `send-file.service.ts` 已有成熟的私有对象写入/读取能力，建议抽出共享模块，避免复制：

新增 `backend-ts/src/upload/object-storage.client.ts`：

```ts
interface ObjectStorageClient {
  putFile(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string, filePath: string, mime: string, size: number): Promise<PutResult>;
  getBuffer(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string, maxBytes: number): Promise<GetResult>;
  deleteObject(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string): Promise<DeleteResult>;
}
```

- 复用 `storage-signer.ts` 的三家预签名；复用 `send-file.service.ts` 的 `streamPutFile / openCloudGet` 逻辑。
- `SendFileService` 改为调用该 client，行为不变；回放归档与发送快照共用一套 HTTP 细节。
- `cfg` 支持 bucket override：`{...providerConfig, bucket: archiveBucket || providerConfig.bucket}`。
- 读取 `manifest / timeline` 限制最大 8MB，帧限制最大 5MB，防止坏对象把内存打爆。

## 6. 读取链路

### 6.1 总原则

- **本地优先**：本地存在就用本地，保持现有热路径零额外延迟。
- **归档兜底**：本地缺失时，只有 DB 状态为 `archived` 且未过期，才允许回源对象存储。
- **鉴权不变**：用户仍走会话归属校验；管理员仍走 `session:read` 且只允许 CLOUD；归档不新增任何“按 key 直取”的公开入口。
- **不暴露对象地址**：浏览器只访问现有 `/frames/:seq`、`/timeline` 接口，由后端代理读取对象存储。

### 6.2 服务改造

`BrowserReplayService` 增加可选的归档依赖：

```ts
new BrowserReplayService(runtimeResolver, archiveRepository?, objectStorageClient?)
```

方法行为：

| 方法 | 本地存在 | 本地缺失 & 有 archived 行 | 本地缺失 & 无归档 |
|---|---|---|---|
| `listReplays(userId, sessionId)` | 返回本地场次，附带 `storage='local'` / `archived` 标记 | 返回归档场次，`storage='archive'` | 空列表 |
| `timeline(userId, sessionId, liveId)` | 直接读本地 | 读 OSS `manifest.json + timeline.ndjson`，校验 `liveId/sessionId` | `null` → 404 |
| `frameBuffer(...)` | 直接读本地 `f<seq>.jpg` | 校验 seq 在归档 timeline 中，读 OSS `f<seq>.jpg` | `null` → 404 |

补充规则：

- 本地 timeline 存在但单帧文件缺失（例如本地被部分清理）：若该场有 `archived` 行，允许逐帧回源 OSS；否则返回 404。
- 单会话 `listReplays(userId, sessionId)` 的归档查询按 `session_id`，归属已由路由 `requireSessionOwner` 保证；不按行的 `user_id` 过滤（群聊录制可能落在发言者运行目录）。
- 所有归档读取（list / timeline / frame）只认 `status='archived'` 且 `archive_expires_at > NOW()` 的行；`deleting`、已过期、`pending/failed` 一律按不存在处理（404）。
- 归档对象 404：按“场次不存在”返回 404（可能被 lifecycle 提前清理）。
- 归档网络 / 鉴权 / 5xx：抛 `BrowserReplayArchiveUnavailableError`，路由返回 **503**，前端展示“归档暂不可用，请稍后重试”，不要把它误判成“回放不存在”。
- `liveId` 仍走 `L\d+` 白名单；`seq` 非负整数；对象 key 由 DB 行中的 `object_prefix + f<seq>.jpg` 拼接，不接受 URL 传入任意 key。
- 归档 timeline 在内存中缓存 60s（LRU 100 场），避免逐帧重复拉 timeline；归档内容不可变，缓存安全。
- v1 不缓存帧字节，复用播放器现有预取；若实测首帧延迟明显，再加班 LRU 帧缓存（v1.5）。

### 6.3 跨会话列表合并

`BrowserReplayCatalogService` 增加 `archiveRepository`，把本地扫描结果与 DB 归档索引合并：

```text
localRows = 现有 runtime 扫描（含 manifest 摘要）
archiveRows = repo.listForUser(userId, window) / repo.listForAdmin(filters, window)

merge by (sessionId, liveId):
  - 两边都有：本地元数据优先，archived=true
  - 只有本地：storage='local'
  - 只有归档：storage='archive'
filter: session 存在、未删除；owner 视图再按 session.userId 收敛
sort: startedAt DESC, liveId DESC
page: 合并后统一分页（保持现有 total / truncatedCandidates 语义）
```

- 管理端归档查询直接按 `browser_replay_archive.started_at` 时间窗过滤，并 JOIN `session` 取 `title / agent_id / user_id`；`keyword / agentId / userId / sessionId` 都在 SQL 侧过滤，避免把全量归档拉回内存。
- **归属口径**：表的 `user_id` 是 runtime 一级目录 uid（录制写入身份），群聊场景可能不是会话归属者；owner 视图必须用 `JOIN session ON session.id = a.session_id AND session.user_id = ?` 收敛，不能只按 `a.user_id` 过滤。管理端的 `userId` 筛选同理按会话归属者（`session.user_id`）过滤。
- 单会话的 `listReplays(userId, sessionId)` 在 `requireSessionOwner` 之后按 `session_id` 查归档行，不按 `a.user_id`；这样群聊中由其他运行身份写入的归档，会话归属者也能看到。
- 查询上限沿用 2000 条 manifest 读取预算；归档查询单独设上限（建议 2000），超限返回 `truncatedCandidates=true`。
- 30s 结果缓存沿用；`refresh=1` 仍然强制重扫并回写缓存。
- 只有 `status='archived'` 且 `archive_expires_at > NOW()` 的行参与列表；`pending / failed / archiving / deleting` 不暴露为归档记录（本地还在时由本地扫描展示）。归档行的 `executionMode` 固定为 `CLOUD`。

### 6.4 契约变更

`shared/contracts/src/browser-replay.ts`：

```ts
export type BrowserReplayStorage = 'local' | 'archive';

export interface ReplaySummary {
  // 现有字段不变
  storage?: BrowserReplayStorage;
  archived?: boolean;
}

export interface ReplayTimeline {
  manifest: ReplayManifest;
  frames: ReplayFrameMeta[];
  storage?: BrowserReplayStorage;
}

export interface BrowserReplayListItem {
  // 现有字段不变
  storage?: BrowserReplayStorage;
  archived?: boolean;
}
```

- 新字段全部可选，旧桌面端 / 旧管理端忽略即可；新端始终返回。
- `storage='archive'` 表示“本地已无、从对象存储回放”；`archived=true` 表示“对象存储有副本”，两者可同时为 true（本地还在 + 已归档）。归档失败/待归档属于运维状态，不混入回放列表，统一走 §9 的统计接口。
- 不新增用户侧归档查询接口；现有列表 / timeline / frames 三个端点覆盖全部读取。

### 6.5 错误码与路由

`common/error-code.ts` 新增：

```ts
/** 回放已归档但对象存储暂时不可用（网络/鉴权/5xx）；与“场次不存在”区分。 */
BROWSER_REPLAY_ARCHIVE_UNAVAILABLE: { code: 3061, message: '回放归档暂不可用，请稍后重试' },
```

- 用户端与管理端的 timeline / frames 路由捕获 `BrowserReplayArchiveUnavailableError`，返回 HTTP 503 + 上述错误信封。
- 现有 404 逻辑保持不变：本地和归档都找不到才是 404。
- 管理端列表 / timeline 的全局审计口径不变；逐帧请求仍按现有正则豁免，避免一次播放刷几百条审计。

### 6.6 前端

**桌面端「设置 → 浏览器回放」**

- 列表项在 `CLOUD` / `LOCAL` 徽标旁增加：
  - `已归档`：`archived=true`；
  - `归档`：`storage='archive'`（本地已删，播放走对象存储）。
- 播放器仍走 `BrowserReplayProvider` 的 CLOUD API；无需感知对象存储。
- 加载失败时区分：
  - 404 → “该回放已被清理或不存在”；
  - 503 → “归档暂不可用，请稍后重试”。

**管理后台「浏览器回放」**

- 列表新增“存储”列：`本地` / `已归档` / `归档`；
- 归档记录沿用现有会话标题、用户、Agent 列；播放复用现有 `BrowserReplayPlayer`；
- 归档失败 / 待归档属于运维状态，不混入回放列表，走 §9 统计接口与告警。

## 7. 清理与删除

### 7.1 本地 TTL

- 回放 TTL 从通用 `RuntimeCleanupScheduler` 移出，改由 `BrowserReplayLifecycleService` 统一处理，避免两套删除逻辑竞态。
- `RuntimeCleanupScheduler` 继续负责 `shellOutput`、`webPages`、`skills`；删除其 `browserReplayTtlDays` 字段与相关测试。
- 归档关闭：本地到期直接删，行为与当前一致。
- 归档开启：本地到期先归档；只有 `archived` 成功后才删；失败保留并重试。
- 活跃会话跳过：沿用 `hasCrossChannelBusy`（WS + IM busy 并集），防删正在写入的场。

### 7.2 归档保留

- 每轮查询 `status='archived' AND archive_expires_at <= NOW()`。
- 先置 `status='deleting'`（列表立即不可见），再异步删除对象：
  - 优先读取 `keys.ndjson` 按清单逐个 `DELETE`；`404` 视为已删除（半套上传时清单里的帧可能未真正写入）；缺失时退回 `timeline.ndjson` 枚举 `f<seq>.jpg`；两者都不可读视为“未上传任何对象”，直接删行；只有两者之一可读但删除请求失败时才保留 `deleting` 行、告警并靠桶 lifecycle 兜底；
  - 清单对象删完后再删 `manifest.json`、`keys.ndjson`，最后删 DB 行；
  - 删除失败保留 `deleting` 行，按退避重试。
- 对象删完删除 DB 行。
- 若归档到期时本地仍在（例如本地 TTL=0 或本地 TTL 更长）：只删对象与归档行，本地不受影响，列表继续显示本地场次。

### 7.3 会话删除

- 会话删除仍由 `runtimeSessionCleanup` 立即删本地 `runtime/*/<sid>`。
- `SessionService.onSessionDeleted` 钩子调用 `browserReplayLifecycleService.deleteBySession(sessionId)`：
  - 先把该会话所有归档行置 `deleting`（列表/播放立即不可见）；
  - 异步删对象、删行；失败重试。
- 这样用户删除会话后，不会出现“本地没了但归档还能被管理员翻出来”的隐私缺口。
- 用户删除 / 账号注销沿用会话删除级联；如果存在不逐会话删除的注销路径，需要额外按 `user_id` 清理归档（实现前确认该路径）。
- 如果合规要求“删除会话后仍保留审计副本”，必须单独设计审计保留策略，不能复用本方案的 TTL 归档。

### 7.4 存量与回滚

- 存量本地录制不需要回填 DB：第一次 TTL 到期时由 lifecycle 服务创建归档行并按新逻辑处理；未到期的仍走本地。
- 在本功能上线前已经被 TTL 删除的场次无法恢复。
- 回滚方式：关闭 `browserReplay.archive.enabled` 即可；本地 TTL 回到直接删除；已归档行仍可读到期或会话删除，DB 表与设置行保留不影响旧代码。
- 切换 provider / bucket 不做对象迁移：
  - 旧行固化了 `storage / bucket / object_prefix`，读取和删除仍按旧值；
  - 新归档用新配置；
  - 切换前必须保留旧 provider 凭证直到旧归档过期，否则旧归档会不可读（见 §13）。

## 8. 安全与隐私

### 8.1 存储边界

- 归档桶 / 前缀必须是**私有读**；不能复用公开的 `uploads/` 前缀。
- 现有 `uploads/` 是浏览器直接访问的公开 URL，说明该桶至少对 uploads 前缀有匿名读策略；归档若复用同桶，必须用 bucket policy 精确拒绝 `browser-replays/*` 的匿名读。
- 强烈建议使用**独立私有 bucket**，与附件桶隔离；v1 复用 provider 凭证，若安全要求更高，v2 再支持归档专用 AK/SK（只授予该桶 `PutObject / GetObject / DeleteObject`）。
- 服务端侧开启默认加密（SSE-OSS / SSE-KMS / COS 服务端加密 / OBS 服务端加密）；v1 依赖 bucket 默认加密，不额外改签名头。
- **必须**在 bucket 上配置 `browser-replays/` 前缀的 lifecycle 过期规则（建议与最大归档保留期一致或略长），作为 DB 行丢失 / 删除失败的最终兜底；否则孤儿对象可能永久残留。
- 归档读取只经后端代理；响应保持 `Cache-Control: private, max-age=86400`；不生成 publicUrl，不写日志中的对象内容。

### 8.2 归档存储连通性 + 私有性探测

现有 `settings-test.service.ts` 的探针固定写 `uploads/.mao-probe`，不能直接验证归档前缀。新增：

```text
POST /v1/system-settings/test/browser-replay-archive
body: { provider, region?, accessKeyId?, accessKeySecret?, bucket? }
```

权限沿用现有对象存储测试的 `settings:write`；表单 overrides 与已存配置合并，可测未保存的修改。

流程：

1. 合并表单 overrides 与已存 provider 配置；
2. 对 `browser-replays/.mao-probe` 做预签名 PUT（1 字节）；
3. **不带签名** GET 同一个 key：
   - 期望非 2xx（常见 403 / 404）；
   - 任何 2xx 都视为公开可读，直接报错“归档前缀可匿名读取，请改用私有 bucket 或收紧 bucket policy”；
4. 预签名 DELETE 清理探针；DELETE 失败不影响结论。

这一步同时验证凭证可写、bucket 存在、前缀私有，比只测 PUT 更完整。

实现注意：现有 `StorageProbeHttp` 只声明了 `PUT | DELETE`，需要补 `GET`；`STORAGE_PROBE_KEY` 固定为 `uploads/.mao-probe`，需要改成可传 `probeKey`（或新增 `testPrivateStorageProbe`），不要影响现有附件探针。

### 8.3 权限与审计

- 用户：沿用 `requireSessionOwner`；归档场次仍然只对会话归属者可见。
- 管理员：沿用 `session:read` + 全局审计；只允许 CLOUD，LOCAL 仍拒绝。
- 不新增“按 sessionId/liveId 直接下载对象”的管理端接口；所有读取都走现有 timeline / frames 路由。
- 管理端列表 / timeline 的审计规则不变；不在日志中打印对象 key 之外的敏感内容。

### 8.4 隐私提示

- 管理后台 hint 与用户设置页都需要明示：
  - 回放含登录态页面内容，归档后会延长保留期；
  - 保留期内管理员可查看；
  - 删除会话会同步删除归档；
  - 归档额外保留天数上限 365，避免事实上的永久留存。

## 9. 失败处理与可观测性

| 故障 | 行为 |
|---|---|
| OSS 网络 / 鉴权失败 | 归档失败，本地保留；`failed` + 退避重试；已归档场次回放返回 503；列表仍可用 |
| OSS 对象被 lifecycle 提前删除 | 归档行仍在但对象 404；播放返回 404；下轮清理行或标记 failed；告警 |
| DB 不可用 | lifecycle 本轮跳过，不删本地；现有清理也回退为“不清理回放” |
| 磁盘将满 | 本地 TTL 仍生效；归档失败会阻止本地删除，需要磁盘告警 + 管理端“放弃归档/手动删除”兜底（v1.5） |
| 蓝绿双进程并发 | DB `claim` 条件更新 + 对象 key 幂等；重复上传覆盖，不会双删 |
| 归档任务卡在 `archiving` | `updated_at` 超过 30 分钟视为 stale，可被下一轮重新 claim |
| 用户删除会话时对象删除失败 | 行先置 `deleting` 隐藏；后台重试；lifecycle 兜底 |

日志与指标（v1 用 `harnessLog`，不引入新监控系统）：

- 每轮 info：`scanned / expired / archived / localDeleted / failed / bytes`；
- 每次失败 warn：`sessionId / liveId / key / status / error`（不打印帧内容）；
- 建议 admin 增加只读统计接口（可选）：
  - `GET /v1/admin/browser-replays/archive/stats`：`pending / archiving / archived / failed / deleting` 行数、总字节、最老 pending 时间；
- 告警建议：失败数连续 3 轮 > 0、`pending` 最老超过 24h、`/data` 使用率 > 90%。

## 10. 测试与验收

### 10.1 单元测试

| 模块 | 用例 |
|---|---|
| `settings.service` | archive enabled/provider/bucket/extraDays 读取与钳制；provider 配置缺失时拒绝开启；TTL=0 语义 |
| `browser-replay-archive.repository` | `upsertPending` 幂等；`claim` 条件更新；stale `archiving` 回收；`markArchived / markFailed / markLocalDeleted` |
| `browser-replay-lifecycle.service` | TTL 未到期不处理；到期且归档关闭直接删本地；归档成功后才删本地；上传失败保留本地并退避；活跃会话跳过；TTL=0 不触发；归档到期删对象；会话删除先隐藏后删对象；manifest 损坏保留并告警 |
| `browser-replay.service` | 本地优先；本地缺失回源归档；归档 404 vs 503；liveId/seq 白名单；本地帧缺失逐帧回落；timeline 缓存 |
| `browser-replay-catalog.service` | 本地 + 归档合并去重；storage/archived 标记；分页/排序；owner 收敛；admin 过滤；孤儿会话过滤；truncated 标记 |
| `object-storage.client` | 三家签名对拍沿用现有 `storage-signer.spec.ts`；PUT/GET/DELETE mock；bucket override；大小上限；超时 |
| routes | 503 错误信封；404 保持；管理端权限与 LOCAL 拒绝不变 |

### 10.2 集成 / 手工验收

1. 在测试环境配置独立私有 bucket，管理后台完成归档存储测试（PUT 成功、匿名 GET 403/404）。
2. 开启归档，TTL 设为 1 天；录制一场，`touch -d` 把场目录 mtime 改到 2 天前，等待 lifecycle 跑一轮。
3. 验证：
   - 对象前缀下 `manifest / timeline / f*.jpg` 完整；
   - DB 行 `archived`、`archive_expires_at` 正确；
   - 本地场目录已删除、`local_deleted_at` 有值；
   - 用户端列表出现“已归档”，播放正常；
   - 管理端列表可见，播放正常；
   - 匿名访问对象 403。
4. 归档关闭：同样的过期场次只删本地，不上传对象；列表不再出现。
5. OSS 故障：断开测试 bucket 的权限 / 网络，过期场次本地保留、状态 failed、重试；已归档场次播放返回 503；恢复后自动补归档。
6. 会话删除：本地立即消失，归档行立即不可见，对象随后删除；管理端也查不到。
7. 重启 / 蓝绿：归档中途重启，stale `archiving` 被下一轮回收；对象不重复、不丢。
8. 边界：TTL=0；空 timeline（零帧）；`endedAt=null` 的崩溃场；单场 300MB 截断场；本地 timeline 在但部分帧缺失。
9. 性能：单场 300MB / 3600 帧归档期间，后端 API p95、内存、事件循环无明显抖动；归档并发不超过设定值。

### 10.3 验收标准

- 开启归档后，TTL 到期不会出现“对象没传成功但本地已删”。
- 本地已删的归档场次，用户和管理员都能正常列表 + 播放。
- 归档关闭 / OSS 故障 / DB 故障都不会影响直播和录制。
- 删除会话后，本地与归档都不可访问。
- 归档前缀匿名访问不可读，且管理端权限与现状一致。

## 11. 分期与改动清单

### 11.1 分期

| 期 | 内容 | 可独立上线 |
|---|---|---|
| M1 | 迁移 V218 + 设置项 + `ObjectStorageClient` 抽取 + archive repository | 是（不改变行为） |
| M2 | lifecycle 扫描 + 归档上传（本地不删，影子数据）；归档开关默认关 | 是（开关关 = 现状） |
| M3 | 读取兜底 + 列表合并 + 契约 + 桌面/管理端 UI + 本地删除门禁 + 会话删除联动 + 归档到期清理 + 私有性探针；开启端到端 | 是 |
| M4 | 归档统计/告警、管理端运维入口（重试/放弃归档）、性能优化 | 是 |

> M2 上线时不要开启归档开关；即使开启也只上传、不删本地（影子模式，可用 `LOCAL_DELETE_AFTER_ARCHIVE=false` 常量强制关闭）。M3 必须同时具备读取兜底、会话删除联动、归档到期清理与私有性探针，才允许在生产开启归档；否则会出现“本地删了读不到”或“会话删了归档还在”的缺口。建议 M2 + M3 同一发布窗口验收，M4 作为运维增强。

### 11.2 改动清单

**后端**

- `backend-ts/db/migration/V218__browser_replay_archive.sql`（新增表 + 4 个设置种子）
- `backend-ts/src/settings/settings.service.ts`（键、getter、校验、provider 配置合并）
- `backend-ts/src/settings/settings-test.service.ts`（归档前缀探针 + 匿名读检查）
- `backend-ts/src/settings/settings.routes.ts`（`POST /v1/system-settings/test/browser-replay-archive`）
- `backend-ts/src/upload/object-storage.client.ts`（新增，抽取 `send-file` 的签名/流式 PUT/GET/DELETE）
- `backend-ts/src/file/send-file.service.ts`（改为使用共享 client，行为不变）
- `backend-ts/src/browser-replay/browser-replay-archive.repository.ts`（新增）
- `backend-ts/src/browser-replay/browser-replay-lifecycle.service.ts`（新增：扫描 / 归档 / 重试 / 保留期 / 会话删除）
- `backend-ts/src/browser-replay/browser-replay.service.ts`（本地优先 + 归档兜底）
- `backend-ts/src/browser-replay/browser-replay-catalog.service.ts`（本地 + 归档合并）
- `backend-ts/src/browser-replay/browser-replay.routes.ts`、`browser-replay-admin.routes.ts`（503 映射）
- `backend-ts/src/harness/runtime/runtime-cleanup-scheduler.ts`（移除回放段与 `browserReplayTtlDays`）
- `backend-ts/src/app-routes.ts`（把 archive repo/lifecycle 注入现有 replay service/catalog）
- `backend-ts/src/create-app.ts`（构造 archive repo/lifecycle + `ctx.browserReplayLifecycleServiceRef`；会话删除钩子延迟调用）
- `backend-ts/src/app-lifecycle.ts` / `app-shutdown.ts`（启动/停止 lifecycle；TTL resolver 去掉回放字段）
- `backend-ts/src/common/error-code.ts`（3061）
- `shared/contracts/src/browser-replay.ts`（storage / archived 可选字段）

**前端**

- `admin/src/views/settings/integrationFieldCatalog.ts`（浏览器直播分组新增 4 个字段 + TTL 文案）
- `admin/src/views/session/BrowserReplayListView.vue`（存储/归档状态列）
- `desktop/src/views/settings/BrowserReplaysView.vue`（已归档徽标、503 提示）
- `desktop/src/components/browser/BrowserLiveReplay.vue`（归档不可用错误文案，如现有错误态可复用则不改）
- `desktop/src/api/index.ts` / `composables/browserReplayProvider.ts`（如契约新增字段需要类型透传）

**测试**

- `browser-replay-lifecycle.service.spec.ts`、`browser-replay-archive.repository.spec.ts`
- `browser-replay.service.spec.ts`、`browser-replay-catalog.service.spec.ts`、`browser-replay.routes.spec.ts`
- `settings.service.spec.ts`、`settings.routes.spec.ts`、`storage-signer.spec.ts`（沿用）
- `runtime-cleanup-scheduler.spec.ts`（移除回放用例，改为 lifecycle 用例）
- 前端：`BrowserReplaysView` / `BrowserReplayListView` 轻量逻辑测试（脚本可测部分）

**粗估**：6–9 人日（后端 4–5、前端 1–2、联调/测试 1–2），不含 LOCAL 上传。主要成本在 DB 索引、读取兜底、删除一致性与测试，不在“上传文件”本身。

## 12. 备选与未采纳

| 方案 | 结论 | 原因 |
|---|---|---|
| 录制结束后立即归档 | v1 不做，列为 v2 可选 | 可提前获得灾备能力，但会把用户很快删除的录制也上传，成本更高；v1 先用 TTL 到期冷归档 |
| 归档打包成 `frames.bin + Range GET` | v2 再议 | 可把 3600 个对象降到 3 个，但需要新增 Range 读取与打包临时文件；当前量级不值得 |
| 不建 DB 表，只留本地 `manifest/timeline` 墓碑 | 不采用 | 主机磁盘故障后元数据也丢；管理端全局列表仍依赖本地扫描；无法可靠做状态/重试 |
| 复用 `upload.storageMode=oss` 自动归档 | 不采用 | 上传模式是附件语义；隐式联动会在切换上传存储时把回放一起切走，且无法表达“归档关闭” |
| 对象存储作为主存储，本地不保留 | 不采用 | 逐帧随机读延迟高、请求成本高；本地热缓存 + 冷归档更合适 |
| 先删本地再异步上传 | 不采用 | 上传失败即永久丢数据；必须“先传成功、再删本地” |
| 用户级自由开启归档 | v1 不采用 | 成本与敏感数据不可控；v1 管理员总开关，v2 再评估用户 opt-out |
| LOCAL 录制上传归档 | v1 不采用 | 桌面端需要受限票据/授权模型，且管理端可见性要单独设计 |

## 13. 风险与待确认

1. **归档额外保留天数默认值**：本文按 90 天设计、上限 365；需要产品确认是否要更短/更长。
2. **独立 bucket 是否可用**：强烈建议独立私有 bucket；若只能复用现有附件桶，必须确认 bucket policy 能精确拒绝 `browser-replays/*` 匿名读，且不影响 `uploads/*`。
3. **会话删除是否保留审计副本**：本文默认“会话删除 = 本地 + 归档一起删”。若有合规留存要求，需要单独设计审计保留策略，不能藏在 TTL 归档里。
4. **provider / bucket 切换**：不自动迁移旧对象；切换前需保留旧 provider 凭证直到旧归档过期。是否要做迁移工具待定。
5. **归档时机**：TTL 到期归档在本地 TTL 窗口内没有灾备能力；如果业务更看重“主机故障不丢”，应把“结束后延迟归档”提前到 v1.5。
6. **对象数量与成本**：1fps 约 3600 对象/小时；当前量级可接受，但若录制面扩大，需要评估 OSS PUT/GET 请求成本并考虑打包。
7. **磁盘兜底**：归档失败会保留本地，可能把 `/data` 吃满；上线前需要磁盘告警 + 管理端“放弃归档/手动删除”兜底（v1.5）。
8. **LOCAL**：v1 不支持；如果用户要求“换电脑也能看本地录制”，需要另立方案。
9. **管理端可见性**：归档记录仍按 CLOUD + `session:read` 展示；如果未来允许 LOCAL 归档，管理端是否可见要单独决策。

## 14. 一句话总结

**把 TTL 降级为“本地热数据保留期”，归档作为独立的冷存储层：TTL 到期先上传、成功后再删本地；DB 索引负责“本地删了还能找到”，后端代理负责“找到还能安全播放”。** 这个方案不改变直播/录制链路，失败时始终保留本地作为回退源；代价是新增一张索引表、一套归档状态机和一个对象存储读取兜底。



