import type { Db } from '../../db/db.js';
import type { RunningSubagentExecutionRow, SubagentExecution } from '../../session/types.js';

import { assignLease, ChildLease, executionOwner, leaseDeadline } from './subagent-execution-lease.js';
import { current, lockParent, SubagentResultLedger } from './subagent-result-ledger.js';

export class SubagentExecutionMapper {
  readonly ledger: SubagentResultLedger;
  constructor(private readonly db: Db) { this.ledger = new SubagentResultLedger(db); }

  withDb(db: Db): SubagentExecutionMapper {
    return new SubagentExecutionMapper(db);
  }

  findById(id: number): Promise<SubagentExecution | null> {
    return this.db.queryOne<SubagentExecution>('SELECT * FROM subagent_execution WHERE id = ?', [id]);
  }

  findByIdForUpdate(id: number): Promise<SubagentExecution | null> {
    return this.db.queryOne<SubagentExecution>('SELECT * FROM subagent_execution WHERE id = ? FOR UPDATE', [id]);
  }

  async insert(row: SubagentExecution): Promise<number> {
    const id = await this.db.insert('subagent_execution', {
      parentSessionId: row.parentSessionId,
      parentEpoch: row.parentEpoch ?? 0,
      attemptNo: row.attemptNo ?? 1,
      runtimeUserId: row.runtimeUserId ?? null,
      childSessionId: row.childSessionId,
      agentType: row.agentType,
      invocationType: row.invocationType,
      parentToolCallId: row.parentToolCallId,
      deliveryStatus: row.deliveryStatus ?? 'PENDING',
      parentResultDeliveredAt: row.parentResultDeliveredAt ?? null,
      parentAssistantMessageId: row.parentAssistantMessageId ?? null,
      parentToolMessageId: row.parentToolMessageId ?? null,
      executionStartMessageId: row.executionStartMessageId ?? null,
      finalMessageId: row.finalMessageId ?? null,
      taskDescription: row.taskDescription,
      result: row.result ?? null,
      status: row.status ?? 'RUNNING',
      totalRounds: row.totalRounds ?? 0,
      totalPromptTokens: row.totalPromptTokens ?? 0,
      totalCompletionTokens: row.totalCompletionTokens ?? 0,
      totalToolCalls: row.totalToolCalls ?? 0,
      startedAt: row.startedAt ?? null,
      completedAt: row.completedAt ?? null,
    });
    row.id = id;
    await assignLease(this.db, row);
    return id;
  }

  keepAlive(row: SubagentExecution): ChildLease {
    return new ChildLease(this.db, { ...row });
  }

  async updateById(id: number, data: Partial<SubagentExecution>): Promise<void> {
    await this.db.updateById('subagent_execution', id, data);
  }

  findByChildSessionId(childSessionId: number): Promise<SubagentExecution | null> {
    return this.db.queryOne<SubagentExecution>(
      'SELECT * FROM subagent_execution WHERE child_session_id = ? ORDER BY id DESC LIMIT 1',
      [childSessionId],
    );
  }

  findRunningByChildSessionId(childSessionId: number): Promise<SubagentExecution | null> {
    return this.db.queryOne<SubagentExecution>(
      "SELECT * FROM subagent_execution WHERE child_session_id = ? AND status IN ('RUNNING', 'RECOVERING') ORDER BY id DESC LIMIT 1",
      [childSessionId],
    );
  }

  countByChildSessionId(childSessionId: number): Promise<number> {
    return this.db.queryOne<{ c: number }>(
      'SELECT COUNT(*) AS c FROM subagent_execution WHERE child_session_id = ?',
      [childSessionId],
    ).then((r) => Number(r?.c ?? 0));
  }

  countCompletedByChildSessionId(childSessionId: number): Promise<number> {
    return this.db.queryOne<{ c: number }>(
      "SELECT COUNT(*) AS c FROM subagent_execution WHERE child_session_id = ? AND status = 'COMPLETED'",
      [childSessionId],
    ).then((r) => Number(r?.c ?? 0));
  }

  listByParent(parentSessionId: number): Promise<SubagentExecution[]> {
    return this.db.query<SubagentExecution>(
      'SELECT * FROM subagent_execution WHERE parent_session_id = ? ORDER BY id DESC',
      [parentSessionId],
    );
  }

  /** 按父会话当前运行身份和代次，在同一快照中取进度及本次尝试的消息。 */
  visibleProgress(sid: number, taskId: number | null): Promise<SubagentExecution[]> {
    return this.db.query<SubagentExecution>(
      `SELECT e.id, e.child_session_id, e.agent_type, e.status, e.recovery_token,
              e.total_rounds, e.total_tool_calls, e.total_prompt_tokens, e.total_completion_tokens,
              CASE WHEN e.status IN ('RUNNING','RECOVERING') THEN
                (SELECT SUBSTR(m.content, 1, 2001) FROM message m
                  WHERE m.session_id = e.child_session_id AND m.id > e.execution_start_message_id
                    AND m.deleted = 0 AND m.role = 'ASSISTANT' AND TRIM(m.content) <> ''
                  ORDER BY m.id DESC LIMIT 1)
                ELSE SUBSTR(e.result, 1, 2001) END AS result
         FROM subagent_execution e
         JOIN session p ON p.id = e.parent_session_id AND p.deleted = 0 AND p.task_epoch = e.parent_epoch
        WHERE e.parent_session_id = ? AND e.runtime_user_id = COALESCE(p.last_runtime_user_id, p.user_id)
          AND e.invocation_type IN ('BACKGROUND','FOLLOWUP') ${taskId == null ? '' : 'AND e.id = ?'}
        ORDER BY e.id DESC`, taskId == null ? [sid] : [sid, taskId]);
  }

  /** 运行中的后台子代理：卡片展示用轻量查询，不读取 result 等长文本。 */
  listRunningByParent(parentSessionId: number): Promise<RunningSubagentExecutionRow[]> {
    return this.db.query<RunningSubagentExecutionRow>(
      `SELECT e.id,
              e.child_session_id,
              e.agent_type,
              e.task_description,
              e.status,
              e.total_rounds, e.recovery_token,
              CASE WHEN e.invocation_type = 'BACKGROUND' THEN s.title END AS child_title
         FROM subagent_execution e
         JOIN session p ON p.id = e.parent_session_id AND p.deleted = 0 AND p.task_epoch = e.parent_epoch
              AND e.runtime_user_id = COALESCE(p.last_runtime_user_id, p.user_id)
         LEFT JOIN session s ON s.id = e.child_session_id
        WHERE e.parent_session_id = ?
          AND e.status IN ('RUNNING', 'RECOVERING')
          AND e.invocation_type IN ('BACKGROUND', 'FOLLOWUP')
        ORDER BY e.id ASC`,
      [parentSessionId],
    );
  }

  listRecoveryCandidates(): Promise<SubagentExecution[]> {
    return this.db.query<SubagentExecution>(
      `SELECT e.*, (e.status IN ('RUNNING','RECOVERING') AND (e.execution_lease_until > NOW(3)
          OR (e.execution_owner IS NOT NULL AND e.execution_lease_until IS NULL))) AS lease_live
       FROM subagent_execution e
       JOIN session p ON p.id = e.parent_session_id AND p.deleted = 0 AND p.task_epoch = e.parent_epoch
       WHERE e.delivery_status = 'PENDING'
         AND e.status IN ('RUNNING', 'RECOVERING', 'COMPLETED', 'FAILED', 'CANCELLED')
       ORDER BY e.parent_session_id, e.id`,
    );
  }

  async claimRecovering(expected: SubagentExecution): Promise<boolean> {
    const token = crypto.randomUUID();
    const won = await this.db.transaction(async tx => {
      const parent = await lockParent(tx, expected.parentSessionId!);
      if (!current(parent, expected)) return false;
      const result = await tx.execute(`UPDATE subagent_execution SET status = 'RECOVERING', recovery_token = ?,
          execution_owner = ?, execution_lease_until = ${leaseDeadline}
        WHERE id = ? AND parent_session_id = ? AND parent_epoch = ? AND attempt_no = ? AND recovery_token <=> ?
          AND execution_owner <=> ? AND (execution_lease_until <= NOW(3)
            OR (execution_owner IS NULL AND execution_lease_until IS NULL))
          AND delivery_status = 'PENDING' AND status IN ('RUNNING','RECOVERING')`,
        [token, executionOwner, expected.id, expected.parentSessionId, expected.parentEpoch ?? 0, expected.attemptNo ?? 1,
          expected.recoveryToken ?? null, expected.executionOwner ?? null]);
      return result.affectedRows === 1;
    });
    if (won) {
      expected.recoveryToken = token;
      expected.executionOwner = executionOwner;
    }
    return won;
  }

  updateTerminal(row: SubagentExecution, data: Partial<SubagentExecution>): Promise<boolean> {
    return this.ledger.terminal(row, data);
  }

  findFirstByChildSessionId(childSessionId: number): Promise<SubagentExecution | null> {
    return this.db.queryOne<SubagentExecution>(
      'SELECT * FROM subagent_execution WHERE child_session_id = ? ORDER BY id ASC LIMIT 1',
      [childSessionId],
    );
  }
}
