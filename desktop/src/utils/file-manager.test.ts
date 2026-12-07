import { describe, expect, it } from 'vitest'
import type { FileNode } from '../types/file-browser'
import {
  canDropTarget,
  canDropTargetDir,
  dedupeMoveSources,
  effectiveDragSources,
  formatSize,
  formatTime,
  fileCategoryOf,
  iconKindOf,
  isValidEntryName,
  joinRel,
  parentDirOf,
  parseDragPaths,
  parsePrefs,
  serializePrefs,
  sortEntries,
  splitFileName,
} from './file-manager'

function node(partial: Partial<FileNode> & { name: string; path: string }): FileNode {
  return { isDirectory: false, ...partial }
}

describe('sortEntries', () => {
  const entries: FileNode[] = [
    node({ name: 'b.txt', path: 'b.txt', size: 200, mtime: 200 }),
    node({ name: 'a.txt', path: 'a.txt', size: 100, mtime: 100 }),
    node({ name: 'src', path: 'src', isDirectory: true, size: 0, mtime: 50 }),
    node({ name: 'docs', path: 'docs', isDirectory: true, size: 0, mtime: 500 }),
  ]

  it('directoriesFirstThenNameAsc', () => {
    expect(sortEntries(entries, 'name', 'asc').map((e) => e.name)).toEqual(['docs', 'src', 'a.txt', 'b.txt'])
  })

  it('nameDescFlipsWithinGroupsButKeepsDirectoriesFirst', () => {
    expect(sortEntries(entries, 'name', 'desc').map((e) => e.name)).toEqual(['src', 'docs', 'b.txt', 'a.txt'])
  })

  it('sortsBySizeAndMtime', () => {
    expect(sortEntries(entries, 'size', 'asc').map((e) => e.name)).toEqual(['docs', 'src', 'a.txt', 'b.txt'])
    expect(sortEntries(entries, 'mtime', 'desc').map((e) => e.name)).toEqual(['docs', 'src', 'b.txt', 'a.txt'])
  })

  it('tieBreaksByNameAsc', () => {
    const ties: FileNode[] = [
      node({ name: 'z.txt', path: 'z.txt', size: 10 }),
      node({ name: 'a.txt', path: 'a.txt', size: 10 }),
    ]
    expect(sortEntries(ties, 'size', 'desc').map((e) => e.name)).toEqual(['a.txt', 'z.txt'])
  })

  it('doesNotMutateInput', () => {
    const input = [node({ name: 'b', path: 'b' }), node({ name: 'a', path: 'a' })]
    sortEntries(input, 'name', 'asc')
    expect(input.map((e) => e.name)).toEqual(['b', 'a'])
  })
})

describe('canDropTarget', () => {
  const entries: FileNode[] = [
    node({ name: 'src', path: 'src', isDirectory: true }),
    node({ name: 'src', path: 'src/nested', isDirectory: true }),
    node({ name: 'a.txt', path: 'a.txt' }),
    node({ name: 'link', path: 'link', isDirectory: true, isSymlink: true }),
  ]

  it('allowsDropOnRealDirectory', () => {
    expect(canDropTarget(['a.txt'], 'src', entries)).toBe(true)
  })

  it('rejectsSelfAndDescendantsAndAncestors', () => {
    expect(canDropTarget(['src'], 'src', entries)).toBe(false)
    expect(canDropTarget(['src'], 'src/nested', entries)).toBe(false)
    expect(canDropTarget(['src/nested'], 'src', entries)).toBe(false)
  })

  it('rejectsFileAndSymlinkTargets', () => {
    expect(canDropTarget(['src'], 'a.txt', entries)).toBe(false)
    expect(canDropTarget(['a.txt'], 'link', entries)).toBe(false)
  })

  it('rejectsSameDirectoryMoves', () => {
    expect(canDropTarget(['src/a.ts'], 'src', entries)).toBe(false)
  })

  it('rejectsEmptyInputs', () => {
    expect(canDropTarget([], 'src', entries)).toBe(false)
    expect(canDropTarget(['a.txt'], '', entries)).toBe(false)
  })
})

describe('canDropTargetDir', () => {
  it('allowsDropOnCurrentDirForOutsideSources', () => {
    // 当前目录不在自己的子列表里，从侧边栏拖文件到管理器空白处应能落入
    expect(canDropTargetDir(['docs/a.md'], 'src')).toBe(true)
    expect(canDropTargetDir(['docs/a.md'], '')).toBe(true)
  })

  it('rejectsSelfAndDescendantsAndAncestors', () => {
    expect(canDropTargetDir(['src'], 'src')).toBe(false)
    expect(canDropTargetDir(['src'], 'src/nested')).toBe(false)
    expect(canDropTargetDir(['src/nested'], 'src')).toBe(false)
  })

  it('rejectsSameDirectoryMoves', () => {
    // 源已在目标目录下：同目录移动是无操作，后端会以「不能移动到自身」拒绝
    expect(canDropTargetDir(['a.txt'], '')).toBe(false)
    expect(canDropTargetDir(['src/a.ts'], 'src')).toBe(false)
  })

  it('rejectsEmptyInputs', () => {
    expect(canDropTargetDir([], 'src')).toBe(false)
    expect(canDropTargetDir([''], 'src')).toBe(false)
  })
})

describe('dedupeMoveSources', () => {
  it('removesDescendantsOfOtherSources', () => {
    expect(dedupeMoveSources(['src', 'src/a.ts', 'docs', 'docs/x/y.ts'])).toEqual(['src', 'docs'])
  })

  it('keepsSiblings', () => {
    expect(dedupeMoveSources(['a', 'b'])).toEqual(['a', 'b'])
  })
})

describe('effectiveDragSources', () => {
  it('carriesWholeSelectionWhenDraggedEntryIsSelected', () => {
    expect(effectiveDragSources('b.txt', ['a.txt', 'b.txt'])).toEqual(['a.txt', 'b.txt'])
  })

  it('carriesOnlyItselfWhenNotSelected', () => {
    expect(effectiveDragSources('c.txt', ['a.txt', 'b.txt'])).toEqual(['c.txt'])
  })
})

describe('parseDragPaths', () => {
  it('parsesValidArrays', () => {
    expect(parseDragPaths('["a","b"]')).toEqual(['a', 'b'])
  })

  it('returnsEmptyForGarbage', () => {
    expect(parseDragPaths(null)).toEqual([])
    expect(parseDragPaths('not json')).toEqual([])
    expect(parseDragPaths('{"a":1}')).toEqual([])
    expect(parseDragPaths('[1,2]')).toEqual([])
  })
})

describe('parentDirOf', () => {
  it('handlesRootNestedAndTrailing', () => {
    expect(parentDirOf('a.txt')).toBe('')
    expect(parentDirOf('src/a.txt')).toBe('src')
    expect(parentDirOf('a/b/c.txt')).toBe('a/b')
    expect(parentDirOf('/a.txt')).toBe('')
  })
})

describe('joinRel', () => {
  it('joinsWithSlashAndHandlesRoot', () => {
    expect(joinRel('', 'a.txt')).toBe('a.txt')
    expect(joinRel('src', 'a.txt')).toBe('src/a.txt')
  })
})

describe('isValidEntryName', () => {
  it('acceptsNormalAndDotNames', () => {
    expect(isValidEntryName('a.txt')).toBe(true)
    expect(isValidEntryName('  spaced  ')).toBe(true)
    expect(isValidEntryName('.gitignore')).toBe(true)
  })

  it('rejectsEmptySlashNullAndDots', () => {
    expect(isValidEntryName('')).toBe(false)
    expect(isValidEntryName('   ')).toBe(false)
    expect(isValidEntryName('a/b')).toBe(false)
    expect(isValidEntryName('a\0b')).toBe(false)
    expect(isValidEntryName('.')).toBe(false)
    expect(isValidEntryName('..')).toBe(false)
  })
})

describe('prefs', () => {
  it('roundTrips', () => {
    const prefs = { viewMode: 'list', sortBy: 'mtime', sortOrder: 'desc' } as const
    expect(parsePrefs(serializePrefs(prefs))).toEqual(prefs)
  })

  it('fallsBackForCorruptOrPartial', () => {
    expect(parsePrefs(null)).toEqual({ viewMode: 'grid', sortBy: 'name', sortOrder: 'asc' })
    expect(parsePrefs('{oops')).toEqual({ viewMode: 'grid', sortBy: 'name', sortOrder: 'asc' })
    expect(parsePrefs('{"viewMode":"weird","sortBy":"nope","sortOrder":"sideways"}')).toEqual({
      viewMode: 'grid',
      sortBy: 'name',
      sortOrder: 'asc',
    })
    expect(parsePrefs('{"sortBy":"size"}')).toEqual({ viewMode: 'grid', sortBy: 'size', sortOrder: 'asc' })
  })
})

describe('formatters', () => {
  it('formatSize', () => {
    expect(formatSize(undefined)).toBe('—')
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(2048)).toBe('2.0 KB')
    expect(formatSize(100 * 1024 * 1024)).toBe('100 MB')
  })

  // 回归：退出 while 时 value ∈ [100, 1024)，展示层对 value >= 100 走 Math.round，
  // 进位到 1024 就出现「1024 KB」这种跨档读数（与 usageFormat.pickTokenUnit 的 999.95 进位同口径）。
  it('formatSize 贴近单位上限时升档，不出现 1024 KB / 1024 GB', () => {
    expect(formatSize(1023.5 * 1024)).toBe('1.0 MB')
    expect(formatSize(1023.95 * 1024)).toBe('1.0 MB')
    expect(formatSize(1023.99 * 1024)).toBe('1.0 MB')
    expect(formatSize(1023.96 * 1024 ** 3)).toBe('1.0 TB')
    // TB 是最高档，没有上级可升：保持 1024 TB 而非伪造单位（与 pickTokenUnit 到 T 档后不再进位同口径）
    expect(formatSize(1023.99 * 1024 ** 4)).toBe('1024 TB')
    // 未触及上限时不提前升档
    expect(formatSize(1023.4 * 1024)).toBe('1023 KB')
    expect(formatSize(999 * 1024 * 1024)).toBe('999 MB')
  })

  it('formatTime', () => {
    expect(formatTime(undefined)).toBe('—')
    expect(formatTime(0)).toBe('—')
    expect(formatTime(Date.UTC(2026, 8, 20, 14, 30))).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})

describe('iconKindOf', () => {
  it('classifiesByTypeAndExtension', () => {
    expect(iconKindOf('src', true)).toBe('folder')
    expect(iconKindOf('link', true, true)).toBe('folder')
    expect(iconKindOf('link.txt', false, true)).toBe('link')
    expect(iconKindOf('a.PNG', false)).toBe('image')
    expect(iconKindOf('a.txt', false)).toBe('doc')
    expect(iconKindOf('noext', false)).toBe('doc')
    expect(iconKindOf('.gitignore', false)).toBe('doc')
  })
})

describe('fileCategoryOf', () => {
  it('目录恒为 dir，与扩展名无关（含名字带点的目录）', () => {
    expect(fileCategoryOf('src', true)).toBe('dir')
    expect(fileCategoryOf('docs.old', true)).toBe('dir')
  })

  it('四类着色按扩展名归类，大小写不敏感', () => {
    expect(fileCategoryOf('AGENTS.md', false)).toBe('doc')
    expect(fileCategoryOf('a.TXT', false)).toBe('doc')
    expect(fileCategoryOf('main.ts', false)).toBe('code')
    expect(fileCategoryOf('package.json', false)).toBe('code')
    expect(fileCategoryOf('index.html', false)).toBe('code')
    expect(fileCategoryOf('repro.sh', false)).toBe('script')
  })

  it('图片走 IMAGE_EXTENSIONS（与 iconKindOf 同一份清单，不各写一套）', () => {
    for (const name of ['a.png', 'a.JPG', 'a.jpeg', 'a.gif', 'a.webp', 'a.svg', 'a.bmp', 'a.ico']) {
      expect(fileCategoryOf(name, false), name).toBe('image')
      expect(iconKindOf(name, false), name).toBe('image')
    }
  })

  it('无扩展名 / 隐藏文件 / 未知扩展名归 other', () => {
    expect(fileCategoryOf('README', false)).toBe('other')
    expect(fileCategoryOf('.gitignore', false)).toBe('other')
    expect(fileCategoryOf('.env', false)).toBe('other')
    expect(fileCategoryOf('a.unknownext', false)).toBe('other')
  })
})

describe('splitFileName', () => {
  it('文件拆成主干 + 扩展名（扩展名保留点）', () => {
    expect(splitFileName('AGENTS.md', false)).toEqual({ stem: 'AGENTS', ext: '.md' })
    expect(splitFileName('a.b.ts', false)).toEqual({ stem: 'a.b', ext: '.ts' })
  })

  it('目录 / 隐藏文件 / 无扩展名 / 末尾是点 都不拆', () => {
    expect(splitFileName('docs.old', true)).toEqual({ stem: 'docs.old', ext: '' })
    expect(splitFileName('.env', false)).toEqual({ stem: '.env', ext: '' })
    expect(splitFileName('.gitignore', false)).toEqual({ stem: '.gitignore', ext: '' })
    expect(splitFileName('README', false)).toEqual({ stem: 'README', ext: '' })
    expect(splitFileName('foo.', false)).toEqual({ stem: 'foo.', ext: '' })
  })
})
