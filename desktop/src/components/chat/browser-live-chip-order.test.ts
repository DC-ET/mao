// 回归：浏览器直播 chip 的 computed + immediate watch 必须排在其依赖声明之后。
// 背景：V202 引入 showBrowserLiveChip 与 ensureReplayAvailability 的 immediate watch 时，
// 两块被放在 useChat() 解构（ChatPanel）与 realSessionId/parentExecutionMode（SideChatPanel）
// 之前。TS 不报错（闭包内前向引用合法）、vite build 也不执行代码，只有运行时立即求值才炸：
//   ReferenceError: Cannot access 'sessionId' before initialization
// 且它发生在 ChatPanel setup 里 → 整个 Vue app 挂载失败 → 桌面端整页白屏，
// E2E 里所有「登录后 app 壳」用例全挂（49 个），而单元测试全绿——正是测试抓不到的那类。
//
// 这是 TDZ 声明顺序的静态不变量：真挂载 ChatPanel（1489 行、注入项过多）能复现，
// 但成本远超收益；E2E 里「登录后 app 壳可用」已覆盖运行期后果，这里只守住顺序不退化。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')
const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')

/** 源码中出现位置（<0 即未找到，调用处需断言存在） */
function at(src: string, needle: string): number {
  const i = src.indexOf(needle)
  expect(i, `源码中未找到 ${needle}`).toBeGreaterThanOrEqual(0)
  return i
}

/** 断言 dependent 的首次出现晚于 dependency（即声明顺序正确，无 TDZ） */
function declaredAfter(src: string, dependent: string, dependency: string): void {
  const dep = at(src, dependency)
  const use = at(src, dependent)
  expect(use, `${dependent} 出现在 ${dependency} 之前（immediate watch 会 TDZ 崩整页）`).toBeGreaterThan(dep)
}

describe('浏览器直播 chip：依赖声明顺序（TDZ 回归）', () => {
  it('ChatPanel：showBrowserLiveChip / immediate watch 排在 useChat() 解构之后', () => {
    // sessionId 由 useChat() 解构产出，chip 计算与 watch 都读 sessionId.value
    const chatDestructure = at(chatPanel, '} = useChat(agentId, executionMode, newTaskModelId, permissionLevel)')
    expect(
      at(chatPanel, 'const showBrowserLiveChip = computed('),
      'showBrowserLiveChip 必须在 useChat() 解构之后：sessionId 是解构产物',
    ).toBeGreaterThan(chatDestructure)
    const watchAt = at(chatPanel, 'watch([() => sessionId.value, () => browserLiveStore.sessions[')
    expect(watchAt, '回放可用性 immediate watch 必须在 useChat() 解构之后').toBeGreaterThan(chatDestructure)
    // 该 watch 读 executionMode（inject 于脚本头部），确保没被挪到 inject 之前
    expect(watchAt).toBeGreaterThan(at(chatPanel, "const executionMode = inject<Ref<string>>('executionMode')!"))
  })

  it('ChatPanel：chip 的 immediate watch 保持 immediate（缺了它直播结束后不重探可用性）', () => {
    const watchBlock = chatPanel.slice(
      at(chatPanel, 'watch([() => sessionId.value, () => browserLiveStore.sessions['),
      at(chatPanel, 'function openBrowserLive()'),
    )
    expect(watchBlock).toContain('immediate: true')
    expect(watchBlock).toContain('ensureReplayAvailability')
  })

  it('SideChatPanel：chip 与 immediate watch 排在 realSessionId / hasRealSession / parentExecutionMode 之后', () => {
    declaredAfter(sidePanel, 'const showBrowserLiveChip = computed(', 'const realSessionId = ref(')
    declaredAfter(sidePanel, 'const showBrowserLiveChip = computed(', 'const hasRealSession = computed(')
    const watchAt = at(sidePanel, 'watch([() => realSessionId.value, () => browserLiveStore.sessions[')
    expect(
      watchAt,
      '回放可用性 immediate watch 必须在 realSessionId 与 parentExecutionMode 声明之后（回调立即执行会 TDZ）',
    ).toBeGreaterThan(at(sidePanel, 'const realSessionId = ref('))
    expect(watchAt).toBeGreaterThan(at(sidePanel, "const parentExecutionMode = inject<Ref<string>>('executionMode'"))
  })

  // 2026-12-07 反馈：一个会话用浏览器，所有进行中的会话都亮起同一个「浏览器」入口，
  // 点开还跟着「最近活跃直播」静默切会话。根因是 chip 用全局 hasAnyLive。
  it('ChatPanel：chip 改会话级（本会话 isLive || 回放可用），不再用全局 hasAnyLive', () => {
    const chipBlock = chatPanel.slice(
      at(chatPanel, 'const sessionLive = computed('),
      at(chatPanel, 'const otherLiveSessionId = computed'),
    )
    expect(chipBlock).toContain('sessions[String(sessionId.value')
    expect(chipBlock).toContain('replayAvailability')
    // 只断言真实调用：注释里保留 hasAnyLive 的由来说明是允许的
    expect(chipBlock).not.toContain('browserLiveStore.hasAnyLive')
  })

  it('ChatPanel：点 chip 走注入的显式会话入口，不再经 hub expand + CustomEvent', () => {
    const openBlock = chatPanel.slice(
      at(chatPanel, 'function openBrowserLive()'),
      at(chatPanel, 'async function openOtherSessionBrowserLive()'),
    )
    // Tab 归属本会话：显式传会话 id，不依赖「最近活跃直播」
    expect(openBlock).toContain('openBrowserLiveTab?.(sid)')
    expect(openBlock).not.toContain('browserLive?.expand')
    expect(openBlock).not.toContain('browser-live-expand')
    // 跨会话入口必须先建 Tab 再跳路由（顺序反了会重演「Tab 落错会话」竞态）
    const otherBlock = chatPanel.slice(at(chatPanel, 'async function openOtherSessionBrowserLive()'))
    expect(otherBlock.indexOf('openBrowserLiveTabFor(')).toBeLessThan(otherBlock.indexOf('router.push('))
  })
})
