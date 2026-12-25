// @vitest-environment jsdom
/**
 * 共享工作区默认头像：专属实色磁贴 + 双人剪影（SharedWorkspaceGlyph），
 * 不再回落到其他 kind 共用的线性文件夹；自定义头像时剪影退化成右下角小标。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createApp, h } from 'vue'
import TaskSidebarAvatar from './TaskSidebarAvatar.vue'
import type { GroupIconKind } from '../../utils/cloud-project'

function mount(props: { kind: GroupIconKind; imageUrl?: string }) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(TaskSidebarAvatar, { mark: '', tone: 'slate', ...props }) })
  app.mount(host)
  return { host, unmount: () => app.unmount() }
}

describe('TaskSidebarAvatar 共享工作区默认头像', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('无自定义头像：剪影铺满头像，标题为共享工作区', () => {
    const { host, unmount } = mount({ kind: 'shared' })
    const kind = host.querySelector('.avatar-kind') as HTMLElement
    expect(kind.classList.contains('kind-shared')).toBe(true)
    expect(kind.classList.contains('is-main')).toBe(true)
    expect(kind.getAttribute('title')).toBe('共享工作区')
    expect(kind.querySelector('svg.shared-workspace-glyph')).toBeTruthy()
    expect(kind.querySelectorAll('svg').length).toBe(1)
    unmount()
  })

  it('有自定义头像：图片在上，剪影退化为右下角小标', () => {
    const { host, unmount } = mount({ kind: 'shared', imageUrl: 'https://example.com/a.png' })
    const kind = host.querySelector('.avatar-kind') as HTMLElement
    expect(kind.classList.contains('is-main')).toBe(false)
    expect(kind.querySelector('svg.shared-workspace-glyph')).toBeTruthy()
    expect(host.querySelector('img.avatar-photo')).toBeTruthy()
    unmount()
  })

  it('其他 kind 不出现共享剪影', () => {
    const { host, unmount } = mount({ kind: 'folder' })
    expect(host.querySelector('.avatar-kind.kind-folder')).toBeTruthy()
    expect(host.querySelector('svg.shared-workspace-glyph')).toBeNull()
    unmount()
  })

  it('本地目录识别出设备平台时显示平台图标（同「我的设备」）', () => {
    for (const [kind, platform] of [['macos', 'macos'], ['windows', 'windows'], ['linux', 'linux']] as const) {
      const { host, unmount } = mount({ kind })
      const kindEl = host.querySelector('.avatar-kind') as HTMLElement
      expect(kindEl.classList.contains(`kind-${kind}`)).toBe(true)
      expect(kindEl.getAttribute('title')).toBe('本地目录')
      const icon = kindEl.querySelector('svg.device-platform-icon') as SVGElement | null
      expect(icon?.getAttribute('data-platform')).toBe(platform)
      expect(kindEl.querySelector('svg.shared-workspace-glyph')).toBeNull()
      unmount()
    }
  })

  it('折叠区入口头像使用双向下箭头，不复用档案盒图形', () => {
    const { host, unmount } = mount({ kind: 'fold' })
    const kindEl = host.querySelector('.avatar-kind.kind-fold') as HTMLElement
    expect(kindEl.getAttribute('title')).toBe('折叠区')
    const icon = kindEl.querySelector('svg') as SVGElement
    expect(icon.querySelectorAll('path').length).toBe(2)
    expect(icon.querySelector('rect')).toBeNull()
    unmount()
  })

  it('已归档入口头像使用档案盒图形', () => {
    const { host, unmount } = mount({ kind: 'archive' })
    const kindEl = host.querySelector('.avatar-kind.kind-archive') as HTMLElement
    expect(kindEl.getAttribute('title')).toBe('已归档')
    const icon = kindEl.querySelector('svg') as SVGElement
    expect(icon.querySelector('rect')).toBeTruthy()
    expect(icon.querySelectorAll('path').length).toBe(2)
    unmount()
  })
})
