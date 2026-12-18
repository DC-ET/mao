import { describe, expect, it } from 'vitest'
import {
  CITATION_TONE_COUNT,
  citationCompactUrl,
  citationDisplayTitle,
  citationDomainPreview,
  citationHostname,
  citationSiteBadge,
  citationTooltip,
  citationUniqueBadges,
} from './citationDisplay'

describe('citationDisplay', () => {
  it('citationHostname 剥离 www. 并转为小写，非法 URL 返回空串', () => {
    expect(citationHostname('https://www.163.com/dy/article/1.html')).toBe('163.com')
    expect(citationHostname('https://NEWS.QQ.COM/rain/a/123')).toBe('news.qq.com')
    expect(citationHostname('not-a-url')).toBe('')
  })

  it('citationDisplayTitle 规整标题空白；空标题回落干净域名与路径', () => {
    expect(citationDisplayTitle({ url: 'https://example.com', title: '  标题\n\t副标题  ' })).toBe('标题 副标题')
    expect(citationDisplayTitle({ url: 'https://www.example.com/docs/guide/', title: '   ' })).toBe('example.com/docs/guide')
    expect(citationDisplayTitle({ url: 'https://www.example.com/', title: '' })).toBe('example.com')
  })

  it('citationCompactUrl 精简协议与 www.，超长时截断并加省略号', () => {
    expect(citationCompactUrl('https://www.example.com/a/b/')).toBe('example.com/a/b')
    const longUrl = `https://news.qq.com/${'segment/'.repeat(15)}`
    const compact = citationCompactUrl(longUrl)
    expect(compact.endsWith('…')).toBe(true)
    expect(compact.length).toBeLessThanOrEqual(68)
  })

  it('citationTooltip 合并标题与完整 URL，标题即 URL 时不重复', () => {
    expect(citationTooltip({ url: 'https://example.com/a', title: '测试标题' })).toBe('测试标题\nhttps://example.com/a')
    expect(citationTooltip({ url: 'not-a-url', title: '' })).toBe('not-a-url')
  })

  it('citationSiteBadge 跳过通用前缀子域提取品牌首字符，色调稳定在合法槽位内', () => {
    const qq = citationSiteBadge('https://news.qq.com/rain/a/123')
    expect(qq.host).toBe('news.qq.com')
    expect(qq.glyph).toBe('Q')
    expect(qq.tone).toBeGreaterThanOrEqual(0)
    expect(qq.tone).toBeLessThan(CITATION_TONE_COUNT)

    expect(citationSiteBadge('https://www.163.com/news/1').glyph).toBe('1')
    expect(citationSiteBadge('https://zh.wikipedia.org/wiki/Test').glyph).toBe('W')
    expect(citationSiteBadge('https://mp.weixin.qq.com/s/abc').glyph).toBe('W')
    expect(citationSiteBadge('https://www.gov.cn/zhengce/1').glyph).toBe('G')
    // 同站点不同路径色调一致
    expect(citationSiteBadge('https://news.qq.com/a').tone).toBe(citationSiteBadge('https://news.qq.com/b').tone)
  })

  it('citationUniqueBadges 按域名去重并截断上限', () => {
    const list = [
      { n: 1, url: 'https://news.qq.com/1', title: 'a' },
      { n: 2, url: 'https://news.qq.com/2', title: 'b' },
      { n: 3, url: 'https://www.163.com/1', title: 'c' },
      { n: 4, url: 'https://github.com/org/repo', title: 'd' },
      { n: 5, url: 'https://example.org/1', title: 'e' },
    ]
    const badges = citationUniqueBadges(list, 3)
    expect(badges.map((b) => b.host)).toEqual(['news.qq.com', '163.com', 'github.com'])
  })

  it('citationDomainPreview 返回去重后的前 N 个域名与余数', () => {
    const list = [
      { n: 1, url: 'https://news.qq.com/1', title: 'a' },
      { n: 2, url: 'https://news.qq.com/2', title: 'b' },
      { n: 3, url: 'https://www.163.com/1', title: 'c' },
      { n: 4, url: 'https://github.com/org/repo', title: 'd' },
      { n: 5, url: 'https://example.org/1', title: 'e' },
    ]
    expect(citationDomainPreview(list, 2)).toEqual({
      hosts: ['news.qq.com', '163.com'],
      extraCount: 2,
    })
  })
})
