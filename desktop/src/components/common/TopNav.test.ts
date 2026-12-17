import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const topNavSrc = read('./TopNav.vue')
const settingsViewSrc = read('../../views/settings/SettingsView.vue')

describe('TopNav 设置页顶栏行为（源码级回归）', () => {
  it('设置页隐藏无用的「左侧面板」与「右侧面板」切换图标', () => {
    expect(topNavSrc).toContain('<el-tooltip v-if="!isSettingsRoute" content="左侧面板"')
    expect(topNavSrc).toContain('<el-tooltip v-if="!isSettingsRoute" content="右侧面板"')
  })

  it('设置页顶栏左侧展示带文案的「返回工作台」按钮并复用 goBackFromSettings', () => {
    expect(topNavSrc).toMatch(
      /<button[\s\S]*?v-if="isSettingsRoute"[\s\S]*?class="nav-back-btn"[\s\S]*?aria-label="返回工作台"[\s\S]*?@click="goBackFromSettings"[\s\S]*?<span>返回工作台<\/span>[\s\S]*?<\/button>/
    )
  })

  it('设置页左侧栏不再重复渲染「返回工作台」按钮', () => {
    expect(settingsViewSrc).not.toContain('settings-back')
    expect(settingsViewSrc).not.toContain('返回工作台')
  })

  it('顶栏红绿灯留白仅对 macOS Electron 生效，Web 浏览器透传 isElectronClient 靠左显示', () => {
    expect(topNavSrc).toContain('const isElectron = isElectronClient()')
    expect(topNavSrc).toContain('shouldReserveMacTrafficLightInset(isMacPlatform, screenFilling.value, isElectron)')
  })
})
