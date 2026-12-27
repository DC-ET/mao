import type * as Lark from '@larksuiteoapi/node-sdk';
import { errorText } from '../common/errors.js';

/**
 * 飞书 union_id / open_id 互转：绑定表只存 union_id，而卡片按钮回调鉴权按
 * `operator.open_id` 比对，触发进度卡建卡时须先把原绑定用户解析成 open_id。
 * 通讯录接口按 bot + 源 ID 缓存，避免每次建卡/回调都查一次。
 */
const openIdByUnion = new Map<string, string>();
const unionIdByOpen = new Map<string, string>();

export async function resolveFeishuOpenIdByUnionId(client: Lark.Client, unionId: string): Promise<string | null> {
  if (unionId.trim() === '') return null;
  const cached = openIdByUnion.get(unionId);
  if (cached != null) return cached;
  try {
    const response = await client.contact.v3.user.get({
      path: { user_id: unionId },
      params: { user_id_type: 'union_id' },
    });
    const openId = String(response?.data?.user?.open_id ?? '').trim();
    if (openId !== '') {
      openIdByUnion.set(unionId, openId);
      unionIdByOpen.set(openId, unionId);
      return openId;
    }
  } catch (error) {
    console.warn(`飞书 union_id 解析 open_id 失败, unionId=${unionId}: ${errorText(error)}`);
  }
  return null;
}

export async function resolveFeishuUnionIdByOpenId(client: Lark.Client, openId: string): Promise<string | null> {
  if (openId.trim() === '') return null;
  const cached = unionIdByOpen.get(openId);
  if (cached != null) return cached;
  try {
    const response = await client.contact.v3.user.get({
      path: { user_id: openId },
      params: { user_id_type: 'open_id' },
    });
    const unionId = String(response?.data?.user?.union_id ?? '').trim();
    if (unionId !== '') {
      unionIdByOpen.set(openId, unionId);
      openIdByUnion.set(unionId, openId);
      return unionId;
    }
  } catch (error) {
    console.warn(`飞书 open_id 解析 union_id 失败, openId=${openId}: ${errorText(error)}`);
  }
  return null;
}
