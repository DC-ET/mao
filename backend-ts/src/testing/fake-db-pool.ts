import type mysql from 'mysql2/promise';

/**
 * Db 的每条 SQL 都先 `getConnection()` 再在连接上执行。测试只想替换驱动层的 query / execute 时，
 * 用它包成一个「每次借出同一条假连接」的池。
 */
export function fakeDbPool(driver: { query?: unknown; execute?: unknown }): mysql.Pool {
  const conn = { ...driver, release: () => undefined, destroy: () => undefined };
  return { getConnection: async () => conn } as unknown as mysql.Pool;
}
