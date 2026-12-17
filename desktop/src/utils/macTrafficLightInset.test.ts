import { describe, expect, it } from 'vitest'
import { isScreenFillingWindow, reserveMacTrafficLightInset } from './macTrafficLightInset'

describe('isScreenFillingWindow', () => {
  it('内容区铺满整屏视为全屏', () => {
    expect(isScreenFillingWindow(1440, 900, 1440, 900)).toBe(true)
  })

  it('1px 取整误差仍视为全屏', () => {
    expect(isScreenFillingWindow(1439, 901, 1440, 900)).toBe(true)
  })

  it('停在菜单栏下的窗口不是全屏', () => {
    expect(isScreenFillingWindow(1440, 875, 1440, 900)).toBe(false)
  })

  it('程序坞在侧边时的缩放窗口不是全屏', () => {
    expect(isScreenFillingWindow(1360, 900, 1440, 900)).toBe(false)
  })
})

describe('reserveMacTrafficLightInset', () => {
  it('macOS Electron 窗口态留白，全屏不留', () => {
    expect(reserveMacTrafficLightInset(true, false, true)).toBe(true)
    expect(reserveMacTrafficLightInset(true, true, true)).toBe(false)
  })

  it('macOS Web 浏览器不留白（红绿灯不在页面内容区）', () => {
    expect(reserveMacTrafficLightInset(true, false, false)).toBe(false)
    expect(reserveMacTrafficLightInset(true, true, false)).toBe(false)
  })

  it('非 macOS 不留白', () => {
    expect(reserveMacTrafficLightInset(false, false, true)).toBe(false)
    expect(reserveMacTrafficLightInset(false, true, true)).toBe(false)
    expect(reserveMacTrafficLightInset(false, false, false)).toBe(false)
  })
})
