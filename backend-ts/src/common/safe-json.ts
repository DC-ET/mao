import { isPlainObject } from './object.js';

/** parseJsonSafe 的成功分支：解析出的原样 unknown 值。 */
export interface JsonParseOk {
  ok: true;
  value: unknown;
}

/** parseJsonSafe 的失败分支：非法 JSON。不吞成 {}，由调用方显式处理。 */
export interface JsonParseErr {
  ok: false;
}

export type JsonParseResult = JsonParseOk | JsonParseErr;

/**
 * 原始 JSON.parse 的判别联合包装（OD-5 防御工具收口）：
 * 此前全仓有 9 份私有 parseJson/parseJsonObject/parseJsonTitle，
 * 失败语义分裂（{} / null / {ok:false}），统一到这里后各调用点显式处理 ok: false。
 */
export function parseJsonSafe(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * 「解析 + 普通对象判定」：null / 空串 / 非法 JSON / 数组 / 原始值 → null。
 * 等价于此前 run-trace、message-citations、settings-test 三份逐字近似的 parseJsonObject。
 */
export function parseJsonObjectSafe(text: string | null | undefined): Record<string, unknown> | null {
  if (text == null) return null;
  const parsed = parseJsonSafe(text);
  return parsed.ok && isPlainObject(parsed.value) ? parsed.value : null;
}

/**
 * 普通对象窄化：非普通对象（含 null / 数组 / 标量）→ null。
 * 注意： DingTalk 事件层旧实现失败兜 {}，迁移时调用方需显式 `?? {}`，勿静默改语义。
 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? (value as Record<string, unknown>) : null;
}
