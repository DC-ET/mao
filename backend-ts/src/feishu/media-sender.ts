import type * as Lark from '@larksuiteoapi/node-sdk';
import { describeFeishuApiError, isFeishuAnchorUnavailable, wrapFeishuApiError } from './feishu-api-error.js';

/** 飞书媒体消息发送目标：私聊为用户身份（union_id/open_id），群聊为 chat_id。 */
export interface FeishuSendTarget {
  appId: string;
  receiveId: string;
  receiveIdType: 'union_id' | 'open_id' | 'chat_id';
  /** 可选：回复目标消息 ID。设置时用 message.reply() 发送（话题群中落入当前话题），否则回退 message.create()。 */
  replyMessageId?: string;
  /** 解析命中的会话 id（边路回落到父会话时是父会话 id）；p2p 消息落库用，缺失按调用方 sessionId。 */
  sessionId?: number;
}

/**
 * 由会话存储的 chat_id 解析发送目标。
 * 私聊会话的身份形态在建会话时就已确定，直接编码进 chat_id 前缀：
 * - `p2p:union:{union_id}`：事件携带 union_id（常态）；
 * - `p2p:open:{open_id}`：事件缺失 union_id 时的回退；
 * 群聊 chat_id 直接是 oc_ 开头的群 ID。发送侧不做任何"猜身份重试"。
 * `p2p:{裸身份}` 为升级前的历史键（无法区分 union/open），显式报错而非误当群聊发送。
 */
export function feishuSendTargetOf(appId: string, chatId: string): FeishuSendTarget {
  const trimmed = chatId.trim();
  if (trimmed.startsWith('p2p:union:')) return { appId, receiveId: trimmed.slice('p2p:union:'.length), receiveIdType: 'union_id' };
  if (trimmed.startsWith('p2p:open:')) return { appId, receiveId: trimmed.slice('p2p:open:'.length), receiveIdType: 'open_id' };
  if (trimmed.startsWith('p2p:')) throw new Error(`飞书私聊发送目标缺少身份类型前缀（需重建私聊会话）: ${chatId}`);
  return { appId, receiveId: trimmed, receiveIdType: 'chat_id' };
}

/** 上传图片并作为图片消息发送到目标会话（图片 ≤10MB，支持 PNG/JPEG/GIF/WebP/BMP）。返回飞书 message_id。 */
export async function sendFeishuImage(client: Lark.Client, target: FeishuSendTarget, image: Buffer): Promise<string | null> {
  let response: { image_key?: string } | null = null;
  try {
    response = await client.im.v1.image.create({ data: { image_type: 'message', image } });
  } catch (error) {
    throw wrapFeishuApiError(error, '飞书图片上传失败');
  }
  const imageKey = response?.image_key;
  if (imageKey == null || imageKey === '') throw new Error('飞书图片上传失败，请检查机器人权限与图片格式');
  return sendFeishuMediaMessage(client, target, 'image', JSON.stringify({ image_key: imageKey }), '图片');
}

/** 上传文件并作为文件消息发送到目标会话（文件 ≤30MB）。返回飞书 message_id。 */
export async function sendFeishuFile(client: Lark.Client, target: FeishuSendTarget, fileName: string, file: Buffer): Promise<string | null> {
  const baseName = fileName.replace(/\\/g, '/').split('/').pop()?.trim() || 'file';
  let response: { file_key?: string } | null = null;
  try {
    response = await client.im.v1.file.create({
      data: { file_type: feishuFileTypeOf(baseName), file_name: baseName, file },
    });
  } catch (error) {
    throw wrapFeishuApiError(error, '飞书文件上传失败');
  }
  const fileKey = response?.file_key;
  if (fileKey == null || fileKey === '') throw new Error('飞书文件上传失败，请检查机器人权限与文件大小');
  return sendFeishuMediaMessage(client, target, 'file', JSON.stringify({ file_key: fileKey }), '文件');
}

/** 飞书文件上传的 file_type 枚举映射，未知扩展名归入 stream。 */
export function feishuFileTypeOf(fileName: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase();
  if (ext === 'opus') return 'opus';
  if (ext === 'mp4') return 'mp4';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx') return 'doc';
  if (ext === 'xls' || ext === 'xlsx') return 'xls';
  if (ext === 'ppt' || ext === 'pptx') return 'ppt';
  return 'stream';
}

/** 发送媒体消息；有 replyMessageId 时优先 message.reply()（锚定本轮触发消息，话题群中落入当前话题），
 *  飞书明确拒绝（非 0 code，典型：锚点消息已撤回/删除）时降级 message.create()；网络超时等抛异常不降级，
 *  避免未知结果下重发。无 replyMessageId（主动推送）时直接 message.create()。成功返回飞书 message_id。 */
async function sendFeishuMediaMessage(
  client: Lark.Client,
  target: FeishuSendTarget,
  msgType: 'image' | 'file',
  content: string,
  label: string,
): Promise<string | null> {
  const replyId = target.replyMessageId;
  if (replyId != null && replyId !== '') {
    try {
      const replied = await client.im.v1.message.reply({
        path: { message_id: replyId },
        data: { msg_type: msgType, content },
      });
      if (Number(replied.code ?? 0) === 0) {
        return (replied as { data?: { message_id?: string } }).data?.message_id ?? null;
      }
      // 触发消息被撤回/删除等明确拒绝：降级为普通消息，避免整次发送失败（reply 原因只进日志，create 失败抛 create 的 code/msg）。
      console.warn(`飞书${label}消息 reply 被拒，降级为普通消息: messageId=${replyId}, code=${replied.code}, msg=${replied.msg}`);
    } catch (error) {
      // SDK 对 HTTP 4xx 直接抛 AxiosError：只有「锚点不可回复」（230011 已撤回 / 230002 不在会话）才降级；
      // 网络超时等未知结果不降级，避免同一份内容重复发送。
      if (!isFeishuAnchorUnavailable(error)) {
        throw wrapFeishuApiError(error, `飞书${label}消息回复失败`);
      }
      console.warn(
        `飞书${label}消息 reply 失败（锚点不可回复），降级为普通消息: messageId=${replyId}, ${describeFeishuApiError(error) ?? 'unknown'}`,
      );
    }
  }
  let response: { code?: number; msg?: string; data?: { message_id?: string } };
  try {
    response = await client.im.v1.message.create({
      params: { receive_id_type: target.receiveIdType },
      data: { receive_id: target.receiveId, msg_type: msgType, content },
    });
  } catch (error) {
    throw wrapFeishuApiError(error, `飞书${label}消息发送失败`);
  }
  if (Number(response.code ?? 0) !== 0) {
    throw new Error(`飞书${label}消息发送失败: code=${response.code ?? 'unknown'}, msg=${response.msg ?? 'no message'}`);
  }
  return (response as { data?: { message_id?: string } }).data?.message_id ?? null;
}
