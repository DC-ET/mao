import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  TAB_REORDER_MIME,
  beginCenterTabDrag,
  clearCenterTabDrag,
  edgeFromPoint,
  hasCenterTabDragPayload,
  isValidCenterTabDrag,
  readCenterTabDrag,
} from './center-tab-drag'
import { persistCenterSplitLayout, readCenterSplitLayout } from './center-split-layout'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
})

const RECT = { left: 100, top: 100, width: 400, height: 300 }

describe('edgeFromPoint（分屏 §6.2 边缘落点）', () => {
  it('固定像素阈值：距左边缘 28px 内命中 left', () => {
    expect(edgeFromPoint(RECT, 115, 250, 28)).toBe('left')
  })

  it('固定像素阈值：距右边缘 28px 内命中 right', () => {
    expect(edgeFromPoint(RECT, 490, 250, 28)).toBe('right')
  })

  it('固定像素阈值：距上 / 下边缘 28px 内命中 top / bottom', () => {
    expect(edgeFromPoint(RECT, 300, 110, 28)).toBe('top')
    expect(edgeFromPoint(RECT, 300, 395, 28)).toBe('bottom')
  })

  it('固定像素阈值：内容区中心不命中任何边缘', () => {
    expect(edgeFromPoint(RECT, 300, 250, 28)).toBeNull()
  })

  it('固定像素阈值：角落点命中更近的那条边（左上角 → left）', () => {
    expect(edgeFromPoint(RECT, 105, 105, 28)).toBe('left')
  })

  it('比例阈值：1/3 触发带宽覆盖左 / 右 / 上 / 下（2026-12-10 由固定 28px 改为比例触发）', () => {
    const ratio = { ratioX: 1 / 3, ratioY: 1 / 3 }
    // 宽 400 → 左右带宽 133.3px；x=200（距左 100px）仍在 1/3 内
    expect(edgeFromPoint(RECT, 200, 250, ratio)).toBe('left')
    // x=400（距右 100px）命中 right
    expect(edgeFromPoint(RECT, 400, 250, ratio)).toBe('right')
    // 高 300 → 上下带宽 100px；y=150（距上 50px）命中 top
    expect(edgeFromPoint(RECT, 300, 150, ratio)).toBe('top')
    // y=350（距下 50px）命中 bottom
    expect(edgeFromPoint(RECT, 300, 350, ratio)).toBe('bottom')
  })

  it('比例阈值：四方向交界处不命中（约容器中心）', () => {
    expect(edgeFromPoint(RECT, 300, 250, { ratioX: 1 / 3, ratioY: 1 / 3 })).toBeNull()
  })

  it('比例阈值：角落点命中更近的那条边（左上角 → left）', () => {
    expect(edgeFromPoint(RECT, 105, 105, { ratioX: 1 / 3, ratioY: 1 / 3 })).toBe('left')
  })

  it('比例阈值：随容器尺寸缩放（窄容器触发带变窄，不会固定 1/3 像素）', () => {
    const narrow = { left: 0, top: 0, width: 120, height: 600 }
    const ratio = { ratioX: 1 / 3, ratioY: 1 / 3 }
    // 宽 120 → 左右带宽 40px：x=50 距左 50px，超出左右带；高 600 → 上下带 200px：y=50 命中 top
    expect(edgeFromPoint(narrow, 50, 50, ratio)).toBe('top')
    // x=30（距左 30px < 40px）命中 left
    expect(edgeFromPoint(narrow, 30, 300, ratio)).toBe('left')
  })
})

describe('模块级拖拽载荷（F9：drop 不读 getData）', () => {
  beforeEach(() => {
    clearCenterTabDrag()
  })

  it('beginCenterTabDrag 写入载荷，readCenterTabDrag 返回同载荷', () => {
    beginCenterTabDrag({ tabId: 'file:/ws/a.ts', sourcePaneId: 'main', sessionKey: '42' })
    const drag = readCenterTabDrag()
    expect(drag?.tabId).toBe('file:/ws/a.ts')
    expect(drag?.sourcePaneId).toBe('main')
    expect(drag?.sessionKey).toBe('42')
    expect(drag?.active).toBe(true)
  })

  it('sessionKey 不匹配时 isValidCenterTabDrag 拒绝（防陈旧载荷跨会话误用）', () => {
    beginCenterTabDrag({ tabId: 'x', sourcePaneId: 'main', sessionKey: '42' })
    expect(isValidCenterTabDrag(readCenterTabDrag(), '43')).toBe(false)
    expect(isValidCenterTabDrag(readCenterTabDrag(), '42')).toBe(true)
  })

  it('clearCenterTabDrag 后 read 返回 null，校验不通过', () => {
    beginCenterTabDrag({ tabId: 'x', sourcePaneId: 'main', sessionKey: '42' })
    clearCenterTabDrag()
    expect(readCenterTabDrag()).toBeNull()
    expect(isValidCenterTabDrag(readCenterTabDrag(), '42')).toBe(false)
  })

  it('无载荷时 readCenterTabDrag 返回 null', () => {
    expect(readCenterTabDrag()).toBeNull()
  })
})

describe('hasCenterTabDragPayload（dragover 判型，protected mode 只查 types）', () => {
  it('types 含 Tab MIME 即 true；工作区文件 MIME 不误判', () => {
    expect(hasCenterTabDragPayload({ types: [TAB_REORDER_MIME] } as unknown as DataTransfer)).toBe(true)
    expect(hasCenterTabDragPayload({ types: ['application/x-mao-entries'] } as unknown as DataTransfer)).toBe(false)
    expect(hasCenterTabDragPayload(null)).toBe(false)
  })
})

describe('center-split-layout 持久化（§9.1：仅方向与比例）', () => {
  beforeEach(() => {
    store.clear()
  })

  it('写入后读回一致', () => {
    persistCenterSplitLayout({ orientation: 'vertical', ratio: 0.4 })
    expect(readCenterSplitLayout()).toEqual({ v: 1, orientation: 'vertical', ratio: 0.4 })
  })

  it('比例越界钳制到 0.25–0.75', () => {
    persistCenterSplitLayout({ orientation: 'horizontal', ratio: 0.9 })
    expect(readCenterSplitLayout().ratio).toBe(0.75)
  })

  it('坏 JSON 回退缺省（horizontal + 0.5）', () => {
    store.set('mao:center-split-layout:v1', '{oops')
    expect(readCenterSplitLayout()).toEqual({ v: 1, orientation: 'horizontal', ratio: 0.5 })
  })

  it('空存储回退缺省', () => {
    expect(readCenterSplitLayout()).toEqual({ v: 1, orientation: 'horizontal', ratio: 0.5 })
  })
})

describe('分隔条操作按钮（用户实测：点击无反应）', () => {
  it('onDividerPointerdown 对 split-action-btn 早退：不 preventDefault、不 setPointerCapture，按钮 @click 可达', () => {
    const src = readFileSync(new URL('../components/center/CenterPaneLayout.vue', import.meta.url), 'utf8')
    const body = src.slice(
      src.indexOf('function onDividerPointerdown'),
      src.indexOf('\n}', src.indexOf('function onDividerPointerdown')),
    )
    // 按钮命中先 return（不接管指针）
    const guard = body.indexOf("closest?.('.split-action-btn')")
    expect(guard, 'pointerdown 缺按钮早退守卫').toBeGreaterThan(-1)
    const prevent = body.indexOf('e.preventDefault()')
    expect(prevent, '按钮守卫必须在 preventDefault 之前').toBeGreaterThan(-1)
    expect(guard).toBeLessThan(prevent)
    // 守卫命中即 return：closest 早退必须出现在函数体 preventDefault 之前，
    // 否则 preventDefault + pointer capture 会在按钮上先执行，吞掉后续 click 合成事件
    expect(guard).toBeLessThan(body.indexOf('setPointerCapture', prevent))
  })

  it('两个操作按钮各自带 @click 处理器与可访问名称（a11y 约定）', () => {
    const src = readFileSync(new URL('../components/center/CenterPaneLayout.vue', import.meta.url), 'utf8')
    expect(src).toContain('@click="toggleOrientation"')
    expect(src).toContain("@click=\"emit('close-split')\"")
    expect((src.match(/class="split-action-btn"/g) ?? []).length).toBe(2)
  })
})
