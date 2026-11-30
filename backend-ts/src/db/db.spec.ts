import { describe, expect, it, vi } from 'vitest';
import type mysql from 'mysql2/promise';
import { Db, DbTimeoutError, createPool, dbTimeoutsFromConfig } from './db.js';
import type { AppConfig } from '../config/app-config.js';

function fakePool(overrides: Record<string, unknown> = {}): mysql.Pool {
  return {
    query: vi.fn().mockResolvedValue([[], []]),
    execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]),
    getConnection: vi.fn(),
    ...overrides,
  } as unknown as mysql.Pool;
}

function fakeConnection(overrides: Record<string, unknown> = {}) {
  return {
    query: vi.fn().mockResolvedValue([[], []]),
    release: vi.fn(),
    destroy: vi.fn(),
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('Db timeouts', () => {
  it('passes query timeout to mysql2 options', async () => {
    const query = vi.fn().mockResolvedValue([[], []]);
    const db = new Db(fakePool({ query }), { acquireTimeoutMs: 0, queryTimeoutMs: 1500 });

    await db.query('SELECT * FROM t WHERE id = ?', [1]);

    expect(query).toHaveBeenCalledWith({ sql: 'SELECT * FROM t WHERE id = ?', values: [1], timeout: 1500 });
  });

  it('omits timeout when disabled', async () => {
    const query = vi.fn().mockResolvedValue([[], []]);
    const db = new Db(fakePool({ query }), { acquireTimeoutMs: 0, queryTimeoutMs: 0 });

    await db.query('SELECT 1');

    expect(query).toHaveBeenCalledWith({ sql: 'SELECT 1', values: [] });
  });

  it('passes query timeout to prepared execute', async () => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    const db = new Db(fakePool({ execute }), { acquireTimeoutMs: 0, queryTimeoutMs: 2000 });

    await db.execute('UPDATE t SET a = ? WHERE id = ?', [1, 2]);

    expect(execute).toHaveBeenCalledWith({ sql: 'UPDATE t SET a = ? WHERE id = ?', values: [1, 2], timeout: 2000 });
  });

  it('fails fast when the pool cannot hand out a connection in time', async () => {
    let resolveConn: ((conn: unknown) => void) | undefined;
    const conn = fakeConnection();
    const getConnection = vi.fn(() => new Promise((resolve) => {
      resolveConn = resolve;
    }));
    const db = new Db(fakePool({ getConnection }), { acquireTimeoutMs: 20, queryTimeoutMs: 0 });

    await expect(db.queryAfterSession('SET SESSION x = ?', [1], 'SELECT 1')).rejects.toBeInstanceOf(DbTimeoutError);

    resolveConn?.(conn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 超时后迟到的连接必须归还，避免排队请求把池泄漏掉
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('releases the connection after a successful session query', async () => {
    const conn = fakeConnection({ query: vi.fn().mockResolvedValue([[{ id: 1 }], []]) });
    const db = new Db(fakePool({ getConnection: vi.fn().mockResolvedValue(conn) }), {
      acquireTimeoutMs: 0,
      queryTimeoutMs: 1000,
    });

    await expect(db.queryAfterSession('SET SESSION x = ?', [1], 'SELECT * FROM t')).resolves.toEqual([{ id: 1 }]);

    expect(conn.query).toHaveBeenNthCalledWith(1, { sql: 'SET SESSION x = ?', values: [1], timeout: 1000 });
    expect(conn.query).toHaveBeenNthCalledWith(2, { sql: 'SELECT * FROM t', values: [], timeout: 1000 });
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  it('releases the connection when the transaction rolls back successfully', async () => {
    const conn = fakeConnection();
    const db = new Db(fakePool({ getConnection: vi.fn().mockResolvedValue(conn) }), {
      acquireTimeoutMs: 0,
      queryTimeoutMs: 1000,
    });

    await expect(db.transaction(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it('destroys the connection when rollback fails', async () => {
    const conn = fakeConnection({ rollback: vi.fn().mockRejectedValue(new Error('rollback failed')) });
    const db = new Db(fakePool({ getConnection: vi.fn().mockResolvedValue(conn) }), {
      acquireTimeoutMs: 0,
      queryTimeoutMs: 1000,
    });

    await expect(db.transaction(async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');

    expect(conn.destroy).toHaveBeenCalledTimes(1);
    expect(conn.release).not.toHaveBeenCalled();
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
});
