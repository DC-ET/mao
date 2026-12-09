<template>
  <ChatPanel />
</template>

<script setup lang="ts">
/**
 * 主会话 Pane 薄壳（分屏方案 §7.1 / §7.4）：ChatPanel 全局唯一（D4），分屏后仍只有一个实例。
 * 职责只有「让同一份 ChatPanel 知道自己属于哪一屏」：
 * - provide 覆盖 pane 相关键（currentPhase / chatFocusInput / chatPrefillInput / 输入注册表），
 *   其余上下文（agentId / executionMode / 12 个 newTask* / syncChatState / openSideTask 等）
 *   自 TaskView 原样透传，不在本层重建（漏项会导致 ChatPanel 的 inject(...)! 运行时报错）；
 * - pane 私有 phase 变化经 paneChatRegistry 上报宿主（TaskView 只镜像焦点 Pane，§7.1）；
 * - focus / prefill handle 按 Pane 登记进宿主注册表（全局入口按 chatPaneId 路由，§8.4）；
 * - 输入注册表登记 pane 归属（key 恒 'chat'，ChatInput.registerKey 不加 pane 维度，§7.4）。
 * 不新增 useChat 会话绑定入参（§7.2 范围修正）。
 */
import { inject, onUnmounted, provide, ref, watch, type Ref } from 'vue'
import ChatPanel from './ChatPanel.vue'
import type { TaskPhase } from '../../stores/session'
import type { CenterPaneId } from '../../types/file-browser'

/** 宿主（TaskView）提供的 pane 聊天登记通道。 */
interface PaneChatRegistry {
  /** pane 私有 phase 变化上报（宿主按焦点 Pane 镜像到 currentPhase，§7.1） */
  reportPhase: (paneId: CenterPaneId, phase: TaskPhase) => void
  /** focus / prefill handle 按 Pane 登记（全局入口取 chatPaneId 的 handle，§8.4） */
  registerHandles: (paneId: CenterPaneId, handles: { focus: () => void; prefill: (text: string) => void } | null) => void
  /** 本 Pane 是否当前焦点 Pane（BUG-1 守卫：宿主 currentPhase 只代表焦点 Pane，后台 Pane 不得采纳） */
  isFocused?: (paneId: CenterPaneId) => boolean
}

const props = defineProps<{ paneId: CenterPaneId }>()

// 宿主通道：inject（MainChatPane 在 TaskView 子树内，能拿到原版）
const registry = inject<PaneChatRegistry | null>('paneChatRegistry', null)
// 原版输入注册表（TaskView 的 chatInputHandles）：包装后透传，handle 存储语义不变
const registerChatInputBase = inject<(key: string, handle: {
  insertFileReference: (filePath: string) => void
  addReplyQuote: (text: string) => void
  insertFileRangeQuote: (quote: unknown) => void
}) => void>('registerChatInput', () => {})
const unregisterChatInputBase = inject<(key: string) => void>('unregisterChatInput', () => {})

// ===== pane 私有 currentPhase（§7.1：Pane 私有，宿主只镜像焦点 Pane）=====

const panePhase = ref<TaskPhase>('IDLE')
watch(panePhase, (phase) => {
  registry?.reportPhase(props.paneId, phase)
})

// 宿主 → pane 采纳（§7.1）：loadSession / 会话快照等宿主路径仍写 TaskView 的
// currentPhase（inject 到的是祖先 provide，非本组件自身的 provide），ChatPanel 不再
// 直接看到这些写入；这里采纳进 pane 私有值保持两条写路径一致（值相等自然收敛，无回环）。
// BUG-1 焦点守卫：宿主 currentPhase 只代表焦点 Pane（§7.1），后台 Pane 不得采纳——
// 否则焦点 Pane 的 phase 会经宿主镜像写进后台 Pane，切焦点后检查器显示错误状态。
// 守卫依赖归属判定而非值判定：后台 Pane 的合法值可能恰好等于焦点值。
const hostPhase = inject<Ref<TaskPhase>>('currentPhase')!
watch(hostPhase, (phase) => {
  if (registry?.isFocused && !registry.isFocused(props.paneId)) return
  if (phase !== panePhase.value) panePhase.value = phase
})

// ===== pane 私有 focus / prefill handle（§7.1：单例 ref 改按 Pane 存）=====
// ChatPanel setup 期间同步写 chatFocusInput.value = focus fn；这里 watch 变化即登记。

const paneFocusInput = ref<(() => void) | null>(null)
const panePrefillInput = ref<((text: string) => void) | null>(null)

watch(
  [paneFocusInput, panePrefillInput],
  ([focus, prefill]) => {
    if (focus && prefill) registry?.registerHandles(props.paneId, { focus, prefill })
    else registry?.registerHandles(props.paneId, null)
  },
  { immediate: true },
)

provide<Ref<TaskPhase>>('currentPhase', panePhase)
provide<Ref<(() => void) | null>>('chatFocusInput', paneFocusInput)
provide<Ref<((text: string) => void) | null> | null>('chatPrefillInput', panePrefillInput)

// ===== 输入注册表：key 不变（'chat'），附加 pane 归属（§7.1）=====

function registerChatInput(key: string, handle: {
  insertFileReference: (filePath: string) => void
  addReplyQuote: (text: string) => void
  insertFileRangeQuote: (quote: unknown) => void
}) {
  registerChatInputBase(key, handle)
}

function unregisterChatInput(key: string) {
  unregisterChatInputBase(key)
}

provide<(key: string, handle: {
  insertFileReference: (filePath: string) => void
  addReplyQuote: (text: string) => void
  insertFileRangeQuote: (quote: unknown) => void
}) => void>('registerChatInput', registerChatInput)
provide<(key: string) => void>('unregisterChatInput', unregisterChatInput)

// 卸载兜底：清 pane 归属与 phase 镜像（KeepAlive 缓存不触发 unmounted，跨 Pane 移动 remount 时由新实例覆盖登记）
onUnmounted(() => {
  registry?.registerHandles(props.paneId, null)
})
</script>
