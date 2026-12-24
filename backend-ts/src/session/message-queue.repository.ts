import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import type { MessageQueue } from './types.js';
import { MessageRepository } from './session.repository.js';
import { toStoredContentJson } from './session-vo.js';

/** 由协调器在持有父锁的释放事务内调用。只回收尚未交给 RUNNING 续跑的本轮认领。 */
export async function recoverQueueClaim(tx: Db, sid: number, runId: string): Promise<void> {
  const row = await tx.queryOne<{ id: number; claimedMessageId: number | null }>(
    `SELECT id, claimed_message_id FROM message_queue WHERE session_id=? AND claimed_run_id=?
      AND status='CLAIMED' AND deleted=0 FOR UPDATE`, [sid, runId]);
  if (!row) return;
  if (row.claimedMessageId != null) {
    await tx.execute(`UPDATE message SET deleted=1 WHERE id=? AND session_id=? AND role='USER' AND deleted=0`,
      [row.claimedMessageId, sid]);
  }
  await tx.execute(`UPDATE message_queue SET status='PENDING', claimed_run_id=NULL, claimed_message_id=NULL
    WHERE id=? AND session_id=? AND claimed_run_id=? AND status='CLAIMED'`, [row.id, sid, runId]);
  await tx.execute('UPDATE session SET dispatch_revision=dispatch_revision+1 WHERE id=?', [sid]);
}

export class MessageQueueRepository {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: (tx: MessageQueueRepository) => Promise<T>): Promise<T> {
    return this.db.transaction((txDb) => fn(new MessageQueueRepository(txDb)));
  }

  /** 父锁先于队列行。调度预约在另一短事务提交，领取时在父锁内核对归属。 */
  async lockSession(sessionId: number, runId?: string, restoring = false): Promise<boolean> {
    const owner = runId == null ? '' : ' AND active_run_id = ?';
    // 停止后原 run 仍持有预约直到 finally：只准归还原项，不准再取新项。
    const notStopped = runId == null || restoring ? '' : ' AND NOT (active_run_id <=> stopped_run_id)';
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`session\` WHERE id = ? AND ${notDeleted()}${owner}${notStopped} FOR UPDATE`,
      runId == null ? [sessionId] : [sessionId, runId],
    );
    return row != null;
  }

  async claim(item: MessageQueue, runId: string): Promise<void> {
    const result = await this.db.execute(`UPDATE message_queue SET status='CLAIMED', claimed_run_id=?
      WHERE id=? AND session_id=? AND status='PENDING' AND deleted=0`, [runId, item.id, item.sessionId]);
    if (result.affectedRows !== 1) throw new Error('队列项已被消费或删除');
    item.status = 'CLAIMED';
  }

  /** 父锁后再锁认领行；写 USER 与回填 id 不允许分两次提交。 */
  async saveClaimedMessage(sid: number, queueId: number, runId: string, content: unknown): Promise<{ id: number }> {
    const row = await this.db.queryOne<{ claimedMessageId: number | null; userId: number | null }>(
      `SELECT claimed_message_id, user_id FROM message_queue WHERE id=? AND session_id=? AND claimed_run_id=?
       AND status='CLAIMED' AND deleted=0 FOR UPDATE`, [queueId, sid, runId]);
    if (!row) throw new Error('队列认领已失效');
    if (row.claimedMessageId != null) return { id: row.claimedMessageId };
    const id = await new MessageRepository(this.db).insert({
      sessionId: sid, role: 'USER', content: toStoredContentJson(content), tokenCount: 0,
      senderUserId: row.userId ?? null,
    });
    await this.db.execute('UPDATE message_queue SET claimed_message_id=? WHERE id=?', [id, queueId]);
    await this.db.execute('UPDATE session SET updated_at=NOW() WHERE id=?', [sid]);
    return { id };
  }

  /** 交接点：事务前崩溃归还原项，事务后崩溃由 RUNNING 恢复器续跑同一条 USER。 */
  async startClaimedMessage(sid: number, runId: string): Promise<void> {
    const result = await this.db.execute(`UPDATE message_queue SET status='DELETED' WHERE session_id=?
      AND claimed_run_id=? AND status='CLAIMED' AND claimed_message_id IS NOT NULL AND deleted=0`, [sid, runId]);
    if (result.affectedRows !== 1) throw new Error('队列认领已失效或消息尚未保存');
    await this.db.execute(`UPDATE session SET phase='RUNNING', started_at=COALESCE(started_at,NOW()),
      last_activity_at=NOW(), dispatch_revision=dispatch_revision+1 WHERE id=?`, [sid]);
  }

  recoverClaim(sid: number, runId: string): Promise<void> {
    return recoverQueueClaim(this.db, sid, runId);
  }

  async bumpRevision(sessionId: number): Promise<void> {
    await this.db.execute('UPDATE `session` SET dispatch_revision = dispatch_revision + 1 WHERE id = ?', [sessionId]);
  }

  findLastPendingForUpdate(sessionId: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order DESC, id DESC LIMIT 1 FOR UPDATE`,
      [sessionId],
    );
  }

  findFirstPendingForUpdate(sessionId: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order ASC, id ASC LIMIT 1 FOR UPDATE`,
      [sessionId],
    );
  }

  findById(id: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(`SELECT * FROM message_queue WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  findByIdForUpdate(id: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE id = ? AND ${notDeleted()} FOR UPDATE`,
      [id],
    );
  }

  async insert(item: MessageQueue): Promise<number> {
    const id = await this.db.insert('message_queue', {
      sessionId: item.sessionId,
      userId: item.userId,
      content: item.content,
      images: item.images,
      sortOrder: item.sortOrder,
      status: item.status ?? 'PENDING',
      scheduledTaskId: item.scheduledTaskId ?? null,
        sourceType: item.sourceType ?? null,
        openTriggerId: item.openTriggerId ?? null,
        openCallLogId: item.openCallLogId ?? null,
        signalWatcherId: item.signalWatcherId ?? null,
        signalSingleTriggeredAt: item.signalSingleTriggeredAt ?? null,
        signalInterrupt: item.signalInterrupt ?? 0,
        deleted: 0,
    });
    item.id = id;
    return id;
  }

  /**
   * 合并追加专用（技术方案 2026-12-15 §4.1）：只改正文与单条时间，条件更新把并发认领、
   * 删除、改来源挡在外面。返回受影响行数，调用方必须校验为 1，异常回滚而非再插一条。
   */
  async updateSignalContent(
    id: number,
    sessionId: number,
    userId: number | null,
    watcherId: number,
    content: string,
    signalSingleTriggeredAt: string | null,
  ): Promise<number> {
    const result = await this.db.execute(
      `UPDATE message_queue SET content = ?, signal_single_triggered_at = ?
        WHERE id = ? AND session_id = ? AND user_id <=> ? AND source_type = 'SIGNAL'
          AND signal_watcher_id = ? AND status = 'PENDING' AND signal_interrupt = 0 AND ${notDeleted()}`,
      [content, signalSingleTriggeredAt, id, sessionId, userId, watcherId],
    );
    return result.affectedRows;
  }

  /**
   * 手动发送的锁内取最新行并认领（技术方案 2026-12-15 §4.2）：先读再单独 delete 会漏掉
   * 两步之间提交的追加段，此处读取与认领在同一行锁下完成。
   */
  async takeById(sessionId: number, queueId: number, runId?: string): Promise<MessageQueue | null> {
    const item = await this.findByIdForUpdate(queueId);
    if (!item || item.sessionId !== sessionId || item.status !== 'PENDING') return null;
    if (runId != null) await this.claim(item, runId);
    else {
      item.status = 'DELETED';
      await this.updateById(item);
    }
    return item;
  }

  async updateById(item: MessageQueue): Promise<void> {
    if (item.id == null) {
      return;
    }
    await this.db.updateById('message_queue', item.id, {
      content: item.content,
      images: item.images,
      sortOrder: item.sortOrder,
      status: item.status,
    });
  }

  findLastPending(sessionId: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order DESC, id DESC LIMIT 1`,
      [sessionId],
    );
  }

  findHeadPending(sessionId: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order ASC, id ASC LIMIT 1`,
      [sessionId],
    );
  }

  findNeighborUp(sessionId: number, sortOrder: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} AND sort_order < ? ORDER BY sort_order DESC, id DESC LIMIT 1`,
      [sessionId, sortOrder],
    );
  }

  findNeighborDown(sessionId: number, sortOrder: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} AND sort_order > ? ORDER BY sort_order ASC, id ASC LIMIT 1`,
      [sessionId, sortOrder],
    );
  }

  findNeighborUpForUpdate(sessionId: number, sortOrder: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} AND sort_order < ? ORDER BY sort_order DESC, id DESC LIMIT 1 FOR UPDATE`,
      [sessionId, sortOrder],
    );
  }

  findNeighborDownForUpdate(sessionId: number, sortOrder: number): Promise<MessageQueue | null> {
    return this.db.queryOne<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} AND sort_order > ? ORDER BY sort_order ASC, id ASC LIMIT 1 FOR UPDATE`,
      [sessionId, sortOrder],
    );
  }

  listPending(sessionId: number): Promise<MessageQueue[]> {
    return this.db.query<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order ASC, id ASC`,
      [sessionId],
    );
  }

  listPendingForUpdate(sessionId: number): Promise<MessageQueue[]> {
    return this.db.query<MessageQueue>(
      `SELECT * FROM message_queue WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()} ORDER BY sort_order ASC, id ASC FOR UPDATE`,
      [sessionId],
    );
  }

  async clearPending(sessionId: number): Promise<void> {
    await this.db.execute(
      `UPDATE message_queue SET status = 'DELETED' WHERE session_id = ? AND status = 'PENDING' AND ${notDeleted()}`,
      [sessionId],
    );
  }
}
