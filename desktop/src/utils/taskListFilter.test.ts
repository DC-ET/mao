import { describe, expect, it } from 'vitest'
import {
  listFilterParts,
  listFilterPartialHint,
  listFilterPlaceholder,
  listFilterScopeNote,
} from './taskListFilter'

describe('列表过滤文案', () => {
  it('占位与范围说明按范围区分；工作区内不限时间所以没有说明', () => {
    expect(listFilterPlaceholder(true)).toBe('搜索本工作区的任务')
    expect(listFilterPlaceholder(false)).toBe('搜索所有工作区的任务')
    expect(listFilterScopeNote(true, 90)).toBe('')
    expect(listFilterScopeNote(false, 90)).toBe('标题不限时间，消息正文限最近 90 天')
    expect(listFilterScopeNote(false, 30)).toContain('最近 30 天')
  })

  it('没扫完的提示带上实际覆盖数；并发闸门直接拒绝时覆盖数为 0', () => {
    expect(listFilterPartialHint(120)).toBe('消息正文只检查了最近活跃的 120 个任务，结果可能不全')
    expect(listFilterPartialHint(0)).toBe('消息正文没有检查完，结果可能不全')
  })
})

describe('listFilterParts', () => {
  it('按整串字面量高亮、忽略大小写，多处命中各自成段', () => {
    expect(listFilterParts('Login 失败，再 login 一次', 'login')).toEqual([
      { text: 'Login', hit: true },
      { text: ' 失败，再 ', hit: false },
      { text: 'login', hit: true },
      { text: ' 一次', hit: false },
    ])
  })

  it('关键词含空白时整串匹配，不拆词', () => {
    expect(listFilterParts('a b c', 'a b')).toEqual([
      { text: 'a b', hit: true },
      { text: ' c', hit: false },
    ])
    expect(listFilterParts('a x b', 'a b')).toEqual([{ text: 'a x b', hit: false }])
  })

  it('正则元字符按字面量处理', () => {
    expect(listFilterParts('v1.2 (beta) [x]', '(beta) [x]')).toEqual([
      { text: 'v1.2 ', hit: false },
      { text: '(beta) [x]', hit: true },
    ])
    expect(listFilterParts('a.c abc', 'a.c')).toEqual([
      { text: 'a.c', hit: true },
      { text: ' abc', hit: false },
    ])
  })

  it('空文本或空关键词返回单段原文', () => {
    expect(listFilterParts('', 'x')).toEqual([{ text: '', hit: false }])
    expect(listFilterParts('标题', '  ')).toEqual([{ text: '标题', hit: false }])
  })
})
