import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { WorkspaceChannel, WorkspaceChatType } from '@mao/contracts';

/**
 * 通道（飞书 / 钉钉）入站会话的工作区目录名。
 *
 * 宿主机生成侧（create-app 的 resolveFeishuChatWorkspace、dingtalk/workspace.ts）与
 * 容器挂载清单（container-mount-planner 的会话工作区校验）必须共用同一份字面量：
 * 挂载清单按此前缀决定"哪些越出每用户根的会话工作区可以挂进容器"，两侧一旦漂移，
 * docker 模式下通道会话的工作区就会静默失效（容器内目录不存在）。
 *
 * 布局：{workspaceRoot}/feishu-chat/{accountId}/{leaf}，leaf 为群聊 chatId 或
 * private-{userId}；钉钉同构（botId / p2p-{userId}|conversationId）。
 * 群聊工作区由同群多个 mao 用户的会话按设计共享，私聊工作区按 mao 用户隔离。
 */
export const FEISHU_CHAT_DIR = 'feishu-chat';
export const DINGTALK_CHAT_DIR = 'dingtalk-chat';

/** 私聊工作区 leaf：飞书 private-{userId} / 钉钉 p2p-{userId}，捕获组为 mao 用户 id。 */
const PRIVATE_LEAF_RE = /^(?:private|p2p)-(\d+)$/;

/** 通道目录名 → 通道类型（parseChannelWorkspace 与前端标签共用同一映射）。 */
const CHANNEL_BY_DIR: Record<string, WorkspaceChannel> = {
  [FEISHU_CHAT_DIR]: 'feishu',
  [DINGTALK_CHAT_DIR]: 'dingtalk',
};

export interface ChannelWorkspaceRef {
  channel: WorkspaceChannel;
  /** 机器人账号 id（飞书 app_id / 钉钉 botId）。 */
  accountId: string;
  /** 目录名：群 chatId / conversationId，或 private-{userId} / p2p-{userId}。 */
  leaf: string;
  chatType: WorkspaceChatType;
  /** 私聊工作区的 mao 归属用户 id；群聊为 null（按设计多人共享，无单一归属）。 */
  ownerUserId: number | null;
}

/** 通道会话工作区根（相对 workspaceRoot 的一级子目录）。 */
export function channelWorkspaceRoots(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot);
  return [path.join(root, FEISHU_CHAT_DIR), path.join(root, DINGTALK_CHAT_DIR)];
}

/**
 * 是否位于某个通道工作区根之下、且是 {account}/{leaf} 两级及以上的具体工作区。
 * depth >= 2 是硬约束：挂整个通道根或某个账号目录会把其他用户的私聊工作区
 * 一起带进容器，破坏每用户隔离。
 */
export function isChannelWorkspace(workspace: string, workspaceRoot: string): boolean {
  return parseChannelWorkspace(workspace, workspaceRoot) != null;
}

/**
 * 解析通道工作区路径（总览枚举 / 归属校验 / 挂载校验共用）：
 * 必须是 {workspaceRoot}/{feishu-chat|dingtalk-chat}/{accountId}/{leaf} 两级及以上，
 * 否则返回 null（通道根本体、账号级目录、每用户根内路径、无关路径均不算）。
 * 群 leaf 无单一归属（ownerUserId = null）；私聊 leaf 的捕获组即归属用户 id。
 */
export function parseChannelWorkspace(workspace: string, workspaceRoot: string): ChannelWorkspaceRef | null {
  const resolved = path.resolve(workspace);
  const root = path.resolve(workspaceRoot);
  for (const [dir, channel] of Object.entries(CHANNEL_BY_DIR)) {
    const rel = path.relative(path.resolve(root, dir), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const segments = rel.split(path.sep);
    if (segments.length < 2) continue;
    const privateLeaf = PRIVATE_LEAF_RE.exec(segments[1]!);
    return {
      channel,
      accountId: segments[0]!,
      leaf: segments[1]!,
      chatType: privateLeaf ? 'private' : 'group',
      ownerUserId: privateLeaf ? Number(privateLeaf[1]) : null,
    };
  }
  return null;
}

/** 目录 leaf 是 encodeURIComponent 后的落盘名，还原通道原始 id（非法编码原样返回）。 */
export function decodeChannelWorkspaceSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * 通道工作区对应的会话 projectKey（与通道入站建会话的生成口径一致）：
 * 飞书群 feishu-chat-{accountId}-{chatId} / 私聊 feishu-{accountId}-private-{uid}；
 * 钉钉群 dingtalk-chat-{botId}-{conversationId} / 私聊 dingtalk-{botId}-private-{uid}。
 *
 * chatType 由 parseChannelWorkspace 的 PRIVATE_LEAF_RE 判定，避免群 id 恰好以
 * private-/p2p- 开头时拼错 key；目录名（accountId/leaf）是 encodeURIComponent 后的
 * 落盘名，这里统一解码后再拼。
 */
export function channelWorkspaceProjectKey(
  ref: Pick<ChannelWorkspaceRef, 'channel' | 'accountId' | 'chatType'>,
  leaf: string,
): string {
  const accountId = decodeChannelWorkspaceSegment(ref.accountId);
  const decodedLeaf = decodeChannelWorkspaceSegment(leaf);
  // 私聊 leaf 的通道前缀按目录实际前缀剥离（private-/p2p- 都可能出现在异常落盘目录里），
  // 不能按当前通道固定长度切，否则会拼出 private-ate-7 这类畸形 key。
  const privateUserId = decodedLeaf.replace(/^(?:private|p2p)-/, '');
  if (ref.channel === 'feishu') {
    return ref.chatType === 'private'
      ? `feishu-${accountId}-private-${privateUserId}`
      : `feishu-chat-${accountId}-${decodedLeaf}`;
  }
  return ref.chatType === 'private'
    ? `dingtalk-${accountId}-private-${privateUserId}`
    : `dingtalk-chat-${accountId}-${decodedLeaf}`;
}

/** 通道工作区目录（含解析出的通道上下文），新建会话的工作区下拉与总览共用同一可见性口径。 */
export interface VisibleChannelWorkspaceDir {
  path: string;
  leaf: string;
  ref: Pick<ChannelWorkspaceRef, 'channel' | 'accountId' | 'chatType'>;
}

/** 用户会话工作区集合是否命中目录（精确或位于目录之内），与 SQL 前缀口径一致。 */
function hasSessionUnder(workspaces: Iterable<string>, dir: string): boolean {
  for (const workspace of workspaces) {
    if (workspace === dir || workspace.startsWith(dir + path.sep)) return true;
  }
  return false;
}

/**
 * 枚举本人可见的通道工作区 {accountId}/{leaf} 二级目录（符号链接/非目录逐级跳过）：
 * 私聊只留本人 leaf，群聊只留本人有会话参与过的（群目录多人共享，参与性是「与我有关」的判定）。
 */
export function listVisibleChannelWorkspaceDirs(
  workspaceRoot: string,
  userId: number,
  userWorkspaces: Iterable<string>,
): VisibleChannelWorkspaceDir[] {
  const workspaces = userWorkspaces instanceof Set ? userWorkspaces : new Set(userWorkspaces);
  const dirs: VisibleChannelWorkspaceDir[] = [];
  for (const channelRoot of channelWorkspaceRoots(workspaceRoot)) {
    if (!existsSync(channelRoot)) continue;
    let accounts: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>;
    try {
      accounts = readdirSync(channelRoot, { withFileTypes: true }).map(d => ({
        name: d.name,
        isDirectory: d.isDirectory(),
        isSymbolicLink: d.isSymbolicLink(),
      }));
    } catch {
      continue;
    }
    for (const account of accounts) {
      if (account.isSymbolicLink || !account.isDirectory) continue;
      const accountDir = path.join(channelRoot, account.name);
      let leaves: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }>;
      try {
        leaves = readdirSync(accountDir, { withFileTypes: true }).map(d => ({
          name: d.name,
          isDirectory: d.isDirectory(),
          isSymbolicLink: d.isSymbolicLink(),
        }));
      } catch {
        continue;
      }
      for (const leaf of leaves) {
        if (leaf.isSymbolicLink || !leaf.isDirectory) continue;
        const dir = path.join(accountDir, leaf.name);
        const ref = parseChannelWorkspace(dir, workspaceRoot);
        if (ref == null) continue;
        if (ref.chatType === 'private' && ref.ownerUserId !== userId) continue;
        if (ref.chatType === 'group' && !hasSessionUnder(workspaces, dir)) continue;
        dirs.push({
          path: dir,
          leaf: leaf.name,
          ref: { channel: ref.channel, accountId: ref.accountId, chatType: ref.chatType },
        });
      }
    }
  }
  return dirs;
}
