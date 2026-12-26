import type { SessionDispatchSnapshot } from '@mao/contracts';
import { javaLocalDateTimeString } from '../../common/datetime.js';
import { isActivePhase } from './session-group-key.js';

/**
 * 聚焦模式分桶（技术方案 2026-12-05 聚焦已完成列表服务端分页）：
 * 服务端只下一页「已完成任务」，其余三类（需要你处理 / 执行中 / 待查看）仍随首包全量返回。
 * 分桶口径必须与桌面端 `TaskIndexPanel.focusBuckets` 完全一致，否则同一条会话会在
 * 首包与分页之间来回跳动：
 *   待审批 / 待回答 → 需要你处理；失败 → 需要你处理；活跃相位 → 执行中；未读 → 待查看；
 *   调度快照显示后台子代理在跑 / 结果待处理 / 唤醒占位 → 执行中，需人工处理 → 需要你处理；
 *   其余（空闲 / 已完成 / 已取消）→ 已完成任务。
 * 树信号（边路任务）按「主会话 + 全部未归档后代」聚合，与 VO 的 tree* 字段同源。
 */
export interface FocusBucketRow {
  id: number;
  phase?: string | null;
  unread?: number | null;
  lastActivityAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface FocusDoneEntry {
  id: number;
  /** 任务树（主会话 + 未归档边路任务）里最晚一次活跃时间，与 VO.treeLastActivityAt 同口径。 */
  activityAt: string | null;
}

export interface FocusBucketSplit {
  /** 非已完成区（需要你处理 / 执行中 / 待查看）的主会话 id，顺序由客户端按实时信号重排。 */
  activeIds: number[];
  /** 已完成区，按任务树活跃时间倒序、id 倒序（与客户端 compareSessionsByRecentActivity 同序）。 */
  done: FocusDoneEntry[];
}

/** 与 session-vo.activitySortKey 同口径：秒级本地时间串，可直接字典序比较。 */
function activityKey(value: string | null | undefined): string {
  const formatted = javaLocalDateTimeString(value ?? null);
  if (!formatted) return '';
  const match = formatted.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?/);
  return match ? `${match[1]}:${match[2] ?? '00'}` : formatted;
}

function treeActivityRaw(
  row: FocusBucketRow,
  sides: readonly FocusBucketRow[],
): string | null {
  let best: string | null = null;
  let bestKey = '';
  const consider = (candidate: { lastActivityAt?: string | null; updatedAt?: string | null; createdAt?: string | null }): void => {
    const raw = candidate.lastActivityAt || candidate.updatedAt || candidate.createdAt || null;
    const key = activityKey(raw);
    if (key === '' || key < bestKey) return;
    bestKey = key;
    best = raw;
  };
  consider(row);
  for (const side of sides) consider(side);
  return best;
}

/**
 * 把 ACTIVE 主会话拆成「非已完成」与「已完成」两桶。
 * @param rows 当前用户全部 ACTIVE 主会话的轻量投影（id / phase / unread / 活跃时间）
 * @param sidesByRoot 主会话 → 全部未归档后代边路任务（listDescendantSideTasksByRoots 的产物）
 * @param approvalCounts 待审批计数（主会话与边路会话 id 均可能在表里）
 * @param questionCounts 待回答计数
 */
export function splitFocusBuckets(
  rows: readonly FocusBucketRow[],
  sidesByRoot: ReadonlyMap<number, readonly FocusBucketRow[]>,
  approvalCounts: ReadonlyMap<number, number>,
  questionCounts: ReadonlyMap<number, number>,
  dispatchById?: ReadonlyMap<number, SessionDispatchSnapshot>,
): FocusBucketSplit {
  const activeIds: number[] = [];
  const done: FocusDoneEntry[] = [];
  for (const row of rows) {
    const sides = sidesByRoot.get(row.id) ?? [];
    let approval = approvalCounts.get(row.id) ?? 0;
    let question = questionCounts.get(row.id) ?? 0;
    let unread = row.unread === 1;
    let running = isActivePhase(row.phase);
    let failed = row.phase === 'FAILED';
    for (const side of sides) {
      approval += approvalCounts.get(side.id) ?? 0;
      question += questionCounts.get(side.id) ?? 0;
      unread = unread || side.unread === 1;
      running = running || isActivePhase(side.phase);
      failed = failed || side.phase === 'FAILED';
    }
    // 主轮次已完成但后台子代理仍在执行 / 结果待处理 / 唤醒占位：与桌面端 dispatchStatus 同口径
    // 归入非已完成区，否则刷新后会话会落进已完成分页、首屏看不到「后台执行中」。
    const dispatch = dispatchById?.get(row.id);
    if (dispatch) {
      if (dispatch.queuePausedReason === 'RECOVERY_REQUIRED') failed = true;
      if (dispatch.mainState !== 'IDLE' || dispatch.activeChildren > 0 || dispatch.unhandledResults > 0
        || dispatch.queuePausedReason === 'WAKE_RESERVED') running = true;
    }
    const needsAttention = row.phase === 'WAITING_APPROVAL' || approval > 0 || question > 0;
    if (needsAttention || failed || running || unread) {
      activeIds.push(row.id);
      continue;
    }
    done.push({ id: row.id, activityAt: javaLocalDateTimeString(treeActivityRaw(row, sides)) });
  }
  done.sort((a, b) => {
    const ka = activityKey(a.activityAt);
    const kb = activityKey(b.activityAt);
    if (ka !== kb) return ka < kb ? 1 : -1;
    return b.id - a.id;
  });
  return { activeIds, done };
}
