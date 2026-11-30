# 审查：数据库韧性与管理端会话搜索（最近 3 个 commit）

- 日期：2026-11-30
- 范围（`main`，均已在 `origin/main`）：
  - `1a4a0990` fix(backend): 防止数据库瞬断导致进程退出
  - `ae2e3d9c` perf(session): 管理端会话关键词搜索改为单次窗口扫描 + 结果缓存
  - `762a0311` fix(backend): 数据库连接池加超时与保活，MySQL 重启不再挂死接口
- 方式：读这三个 commit 的 diff，对照当前源码与工作区安装的 mysql2 **3.23.3**（`backend-ts/package.json` 为 `^3.14.3`）。未改产品代码，未做线上复现。
- 结论：三个 commit 的方向都对，但连接池超时在主路径上没有真正把连接从池里拿掉，蓝绿部署在崩溃重启后可能把旧进程当成这次发布。会话搜索的召回改法成立，有三处边界要知道。

changelog 里「超时即销毁连接」「池满不再无限等待」与下面的 ISSUE-1 不符。修完之前，不要把这次提交当成 2026-11-30 MySQL 重启事故的完整修复。

---

## 问题清单

| # | 严重度 | commit | 位置 | 一句话 |
|---|---|---|---|---|
| ISSUE-1 | 高 | `762a0311` | `backend-ts/src/db/db.ts` | SQL 超时只解开调用方，连接继续占池槽；普通查询没有 10 秒取连接超时 |
| ISSUE-2 | 高 | `762a0311` | `backend-ts/src/db/db.ts` `queryAfterSession` | 全文检索超时后把仍在执行的连接还回池，后续请求协议错乱 |
| ISSUE-3 | 中 | `762a0311` | `backend-ts/src/db/db.ts` `transaction` | 提交超时后可能已经提交，调用方却当成失败并重试 |
| ISSUE-4 | 高 | `1a4a0990` | `scripts/lib/blue-green.sh` | 崩溃拉起的旧 unit 会被当成「已在运行」，这次构建的 `dist` 不会被拉起 |
| NOTE-1 | 低 | `ae2e3d9c` | `session.service.ts` | 搜索缓存 60 秒、超 2000 条双倍扫描，再叠 30 秒 SQL 超时 |
| NOTE-2 | 低 | `1a4a0990` | 各定时器 | 进程兜底接住了其余 fire-and-forget，但失败日志不再带业务上下文 |

---

## ISSUE-1（高）SQL 超时不销毁连接，池满后普通查询仍无限排队

**文件**：`backend-ts/src/db/db.ts`

- `query` / `queryOne` / `execute` / `executeText` / `ping`：约 47–50、74–76、88–90、137–138 行，直接 `pool.query` / `pool.execute`，带上 `queryOptions().timeout`。
- `acquireConnection`：157–186 行，10 秒上限只包住 `pool.getConnection()`。调用方只有 `queryAfterSession` 和 `transaction`。
- 建池：226–230 行，`queueLimit: 0`（无限排队），`enableKeepAlive: true`，`keepAliveInitialDelay: 10000`。

**mysql2 3.23.3 的实际行为**（`node_modules/mysql2/lib/commands/query.js`）：

- `_setTimeout()` 只在命令 `start()` 时设一次，到点调用 `_handleTimeoutError()`。
- 超时只 `onResult(err)`，错误文案是 `Query inactivity timeout`（`PROTOCOL_SEQUENCE_TIMEOUT`）。不销毁 socket，不结束命令，不向 MySQL 发 `KILL QUERY`。
- 池在 `lib/base/pool.js` 的 `query()` / `execute()` 里等命令的 `end` 才 `release()`。超时路径不发 `end`，所以连接一直算作借出，直到服务端真正回包，或 TCP 最终判定对端死亡。
- `execute` 同样把 `timeout` 抄进 `Execute` 命令（`Execute.prototype._handleTimeoutError = Query.prototype._handleTimeoutError`），写路径（`insert` / `updateById`）一样。

**后果**：

1. 单次请求大约 30 秒后失败，这一点成立。
2. 这条连接继续占着最多 20 个池槽之一。MySQL 卡住、且 TCP 还活着时，20 次超时就把池占满。
3. 第 21 个普通查询走 `pool.query` 内部排队。`queueLimit: 0`，又没有包上 `acquireConnection()`，于是重新无限等待。这就是本次要修的事故路径。
4. `keepAliveInitialDelay: 10000` 只把第一次探测提前到 10 秒。Node 的 `setKeepAlive(true, initialDelay)` 不改后续探测间隔和次数，Linux 上常见仍是 75 秒一次、9 次。半开连接仍要好几分钟才拆掉。

**单测缺口**：`backend-ts/src/db/db.spec.ts` 只断言 mysql2 options 里带了 `timeout`，用的是假 pool，没有打到真实超时后连接是否还在池里。

**修复方向**：

- 查询超时后对这条连接 `destroy()`，让池立刻丢掉它。关掉客户端 socket 也会让 MySQL 中止服务端语句。
- 取连接超时要包住所有 `pool.query` / `pool.execute`，不能只包显式 `getConnection()`。
- 补一条用真 mysql2（或抽出池的 release/destroy 行为）的测试：超时后该连接不再被下一次查询复用，池槽被释放。

**附带的注释偏差**（低，可随手改）：`createPool` 注释写「常驻 minimumIdle 个、其余空闲连接到期释放」。mysql2 在 `maxIdle < connectionLimit` 时每秒跑一次清理，条件是「空闲数 > maxIdle **或** 队首空闲超过 `idleTimeout`」。后者会把最后几条空闲连接也拆掉，5 分钟无流量后池可以掉到 0。另外 `maximumPoolSize === 1` 时 `maxIdle` 被算成 1，条件 `maxIdle < connectionLimit` 不成立，空闲回收根本不会启动。默认池大小 20，这条只在有人把池改成 1 时出现。

---

## ISSUE-2（高）`queryAfterSession` 超时后把忙连接还回池

**文件**：`backend-ts/src/db/db.ts` 58–71 行。全文检索经 `session.repository.ts` 里的 `runSearchQuery` 调用它（`SET SESSION innodb_ft_user_stopword_table` 之后再查）。

```ts
const conn = await this.acquireConnection();
try {
  await conn.query(this.queryOptions(initSql, initParams));
  const [rows] = await conn.query(this.queryOptions(sql, params));
  return toCamelList<T>(rows as unknown as Record<string, unknown>[]);
} finally {
  conn.release();
}
```

**根因**：超时让 `conn.query` 的 promise 失败，`finally` 立刻 `release()`。此时该命令仍是连接上的当前命令，服务端查询还在跑。池把这条连接交给下一个请求后，协议错乱（包序号错位、或「连接上已有命令」）。

这和 ISSUE-1 的 `pool.query` 不同：池自己的 `query()` 至少会等到 `end` 才归还；这里是提前归还，更危险。

**修复方向**：`query` 因超时或连接级错误失败时 `destroy()`，成功才 `release()`。不要在超时分支调用 `release()`。

---

## ISSUE-3（中）事务提交超时：调用方看到失败，数据可能已经提交

**文件**：`backend-ts/src/db/db.ts` 111–134 行，计时在 189–208 行的 `withTimeout`。

`beginTransaction` / `commit` / `rollback` 不走 mysql2 的 query timeout，这里用 `Promise.race` 自己计时。计时器赢了之后，底层命令仍在连接上跑。

`commit` 超过 30 秒：

1. `withTimeout` 抛 `DbTimeoutError`。
2. `catch` 再对同一条连接发 `rollback`。`ROLLBACK` 撤不回已经成功的 `COMMIT`。
3. 若回滚很快返回（提交其实已经完成，回滚变成下一段空事务），`connectionLost` 仍为 false，连接被 `release()` 回池。
4. 调用方按失败处理。有重试的写路径会再写一次。

只有回滚自己也超时，才会 `destroy()`。挂死的提交大约要再等 30 秒才丢连接。

**修复方向**：`begin` / `commit` / `rollback` 一旦超时，直接 `destroy()` 这条连接，不要在未完成的 `commit` 后面再排队 `rollback` 然后还池。调用方仍然看到失败；连接被销毁后，若提交尚未在服务端完成，事务会随断连回滚。已经完成的提交无法靠回滚撤销，文档或错误信息里应标明「提交结果未知」。

---

## ISSUE-4（高）蓝绿部署会复用崩溃重启中的旧进程

**文件**：`scripts/lib/blue-green.sh`

- 启动参数：197–200 行，`Restart=on-failure`、`RestartSec=3`、`StartLimitIntervalSec=0`、`StartLimitBurst=0`。systemd 里 `StartLimitIntervalSec=0` 表示不限次数，坏构建会每 3 秒重启一次，直到有人 `systemctl stop`。
- 复用：244–266 行。pid 文件里的进程已经不在时，只要 unit 文件还在且状态是 `active` / `activating`，就等新的 `MainPID`（最多约 5 秒）并 `return 0`。
- 停止：129–158 行。`systemctl stop ... || true` 之后立刻删 unit 文件；进程还在就 `kill`，两秒后 `kill -9`；端口仍被占用再 `lsof` + `kill -9`。

`bg_start_port` 只被 `bg_deploy` 用来启动目标端口（约 469、490 行）。

**后果**：

以前 `Restart=no`，进程崩溃后端口是空的，下次部署会按新的 `dist/main.js` 拉起进程。现在：

1. 旧进程崩溃，systemd 在 3 秒后用**当时磁盘上的** `dist/main.js` 再拉起来。
2. 部署先构建新的 `dist`，再调 `bg_start_port`。
3. 目标端口上的 unit 已经是 `active`，函数把旧进程当成「已在运行」直接返回。
4. 健康检查打在这个旧进程上。通过之后流量切过去，部署日志仍是成功。

「当前端口没人听、改在当前端口重新拉起」这条分支（`bg_deploy` 后半段）同样会踩中：崩溃重启的空窗里端口暂时没人听，但 unit 正在 `activating`，复用逻辑会接上旧 unit，而不是停掉它再起一个新的。

停止也不稳：

- `systemctl stop` 失败被吞掉，unit 还活着。随后的 `kill -9` 对 systemd 是异常退出（`SIGKILL` 会触发 `Restart=on-failure`；`SIGTERM` 不会）。旧端口被重新拉起。
- unit 文件在 stop 成功之前就删了。下一轮启动不再认识这个 unit，可能再起一个 unit 抢同一端口。

**修复方向**：

- 部署启动前先 `systemctl stop` 该端口记录的 unit，确认已停止，再 `systemd-run` 新 unit。不要在部署路径上复用已有 unit。
- `systemctl stop` 失败时不要 `kill -9`，也不要先删 unit 文件。停不掉就让部署失败。
- 给启动次数加上限（例如 `StartLimitIntervalSec=60`、`StartLimitBurst=5`），避免坏构建占死端口。进程级兜底需要「挂了能拉起」时，有限重启仍然够用。

---

## NOTE-1（低）管理端关键词搜索：改法成立，三处边界

**文件**：

- `backend-ts/src/session/session.repository.ts` `selectSessionIdsByContentLike`（约 1460–1476 行）
- `backend-ts/src/session/session.service.ts` `resolveAdminKeywordSessions`（667–701 行）
- 常量 `ADMIN_MATCHED_SESSION_LIMIT = 2000`、`ADMIN_KEYWORD_CACHE_TTL_MS = 60_000`、`ADMIN_KEYWORD_CACHE_MAX = 50`（`message-search.ts`）

已核对、不构成功能错误的部分：

- 窗口扫描走 `created_at` 条件，和 `idx_message_created_stats (created_at, ...)` 一致。`LIKE '%关键词%'` 仍要回表读正文，这是 commit 说明里 1.6 秒量级的来源。
- `SELECT DISTINCT session_id ... LIMIT 2000`：返回行数达到 2000（含恰好 2000）就整段丢弃，退回原来的逐会话 `EXISTS`。不会把截断后的 id 列表当成全量结果。
- 命中 id 用占位符回填，标题 / 摘要的 `LIKE` 与消息命中是 `OR`。缓存键含搜索范围、时间窗、原始关键词。`SessionService` 在 `create-app.ts` 里只构造一次，翻页能命中缓存。
- 7 天窗口的活跃会话量在几百，常用词仍走快路径。

需要知道的边界：

1. **缓存 60 秒不刷新。** 这段时间内新写入的消息，管理端同条件搜索看不到。`skills/mao-cli/reference/admin-session.md` 还没有写这个延迟。
2. **超过 2000 个命中会话时，同一次请求先扫一遍消息，再跑原来的慢 `EXISTS`。** 7 天窗口很难到这个上限。`range=ALL` 或更长窗口里的高频词会走到这里，等于多付一轮扫描。再叠 ISSUE-1 的 30 秒 SQL 超时，全时段搜索会从「很慢」变成「约 30 秒后报错」，并且那条连接按 ISSUE-1 继续占池槽。
3. **同关键词的第一次并发搜索没有合并。** 会同时打出多趟 1 秒级扫描。量不大。

`session.repository.ts` `selectPage`（约 647–649 行）的注释仍写「管理端关键词搜索两条都要扫窗口内消息」。现在 count 和列表只查会话表，注释过时。

---

## NOTE-2（低）进程兜底接住了其余定时器，日志变笼统

**文件**：`backend-ts/src/common/process-safety-net.ts`，由 `main.ts` 在 `installStructuredConsole()` 之后安装。

这次补了 `catch` 的只有三处：定时任务扫描（`scheduled-task.service.ts`）、OpenAPI 调用日志清理、信号哨兵检查记录清理。`unhandledRejection` 只记日志、不退出，能挡住 2026-11-30 那种「定时任务 rejection 杀进程」。`uncaughtException` 记录后约 100ms 以退出码 1 结束，交给 systemd，符合 Node 对同步异常的要求。

其余 `setInterval` 里仍是 `void this.tick()` 这种 fire-and-forget（飞书 / 钉钉 / 微信对账、收件箱清理、ECP 续期等）。现在它们不会把进程打死，失败只出现在 `[process] Unhandled promise rejection`，没有各自的业务日志。连接 `error` 监听挂在全文停用词表初始化旁边（`db.ts` 建池处），库名非空时会装上，生产路径没问题。

这是兜底策略的代价，不是必须马上改的缺陷。若要补，优先给仍在跑库的定时器各自加 `catch`，让日志里能看出是哪一轮任务失败。

---

## 建议的修复顺序

1. ISSUE-1 与 ISSUE-2 一起改：超时即 `destroy()`，所有取连接都有上限，并补真实超时测试。同时改 changelog 里「超时即销毁连接 / 池满 10 秒失败」的说法，与代码一致。
2. ISSUE-3：事务控制超时后销毁连接，不再还池。
3. ISSUE-4：部署前先停旧 unit；`systemctl stop` 失败则部署失败；给 `Restart=` 加上限。
4. NOTE-1：在 `admin-session.md` 补 60 秒可见延迟；`selectPage` 注释改成只查会话表。全时段搜索是否要单独加长超时，等 ISSUE-1 的销毁语义定了再定。

---

## 修复状态（2026-11-30，未提交）

- ISSUE-1 / ISSUE-2：已修。`Db` 的所有 SQL 改为「带上限地 `getConnection()`，在这条连接上执行」，成功和普通 SQL 错误时 `release()`；query timeout（`PROTOCOL_SEQUENCE_TIMEOUT`）、`DbTimeoutError`、fatal 错误和只读错误时 `destroy()`。不再走 `pool.query` / `pool.execute`。`db.spec.ts` 补了假连接用例，另加一条用真 mysql2 跑的用例（设置 `DB_TIMEOUT_TEST_MYSQL_URL` 时运行；池大小为 1，`SLEEP(3)` 超时后下一条查询必须在 1.5 秒内拿到新连接）。旧代码跑这条用例要等约 2990ms，失败；新代码通过。
- ISSUE-3：已修。begin / commit / rollback 或事务内任一语句超时、断连后，连接标记为失效：不再排 `ROLLBACK`，直接 `destroy()`，同一事务里的后续语句直接拒绝。提交失败且连接失效时，抛出「提交结果未知（可能已提交）」。
- ISSUE-4：已修。`bg_start_port` 不再复用端口上的旧实例，先 `bg_stop_port` 再起；`bg_stop_port` 在 `systemctl stop` 失败、unit 仍在运行或端口仍被监听时返回 1，stop 成功之后才删 unit 文件；属于 `mao-backend-<port>-*` unit 的进程只用 `systemctl stop`，不 `kill -9`。`bg_deploy` 遇到启动、停止失败时写入 `failed` 并退出。启动次数上限改为 `StartLimitIntervalSec=60`、`StartLimitBurst=5`。端口占用检测改为只看 LISTEN，避免把连到该端口的客户端（如 nginx）当成占用方。
- NOTE-1：`admin-session.md` 补了 60 秒缓存与超过 2000 个命中会话时的说明，`selectPage` 注释已改。双倍扫描和并发首搜不合并维持现状。
- NOTE-2：维持现状。
- `createPool` 里关于空闲回收和 keepalive 的注释已按实际行为改正；changelog 碎片（`db-pool-resilience`、`backend-crash-guard`）与 `deploy.md` 已同步。
