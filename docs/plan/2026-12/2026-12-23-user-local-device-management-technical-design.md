# 用户端本地设备管理技术方案

- 状态：已落地（2026-12-23）。需求可行，方案主路径可行；本版已按代码核对补齐不完善点（各处标注「**评审补充**」/「**评审修正**」）。
- 日期：2026-12-23
- 关联方案：
  - [../2026-11/2026-11-05-local-task-device-delegation-technical-design.md](../2026-11/2026-11-05-local-task-device-delegation-technical-design.md)（设备身份、创建即绑定、定向委托；当时明确不做设备列表 / 设备选择器）
  - [../2026-11/2026-11-17-remote-create-local-task-in-existing-workspace-technical-design.md](../2026-11/2026-11-17-remote-create-local-task-in-existing-workspace-technical-design.md)（浏览器只能复用已有本地工作区；当时明确不做远程选目录、不做设备选择器）
  - [../2026-11/2026-11-10-admin-online-devices-technical-design.md](../2026-11/2026-11-10-admin-online-devices-technical-design.md)（管理后台在线连接快照；本方案给用户看自己的设备，不改管理端页）
  - [../2026-11/2026-11-09-mao-agent-local-daemon-technical-design.md](../2026-11/2026-11-09-mao-agent-local-daemon-technical-design.md)（`local --serve` 信任根；本方案按需求方定案移除 daemon 侧信任限制）
- 明确不是：[登录会话与设备治理](../../proposals/2026-11/2026-11-20-login-session-device-management.md)（已否决）。本方案不做登录会话登记、JWT 吊销、踢下线、改密联动。

## 评审结论（2026-12-23）

**需求可行。** 用户要看自己有哪些本地执行端、离线后仍能认出、并能在任意客户端选一台在线电脑新建 LOCAL，这些都能建立在已落地的设备身份、WS 注册表、定向委托和本地工作区聚合之上，不需要新执行模式，也不碰已否决的登录会话治理。

**方案主路径可行。** 登记点放在 LOCAL 执行端 WS `auth`、在线态继续现算、默认目录由设备自己创建并上报绝对路径，这三条与现网约束一致：HTTP 登录不带 deviceId，服务端也不知道用户机器的 home。

对照当前 `main` 后，原稿有几处会让功能落空或和现网行为冲突，已在正文修正：

1. 交互式 `mao-agent --local` 在线 ≠ 能替新会话执行工具。只按 `hasDeviceConnection` 允许远程新建，会建出工具无人接手的会话。
2. 去掉 daemon 信任根之后，创建侧必须做工作区白名单；同时 Electron 本机选目录、CLI `--local` 用启动目录这两条既有入口必须豁免，否则本机新建会断。
3. 原稿把「会话沙箱」写成文件读写也不能出 workspace，与现网不符：LOCAL / 云端的 `read_file` 等本来就允许绝对路径直达工作区外。本方案不借这次收紧文件工具。
4. 若干接口、字段宽度、错误信封、`current` 判定、内部建会话入口未写清，已补。

残留风险（接受，不在本期消除）：持有该用户 JWT 的调用方仍可伪造 `source=desktop|cli` 走本机新建豁免，把任意绝对路径写成 LOCAL 工作区。这与今天「本人 JWT 即可创建任意 LOCAL 路径」同一威胁模型；daemon 去掉信任根后，CLI 执行端不再提供第二道机器级目录墙，与 Electron 现状对齐。文件工具绝对路径直达保持现状。

## 0. 决策记录（2026-12-23 与需求方逐条确认；评审修正见标注）

| # | 决策点 | 定稿 |
|---|---|---|
| D1 | 持久设备范围 | 只把桌面客户端和 `mao-agent` 写入用户本地设备清单。同机两端共用 `~/.mao/agent-cli/device.json`，清单里算一台设备 |
| D2 | 其他端 | 浏览器 / 安卓 / 页面嵌入不落库。设置页设备列表附带**当前在线**的这些连接，断开即消失，用来回答「我现在有多少端在线」 |
| D3 | 离线保留 | 本地设备离线后仍留在清单。展示最后在线时间、最后上报的客户端版本 |
| D4 | 移除 | 只允许移除**离线**本地设备。在线设备不提供移除。移除只删清单行，不改已绑定该设备的 LOCAL 会话。该设备下次 WS 连上后重新登记 |
| D5 | 不做 | 不改名、不踢下线、不吊销 JWT、不改管理后台「在线设备」页 |
| D6 | 远程新建 | 任意客户端（桌面 / Web / 安卓）都可选一台**在线**本地设备新建 LOCAL 会话 |
| D7 | 工作区 | 目标设备已有本地工作区时，必须能选已有工作区。没有任何工作区时，使用默认目录。默认目录始终可作为该设备的一个可选项出现 |
| D8 | 默认目录 | 目标设备上的 `~/.mao/workspaces/default`。不存在时由**该设备**自动创建。服务端不在自己磁盘上创建用户机器路径 |
| D9 | 环境快照 | 远程创建时 `platform` / `shell` / `osVersion` / `isGit` 取目标设备，不取发起端 |
| D10 | daemon 信任 | 移除 `mao-agent local --serve` 的信任机制：启动不再要求 `trustedWorkspaces`，也不再把 `--workspace` 当作信任根。交互式 `mao-agent --local` 的首次信任询问保持不变 |
| D11 | 会话边界（**评审修正**） | daemon 去掉的是「机器级信任根」。`shell` 的 cwd、中继终端、文件树代理、`file_fetch` / `delivery_read` 仍限制在**该会话自己的 workspace** 内。`read_file` / `write_file` / `edit_file` / `glob_search` / `grep_search` **保持现口径**：相对路径按 workspace 解析，绝对路径可直达工作区外。本方案不借这次把文件工具收成 workspace 沙箱 |
| D12 | 桌面本机选目录 | Electron 在本机新建 LOCAL 时，仍可用原生对话框挑选任意本机目录。远程选其他设备时不提供远程目录浏览器 |
| D13 | 远程新建资格（**评审补充**） | 「设备在线」只说明有带该 deviceId 的 WS。远程新建还要求**当前执行连接能服务多会话**：Electron，或声明了 `local_multi_session` 的 `local --serve`。仅交互式 `mao-agent --local` 占着执行连接时，设备仍显示在线，但不能作为新建目标 |
| D14 | 创建时在线（**评审补充**） | 远程新建 LOCAL 在 `POST /v1/sessions` 时要求目标设备在线且满足 D13。这是相对 2026-11-17「可先创建、发送时再拦离线」的行为收紧，只作用于本方案的远程新建主会话 |
| D15 | 本机新建豁免（**评审补充**） | `source` 为 `desktop` 或 `cli`，且 `targetDeviceId` 为本机设备时，仍允许任意绝对路径工作区（Electron 选目录 / CLI `--workspace` 或 cwd）。浏览器 / 安卓 / 嵌入不能走这条豁免。HTTP 无法从 JWT 推断本机，新客户端在 `POST /v1/sessions` 上报 `currentDeviceId`；仅当它等于 `targetDeviceId` 时走本机豁免 |
| D16 | 校验落点（**评审补充**） | D13–D15 的硬校验只加在用户 HTTP `POST /v1/sessions`。边路任务、分叉、飞书 / 钉钉 / 微信等内部 `createSession` 不走这道门，继续继承父会话或通道既有口径 |

## 1. 要做 / 不做

### 1.1 要做

1. 本地执行端 WS 鉴权成功后，把该设备 upsert 进用户设备表（名称、平台、版本、默认目录绝对路径、最后在线时间）。
2. 用户设置页新增「设备」：列出本人全部已登记本地设备（含离线）的在线状态和客户端版本；并列出当前在线的其他端。
3. 离线本地设备可从清单移除；在线不可移除。
4. 新建 LOCAL 任务改为先选在线本地设备，再选该设备上的已有工作区或默认目录。发起端不限。
5. 目标设备在连上时确保默认目录存在，并把展开后的绝对路径上报给服务端。
6. 去掉 `local --serve` 的启动信任校验和 daemon 信任根收窄；`shell` / 终端 / 文件树代理仍按会话 workspace 收边界。文件工具绝对路径口径不变。
7. 同步 changelog 碎片、README / 相关产品文档、`skills/mao-cli/`。

### 1.2 不做

- 不把浏览器 / 安卓 / 嵌入登记成持久设备，不给它们做移除。
- 不做设备改名、踢下线、登录会话列表、强制其他端退出。
- 不做远程浏览目标设备文件系统、不在目标设备上新建任意目录（默认目录除外）。
- 不改 LOCAL 会话「创建即绑定、不可改绑」。
- 不改管理后台在线设备页，不给普通用户开放 `/v1/statistics/online-devices`。
- 不改交互式 `mao-agent --local` 的工作区信任询问。
- 不把 LOCAL 文件工具改成「绝对路径也不能出 workspace」。
- 不改执行连接 last-writer-wins，不让附着 CLI 开始处理其他会话的 `tool_execute`。
- 不做存量设备从历史会话批量回填。上线后设备再连一次即登记；从未再连上的旧设备不会凭空出现在清单里。
- 不把用户设备 REST 封装进 `mao` CLI（产品说明要改；CLI 封装列入 `skills/mao-cli`「尚未覆盖」）。

## 2. 现状

| 设施 | 现状 |
|---|---|
| 设备身份 | 仅 Electron / CLI 在 WS `auth` 上报 `{ id, name, platform }` 和 `clientVersion`。浏览器 / 安卓 / 嵌入无设备身份。契约 `WsAuthFrame.device` 注释仍写「CLI 不发送」，与实现不符，落地时一并改正 |
| 服务端登记 | `StreamingWsRegistry` 只记当前在线连接。后端重启即清空。没有用户设备表 |
| 用户可见性 | 只能在 LOCAL 工作区列表、会话横幅上看到**已绑定会话**的设备名和在线态。没建过 LOCAL 会话的机器对用户不可见 |
| 设置页 | 无「设备」入口。侧栏在「个人信息」之后是「服务器 / 桌面」（按端显示） |
| 新建 LOCAL | Electron 选本机目录并绑定本机；选已有跨设备工作区时沿用该工作区绑定设备。浏览器 / 安卓只能复用已有本地工作区，且不能远程选新目录。`POST /v1/sessions` 对 LOCAL **不校验** workspace 是否属于某台设备，也不校验设备在线 |
| 环境快照 | Electron 本机 `getEnvironmentInfo`；浏览器复用已有工作区时沿用代表会话。设备从未建过会话时没有快照来源 |
| `local --serve` | 启动时 `ensureWorkspaceTrusted(trustRoot)`，未信任直接退出。下发 workspace 必须落在 `--workspace`（默认 cwd）内，否则工具 / 文件 / 终端失败 |
| 执行连接 | 同 deviceId last-writer-wins。`hasDeviceConnection` 为真只说明有连接，不说明该连接能处理其他会话 |
| 附着 CLI | `mao-agent --local` 的 `SessionRunner` 按 sessionId 过滤事件，只执行当前附着会话。产品文档已写「交互模式仅接管当前会话，跨会话请用 `local --serve`」。服务端目前无法区分附着 CLI 与 daemon，二者 `clientType` 都是 `cli` |
| 文件工具边界 | CLI `resolvePathLenient`、Electron `resolveWorkspacePath`：相对路径落在 workspace，绝对路径可出 workspace。`shell` workdir、文件树代理、终端 cwd 仍做 containment |
| 错误信封 | 业务失败默认 HTTP 200 + `Result.code != 0`，不是 REST 式 404/409 |

因此：用户看不到自己有哪些本地设备；一台刚登录、还没建过本地任务的电脑无法被选来新建 LOCAL；`local --serve` 若信任根不是默认目录的祖先，远程落到 `~/.mao/workspaces/default` 会失败。若只按「在线」放开远程新建，附着 CLI 占着执行连接时会建出无人执行的会话。

## 3. 数据与登记

### 3.1 表 `user_local_device`

迁移号按落地时 main 最新顺延。本稿撰写时最新为 `V253__memory_capture_rule.sql`，暂记 `V254`。

```sql
CREATE TABLE `user_local_device` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT NOT NULL,
  `device_id` VARCHAR(64) NOT NULL,
  `device_name` VARCHAR(128) NOT NULL,
  `platform` VARCHAR(32) NOT NULL,
  `client_version` VARCHAR(32) NULL,
  `last_client_type` VARCHAR(16) NOT NULL COMMENT 'electron / cli，最后一次登记的执行端类型',
  `default_workspace` VARCHAR(512) NULL COMMENT '该设备上报的默认目录绝对路径',
  `shell_path` VARCHAR(255) NULL,
  `os_version` VARCHAR(255) NULL,
  `last_seen_at` DATETIME NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_device` (`user_id`, `device_id`),
  KEY `idx_user_id` (`user_id`)
) COMMENT='用户本地执行端设备清单（桌面 / mao-agent）';
```

- `(user_id, device_id)` 唯一。同一设备换账号登录会各有一行，互不影响。
- 移除 = `DELETE` 该行，不做软删。下次该设备以同一账号 WS 连上再 `INSERT`。
- 在线态不落库，列表接口用现有 `hasDeviceConnection(userId, deviceId)` 现算。
- **评审修正**：`shell_path` / `os_version` 与 `session` 表同宽 `VARCHAR(255)`，避免设备快照写入会话时被截断口径不一致。`default_workspace` 与 `session.workspace` 同为 `VARCHAR(512)`。
- 用户停用 / 删除账号：本表不做级联清理要求（与多数用户附属表一致）；设备再连时 upsert 仍按 `user_id` 隔离。

领域落点（**评审补充**）：`backend-ts/src/device/`（`device.routes.ts` / `device.service.ts` / `device.repository.ts` / `device.routes.spec.ts`）。路由在 `app-routes.ts` 注册。WS 登记由 `StreamingWsHandler` 在 auth 成功后调用 service，失败只打日志，不阻断连接。

### 3.2 登记时机

HTTP 登录不带 deviceId，不能作为登记点。登记点是 **LOCAL 执行端 WS `auth` 成功且 `parseDevice` 通过**。

执行端在连上前确保默认目录存在：

- 路径：`path.join(os.homedir(), '.mao', 'workspaces', 'default')`，Windows 同样用 `os.homedir()`。
- `mkdir` 递归创建；失败不阻断 WS 连接，但 `defaultWorkspace` 不上报或报空，远程「用默认目录」对该设备不可用，并在设置页标明。
- Electron 在主进程 `device-info-get`（或独立 IPC）里做 mkdir，渲染层把结果放进 auth。`mao-agent` 在 `WsClient` 发 auth 前做同样的事，附着模式与 `local --serve` 都要做：附着 CLI 虽不能当远程新建目标，仍应把默认目录登记上，便于之后改开桌面或 daemon。
- `auth.device` 在现有 `{ id, name, platform }` 上增加可选字段：`defaultWorkspace`（绝对路径）、`shell`、`osVersion`。旧客户端不带这些字段时仍登记设备，只是默认目录和部分环境快照为空。
- **评审补充**：`parseDevice` 继续只校验 `id` / `name` / `platform`。新增字段单独解析：缺省、非字符串、超长、非绝对路径 → 该字段当空，**不得**因此丢弃整段设备身份。`defaultWorkspace` 超过 512、或不是绝对路径，视为未上报。
- **评审补充**：`shell` / `osVersion` 的采集与创建会话时相同：Electron 走现有 `getEnvironmentInfo`（可不带 workspace）；CLI 走 `detectShell()` / `buildOsVersion()`。

服务端 upsert：更新名称 / 平台 / 版本 / 最后客户端类型 / 默认目录 / shell / osVersion / `last_seen_at`。`last_client_type` 取**本次登记连接**的 `electron` 或 `cli`。仅当该设备已经没有任何存活连接时，断开路径再刷一次 `last_seen_at`（同机多窗口关掉其中一个不刷新成「刚离线」）。upsert 失败不影响 WS 在线与工具委托。

浏览器等非执行端连接不写这张表。

`WsDeviceInfo` 继续只保留路由所需的 `{ id, name, platform }`。默认目录等扩展字段不进入注册表索引，只用于落库。

### 3.3 默认目录为何必须由设备上报绝对路径

服务端不知道用户机器的 home，也不能替用户机器 `mkdir`。清单和创建接口只使用设备上报的绝对路径。前端展示可用 `~/.mao/workspaces/default` 作为说明，落库和创建会话用绝对路径。

路径比较（**评审补充**）：服务端只做 trim、去掉末尾分隔符（根路径除外）后的字符串相等，不在服务端 `realpath`（路径在另一台机器上）。不在本期做 Windows 大小写折叠；设备上报什么就存什么，创建时按上报值回传。

## 4. 接口

均需登录，只操作当前用户自己的数据。契约放 `shared/contracts/src/device.ts`，并从 `shared/contracts/src/index.ts` 导出。desktop 汉化表用 `Record<契约联合, 文案>`。`lastClientType`、其他端 `clientType` 用契约联合，禁止前端手写平行联合。

错误一律走现有 `BusinessException` + HTTP 200 业务信封（**评审修正**：不要按 REST 习惯回 404/409）。建议业务码：设备不存在 `DEVICE_NOT_FOUND`（可复用「不存在」类码或新增，落地时取当时未占用号）；在线不可移除、远程新建资格不足用 `PARAM_INVALID` 加明确中文。

### 4.1 `GET /v1/users/me/devices`

可选查询参数 `deviceId`：仅 Electron 传入本机 id，用于计算 `current`。浏览器 / 安卓不传，全部 `current=false`。HTTP 本身没有设备身份，服务端不能猜（**评审补充**）。

```ts
interface MyDevicesVo {
  localDevices: Array<{
    deviceId: string
    deviceName: string
    platform: string
    online: boolean
    lastClientType: 'electron' | 'cli'
    clientVersion: string | null
    defaultWorkspace: string | null
    lastSeenAt: string
    current: boolean          // 查询参数 deviceId 与本行相同
    removable: boolean        // 仅 offline 为 true
    canCreateLocal: boolean   // 在线且当前执行连接满足 D13
    executorClientType: 'electron' | 'cli' | null
  }>
  onlineClients: Array<{
    clientType: 'browser' | 'android' | 'embed'
    clientVersion: string | null
    connectedAt: number
  }>
}
```

- `localDevices`：表内全部行，按在线优先、再按 `lastSeenAt` 倒序。
- `canCreateLocal`（**评审补充**）：`online &&` 当前执行连接是 Electron，或该执行连接声明了 `local_multi_session`。仅附着 CLI 在线时为 false。
- `onlineClients`：`listConnections()` 里 `userId` 等于当前用户、且 `clientType` 为 browser / android / embed 的连接，一条连接一行。不落库。不得把其他用户的连接漏出来。
- 设置页可用该接口同时回答「有哪些本地设备」和「现在还有哪些其他端在线」。

### 4.2 `DELETE /v1/users/me/devices/:deviceId`

- 设备不存在或不属于当前用户 → `DEVICE_NOT_FOUND`（或等价「不存在」业务码），不区分「没有」和「不是你的」。
- 当前在线 → 拒绝，文案「在线设备不能移除，请先退出该设备上的 Mao」。
- 离线 → 删行，返回成功。
- 不修改任何 `session.target_device_id`。

### 4.3 新建 LOCAL 的工作区列表

现有 `GET /v1/sessions/local-workspaces` 仍按工作区聚合，继续给旧前端和「复用已有工作区」用。本方案新增按设备取工作区，避免先选设备再在全量列表里过滤时漏掉「该设备还没有任何工作区」：

`GET /v1/users/me/devices/:deviceId/local-workspaces`

- 设备必须属于当前用户且在清单中。
- 返回该设备已绑定 LOCAL 主会话聚合出的工作区。聚合口径对齐现有 `listLocalWorkspaceSummaries`：`session_type='NORMAL'`、未软删、排除 `embed` / `signal` 来源、归档会话计入；但过滤 `target_device_id = deviceId`，且按 `(workspace)` 聚合时不得把其他设备的同路径会话算进来。
- 额外返回 `defaultWorkspace`。若默认目录尚无会话，列表里仍给出一条「默认目录」可选；若已有会话落在该路径，只保留已有工作区那一条，避免重复。
- `target_device_id` 为空的历史工作区不进入任何设备的列表（路径属于哪台机器无法判定）。这些会话仍可从任务列表打开；要在该目录新建，用 Electron 在对应机器上重新选这个目录。
- 设备离线仍可返回已有工作区（只读展示）；真正创建 LOCAL 时要求 `canCreateLocal`。

响应条目至少包含：`workspace`、`name`、`sessionCount`、`isDefault`、`isGit`（已有工作区沿用代表会话，默认目录为 `false`）。

### 4.4 创建会话

继续走 `POST /v1/sessions`。远程新建 LOCAL 时：

- 必填 `executionMode=LOCAL`、`targetDeviceId`、`workspace`。
- 服务端校验：该 `targetDeviceId` 属于当前用户设备清单，且 `canCreateLocal` 为真；否则拒绝创建。
- `workspace` 必须是该设备已有本地工作区之一，或等于该设备上报的 `defaultWorkspace`。禁止发起端随意填写目标机器上的其他路径。
- `platform` / `shell` / `osVersion` 以设备表快照为准写入会话，忽略发起端自报值；快照为空则会话对应字段为空。`isGit`：已有工作区沿用代表会话，默认目录为 `false`。服务端不能替远程目录做 git 探测。
- **本机新建豁免（D15）**：`source` 为 `desktop` 或 `cli`，且 `targetDeviceId` 等于请求所绑设备时，允许 workspace 为任意非空绝对路径，不要求事先出现在工作区列表，也不要求该设备已出现在清单（兼容刚升级、WS 尚未完成首次登记的窗口）。仍要求 workspace 长度 ≤ 512。浏览器 / 安卓 / 嵌入不得使用该豁免。HTTP 看不到发起端是哪台机器，新桌面 / CLI 创建时上报 `currentDeviceId`；仅当 `currentDeviceId === targetDeviceId` 时走本机豁免。桌面给其他设备新建即使 `source=desktop` 也走远程校验与设备快照。未上报 `currentDeviceId` 时：`cli` 仍视为本机新建；`desktop` 仅在目标设备尚未登记、或 workspace 不在该设备白名单时豁免。
- 无 `targetDeviceId` 的旧客户端 LOCAL 创建：保持今天的惰性认领，不套远程白名单，避免旧包立刻 400。新桌面 dist 与新 CLI 必须带本机 `targetDeviceId`。

创建时设备必须可远程执行，避免建出一台已经离线、或只有附着 CLI 在跑、默认目录也还没创建成功的会话。已有会话在设备离线时仍可先打开，发送继续走现有离线拦截。

边路 / 分叉 / 渠道内部创建不走本节校验（D16）。

## 5. 前端

### 5.1 设置 → 设备

- 路由 `/settings/devices`，设置侧栏紧挨「个人信息」下方增加「设备」。桌面 / Web / 安卓共用。嵌入浮窗不新增设置入口。
- 上块「本地设备」：名称、平台、在线 / 离线、客户端版本、最后在线时间。当前设备加标记。离线行提供「移除」，二次确认。在线行不提供移除。`defaultWorkspace` 为空时标明「默认目录不可用，需升级或检查本机目录权限」。在线但 `canCreateLocal=false` 时标明「当前是交互式 mao-agent，远程新建请打开桌面客户端或运行 `mao-agent local --serve`」。
- 下块「其他在线端」：浏览器 / 安卓 / 页面嵌入，展示类型、版本、连接时长。无移除。全部离线时显示「当前没有其他端在线」。
- 列表进入页拉取；本地设备在线态可复用现有 `device_status` 推送刷新，其他端以重新拉取或短间隔刷新为准（其他端没有 deviceId，现有 `device_status` 覆盖不到）。
- 图标按钮必须带 `aria-label` 或 `title`。

### 5.2 新建 LOCAL

任意客户端进入本地模式后：

1. 先选本地设备。`canCreateLocal=false` 的设备可见但不可选。
2. 再选工作区：该设备已有工作区 + 默认目录（默认目录不可用则不出现该项）。
3. Electron 且所选设备是本机时，额外保留「选择其他目录」。
4. 没有任何 `canCreateLocal` 设备时，本地模式不可用，提示先在电脑上打开桌面客户端或 `mao-agent local --serve`。

浏览器 / 安卓不再要求「必须先有本地工作区才能选本地模式」。只要有可远程执行的在线本地设备，就可以选默认目录新建。

本机 Electron 选新目录的既有路径保持不变。跨设备选已有工作区继续绑定该工作区所属设备，与 2026-12-11 口径一致。

`mao-agent --local` 交互新建仍用 `--workspace` 或 cwd，绑定本机，不走设置页选择器。

任务总览 LOCAL 组「用于新任务」：若该工作区已绑定设备，预填该设备 + 该工作区；未绑定的历史组保持今天的打开 / 认领口径，不在新选择器里假装它属于某台设备。

前端守卫要改的现有拦截（落地时按文件核对，避免只改一处）：`useChat.ts` 浏览器新建 LOCAL 无工作区报错、`ChatInput` 发送 / 切模式、`WorkspaceChip` 无 localWorkspaces 则禁用 LOCAL、`WorkspaceConfigFields` 浏览器禁选目录、`ChatNewTaskConfigBar`、`TaskView` 无工作区回落 CLOUD。

## 6. `mao-agent local --serve` 去掉信任限制

需求方定案：daemon 不做信任限制。落地口径如下。

### 6.1 去掉的

- 启动时不再调用 `ensureWorkspaceTrusted`。未写入 `trustedWorkspaces` 也可以 `local --serve`。
- `--workspace` 不再作为信任根。传入时忽略其「限制可服务目录」语义；启动日志不再打印「信任根」。参数可保留为兼容空操作，避免旧脚本立刻失败。
- daemon 模式下 `LocalExecutor.resolveWorkspace` 不再要求下发路径落在 daemon 启动目录内。
- 终端主机不再用 daemon 信任根过滤 cwd，改为用**该次打开所对应会话的 workspace**。
- `isOutsideTrust` 导致的技能 / MCP 同步静默丢弃，改为按该会话自己的 workspace 处理。

### 6.2 仍保留的

- **会话级边界（评审修正）**：`shell` cwd、文件树代理、`file_fetch` / `delivery_read`、中继终端，仍限制在该会话 workspace 内。文件工具保持绝对路径直达。去掉的是机器级目录白名单。
- 交互式 `mao-agent --local` 仍走现有首次信任询问；附着模式的 `LocalExecutor` 仍以该进程启动工作区为 `resolveWorkspace` 收窄根，行为不变。
- 审批、`--yolo`、默认拒绝清单不变。`--yolo` 文案里「仍不豁免工作区信任」对 daemon 不再适用，改为只提默认拒绝清单。

`LocalExecutor` 被附着 CLI 与 daemon 共用，必须加模式开关（例如 `workspacePolicy: 'trust-root' | 'session'`），禁止改一处把交互式 `--local` 的信任根一起拆掉。

### 6.3 执行器工作区怎么定

daemon 不再持有全局信任根。每次 `tool_execute` / `file_op_request` / `file_fetch` / 终端打开，以服务端下发的会话 `workspace` 为该次请求的工作区根；缺省或非绝对路径则拒绝该次请求。默认目录会话的 workspace 就是设备上报的绝对路径。

daemon 与 Electron 在 auth `capabilities` 中声明 `local_multi_session`（可与现有 `file_op` 并列）。附着 `mao-agent --local` 不声明。旧 daemon 不声明该能力，远程新建资格为 false，与「旧 daemon 仍带信任根、默认目录可能失败」一致，升级后才可远程新建。

## 7. 兼容

| 场景 | 口径 |
|---|---|
| 旧桌面 / 旧 mao-agent 不报 `defaultWorkspace` | 仍登记设备、仍可看在线状态和版本。该设备不能走「默认目录」远程新建，需升级客户端 |
| 旧客户端已有 LOCAL 会话 | 行为不变。设备再连上后进入清单 |
| 用户移除离线设备 | 已绑定会话仍指向该 `deviceId`。设备再上线会重新出现在清单，会话可继续执行 |
| 管理后台在线设备 | 不改 |
| 未升级的 daemon 仍带信任根 | 远程落到默认目录可能失败。产品说明要求升级 mao-agent 后，远程默认目录才可用 |
| 旧 desktop dist + 新后端 | 旧前端仍走 `GET /v1/sessions/local-workspaces` 与本机选目录；后端对无 `targetDeviceId` 的旧创建保持惰性认领。新选择器随 dist 发布 |
| 仅附着 CLI 在线 | 设备出现在清单且显示在线；`canCreateLocal=false` |

发布顺序：先后端（表 + 登记 + 接口），再 desktop/dist（设置页与新建流），再发 mao-agent（上报默认目录 + 声明 `local_multi_session` + 去掉 daemon 信任）。旧 CLI 连上仍能登记基础设备信息。

## 8. 测试要点

1. Electron 或 `mao-agent` 以某账号 WS 连上后，`GET /v1/users/me/devices` 出现该设备；同机两端只一行。
2. 断开后设备仍在列表，状态为离线，版本为最后一次上报值。同机仍留一条连接时，断开另一条不把设备打成离线。
3. 浏览器打开设置页时，其他在线端出现；关掉该浏览器页后消失。浏览器不进 `localDevices`。用户 A 看不到用户 B 的其他端。
4. 在线设备 DELETE 失败；离线 DELETE 成功；再连上后重新出现。错误走业务信封。
5. 移除后，原 LOCAL 会话的 `targetDeviceId` 不变。
6. 浏览器选一台从未建过会话、且执行连接为 Electron 或新版 daemon 的设备，用默认目录能建成 LOCAL；目标机器上目录被创建。
7. 该设备已有工作区时，新建流能列出并选中这些工作区。默认目录已有会话时不出现两条。
8. 设备离线时不能作为新建目标。仅附着 `mao-agent --local` 在线时也不能作为新建目标。
9. 远程创建写入的 platform / shell 来自目标设备，不是浏览器。
10. 新版 `local --serve` 在空 `trustedWorkspaces`、且 cwd 不是默认目录祖先时仍能启动，并能执行默认目录会话的工具。
11. 会话内 `shell` workdir、终端 cwd、文件树代理访问 workspace 之外的路径仍失败。`read_file` 绝对路径出 workspace 的现口径保持不变（回归，防止误收紧）。
12. 交互式 `mao-agent --local` 对未信任目录仍询问；附着模式仍拒绝信任根之外的下发 workspace。
13. Electron 本机选新目录、CLI `--local` 用 cwd 创建 LOCAL 仍然成功。
14. 浏览器伪造任意 workspace 远程创建被拒绝。
15. 边路任务在 LOCAL 主会话上创建不被新的远程白名单误伤。
16. 回归：管理后台在线设备页、浏览器复用已有工作区、跨设备选已有工作区仍绑原设备。
17. 旧客户端不带 `defaultWorkspace` 仍能登记；`parseDevice` 不因扩展字段非法而丢掉设备身份。
18. upsert 失败时 WS 仍能连上并执行已有 LOCAL 会话。

后端测试、desktop / admin 构建按仓库惯例：`cd backend-ts && npm test`；desktop `npm run build`。本方案不改 admin，但回归在线设备页即可。

## 9. 文档

落地时同步：

- `changelog/unreleased/2026-12-23-user-local-device-management.md`
- `skills/mao-cli/reference/desktop.md`（设置 → 设备、任意端选设备新建 LOCAL）
- `skills/mao-cli/reference/electron.md`、`android.md`、`mao-agent.md`（默认目录、daemon 不再要信任根、`--workspace` 不再是信任根）
- `skills/mao-cli/reference/session.md`「未 CLI 封装」补设备工作区接口；`SKILL.md`「尚未覆盖」补用户设备 REST
- 如 README 有本地任务 / 设置页说明，一并改
- 契约注释：`shared/contracts/src/ws.ts` 的 `device` 字段改为 Electron 与 CLI 都发送

不改根 `CHANGELOG.md`，不改月份归档。

## 10. 实现落点（评审补充）

| 层 | 位置 |
|---|---|
| 迁移 | `backend-ts/db/migration/V254__user_local_device.sql`（号以落地时为准） |
| 后端领域 | `backend-ts/src/device/*`；`app-routes.ts` 注册 |
| WS 登记 | `streaming-ws-handler.ts` auth 成功 / 设备完全离线；`parseDevice` 保持三字段硬校验 |
| 创建校验 | `session.routes.ts` 的 `POST /v1/sessions` |
| 工作区聚合 | `session.repository.ts` 现有 LOCAL 聚合旁新增按 `target_device_id` 过滤的查询 |
| 契约 | `shared/contracts/src/device.ts`、`ws.ts` |
| 桌面设置 | `desktop/src/router/index.ts`、`SettingsView.vue`、新视图 `DevicesView.vue` |
| 新建流 | `useChat.ts`、`ChatInput.vue`、`WorkspaceChip.vue`、`WorkspaceConfigFields.vue`、`ChatNewTaskConfigBar.vue`、`TaskView.vue`、`stores/session/list.ts` |
| Electron | `main.cjs` mkdir 默认目录并在 `device-info-get` 带回路径；`useStreamWS.ts` 把扩展字段写入 auth；capabilities 增加 `local_multi_session` |
| mao-agent | `ws-client.ts` 上报扩展字段；daemon 声明 `local_multi_session`；`commands/local.ts` 去掉信任；`executor.ts` / `terminal-host.ts` 按模式收窄 |

## 11. 评审记录（2026-12-23）

对照代码核实了设备身份共用文件、WS `parseDevice`、注册表 `listConnections` / `hasDeviceConnection` / capabilities、`POST /v1/sessions` 无 LOCAL 路径校验、`listLocalWorkspaceSummaries` 聚合口径、daemon 信任根、附着 CLI 按会话过滤、文件工具 `resolvePathLenient`、设置路由与错误信封。结论：需求与方案均可做；上文已把会导致误建会话、误伤本机新建、误收紧文件工具、以及接口口径不清的问题改完。无需要求方再拍板的阻塞项。
