/**
 * Db 为了给 mysql2 传超时选项，调用驱动时改用 `{ sql, values, timeout }` 形式。
 * 测试断言驱动入参时统一用它归一化成 (sql, values)，避免每个用例重复解包。
 */
export interface SqlCall {
  sql: string;
  values: unknown[];
}

export function sqlCall(call: readonly unknown[] | undefined): SqlCall {
  const first = call?.[0];
  if (typeof first === 'string') {
    return { sql: first, values: (call?.[1] as unknown[]) ?? [] };
  }
  const options = (first ?? {}) as { sql?: unknown; values?: unknown };
  return { sql: String(options.sql ?? ''), values: (options.values as unknown[]) ?? [] };
}

export function sqlOf(call: readonly unknown[] | undefined): string {
  return sqlCall(call).sql;
}
