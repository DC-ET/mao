import { describe, expect, it, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { Db, DbTimeoutError, createPool, dbTimeoutsFromConfig } from './db.js';
import type { AppConfig } from '../config/app-config.js';

function fakeConnection(overrides: Record<string, unknown> = {}) {
  return {
    query: vi.fn().mockResolvedValue([[], []]),
    execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]),
    release: vi.fn(),
    destroy: vi.fn(),
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function poolOf(conn: ReturnType<typeof fakeConnection>): mysql.Pool {
  return { getConnection: vi.fn().mockResolvedValue(conn) } as unknown as mysql.Pool;
}

function queryTimeoutError(): Error {
  return Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' });
}

const never = () => new Promise<never>(() => undefined);

describe('Db timeouts', () => {
  it('passes query timeout to mysql2 options and releases the connection', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1500 });

    await db.query('SELECT * FROM t WHERE id = ?', [1]);

    expect(conn.query).toHaveBeenCalledWith({ sql: 'SELECT * FROM t WHERE id = ?', values: [1], timeout: 1500 });
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it('omits timeout when disabled', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 0 });

    await db.query('SELECT 1');

    expect(conn.query).toHaveBeenCalledWith({ sql: 'SELECT 1', values: [] });
  });

  it('passes query timeout to prepared execute', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 2000 });

    await db.execute('UPDATE t SET a = ? WHERE id = ?', [1, 2]);

    expect(conn.execute).toHaveBeenCalledWith({ sql: 'UPDATE t SET a = ? WHERE id = ?', values: [1, 2], timeout: 2000 });
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('applies the acquire timeout to plain queries and releases a late connection', async () => {
    let resolveConn: ((conn: unknown) => void) | undefined;
    const conn = fakeConnection();
    const getConnection = vi.fn(() => new Promise((resolve) => {
      resolveConn = resolve;
    }));
    const db = new Db({ getConnection } as unknown as mysql.Pool, { acquireTimeoutMs: 20, queryTimeoutMs: 0 });

    await expect(db.query('SELECT 1')).rejects.toBeInstanceOf(DbTimeoutError);

    resolveConn?.(conn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 超时后迟到的连接必须归还，避免排队请求把池泄漏掉
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.query).not.toHaveBeenCalled();
  });

  it('applies the acquire timeout to writes', async () => {
    const db = new Db({ getConnection: vi.fn(never) } as unknown as mysql.Pool, { acquireTimeoutMs: 20, queryTimeoutMs: 0 });

    await expect(db.execute('UPDATE t SET a = 1')).rejects.toBeInstanceOf(DbTimeoutError);
  });

  it.each([
    ['query', (db: Db) => db.query('SELECT SLEEP(60)')],
    ['executeText', (db: Db) => db.executeText('UPDATE t SET a = 1')],
    ['ping', (db: Db) => db.ping()],
  ])('destroys the connection when %s times out', async (_name, run) => {
    const conn = fakeConnection({ query: vi.fn().mockRejectedValue(queryTimeoutError()) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 10 });

    await expect(run(db)).rejects.toThrow('Query inactivity timeout');

    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('destroys the connection when a prepared execute times out', async () => {
    const conn = fakeConnection({ execute: vi.fn().mockRejectedValue(queryTimeoutError()) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 10 });

    await expect(db.insert('t', { a: 1 })).rejects.toThrow('Query inactivity timeout');

    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('insertMany chunked multi-row inserts with snake_case columns', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 0 });

    await db.insertMany('message_file_change', [
      { messageId: 1, sessionId: 2 },
      { messageId: 3, sessionId: 4 },
      { messageId: 5, sessionId: 6 },
    ], 2);

    expect(conn.execute).toHaveBeenCalledTimes(2);
    expect(conn.execute).toHaveBeenNthCalledWith(1, {
      sql: 'INSERT INTO `message_file_change` (`message_id`, `session_id`) VALUES (?, ?), (?, ?)',
      values: [1, 2, 3, 4],
    });
    expect(conn.execute).toHaveBeenNthCalledWith(2, {
      sql: 'INSERT INTO `message_file_change` (`message_id`, `session_id`) VALUES (?, ?)',
      values: [5, 6],
    });
    await db.insertMany('message_file_change', []);
    expect(conn.execute).toHaveBeenCalledTimes(2);
  });

  it('destroys the connection on fatal errors', async () => {
    const fatal = Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true });
    const conn = fakeConnection({ query: vi.fn().mockRejectedValue(fatal) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 0 });

    await expect(db.query('SELECT 1')).rejects.toThrow('Connection lost');

    expect(conn.destroy).toHaveBeenCalledTimes(1);
  });

  it('releases the connection on ordinary SQL errors', async () => {
    const dup = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 });
    const conn = fakeConnection({ execute: vi.fn().mockRejectedValue(dup) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await expect(db.execute('INSERT INTO t VALUES (1)')).rejects.toThrow('Duplicate entry');

    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it('releases the connection after a successful session query', async () => {
    const conn = fakeConnection({ query: vi.fn().mockResolvedValue([[{ id: 1 }], []]) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await expect(db.queryAfterSession('SET SESSION x = ?', [1], 'SELECT * FROM t')).resolves.toEqual([{ id: 1 }]);

    expect(conn.query).toHaveBeenNthCalledWith(1, { sql: 'SET SESSION x = ?', values: [1], timeout: 1000 });
    expect(conn.query).toHaveBeenNthCalledWith(2, { sql: 'SELECT * FROM t', values: [], timeout: 1000 });
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('destroys instead of releasing when the session query times out', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[], []])
      .mockRejectedValueOnce(queryTimeoutError());
    const conn = fakeConnection({ query });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 10 });

    await expect(db.queryAfterSession('SET SESSION x = ?', [1], 'SELECT * FROM t')).rejects.toThrow('Query inactivity timeout');

    // 忙连接还池会让下一个借用者协议错乱
    expect(conn.release).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('Db transaction', () => {
  it('commits on the same connection and releases it', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await expect(db.transaction(async (tx) => {
      await tx.execute('UPDATE t SET a = 1');
      return 'ok';
    })).resolves.toBe('ok');

    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('releases the connection when the transaction rolls back successfully', async () => {
    const conn = fakeConnection();
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await expect(db.transaction(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it('destroys the connection when rollback fails', async () => {
    const conn = fakeConnection({ rollback: vi.fn().mockRejectedValue(new Error('rollback failed')) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await expect(db.transaction(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('skips rollback and destroys when a statement inside the transaction times out', async () => {
    const conn = fakeConnection({ execute: vi.fn().mockRejectedValue(queryTimeoutError()) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 10 });

    await expect(db.transaction(async (tx) => {
      await tx.execute('UPDATE t SET a = 1');
    })).rejects.toThrow('Query inactivity timeout');

    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('refuses further statements once the transaction connection is unusable', async () => {
    const conn = fakeConnection({ execute: vi.fn().mockRejectedValue(queryTimeoutError()) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 10 });

    await expect(db.transaction(async (tx) => {
      await tx.execute('UPDATE t SET a = 1').catch(() => undefined);
      await tx.query('SELECT 1');
    })).rejects.toBeInstanceOf(DbTimeoutError);

    expect(conn.query).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledTimes(1);
  });

  it('reports an unknown commit outcome and destroys the connection when commit times out', async () => {
    const conn = fakeConnection({ commit: vi.fn(never) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 20 });

    const result = db.transaction(async (tx) => {
      await tx.execute('UPDATE t SET a = 1');
    });

    await expect(result).rejects.toBeInstanceOf(DbTimeoutError);
    await expect(result).rejects.toThrow('结果未知');
    // ROLLBACK 撤不回可能已完成的 COMMIT，也不能排在未结束的 COMMIT 后面再还池
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
  });

  it('destroys the connection when begin times out', async () => {
    const conn = fakeConnection({ beginTransaction: vi.fn(never) });
    const db = new Db(poolOf(conn), { acquireTimeoutMs: 0, queryTimeoutMs: 20 });
    const fn = vi.fn();

    await expect(db.transaction(fn)).rejects.toBeInstanceOf(DbTimeoutError);

    expect(fn).not.toHaveBeenCalled();
    expect(conn.rollback).not.toHaveBeenCalled();
    expect(conn.destroy).toHaveBeenCalledTimes(1);
  });

  it('reuses the outer transaction when nested', async () => {
    const conn = fakeConnection();
    const pool = poolOf(conn);
    const db = new Db(pool, { acquireTimeoutMs: 0, queryTimeoutMs: 1000 });

    await db.transaction(async (tx) => {
      await tx.transaction(async (inner) => {
        await inner.execute('UPDATE t SET a = 1');
      });
    });

    expect(pool.getConnection).toHaveBeenCalledTimes(1);
    expect(conn.beginTransaction).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });
});

describe('dbTimeoutsFromConfig', () => {
  it('maps hikari connection timeout and datasource query timeout', () => {
    const cfg = {
      spring: { datasource: { hikari: { connectionTimeout: 8000 }, queryTimeout: 12000 } },
    } as unknown as AppConfig;

    expect(dbTimeoutsFromConfig(cfg)).toEqual({ acquireTimeoutMs: 8000, queryTimeoutMs: 12000 });
  });
});

describe('createPool resilience options', () => {
  it('enables tcp keepalive and idle connection recycling', async () => {
    const cfg = {
      spring: {
        datasource: {
          url: 'jdbc:mysql://127.0.0.1:3306/mao',
          username: 'u',
          password: 'p',
          queryTimeout: 30000,
          hikari: {
            maximumPoolSize: 20,
            minimumIdle: 5,
            connectionTimeout: 10000,
            idleTimeout: 300000,
            maxLifetime: 600000,
          },
        },
      },
    } as unknown as AppConfig;

    const pool = createPool(cfg);
    const poolConfig = (pool as unknown as {
      pool: {
        config: {
          maxIdle: number;
          idleTimeout: number;
          connectionConfig: { enableKeepAlive: boolean; keepAliveInitialDelay: number };
        };
      };
    }).pool.config;

    expect(poolConfig.connectionConfig.enableKeepAlive).toBe(true);
    expect(poolConfig.connectionConfig.keepAliveInitialDelay).toBe(10000);
    // maxIdle < connectionLimit 才会启用 mysql2 的空闲回收
    expect(poolConfig.maxIdle).toBe(5);
    expect(poolConfig.idleTimeout).toBe(300000);

    await pool.end();
  });

  it('wraps callback connections from the pool event before querying', async () => {
    const cfg = {
      spring: {
        datasource: {
          url: 'jdbc:mysql://127.0.0.1:3306/mao',
          username: 'u',
          password: 'p',
          queryTimeout: 30000,
          hikari: {
            maximumPoolSize: 20,
            minimumIdle: 5,
            connectionTimeout: 10000,
            idleTimeout: 300000,
            maxLifetime: 600000,
          },
        },
      },
    } as unknown as AppConfig;

    const pool = createPool(cfg);
    const query = vi.fn().mockResolvedValue([[], []]);
    const connection = {
      on: vi.fn(),
      query: vi.fn(() => {
        throw new Error('callback query result must not be chained');
      }),
      promise: vi.fn(() => ({ query })),
    };

    // mysql2/promise 转发的是底层回调式连接；直接 connection.query(...).catch() 会抛错。
    expect(() => pool.pool.emit('connection', connection)).not.toThrow();
    expect(connection.promise).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      'SET SESSION innodb_ft_user_stopword_table = ?',
      ['mao/message_ft_stopword'],
    );

    await pool.end();
  });
});

// 真 mysql2 + 真 MySQL：只跑 SELECT SLEEP / CONNECTION_ID，不建库不写数据。
// 例：DB_TIMEOUT_TEST_MYSQL_URL=mysql://root:pass@127.0.0.1:3306 npx vitest run src/db/db.spec.ts
const realMysqlUrl = process.env.DB_TIMEOUT_TEST_MYSQL_URL;

describe.skipIf(!realMysqlUrl)('Db timeouts against real mysql2', () => {
  it('drops a timed-out connection so the next query gets a fresh one immediately', async () => {
    const pool = mysql.createPool({ uri: realMysqlUrl, connectionLimit: 1, waitForConnections: true, queueLimit: 0 });
    const db = new Db(pool, { acquireTimeoutMs: 3000, queryTimeoutMs: 200 });
    try {
      const before = await db.queryOne<{ id: number }>('SELECT CONNECTION_ID() AS id');

      await expect(db.query('SELECT SLEEP(3)')).rejects.toMatchObject({ code: 'PROTOCOL_SEQUENCE_TIMEOUT' });

      // 池只有 1 个槽：超时连接若仍占着，下一条要等 SLEEP 结束才拿得到连接，且 id 不变
      const startedAt = Date.now();
      const after = await db.queryOne<{ id: number }>('SELECT CONNECTION_ID() AS id');
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(after?.id).not.toBe(before?.id);
    } finally {
      await pool.end();
    }
  }, 10_000);
});
