import type { FastifyRequest } from 'fastify';
import { BusinessException } from './business-exception.js';
import { ErrorCode } from './error-code.js';

export function queryMap(request: FastifyRequest): Record<string, string | undefined> {
  return (request.query ?? {}) as Record<string, string | undefined>;
}

export function bodyOf<T>(request: FastifyRequest): T {
  return (request.body ?? {}) as T;
}

export function pathParam(request: FastifyRequest, name: string): string {
  return String((request.params as Record<string, string | undefined>)[name] ?? '');
}

/**
 * 路径参数中的自增 ID。非法值（缺失 / 非数字 / 非正整数）直接抛 PARAM_INVALID（400），
 * 而不是把 NaN 透给 repository：`WHERE id = NaN` 会被 MySQL 当成未知列名而报
 * `Unknown column 'NaN' in 'where clause'`，表现为 500（线上 /v1/agents/list 命中
 * `/v1/agents/:id` 即此路径）。口径与 inbox / open-api-call-log 的本地 pathId 一致。
 */
export function pathId(request: FastifyRequest, name = 'id'): number {
  const id = Number(pathParam(request, name));
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `路径参数 ${name} 必须为正整数`);
  }
  return id;
}

/**
 * 正整数 query 参数（分页等）。
 * 取整口径：先 `Math.trunc` 再判正整数——浮点 page/size 若原样透传，会在
 * `LIMIT ${size} OFFSET …` 字符串拼接处生成 `LIMIT 20.5`（SQL 语法错误 500），
 * 或在 `LIMIT ?` 预处理参数处触发 MySQL 报错。非整数一律取整数部分（1.9 → 1），
 * 取整后非正数（0 / 0.5 / 负数）回落缺省值。
 */
export function queryInt(request: FastifyRequest, name: string, fallback: number): number {
  const raw = queryMap(request)[name];
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 可选正整数 query 参数：缺省 / 空串 / 非数返回 undefined，浮点按整数部分取整。
 * 与 {@link queryInt} 同一取整口径，避免浮点直达 LIMIT/OFFSET 或 id 过滤参数；
 * 符号保持原样（过滤参数 -1 无意义但无害，不在解析层改写语义）。
 */
export function queryOptInt(request: FastifyRequest, name: string): number | undefined {
  const raw = queryMap(request)[name];
  if (raw == null || raw === '') {
    return undefined;
  }
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 浮点 query 参数：缺省 / 空串 / 非法值返回 undefined。
 * 与 queryOptInt 的差别只在语义命名——两者都走 Number() 解析，
 * 但金额类阈值（如 trace 的「贵」阈值 0.5）不能用名字暗示「只接受整数」。
 */
export function queryOptFloat(request: FastifyRequest, name: string): number | undefined {
  const raw = queryMap(request)[name];
  if (raw == null || raw === '') {
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function queryOptStr(request: FastifyRequest, name: string): string | undefined {
  const raw = queryMap(request)[name];
  return raw == null || raw === '' ? undefined : raw;
}

export function queryOptBool(request: FastifyRequest, name: string): boolean | undefined {
  const raw = queryMap(request)[name];
  if (raw == null || raw === '') {
    return undefined;
  }
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  return undefined;
}

/**
 * 请求体/查询串里的实体 id（agentId / modelId / sessionId 等自增 id）。
 * 口径与 {@link pathId} 对齐：仅接受正安全整数；0 / 负数 / 小数 / 非数一律归 null
 * （= 未传）。宽松口径会让 modelId=0 被当成「显式指定模型」走可见性校验抛
 * MODEL_NOT_FOUND，而不是按未传回落默认模型。
 */
export function parseEntityId(value: unknown): number | null {
  if (value == null || value === '') {
    return null;
  }
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function collectEntityIds(values: Array<unknown>): number[] {
  const ids: number[] = [];
  for (const value of values) {
    const id = parseEntityId(value);
    if (id != null) {
      ids.push(id);
    }
  }
  return [...new Set(ids)];
}

export function idMapGet<T>(map: Map<number, T>, id: unknown): T | undefined {
  const key = parseEntityId(id);
  return key == null ? undefined : map.get(key);
}
