import type * as Lark from '@larksuiteoapi/node-sdk';
import { wrapFeishuApiError } from './feishu-api-error.js';
import type { FeishuPostFileItem } from './types.js';

/** 通过 im/v1/messages/{message_id} 拉取的消息详情（已归一化）。 */
export interface FeishuMessageDetail {
  messageId: string;
  parentId?: string | null;
  chatId?: string | null;
  msgType: string;
  /** 提取后的纯文本（text/post），媒体消息为占位文本。 */
  text: string;
  fileKey?: string | null;
  fileName?: string | null;
  /** post 多文件消息的全部文件（单文件消息为 null）：下载工具据此逐个下载。 */
  postFiles?: FeishuPostFileItem[] | null;
  senderId?: string | null;
  /** 发送者类型（user/app），补拉根消息落库时用于区分人和机器人。 */
  senderType?: string | null;
  createTime?: string | null;
}

interface RawFeishuMessage {
  message_id?: string;
  parent_id?: string;
  chat_id?: string;
  msg_type?: string;
  body?: { content?: string };
  sender?: { id?: string; sender_type?: string };
  create_time?: string;
}

/**
 * 拉取单条消息详情。用于引用/回复消息内容预取，以及下载工具在群消息日志未命中时的兜底。
 */
export async function fetchFeishuMessageDetail(client: Lark.Client, messageId: string): Promise<FeishuMessageDetail | null> {
  let response: { code?: number; msg?: string; data?: { items?: RawFeishuMessage[] } };
  try {
    response = await client.request<{ code?: number; msg?: string; data?: { items?: RawFeishuMessage[] } }>({
      url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      method: 'GET',
      params: { card_msg_content_type: 'user_card_content' },
    });
  } catch (error) {
    // 合并转发子消息会走到这里（如 230002 Bot/User can NOT be out of the chat）：把业务码带出来，
    // 否则调用方只能看到「Request failed with status code 400」，无法判断原因。
    throw wrapFeishuApiError(error, `获取飞书消息失败: ${messageId}`);
  }
  if (Number(response.code ?? 0) !== 0) {
    throw new Error(`获取飞书消息失败: ${messageId}, msg: ${response.msg ?? JSON.stringify(response)}`);
  }
  const raw = response.data?.items?.[0];
  if (raw?.message_id == null) return null;
  const msgType = raw.msg_type ?? 'text';
  let content: Record<string, unknown> = {};
  try { content = raw.body?.content ? JSON.parse(raw.body.content) as Record<string, unknown> : {}; } catch { content = {}; }
  // sticker（表情包）消息的媒体键也是 file_key（实测 v3_ 前缀），仅 image 用 image_key。
  const mediaKey = msgType === 'image' ? 'image_key' : 'file_key';
  let fileKey = typeof content[mediaKey] === 'string' ? content[mediaKey] as string : null;
  let fileName = typeof content.file_name === 'string' ? content.file_name as string : null;
  let effectiveMsgType = msgType;
  // post 多文件消息（一次发送多个文件）：文件在 content 顶层 files 数组，不在富文本元素里。
  const postFiles = msgType === 'post' ? collectPostFiles(content) : [];
  // 图文消息（post 内嵌 img）没有顶层媒体键：取第一张 image_key 并把 msgType 归一为 image，
  // 让按消息 ID 懒加载的下载接口拿对 type；text 仍按原 post 类型提取，引用/回复不丢正文。
  // 多图完整集合由入站预下载与合并转发展开负责，这里只兜底第一张。
  if (fileKey == null && msgType === 'post') {
    const imageKeys = collectPostImageKeys(content.content);
    if (imageKeys.length > 0) {
      fileKey = imageKeys[0];
      effectiveMsgType = 'image';
    } else if (postFiles.length > 0) {
      // 多文件消息没有单值语义：fileKey/fileName 取首个兼容旧调用，完整清单由 postFiles 承载。
      fileKey = postFiles[0].fileKey;
      fileName = postFiles[0].fileName;
    }
  }
  return {
    messageId: raw.message_id,
    parentId: raw.parent_id ?? null,
    chatId: raw.chat_id ?? null,
    msgType: effectiveMsgType,
    text: describeMessageText(msgType, content, raw.message_id),
    fileKey,
    fileName,
    postFiles: postFiles.length > 0 ? postFiles : null,
    senderId: raw.sender?.id ?? null,
    senderType: raw.sender?.sender_type ?? null,
    createTime: raw.create_time ?? null,
  };
}

/** 飞书合并转发外壳的固定英文。只用于识别「日志里还没展开」，不拿它做入站分支。 */
export const FEISHU_MERGE_FORWARD_TEXT = 'Merged and Forwarded Message';

/** 消息类型 → 可读文本/占位符的单一实现：入站占位与引用消息预取共用，防止两套映射漂移。 */
export function describeMessageText(msgType: string, content: Record<string, unknown>, messageId: string): string {
  if (msgType === 'text') return typeof content.text === 'string' ? content.text : '';
  // 合并转发：未展开时保留固定英文，供 isUnexpandedMergeForwardText 识别并触发展开。
  if (msgType === 'merge_forward') return FEISHU_MERGE_FORWARD_TEXT;
  if (msgType === 'image') return `[图片 msg=${messageId}]`;
  if (msgType === 'file') return `[文件:${typeof content.file_name === 'string' ? content.file_name : '未知文件'} msg=${messageId}]`;
  if (msgType === 'audio') return `[语音 msg=${messageId}]`;
  if (msgType === 'media') return `[视频 msg=${messageId}]`;
  if (msgType === 'sticker') return `[表情包 msg=${messageId}]`;
  if (msgType === 'post') return extractPostText(content, messageId);
  if (msgType === 'interactive') return extractInteractiveText(content);
  return `[${msgType} msg=${messageId}]`;
}

/** post 富文本正文（title + content 元素），不含内嵌文件清单：判断「纯附件消息」时使用。 */
export function extractPostBodyText(content: Record<string, unknown>): string {
  const title = typeof content.title === 'string' && content.title.trim() !== '' ? `${content.title}\n` : '';
  return (title + collectText(content.content)).trim();
}

/** 富文本（post）：递归收集 text / a / at 元素的文本；多文件消息追加逐文件占位（带 file_key 供精确下载），
 *  文件夹项（is_folder=true，不可下载）单独占位，避免整条消息退化为无信息占位。 */
function extractPostText(content: Record<string, unknown>, messageId: string): string {
  const body = extractPostBodyText(content);
  const files = collectPostFiles(content).map(
    (file) => `[文件:${file.fileName ?? '未知文件'} msg=${messageId} file_key=${file.fileKey}]`,
  );
  const folders = collectPostFolderNames(content).map((name) => `[文件夹:${name}]`);
  const fileLines = [...files, ...folders].join('\n');
  if (fileLines === '') return body;
  return body === '' ? fileLines : `${body}\n${fileLines}`;
}

function collectText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (node != null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    // 图片/视频/表情输出占位符（而非丢弃），让 Agent 知道消息中存在媒体；
    // 图片本体由 downloadMedia / prewarmGroupMedia 按 imageKeys 下载注入。
    if (record.tag === 'img') return ' [图片] ';
    if (record.tag === 'media') return ' [视频] ';
    if (record.tag === 'emotion') return ' ';
    // 有 user_name 时直接写 @姓名。这样普通入站和引用不用再靠 mentions 二次替换，
    // 也不会把 @_user_1 和后文「0点」粘成 @_user_10。没有姓名时才留占位符，并加零宽分隔。
    if (record.tag === 'at') {
      const userName = typeof record.user_name === 'string' ? record.user_name.trim() : '';
      if (userName !== '') return `@${userName}`;
      const userId = typeof record.user_id === 'string' ? record.user_id : '';
      if (userId.startsWith('@_user_')) return `${userId}\u200b`;
      return '';
    }
    const own = typeof record.text === 'string' ? record.text : '';
    return own + collectText(record.content);
  }
  return '';
}

/** 富文本（post）内容里的图片键：递归收集 img 元素的 image_key。入站预下载与合并转发展开共用同一套收集。 */
export function collectPostImageKeys(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(collectPostImageKeys);
  if (node == null || typeof node !== 'object') return [];
  const record = node as Record<string, unknown>;
  if (record.tag === 'img' && typeof record.image_key === 'string' && record.image_key !== '') return [record.image_key];
  return Object.values(record).flatMap(collectPostImageKeys);
}

/**
 * post 多文件消息（一次发送多个文件）的文件项：读 content 顶层的 `files` 数组
 * （实测结构 `{"content":[[]],"files":[{"file_key":"file_v3_...","file_name":"a.pptx","is_folder":false}]}`）。
 * 文件夹项（is_folder=true）不参与下载。入站预下载、详情兜底与下载工具共用同一套收集。
 */
export function collectPostFiles(node: unknown): FeishuPostFileItem[] {
  if (node == null || typeof node !== 'object' || Array.isArray(node)) return [];
  const files = (node as Record<string, unknown>).files;
  if (!Array.isArray(files)) return [];
  const items: FeishuPostFileItem[] = [];
  for (const entry of files) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.is_folder === true) continue;
    if (typeof record.file_key !== 'string' || record.file_key === '') continue;
    items.push({ fileKey: record.file_key, fileName: typeof record.file_name === 'string' ? record.file_name : null });
  }
  return items;
}

/** post 多文件消息里的文件夹项名字（is_folder=true）：不可下载，仅生成占位让 Agent/用户知道消息里有文件夹。 */
function collectPostFolderNames(node: unknown): string[] {
  if (node == null || typeof node !== 'object' || Array.isArray(node)) return [];
  const files = (node as Record<string, unknown>).files;
  if (!Array.isArray(files)) return [];
  const names: string[] = [];
  for (const entry of files) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.is_folder !== true) continue;
    names.push(typeof record.file_name === 'string' && record.file_name !== '' ? record.file_name : '未知文件夹');
  }
  return names;
}

/** 飞书对无法透出原始卡片 JSON 时返回的降级文案（receive 事件 / 详情接口均可能出现）。 */
export const FEISHU_CARD_UPGRADE_FALLBACK = '请升级至最新版本客户端，以查看内容';

/** 卡片消息（多为机器人回复）：遍历卡片 JSON 收集文本元素，失败退化为占位。 */
function extractInteractiveText(content: Record<string, unknown>): string {
  const parts: string[] = [];
  walkCardContent(content, parts);
  const text = parts.join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_#`>~-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text === '' ? '[卡片消息]' : text.slice(0, 2000);
}

/**
 * 递归遍历卡片 JSON 提取文本。兼容两种卡片结构：
 * - 经典卡片（schema 1.0）：elements[] 下 div.text（lark_md/plain_text）与 markdown 元素的 content；
 * - 新版卡片（schema 2.0）：header.title.content 与 body.elements[] 下 markdown 元素的 content。
 */
function walkCardContent(node: unknown, parts: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) walkCardContent(item, parts);
    return;
  }
  if (node == null || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  const tag = typeof record.tag === 'string' ? record.tag : '';
  if (tag === 'img' || tag === 'media' || tag === 'emotion') return;
  if ((tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') && typeof record.content === 'string') {
    if (record.content.trim() !== '' && record.content !== FEISHU_CARD_UPGRADE_FALLBACK) parts.push(record.content);
    return;
  }
  if (typeof record.content === 'string' && record.content.trim() !== '' && record.content !== FEISHU_CARD_UPGRADE_FALLBACK) {
    parts.push(record.content);
    return;
  }
  if (typeof record.text === 'string' && record.text.trim() !== '' && record.text !== FEISHU_CARD_UPGRADE_FALLBACK) {
    parts.push(record.text);
    return;
  }
  for (const value of Object.values(record)) walkCardContent(value, parts);
}
