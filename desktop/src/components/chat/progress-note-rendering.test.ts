// 执行进展播报的渲染接线回归（2026-11-30 乱序 / 间距修复）：
// 实时节点必须走 renderSegments 的合成段，不能固定挂气泡底部；历史组件必须自带
// assistant 同款 p 排版，因为 MessageBubble 的 scoped 样式跨不过组件边界。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const bubble = read('./MessageBubble.vue')
const historyLine = read('./ProgressNoteLine.vue')
const roundList = read('./ChatRoundList.vue')
const streamWs = read('../../composables/useStreamWS.ts')

describe('执行进展播报渲染接线', () => {
  it('实时播报作为合成 segment 插入时间线，不再固定渲染在气泡底部', () => {
    expect(bubble).toContain("v-else-if=\"seg.type === 'progress-note'\"")
    expect(bubble).toContain('insertProgressNoteAtRound(rendered, note)')
    expect(bubble).toContain('getLiveProgressNotes(props.sessionId, props.message.id)')
    expect(bubble).not.toContain('hasTextAtOrAfterRound')
    expect(bubble).not.toContain('v-if="liveProgressNote"')
  })

  it('工具组默认跨轮合并，只在播报落点轮边界断开（2026-12-10 播报落点拆分）', () => {
    expect(bubble).toContain('const progressNoteRounds = computed<ReadonlySet<number>>')
    expect(bubble).toContain('toolBufferRound !== seg.round')
    expect(bubble).toContain('shouldFlushToolBufferAtRound(toolBufferRound, progressNoteRounds.value, liveBackgroundNotices.value.length > 0)')
    expect(bubble).toContain('...(toolBufferRound != null ? { round: toolBufferRound } : {})')
    // 气泡级开关已删除：不能再「有任意播报就整条气泡逐轮拆」
    expect(bubble).not.toContain('splitToolGroupsByRound')
  })

  it('round_start 把轮次写入 store，供实时 segment 打标', () => {
    expect(streamWs).toMatch(/case 'round_start':[\s\S]*?sessionStore\.setLiveRound\(sessionId, Number\(data\.round\)\)/)
  })

  it('实时渲染显式要求 WS origin 驻留标记与固定宿主，不能用执行态或末条消息兜底', () => {
    expect(bubble).toContain('if (!sessionStore.isProgressNoteLive(props.sessionId)) return []')
    expect(bubble).toContain('getLiveProgressNotes(props.sessionId, props.message.id)')
    expect(bubble).not.toContain('getLiveProgressNoteHostId')
    expect(bubble).not.toContain('|| props.isLast')
    expect(bubble).not.toContain('!isAssistantRunning.value && !sessionStore.isProgressNoteLive')
  })

  it('历史播报锚点作为工具消息合并边界，避免播报掉到整组工具调用之后', () => {
    expect(roundList).toContain('progressNoteAnchorIds')
    expect(roundList).toContain('useMessageRounds(messagesRef, sendingRef, progressNoteAnchorIds)')
  })

  it('历史播报清零段落默认外边距，并复用 assistant 正文字号与行高', () => {
    expect(historyLine).toMatch(/\.progress-note-line\s*\{[^}]*color:\s*var\(--aw-body\)/s)
    expect(historyLine).toMatch(/\.progress-note-line\s*\{[^}]*font-size:\s*var\(--aw-text-caption\)/s)
    expect(historyLine).toMatch(/\.progress-note-line\s*\{[^}]*line-height:\s*2/s)
    expect(historyLine).toMatch(/\.progress-note-line :deep\(p\)\s*\{[^}]*margin:\s*0;/s)
    expect(historyLine).toMatch(/\.progress-note-line :deep\(p\)\s*\{[^}]*line-height:\s*2/s)
  })
})
