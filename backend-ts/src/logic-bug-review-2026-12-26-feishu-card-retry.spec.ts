// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Db } from './db/db.js';
import { ChannelRunProgressService, type TriggeredRunContext } from './session/channel-run-progress.js';
import { FeishuRunProgressAdapter } from './feishu/run-progress-adapter.js';
import { FeishuCardActionService } from './feishu/card-action.service.js';
import { buildFeishuProgressCard } from './feishu/progress-card.js';

/**
 * 复现：飞书触发进度卡（定时任务 / 哨兵）执行失败后，StreamingWsHandler.finishTriggerCard →
 * ChannelRunProgressService.terminal → disposeHandle → FeishuRunProgressAdapter 句柄 dispose 无条件
 * deleteProgressCard，把 feishu_progress_card 活跃映射删掉。失败卡上仍渲染「重试」按钮，但
 * FeishuCardActionService.handleProgressRetry 的旧卡防护 isCurrentActiveCard 查不到映射 →
 * 回「任务已更新，此卡片已失效」，重试永远点不动。
 *
 * 对照：入站路径 onExecutionFinished 对 FAILED 明确 return（保留映射供重试）；COMPLETED 才清理。
 * 本用例把点击者 open_id 直接取按钮 sender，以隔离「union_id / open_id 口径」这一独立缺陷。
 */

const SESSION_ID = 4147;
const BOT_ID = 3;
const CARD_MESSAGE_ID = 'omd_trigger_card_failed';
const SENDER_IN_CARD = 'on_5f2d8c1b9e4a4c7f8b3d2e1a9c0f6b5d';

function sqliteDb() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE channel_run_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL, session_id INTEGER NOT NULL, execution_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL, trigger_ref TEXT NULL, trigger_label TEXT NOT NULL DEFAULT '',
    bot_id INTEGER NULL, card_id TEXT NULL, target_hash TEXT NOT NULL, owner_user_id INTEGER NULL,
    state TEXT NOT NULL DEFAULT 'CREATING', message_id INTEGER NULL, error TEXT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT NULL
  );`);
  function prepare({ sql: query, values }: { sql: string; values: unknown[] }) {
    const stmt = sql.prepare(query.replaceAll(' FOR UPDATE', '').replaceAll(/NOW\(3\)/g, "datetime('now')"));
    return { stmt, values };
  }
  const connection = {
    beginTransaction: () => sql.exec('BEGIN'), release() {}, rollback: () => sql.exec('ROLLBACK'),
    commit: () => sql.exec('COMMIT'),
    query(q: Parameters<typeof prepare>[0]) { const { stmt, values } = prepare(q); return [stmt.all(...values as never)]; },
    execute(q: Parameters<typeof prepare>[0]) {
      const { stmt, values } = prepare(q);
      const bound = values.map((v) => (v instanceof Date ? v.toISOString() : v));
      const res = stmt.run(...bound as never);
      return [{ affectedRows: res.changes, insertId: res.lastInsertRowid }];
    },
  };
  const db = new Db({ getConnection: async () => connection } as never);
  return { db, state: () => String((sql.prepare('SELECT state FROM channel_run_progress ORDER BY id').all()[0] as { state?: string } | undefined)?.state ?? '') };
}

/** 真实 ChannelRunProgressService + 真实 FeishuRunProgressAdapter，跑到指定终态。 */
async function runToTerminal(phase: 'FAILED' | 'COMPLETED') {
  const { db, state } = sqliteDb();
  // feishu_progress_card 活跃映射（按会话唯一）：真实仓储语义的内存版
  const activeCard = new Map<number, string>();
  const client = {
    im: { v1: { message: {
      create: async () => ({ code: 0, data: { message_id: CARD_MESSAGE_ID } }),
      patch: async () => ({ code: 0, data: {} }),
    } } },
  };
  const adapter = new FeishuRunProgressAdapter({
    db: {
      queryOne: async (sql: string) => (sql.includes('feishu_session_channel')
        ? { appId: String(BOT_ID), chatId: 'oc_chat_1', chatType: 'group' }
        : { unionId: SENDER_IN_CARD }),
    } as never,
    getFeishuClient: async () => client as never,
    feishuMessageService: { recordP2pMessage: async () => undefined, findThreadRootMessageId: async () => null } as never,
    createPatchedProgress: (() => ({ update: async () => undefined })) as never,
    upsertProgressCard: async (row: { sessionId: number; cardMessageId: string }) => { activeCard.set(row.sessionId, row.cardMessageId); },
    deleteProgressCard: async (sessionId: number) => { activeCard.delete(sessionId); },
    sessionDetailUrl: async () => 'https://mao.example/tasks/4147',
  });
  const service = new ChannelRunProgressService(db, null, { recoverIntervalMs: 0 });
  service.registerAdapter(adapter);
  const ctx: TriggeredRunContext = {
    sessionId: SESSION_ID, executionId: 'exec-1', userId: 10, runtimeUserId: 10,
    source: 'feishu', trigger: { kind: 'SCHEDULED', refId: 7, names: ['每日巡检'] },
  };
  const handle = await service.begin(ctx);
  expect(handle).not.toBeNull();
  expect(state()).toBe('RUNNING');
  expect(activeCard.get(SESSION_ID)).toBe(CARD_MESSAGE_ID);
  // runExecution finally：finishTriggerCard(progressCtx, progressHandle, terminalPhase)
  const endpoint = { sessionId: SESSION_ID, executionId: 'exec-1', source: 'feishu' as const };
  const outcome = phase === 'FAILED'
    ? await service.fail(endpoint, '任务执行失败')
    : await service.complete(endpoint, '最终回复');
  expect(outcome.cardOwnsResult).toBe(true);
  expect(state()).toBe(phase === 'FAILED' ? 'FAILED' : 'CARD_FINAL');
  return { activeCard };
}

describe('飞书触发进度卡失败后的活跃映射（重试按钮依赖）', () => {
  it('对照：COMPLETED 终态清掉映射（与入站 onExecutionFinished 同口径）', async () => {
    const { activeCard } = await runToTerminal('COMPLETED');
    expect(activeCard.get(SESSION_ID)).toBeUndefined();
  });

  it('触发卡 FAILED 终态后映射应保留：属主点失败卡「重试」应进入重试流程', async () => {
    const { activeCard } = await runToTerminal('FAILED');
    // 失败卡上的「重试」按钮：createPatchedProgressHelper 的 buildCard 闭包对终态同样透传 cancelAction
    const failedCard = buildFeishuProgressCard('FAILED', 1, '任务执行失败', [], { sessionId: SESSION_ID, sender: SENDER_IN_CARD, botId: BOT_ID });
    const elements = (failedCard.body as { elements: Array<{ columns?: Array<{ elements: Array<Record<string, unknown>> }> }> }).elements;
    const retryValue = elements.flatMap((el) => (el.columns ?? []).flatMap((c) => c.elements))
      .find((b) => (b.value as Record<string, unknown>)?.act === 'retry')?.value as Record<string, unknown> | undefined;
    expect(retryValue, '失败卡应渲染「重试」按钮').toBeDefined();

    // 入站路径 FAILED 保留映射供重试；触发卡终态走同一张失败卡 + 同一重试回调
    const retried: number[] = [];
    const service = new FeishuCardActionService({
      queuePort: { findByCardMessageId: async () => null } as never,
      interrupt: () => undefined,
      // 装配层 findActiveCard：feishuProgressCardRepo.findBySessionId(sessionId)?.cardMessageId ?? null
      findActiveCard: async (sessionId: number) => activeCard.get(sessionId) ?? null,
      cancelRunning: async () => false,
      retryFailed: async (sessionId: number) => { retried.push(sessionId); return { ok: true as const }; },
      patchCard: async () => undefined,
    });
    const res = await service.handle({
      context: { open_message_id: CARD_MESSAGE_ID },
      open_message_id: CARD_MESSAGE_ID,
      operator: { open_id: String(retryValue!.sender) },
      action: { value: retryValue },
    }, String(BOT_ID));
    // 用户可见结果：属主点失败卡「重试」应进入重试流程
    expect(res?.toast?.content).toBe('已开始重试');
    expect(retried).toEqual([SESSION_ID]);
    // 根因：FAILED 终态把活跃映射删了（isCurrentActiveCard 查不到 → 回「任务已更新，此卡片已失效」）
    expect(activeCard.get(SESSION_ID)).toBe(CARD_MESSAGE_ID);
  });
});
