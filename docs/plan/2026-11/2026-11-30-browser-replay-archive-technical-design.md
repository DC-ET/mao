# 浏览器回放对象存储归档技术方案

- 日期：2026-11-30
- 状态：已实施（2026-12-09 按代码核实）；原状态：**评审通过（已补充实现约束），未实施**；评审记录见 §15
- 一句话：把回放 TTL 明确为“本地热存储保留期”；新增独立的归档开关，TTL 到期的场次在归档成功后才删除本地；归档元数据落 DB 索引，本地删掉后用户和管理员仍可从对象存储回放。
- 能力边界：本方案解决的是**冷数据容量治理与 TTL 后的异地留存/读取**，不是实时灾备。TTL 到期前仍只有服务器本地一份数据；若要求主机故障不丢近期录制，需另行提前到“录制结束后延迟归档”，不能把本方案宣传为完整灾备。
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

1. **本地盘是单点**：CLOUD 录制只存在服务器 `runtime` 目录，主机磁盘故障 / 误删 / 会话删除都会永久丢失。本方案只覆盖“TTL 到期且归档成功后的场次”，不能保护到期前的数据。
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
- 明确冷归档与实时灾备的边界；归档、删除、开关切换在蓝绿双进程和崩溃恢复下仍满足“不丢本地、不复活已删数据、不遗留旧写者”。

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
| D7 | 对象 key 固定 `browser-replays/<uid>/<sid>/<liveId>/`，DB 前缀统一保存带尾 `/` 的形态，v1 按帧一个对象 | 与本地目录 1:1 对应，读取路径改动最小；1fps 量级对象数可接受，后续可打包 |
| D8 | 归档保留期 = 本地 TTL 到期后再保留 N 天；总保留 = 本地 TTL + N | 与“超出 TTL 后归档”的产品语义一致，UI 可直接展示总时长 |
| D9 | 会话删除默认同时删除归档；先隔离写者并隐藏、后异步删对象 | 尊重用户删除意图；避免对象删除慢阻塞会话删除，同时防止在途上传把已删场次重新写回 |
| D10 | v1 仅 CLOUD；LOCAL 不归档 | 服务端无法读取用户设备上的 runtime，桌面直传需要新授权链路 |

## 2. 术语与保留期

### 2.1 三个时间概念

| 概念 | 定义 | 来源 |
|---|---|---|
| 本地到期时间 `localExpireAt` | 场目录及内容最后写入时间（mtime）+ 本地 TTL | `max(liveDir, manifest, timeline, latestFrame).mtimeMs + ttlDays * 86400_000` |
| 归档写入时间 `archivedAt` | 归档任务全部对象上传成功的时间 | DB `archived_at` |
| 归档到期时间 `archiveExpireAt` | `localExpireAt + extraRetentionDays` | DB `archive_expires_at` |

> 归档到期从“本地到期时间”起算，而不是从“上传完成时间”起算。这样用户看到的“本地 15 天 + 归档 90 天 = 共 105 天”是稳定的；即使归档任务排队延迟，也不会意外延长保留期。若因长时间故障导致上传完成时已经超过该时间，归档任务至少再保留 1 天并告警，避免刚归档就被下一轮删除。

### 2.2 TTL = 0 的语义

- 本地 TTL = 0：不按天删除本地文件，本地永久保留。
- 因为没有“到期点”，v1 **不会自动触发归档**；归档开关即使打开也不产生新归档。
- 已存在的归档记录仍按自身 `archive_expires_at` 清理，不受本地 TTL=0 影响。
- UI hint 必须写明：“本地保留设为 0 表示不按天清理，也不会自动归档”。
- 实现注意：现有 `settings.service.ts` 对所有 `*Days` 只接受正整数，需为这个 key 单独放开 `[0,365]`，不能批量放宽其它 TTL；补单 key 与 batch 保存 `0` 的回归测试。

### 2.3 归档关闭后的语义

- 关闭归档只停止**新增**归档，不删除已有归档。
- 已有归档仍可回放，直到归档到期或会话删除。
- 尚未归档完成的记录：按本地 TTL 直接删本地；从未开始上传的 `pending` 直接删行；`failed / archiving` 只要可能写过对象，一律先转 `deleting` 清理半套对象，再删行。不能因为状态是 `failed` 就假定没有对象。
- 关闭开关也必须先取消在途写者（递增 generation），旧任务不得再把行写回 `archived`；本地 TTL 删除仍需确认没有本机在途任务正在读该目录。
- 新产生的录制到期后按原逻辑直接删本地（与当前行为一致）。

## 3. 配置与开关

### 3.1 设置项

| 设置键 | 控件 | 默认 | 语义 |
|---|---|---|---|
| `harness.cleanup.browserReplayTtlDays` | number（0–365） | 现状 15，内置默认 7 | **本地保留天数**；0 = 不按天清理本地，也不自动归档 |
| `browserReplay.archive.enabled` | switch | `false`（关） | 回放归档总开关；开启后 TTL 到期先归档再删本地 |
| `browserReplay.archive.provider` | select `oss / cos / obs` | 空 | 归档使用的对象存储；复用对应 provider 的凭证配置 |
| `browserReplay.archive.bucket` | text（可空） | 空 | 归档 bucket；空 = 使用 provider 配置里的 bucket；**强烈建议独立私有 bucket** |
| `browserReplay.archive.extraRetentionDays` | number（1–365） | 90 | 本地删除后额外保留天数；总保留 = 本地 TTL + 该值 |

### 3.2 开关校验

- `enabled=1` 时后端校验：
  - `provider` 非空；
  - 对应 provider 的 region / AK / SK 完整，有效 bucket = `archive.bucket.trim() || provider.bucket.trim()` 非空；允许只配归档 bucket，不强制配置附件 bucket；
  - `extraRetentionDays` 在 1–365。
- 新增 archive 配置组校验，单 key 开启和 batch 开启都使用“本次待写值 + 已存值”的合并结果；bucket 空白串按未填写处理，不能靠原始 `||` 判断。
- 连通性与私有性通过 §8.2 的独立测试接口验证，建议在开启前执行；后端保存只做配置完整性校验，**不把一次网络探测作为保存硬门禁**（避免 OSS 抖动时连其它设置都无法保存），UI 在未测试/测试失败时给出强提示。
- 运行期 provider 配置失效（密钥过期 / bucket 被删）：归档任务失败，**本地保留不删**，按 §9 告警；不能静默退化为直接删除。
- 不新增 env 映射；这是后台设置，避免和 `upload.storageMode` 的环境变量迁移混在一起。

### 3.3 管理后台 UI

在现有「系统设置 → 平台与运维 → 浏览器直播」分组新增字段（现有分组实际位于“平台与运维”，不是“集成配置”；不改现有导航结构）：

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
  `object_prefix` VARCHAR(512) NOT NULL COMMENT 'browser-replays/<uid>/<sid>/<liveId>/（带尾斜杠）',
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending|archiving|archived|failed|deleting',
  `generation` INT NOT NULL DEFAULT 1 COMMENT '写者代次；删除/取消时递增，用于隔离旧写者',
  `claim_token` VARCHAR(64) NULL COMMENT '当前写者 fencing token',
  `claim_expires_at` DATETIME NULL COMMENT '写者租约到期；配合 heartbeat 判断 stale',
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
('browserReplay.archive.enabled', 'false', '运行环境', '浏览器回放归档开关：true=开启，false=关闭。TTL 到期先上传对象存储，成功后才删除本地；归档内容含登录态页面，按保留期清理。', 1, 0),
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
- `storage / bucket / object_prefix` 在首次创建 `pending` 时即固化，而非上传成功时才固化：重试和运行中改配置必须复用同一目标，否则会新旧 bucket 各留半套对象。
- `generation / claim_token / claim_expires_at` 是并发协议的一部分，不是可选审计字段。claim 时发新 token，heartbeat 只续租不换代；删除/取消递增 generation，使旧 token 的所有后续 CAS 失败。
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
- `deleting`：已隐藏，后台删对象；失败留在 `deleting` 重试，桶 lifecycle 兜底。进入 `deleting` 前必须先完成 fencing，删除 worker 只有在旧写者租约结束/被确认取消后才能按“无对象”删行。
- 所有状态迁移（尤其 `markArchived`）必须带 `claim_token + generation` 条件更新；影响 0 行代表任务已失去所有权，立即停止，不得覆盖 `deleting` 或更新其它字段。
- 归档成功后本地删除失败：保持 `archived`，`local_deleted_at` 为空，下轮重试删本地；不影响回放（本地优先，缺失回源）。

### 4.3 对象存储布局

```text
<bucket>/browser-replays/<uid>/<sid>/<liveId>/
  f<seq>.jpg          # 与本地帧 1:1，JPEG
  timeline.ndjson     # 原样上传，行格式不变
  keys.ndjson         # 归档对象 key 清单（仅删除/排障用，一 row 一 key）
  manifest.json       # 最后上传，作为对象侧“提交标记”（含 generation、帧数/字节数、keys/timeline 哈希）
```

- v1 按帧一个对象：与本地目录 1:1，读取路径不需要改帧索引格式；1fps 下 1 小时约 3600 个对象，当前量级可接受。
- `manifest.json` 最后上传只是人工排障标记，**不是对象存储的原子提交协议**。完整性由“单 fenced writer + 全部 PUT 2xx + manifest 回读/元数据校验 + DB CAS 提交”共同保证；不能只凭前缀里存在 manifest 就判定可读。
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

- 启动即跑一轮，之后默认每 10 分钟一轮（`MAO_BROWSER_REPLAY_LIFECYCLE_INTERVAL_MS` 可调，默认 600000）。启动顺序必须放在蓝绿 drain / 崩溃恢复之后，不能抢在旧实例收尾前扫描共享 runtime。
- `running` 互斥，避免上一轮未结束又起一轮；单轮时间预算 5 分钟，剩余下一轮继续。
- 单机蓝绿共享 runtime，只有 active 实例执行删除；每轮开始检查 `active-backend-port` / `deploy.lock`，非 active 或状态不明跳过。现有 `hasCrossChannelBusy` 的执行状态在实例内存中，不能充当跨进程活跃证明；claim 前、删本地前都要 fail-closed 复核会话状态与写者租约。
- 扫描 `<runtimeRoot>/<uid>/<sid>/.mao-browser/replay/L*`：
  - 只处理服务器 runtime（CLOUD）；LOCAL 录制在桌面 `~/.mao/runtime`，服务端扫描不到。
  - 只认纯数字 `uid/sid` 与 `L<数字>` 场目录，防误碰 `channels` 等目录；
  - 每个 session 只查一次 `hasCrossChannelBusy(sessionId)`，活跃会话整场跳过（与现有清理口径一致）；回调抛错按活跃处理并记 warn，不能因为忙判定失败误删。活跃判定是会话级而非场次级：长期活跃会话的旧场次会延后到会话空闲的下一轮，这是沿用现状的行为。
  - `stat(liveDir).mtimeMs >= now - ttlDays*86400_000` 的场次是热数据，跳过；录制器 manifest 写失败被吞时目录 mtime 可能不刷新，因此到期时间取目录、manifest、timeline、最新帧 mtime 的最大值，并对终态但未收到 stopped ACK 的场次保留宽限窗口；
  - 到期的场次按 §5.3 处理。
- 归档前校验 session 存在且未删除（`sessionService` / `sessionRepo`）；已删除会话的残留本地目录直接删本地，不创建归档（防会话删除清理失败时把已删会话重新归档）；会话查询失败（DB 抖动）本轮跳过，不删也不归档。
- 读取设置每轮现读，后台改 TTL / 开关下一轮生效，无需重启。
- DB 抖动导致设置读取失败：本轮跳过归档与本地删除（宁可保留，不误删）。
- 对账：DB 中 `pending/failed/archiving` 行若对应本地场目录已不存在，`pending` 直接删行（尚未上传），`failed/archiving` 置 `deleting` 交给清理 worker；每轮把 `session.deleted=1` 或 session 已不存在的**所有未删除归档行**置 `deleting`，兜底会话删除钩子失败/边路提升等未走标准钩子的路径。避免孤儿行长期占用统计与列表。
- `stop()` 采用异步 drain：停止 claim、等待在途任务限时结束，再关闭 DB；超时任务由 stale 回收。不能照抄现有 cleanup 仅清 timer、不等待在途任务的方式。

### 5.3 到期场次处理

```text
localExpireAt = max(liveDir, manifest, timeline, latestFrame).mtimeMs + localTtlDays * 86400_000
if now < localExpireAt: skip

if !archive.enabled:
    existing = repo.findBySessionLive(sessionId, liveId)
    if existing?.status === 'archiving':
        repo.fenceAndMarkDeleting(existing) # 关闭开关取消在途归档；本地 TTL 已到，照常删本地
    if existing?.status === 'deleting':
        deleteLocal(liveDir)              # 归档删除流程不管本地；本地 TTL 已到，照常删
        continue
    deleteLocal(liveDir)                  # 保持现状
    if existing?.status === 'archived':
        repo.markLocalDeleted(existing)
    else if existing?.status === 'archiving' || existing?.status === 'failed':
        repo.fenceAndMarkDeleting(existing) # 取消旧写者后清理半套对象；等待/回收租约再按无对象删行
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

row = repo.upsertPending(summary, pinnedStorageConfig) # 首次插入即固化 provider/bucket/prefix；重试不得换目标
if !repo.claim(row, staleBefore=now-30min):
    continue                              # 别的进程/上一轮正在处理
try:
    upload keys.ndjson -> frames -> timeline.ndjson -> manifest
    verify manifest metadata/hash and frameCount/bytes
    archiveExpiresAt = localExpireAt + extraRetentionDays
    if archiveExpiresAt <= now:            # 长时间故障导致归档晚于保留期：至少再留 1 天并告警
        archiveExpiresAt = now + 86400_000
        log warn
    if !repo.markArchived(row, token, generation, archiveExpiresAt):
        continue                            # 删除/取消/换代已赢：不得复活；对象由 deleting worker 或同代重试处理
    deleteLocal(liveDir)                  # 只有到这里才允许删
    repo.markLocalDeleted(row)
catch e:
    repo.markFailed(row, token, generation, error, nextRetryAt = now + backoff(attempts))
    # 本地保留，不回滚已上传的零散对象；下次重试覆盖同 key、同 generation
```

关键门禁：**`markArchived` 成功之前绝不删本地**。如果上传中途失败，本地完整保留；已上传的半套对象没有 DB `archived` 状态，读取端不会暴露。

### 5.4 归档任务细节

- 读取 `manifest.json` 校验 `liveId / sessionId / startedAt`；真实 recorder 写出的 `sessionId` 是字符串，必须与数字会话 id 做安全等价比较，不能直接 `===`。不合法按损坏场处理，保留本地并告警。
- 读取 `timeline.ndjson` 逐行容错；空 timeline / 零帧场：仍归档 `manifest + 空 timeline`，列表可见，播放为空。
- `frameCount / approxBytes / durationMs` 以 timeline 实际行数、帧文件大小与首末 ts 对账为准；崩溃场 manifest 计数可能落后于 timeline，不能只在字段缺失时兜底。归档 manifest 重写为规范化版本（补齐计数/字节数/时长），`endedAt` 仍保留 `null`，读取端按最后一帧 ts 兜底。
- 帧上传：按 timeline 行顺序，`f<seq>.jpg` 同 key 覆盖；单帧 PUT 失败重试 2 次；仍失败则整场失败。
- 生成并先上传 `keys.ndjson`：列出本场所有 `f<seq>.jpg` 与 `timeline.ndjson` 的完整 key（manifest / keys 自身是固定 key，不列入）；删除时优先用它，timeline 损坏也能删干净；中途失败也能按清单清理已上传帧。
- 上传并发：场级 2 路、场内帧级 4 路；单帧 10s 连接 / 60s 空闲超时；不做无界并发。
- 成功判定：所有对象 PUT 均 2xx，`manifest.json` 最后成功，再 GET 回读 manifest 校验其 generation、帧数、总字节与 keys/timeline 哈希，最后 DB CAS 置 `archived`。不逐帧回读；帧完整性依赖单写者、同代 key 和上传响应 2xx，manifest 元数据用于提交校验。
- 失败退避：`1min * 2^attempts`，上限 1h；`attempts` 只增不减，管理端可看。
- 幂等与 fencing：对象 key 固定；重复上传覆盖；DB `upsertPending` 只插入/更新 `pending|failed`，不降级 `archived|deleting`；`claim` 用条件 UPDATE（`status IN ('pending','failed')` 或 `status='archiving' AND claim_expires_at < staleBefore`）并写入新 token/generation。写者定期 heartbeat；每批上传前及 `markArchived` 前校验 token 仍有效。单个 PUT/DELETE 必须有严格墙钟上限且显著小于 30 分钟租约，因此 stale 重领时旧写者不可能还有未结束请求；旧进程恢复后会在下一批前置 CAS 处退出。`keys.ndjson` 重试按 key 并集覆盖，不能缩成更小集合。
- 归档完成后的本地删除：`rmSync(liveDir, {recursive:true, force:true})`；失败记 warn，下轮重试；`replay/` 空目录保留不清理。

### 5.5 对象存储客户端复用

当前 `send-file.service.ts` 已有成熟的私有对象写入/读取能力，建议抽出共享模块，避免复制：

新增 `backend-ts/src/upload/object-storage.client.ts`：

```ts
interface ObjectStorageClient {
  putFile(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string, filePath: string, mime: string, size: number): Promise<PutResult>;
  openObjectGet(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string): Promise<ObjectGetResponse>;
  getObjectBuffer(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string, maxBytes: number): Promise<GetResult>;
  deleteObject(storage: 'oss'|'cos'|'obs', cfg: StorageConfig, key: string): Promise<DeleteResult>;
}
// 低层保留 status / headers / typed error；404、403、5xx、超时不得合并成普通 Error。
```

- 复用 `storage-signer.ts` 的三家预签名；复用 `send-file.service.ts` 的 `streamPutFile / openCloudGet` 逻辑。
- **不能只用 `getBuffer` 替换现有下载**：`SendFileService` 支持 1GB 快照的流式 GET、Range/206/416 语义。必须保留 `openObjectGet` 流式接口，由 `send-file` 与 archive 各自适配；发送快照原有 best-effort 删除行为不变，归档删除采用严格错误处理。
- `SendFileService` 改为调用该 client，保持原有下载/删除语义；回放归档与发送快照共用一套 HTTP 细节，不共享错误映射策略。
- `cfg` 支持 bucket override：`{...providerConfig, bucket: archiveBucket.trim() || providerConfig.bucket.trim()}`。
- client 层明确 `connectTimeoutMs / idleTimeoutMs / maxBytes`；现有 PUT 没有独立连接超时，GET 也没有大小上限，必须新增而非假定已有。GET 同时检查 `Content-Length` 与实际累计字节，超限销毁响应流。
- 读取 `manifest / timeline` 限制最大 8MB，帧限制最大 5MB，防止坏对象把内存打爆；超限按归档不可用（503）并告警，不静默返回空 timeline。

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
- **本地读取也必须统一群聊归属口径**：当前服务按 owner 的单个 runtime 目录读取，非 owner 发言产生的本地回放归档前不可见、归档后按 session 查询又可见，行为不一致。v1 在归档行存在时使用其 runtime 写入身份；尚无行的本地场次按 session 枚举数字 uid 的 runtime 目录，并按 `(sessionId, liveId)` 合并。所有候选目录查询仍须有界。
- 所有归档读取（list / timeline / frame）只认 `status='archived'` 且 `archive_expires_at > NOW()` 的行；`deleting`、已过期、`pending/failed` 一律按不存在处理（404）。归档 manifest 必须额外校验 `liveId` 与 `sessionId`，后者兼容安全数字字符串。
- 归档对象 404：按“场次不存在”返回 404（可能被 lifecycle 提前清理）。
- 归档网络 / 鉴权 / 5xx：抛 `BrowserReplayArchiveUnavailableError`，路由返回 **503**，前端展示“归档暂不可用，请稍后重试”，不要把它误判成“回放不存在”。
- `liveId` 仍走 `L\d+` 白名单；`seq` 非负整数；对象 key 由 DB 行中的 `object_prefix + f<seq>.jpg` 拼接，不接受 URL 传入任意 key；统一用 `joinObjectKey(prefix, name)`，保证前缀带且只带一个 `/`。
- 归档 timeline 在内存中缓存 60s（LRU 100 场），避免逐帧重复拉 timeline；命中缓存前仍重新确认该行 `archived` 且未过期，否则直接按不存在处理。删除/取消/到期时主动失效，不能只等 TTL。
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
- 30s 结果缓存沿用；`refresh=1` 仍然强制重扫并回写缓存。新增按 session 的精准失效入口，并在会话删除、归档转 `deleting`、归档到期时调用；否则“删除后立即不可见”最多会延迟 30s。多实例部署下本机缓存允许短暂陈旧，但新请求的 timeline/frame 仍以 DB 状态为准。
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
- 契约类型同时从 `shared/contracts/src/index.ts` 导出。有效空 timeline 与 `null` 必须区分：零帧场显示“该场无录制帧”，不能显示“已清理或不存在”。

### 6.5 错误码与路由

`common/error-code.ts` 新增：

```ts
/** 回放已归档但对象存储暂时不可用（网络/鉴权/5xx）；与“场次不存在”区分。 */
BROWSER_REPLAY_ARCHIVE_UNAVAILABLE: { code: 3061, message: '回放归档暂不可用，请稍后重试' },
```

- 用户端与管理端的 timeline / frames 路由捕获 `BrowserReplayArchiveUnavailableError`，返回 HTTP 503 + 上述错误信封。现有全局 `handleError` 对普通 `BusinessException` 默认返回 HTTP 200，不能只加错误码而漏掉 HTTP 状态映射。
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
- 现有桌面 `BrowserLiveReplay.open()` 和帧加载会把所有异常吞成 `false/null`，管理端播放器也有同样问题；必须保留状态码/类型化错误，不能只加文案。帧 503 不得显示成“该帧数据不可用”。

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
- 先递增 generation、fence 旧写者并置 `status='deleting'`（列表立即不可见），再异步删除对象：
  - 优先读取 `keys.ndjson` 按清单逐个 `DELETE`；`404` 视为已删除（半套上传时清单里的帧可能未真正写入）；缺失时退回 `timeline.ndjson` 枚举 `f<seq>.jpg`；**只有两者都确证 404/NoSuchKey**才视为“未上传任何对象”并删行；超时、403、5xx、解析失败都必须保留 `deleting` 并重试，不能把“读不到”当成“不存在”；
  - 删除前确认旧写者租约已结束；fence 后旧写者不得再发起新 PUT，租约到期后的 stale 重领也不会与未结束请求重叠。删完后再做一次状态/代次确认；
  - 清单对象删完后再删 `manifest.json`、`keys.ndjson`，最后删 DB 行；
  - 删除失败保留 `deleting` 行，按退避重试。
- 对象删完删除 DB 行。
- 若归档到期时本地仍在（例如本地 TTL=0 或本地 TTL 更长）：只删对象与归档行，本地不受影响，列表继续显示本地场次。

### 7.3 会话删除

- 会话删除仍由 `runtimeSessionCleanup` 立即删本地 `runtime/*/<sid>`。
- 归档墓碑与会话逻辑删除在同一事务内更新；若工程上不合并事务，则逻辑删提交后必须在 `finally` 中立即执行归档 fence，不能排在 compaction/message 清理之后（这些前置步骤抛错会阻断现有 hook）。
- `SessionService.onSessionDeleted` 钩子仍调用 `browserReplayLifecycleService.deleteBySession(sessionId)` 作为本地/对象清理触发：
  - 先把该会话所有归档行递增 generation 并置 `deleting`（列表/播放立即不可见）；
  - 异步删对象、删行；失败重试。
- 这样用户删除会话后，不会出现“本地没了但归档还能被管理员翻出来”的隐私缺口。本地清理保持幂等，并作为独立步骤执行，不被其它 DB 清理失败阻断。
- 边路任务提升为主会话会直接逻辑删旧会话，不经过标准 hook；本方案明确按“删除旧会话”处理，不把旧回放迁移到新会话。由 lifecycle 对账覆盖该路径。
- 用户删除 / 账号注销沿用会话删除级联；如果存在不逐会话删除的注销路径，需要额外按 `user_id` 清理归档（实现前确认该路径）。
- 如果合规要求“删除会话后仍保留审计副本”，必须单独设计审计保留策略，不能复用本方案的 TTL 归档。

### 7.4 存量与回滚

- 存量本地录制不需要回填 DB：第一次 TTL 到期时由 lifecycle 服务创建归档行并按新逻辑处理；未到期的仍走本地。
- 在本功能上线前已经被 TTL 删除的场次无法恢复。
- 回滚方式：关闭 `browserReplay.archive.enabled` 即可；本地 TTL 回到直接删除；已归档行仍可读到期或会话删除，DB 表与设置行保留不影响旧代码。
- 切换 provider / bucket 不做对象迁移：
  - 旧行固化了 `storage / bucket / object_prefix`，读取和删除仍按旧值；
  - 新归档用新配置；
  - 这里固化的是 provider 类型，不是凭证版本：切换前必须保留旧 provider 的**整组 region/endpoint/AK/SK/bucket 配置**直到旧归档过期；在同一 provider 内换账号/改密钥同样会使旧归档不可读。v1 不做凭证版本管理，运行前需检查该约束。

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
3. **带签名** GET 同一个 key，验证 2xx 且内容为刚写入的 1 字节；否则报“归档凭证无读取权限或对象不可读”，不能只验 PUT 就判定可播放；
4. **不带签名** GET 同一个 key：
   - 期望非 2xx（常见 403 / 404）；
   - 任何 2xx 都视为公开可读，直接报错“归档前缀可匿名读取，请改用私有 bucket 或收紧 bucket policy”；
5. 预签名 DELETE 清理探针；DELETE 失败不影响读写/私有性结论，但需返回清理警告。

这一步同时验证凭证可写、bucket 存在、前缀私有，比只测 PUT 更完整。

实现注意：现有 `StorageProbeHttp` 只声明了 `PUT | DELETE`，需要补 `GET`（`storage-signer.ts` 已支持 GET）；`STORAGE_PROBE_KEY` 固定为 `uploads/.mao-probe`，需要改成可传 `probeKey`（或新增 `testPrivateStorageProbe`），不要影响现有附件探针。签名 GET/DELETE 必须传空 `contentType`，不要复用现有 OBS 探针把空值回退 `text/plain` 的路径；表单 bucket override 要区分 `undefined`（未改）与 `''`（清空并回落 provider bucket），不能被 `mergeWithDefaults` 的跳空逻辑吞掉。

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
| 蓝绿双进程并发 | 仅 active 实例执行清理；DB `claim` 条件更新 + fencing token/generation + 对象 key 幂等；旧写者不得复活已删记录 |
| 归档任务卡在 `archiving` | `claim_expires_at` 超过 30 分钟视为 stale，可被下一轮重新 claim；旧进程恢复后 CAS 失败并停止 |
| 删除与上传并发 | 删除先递增 generation 并隔离写者；旧上传器提交失败后不得再发起 PUT，清理 worker 等旧租约结束后工作，且不把网络错误当无对象 |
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
| 并发与删除（P0） | 删除与 `archiving` 并发、stale 双写者、关闭开关、蓝绿 active 切换；旧 token 不能复活 `deleting`，fence 后不得发起新 PUT，清理等待旧租约结束 |
| 设置 | TTL=0 单 key/batch 保存；`enabled='false'` 原样回存；只配 archive bucket；清空 override；探针签名 GET 成功/无 GetObject 权限/匿名可读 |
| 归档读取边界 | 真实字符串 `sessionId`、错 session、计数落后、有效空 timeline、群聊非 owner 本地目录、缓存命中前行已删除/过期 |
| 删除 worker | 清单 403/5xx/超时不得当 404 删行；旧写者租约未结束不得按无对象删行；SETTINGS/DB 失败 fail-closed |

### 10.2 集成 / 手工验收

1. 在测试环境配置独立私有 bucket，管理后台完成归档存储测试（PUT 成功、签名 GET 成功、匿名 GET 403/404、DELETE 成功）。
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
9. 性能：单场 300MB / 7200 帧归档期间，后端 API p95、内存、事件循环无明显抖动；归档并发不超过设定值。
10. 删除竞态：上传进行中删除会话、删除 worker 与旧上传器交错、stale 重领后旧进程恢复；最终归档与本地均不可访问，对象无残留。
11. 蓝绿/重启：旧实例仍执行时新实例不得清理共享 runtime；启动恢复晚于 drain；归档中关机后可由 stale 租约恢复。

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
- `backend-ts/src/create-app.ts`（构造 archive repo/lifecycle + `ctx.browserReplayLifecycleServiceRef`；会话删除钩子延迟调用；归档墓碑与逻辑删事务/失败对账）
- `backend-ts/src/app-lifecycle.ts` / `app-shutdown.ts`（启动/停止 lifecycle；TTL resolver 去掉回放字段）
- `backend-ts/src/common/error-code.ts`（3061）
- `shared/contracts/src/browser-replay.ts`（storage / archived 可选字段）与 `shared/contracts/src/index.ts`（导出 `BrowserReplayStorage`）

**前端**

- `admin/src/views/settings/integrationFieldCatalog.ts`（浏览器直播分组新增 4 个字段 + TTL 文案）
- `admin/src/views/settings/SystemSettingsView.vue`：四个新 key 加入 `INTEGRATION_KEYS`，否则不会按 switch/select 渲染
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

**粗估**：8–12 人日（后端 5–7、前端 1–2、联调/测试 2–3），不含 LOCAL 上传。评审补充的 fencing、蓝绿门禁、群聊归属与缓存失效会提高一致性成本；主要成本仍在读取兜底、删除一致性与测试，不在“上传文件”本身。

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

**把 TTL 降级为“本地热数据保留期”，归档作为独立的冷存储层：TTL 到期先上传、成功后再删本地；DB 索引负责“本地删了还能找到”，后端代理负责“找到还能安全播放”。** 这个方案不改变直播/录制链路，失败时始终保留本地作为回退源；代价是新增一张索引表、一套带 fencing 的归档状态机和一个对象存储读取兜底。它不提供 TTL 到期前的异地灾备。

## 15. 评审补充记录（2026-11-30）

结论：**需求可行，方案主路线可行；原草案存在必须补齐的一致性、配置与读取边界，不能按原稿直接实施。** 本轮已把修正补入正文，未进入功能开发。评审基线为拉取后的 `main` 最新提交 `fd6887bd`；当前仓库尚无归档实现，这是待开发状态，不构成本方案不可行的理由。V218 无冲突，现有 `system_setting` 列结构、三家 bucket override 签名和 GET 预签名能力均可用。

### 15.1 必须补齐（已补入对应章节）

1. **冷归档不等于灾备（§0/§14）**：TTL 到期前仍只有本地一份，主机故障会丢失近期录制。若产品验收要求“主机故障不丢”，需把结束后延迟归档提前，不能只靠本方案。
2. **归档/删除/stale 回收需要 fencing（§4.1/§5.3/§5.4/§7.2）**：原状态机只有 `status + updated_at`，旧上传器可在会话删除后把 `deleting` 覆盖回 `archived`，stale 双写者也可能交错写同一批 key。已增加 `claim_token / generation / claim_expires_at`、CAS、heartbeat、每批前置校验、短于租约的请求墙钟上限，并让删除 worker 等旧租约结束后再清理。
3. **蓝绿活跃判定不能依赖进程内 busy（§5.2）**：`StreamingWsHandler` 的执行状态是实例内存，两个进程共享 runtime；新实例可能误判旧实例会话空闲。已增加 active 门禁、启动恢复顺序与删除前 fail-closed 复核。依据：`streaming-ws-handler.ts:407-409`、`app-lifecycle.ts:134-149`、`skills/mao-cli/reference/deploy.md:186-190`。
4. **会话删除必须与归档墓碑同事务或立即对账（§5.2/§7.3）**：现有 hook 排在 compaction/message 清理之后，前置步骤失败会阻断；边路提升还会绕过标准 hook。已补充事务/`finally`、幂等本地清理和全量软删会话对账。依据：`session.service.ts:761-807,947-957`。
5. **配置语义与现有设置校验冲突（§2.2/§3/§4.1）**：现有 `*Days` 不允许 0、`*.enabled` 只接受 `true/false`，provider getter 又要求附件 bucket 非空。已改为 TTL 单 key 允许 0、种子使用 `false`、有效 bucket 先 override 再校验，并补 archive 配置组校验。依据：`settings.service.ts:348-377,682-720,974-986`。
6. **共享 client 不能破坏发送快照（§5.5）**：现有下载是 1GB 流式 GET 与 Range/206/416，不是整份 Buffer；现有删除又是 best-effort。已增加流式 GET、typed status/error，并明确两个业务各自适配；连接超时与读取上限属于新增能力，不能假定已经存在。依据：`send-file.service.ts:143-156,324-346,489-497,535-625`。
7. **读取边界与前端错误链（§6.2–§6.6）**：群聊本地回放只扫 owner runtime，会出现归档前后可见性变化；manifest 的 `sessionId` 实际为字符串；30s 列表缓存与 60s timeline 缓存会削弱“立即不可见”；前端会吞掉 503，零帧会被误判为不存在。已补归属统一、字符串等价校验、缓存状态复核/失效、HTTP 503 显式映射和空 timeline 展示。依据：`browser-replay.service.ts:13-17,35-38,82-125`、`browser-replay-catalog.service.ts:129-139`、`BrowserLiveReplay.vue:241-251,449-467`、`BrowserReplayPlayer.vue:139-156,211-223`、`browser-live-recorder.mjs:85-98`。
8. **对象删除不能把“不可读”当“不存在”（§7.2）**：网络/403/5xx/解析失败时必须保留 `deleting` 重试；只有确证 404/NoSuchKey 才能按无对象删行。已补并发隔离与二次确认。
9. **归档成功需要提交校验（§4.3/§5.4）**：manifest 最后上传不是原子提交。已补 generation、帧数/字节数、keys/timeline 哈希、回读校验与 DB CAS；不逐帧 HEAD，控制请求成本。
10. **配置固化与生命周期细节（§4.1/§5.2/§5.4/§7.4）**：provider/bucket 必须在首次 pending 时固化；切换 provider 需保留旧整组凭证；manifest 写失败时 mtime 可能陈旧，取最新文件 mtime；`stop()` 必须异步 drain。
11. **私有性探针必须验证读权限（§8.2）**：PUT 成功不代表 GetObject 可用。已改为 PUT → 签名 GET → 匿名 GET → 签名 DELETE，并补空 bucket override 与空 contentType 注意事项。
12. **管理端注册项遗漏（§11.2）**：四个新 key 还必须加入 `SystemSettingsView.vue` 的 `INTEGRATION_KEYS`；现有浏览器直播分组实际在“平台与运维”。已同步修正位置与清单。

### 15.2 明确保留的后续项

- 实时/近期灾备（结束后提前归档）、帧打包 Range GET、用户级 opt-out、LOCAL 归档、归档统计/告警与手动放弃归档仍按原分期后续评估。
- 当前无账号注销/删除路径；未来增加时必须按所属会话级联，并单独定义群聊中非会话归属者录制的处理规则。
- 本轮仅评审并修订文档，未运行构建/测试，未修改功能代码。



