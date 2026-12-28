import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { api } from './api'
import { useForkPreview } from './composables/useForkPreview'

vi.mock('./api', () => ({ api: { get: vi.fn() } }))

function messageVo(id: number) {
  return { id, sessionId: 1, role: 'USER', content: `m${id}`, createdAt: '2026-10-06 18:00:00', updatedAt: '2026-10-06 18:00:00' }
}

function page(ids: number[], hasMore: boolean, nextBeforeMessageId: number | null) {
  return {
    data: {
      messages: ids.map(messageVo),
      hasMore,
      nextBeforeMessageId,
      compactionEvents: [],
    },
  }
}

/**
 * 2026-12-28 逻辑评审回归用例（Fork 预览翻页）：
 * loadOlder 在途时切点变化触发 load() 会让 generation 自增，旧 loadOlder 结束时
 * finally 的 `if (gen === generation)` 曾跳过 loadingOlder 复位，导致 loadingOlder 永久卡 true；
 * 修复后新代次启动即复位 loadingOlder，旧请求被丢弃也不会留下卡死的加载态。
 */
describe('useForkPreview.loadOlder 在途时切点变化', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('旧 loadOlder 结算后 loadingOlder 必须复位，且能再次加载更早轮次', async () => {
    let resolveOlder!: (value: unknown) => void
    const olderPending = new Promise((resolve) => { resolveOlder = resolve })
    vi.mocked(api.get)
      .mockResolvedValueOnce(page([4, 3], true, 3) as never) // 首次 load
      .mockReturnValueOnce(olderPending as never) // loadOlder 在途
      .mockResolvedValueOnce(page([1], true, 5) as never) // 切点变化后重新 load
      .mockResolvedValueOnce(page([0], false, null) as never) // 复位后再次 loadOlder

    const forkFromMessageId = ref<number | null>(4)
    const preview = useForkPreview({
      sourceSessionId: ref('1'),
      contextMode: ref<'none' | 'summary' | 'fork'>('fork'),
      forkFromMessageId,
      hasRealSession: ref(false),
    })
    await nextTick()
    await nextTick()
    expect(preview.hasMore.value).toBe(true)

    const olderPromise = preview.loadOlder()
    await nextTick()
    expect(preview.loadingOlder.value).toBe(true)

    // 切点变化：load() 递增 generation；旧 loadOlder 此时已过期
    forkFromMessageId.value = 7
    await nextTick()
    await nextTick()

    resolveOlder(page([2, 1], false, null))
    await olderPromise
    await nextTick()

    expect(preview.loadingOlder.value).toBe(false)
    const loadedAgain = await preview.loadOlder()
    expect(loadedAgain).toBe(true)
  })
})
