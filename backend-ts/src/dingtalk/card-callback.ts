import { asRecord, parseJsonSafe } from '../common/safe-json.js';

export interface DingtalkCardCallback {
  outTrackId: string;
  userId: string;
  actionId: string;
  params: Record<string, string>;
}

/** 解析 Stream 卡片回调。content 可能是 JSON 字符串。 */
export function parseCardCallback(raw: unknown): DingtalkCardCallback | null {
  // 旧实现的失败语义是「吞成 {}」：非法/非对象输入在回调解析里按无字段处理，保持不变
  const root = asRecord(typeof raw === 'string' ? parseJsonRecord(raw) : raw) ?? {};
  const content = asRecord(typeof root.content === 'string' ? parseJsonRecord(root.content) : root.content) ?? {};
  const privateData = asRecord(content.cardPrivateData ?? root.cardPrivateData) ?? {};
  const params = stringMap(privateData.params ?? content.params ?? root.params);
  const actionIds = Array.isArray(privateData.actionIds) ? privateData.actionIds : Array.isArray(root.actionIds) ? root.actionIds : [];
  const actionId = firstString(params.actionId, params.action, actionIds[0], root.actionId);
  const outTrackId = firstString(root.outTrackId, root.out_track_id, params.outTrackId);
  const userId = firstString(root.userId, root.user_id, params.userId);
  if (outTrackId == null || userId == null || actionId == null) return null;
  return { outTrackId, userId, actionId, params };
}

/** 非法 JSON 吞成 {}（本模块既有语义）：内核走 common/safe-json。 */
function parseJsonRecord(value: string): Record<string, unknown> {
  const parsed = parseJsonSafe(value);
  return parsed.ok ? asRecord(parsed.value) ?? {} : {};
}

function stringMap(value: unknown): Record<string, string> {
  const record = asRecord(value) ?? {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string' || typeof item === 'number') out[key] = String(item);
  }
  return out;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}
