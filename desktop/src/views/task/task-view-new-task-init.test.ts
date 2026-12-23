// 回归：新建会话页在 Web / 安卓生产构建下整页卡住。
//
// 根因：Vite 8 / Rolldown 把同时被静态导入的 device-info 并进 entry chunk，跨 chunk
// 动态 import('../../utils/device-info') 运行时按原导出名取 .getLocalDeviceId 得到
// undefined → TypeError 中断 enterNewTaskMode：initialLoading 永不置 false（刷新卡
// 「正在加载历史对话…」）、云端工作区列表永不拉取（选择器骨架不消失）。
// device-info 必须静态导入；构建产物另有 scripts/check-dynamic-imports.mjs 兜底。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const taskView = readFileSync(new URL('./TaskView.vue', import.meta.url), 'utf8')
const chatInput = readFileSync(new URL('../../components/chat/ChatInput.vue', import.meta.url), 'utf8')

function at(src: string, needle: string): number {
  const index = src.indexOf(needle)
  expect(index, `源码中未找到 ${needle}`).toBeGreaterThanOrEqual(0)
  return index
}

describe('新建会话初始化（生产构建不可再动态导入 entry 内模块）', () => {
  it('TaskView / ChatInput 静态导入 getLocalDeviceId，禁止动态 import device-info', () => {
    for (const src of [taskView, chatInput]) {
      expect(src).toContain("import { getLocalDeviceId } from '../../utils/device-info'")
      expect(src).not.toContain("await import('../../utils/device-info')")
    }
  })

  it('离开会话回到新建态（快速预填路径）必须补拉/回显云端工作区列表', () => {
    const start = at(taskView, 'watch(getRouteWatchState')
    const end = taskView.indexOf('onMounted(', start)
    expect(end).toBeGreaterThan(start)
    const watcher = taskView.slice(start, end)
    expect(watcher).toContain('sessionStore.cloudProjectsCache')
    expect(watcher).toContain('sessionStore.fetchCloudProjects()')
    expect(watcher).toContain('newTaskCloudProjects.value = projects')
  })
})
