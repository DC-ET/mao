import { createHash } from 'node:crypto';
import { harnessLog } from '../harness/log.js';
import type { MemoryHint } from './types.js';
import type { MemorySnapshotRepository } from './memory-snapshot.repository.js';

/** 快照身份：注入跟随运行身份（技术方案 2026-11-04 D5），两条都参与命中校验。 */
export interface MemorySnapshotIdentity {
  userId: number;
  projectKey: string | null;
}

/** 与 prompt-prefix-monitor 同口径的 sha256，排障时两侧 hash 可直接对比。 */
function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * 快照 JSON 反序列化并做最小结构校验；异常（手工改库、半截写入）返回 null 按未命中处理，
 * 由下一次 resolve 用实时查询结果覆盖修复。
 */
function parseHints(json: string): MemoryHint[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  for (const item of parsed) {
    if (item == null || typeof item !== 'object') return null;
    const hint = item as Record<string, unknown>;
    if (typeof hint.content !== 'string') return null;
    if (hint.scope !== 'USER' && hint.scope !== 'PROJECT') return null;
  }
  return parsed as MemoryHint[];
}

/**
 * 会话级长期记忆快照（提示词前缀缓存稳定化）。
 *
 * 「长期记忆」节位于 system prompt 中部，只要变一个字节，其后的 system 尾部、工具定义与
 * 全部历史消息都要重算。记忆库在会话进行中会被自动抽取 / 用户编辑改动，因此把首次注入的
 * 结果在会话维度冻结：同一会话内后续轮次一律用快照（不再查 memory_item），新会话首次执行、
 * 压缩提交成功后重新冻结。与 WorkspaceRulesSnapshotService 同一套范式。
 */
export class MemorySnapshotService {
  constructor(private readonly repo: MemorySnapshotRepository) {}

  /**
   * 取本次请求应注入的长期记忆。
   *
   * - 命中且身份（userId / projectKey）一致 → 用快照内容，即使记忆库已变
   * - 未命中 / 身份不一致 / 快照 JSON 异常 → 调 load() 实时查询并覆盖写回（空数组也落库，
   *   这样「首轮无记忆、后续抽出新记忆」同样不会改动本会话的前缀）
   */
  async resolve(
    sessionId: number,
    identity: MemorySnapshotIdentity,
    load: () => Promise<MemoryHint[]>,
  ): Promise<MemoryHint[]> {
    const projectKey = identity.projectKey ?? '';
    const existing = await this.repo.selectBySessionId(sessionId);
    if (existing != null && existing.userId === identity.userId && existing.projectKey === projectKey) {
      const pinned = parseHints(existing.memoriesJson);
      if (pinned != null) return pinned;
    }
    const hints = await load();
    const memoriesJson = JSON.stringify(hints);
    await this.repo.upsert({
      sessionId,
      userId: identity.userId,
      projectKey,
      memoriesJson,
      memoriesHash: hashText(memoriesJson),
    });
    harnessLog('info', `memory snapshot pinned session=${sessionId} userId=${identity.userId}`
      + ` projectKey=${projectKey === '' ? '-' : projectKey} count=${hints.length}`);
    return hints;
  }

  /** 压缩提交成功后解冻：下一轮重新查库并落库，让新记忆在本会话尽快生效。 */
  async invalidate(sessionId: number): Promise<void> {
    const deleted = await this.repo.deleteBySessionId(sessionId);
    if (deleted > 0) {
      harnessLog('info', `memory snapshot invalidated session=${sessionId} reason=compaction-committed`);
    }
  }

  /** 会话删除 / 边路会话提升时物理删行。 */
  async deleteBySessionId(sessionId: number): Promise<void> {
    await this.repo.deleteBySessionId(sessionId);
  }
}
