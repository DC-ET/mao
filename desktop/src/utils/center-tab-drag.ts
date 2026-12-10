/**
 * 中心 Tab 拖拽契约（分屏方案 §6.1 / 母方案 2026-11-08 D2+F9）：
 * - 载荷不落 dataTransfer：dragover 处于 protected mode 读不到 getData，drop 也不读——
 *   跨 Pane 载荷放这里的模块级状态（同页面共享），dataTransfer 只写 MIME 让 dragover 判型。
 * - 不写 text/plain：避免拖进输入框时被当成文本粘贴。
 * - MIME 与工作区文件拖入（application/x-mao-entries / -paths）互斥。
 */
import type { CenterPaneId } from '../types/file-browser'

/** 页签排序 / 跨 Pane 移动共用私有 MIME（母方案 D2 既有契约，保持不变）。 */
export const TAB_REORDER_MIME = 'application/x-mao-tab-reorder'

export interface CenterTabDragState {
  v: 1
  /** 被拖动页签 id（含 'chat'：chat 可跨 Pane 移动，D4） */
  tabId: string
  /** 拖拽源 Pane：dragover 时据此区分「同 Pane 排序」与「跨 Pane 移动」 */
  sourcePaneId: CenterPaneId
  /** 父会话 id 字符串：drop 时校验载荷属于当前会话，防陈旧载荷跨会话误用 */
  sessionKey: string
  /**
   * drop 一次性消费后置空：陈旧载荷不参与下一次判定。
   * dragend / dragleave / Esc / window blur 同样清空。
   */
  active: boolean
}

let dragState: CenterTabDragState | null = null

/** 拖拽开始：写模块级载荷。dataTransfer 的 setData / effectAllowed 由调用方组件完成（F9 契约分层）。 */
export function beginCenterTabDrag(payload: { tabId: string; sourcePaneId: CenterPaneId; sessionKey: string }): void {
  dragState = { v: 1, tabId: payload.tabId, sourcePaneId: payload.sourcePaneId, sessionKey: payload.sessionKey, active: true }
}

/** 读当前拖拽载荷（drop / dragover 消费；不读 dataTransfer.getData）。 */
export function readCenterTabDrag(): CenterTabDragState | null {
  return dragState && dragState.active ? dragState : null
}

/** 一次性消费后 / dragend / Esc / blur 兜底清空。 */
export function clearCenterTabDrag(): void {
  dragState = null
}

/** drop 校验：载荷存在、属于当前会话、且尚未被消费。 */
export function isValidCenterTabDrag(state: CenterTabDragState | null, sessionKey: string): state is CenterTabDragState {
  return !!state && state.active && state.sessionKey === sessionKey
}

/**
 * dragover 判型（protected mode 只能查 types）：Tab MIME 在 types 里即返回 true。
 * 与 hasWorkspaceDragPayload（entries/paths）互斥：两类载荷各自的 dragover handler
 * 只认自己的 MIME，不拦截对方的事件冒泡。
 */
export function hasCenterTabDragPayload(dt: DataTransfer | null): boolean {
  return !!dt && dt.types.includes(TAB_REORDER_MIME)
}

export type CenterSplitEdge = 'left' | 'right' | 'top' | 'bottom'

/** 边缘落点判定入参：DOMRect 或其最小形状子集。 */
export interface EdgeRect {
  left: number
  top: number
  width: number
  height: number
  right?: number
  bottom?: number
}

/**
 * 边缘落点判定（§6.2）：距哪条边不足 threshold 即返回该方向，否则 null。
 * threshold 支持两种形态（2026-12-10 由固定 28px 改为比例触发，触发区随容器尺寸走）：
 * - number：固定像素（老签名，向下兼容）。
 * - { ratioX, ratioY }：左右方向按容器宽度比例、上下方向按容器高度比例，
 *   换算成像素后走同一套最近边比较；角部仍命中更近的那条边。
 */
export function edgeFromPoint(
  rect: EdgeRect,
  x: number,
  y: number,
  threshold: number | { ratioX: number; ratioY: number },
): CenterSplitEdge | null {
  const rightEdge = rect.right ?? rect.left + rect.width
  const bottomEdge = rect.bottom ?? rect.top + rect.height
  // 左右方向按容器宽度换算阈值，上下方向按容器高度换算——两个轴互不干扰
  const pxX = typeof threshold === 'number' ? threshold : threshold.ratioX * rect.width
  const pxY = typeof threshold === 'number' ? threshold : threshold.ratioY * rect.height
  const fromLeft = x - rect.left
  const fromRightDist = rightEdge - x
  const fromTop = y - rect.top
  const fromBottomDist = bottomEdge - y
  if (fromLeft <= pxX && fromLeft <= fromRightDist && fromLeft <= fromTop && fromLeft <= fromBottomDist) return 'left'
  if (fromRightDist <= pxX && fromRightDist <= fromTop && fromRightDist <= fromBottomDist) return 'right'
  if (fromTop <= pxY && fromTop <= fromBottomDist) return 'top'
  if (fromBottomDist <= pxY) return 'bottom'
  return null
}
