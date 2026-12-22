# 【DB】执行异常 Query inactivity timeout（数据库查询超时）排查报告

> 发现时间：2026-12-22
> 现象载体：后端 `backend-ts`（生产宿主 `test-clickhouse-log`），客户端表现为聊天「执行异常」横幅
> 涉及会话：`#3180`（PTS压测数据集，现场）；日志中另有 12-21 多起飞书会话
> 严重程度：高（任务被误判失败、真断执行）
> 当前状态：根因已定位，**未修复**（本报告仅只读排查，未改代码）；后续复核与优化方案见 [`2026-12-22-query-inactivity-timeout-optimization-proposal.md`](./2026-12-22-query-inactivity-timeout-optimization-proposal.md)

---

## 1. 现象

任务执行中途中断，聊天气泡下方出现红色横幅「执行异常 / Query inactivity timeout」，会话被判 `FAILED`。该文案是 mysql2 驱动的数据库查询超时原文，**与模型（如 deepseek / ds-v4.1-flash）无关**。

## 2. 机制（代码）

- 超时来源：mysql2 单条 SQL 在 `queryTimeout` 内无回包即抛 `PROTOCOL_SEQUENCE_TIMEOUT`，消息文案 `Query inactivity timeout`（`backend-ts/src/db/db.ts` 的 `isConnectionUnusable` 专门识别它）。
- 超时阈值：`queryTimeout` 默认 **30000ms**（`MYSQL_QUERY_TIMEOUT_MS`，`backend-ts/src/config/app-config.ts:197/474`）；取连接 `connectionTimeout` 10000ms（`:201`）；连接池 `maximumPoolSize=20`（`:199`）。
- 触发点：执行过程中存在**同步 await 的写库**（如每步工具活动 `backend-ts/src/session/ws/ws-streaming-event-listener.ts` 的 `activityService.record(...)`、消息保存、todo 更新）。任一条 SQL 超时即抛错，冒到本轮顶层 catch，用原始 `e.message` 发 `error` 帧 → 前端渲染为「执行异常」，会话落 `FAILED`。
- 池满时会先出现 `[db] 连接池已满，请求正在排队等待连接`（`db.ts` 的 `pool.on('enqueue')`），随后排队查询逐个撞上 30s 超时。

## 3. 现场证据（生产只读核对）

### 3.1 应用日志 `/data/mao/backend-ts/logs/backend-ts-9080.log`

- `Query inactivity timeout` 共 **9 条**，集中在 **2026-12-21**（15:27、15:28×2、15:30、16:15、18:04、18:04、19:33），形如 `飞书 Agent 执行失败, sessionId=… Query inactivity timeout`（sessionId 936/4313/423/2921/2431/602/473/2016）。
- `[db] 连接池已满…` 共 **34 次**，跨多日多时段（20:25~22:46、10:05~11:23、14:24~19:06、07:31~11:23）——说明池饱和是常态而非单点。

### 3.2 慢查询日志 `/data/mysql/slow.log`（`long_query_time=1s`，6005 条，2026-12-11~12-22）

- `message` 表体量：**2,163,280 行 / 数据约 9.1GB / 索引 247MB**（`information_schema.tables`）。
- 每日约 **18:33** 出现 `SELECT /*!40001 SQL_NO_CACHE */ * FROM \`message\`;` 全表扫描，每条 **~228–234s**（12-18/19/20/21 各一条）——典型 mysqldump 式全表导出。
- **2026-12-18 12:23** 一次极端堆积：`INSERT INTO message`（session 4452）耗时 **678s**、`SELECT * FROM message WHERE session_id=4452 … ORDER BY created_at` **648s/523s**、`ORDER BY id DESC LIMIT 1` **493s**、`# administrator command: Prepare` **252s**。

## 4. 结论

`Query inactivity timeout` 是**下游症状**：主库 `workbench_mao` 的 `message` 表过大（9GB）+ 每日全表导出 + 个别超大会话的慢读写，把 20 连接池反复占满；排队查询超过 30s 即被驱动判超时，进而中断 Agent 本轮执行。**不是模型超时，也不是某段业务逻辑写错。**

## 5. 修复建议（DB / 容量层，非应用代码）

1. 缩减 `message` 表体量：清理/归档历史大字段（`thinking_content`、`tool_calls`、超长 `content`），或分区、按会话冷热分离。
2. 备份/导出不要在**主库**高峰做全表 `SELECT *`：走从库，或用 `--single-transaction --quick`、流式导出、低峰窗口，避免长事务占连接与 IO。
3. `/api/v1/sessions/:id/trace`（读时聚合 messages/llm_call/activity）被约每 3–4 分钟轮询一次，建议前端缓存/限频，避免放大读压力。
4. 扩容：加大池 + 只读副本分流读；复核 `message(session_id, created_at)`、`(session_id, id)` 等查询路径的索引与执行计划。
5. 观测：对慢查询（<1s 阈值）与「连接池已满」事件上告警，早于用户可见的「执行异常」。

## 6. 相关代码位置

| 角色 | 位置 |
| --- | --- |
| mysql2 超时识别 | `backend-ts/src/db/db.ts`（`isConnectionUnusable` / `PROTOCOL_SEQUENCE_TIMEOUT`） |
| 超时与池配置 | `backend-ts/src/config/app-config.ts:197/199/201/474` |
| 池满告警 | `backend-ts/src/db/db.ts`（`pool.on('enqueue')`） |
| 执行期写库（超时冒泡点示例） | `backend-ts/src/session/ws/ws-streaming-event-listener.ts`（`activityService.record`） |