import type { SessionActivity } from './types.js';
import type { SessionActivityRepository } from './activity.repository.js';

const MAX_TARGET_LENGTH = 2048;
const MAX_SUMMARY_LENGTH = 512;

/** 播报历史封顶（2026-11-30 §3.7）：随消息首页返回的最近条数。压缩事件全量返回是因为低频，
 * 播报按执行次数累积必须设顶，防长生命周期会话把首屏载荷撑爆。 */
export const PROGRESS_NOTE_HISTORY_LIMIT = 200;

/** 播报行类型串（session_activity.type）：自由字符串列，无枚举约束。 */
export const PROGRESS_NOTE_ACTIVITY_TYPE = 'progress_note';

export class ActivityService {
  constructor(private readonly repo: SessionActivityRepository) {}

  record(sessionId: number, type: string, target: string | null, summary: string | null): Promise<SessionActivity>;
  record(
    sessionId: number,
    type: string,
    target: string | null,
    summary: string | null,
    detailJson: string | null,
    status: string | null,
    durationMs: number | null,
  ): Promise<SessionActivity>;
  async record(
    sessionId: number,
    type: string,
    target: string | null,
    summary: string | null,
    detailJson: string | null = null,
    status: string | null = null,
    durationMs: number | null = null,
  ): Promise<SessionActivity> {
    const activity: SessionActivity = {
      sessionId,
      type,
      target: truncate(target, MAX_TARGET_LENGTH),
      summary: truncate(summary, MAX_SUMMARY_LENGTH),
      detailJson,
      status: status ?? 'SUCCESS',
      durationMs,
    };
    await this.repo.insert(activity);
    return activity;
  }

  listBySession(sessionId: number, limit = 50): Promise<SessionActivity[]> {
    return this.repo.listBySession(sessionId, limit);
  }

  /**
   * 执行进展播报落库（技术方案 2026-11-30 §3.3）：type='progress_note'、target=null、
   * summary=播报文本（≤120 字，服务层再截 512 兜底）、detail_json={"anchorMsgId","round"}。
   * 在通知 listener 之前调用，保证实时事件携带 id；落库失败由调用方降级为 id=null（仅实时可见）。
   */
  async recordProgressNote(sessionId: number, text: string, anchorMsgId: number | null, round: number): Promise<{ id: number }> {
    const detailJson = JSON.stringify({ anchorMsgId, round });
    const activity = await this.record(sessionId, PROGRESS_NOTE_ACTIVITY_TYPE, null, text, detailJson, 'SUCCESS', null);
    return { id: activity.id ?? 0 };
  }

  /** 播报历史（§3.7）：按 id 倒序取最近 limit 条，供 /messages 首屏返回（VO 映射后升序给客户端）。 */
  listProgressNotes(sessionId: number, limit = PROGRESS_NOTE_HISTORY_LIMIT): Promise<SessionActivity[]> {
    return this.repo.selectBySessionAndType(sessionId, PROGRESS_NOTE_ACTIVITY_TYPE, limit);
  }

  /** 完整播报审计历史：按 id 游标向更早分页，多取一条用于判断是否还有下一页。 */
  async listProgressNotesPage(
    sessionId: number,
    beforeId: number | null = null,
    limit = 50,
  ): Promise<{ records: SessionActivity[]; nextBeforeId: number | null }> {
    const rows = beforeId == null
      ? await this.repo.selectBySessionAndType(sessionId, PROGRESS_NOTE_ACTIVITY_TYPE, limit + 1)
      : await this.repo.selectBySessionAndTypeBeforeId(sessionId, PROGRESS_NOTE_ACTIVITY_TYPE, beforeId, limit + 1);
    return {
      records: rows.slice(0, limit),
      nextBeforeId: rows.length > limit ? rows[limit - 1]?.id ?? null : null,
    };
  }
}

function truncate(s: string | null | undefined, max: number): string | null {
  if (s == null) {
    return null;
  }
  return s.length <= max ? s : s.slice(0, max);
}
