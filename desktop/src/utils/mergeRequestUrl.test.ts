// mergeRequestUrl 纯函数单测（技术方案 2026-12-26 §4.5）：
// 远端地址解析全表与非法输入、四类平台模板、协议沿用、URL 安全分支名校验、
// 主机精确匹配、覆盖表存取与损坏兜底、模板校验逐条规则。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  parseGitRemoteUrl,
  detectMergeRequestKind,
  buildMergeRequestUrl,
  isUrlSafeRefName,
  loadMergeRequestOverrides,
  saveMergeRequestOverride,
  clearMergeRequestOverride,
  validateMergeRequestTemplate,
  type StorageLike,
} from './mergeRequestUrl'

describe('parseGitRemoteUrl', () => {
  const cases: Array<[string, ReturnType<typeof parseGitRemoteUrl>]> = [
    ['git@github.com:org/repo.git', { scheme: 'https', host: 'github.com', path: 'org/repo' }],
    ['ssh://git@gitlab.corp.local:2222/group/sub/repo.git', { scheme: 'https', host: 'gitlab.corp.local', path: 'group/sub/repo' }],
    ['https://github.com/org/repo', { scheme: 'https', host: 'github.com', path: 'org/repo' }],
    // 已脱敏输入（***@）
    ['https://***@git.corp.local/team/repo.git', { scheme: 'https', host: 'git.corp.local', path: 'team/repo' }],
    // 未脱敏输入（防御：丢弃 userinfo）
    ['https://user:token@git.corp.local/team/repo.git', { scheme: 'https', host: 'git.corp.local', path: 'team/repo' }],
    ['ssh://user:token@git.corp.local/team/repo.git', { scheme: 'https', host: 'git.corp.local', path: 'team/repo' }],
    // http 沿用协议与端口
    ['http://gitea.corp.local:3000/team/repo.git', { scheme: 'http', host: 'gitea.corp.local:3000', path: 'team/repo' }],
    ['http://192.168.1.10:3000/team/repo', { scheme: 'http', host: '192.168.1.10:3000', path: 'team/repo' }],
    // ssh 端口是 SSH 端口，不进网页地址
    ['ssh://git@gitlab.com/group/repo.git', { scheme: 'https', host: 'gitlab.com', path: 'group/repo' }],
    ['git://github.com/org/repo.git', { scheme: 'https', host: 'github.com', path: 'org/repo' }],
  ]

  it.each(cases)('%s → %j', (input, expected) => {
    expect(parseGitRemoteUrl(input)).toEqual(expected)
  })

  it('非法输入返回 null', () => {
    for (const input of [
      '',
      '   ',
      null,
      undefined,
      'file:///srv/git/repo.git',
      'C:/work/repo',
      'C:\\work\\repo',
      '/srv/git/repo.git',
      'git@host:org/../repo.git',
      'git@host:org/repo/./x.git',
      'git@host:only-one-segment',
      'https://github.com/single',
      'https://github.com',
      'https://org/repo',
      'not a url at all',
    ] as Array<string | null | undefined>) {
      expect(parseGitRemoteUrl(input), `expect null for ${input}`).toBeNull()
    }
  })

  it('大小写主机转小写、结尾 .git 去掉一次', () => {
    expect(parseGitRemoteUrl('git@GitHub.COM:Org/Repo.Git')).toEqual({ scheme: 'https', host: 'github.com', path: 'Org/Repo' })
  })

  it('repo 名本身以 .git 结尾再去一次 .git 也兼容', () => {
    expect(parseGitRemoteUrl('https://github.com/org/repo.git.git')).toEqual({ scheme: 'https', host: 'github.com', path: 'org/repo.git' })
  })
})

describe('detectMergeRequestKind', () => {
  it('内置域名精确匹配', () => {
    expect(detectMergeRequestKind('github.com')).toBe('github')
    expect(detectMergeRequestKind('gitlab.com')).toBe('gitlab')
    expect(detectMergeRequestKind('bitbucket.org')).toBe('bitbucket')
    expect(detectMergeRequestKind('GITHUB.COM')).toBe('github')
  })

  it('后缀相似的主机不命中，自建实例返回 null', () => {
    expect(detectMergeRequestKind('github.com.evil.example')).toBeNull()
    expect(detectMergeRequestKind('notgithub.com')).toBeNull()
    expect(detectMergeRequestKind('git.corp.local')).toBeNull()
    expect(detectMergeRequestKind('')).toBeNull()
  })
})

describe('isUrlSafeRefName', () => {
  it('接受常见与含特殊字符的合法分支名', () => {
    for (const name of ['main', 'feature/x', 'release-1.0', 'v1.2.3', 'a_b/c-d', '分支名', 'feature#123', 'a'.repeat(200)]) {
      expect(isUrlSafeRefName(name), name).toBe(true)
    }
  })

  it('拒绝会破坏地址结构的形态', () => {
    for (const name of [
      '',
      ' leading space',
      'trailing space ',
      'has space',
      'tab\tinside',
      'ctrl\u0001char',
      'a'.repeat(201),
      '/leading',
      'trailing/',
      'double//slash',
      'dot..dot',
      'a/./b',
      'a/../b',
      '.',
      '..',
      'x/.',
    ]) {
      expect(isUrlSafeRefName(name), name).toBe(false)
    }
  })
})

describe('buildMergeRequestUrl', () => {
  it('GitHub：compare 模板 + expand=1，分支名编码', () => {
    expect(
      buildMergeRequestUrl({ remoteUrl: 'git@github.com:org/repo.git', source: 'feature/login', target: 'main' }),
    ).toBe('https://github.com/org/repo/compare/main...feature%2Flogin?expand=1')
  })

  it('GitLab：merge_requests/new 查询串', () => {
    expect(
      buildMergeRequestUrl({ remoteUrl: 'https://gitlab.com/group/repo', source: 'feat', target: 'master' }),
    ).toBe('https://gitlab.com/group/repo/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat&merge_request%5Btarget_branch%5D=master')
  })

  it('Gitea / Bitbucket 模板', () => {
    // gitea.com 是公网 Gitea 实例，但设计上不内置（§8 待核对），走覆盖
    expect(
      buildMergeRequestUrl({
        remoteUrl: 'https://gitea.com/org/repo',
        source: 'feat',
        target: 'main',
        override: { kind: 'gitea' },
      }),
    ).toBe('https://gitea.com/org/repo/compare/main...feat')
    expect(
      buildMergeRequestUrl({ remoteUrl: 'https://bitbucket.org/team/repo', source: 'feat', target: 'main' }),
    ).toBe('https://bitbucket.org/team/repo/pull-requests/new?source=feat&dest=main')
  })

  it('http 自建实例沿用协议与端口', () => {
    expect(
      buildMergeRequestUrl({
        remoteUrl: 'http://gitea.corp.local:3000/team/repo.git',
        source: 'feat',
        target: 'main',
        override: { kind: 'gitea' },
      }),
    ).toBe('http://gitea.corp.local:3000/team/repo/compare/main...feat')
  })

  it('中文分支名编码后可构造', () => {
    expect(
      buildMergeRequestUrl({ remoteUrl: 'git@github.com:org/repo.git', source: '分支/名称', target: 'main' }),
    ).toBe('https://github.com/org/repo/compare/main...%E5%88%86%E6%94%AF%2F%E5%90%8D%E7%A7%B0?expand=1')
  })

  it('覆盖表优先于内置域名，template 覆盖优先生效', () => {
    const base = { remoteUrl: 'git@github.com:org/repo.git', source: 'feat', target: 'main' }
    expect(buildMergeRequestUrl({ ...base, override: { kind: 'gitlab' } })).toContain('/-/merge_requests/new?')
    expect(
      buildMergeRequestUrl({ ...base, override: { template: 'https://git.corp.local/{source}/{target}' } }),
    ).toBe('https://git.corp.local/feat/main')
  })

  it('自定义模板同名占位符多次出现时全部替换', () => {
    expect(
      buildMergeRequestUrl({
        remoteUrl: 'git@github.com:org/repo.git',
        source: 'feat',
        target: 'main',
        override: { template: 'https://git.corp.local/{source}?from={source}&to={target}' },
      }),
    ).toBe('https://git.corp.local/feat?from=feat&to=main')
  })

  it('未识别主机且无覆盖返回 null', () => {
    expect(buildMergeRequestUrl({ remoteUrl: 'git@git.corp.local:team/repo.git', source: 'feat', target: 'main' })).toBeNull()
  })

  it('非法分支、源目标相同、远端不可识别返回 null', () => {
    const base = { remoteUrl: 'git@github.com:org/repo.git', source: 'feat', target: 'main' }
    expect(buildMergeRequestUrl({ ...base, source: 'bad name' })).toBeNull()
    expect(buildMergeRequestUrl({ ...base, target: '' })).toBeNull()
    expect(buildMergeRequestUrl({ ...base, source: 'main', target: 'main' })).toBeNull()
    expect(buildMergeRequestUrl({ ...base, remoteUrl: 'file:///srv/repo.git' })).toBeNull()
    expect(buildMergeRequestUrl({ ...base, remoteUrl: '' })).toBeNull()
  })

  it('孤立代理项（encodeURIComponent 抛错）按非法处理', () => {
    expect(buildMergeRequestUrl({ remoteUrl: 'git@github.com:org/repo.git', source: '\ud800', target: 'main' })).toBeNull()
  })
})

// 内存 Storage，可注入失败与损坏数据
function memoryStorage(seed: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data: Record<string, string> = { ...seed }
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value
    },
    removeItem: (key) => {
      delete data[key]
    },
  }
}

describe('host overrides storage', () => {
  let store: ReturnType<typeof memoryStorage>

  beforeEach(() => {
    store = memoryStorage()
    vi.stubGlobal('window', { localStorage: store })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('保存后可读取，清除后回落到空', () => {
    saveMergeRequestOverride('git.corp.local', { kind: 'gitlab' }, store)
    expect(loadMergeRequestOverrides(store)).toEqual({ 'git.corp.local': { kind: 'gitlab' } })
    saveMergeRequestOverride('gitea.local:3000', { template: 'http://gitea.local:3000/{source}/{target}' }, store)
    expect(loadMergeRequestOverrides(store)['gitea.local:3000']).toEqual({ template: 'http://gitea.local:3000/{source}/{target}' })
    clearMergeRequestOverride('git.corp.local', store)
    expect(loadMergeRequestOverrides(store)).toEqual({ 'gitea.local:3000': { template: 'http://gitea.local:3000/{source}/{target}' } })
    clearMergeRequestOverride('gitea.local:3000', store)
    expect(loadMergeRequestOverrides(store)).toEqual({})
    expect(store.data['aw-git-mr-host-overrides']).toBeUndefined()
  })

  it('主机键转小写', () => {
    saveMergeRequestOverride('Git.Corp.Local', { kind: 'gitlab' }, store)
    expect(loadMergeRequestOverrides(store)['git.corp.local']).toEqual({ kind: 'gitlab' })
  })

  it('JSON 损坏按空表处理并清掉坏值', () => {
    store.data['aw-git-mr-host-overrides'] = '{not json'
    expect(loadMergeRequestOverrides(store)).toEqual({})
    expect(store.data['aw-git-mr-host-overrides']).toBeUndefined()
  })

  it('损坏但可解析的形态被过滤（数组、非法 kind、空 host）', () => {
    store.data['aw-git-mr-host-overrides'] = JSON.stringify({
      '': { kind: 'gitlab' },
      'bad.local': { kind: 'unknown-kind' },
      'good.local': { kind: 'gitea' },
      'tpl.local': { template: 'https://x/{source}/{target}' },
    })
    expect(loadMergeRequestOverrides(store)).toEqual({
      'good.local': { kind: 'gitea' },
      'tpl.local': { template: 'https://x/{source}/{target}' },
    })
  })

  it('getItem 抛错按空表处理', () => {
    const throwing = memoryStorage()
    throwing.getItem = () => {
      throw new Error('SecurityError')
    }
    expect(loadMergeRequestOverrides(throwing)).toEqual({})
  })

  it('setItem 抛错静默降级不崩溃', () => {
    const throwing = memoryStorage()
    throwing.setItem = () => {
      throw new Error('QuotaExceededError')
    }
    expect(() => saveMergeRequestOverride('x.local', { kind: 'gitea' }, throwing)).not.toThrow()
  })
})

describe('validateMergeRequestTemplate', () => {
  it('合法模板返回空串', () => {
    expect(validateMergeRequestTemplate('https://git.corp.local/{source}/{target}')).toBe('')
    expect(validateMergeRequestTemplate('http://g.local:3000/{path}/compare/{target}...{source}')).toBe('')
  })

  it('逐条非法原因', () => {
    expect(validateMergeRequestTemplate('')).toBe('模板不能为空')
    expect(validateMergeRequestTemplate('git.corp.local/{source}/{target}')).toBe('模板必须以 http:// 或 https:// 开头')
    expect(validateMergeRequestTemplate('ftp://git.corp.local/{source}/{target}')).toBe('模板必须以 http:// 或 https:// 开头')
    expect(validateMergeRequestTemplate('https://git.corp.local/{source}/{target} more')).toContain('空白')
    expect(validateMergeRequestTemplate('https://git.corp.local/{source}')).toContain('{target}')
    expect(validateMergeRequestTemplate('https://git.corp.local/{target}')).toContain('{source}')
    expect(validateMergeRequestTemplate('https://git.corp.local/{project}/{source}/{target}')).toContain('{project}')
  })
})
