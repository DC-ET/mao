import { describe, expect, it } from 'vitest'
import { resolveChatLinkTarget } from './chat-links'

/**
 * 聊天正文链接落点（2026-12-01 点文档链接白屏的回归）。
 *
 * 重点保护：相对/站内路径绝不再交给 WebView 整页导航；非外链、非锚点、越界路径
 * 一律归类为 blocked 或 file，只有命中应用路由才允许 router.push。
 */

const WORKSPACE = '/opt/mao-data/workspace/u/oc_test'

/** 模拟 router.resolve：只把已知路由当作站内路由，其余交回文件解析。 */
const knownRoutes = new Set(['/tasks/12', '/docs', '/docs/mao-cli', '/settings/profile'])
const isAppRoute = (path: string) => knownRoutes.has(path)

describe('resolveChatLinkTarget', () => {
  it('外链交给系统浏览器', () => {
    expect(resolveChatLinkTarget('https://example.com/a', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
    expect(resolveChatLinkTarget('http://example.com', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
    expect(resolveChatLinkTarget('mailto:a@example.com', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
  })

  it('页内锚点保留默认滚动', () => {
    expect(resolveChatLinkTarget('#91-一页纸提案', WORKSPACE, isAppRoute)).toEqual({ kind: 'anchor' })
  })

  it('相对路径解析为工作区文件', () => {
    expect(resolveChatLinkTarget('docs/patent/专利申请点挖掘规则.md', WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'docs/patent/专利申请点挖掘规则.md',
    })
  })

  it('带锚点的文件链接只取路径部分', () => {
    expect(resolveChatLinkTarget('docs/patent/a.md#section', WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'docs/patent/a.md',
    })
  })

  it('URL 编码的中文路径解码后仍落在工作区', () => {
    const encoded = 'docs/patent/%E4%B8%93%E5%88%A9.md'
    expect(resolveChatLinkTarget(encoded, WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'docs/patent/专利.md',
    })
  })

  it('工作区内的绝对路径转为相对路径', () => {
    expect(resolveChatLinkTarget(`${WORKSPACE}/docs/a.md`, WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'docs/a.md',
    })
  })

  it('站内绝对但非路由的路径按工作区相对路径解析', () => {
    expect(resolveChatLinkTarget('/docs/patent/a.md', WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'docs/patent/a.md',
    })
  })

  it('命中应用路由时走路由跳转', () => {
    expect(resolveChatLinkTarget('/tasks/12', WORKSPACE, isAppRoute)).toEqual({
      kind: 'route',
      href: '/tasks/12',
    })
    expect(resolveChatLinkTarget('/docs/mao-cli#abc', WORKSPACE, isAppRoute)).toEqual({
      kind: 'route',
      href: '/docs/mao-cli#abc',
    })
  })

  it('越界路径、危险协议、空链接一律阻止导航', () => {
    expect(resolveChatLinkTarget('../secret.md', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('docs/../../secret.md', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('..\\..\\secret.md', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('docs/a%00.md', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('javascript:alert(1)', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('data:text/html,x', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('file:///etc/passwd', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('//evil.example/x', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('?q=1', WORKSPACE, isAppRoute)).toEqual({ kind: 'blocked' })
  })

  it('站内保留前缀（uploads/api/admin）交给系统浏览器', () => {
    expect(resolveChatLinkTarget('/uploads/a.png', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
    expect(resolveChatLinkTarget('/api/v1/files', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
    expect(resolveChatLinkTarget('/admin/host-status', WORKSPACE, isAppRoute)).toEqual({ kind: 'external' })
  })

  it('带扩展名的站内路径优先按工作区文件解析，不被 /docs/:slug 吞掉', () => {
    const routeLike = (path: string) => path === '/docs/a.md'
    expect(resolveChatLinkTarget('/docs/a.md', WORKSPACE, routeLike)).toEqual({
      kind: 'file',
      path: 'docs/a.md',
    })
  })

  it('工作区外绝对路径按工作区相对路径兜底（不会读到工作区外）', () => {
    expect(resolveChatLinkTarget('/etc/passwd', WORKSPACE, isAppRoute)).toEqual({
      kind: 'file',
      path: 'etc/passwd',
    })
  })

  it('没有工作区时站内文件链接不导航', () => {
    expect(resolveChatLinkTarget('docs/a.md', undefined, isAppRoute)).toEqual({ kind: 'blocked' })
    expect(resolveChatLinkTarget('docs/a.md', '', isAppRoute)).toEqual({ kind: 'blocked' })
  })
})