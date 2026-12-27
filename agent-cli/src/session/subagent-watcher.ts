import { isRunningPhase } from '../ws/event-filter';
import type { WsEvent } from '../ws/event-types';
import type { SubagentVO } from '../rest/types';
import { truncateToWidth } from '../ui/width';

export type SubagentRow = SubagentVO;

export type SubagentBucket = 'running' | 'completed' | 'failed' | 'cancelled' | 'idle' | 'other';

/**
 * 子代理状态归类（技术方案 2026-12-26 §4.6）。接口的 phase 是「会话相位 ∪ 执行台账状态」：
 * 台账只有 RUNNING / RECOVERING / COMPLETED / FAILED / CANCELLED（subagent-execution.mapper.ts:144），
 * 会话相位走 isRunningPhase + 三种终态 + IDLE，其它原样透出。
 */
export function subagentBucket(phase: string | null | undefined): SubagentBucket {
  const p = String(phase ?? '');
  if (isRunningPhase(p) || p === 'RECOVERING') return 'running';
  if (p === 'COMPLETED') return 'completed';
  if (p === 'FAILED') return 'failed';
  if (p === 'CANCELLED') return 'cancelled';
  if (p === 'IDLE') return 'idle';
  return 'other';
}

const BUCKET_LABEL: Record<Exclude<SubagentBucket, 'other'>, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  idle: '空闲',
};

function bucketLabel(phase: string | null | undefined): string {
  const bucket = subagentBucket(phase);
  return bucket === 'other' ? String(phase ?? '-') : BUCKET_LABEL[bucket];
}

export interface SubagentSignalResult {
  kick: boolean;
  /** 命中的追问事件（chat.ts 据此打一行提示）。 */
  followupTitle?: string;
}

/**
 * 是否为「该刷新子代理列表了」的 WS 信号（chat.ts 的 ws.on 里用）。
 * - 创建 / 追问事件的 sessionId 是父会话；
 * - 子会话自己的 session_status 带 sessionType=SUBAGENT（task-terminal / visibility / approval 同口径），
 *   同一用户其它会话的子代理也会命中——刷新只针对当前会话，不产生输出。
 */
export function subagentSignal(evt: WsEvent, currentSessionId: number | null | undefined): SubagentSignalResult {
  if (evt.type === 'subagent_session_created') {
    return { kick: evt.sessionId === currentSessionId };
  }
  if (evt.type === 'subagent_followup_created') {
    const title = evt.data?.title != null ? String(evt.data.title) : undefined;
    return { kick: evt.sessionId === currentSessionId, followupTitle: title };
  }
  if (evt.type === 'session_status' && evt.data?.sessionType === 'SUBAGENT') {
    return { kick: evt.sessionId !== currentSessionId };
  }
  return { kick: false };
}

/** /subagents 的表格回显。createdAt 是子会话创建时间（追问复用同一子会话），列名用「创建」。 */
export function formatSubagentTable(rows: readonly SubagentRow[], now = Date.now()): string {
  if (rows.length === 0) return '(当前会话没有子代理)';
  const items = rows.map((row, i) => {
    const title = row.title && row.title.trim() !== '' ? row.title : `#${row.id}`;
    const type = row.agentType && row.agentType.trim() !== '' ? row.agentType : '-';
    return {
      index: String(i + 1),
      title: truncateWidth(title, 40),
      type,
      status: bucketLabel(row.phase),
      created: formatCreatedLabel(row.createdAt, now),
    };
  });
  const wIndex = Math.max(...items.map((i) => i.index.length));
  const wTitle = Math.max(...items.map((i) => i.title.length));
  const wType = Math.max(...items.map((i) => i.type.length));
  const wStatus = Math.max(...items.map((i) => i.status.length));
  const lines = items.map((i) =>
    `  ${i.index.padStart(wIndex)}. ${i.title.padEnd(wTitle)}   [${i.type}]${' '.repeat(Math.max(1, wType - i.type.length + 1))}${i.status.padEnd(wStatus)}   ${i.created}`,
  );
  return `子代理（${rows.length}）：\n${lines.join('\n')}`;
}

function formatCreatedLabel(iso: string | null | undefined, now: number): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const delta = Math.max(0, now - ts);
  if (delta < 60_000) return '刚刚创建';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前创建`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前创建`;
  return `${Math.floor(delta / 86_400_000)} 天前创建`;
}

/** 按显示宽度截断（CJK 算 2 列），复用 ui/width 的既有口径。 */
function truncateWidth(text: string, max: number): string {
  return truncateToWidth(text, max);
}

/**
 * 子代理状态刷新器：WS 事件触发即时刷新（kick），有运行中子代理时另以定时轮询兜底
 * （断线期间错过的事件）。数据一律来自 REST；状态行计数与变化行由回调透出。
 */
export class SubagentWatcher {
  private readonly intervalMs: number;
  private readonly pollMaxMs: number;
  private readonly now: () => number;
  private readonly setTimer: (ms: number, fn: () => void) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  /** 上一帧的归类（id → bucket）；stop() 后保留基线，下次 kick 直接对比。 */
  private baseline = new Map<number, SubagentBucket>();
  private hasBaseline = false;
  private timer: unknown = null;
  private kicking = false;
  private pendingKick = false;
  private refreshing = false;
  private consecutiveFailures = 0;
  private pollStartedAt: number | null = null;
  private pollCapNoted = false;
  private stopped = false;

  constructor(private readonly opts: {
    fetch: () => Promise<SubagentRow[]>;
    onRow: (line: string, tone: 'ok' | 'err' | 'warn' | 'dim') => void;
    onCount?: (running: number) => void;
    intervalMs?: number;
    pollMaxMs?: number;
    now?: () => number;
    setTimer?: (ms: number, fn: () => void) => unknown;
    clearTimer?: (t: unknown) => void;
  }) {
    this.intervalMs = opts.intervalMs ?? 5000;
    this.pollMaxMs = opts.pollMaxMs ?? 30 * 60 * 1000;
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? ((ms, fn) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  /** 立即刷新一次：300ms 内的多次调用合并；刷新进行中只记一次待办。 */
  kick(): void {
    // stop() 只停调度（switchSession 用），kick 是 WS 事件 / 进入会话的显式动作，要能重新激活
    this.stopped = false;
    if (this.refreshing) {
      this.pendingKick = true;
      return;
    }
    if (this.kicking) return;
    this.kicking = true;
    this.setTimer(300, () => {
      this.kicking = false;
      void this.refresh();
    });
  }

  /** 清定时器。基线保留：切换回来时不用重新全量提示。 */
  stop(): void {
    this.stopped = true;
    this.clearTimerSafe();
    this.pollStartedAt = null;
    this.pendingKick = false;
  }

  private clearTimerSafe(): void {
    if (this.timer != null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    this.clearTimerSafe();
    if (this.stopped) return;
    const startedAt = this.pollStartedAt ?? this.now();
    if (this.pollStartedAt == null) this.pollStartedAt = startedAt;
    if (!this.pollCapNoted && startedAt + this.pollMaxMs <= this.now()) {
      this.pollCapNoted = true;
      this.opts.onRow('子代理状态跟踪已超过 30 分钟，停止定时刷新；状态变化时仍会提示。', 'dim');
      return;
    }
    if (this.pollCapNoted) return;
    this.timer = this.setTimer(this.intervalMs, () => void this.refresh());
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      let rows: SubagentRow[];
      try {
        rows = await this.opts.fetch();
        this.consecutiveFailures = 0;
      } catch (err) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures === 1) {
          const msg = err instanceof Error ? err.message : String(err);
          this.opts.onRow(`子代理状态获取失败：${msg}`, 'warn');
        }
        if (this.consecutiveFailures >= 3) {
          this.clearTimerSafe();
          this.pollStartedAt = null;
          return;
        }
        this.scheduleNext();
        return;
      }
      this.applyFrame(rows);
    } finally {
      this.refreshing = false;
      if (this.pendingKick && !this.stopped) {
        this.pendingKick = false;
        void this.refresh();
      }
    }
  }

  private applyFrame(rows: readonly SubagentRow[]): void {
    const running = rows.filter((r) => subagentBucket(r.phase) === 'running').length;
    this.opts.onCount?.(running);

    if (!this.hasBaseline) {
      this.baseline = new Map(rows.map((r) => [r.id, subagentBucket(r.phase)]));
      this.hasBaseline = true;
    } else {
      const next = new Map(rows.map((r) => [r.id, subagentBucket(r.phase)]));
      for (const [id, bucket] of next) {
        const prev = this.baseline.get(id);
        if (prev === bucket) continue;
        // 新出现的子会话只在已是终态时输出（创建 / 追问另有提示；运行中不值得打扰）
        if (prev == null && bucket !== 'completed' && bucket !== 'failed' && bucket !== 'cancelled') continue;
        if (bucket === 'completed' || bucket === 'failed' || bucket === 'cancelled') {
          const row = rows.find((r) => r.id === id);
          const title = row?.title && row.title.trim() !== '' ? row.title : `#${id}`;
          const verb = bucket === 'completed' ? '已完成' : bucket === 'failed' ? '失败' : '已取消';
          const tone = bucket === 'failed' ? 'err' : 'ok';
          this.opts.onRow(`子代理「${title}」${verb}`, tone);
        }
      }
      this.baseline = next;
    }

    if (running > 0) this.scheduleNext();
    else this.clearTimerSafe();
  }
}
