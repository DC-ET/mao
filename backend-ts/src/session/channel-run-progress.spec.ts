import { describe, expect, it, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Db } from '../db/db.js';
import {
  ChannelRunProgressService,
  progressTargetHash,
  triggerLabelOf,
  type TriggeredProgressHandle,
  type TriggeredRunContext,
} from './channel-run-progress.js';

/** node:sqlite 内存库跑账本 SQL（MySQL 方言的 NOW(3) 归一为 CURRENT_TIMESTAMP，同仓既有口径）。 */
function fixture(fallback?: ConstructorParameters<typeof ChannelRunProgressService>[1]) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE channel_run_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    session_id INTEGER NOT NULL,
    execution_id TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    trigger_ref TEXT NULL,
    trigger_label TEXT NOT NULL DEFAULT '',
    bot_id INTEGER NULL,
    card_id TEXT NULL,
    target_hash TEXT NOT NULL,
    owner_user_id INTEGER NULL,
    state TEXT NOT NULL DEFAULT 'CREATING',
    message_id INTEGER NULL,
    error TEXT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT NULL
  );
  CREATE TABLE session (id INTEGER PRIMARY KEY, phase TEXT DEFAULT 'IDLE');`);
  function prepare({ sql: query, values }: { sql: string; values: unknown[] }) {
    // MySQL `INTERVAL ? SECOND` → SQLite 偏移占位：日期对比改为 started_at 上的字符串函数。
    const intervalInlined = query.replace(
      /started_at < NOW\(3\) - INTERVAL \? SECOND/g,
      "started_at < datetime('now', '-' || ? || ' seconds')",
    );
    const stmt = sql.prepare(intervalInlined
      .replaceAll(' FOR UPDATE', '')
      .replaceAll(/NOW\(3\)/g, "datetime('now')"));
    return { stmt, values };
  }
  const connection = {
    beginTransaction: () => sql.exec('BEGIN'), release() {}, rollback: () => sql.exec('ROLLBACK'),
    commit: () => sql.exec('COMMIT'),
    query(q: Parameters<typeof prepare>[0]) {
      const { stmt, values } = prepare(q);
      return [stmt.all(...values as never)];
    },
    execute(q: Parameters<typeof prepare>[0]) {
      const { stmt, values } = prepare(q);
      // Date → ISO 字符串（MySQL 驱动原生序列化，SQLite 需手工转换）
      const bound = values.map((v) => (v instanceof Date ? v.toISOString() : v));
      const res = stmt.run(...bound as never);
      return [{ affectedRows: res.changes, insertId: res.lastInsertRowid }];
    },
  };
  const db = new Db({ getConnection: async () => connection } as never);
  const service = new ChannelRunProgressService(db, fallback, { recoverIntervalMs: 0 });
  const rows = () => sql.prepare('SELECT * FROM channel_run_progress ORDER BY id').all();
  const state = () => String(rows()[0]?.state ?? '');
  return { db, service, rows, state, sql };
}

const ctx: TriggeredRunContext = {
  sessionId: 1, executionId: 'exec-1', userId: 10, runtimeUserId: 10,
  source: 'feishu', trigger: { kind: 'SCHEDULED', refId: 7, names: ['每日巡检'] },
};

function handle(channel = 'feishu', cardId = 'om_card_1', result = { ok: true }): TriggeredProgressHandle {
  return {
    channel, cardId,
    listener: { onContentDelta() {}, onToolCallStart() {}, onToolCallResult() {}, onMessageEnd() {}, onError() {} },
    async complete() { return result.ok; },
    async fail() { return result.ok; },
    async cancel() { return result.ok; },
    dispose() {},
  };
}

describe('触发任务通道进度卡账本', () => {
  beforeEach(() => { /* fixture 每用例独立 */ });

  it('begin 成功：账本 CREATING → RUNNING，卡片句柄可终态收口为 CARD_FINAL', async () => {
    const { service, state } = fixture();
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    const h = await service.begin(ctx);
    expect(h).not.toBeNull();
    expect(state()).toBe('RUNNING');
    const outcome = await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, '最终回复', 99);
    expect(outcome.cardOwnsResult).toBe(true);
    expect(state()).toBe('CARD_FINAL');
  });

  it('同一执行重入 begin 不重复建卡：CREATING 复用、终态后返回 null', async () => {
    const { service, state, rows } = fixture();
    let created = 0;
    service.registerAdapter({
      channel: 'feishu', resolveTargetHash: async () => 'h1',
      create: async () => { created += 1; return handle(); },
    });
    await service.begin(ctx);
    await service.begin(ctx); // RUNNING 重入：复用句柄不新建
    expect(created).toBe(1);
    expect(rows().length).toBe(1);
    await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    const again = await service.begin(ctx);
    expect(again).toBeNull(); // CARD_FINAL 不重复建卡
    expect(created).toBe(1);
    expect(state()).toBe('CARD_FINAL');
  });

  it('目标解析失败返回 null 不写 RUNNING；建卡异常转 FALLBACK_REQUIRED', async () => {
    const noTarget = fixture();
    noTarget.service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => null, create: async () => handle() });
    expect(await noTarget.service.begin(ctx)).toBeNull();

    const boom = fixture();
    boom.service.registerAdapter({
      channel: 'feishu', resolveTargetHash: async () => 'h1',
      create: async () => { throw new Error('api down'); },
    });
    expect(await boom.service.begin(ctx)).toBeNull();
    expect(boom.state()).toBe('FALLBACK_REQUIRED');
  });

  it('终态卡更新失败转 FALLBACK_REQUIRED；取消收口记 CANCELLED', async () => {
    const failing = fixture();
    failing.service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle('feishu', 'om_1', { ok: false }) });
    await failing.service.begin(ctx);
    const outcome = await failing.service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    expect(outcome.cardOwnsResult).toBe(false);
    expect(failing.state()).toBe('FALLBACK_REQUIRED');

    const cancelled = fixture();
    cancelled.service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    await cancelled.service.begin(ctx);
    await cancelled.service.cancel({ sessionId: 1, executionId: 'exec-1', source: 'feishu' });
    expect(cancelled.state()).toBe('CANCELLED');
  });

  it('claimFinalFallback 状态机：CARD_FINAL 跳过、FALLBACK_REQUIRED CAS 发送一次、RUNNING defer', async () => {
    let sent = 0;
    const { service, state } = fixture({
      send: async () => { sent += 1; },
      targetHash: async () => progressTargetHash(3, 1, 'feishu'),
    });
    // RUNNING → defer（终态收口未完成，防重复发送）
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    await service.begin(ctx);
    expect(await service.claimFinalFallback(1, 'exec-1', 'feishu')).toBe('defer');
    // 卡片终态成功 → CARD_FINAL → skip
    await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    expect(await service.claimFinalFallback(1, 'exec-1', 'feishu')).toBe('skip');
    expect(sent).toBe(0);

    // 终态卡失败 → FALLBACK_REQUIRED → CAS 发送一次 → FALLBACK_SENT → skip
    sent = 0;
    const expectedHash = progressTargetHash(3, 1, 'feishu');
    const fallbackCase = fixture({
      send: async () => { sent += 1; },
      targetHash: async () => expectedHash,
    });
    fallbackCase.service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => expectedHash, create: async () => handle('feishu', 'om_1', { ok: false }) });
    await fallbackCase.service.begin(ctx);
    await fallbackCase.service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    expect(await fallbackCase.service.claimFinalFallback(1, 'exec-1', 'feishu')).toBe('sent');
    expect(await fallbackCase.service.claimFinalFallback(1, 'exec-1', 'feishu')).toBe('skip');
    expect(sent).toBe(1);
    expect(fallbackCase.state()).toBe('FALLBACK_SENT');
  });

  it('兜底目标漂移（重算 hash 不一致）不发送', async () => {
    let sent = 0;
    const { service } = fixture({
      send: async () => { sent += 1; },
      targetHash: async () => 'changed-hash',
    });
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle('feishu', 'om_1', { ok: false }) });
    await service.begin(ctx);
    await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    expect(await service.claimFinalFallback(1, 'exec-1', 'feishu')).toBe('released');
    expect(sent).toBe(0);
  });

  it('兜底重算透传账本行属主：钉钉私聊不再因 userId=0 误判漂移而吞掉文本（评审 P0）', async () => {
    const expectedHash = progressTargetHash(3, 1, 'dingtalk');
    let sent = 0;
    const targetHashCalls: Array<{ ownerUserId?: number | null }> = [];
    const { service } = fixture({
      send: async () => { sent += 1; },
      // 模拟真实 create-app→钉钉 adapter：重算拿不到属主（0/undefined）时私聊查不到绑定 → null；
      // 透传账本行真实属主时才能解析出与建卡一致的指纹。
      targetHash: async (_sessionId, _channel, ownerUserId) => {
        targetHashCalls.push({ ownerUserId });
        if (!ownerUserId) return null;
        return expectedHash;
      },
    });
    service.registerAdapter({
      channel: 'dingtalk',
      resolveTargetHash: async () => expectedHash,
      create: async () => handle('dingtalk', 'dt_1', { ok: false }),
    });
    await service.begin({ ...ctx, source: 'dingtalk' });
    await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'dingtalk' }, 'done');
    // 修复前：targetHash 只收到 (sid, channel)，ownerUserId 为 undefined → null → released 且不发送。
    await expect(service.claimFinalFallback(1, 'exec-1', 'dingtalk')).resolves.toBe('sent');
    expect(sent).toBe(1);
    expect(targetHashCalls[0]?.ownerUserId).toBe(ctx.userId);
  });

  it('claimFinalFallbackBySession：会话最新行判定；无账本行 passthrough', async () => {
    const { service } = fixture();
    expect(await service.claimFinalFallbackBySession(42, 'feishu')).toBe('passthrough');
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    await service.begin({ ...ctx, sessionId: 42, executionId: 'exec-42' });
    await service.complete({ sessionId: 42, executionId: 'exec-42', source: 'feishu' }, 'done');
    expect(await service.claimFinalFallbackBySession(42, 'feishu')).toBe('skip');
  });

  it('recover：CREATING 超时与 RUNNING 孤儿转 FALLBACK_REQUIRED（不重跑模型）', async () => {
    const { service, state, db } = fixture();
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    await service.begin(ctx);
    // 进程中断等价于句柄丢失：先 dispose，再拨回 started_at 10 分钟前。
    service.disposeHandle('feishu', 1, 'exec-1');
    await db.execute(`UPDATE channel_run_progress SET started_at = datetime('now', '-600 seconds')`);
    await service.recover();
    expect(state()).toBe('FALLBACK_REQUIRED');
  });

  it('无 adapter 的通道 begin 返回 null：执行照常走旧收尾', async () => {
    const { service } = fixture();
    expect(await service.begin(ctx)).toBeNull();
  });
});

describe('触发来源展示文案', () => {
  it('定时任务/哨兵/子代理回传的来源行按名称有无退化', () => {
    expect(triggerLabelOf({ kind: 'SCHEDULED', names: ['每日巡检'] })).toBe('定时任务「每日巡检」触发');
    expect(triggerLabelOf({ kind: 'SCHEDULED' })).toBe('定时任务触发');
    expect(triggerLabelOf({ kind: 'SIGNAL', names: ['登录页监控'] })).toBe('信号哨兵「登录页监控」触发');
    expect(triggerLabelOf({ kind: 'SIGNAL' })).toBe('信号哨兵触发');
    expect(triggerLabelOf({ kind: 'BACKGROUND_REVIEW', names: ['风险检查'] })).toBe('子代理「风险检查」结果回传触发');
    expect(triggerLabelOf({ kind: 'BACKGROUND_REVIEW', names: ['风险检查', '资料整理'] })).toBe('子代理「风险检查」「资料整理」结果回传触发');
    expect(triggerLabelOf({ kind: 'BACKGROUND_REVIEW' })).toBe('子代理结果回传触发');
  });
});

describe('评审修复回归', () => {
  it('settleFallbackSent：把挂起态行推进 FALLBACK_SENT；终态行不动', async () => {
    const { service, state } = fixture();
    service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle('feishu', 'om_1', { ok: false }) });
    await service.begin(ctx);
    await service.complete({ sessionId: 1, executionId: 'exec-1', source: 'feishu' }, 'done');
    expect(state()).toBe('FALLBACK_REQUIRED');
    await service.settleFallbackSent(1, 'exec-1', 'feishu');
    expect(state()).toBe('FALLBACK_SENT');

    // 终态行（CANCELLED）不被改写
    const cancelled = fixture();
    cancelled.service.registerAdapter({ channel: 'feishu', resolveTargetHash: async () => 'h1', create: async () => handle() });
    await cancelled.service.begin(ctx);
    await cancelled.service.cancel({ sessionId: 1, executionId: 'exec-1', source: 'feishu' });
    await cancelled.service.settleFallbackSent(1, 'exec-1', 'feishu');
    expect(cancelled.state()).toBe('CANCELLED');
  });

  it('handle.botId 写入账本 bot_id 列（评审 P1-5）', async () => {
    const { service, rows } = fixture();
    service.registerAdapter({
      channel: 'feishu', resolveTargetHash: async () => 'h1',
      create: async () => ({ ...handle(), botId: 42 }),
    });
    await service.begin(ctx);
    expect(Number((rows()[0] as { bot_id: number }).bot_id)).toBe(42);
  });
});
