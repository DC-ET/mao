# message_file_change 查询优化技术方案

> 日期：2026-12-23  
> 背景：2026-12-23 11:00 左右，`SELECT * FROM message_file_change WHERE session_id=4223 AND message_id IN (...)` 耗时 1.11s，是 `long_query_time=0.5s` 下唯一一条应用侧慢查询（已忽略临时排查 SQL）。  
> 一句话结论：长会话首屏只返回文件变更**摘要**，点击某条变更时再按 id **按需拉取完整 diff**；不改表结构、不改写路径。  
> 评审（2026-12-23）：需求与方案可行。本版按评审补齐：全部历史消息调用点（不止两个）、变更所属 `sessionId` 的透传（Fork 预览不能用 activeSessionId）、摘要行合并语义与 `contentOmitted` 显式标记、详情接口 ids 上限与前端分批、组件内详情缓存。

## 1. 做什么 / 不做什么

### 1.1 做什么

1. **历史消息与分叉预览接口改为摘要模式**：`GET /v1/sessions/:id/messages`、`GET /v1/sessions/:id/fork-preview` 新增可选参数 `fileChangeMode=summary|full`（缺省 `full`）；桌面端**所有历史消息加载入口**统一传 `summary`（调用点清单见 4.2.3），只返回文件变更元数据与 `id`，不返回 `beforeContent` / `afterContent` / `patchContent`。
2. **`FileChangeVO` 增加 `id` 与 `contentOmitted`**：`toFileChangeVO` 透传变更记录 `id`；摘要模式下同时返回 `diffMode`、`patchTruncated`、`diffUnavailableReason` 三个轻量字段，并带 `contentOmitted: true` 作为「内容需按需拉取」的显式信号。
3. **新增按需详情接口**：`GET /v1/sessions/:sessionId/file-changes?ids=...`，按变更记录 id 返回完整 `FileChangeVO[]`（含内容字段），ids 去重后最多 50 个，校验会话归属。
4. **桌面端懒加载**：`FileChangePanel`（新增变更所属 `sessionId` prop）、`useForkPreview` 拿到的摘要项被点击时，先请求详情接口、按原有 SNAPSHOT/PATCH 规则合并，再打开 diff tab；同一路径的多次变更按原始 id 集合、原始顺序合并，合并语义与现状一致；已加载详情在组件内缓存，重复点击不再请求。
5. **测试与验收**：补齐后端路由/仓库/VO 单测与前端面板/预览单测；用 `#4223` 这类长会话验证首屏耗时 < 100ms、载荷 < 1MB，点击单条 diff 单次查询 < 50ms。

### 1.2 不做什么

1. **不改表结构与索引**：`message_file_change` 不加列、不改列类型、不新增索引，不做历史数据清理/归档/回填。
2. **不改写路径**：`FileChangeDiffUtil` 的 SNAPSHOT 512KB 阈值、SNAPSHOT/PATCH 生成策略不动；`message_file_change` 的写入逻辑不动。
3. **不改实时 WS 协议**：`useStreamWS` 推送的消息仍携带完整 diff，实时展示行为不变。
4. **不改鉴权模型**：复用现有 `requireSessionOwner(userId, sessionId)`，不做跨会话查询。
5. **不加服务端缓存**：本期不做 ETag、内存 LRU 或任何服务端详情接口缓存（桌面端组件内对已加载详情做会话级内存缓存，见 4.2.2）。
6. **不切换默认值**：`fileChangeMode` 缺省始终为 `full`，旧客户端、旧缓存脚本不传参数时行为与现在完全一致。
7. **不改其他消费方**：管理端 `compact=true`、分享页、导出继续走现有摘要路径，协议与展示均不变；为此消息摘要使用**新增的独立投影查询**，不修改它们共用的 `listSummaryByMessageIds` / `getFileChangeSummariesByMessageIds`（见 4.1.2）。
8. **不解决存量体积**：不等于把 2.87GB 表变小，本方案只消除首屏读放大；写路径瘦身与存量治理另立方案评审。
9. **不做 P1/P2**：SNAPSHOT 阈值调整、`edit_file` 默认 PATCH、复合索引评估等，全部留到本方案上线并观察后另行评审（见第 8 节）。

## 2. 现状与根因

### 2.1 触发链路

打开长会话/加载历史消息或分叉预览时：

1. `GET /v1/sessions/:id/messages`（`backend-ts/src/session/session.routes.ts`）或 `GET /v1/sessions/:id/fork-preview`
2. `SessionService.getMessagesByRounds` 取当前页 `visibleMessages`
3. `SessionService.getFileChangesByMessageIds(id, visibleMessages.map(m => m.id!))`
4. `FileChangeRepository.listByMessageIds` 执行：

```sql
SELECT * FROM message_file_change
WHERE session_id = ? AND message_id IN (... ~数千个 id ...)
ORDER BY id ASC
```

5. `toMessageVOList` 将每个文件变更完整内容（`beforeContent` / `afterContent` / `patchContent`）放进会话历史响应返回桌面端。

### 2.2 数据特征

- `message_file_change` 当前约 4.1 万行、**2.87GB**，体积主要来自 `before_content` / `after_content` / `patch_content` 三个 `MEDIUMTEXT`。
- 会话 `#4223`（8000+ 条消息的 SIDE_TASK）有 **1,309 条** `message_file_change`，对应 555 条消息，内容合计 **48.1MB**。
- 大量记录为 `diff_mode=SNAPSHOT`：单条同时保存修改前后的完整文件内容（该会话样本单条约 60KB/份）。`FileChangeDiffUtil` 对前后内容均 ≤512KB 的文件一律生成 SNAPSHOT，同一文件多次编辑会重复保存完整快照。
- 查询索引命中正常（`idx_message_id` / `idx_session_id`），耗时来自**一次读取并返回 48MB 级大字段**，不是索引问题。

### 2.3 已有能力

后端已有只取摘要字段的查询，目前仅用于管理端紧凑模式与分享页：

- `FileChangeRepository.listSummaryByMessageIds(sessionId, messageIds)`：只查 `id, message_id, session_id, file_path, change_type, lines_added, lines_deleted`，不读 MEDIUMTEXT。
- `SessionService.getFileChangeSummariesByMessageIds`：按消息分组返回摘要。
- `FileChangeVO` 当前未暴露变更记录 `id`，历史消息接口无法按需回查完整 diff。

## 3. 验收目标

| 指标 | 现状 | 目标 |
|---|---|---|
| 首屏/翻页读 `message_file_change` 的耗时 | 1.11s（`#4223`） | < 100ms |
| 首屏返回的文件变更载荷 | 48.1MB（`#4223` 全量快照） | < 1MB（仅摘要） |
| 打开单条 diff 的额外读取 | 随首屏一次性读全 | 仅按点击加载，通常 1~数条记录，< 50ms |
| 已有客户端兼容 | - | 缺省 `full`，旧客户端行为不变 |
| 实时 WS 消息 | 携带完整 diff | 不变 |

## 4. 详细设计

### 4.1 后端接口

#### 4.1.1 `FileChangeVO` 增加变更记录标识与内容省略标记

`backend-ts/src/session/session-vo.ts`：

- `FileChangeVO` 增加 `id: number | null` 与 `contentOmitted?: boolean`。
- `toFileChangeVO` 从 `FileChange.id` 透传 `id`（所有模式都带；`full` 模式仍带内容）。
- 摘要接口返回的 `FileChangeVO` 中，`beforeContent` / `afterContent` / `patchContent` 为 `undefined`（JSON 中不出现该 key），并带 `contentOmitted: true`；`diffMode` / `patchTruncated` / `diffUnavailableReason` 作为轻量字段一并返回（由摘要查询补充列，体积很小），供前端判断是否可打开 diff。（实现上可给 `toFileChangeVO` 加可选参数，或新增只供摘要模式使用的 helper，不影响其他调用方。）
- 前端**不做**「`id` 存在且内容字段缺失」的启发式判断，统一以 `contentOmitted === true` 作为「需要懒加载」的显式信号（实时 WS 与 `full` 模式不带该字段，按内容完整处理）。判断内容是否存在时也不能用 falsy：空文件 SNAPSHOT 的 `beforeContent` / `afterContent` 合法值就是空字符串。

#### 4.1.2 历史消息接口支持摘要模式

涉及端点：

- `GET /v1/sessions/:id/messages`
- `GET /v1/sessions/:id/fork-preview`

新增可选查询参数：

```text
fileChangeMode=summary|full   # 缺省 full，保持向后兼容；其他取值返回 PARAM_INVALID
```

- `full`：沿用现有 `getFileChangesByMessageIds`，返回完整 diff。
- `summary`：走**新增的独立摘要投影** `FileChangeRepository.listVoSummaryByMessageIds`，只查 `id, message_id, session_id, file_path, change_type, lines_added, lines_deleted, diff_mode, patch_truncated, diff_unavailable_reason`（不读三个 MEDIUMTEXT），服务层 `getFileChangeVoSummariesByMessageIds` 按消息分组并产出带 `contentOmitted: true` 的 VO。
- 不复用也不修改 `listSummaryByMessageIds` / `getFileChangeSummariesByMessageIds`：它们被管理端 `compact=true` 与分享页共用，改它们会给这两处响应追加字段，违背 §1.2「不改其他消费方协议」。管理端 compact、分享页、导出继续走原查询与原 VO 形状。
- 桌面端所有历史消息加载入口统一传 `fileChangeMode=summary`（清单见 4.2.3）；旧客户端、开放脚本、agent-cli 不传时仍走 `full`。

#### 4.1.3 新增按需读取完整 diff 接口

```http
GET /v1/sessions/:sessionId/file-changes?ids=12,34,56
```

- 注册在 `session.routes.ts`，鉴权与消息接口一致：先 `requireSessionOwner(userId, sessionId)`（`pathId(request, 'sessionId')`）。
- 参数：`ids` 必填，英文逗号分隔的正整数（`Number.isSafeInteger(id) && id > 0`）；去重保序；去重后 1~50 个。空值、含非法 token、超过上限返回 `PARAM_INVALID`。
  - 上限从 100 收紧到 50：单条最坏约 1MB（SNAPSHOT 前后内容各 ≤512KB，PATCH ≤256KB），100 条极端可达约 100MB；前端按 20 个一批请求（见 4.2.2），50 覆盖单个同路径合并组绰绰有余。
- 查询：

```sql
SELECT *
FROM message_file_change
WHERE session_id = ? AND id IN (?, ?, ...)
ORDER BY id ASC
```

- 只返回属于该会话的行；跨会话 / 不存在的 id 静默忽略（结果缺项），空结果返回空数组，不泄露其他会话存在性（不返回可区分的错误）。
- 返回 `FileChangeVO[]`，字段与现有完整 VO 一致（含 `id` 与内容字段，不带 `contentOmitted`）；返回顺序 `id ASC`，前端按组内原始顺序重放合并（见 4.2.2）。

### 4.2 前端改动

#### 4.2.1 类型与数据映射

- `desktop/src/types/chat.ts`：`FileChange` 增加 `id?: number`、`contentOmitted?: boolean`。
- `desktop/src/utils/chatMessage.ts`：`mapMessagesWithFileChanges` 透传 `id` 与 `contentOmitted`（`fc.contentOmitted === true`）；内容字段仍只在 `!= null` 时转字符串，缺失保持 `undefined`，不再假设历史响应一定带内容。该函数分享页也在用，新增字段为纯增量。
- 实时 WS 推送仍携带完整 diff（`useStreamWS` 路径，无 `contentOmitted`），实时消息行为不变。

#### 4.2.2 `FileChangePanel` 懒加载

`desktop/src/components/chat/FileChangePanel.vue` 新增 prop `sessionId?: string`（**变更数据所属会话**，不是 `sessionStore.activeSessionId`；由 ChatRoundList 透传，见 4.2.3）：

- `mergedChanges` 按路径合并时额外收集该组对应的 `changeIds: number[]`，保持 `props.changes` 原始顺序（消息顺序 + 每条消息内 id 升序）。
  - 摘要行（`contentOmitted === true`）**只做统计合并**（`linesAdded` / `linesDeleted` / `type`），**不调用 `mergeDiff`**：摘要行内容字段缺失，直接走 `mergeDiff` 会把 `afterContent` / `patchContent` 覆盖成 `undefined`，也会把不完整的 diff 状态当真。
  - 实时消息、`full` 模式（无 `contentOmitted`）继续沿用现有 `mergeDiff` 逻辑，行为不变。
- 点击 `handleFileClick` 判定顺序：
  1. `contentOmitted !== true`：现有逻辑直接 `openDiffTab`；
  2. `diffMode === 'UNSUPPORTED'`：直接打开（本就无文本内容），不发请求；
  3. `sessionId` 为空或该组没有 `id`：降级为现状（直接打开 / 不请求），不发必然失败的请求；
  4. 其余摘要项：懒加载详情。
- 懒加载：
  - 按 `changeIds` 调 `GET /v1/sessions/:sessionId/file-changes?ids=...`，每批 ≤20 个 id，顺序拼接；
  - 返回后按**组内原始 id 顺序**（不是接口返回顺序）重放 `mergeDiff`，得到与全量模式一致的合并结果再 `openDiffTab`；
  - 成功后写入组件内详情缓存（key = 该组 id 集合），再次点击不再请求；缓存只是当前面板实例内存，会话切换 / 组件卸载即失效，不做跨会话、不做持久化；
  - 加载中该条目显示 loading（防重复点击），失败 `ElMessage` 提示且可重试，不阻塞消息列表。
- 请求竞态：记录点击时的来源 id 集合与自增序号；晚到响应若序号已过期或会话已切换则丢弃，不得覆盖后打开的 tab。

#### 4.2.3 历史消息调用点与 `sessionId` 透传

历史消息加载入口（全部传 `fileChangeMode=summary`，漏一个就仍会触发慢查询）：

| 文件 | 调用 | 说明 |
|---|---|---|
| `desktop/src/composables/useChat.ts` | `fetchMessages` / `loadOlderMessages` / `loadNewerMessages` | 主会话首屏、翻页、定位后加载更新轮次 |
| `desktop/src/composables/useMessageLocate.ts` | `aroundMessageId` 定位页 | 搜索跳转加载的消息窗口 |
| `desktop/src/components/chat/SideChatPanel.vue` | `fetchMessages` / 翻页 / `loadNewer` | 边路真实会话 |
| `desktop/src/components/chat/SubagentChatPanel.vue` | `fetchMessages` | 子会话 |
| `desktop/src/composables/useForkPreview.ts` | `load` / `loadOlder` | Fork 预览（数据属于来源会话） |

建议在 desktop API 层加一个统一封装（如 `fetchSessionMessagePage(sid, params)`，内部固定 `fileChangeMode: 'summary'`），上表全部改走封装，避免新调用点漏传。

`FileChangePanel` 的 `sessionId` 来源：

- `ChatRoundList` 已接收 `sessionId` prop，直接传给 `FileChangePanel`（`MessageBubble` 内的面板在 ChatRoundList 里已被 `hide-file-changes=true` 关闭，不存在第二条路径）；
- `ChatRoundList` 新增可选 `fileChangeSessionId` prop（缺省 = `sessionId`）：`SideChatPanel` 在 Fork 预览态 `session-id` 传的是 `''`（会话尚未创建），此时必须传 `fileChangeSessionId = sourceSessionId`（预览的变更来自来源会话）；否则详情请求会打空会话或打到主会话，返回空数组 / 404；
- `SubagentChatPanel` 传子会话 id（已是 `sid`）；
- `ShareView` 已关闭文件变更面板（`show-file-change-panel=false`），不涉及详情接口；管理端 compact 走原摘要路径，不涉及。

### 4.3 兼容性与回滚

- 新接口为纯新增 GET，无 schema 变更；`id` / `contentOmitted` 为新增字段，旧客户端忽略即可。
- `fileChangeMode` 默认 `full`，旧客户端、agent-cli、开放脚本不受影响。
- 若前端懒加载异常，回滚桌面端为不传 `fileChangeMode`（或传 `full`）即可恢复旧行为；后端保留新接口无副作用。
- 数据表不改动，无需回滚 DDL。

## 5. 测试与验证

### 5.1 后端单测

- `session.routes.spec.ts`：
  - `fileChangeMode=summary` 返回摘要：不含 `beforeContent` / `afterContent` / `patchContent` 三个 key，带 `id`、`contentOmitted: true`、`diffMode` / `patchTruncated` / `diffUnavailableReason`；
  - 缺省与 `fileChangeMode=full` 仍返回完整 diff（兼容性）；非法取值返回 `PARAM_INVALID`；
  - 新详情接口：校验会话归属、空/非法 ids 返回 `PARAM_INVALID`、跨会话或不存在的 id 返回缺项（不报错）、他人会话不可读；
  - ids 去重保序；50/51 上限边界。
- `session.repository.spec.ts`：新增摘要投影 SQL 只选元数据与轻量列（不含三个内容列）；详情查询按 `session_id + id IN` 且 `ORDER BY id ASC`；原 `listSummaryByMessageIds` 未被改动。
- `session-vo.spec.ts`：`toFileChangeVO` 透传 id；空文件 SNAPSHOT（空字符串内容）序列化后保留 `''` 而不是丢字段；摘要 VO 序列化结果不含内容 key 且含 `contentOmitted: true`。

### 5.2 前端单测

- `FileChangePanel`：
  - 点击摘要变更触发详情请求（>20 个 id 时按 20 分批），按组内原始顺序重放 `mergeDiff`，结果与 `full` 模式等价（同路径 SNAPSHOT×N、SNAPSHOT→PATCH、PATCH 混排、UNSUPPORTED 混合各一例）；
  - 摘要行合并后内容仍为 `undefined`（不被写成空值）；`UNSUPPORTED` 不触发详情请求；
  - 二次点击命中组件内缓存不再请求；
  - 加载中 / 失败提示、竞态保护（慢响应不覆盖后一次点击）；
  - 无 `sessionId` 或无 `id` 时降级不请求；
- `useForkPreview` / `chatMessage`：解析摘要 `id` 与 `contentOmitted`；Fork 预览用 `sourceSessionId` 请求详情（`session-id=''` 时不得回退到 `activeSessionId`）；
- 手动回归：实时消息（WS 完整 diff）、历史消息 SNAPSHOT/PATCH/UNSUPPORTED、Fork 预览、边路真实会话、子会话、搜索定位、分享页、管理端 compact/完整模式。

### 5.3 性能验收（生产只读）

1. 对 `#4223` 类长会话带 `fileChangeMode=summary` 请求 `/v1/sessions/:id/messages`，记录响应大小、耗时与 slow.log，并用 EXPLAIN 确认仍走现有索引；
2. 期望 `message_file_change` 列表查询不再超过 500ms，首屏 payload 从 48MB 降到元数据级别；
3. 点击单个文件变更加载详情，期望单次查询 < 50ms；
4. 持续观察 1~2 天 slow.log 中 `message_file_change` 慢查询模板是否消失。

## 6. 实施顺序与工作量预估

| 阶段 | 内容 | 预估 |
|---|---|---|
| 1 | `FileChangeVO` 补 `id` / `contentOmitted`；新增摘要投影（补 `diffMode/patchTruncated/diffUnavailableReason`）；历史/fork 接口支持 `fileChangeMode` | 0.5 天 |
| 2 | 新增 file-changes 详情接口 + 鉴权/上限/单测 | 0.5 天 |
| 3 | 桌面端类型/映射/`FileChangePanel` 懒加载 + 全部调用点切 summary 与 `sessionId` 透传 + 单测 | 1.5 天 |
| 4 | 联调、性能验收、灰度验证 | 0.5 天 |

## 7. 风险与注意事项

- **点击首帧延迟**：懒加载会引入一次网络请求，需要 loading 与失败重试，避免用户误以为无 diff。
- **同路径合并语义**：`FileChangePanel` 当前会把同一轮同路径的多次变更合并展示，懒加载必须按原始变更 id 集合、原始顺序重放合并，不能只取最新一条，否则会丢失早期修改的统计/内容语义；摘要行本身不能先走 `mergeDiff`（会覆盖内容为 `undefined`），见 4.2.2。
- **变更所属 `sessionId`**：`FileChangePanel` 目前只能从 `sessionStore.activeSessionId` 取会话；Fork 预览时真实会话尚未创建（`ChatRoundList` 的 `session-id=''`），用 `activeSessionId` 会打错会话、拿到空数组。必须显式传 `fileChangeSessionId`（预览传 `sourceSessionId`），见 4.2.3。
- **详情响应体上限**：单条记录最坏约 1MB（SNAPSHOT 前后内容各 ≤512KB / PATCH ≤256KB），接口 `ids` 上限 50、前端每批 20，正常同路径组只有 1~3 条。
- **没有 `sessionId` 的消费方**：分享页已关闭文件变更面板、不涉及；其他场景若 `sessionId` 为空或没有 `id`，降级为现状直接打开，不发必然失败的请求、不弹错误。
- **摘要投影独立**：不能直接给 `listSummaryByMessageIds` 增列，否则管理端 compact / 分享页的响应字段会变化（违背 §1.2 第 7 条）。
- **旧客户端缓存**：默认 `full` 保证缓存中的旧前端仍能解析响应；默认值是否切换留待后续评估，本方案不做。
- **P0 不解决历史表物理体积**：`message_file_change` 已存在的 2.8GB 大字段不会自动变小；本方案只消除读放大。

## 8. 后续事项（不在本方案范围，另行评审）

以下内容本次明确不做，记录备查：

- **P1 写路径瘦身**：`FileChangeDiffUtil.buildDiff` 对前后内容均 ≤512KB 的文件生成 SNAPSHOT，保存完整前后文件。可选方向：降低 SNAPSHOT 阈值（如 512KB → 64KB，超过走 PATCH）、`edit_file` 默认 PATCH / `write_file` 可控大小内 SNAPSHOT、或对超大会话历史 `before_content/after_content` 做归档清理。SNAPSHOT 改 PATCH 会改变 Markdown 全文件预览与行号体验，须产品确认后单独评审。
- **P2 索引/查询策略**：若摘要查询仍出现慢点，再评估 `(session_id, message_id)` 复合索引或按页批量查询策略。
- **详情接口缓存**：如点击量放大，再评估 ETag 或内存 LRU。

