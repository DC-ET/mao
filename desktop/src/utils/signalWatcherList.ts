import type { SignalWatcherStatus } from '@mao/contracts'

export type SignalWatcherBucket = 'active' | 'paused' | 'disabled'

/**
 * 列表三档。ACTIVE=运行中，PAUSED=已暂停，DISABLED=连续失败自动停用。
 * 意外状态归「已暂停」，避免和仍在轮询的哨兵混在一档。
 */
export function signalWatcherBucket(status: SignalWatcherStatus | string): SignalWatcherBucket {
  if (status === 'ACTIVE') return 'active'
  if (status === 'DISABLED') return 'disabled'
  return 'paused'
}

/**
 * 启停成功后的列表反馈。
 * 重新启用且当前不在「运行中」时跟着哨兵切过去，否则行会从「已暂停 / 已停用」消失。
 * 暂停不切走：用户多半还要处理同一列表里的其它运行中哨兵，只说明哨兵去了哪。
 */
export function signalWatcherToggleFeedback(
  fromTab: SignalWatcherBucket,
  nextStatus: 'ACTIVE' | 'PAUSED',
): { tab: SignalWatcherBucket | null; message: string | null } {
  if (nextStatus === 'ACTIVE') {
    if (fromTab === 'active') return { tab: null, message: null }
    return { tab: 'active', message: '哨兵已启用，已切换到运行中' }
  }
  if (fromTab === 'active') return { tab: null, message: '已暂停，可在「已暂停」查看' }
  return { tab: null, message: null }
}
