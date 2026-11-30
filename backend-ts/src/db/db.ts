import mysql from 'mysql2/promise';
import type { QueryOptions } from 'mysql2/promise';
import { loadConfig, parseJdbcUrl, type AppConfig } from '../config/app-config.js';
import { toCamel, toCamelList, toSnakeRow } from '../common/case.js';

let fulltextStopwordTable: string | null = null;

/** 数据库等待超时（取连接 / SQL 执行 / 事务控制），0 表示不限制。 */
export interface DbTimeouts {
  /** 从连接池获取连接的最长等待（ms）：池被占满时快速失败，而不是让请求无限排队。 */
  acquireTimeoutMs: number;
  /** 单条 SQL 的空闲超时（ms）：DB 不响应时中断并销毁该连接（mysql2 语义）。 */
  queryTimeoutMs: number;
}

/**
 * 从配置推导 DB 超时：
 * - 取连接超时复用 `hikari.connection-timeout`（Hikari 语义就是等连接的上限）；
 * - 单条 SQL 超时走 `spring.datasource.query-timeout`。
 */
export function dbTimeoutsFromConfig(cfg: AppConfig): DbTimeouts {
  return {
    acquireTimeoutMs: cfg.spring.datasource.hikari.connectionTimeout,
    queryTimeoutMs: cfg.spring.datasource.queryTimeout,
  };
}

/** DB 等待超时：让调用方在 MySQL 失联时快速失败，而不是挂到进程重启。 */
export class DbTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbTimeoutError';
  }
}

/** 当前连接池对应的空停用词表（`库名/message_ft_stopword`）。未建池时为 null。 */
export function fulltextStopwordTableName(): string | null {
  return fulltextStopwordTable;
}

export class Db {
  constructor(
    private readonly pool: mysql.Pool,
    private readonly timeouts: DbTimeouts = { acquireTimeoutMs: 0, queryTimeoutMs: 0 },
  ) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.pool.query(this.queryOptions(sql, params));
    return toCamelList<T>(rows as unknown as Record<string, unknown>[]);
  }

  async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  /** 同一条连接上先执行会话设置，再跑查询。全文检索要用它把停用词表设空。 */
  async queryAfterSession<T>(
    initSql: string,
    initParams: unknown[],
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const conn = await this.acquireConnection();
    try {
      await conn.query(this.queryOptions(initSql, initParams));
      const [rows] = await conn.query(this.queryOptions(sql, params));
      return toCamelList<T>(rows as unknown as Record<string, unknown>[]);
    } finally {
      conn.release();
    }
  }

  async execute(sql: string, params: unknown[] = []): Promise<mysql.ResultSetHeader> {
    const [result] = await this.pool.execute(this.queryOptions(sql, params) as never);
    return result as mysql.ResultSetHeader;
  }

  /**
   * 文本协议执行写语句（客户端转义 + `pool.query`）。
   *
   * 给「WHERE 里对 DATETIME 列做等值比较」的 UPDATE / DELETE 用：MySQL 8.0.22 的
   * 预处理语句在这种形态下一旦命中行就报
   * `Incorrect datetime value: '' for column '<col>' at row 1`（SELECT / INSERT /
   * 非等值比较不受影响；同样的 SQL 走文本协议正常）。2026-11-30 定时任务启动补偿
   * 报错即此缺陷，详见 scheduled-task.store.ts 的 casNextFire / deleteUnstartedRun。
   */
  async executeText(sql: string, params: unknown[] = []): Promise<mysql.ResultSetHeader> {
    const [result] = await this.pool.query(this.queryOptions(sql, params));
    return result as mysql.ResultSetHeader;
  }

  async insert(table: string, data: object): Promise<number> {
    const row = toSnakeRow(data as Record<string, unknown>);
    const keys = Object.keys(row);
    const sql = `INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    const result = await this.execute(sql, Object.values(row));
    return Number(result.insertId);
  }

  async updateById(table: string, id: number, data: object): Promise<void> {
    const row = toSnakeRow(data as Record<string, unknown>);
    const keys = Object.keys(row);
    if (keys.length === 0) {
      return;
    }
    const sql = `UPDATE \`${table}\` SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE id = ?`;
    await this.execute(sql, [...Object.values(row), id]);
  }

  async transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const conn = await this.acquireConnection();
    const tx = new Db(conn as unknown as mysql.Pool, this.timeouts);
    let connectionLost = false;
    try {
      await this.withTimeout(conn.beginTransaction(), '开启事务');
      const result = await fn(tx);
      await this.withTimeout(conn.commit(), '提交事务');
      return result;
    } catch (e) {
      try {
        await this.withTimeout(conn.rollback(), '回滚事务');
      } catch {
        // 回滚也失败/超时：连接状态未知，丢弃而不是还池
        connectionLost = true;
      }
      throw e;
    } finally {
      if (connectionLost) {
        conn.destroy();
      } else {
        conn.release();
      }
    }
  }

  async ping(): Promise<void> {
    await this.pool.query(this.queryOptions('SELECT 1', []));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private queryOptions(sql: string, params: unknown[]): QueryOptions {
    const options: QueryOptions = { sql, values: params };
    if (this.timeouts.queryTimeoutMs > 0) {
      options.timeout = this.timeouts.queryTimeoutMs;
    }
    return options;
  }

  /**
   * 取连接并带上限：mysql2 的 `waitForConnections + queueLimit=0` 是无限排队，
   * 池被慢查询占满时会把所有请求挂死（2026-11-30 事故）。超时后再拿到的连接要还池，避免泄漏。
   */
  private acquireConnection(): Promise<mysql.PoolConnection> {
    const pending = this.pool.getConnection();
    const ms = this.timeouts.acquireTimeoutMs;
    if (ms <= 0) {
      return pending;
    }
    return new Promise<mysql.PoolConnection>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void pending.then((conn) => conn.release()).catch(() => undefined);
        reject(new DbTimeoutError(`获取数据库连接超时（${ms}ms），连接池可能已被慢查询占满`));
      }, ms);
      timer.unref?.();
      void pending.then(
        (conn) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(conn);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /** 事务控制命令（begin/commit/rollback）不支持 mysql2 的 query timeout，这里自己兜。 */
  private async withTimeout<T>(operation: Promise<T>, action: string): Promise<T> {
    const ms = this.timeouts.queryTimeoutMs;
    if (ms <= 0) {
      return operation;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DbTimeoutError(`数据库${action}超时（${ms}ms）`)), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
  }
}

export function createPool(cfg: AppConfig = loadConfig()): mysql.Pool {
  const jdbc = parseJdbcUrl(cfg.spring.datasource.url);
  const safeDb = jdbc.database.replace(/[^A-Za-z0-9_]/g, '');
  fulltextStopwordTable = safeDb.length > 0 ? `${safeDb}/message_ft_stopword` : null;
  const { maximumPoolSize, minimumIdle, connectionTimeout, idleTimeout } = cfg.spring.datasource.hikari;
  // 空闲连接回收：mysql2 只有 maxIdle < connectionLimit 时才启动 idleTimeout 回收，
  // 常驻 minimumIdle 个、其余空闲连接到期释放——顺手清掉 MySQL 重启后残留的死连接。
  const maxIdle = Math.max(1, Math.min(minimumIdle, maximumPoolSize - 1));
  const pool = mysql.createPool({
    host: jdbc.host,
    port: jdbc.port,
    user: cfg.spring.datasource.username,
    password: cfg.spring.datasource.password,
    database: jdbc.database,
    waitForConnections: true,
    connectionLimit: maximumPoolSize,
    maxIdle,
    idleTimeout,
    queueLimit: 0,
    connectTimeout: connectionTimeout,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    dateStrings: true,
    // Keep MySQL JSON columns as strings so parsers match Java/MyBatis.
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: true,
    charset: 'utf8mb4',
    timezone: '+08:00',
  });
  if (fulltextStopwordTable != null) {
    const table = fulltextStopwordTable;
    pool.on('connection', (connection) => {
      // 连接级 error（例如 MySQL 重启导致的 socket 断开）没有监听器时会冒泡成
      // uncaughtException，直接终止整个后端。这里只记录，具体查询由调用方 reject。
      connection.on('error', (error) => {
        console.error('[db] 连接级错误（连接将被回收，进程继续运行）', error);
      });
      connection
        .query('SET SESSION innodb_ft_user_stopword_table = ?', [table])
        .catch((error: unknown) => {
          console.error('[db] 设置全文停用词表失败（保留连接，进程继续运行）', error);
        });
    });
  }
  // 池被占满时请求会排队：10s 节流记一条，便于从日志发现「慢查询堆积 / DB 卡住」。
  let lastQueueWarnAt = 0;
  pool.on('enqueue', () => {
    const now = Date.now();
    if (now - lastQueueWarnAt < 10000) return;
    lastQueueWarnAt = now;
    console.warn('[db] 连接池已满，请求正在排队等待连接（检查慢查询 / DB 连通性）');
  });
  return pool;
}

export function notDeleted(alias?: string): string {
  return alias ? `${alias}.deleted = 0` : 'deleted = 0';
}
