import { describe, expect, it } from 'vitest'
import { APP_RETURN_DEEP_LINK, isAndroidBrowser } from './app-return'

// 回调页据此分流：安卓系统浏览器停在「返回 App」卡片，桌面走关窗+页内跳转
describe('isAndroidBrowser', () => {
  it('识别安卓系统浏览器 UA', () => {
    expect(isAndroidBrowser('Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Mobile Safari/537.36')).toBe(true)
  })

  it('桌面与 iOS Safari UA 判否', () => {
    expect(isAndroidBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36')).toBe(false)
    expect(isAndroidBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe(false)
  })

  it('deep link 常量固定为 mao scheme（与 AndroidManifest intent-filter 对齐）', () => {
    expect(APP_RETURN_DEEP_LINK).toBe('mao://return')
  })
})
