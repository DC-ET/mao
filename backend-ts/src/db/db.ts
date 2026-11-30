import mysql from 'mysql2/promise';
import { loadConfig, parseJdbcUrl, type AppConfig } from '../config/app-config.js';
import { toCamel, toCamelList, toSnakeRow } from '../common/case.js';

let fulltextStopwordTable: string | null = null;

/** 当前连接池对应的空停用词表（`库名/message_ft_stopword`）。未建池时为 null。 */
export function fulltextStopwordTableName(): string | null {
  return fulltextStopwordTable;
}

export class Db {
  constructor(private readonly pool: mysql.Pool) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.pool.query(sql, params);
    return toCamelList<T>(rows as Record<string, unknown>[]);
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
    const conn = await this.pool.getConnection();
    try {
      await conn.query(initSql, initParams);
      const [rows] = await conn.query(sql, params);
      return toCamelList<T>(rows as Record<string, unknown>[]);
    } finally {
      conn.release();
    }
  }

  async execute(sql: string, params: unknown[] = []): Promise<mysql.ResultSetHeader> {
    const [result] = await this.pool.execute(sql, params as never);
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
    const [result] = await this.pool.query(sql, params as never);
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
    const conn = await this.pool.getConnection();
    const tx = new Db(conn as unknown as mysql.Pool);
    try {
      await conn.beginTransaction();
      const result = await fn(tx);
      await conn.commit();
      return result;
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createPool(cfg: AppConfig = loadConfig()): mysql.Pool {
  const jdbc = parseJdbcUrl(cfg.spring.datasource.url);
  const safeDb = jdbc.database.replace(/[^A-Za-z0-9_]/g, '');
  fulltextStopwordTable = safeDb.length > 0 ? `${safeDb}/message_ft_stopword` : null;
  const pool = mysql.createPool({
    host: jdbc.host,
    port: jdbc.port,
    user: cfg.spring.datasource.username,
    password: cfg.spring.datasource.password,
    database: jdbc.database,
    waitForConnections: true,
    connectionLimit: cfg.spring.datasource.hikari.maximumPoolSize,
    queueLimit: 0,
    connectTimeout: cfg.spring.datasource.hikari.connectionTimeout,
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
  return pool;
}

export function notDeleted(alias?: string): string {
  return alias ? `${alias}.deleted = 0` : 'deleted = 0';
}
