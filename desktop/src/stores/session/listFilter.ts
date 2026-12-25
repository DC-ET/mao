import { computed, ref } from 'vue'
import { filterSessions } from '../../api'
import type { Session } from './types'

export type ListFilterStatus = 'idle' | 'loading' | 'results' | 'empty' | 'error'

/** 列表过滤的搜索范围：groupKey 为 null 表示全部工作区（聚焦模式）；status 限定会话状态（已归档视图）。 */
export interface ListFilterScope {
  groupKey: string | null
  status?: 'ACTIVE' | 'ARCHIVED' | null
}

export interface ListFilterMatch {
  /** 标题或摘要命中 */
  titleHit: boolean
  /** 正文命中时的一行摘要（已去掉提示词段落包装）；仅标题命中为 null */
  snippet: string | null
}

/** 输入防抖：边打边搜，停顿后才发请求。 */
export const LIST_FILTER_DEBOUNCE_MS = 300

/**
 * 左侧任务列表过滤（技术方案 2026-12-20 §5.7）：关键词 → 命中的主会话 id 及匹配信息。
 * 结果不进任何列表投影，组件按 ids 从实体表 / 过滤旁路表取行渲染；本地没有的会话由调用方补进旁路表。
 * 同一时刻只认最后一次请求：新关键词先于旧响应返回时，旧响应整条丢弃。
 */
export function createSessionListFilterModule(deps: {
  /** 把过滤结果里本地没有的会话写进过滤旁路实体表（已有的不覆盖；不进主实体表与各列表投影）。 */
  ensureFilterEntities: (list: readonly Session[]) => void
}) {
  const keyword = ref('')
  const status = ref<ListFilterStatus>('idle')
  /** 命中的会话 id，服务端顺序（最近活跃倒序）。 */
  const ids = ref<string[]>([])
  const matches = ref<Map<string, ListFilterMatch>>(new Map())
  /** 正文没扫完（超出扫描上限或超时）：结果可能不全。 */
  const partial = ref(false)
  /** 本次正文扫描实际覆盖的会话数。 */
  const scannedSessions = ref(0)
  const active = computed(() => keyword.value.trim().length > 0)

  let seq = 0
  let controller: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let scope: ListFilterScope = { groupKey: null }

  function clearTimer() {
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
  }

  /** 清空结果并作废在途请求；关键词不动。 */
  function reset() {
    clearTimer()
    seq += 1
    controller?.abort()
    controller = null
    status.value = 'idle'
    ids.value = []
    matches.value = new Map()
    partial.value = false
    scannedSessions.value = 0
  }

  /** 清空关键词与结果（Esc / 返回 / 离开当前范围）。 */
  function clear() {
    keyword.value = ''
    reset()
  }

  function setKeyword(value: string, nextScope: ListFilterScope) {
    keyword.value = value
    scope = nextScope
    clearTimer()
    if (!active.value) {
      reset()
      return
    }
    timer = setTimeout(() => {
      timer = null
      void run()
    }, LIST_FILTER_DEBOUNCE_MS)
  }

  /** 立即搜索（回车 / 手动刷新）：丢弃还没触发的防抖。 */
  function runNow(nextScope: ListFilterScope) {
    scope = nextScope
    clearTimer()
    if (!active.value) {
      reset()
      return
    }
    void run()
  }

  async function run() {
    const mySeq = ++seq
    controller?.abort()
    const abort = new AbortController()
    controller = abort
    status.value = 'loading'
    try {
      const result = await filterSessions(keyword.value.trim(), {
        groupKey: scope.groupKey,
        status: scope.status,
        signal: abort.signal,
      })
      if (mySeq !== seq) return
      deps.ensureFilterEntities(result.items ?? [])
      const nextMatches = new Map<string, ListFilterMatch>()
      for (const [id, match] of Object.entries(result.matches ?? {})) {
        nextMatches.set(id, { titleHit: !!match?.titleHit, snippet: match?.snippet ?? null })
      }
      matches.value = nextMatches
      ids.value = (result.items ?? [])
        .map((session) => String(session.id))
        .filter((id) => nextMatches.has(id))
      partial.value = !!result.partial
      scannedSessions.value = Number(result.scannedSessions) || 0
      status.value = ids.value.length > 0 ? 'results' : 'empty'
    } catch {
      // 被新一轮请求取消的响应不算失败；其余按失败处理（结果区给重试入口，不弹全局 toast）
      if (mySeq !== seq || abort.signal.aborted) return
      status.value = 'error'
    } finally {
      if (controller === abort) controller = null
    }
  }

  return {
    keyword,
    status,
    ids,
    matches,
    partial,
    scannedSessions,
    active,
    setKeyword,
    runNow,
    clear,
    reset,
  }
}
