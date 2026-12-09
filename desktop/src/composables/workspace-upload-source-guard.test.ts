import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const fileManagerPath = fileURLToPath(new URL('../components/file-browser/FileManagerPanel.vue', import.meta.url))
const fileTreePath = fileURLToPath(new URL('../components/file-browser/FileTree.vue', import.meta.url))

describe('workspace upload source guard', () => {
  it('文件管理面板不再持有单槽上传控制器或主动 abort 旧请求', () => {
    const source = readFileSync(fileManagerPath, 'utf8')
    expect(source).not.toContain('uploadController')
    expect(source).not.toContain('previous?.abort()')
    expect(source).not.toContain('.abort()')
  })

  it('文件树卸载不 abort 队列上传，新上传不替换旧控制器', () => {
    const source = readFileSync(fileTreePath, 'utf8')
    expect(source).not.toContain('uploadController')
    expect(source).not.toContain('previous?.abort()')
    expect(source).not.toContain('.abort()')
  })
})
