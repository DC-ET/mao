'use strict'

/**
 * open-in-browser IPC 回归：文件预览 / 文件树右键「在浏览器中打开」。
 *
 * 只放行 .html / .htm 的绝对路径（这个通道只服务 HTML 预览，不做通用文件打开器），
 * 交给 shell.openPath 由系统默认浏览器打开；空路径 / 非 HTML / 系统打开失败都回
 * { ok: false, error }，渲染层据此提示。
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('./mainShellHarness.cjs')

test('HTML 绝对路径：交给 shell.openPath，返回 ok', async () => {
  const h = await loadMain({})
  const result = await h.invoke('open-in-browser', '/Users/u/work/gomoku.html')
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(h.state.openPaths, ['/Users/u/work/gomoku.html'])
})

test('.htm 与大小写扩展名同样放行', async () => {
  const h = await loadMain({})
  assert.deepEqual(await h.invoke('open-in-browser', 'C:\\work\\a.HTM'), { ok: true })
  assert.deepEqual(h.state.openPaths, ['C:\\work\\a.HTM'])
})

test('非 HTML 文件拒绝，不调 shell.openPath', async () => {
  const h = await loadMain({})
  const result = await h.invoke('open-in-browser', '/Users/u/work/secret.sh')
  assert.equal(result.ok, false)
  assert.match(result.error, /HTML/)
  assert.deepEqual(h.state.openPaths, [])
})

test('空路径 / 非字符串拒绝', async () => {
  const h = await loadMain({})
  assert.equal((await h.invoke('open-in-browser', '   ')).ok, false)
  assert.equal((await h.invoke('open-in-browser', null)).ok, false)
  assert.deepEqual(h.state.openPaths, [])
})

test('系统打开失败时把原因带回渲染层', async () => {
  const h = await loadMain({ openPathError: 'Failed to open path' })
  const result = await h.invoke('open-in-browser', '/Users/u/work/gomoku.html')
  assert.deepEqual(result, { ok: false, error: 'Failed to open path' })
  assert.deepEqual(h.state.openPaths, ['/Users/u/work/gomoku.html'])
})
