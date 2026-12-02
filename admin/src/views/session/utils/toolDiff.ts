/** 管理后台工具卡片的 edit_file 行级 diff；与 desktop 同口径，独立实现避免跨应用引用。 */

const LCS_CELL_LIMIT = 2_000_000
const CONTEXT_LINES = 3

export type DiffLineType = 'context' | 'del' | 'add'

export interface DiffLine {
  type: DiffLineType
  text: string
}

export type DiffBlock =
  | { kind: 'hunk'; lines: DiffLine[] }
  | { kind: 'gap'; count: number }

export interface EditDiff {
  blocks: DiffBlock[]
  added: number
  deleted: number
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

type DiffOp = 'equal' | 'del' | 'add'

function diffOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0) return new Array<DiffOp>(m).fill('add')
  if (m === 0) return new Array<DiffOp>(n).fill('del')
  if (n * m > LCS_CELL_LIMIT) {
    return [...new Array<DiffOp>(n).fill('del'), ...new Array<DiffOp>(m).fill('add')]
  }

  const width = m + 1
  const dp = new Int32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + (j + 1)] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push('equal')
      i++
      j++
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push('del')
      i++
    } else {
      ops.push('add')
      j++
    }
  }
  while (i < n) { ops.push('del'); i++ }
  while (j < m) { ops.push('add'); j++ }
  return ops
}

/** 无变化时返回空 blocks；超 LCS 上限时安全退化为整段删除 + 新增。 */
export function buildEditDiff(oldText: string, newText: string): EditDiff {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  const ops = diffOps(a, b)
  const entries: DiffLine[] = []
  let ai = 0
  let bi = 0
  for (const op of ops) {
    if (op === 'equal') {
      entries.push({ type: 'context', text: a[ai++] })
      bi++
    } else if (op === 'del') {
      entries.push({ type: 'del', text: a[ai++] })
    } else {
      entries.push({ type: 'add', text: b[bi++] })
    }
  }

  const changed = entries.flatMap((entry, index) => entry.type === 'context' ? [] : [index])
  if (changed.length === 0) return { blocks: [], added: 0, deleted: 0 }

  const keep = new Set<number>()
  for (const index of changed) {
    for (let k = Math.max(0, index - CONTEXT_LINES); k <= Math.min(entries.length - 1, index + CONTEXT_LINES); k++) {
      keep.add(k)
    }
  }

  const blocks: DiffBlock[] = []
  let added = 0
  let deleted = 0
  let current: DiffLine[] = []
  let previous = -1
  for (const index of [...keep].sort((x, y) => x - y)) {
    if (index > previous + 1) {
      if (current.length > 0) blocks.push({ kind: 'hunk', lines: current })
      current = []
      blocks.push({ kind: 'gap', count: index - previous - 1 })
    }
    const entry = entries[index]
    current.push(entry)
    if (entry.type === 'add') added++
    if (entry.type === 'del') deleted++
    previous = index
  }
  if (current.length > 0) blocks.push({ kind: 'hunk', lines: current })
  return { blocks, added, deleted }
}
