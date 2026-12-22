# 【DB】Query inactivity timeout 性能优化提案

> 编制日期：2026-12-22
> 关联问题：`docs/issues/2026-12-22-query-inactivity-timeout.md`（根因初查报告）
> 状态：**P0 已实施（仅代码，未部署）；P1-2 下线 FULLTEXT 索引已实施（迁移 V249，未部署）**；其余 P1 / P2 待评审
> 实施记录见 §8
> 范围：`backend-ts` 访问 `workbench_mao` 的慢查询、连接池饱和、大表 DDL 风险、表结构与索引、应用层错误处理

---

## 1. 结论摘要

`Query inactivity timeout` 是下游症状：`message` 表的若干业务查询**缺少可用索引或写法触发全表扫描**，长时间占住 20 个连接池的连接；排队超过 30s 即被 mysql2 驱动判超时，冒泡到顶层 catch，整轮任务被判 `FAILED`。

本次复核把原报告的结论修正/细化为三点：

1. **真正的第一慢查询不是备份**，而是 `selectToolMessageByCallId`：11 天 5762 次、累计 26,559s、单次最长 88s、每次扫描约 177 万行（全表），且**每次工具结果落库都会调用**。
2. **12-18 20:23 的 10 分钟级堆积不是普通慢查询**，而是表级元数据锁（MDL）：与 Flyway V241 `ALTER TABLE message ADD INDEX` 在 20:11:35 启动后卡住、20:23:53 整批查询同一秒释放的时间线吻合。
3. **每日全表导出（备份）**已通过停用 `/etc/cron.d/mao-db-backup` 止损；它是周期性 IO 压力，但不是连接池饱和的主因。

预期收益：完成 P0 的 4 项后，`slow.log` 中 >1s 查询次数应下降一个数量级，`[db] 连接池已满` 与 `Query inactivity timeout` 归零；P1 可消除大表 DDL 引起的全站卡死并回收约 11.6GB 空间。

---

## 2. 证据与慢查询画像

### 2.1 慢查询聚合（`/data/mysql/slow.log`，2026-12-11 ~ 12-22，`long_query_time=1s`）

| 次数 | 累计耗时 | 平均 | 最大 | 最大扫描行 | SQL（模板） |
|---|---:|---:|---:|---:|---|
| **5762** | **26,559s** | 4.61s | 88.2s | 1,773,655 | `SELECT * FROM message WHERE session_id=? AND deleted=0 AND role='TOOL' AND tool_call_id=? ORDER BY id ASC LIMIT 1` |
| 6 | 1,352s | 225s | 234s | 1,762,048 | `SELECT /*!40001 SQL_NO_CACHE */ * FROM message`（备份，已停） |
| 47 | 1,242s | 26.4s | 648.8s | 66,854 | `SELECT * FROM message WHERE session_id=? AND deleted=0 ORDER BY created_at ASC, id ASC` |
| 59 | 1,212s | 20.5s | 100.0s | 1,719,933 | `SELECT id FROM message WHERE deleted=0 AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.pendingBindingState'))=? ORDER BY id DESC LIMIT 1` |
| 1 | 679s | — | — | — | `INSERT INTO message`（被 MDL 阻塞，见 §2.3） |
| 1 | 493s | — | — | 1 | `SELECT * FROM message WHERE session_id=4452 AND deleted=0 ORDER BY id DESC LIMIT 1`（同上） |
| 2 | 348s | 174s | 215s | 39 | 带 `LEFT(content,1024)` 的 UNION 预览查询（同上） |
| 26 | 77s | 2.95s | 5.2s | 934,278 | `SELECT * FROM session_activity WHERE session_id=? AND type='progress_note' ORDER BY id DESC LIMIT 200` |
| 11 | 36s | 3.26s | 10.4s | — | `UPDATE session SET runtime_status_json=? WHERE id=?` |
| 2 | 22s | 10.9s | 14.3s | 1,769,524 | `SELECT * FROM message WHERE session_id=? AND deleted=0 AND role='ASSISTANT' AND JSON_CONTAINS(tool_calls, JSON_OBJECT('id',?)) ORDER BY id ASC LIMIT 1` |

另：`[db] 连接池已满，请求正在排队等待连接` 自 2026-12 起共 34 次（多日多时段），与应用日志中 9 条 `Query inactivity timeout`（12-21 15:27~19:33）互为因果。

### 2.2 表与索引现状（生产只读核对）

- `message`：`AUTO_INCREMENT=1773673`，约 177 万行；数据 9.1GB，索引 247MB；**FTS 辅助索引文件合计约 11.6GB**（`fts_*_index_1.ibd` 6.2G + `fts_*_index_6.ibd` 5.4G），比表本身还大。
- `message` 现有索引：`PRIMARY(id)`、`idx_session(session_id)`、`idx_message_source(source_session_id)`、`idx_message_session_deleted_id(session_id, deleted, id)`、`idx_message_created_stats(created_at, deleted, token_count, session_id, model_id)`、`idx_message_session_deleted_role_created(session_id, deleted, role, created_at)`、`FULLTEXT ft_message_content(content) WITH PARSER ngram`。
- `session_activity`：约 93 万行，仅 `PRIMARY(id)` 与 `idx_session_created(session_id, created_at)`。
- `EXPLAIN` 实测（`selectToolMessageByCallId` 形状）：`type=index, key=PRIMARY, rows=1400, filtered=0.00` —— 优化器为满足 `ORDER BY id ASC LIMIT 1` 选择倒序扫主键，命中不到就扫完 177 万行。

### 2.3 12-18 20:12~20:23 堆积时间线（推断：大表 DDL 阻塞）

| 时间（CST） | 事件 |
|---|---|
| 20:11:34 | 新后端进程启动，20:11:35 日志 `Flyway migrated V240__session_automation_lookup_indexes.sql` |
| 20:11:35 起 | 该进程无后续日志（V241 未出现 `Flyway migrated`）；V241 即 `ALTER TABLE message ADD INDEX idx_message_session_deleted_role_created ... ALGORITHM=INPLACE, LOCK=NONE` |
| 20:12:34 | 会话 4452 的 `INSERT INTO message` 开始等待（最终 678s，结束于 20:23:53） |
| 20:13:04 ~ 20:20:17 | 多条 `message` 查询（648s/523s/493s/215s/133s/252s `Prepare`）相继等待 |
| **20:23:53** | 以上 7 条查询**同一秒全部结束**（`Lock_time≈0`，典型 MDL 等待特征），用户此时向会话 4452 发「死了？」 |
| 20:25:23 | 后端重新启动，20:25:55 日志 `Flyway migrated V241` |

说明：V241 在 20:11 那次启动里已被执行但卡住、20:25 重试成功；binlog 与 error.log 已滚动，无法取得当时 `SHOW PROCESSLIST`，故 DDL 阻塞为**基于时间线的高置信推断**。结论：`message` 这类大表（且有 FULLTEXT 索引）上的 `ADD INDEX` 实际可能长时间阻塞读写，与迁移注释「在线 DDL 不阻塞读写」不符。

---

## 3. 优化项清单

### P0-1 修复 `selectToolMessageByCallId` 全表扫描（最高优先）

- **位置**：`backend-ts/src/session/session.repository.ts:1367`；调用链 `harness/core/harness-service.ts:389` → `session/session.service.ts:1719 upsertToolResult()` → 本查询。**每个工具结果落库都会触发一次**。
- **问题**：筛选条件 `tool_call_id` 无索引，叠加 `ORDER BY id ASC LIMIT 1` 导致优化器走主键全表扫描。
- **方案**（两步，先改 SQL 再加索引）：
  1. 去掉 `ORDER BY id ASC`（只保留 `LIMIT 1`），让 MySQL 走已有的 `idx_message_session_deleted_role_created`，扫描范围先收敛到「该会话的 TOOL 行」（预计从 177 万行降至百行级）。
  2. 低峰窗口新增索引：
     ```sql
     ALTER TABLE `message`
       ADD INDEX `idx_message_session_deleted_role_toolcall`
       (`session_id`, `deleted`, `role`, `tool_call_id`);
     ```
- **预期收益**：日均 500+ 次查询从秒级（最长 88s）降到毫秒级，是连接池压力最大来源。
- **风险 / 前置条件**：`message` 上 DDL 本身有风险（见 §2.3、P1-1），须在低峰执行并监控；建议先在有预演库（slow.log 见过 `workbench_mao_preview`）或先在较小表验证耗时。
- **验证**：`EXPLAIN` 走新索引、`rows` 为个位数~百位数；slow.log 中该模板消失；执行期间观察 `slow.log` / `Processlist` / 后端 `[db] 连接池已满`。

### P0-2 修复 `selectAssistantByToolCallId` 全表扫描

- **位置**：`backend-ts/src/session/session.repository.ts:1354`。
- **问题**：`JSON_CONTAINS(tool_calls, JSON_OBJECT('id', ?))` 无法走索引，叠加 `ORDER BY id ASC LIMIT 1` 同样走主键扫描（实测 10.9s/14.3s，扫描 177 万行）。
- **方案**：
  - 去掉 `ORDER BY id`，让 MySQL 使用 `idx_message_session_deleted_role_created`（会话内 ASSISTANT 行）；
  - 或改数据源：`session_activity.detail_json.toolCallId` 反查、或由 `tool_calls` 冗余出可索引列（成本更高，作为次选）。
- **预期收益**：轨迹点开、消息详情下钻等交互不再卡 10s+。
- **风险**：低。

### P0-3 消除对 `message.metadata` 的 JSON 全表扫描

- **位置**：
  - `backend-ts/src/feishu/pending-binding.repository.ts:134`（`findReplayedMessageId`，按 `$.pendingBindingState` 查，无 `session_id` 条件）
  - `backend-ts/src/feishu/inbound-queue.repository.ts:175`、`backend-ts/src/dingtalk/inbound-queue.repository.ts:141`（按 `$.feishuQueueId` 等查）
- **问题**：`JSON_UNQUOTE(JSON_EXTRACT(metadata, ...)) = ?` 无法走索引，实测 59 次平均 20.5s、最长 100s、扫描 172 万行。
- **方案**（按优先级）：
  1. 幂等判定改用各自的业务表（`feishu_pending_binding_message.state`、`feishu_inbound_queue.id` 已有状态/主键），不查 `message`；
  2. 或 `findPersistedMessageByQueueId` 已有 `session_id` 等值条件，先按会话收敛（依赖 P0-1 的索引思路也可）；
  3. 或加生成列 + 索引（如 `pending_binding_state VARCHAR(64) GENERATED ALWAYS AS (metadata->>'$.pendingBindingState') STORED`，再建索引）—— 需另行迁移，成本高于 1/2。
- **预期收益**：~1200s/11 天的数据库时间，且避免飞书/钉钉入站恢复链路在高并发时雪崩。

### P0-4 补 `session_activity` 查询索引

- **位置**：`backend-ts/src/session/activity.repository.ts` 的 `selectBySessionAndType` / `selectBySessionAndTypeBeforeId`。
- **问题**：`WHERE session_id=? AND type='progress_note' ORDER BY id DESC LIMIT 200` 仅有 `(session_id, created_at)` 索引，`type` 不能过滤/排序，实测 26 次平均 2.95s、扫描 93 万行。
- **方案**：
  ```sql
  ALTER TABLE `session_activity`
    ADD INDEX `idx_session_activity_session_type_id` (`session_id`, `type`, `id`);
  ```
- **预期收益**：progress_note 读取（执行进展 / 抽屉）从秒级到毫秒级。表仅 93 万行，DDL 风险低于 message。
- **风险**：低。

### P1-1 大表 DDL 上线护栏（消除 10 分钟级全站卡死）

- **问题**：`message`（177 万行 / 9GB + 11.6GB FTS）上的 `ALTER TABLE` 通过 Flyway 在 backend 启动时自动执行，20:11 那次导致整个实例卡在迁移 12 分钟、所有 message 查询被 MDL 阻塞，最终触发 `Query inactivity timeout`。
- **方案**：
  1. 迁移评审规则：涉及 `message` / `session_activity` / `llm_call` 等百万行级表的 DDL，必须在低峰窗口**人工执行并监控**，不走启动期 Flyway 自动执行（或仅在确认低峰时执行）；评估前先查 `information_schema.tables` 与当前连接数。
  2. 迁移注释与实际行为对齐：不要默认写了 `ALGORITHM=INPLACE, LOCK=NONE` 就认为不影响读写（本表有 FULLTEXT，实测会阻塞 DML/查询）；必要时使用 `pt-online-schema-change` / `gh-ost` 或在从库/预演库验证耗时。
  3. 启动期迁移增加超时/失败告警（现表现为新进程静默挂住，老进程硬扛），并在蓝绿切换前确认迁移已完成。
- **预期收益**：消除同类全站卡死，避免「一次部署把在途会话全判死」。
- **验证**：模拟大表 DDL 流程（预演库）观察阻塞；上线 checklist 中增加「大表 DDL 确认」项。

### P1-2 评估下线 `message` 的 FULLTEXT 索引（已实施：V249，见 §8）

- **问题**：`ft_message_content (content) WITH PARSER ngram` 的辅助文件约 11.6GB（超过表本身 11G）；全仓库 `backend-ts/src` **没有任何 `MATCH(...) AGAINST(...)` 查询**（`app-config.ts` 的 `SEARCH_FULLTEXT_ENABLED` 开关实际未参与查询，搜索走 `LIKE` + 时间窗）。它给每次 `INSERT/UPDATE content` 带来 ngram 分词与索引维护的写放大，并让 DDL/导出更慢。
- **方案**：
  1. 全仓（含脚本、其他仓库/数据库账号）确认无 `MATCH...AGAINST` 或直接依赖该索引的查询；
  2. 确认后低峰执行 `ALTER TABLE message DROP INDEX ft_message_content;`（不可逆，需先确认）；
  3. 同步清理对应 fts 辅助表空间 / `OPTIMIZE`（视风险评估决定）。
- **预期收益**：回收约 11.6GB；显著降低写入成本；后续给 `message` 加索引更快更安全。
- **风险**：中（若存在外部检索依赖会失效）；需业务确认后执行。

### P1-3 优化 `listBySession` 整会话加载

- **位置**：`backend-ts/src/session/session.repository.ts:1139`，`harness/core/harness-service.ts` 等上下文构建路径。
- **问题**：`SELECT * FROM message WHERE session_id=? AND deleted=0 ORDER BY created_at ASC, id ASC` 全量取 mediumtext 且需要 filesort（现索引 `(session_id, deleted, id)` 不含 `created_at`，含 `created_at` 的索引带 `role` 前置无法用）；大会话（如 `#437`：33,427 条 / content 98MB）耗时长（慢日志 47 次平均 26.4s，最长 648.8s 为 MDL 场景）。
- **方案**：
  1. 增加 `(session_id, deleted, created_at, id)` 索引，避免 filesort；
  2. 上下文构建只取需要的列（去掉 `thinking_content` / 不需要的大字段），或按压缩边界 `context_anchor_msg_id` 分页读取；
  3. 前端/接口只取首屏，不整会话拉全量。
- **预期收益**：大会话打开、续跑、压缩重载耗时明显下降。
- **风险**：低~中（涉及若干调用方口径，需要回归测试）。

### P2-1 应用层韧性：别让一条 SQL 超时判死整轮任务

- **位置**：`backend-ts/src/session/ws/ws-streaming-event-listener.ts`（`onError` 透出原始 `error.message`）、`feishu/agent-inbound-handler.ts:1079-1085`、`dingtalk/agent-inbound-handler.ts:511-515`、`backend-ts/src/db/db.ts`。
- **方案**：
  1. 错误分类：`DbTimeoutError` / `PROTOCOL_SEQUENCE_TIMEOUT` 标记为可重试瞬时错误；对幂等读查询（如 `selectToolMessageByCallId`、`listBySession`）做 1~2 次短退避重试；
  2. 面向用户的文案映射（DB 超时 → 「服务繁忙，本轮执行中断，可直接重试」），原始堆栈仅留日志；
  3. 运行状态写入节流：`onLlmWaiting` 触发的 `UPDATE session runtime_status_json` 按 phase 变化/秒级合并，减少 session 行竞争；
  4. 观测：将 `[db] 连接池已满`、`Query inactivity timeout`、慢查询计数纳入告警，先于用户看到红横幅。
- **预期收益**：即使偶发 DB 抖动也不再整轮失败；问题可提前发现。

---

## 4. 不建议做的事

- **不要调大 `MYSQL_QUERY_TIMEOUT_MS` 掩盖问题**：30s 对正常查询已很宽，慢查询是缺陷本身。
- **不要盲目增大连接池（`maximumPoolSize`）**：会让更多并发慢查询压到主库，放大排队与 IO。
- **不要在未评估的低峰外窗口执行 `message` 上的 DDL**：参考 §2.3。

---

## 5. 执行路线建议

| 阶段 | 内容 | 线上动作 | 前置条件 | 验收指标 |
|---|---|---|---|---|
| 已完成 | 停用每日 mysqldump cron | `/etc/cron.d/mao-db-backup` 注释（已做） | — | 02:30 不再出现全表导出慢查询 |
| 阶段 1（P0） | P0-1 SQL 去 `ORDER BY` + 新索引；P0-2/P0-3/P0-4 | 应用代码 + 迁移（低峰手动执行索引） | 低峰窗口；预演库验证 DDL 耗时 | slow.log 中 `selectToolMessageByCallId` 等模板消失；`连接池已满` 归零；无 `Query inactivity timeout` 7 天 |
| 阶段 2（P1） | 大表 DDL 护栏、评估下 FULLTEXT、`listBySession` 优化 | 迁移 / 索引 / 代码 | 业务确认 FTS 无依赖；迁移流程确认 | 回收约 11.6GB；大会话打开 P95 下降；无因 DDL 的全站卡死 |
| 阶段 3（P2） | 错误分类重试、友好文案、写入节流、告警 | 代码 + 观测配置 | 无 | DB 抖动不再导致整轮 FAILED；告警先于用户可见异常 |

---

## 6. 验证方案

1. **查询级**：对 P0-1~P0-4 的 SQL 执行 `EXPLAIN`，确认走预期索引、`rows`/`filtered` 合理；上线后对比 `slow.log` 中对应模板的条数与总耗时（基线见 §2.1）。
2. **压力级**：上线窗口后连续观察 `backend-ts` 日志中 `[db] 连接池已满` 与 `Query inactivity timeout` 计数为 0（基线：34 次 / 9 次）。
3. **DDL 级**：若需在 `message` 上执行 DDL，先在预演库或低峰单次执行并计时；执行期间监控 `information_schema.processlist`（只读小查询）与后端告警；确认未出现长时间 waiting for table metadata lock。
4. **回归**：后端 `npm run build` + `npm test`（`cd backend-ts`），涉及迁移补充对应测试；若新增 SQL/索引变更，更新对应 repository 测试与迁移文件。

---

## 7. 相关代码与文件索引

| 项 | 位置 |
|---|---|
| 原排查报告 | `docs/issues/2026-12-22-query-inactivity-timeout.md` |
| mysql2 超时/连接池 | `backend-ts/src/db/db.ts`、`backend-ts/src/config/app-config.ts:197/199/201/474` |
| `selectToolMessageByCallId` | `backend-ts/src/session/session.repository.ts:1367` |
| `upsertToolResult` | `backend-ts/src/session/session.service.ts:1719` |
| tool result 落库调用 | `backend-ts/src/harness/core/harness-service.ts:389` |
| `selectAssistantByToolCallId` | `backend-ts/src/session/session.repository.ts:1354` |
| `listBySession` | `backend-ts/src/session/session.repository.ts:1139` |
| pending-binding JSON 查询 | `backend-ts/src/feishu/pending-binding.repository.ts:134` |
| inbound queue JSON 查询 | `backend-ts/src/feishu/inbound-queue.repository.ts:175`、`backend-ts/src/dingtalk/inbound-queue.repository.ts:141` |
| progress_note 查询 | `backend-ts/src/session/activity.repository.ts`（`selectBySessionAndType*`） |
| 运行状态写入 | `backend-ts/src/session/ws/ws-streaming-event-listener.ts`（`persistRuntimeStatus`） |
| 错误透传 | `backend-ts/src/session/ws/ws-streaming-event-listener.ts`（`onError`）、`backend-ts/src/feishu/agent-inbound-handler.ts:1079` |
| V241 迁移（大表 DDL 案例） | `backend-ts/db/migration/V241__message_search_covering_index.sql` |

---

## 8. P0 实施记录（2026-12-22，仅代码、未部署）

| 项 | 落地内容 | 文件 |
|---|---|---|
| P0-1 | `selectToolMessageByCallId` 保持 `ORDER BY id ASC LIMIT 1`，新增索引 `idx_message_session_deleted_role_toolcall (session_id, deleted, role, tool_call_id)`（末尾隐含 PK `id`，索引顺序即 id 序，不再倒序扫 PRIMARY）。迁移注释已写明大表 DDL 须低峰执行 | `backend-ts/src/session/session.repository.ts`、`backend-ts/db/migration/V246__message_toolcall_lookup_index.sql` |
| P0-2 | `selectAssistantByToolCallId` 的 `ORDER BY id ASC` 改为 `ORDER BY created_at ASC, id ASC`：与已有 `idx_message_session_deleted_role_created` 同序，只扫本会话 ASSISTANT 行后提前结束（`JSON_CONTAINS` 无法索引，排序不能迁就 PK 扫描） | `backend-ts/src/session/session.repository.ts` |
| P0-3 | 未采用「message 生成列 / 前缀索引」方案：改为把补投幂等标记记在待绑定行自身 —— 两张 pending 表（体量约 330 行）新增 `replayed_message_id BIGINT NULL`；补投消息落库后由飞书 / 钉钉入站处理器登记消息 id；`findReplayedMessageId` 改按 `state` 唯一索引读取，彻底不再扫 `message.metadata`。`findPersistedMessageByQueueId`（飞书 / 钉钉入站队列）已带 `session_id` 且未见慢日志，本次未改 | `backend-ts/db/migration/V248__pending_binding_replayed_message.sql`、`backend-ts/src/feishu/pending-binding.repository.ts`、`backend-ts/src/dingtalk/pending-binding.repository.ts`、`backend-ts/src/feishu/agent-inbound-handler.ts`、`backend-ts/src/dingtalk/agent-inbound-handler.ts`、`backend-ts/src/app-feishu-handler.ts`、`backend-ts/src/dingtalk/runtime.ts` |
| P0-4 | 新增索引 `idx_session_activity_session_type_id (session_id, type, id)` | `backend-ts/db/migration/V247__session_activity_type_index.sql` |

验证（本地，未部署）：`npm run build` 通过；`npm test` 全量通过（614 个测试文件 / 8392 用例，另有 1 文件 18 用例既有跳过）。新增/调整用例：`session.repository.spec.ts`、`feishu/pending-binding.repository.spec.ts`、`dingtalk/pending-binding.repository.spec.ts`、`feishu/agent-inbound-handler.spec.ts`、`dingtalk/agent-inbound-handler.spec.ts`。

**P1-2 落地（2026-12-22）**：核对后端/前端/脚本无任何 `MATCH(...) AGAINST(...)` 查询、库内无视图/例程/触发器/事件依赖、慢日志无 AGAINST 查询后，新增条件化迁移 `backend-ts/db/migration/V249__drop_message_fulltext_index.sql`（`DROP INDEX ft_message_content`，可重入），回收约 12GB FTS 辅助表并去掉每次写 `content` 的 ngram 分词开销；同步更新 `skills/mao-cli/reference/deploy.md` 与 changelog 碎片。

部署注意（待执行）：V246 在 `message`（177 万行 / 9GB）上 `ADD INDEX`，参照 §2.3 P1-1 先规划低峰窗口并监控；V249 在 `message` 上 `DROP INDEX`（短暂排他 MDL + 删除约 12GB FTS 辅助表文件），同样低峰执行；V247 / V248 为小表 DDL，无风险；V251 在 `message` 上 `ADD INDEX`（会话排序索引，与原 V250 冲突已顺延为 V251），同样低峰执行。部署后按 §6 复验 EXPLAIN 与 `slow.log` / 连接池告警。

---

## 9. P1 实施记录（2026-12-22，仅代码、未部署）

- **尾清理局部化**：`MessageRepository.selectRecentMessagesForTailCleanup(sessionId, limit)`（按 `session_id, deleted, id` 倒序取最近 200 条轻列），`cleanupIncompleteTail` 不再 `listBySession` 全量加载；`CleanupIncompleteTailList` 参数收窄为轻列。
- **V251 会话排序索引**：`V251__message_session_created_index.sql` 条件化新增 `idx_message_session_deleted_created_id (session_id, deleted, created_at, id)`（V250 已被 TTS 语音迁移占用）；已同步 `/data/ops/mao-db-migrate/apply-p0-ddl.sh` 与定时任务 254（检查项含 `message.idx_message_session_deleted_created_id=1`）。
- **run 轨迹有界化**：`RunTraceService.buildTrace` 仅查本页锚点相邻边界（`selectFirstUserStamp` / `selectNextUserStamp`）、本页时间窗活动（`SessionActivityRepository.selectBySessionWindow`）与首条用户消息前未归属活动；本页声明的 tool_call_id 在时间窗外精确补查（`selectBySessionAndToolCallIds`），跨页守卫只查候选未匹配 id（`selectDeclaredToolCallIds`，`JSON_TABLE` 库内过滤）；`selectBySessionAll` 已移除。
- **fork / promote 批量复制**：`forkParentMessages`、`promoteSideTaskToMainSession` 消息改为服务端 `INSERT ... SELECT` + 旧/新 id 顺序映射，`message_file_change` 改为 `Db.insertMany` 分块多行写入；保持事务、软删与压缩边界重映射语义。
