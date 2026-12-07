import type { FeishuChatType, FeishuEventHeader, FeishuNormalizedMessage, FeishuPostFileItem } from './types.js';
import { collectPostFiles, collectPostImageKeys, describeMessageText, extractPostBodyText, FEISHU_CARD_UPGRADE_FALLBACK } from './message-detail.js';

export function normalizeFeishuEvent(input: unknown, botOpenId?: string): FeishuNormalizedMessage | null {
  const root = asRecord(input);
  // Lark SDK 的 EventDispatcher 会把 v2 事件的 header/event 展开到顶层（无 header 对象），
  // 因此同时兼容标准信封格式（root.header）与 SDK 展开格式（root.app_id / root.event_id ...）。
  const header = normalizeHeader(root.header) ?? normalizeHeader(root);
  const event = asRecord(root.event ?? root);
  const message = asRecord(event.message);
  if (Object.keys(message).length === 0 && typeof event.message !== 'object') return null;

  const sender = asRecord(event.sender);
  const senderId = firstString(asRecord(sender.sender_id).open_id, asRecord(sender.sender_id).user_id, sender.open_id, event.open_id);
  const senderUnionId = firstString(asRecord(sender.sender_id).union_id, sender.union_id, event.union_id);
  const chatType = normalizeChatType(firstString(message.chat_type, event.chat_type));
  const content = parseContent(message.content ?? event.content);
  const mentionItems = extractMentionItems(message.mentions ?? event.mentions);
  const mentions = mentionItems.map((item) => item.id ?? item.key).filter((id): id is string => id != null);
  const appId = header?.appId ?? null;
  // 飞书 im.message.receive_v1 事件体不含 is_at_me 字段，群聊 @机器人必须通过
  // mentions 中携带的身份确认。识别顺序：
  // 1. mention key 直接等于应用 id（cli_xxx，旧格式）；
  // 2. botOpenId（/bot/v3/info 获取）与 mention 的 open_id/union_id/key 精确匹配
  //    （线上实测事件中 @机器人 的 mention id 即该机器人应用的 open_id）；
  // 3. mentioned_type 标记为 bot/app 的提及：key 是 cli_ id 时精确比较应用身份；
  //    key 为 @_user_N 等无法识别形态时，身份比对已由第 2 步完成——botOpenId 已知
  //    而未匹配，说明 @ 的是群里其他机器人，不得触发；仅当 botOpenId 未知（获取
  //    失败/连接初期竞态）无法判断时才兜底命中，避免回归 @机器人全部漏判；
  // 4. 仅当 app_id 缺失（极端格式）时，以 key 的 cli_ 前缀作为兜底。
  const isBotMentionItem = (item: MentionItem): boolean => {
    if (appId != null && item.key === appId) return true;
    if (botOpenId != null && (item.id === botOpenId || item.unionId === botOpenId || item.key === botOpenId)) return true;
    if (item.mentionedType === 'bot' || item.mentionedType === 'app') {
      if (appId != null && item.key != null && item.key.startsWith('cli_')) return item.key === appId;
      return botOpenId == null;
    }
    if (appId == null) return item.key != null && item.key.startsWith('cli_');
    return false;
  };
  const botMentionItems = mentionItems.filter(isBotMentionItem);
  const isBotMentioned = botMentionItems.length > 0
    || (isStrictTrue(message.is_at_me ?? event.is_at_me) && mentions.length > 0);
  // 命中本机器人的提及展示名：群 `/new` 指令识别需要从正文剥掉 @机器人名。
  // is_at_me 兜底命中（身份无法确认）时名单为空 → 指令匹配失败当普通消息，安全默认。
  const botMentionNames = botMentionItems
    .map((item) => item.name)
    .filter((name): name is string => name != null && name !== '');
    const messageType = firstString(message.message_type, event.message_type) ?? 'text';
    const media = extractMedia(messageType, content);
    const messageId = firstString(message.message_id, event.message_id) ?? null;
    // post 没有顶层 text。先抽出富文本（at 上有姓名则已是 @姓名），再用 mentions 补没有姓名的占位符。
    let text = replaceMentionKeys(extractText(content, message.text ?? event.text), mentionItems);
    if (text.trim() === '' && messageType === 'post' && content != null && typeof content === 'object' && !Array.isArray(content)) {
      text = replaceMentionKeys(describeMessageText('post', content as Record<string, unknown>, messageId ?? '未知'), mentionItems).trim();
    }
    return {
      eventId: firstString(header?.eventId, root.event_id, event.event_id) ?? null,
      messageId,
      parentId: firstString(message.parent_id, event.parent_id) ?? null,
      rootId: firstString(message.root_id, event.root_id) ?? null,
      // 事件不保证按创建顺序投递（实测合并转发可迟到 20s+），保留创建时间供乱序判定。
      createTime: firstString(message.create_time, event.create_time) ?? null,
      threadId: firstString(message.thread_id, event.thread_id) ?? null,
      chatId: firstString(message.chat_id, event.chat_id) ?? null,
      chatType,
      senderId: senderId ?? null,
      senderUnionId: senderUnionId ?? null,
      senderType: firstString(sender.sender_type, event.sender_type) ?? null,
      messageType,
      imageKey: media.imageKey ?? null,
      imageKeys: media.imageKeys,
      fileKey: media.fileKey ?? null,
      fileName: media.fileName ?? null,
      postFiles: media.postFiles ?? null,
      // 文本中的 @提及 是 @_user_N 占位符，需用 mentions 的姓名还原，否则 Agent 不知道 @ 的是谁。
      text,
      mentions,
      botMentionNames,
      isBotMentioned,
      content,
      rawEvent: input,
      header,
    };
}

function normalizeHeader(value: unknown): FeishuEventHeader | undefined {
  const h = asRecord(value);
  if (Object.keys(h).length === 0) return undefined;
  return {
    eventId: firstString(h.event_id), eventType: firstString(h.event_type), createTime: firstString(h.create_time),
    tenantKey: firstString(h.tenant_key), appId: firstString(h.app_id), token: firstString(h.token),
  };
}

function normalizeChatType(value: string | undefined): FeishuChatType {
  if (value === 'p2p' || value === 'private') return 'p2p';
  if (value === 'group') return 'group';
  return 'unknown';
}

function parseContent(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {};
  try { return JSON.parse(value); } catch { return value; }
}

function extractText(content: unknown, fallback: unknown): string {
  // 飞书对无法透出原始卡片 JSON 的 interactive 消息会把 content 降级为
  // {"text":"请升级至最新版本客户端，以查看内容"}；此文案无信息量，视为空文本走占位符生成，
  // 否则会原样落入群消息日志并污染【群内最近消息】。
  if (typeof content === 'string') return content === FEISHU_CARD_UPGRADE_FALLBACK ? '' : content;
  const record = asRecord(content);
  const text = firstString(record.text, fallback) ?? '';
  return text === FEISHU_CARD_UPGRADE_FALLBACK ? '' : text;
}

interface MentionItem { key?: string | null; id?: string | null; unionId?: string | null; name?: string | null; mentionedType?: string | null; }

function extractMentionItems(value: unknown): MentionItem[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = asRecord(item);
    const id = asRecord(record.id);
    return {
      key: firstString(record.key),
      id: firstString(id.open_id, id.user_id, record.id),
      unionId: firstString(id.union_id),
      name: firstString(record.name),
      mentionedType: firstString(record.mentioned_type),
    };
  });
}

/** 将文本中的 @_user_N 占位符替换为 @姓名（含 @机器人），还原真实提及对象。入站与合并转发摘录共用。 */
export function replaceMentionKeys(text: string, mentionItems: Array<{ key?: string | null; name?: string | null }>): string {
  if (text === '' || mentionItems.length === 0) return text;
  const items = mentionItems.filter((item): item is { key: string; name: string } =>
    item.key != null && item.key !== '' && item.name != null && item.name !== '');
  if (items.length === 0) return text;
  const known = new Set(items.map((item) => item.key));
  // 先换更长的 key。短 key 只有在当前位置正好是另一个已知更长 key 的前缀时才跳过，
  // 后面仅仅是正文里的数字（如 @_user_13月报表）仍然要替换。
  const sorted = [...items].sort((a, b) => b.key.length - a.key.length);
  let replaced = text;
  for (const item of sorted) {
    replaced = replaceOneMention(replaced, item.key, item.name, known);
  }
  return replaced;
}

function replaceOneMention(text: string, key: string, name: string, known: Set<string>): string {
  let cursor = 0;
  let next = '';
  while (cursor < text.length) {
    const index = text.indexOf(key, cursor);
    if (index < 0) {
      next += text.slice(cursor);
      break;
    }
    next += text.slice(cursor, index);
    const after = index + key.length;
    if (isPrefixOfLongerMention(text, index, key, known)) {
      next += key;
      cursor = after;
      continue;
    }
    next += `@${name}`;
    // at 与后文之间的零宽分隔只在成功替换时去掉，避免 @_user_1 和「0点」粘成更长的 key。
    cursor = after + (text.charCodeAt(after) === 0x200b ? 1 : 0);
  }
  return next;
}

function isPrefixOfLongerMention(text: string, index: number, key: string, known: Set<string>): boolean {
  let end = index + key.length;
  while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) end += 1;
  if (end === index + key.length) return false;
  const longer = text.slice(index, end);
  return longer !== key && known.has(longer);
}

function extractMedia(messageType: string, content: unknown): { imageKey?: string; imageKeys?: string[]; fileKey?: string; fileName?: string; postFiles?: FeishuPostFileItem[] } {
  const record = asRecord(content);
  if (messageType === 'image') return { imageKey: firstString(record.image_key), imageKeys: [firstString(record.image_key)].filter((k): k is string => k != null) };
  // 图片+文字在飞书以富文本（post）发送：递归收集 img 元素的 image_key，否则 Agent 收不到图。
  // 一次发送多个文件同样是 post（文件在顶层 files 数组），与正文元素互斥/并存，一并收集。
  if (messageType === 'post') {
    const imageKeys = collectPostImageKeys(record.content);
    const postFiles = collectPostFiles(record);
    return {
      ...(imageKeys.length > 0 ? { imageKey: imageKeys[0], imageKeys } : {}),
      ...(postFiles.length > 0 ? { postFiles } : {}),
    };
  }
  if (messageType === 'file') return { fileKey: firstString(record.file_key), fileName: firstString(record.file_name) };
  // sticker（表情包）媒体键同为 file_key（实测 v3_ 前缀）；落库供下载工具识别消息类型。
  if (messageType === 'sticker') return { fileKey: firstString(record.file_key) };
  return {};
}

/** 入站消息待下载图片 key 列表：独立图片消息取 image_key；post 富文本取全部内嵌 img（图片+文字场景）。 */
export function inboundImageKeys(event: Pick<FeishuNormalizedMessage, 'messageType' | 'imageKey' | 'imageKeys'>): string[] {
  if (event.messageType === 'image') return event.imageKeys ?? (event.imageKey != null ? [event.imageKey] : []);
  if (event.messageType === 'post') return event.imageKeys ?? [];
  return [];
}

/** 入站消息待下载文件项：单文件消息取顶层 file_key；post 多文件消息（一次发多个文件）取内嵌 files。 */
export function inboundFileItems(
  event: Pick<FeishuNormalizedMessage, 'messageType' | 'fileKey' | 'fileName' | 'postFiles'>,
): FeishuPostFileItem[] {
  if (event.messageType === 'file') {
    return event.fileKey != null ? [{ fileKey: event.fileKey, fileName: event.fileName ?? null }] : [];
  }
  if (event.messageType === 'post') return event.postFiles ?? [];
  return [];
}

/**
 * 纯附件消息（只下载/落库、不触发 Agent）：单文件消息，或「只有文件、没有正文」的 post。
 * post 的 text 已包含文件占位（非空），是否有正文必须回看原始 content。
 */
export function isInboundAttachmentOnly(
  event: Pick<FeishuNormalizedMessage, 'messageType' | 'fileKey' | 'fileName' | 'postFiles' | 'content'>,
): boolean {
  if (event.messageType === 'file') return true;
  if (event.messageType !== 'post') return false;
  if (inboundFileItems(event).length === 0) return false;
  const record = event.content != null && typeof event.content === 'object' && !Array.isArray(event.content)
    ? event.content as Record<string, unknown>
    : {};
  return extractPostBodyText(record) === '';
}

function asRecord(value: unknown): Record<string, any> {
  return value != null && typeof value === 'object' ? value as Record<string, any> : {};
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

function isStrictTrue(value: unknown): boolean {
  return value === true;
}

/**
 * 飞书 create_time → 毫秒时间戳。飞书事件与消息详情接口均为毫秒字符串；
 * 兼容秒级来源（< 1e12 时 ×1000），非法值返回 null（调用方按「无法判定」处理，安全侧）。
 */
export function feishuCreateTimeMs(value: string | number | null | undefined): number | null {
  if (value == null || value === '') return null;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : raw;
}
