/**
 * 中心 Tab Pane 归属的持久化（方案 2026-12-10 center-pane-persistence §2）：
 * 按父会话保存双 Pane 的 Tab 归属与焦点，刷新 / 冷启动后 applyPersistedPanes 还原。
 * 不保存 orientation / ratio（沿用全局 key mao:center-split-layout:v1，D14 不动），
 * 不保存文件类 Tab（刷新即丢，方案 A 口径）。
 */
import { safeRemoveItem, safeSetItem } from './safe-storage'
import type { CenterPaneId } from '../types/file-browser'

const STORAGE_PREFIX = 'mao:center-panes:'

/** 可还原的 Tab id 前缀 / 类型口径：文件类（file/diff/file_manager/git/browser_live/delivery 等）不参与。 */
export function isRestorablePaneTabId(tabId: string): boolean {
  if (tabId === 'chat' || tabId === 'trace' || tabId.startsWith('trace:')) return true
  // side / subagent 按数字锚定：占位边路 Tab（side:-{ts}，sideSessionId<=0）未落库，
  // 刷新后不存在，不可还原；数字解析失败同样拒绝。
  for (const prefix of ['side:', 'subagent:']) {
    if (tabId.startsWith(prefix)) {
      const n = Number(tabId.slice(prefix.length))
      return Number.isFinite(n) && n > 0
    }
  }
  return false
}

/** 持久化的一条 Pane：只存归属 id 数组与激活态，chat 不进 tabIds（不变量 1/7）。 */
export interface PersistedPaneState {
  id: CenterPaneId
  tabIds: string[]
  activeTabId: string
}

export interface PersistedCenterPanes {
  v: 1
  panes: PersistedPaneState[]
  chatPaneId: CenterPaneId
  activePaneId: CenterPaneId
  ts: number
}

/** 读取持久化 Pane 归属：坏 JSON / 形状不符 / 版本不符 / 单 Pane 返回 null（维持单屏现状）。 */
export function getPersistedCenterPanes(parentSessionId: string): PersistedCenterPanes | null {
  if (!parentSessionId) return null
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + parentSessionId)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedCenterPanes> | null
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null
    if (!Array.isArray(parsed.panes) || parsed.panes.length !== 2) return null
    if (typeof parsed.chatPaneId !== 'string' || typeof parsed.activePaneId !== 'string') return null
    const panes: PersistedPaneState[] = []
    for (const p of parsed.panes) {
      if (!p || typeof p.id !== 'string' || !Array.isArray(p.tabIds)) return null
      if (typeof p.activeTabId !== 'string') return null
      // chat 不进 tabIds：脏数据（旧版本误写）直接剔除
      const tabIds = p.tabIds.filter(id => typeof id === 'string' && id !== 'chat')
      panes.push({ id: p.id as CenterPaneId, tabIds, activeTabId: p.activeTabId })
    }
    const ids = panes.map(p => p.id)
    if (new Set(ids).size !== ids.length) return null
    if (!ids.includes(parsed.chatPaneId as CenterPaneId) || !ids.includes(parsed.activePaneId as CenterPaneId)) return null
    return {
      v: 1,
      panes,
      chatPaneId: parsed.chatPaneId as CenterPaneId,
      activePaneId: parsed.activePaneId as CenterPaneId,
      ts: typeof parsed.ts === 'number' ? parsed.ts : 0,
    }
  } catch {
    return null
  }
}

/**
 * 写入持久化 Pane 归属（调用方已按可还原口径过滤 tabIds / 剔除占位 Tab）。
 * 过滤后只剩单 Pane 时删除 key，不留脏数据——注意 chat 可能归属 secondary 且其
 * tabIds 为空（[side | chat] 分屏）：secondary「无 Tab 但拥有 chat」是合法双屏，
 * 只有 secondary 无 Tab 且不拥有 chat 才算收敛单屏。
 */
export function persistCenterPanes(
  parentSessionId: string,
  payload: Omit<PersistedCenterPanes, 'v' | 'ts'>,
): void {
  if (!parentSessionId || parentSessionId === '__new_task__') return
  const secondary = payload.panes.find(p => p.id === 'secondary')
  const secondaryEmptyWithoutChat = !secondary
    || (secondary.tabIds.length === 0 && payload.chatPaneId !== 'secondary')
  if (payload.panes.length < 2 || secondaryEmptyWithoutChat) {
    safeRemoveItem(STORAGE_PREFIX + parentSessionId)
    return
  }
  const record: PersistedCenterPanes = {
    v: 1,
    panes: payload.panes.map(p => ({ id: p.id, tabIds: [...p.tabIds], activeTabId: p.activeTabId })),
    chatPaneId: payload.chatPaneId,
    activePaneId: payload.activePaneId,
    ts: Date.now(),
  }
  safeSetItem(STORAGE_PREFIX + parentSessionId, JSON.stringify(record))
}

/** 删除指定会话的持久化 Pane 归属。 */
export function clearPersistedCenterPanes(parentSessionId: string): void {
  if (!parentSessionId) return
  safeRemoveItem(STORAGE_PREFIX + parentSessionId)
}

/**
 * 登出/换号时清除全部 Pane 归属记录：key 不含用户维度（sessionId 是服务端自增数字），
 * 同机换号后 ID 碰撞会复活上一账号的分屏归属。
 */
export function clearAllPersistedCenterPanes(): void {
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(STORAGE_PREFIX)) keys.push(key)
    }
    for (const key of keys) safeRemoveItem(key)
  } catch {
    /* localStorage 不可用时放弃清理 */
  }
}
