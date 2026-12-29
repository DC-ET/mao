// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, type App } from 'vue'
import FileManagerList from './FileManagerList.vue'
import FileManagerGrid from './FileManagerGrid.vue'
import type { FileNode } from '../../types/file-browser'

const entry: FileNode = {
  name: 'a.txt',
  path: 'a.txt',
  isDirectory: false,
  isSymlink: false,
  size: 10,
  mtime: 0,
}

describe.each([
  ['FileManagerList', FileManagerList],
  ['FileManagerGrid', FileManagerGrid],
])('%s rename input', (_name, component) => {
  let host: HTMLDivElement
  let app: App

  function mount() {
    const committed: Array<[string, string]> = []
    const canceled: number[] = []
    const Host = defineComponent({
      setup() {
        return () => h(component as never, {
          entries: [entry],
          selectedPaths: [],
          renamingPath: 'a.txt',
          creating: null,
          dropTargetPath: '',
          'onCommit-rename': (path: string, name: string) => committed.push([path, name]),
          'onCancel-edit': () => canceled.push(1),
        })
      },
    })
    app = createApp(Host)
    app.mount(host)
    return { committed, canceled }
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    app.unmount()
    host.remove()
    document.body.innerHTML = ''
  })

  it('Esc cancels the draft instead of committing the rename', () => {
    const { committed, canceled } = mount()
    const input = host.querySelector('input') as HTMLInputElement
    input.value = 'renamed.txt'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(committed).toEqual([])
    expect(canceled).toHaveLength(1)
  })

  it('Enter still commits the rename', () => {
    const { committed, canceled } = mount()
    const input = host.querySelector('input') as HTMLInputElement
    input.value = 'renamed.txt'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(committed).toEqual([['a.txt', 'renamed.txt']])
    expect(canceled).toEqual([])
  })
})
