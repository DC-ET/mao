import type { ToolCall } from '../types/chat'
import { buildEditDiff, type DiffBlock } from './toolDiff'
import { formatWaitDurationMs, shortShellTargetId } from './toolDisplay'

export const MAX_IMAGE_ITEMS = 9

export interface ImageGenItem {
  url: string
  path: string
  bytesLabel: string
  mimeTag: string
}

export interface ImageGenViewData {
  prompt: string
  model: string
  size: string
  items: ImageGenItem[]
  hiddenCount: number
}

export interface AskUserPair {
  question: string
  labels: string[]
  customInput: string
}

export type SubagentStatusKind = 'running' | 'ok' | 'fail' | 'muted'

export interface SubagentProgressRow {
  taskId: number | null
  agentType: string
  status: string
  statusKind: SubagentStatusKind
  stats: string
  recentOutput: string
}

export interface GrepRow {
  line: number
  content: string
  contextual: boolean
}

export interface GrepGroup {
  file: string
  rows: GrepRow[]
}

export type ShellAwaitStatusKind = 'running' | 'waiting' | 'matched' | 'ok' | 'fail'

export interface ShellAwaitViewData {
  statusKind: ShellAwaitStatusKind
  statusLabel: string
  targetKind: 'session' | 'task' | ''
  targetId: string
  targetShort: string
  yieldLabel: string
  waitFor: string
  matched: string
  output: string
  error: string
  emptyHint: string
  badge: { text: string; ok: boolean } | null
  summary: string
}

export type ToolRichView =
  | { kind: 'edit'; path: string; blocks: DiffBlock[]; summary: string }
  | ({ kind: 'shell-await' } & ShellAwaitViewData)
  | { kind: 'shell'; command: string; label: string; output: string; error: string; badge: { text: string; ok: boolean } | null; summary: string }
  | { kind: 'read'; path: string; content: string; startLine: number; summary: string }
  | { kind: 'write'; path: string; content: string; summary: string }
  | { kind: 'glob'; pattern: string; path: string; searchRoot: string; files: string[]; truncated: boolean; error: string; summary: string }
  | { kind: 'grep'; pattern: string; glob: string; path: string; ignoreCase: boolean; groups: GrepGroup[]; error: string; summary: string }
  | { kind: 'web-search'; query: string; items: { title: string; url: string; content: string }[]; error: string; summary: string }
  | { kind: 'web-page'; url: string; title: string; content: string; truncated: boolean; fullFile: string; error: string; summary: string }
  | { kind: 'image-gen'; view: ImageGenViewData }
  | { kind: 'ask-user'; pairs: AskUserPair[] }
  | { kind: 'subagent'; rows: SubagentProgressRow[]; summary: string }

function parseResultNode(result?: string): Record<string, unknown> | null {
  if (!result) return null
  try {
    const node = JSON.parse(result) as unknown
    return node !== null && typeof node === 'object' && !Array.isArray(node)
      ? node as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function editSummary(result: string | undefined, diff: { added: number; deleted: number }): string {
  const node = parseResultNode(result)
  if (!node) return ''
  if (node.success === true) {
    const change = node.file_change !== null && typeof node.file_change === 'object'
      ? node.file_change as Record<string, unknown>
      : {}
    const added = numberOrNull(change.lines_added) ?? diff.added
    const deleted = numberOrNull(change.lines_deleted) ?? diff.deleted
    const parts: string[] = []
    const replacements = numberOrNull(node.replacements)
    if (replacements != null && replacements > 0) parts.push(`替换 ${replacements} 处`)
    parts.push(`+${added} -${deleted}`)
    return parts.join(' · ')
  }
  return textOf(node.error)
}

export function formatImageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${Math.floor(bytes / 1024)}KB`
  return `${Math.floor(bytes / (1024 * 1024))}MB`
}

const MIME_TAGS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WEBP',
  'image/gif': 'GIF',
}

export function parseImageGenItems(node: Record<string, unknown> | null): ImageGenViewData | null {
  if (!node || !Array.isArray(node.images) || node.images.length === 0) return null
  const first = node.images[0]
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return null
  if (textOf((first as Record<string, unknown>).image_url) === '') return null

  const items: ImageGenItem[] = []
  for (const raw of node.images) {
    if (items.length >= MAX_IMAGE_ITEMS) break
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const url = textOf(entry.image_url)
    if (!url) continue
    const bytes = numberOrNull(entry.size_bytes)
    const mime = textOf(entry.mime).toLowerCase()
    items.push({
      url,
      path: textOf(entry.image_path),
      bytesLabel: bytes != null && bytes > 0 ? formatImageBytes(bytes) : '',
      mimeTag: MIME_TAGS[mime] ?? '',
    })
  }
  return {
    prompt: textOf(node.prompt),
    model: textOf(node.model),
    size: textOf(node.size),
    items,
    hiddenCount: Math.max(0, node.images.length - MAX_IMAGE_ITEMS),
  }
}

export function parseAskUserPairs(node: Record<string, unknown> | null): AskUserPair[] | null {
  if (!node || !Array.isArray(node.answers)) return null
  const pairs: AskUserPair[] = []
  for (const raw of node.answers) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const question = textOf(entry.question)
    if (!question) continue
    pairs.push({
      question,
      labels: Array.isArray(entry.selectedLabels)
        ? entry.selectedLabels.filter((label): label is string => typeof label === 'string')
        : [],
      customInput: textOf(entry.customInput),
    })
  }
  return pairs.length > 0 ? pairs : null
}

function subagentStatusKind(status: string): SubagentStatusKind {
  switch (status.toUpperCase()) {
    case 'RUNNING': return 'running'
    case 'COMPLETED': return 'ok'
    case 'FAILED': return 'fail'
    default: return 'muted'
  }
}

function subagentStats(entry: Record<string, unknown>): string {
  const parts: string[] = []
  const rounds = numberOrNull(entry.totalRounds ?? entry.total_rounds)
  const tools = numberOrNull(entry.totalToolCalls ?? entry.total_tool_calls)
  const prompt = numberOrNull(entry.totalPromptTokens ?? entry.total_prompt_tokens)
  const completion = numberOrNull(entry.totalCompletionTokens ?? entry.total_completion_tokens)
  if (rounds != null) parts.push(`${rounds} 轮`)
  if (tools != null) parts.push(`${tools} 次工具`)
  if (prompt != null && completion != null) parts.push(`${prompt}+${completion} tok`)
  else if (prompt != null) parts.push(`${prompt} tok`)
  else if (completion != null) parts.push(`${completion} tok`)
  return parts.join(' / ')
}

export function parseSubagentProgressRows(node: Record<string, unknown> | null): SubagentProgressRow[] | null {
  if (!node) return null
  let list: unknown[]
  if (Array.isArray(node.background_subagents)) list = node.background_subagents
  else if ('taskId' in node || 'task_id' in node || 'status' in node) list = [node]
  else return null

  const rows: SubagentProgressRow[] = []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const status = textOf(entry.status)
    rows.push({
      taskId: numberOrNull(entry.taskId ?? entry.task_id),
      agentType: textOf(entry.agentType ?? entry.agent_type),
      status,
      statusKind: subagentStatusKind(status),
      stats: subagentStats(entry),
      recentOutput: textOf(entry.recentOutput ?? entry.recent_output),
    })
  }
  return rows.length > 0 ? rows : null
}

/** 各工具富视图的唯一解析入口；无法识别时返回 null，由卡片回退原始输入输出。 */
export function buildToolRichView(toolCall: ToolCall, hasImagePreview = false): ToolRichView | null {
  const input = toolCall.input
  if (!input) return null
  const node = parseResultNode(toolCall.result)

  if (toolCall.name === 'edit_file') {
    const oldText = textOf(input.old_string)
    const newText = textOf(input.new_string)
    if (oldText === '' && newText === '') return null
    const diff = buildEditDiff(oldText, newText)
    if (diff.blocks.length === 0) return null
    return {
      kind: 'edit',
      path: textOf(input.path) || textOf(input.file_path),
      blocks: diff.blocks,
      summary: editSummary(toolCall.result, diff),
    }
  }

  if (toolCall.name === 'shell') {
    const action = textOf(input.action) || 'exec'
    if (action === 'await_async') {
      const sessionId = textOf(input.session_id).trim() || textOf(node?.session_id).trim()
      const taskId = textOf(input.task_id).trim() || textOf(node?.task_id).trim()
      const targetKind: ShellAwaitViewData['targetKind'] = sessionId ? 'session' : taskId ? 'task' : ''
      const targetId = sessionId || taskId
      const targetShort = targetId ? shortShellTargetId(targetId) : ''
      const yieldRaw = typeof input.yield_time_ms === 'number' ? input.yield_time_ms : Number(input.yield_time_ms)
      const yieldLabel = Number.isFinite(yieldRaw) && yieldRaw > 0 ? formatWaitDurationMs(yieldRaw) : ''
      const waitFor = textOf(input.wait_for).trim()
      const output = textOf(node?.output)
      const error = textOf(node?.error)
      const matched = node && node.matched != null ? String(node.matched) : ''
      const hasMatched = node != null && 'matched' in node && node.matched != null
      const stillRunning = node?.completed === false
      const exitCode = numberOrNull(node?.exit_code)

      let statusKind: ShellAwaitStatusKind
      let statusLabel: string
      let emptyHint = ''
      let badge: { text: string; ok: boolean } | null = null

      if (!node) {
        statusKind = 'running'
        statusLabel = '等待中'
        emptyHint = waitFor ? '正在等待输出命中条件或命令结束…' : '正在等待后台命令输出或结束…'
      } else if (error) {
        statusKind = 'fail'
        statusLabel = '等待失败'
      } else if (stillRunning) {
        if (hasMatched) {
          statusKind = 'matched'
          statusLabel = '命中条件'
          if (!output) emptyHint = '已命中等待条件，命令仍在后台运行'
        } else {
          statusKind = 'waiting'
          statusLabel = '仍在运行'
          if (!output) emptyHint = '本轮等待期间暂无新输出，命令仍在后台运行'
        }
      } else if (exitCode != null && exitCode !== 0) {
        statusKind = 'fail'
        statusLabel = '异常退出'
        badge = { text: `exit ${exitCode}`, ok: false }
        if (!output) emptyHint = '命令已退出，无新增输出'
      } else {
        statusKind = 'ok'
        statusLabel = '已完成'
        badge = exitCode != null ? { text: `exit ${exitCode}`, ok: true } : null
        if (!output) emptyHint = '命令已完成，无新增输出'
      }

      const summaryParts: string[] = []
      if (!error && node) {
        if (node.truncated === true) summaryParts.push('输出已截断')
        const message = textOf(node.message).trim()
        if (message && !message.includes('await_async') && !message.includes("action:'")) {
          summaryParts.push(message)
        }
      }

      return {
        kind: 'shell-await',
        statusKind,
        statusLabel,
        targetKind,
        targetId,
        targetShort,
        yieldLabel,
        waitFor,
        matched,
        output,
        error,
        emptyHint,
        badge,
        summary: summaryParts.join(' · '),
      }
    }
    const command = action === 'exec' ? textOf(input.command) : action === 'write_stdin' ? textOf(input.input) : ''
    const output = textOf(node?.output)
    const error = textOf(node?.error)
    if (!command && !output && !error) return null
    const exitCode = numberOrNull(node?.exit_code)
    // 命令还在跑时 exit_code 为 -1 占位，不要画成失败徽标
    const stillRunning = node?.completed === false
    const summaryParts: string[] = []
    if (!error) {
      if (node?.truncated === true) summaryParts.push('输出已截断')
      const message = textOf(node?.message)
      if (message) summaryParts.push(message)
    }
    return {
      kind: 'shell',
      command,
      label: action === 'write_stdin' ? 'stdin' : '命令',
      output,
      error,
      badge: stillRunning || exitCode == null ? null : { text: `exit ${exitCode}`, ok: exitCode === 0 },
      summary: summaryParts.join(' · '),
    }
  }

  if (toolCall.name === 'read_file' && !hasImagePreview) {
    if (!node) return null
    const content = textOf(node.content)
    const error = textOf(node.error)
    if (!content && !error) return null
    const offset = numberOrNull(input.offset)
    const startLine = offset != null && offset > 0 ? offset + 1 : 1
    const total = numberOrNull(node.total_lines)
    const contentLines = content === '' ? 0 : content.split('\n').length
    const summary = error || [total != null && total > 0 ? `共 ${total} 行` : '', contentLines > 0 ? `第 ${startLine}–${startLine + contentLines - 1} 行` : ''].filter(Boolean).join(' · ')
    return { kind: 'read', path: textOf(input.path) || textOf(input.file_path), content: error ? '' : content, startLine, summary }
  }

  if (toolCall.name === 'write_file') {
    const content = textOf(input.content)
    const error = textOf(node?.error)
    if (!content && !error) return null
    const change = node?.file_change !== null && typeof node?.file_change === 'object'
      ? node.file_change as Record<string, unknown>
      : {}
    const total = numberOrNull(change.total_lines)
    const added = numberOrNull(change.lines_added)
    const deleted = numberOrNull(change.lines_deleted)
    const parts: string[] = []
    if (error) parts.push(error)
    else {
      if (total != null && total > 0) parts.push(`共 ${total} 行`)
      if (added != null && deleted != null && (added > 0 || deleted > 0)) parts.push(`+${added} -${deleted}`)
    }
    return { kind: 'write', path: textOf(input.path) || textOf(input.file_path), content: error ? '' : content, summary: parts.join(' · ') }
  }

  if (toolCall.name === 'glob_search') {
    if (!node) return null
    const files = Array.isArray(node.files) ? node.files.filter((file): file is string => typeof file === 'string') : []
    const error = textOf(node.error)
    const summary = error || `${files.length} 个文件${node.truncated === true ? ' · 已截断' : ''}`
    return {
      kind: 'glob',
      pattern: textOf(input.pattern),
      path: textOf(input.path),
      searchRoot: textOf(node.search_root),
      files,
      truncated: node.truncated === true,
      error,
      summary,
    }
  }

  if (toolCall.name === 'grep_search') {
    if (!node) return null
    const groups: GrepGroup[] = []
    const byFile = new Map<string, GrepGroup>()
    let hitCount = 0
    for (const raw of Array.isArray(node.matches) ? node.matches : []) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const entry = raw as Record<string, unknown>
      const file = textOf(entry.file)
      const line = Number(entry.line)
      if (!file || !Number.isFinite(line)) continue
      const contextual = entry.contextual === true
      let group = byFile.get(file)
      if (!group) {
        group = { file, rows: [] }
        byFile.set(file, group)
        groups.push(group)
      }
      group.rows.push({ line, content: textOf(entry.content), contextual })
      if (!contextual) hitCount++
    }
    const total = numberOrNull(node.total_matches) ?? hitCount
    const error = textOf(node.error)
    const summary = error || (total > 0 ? `${total} 处匹配 · ${groups.length} 个文件${node.truncated === true ? ' · 已截断' : ''}` : '')
    return {
      kind: 'grep',
      pattern: textOf(input.pattern),
      glob: textOf(input.glob),
      path: textOf(input.path),
      ignoreCase: input.ignore_case === true || input.ignore_case === 'true',
      groups,
      error,
      summary,
    }
  }

  if (toolCall.name === 'web_search') {
    if (!node) return null
    const items = (Array.isArray(node.results) ? node.results : [])
      .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item))
      .map(item => ({ title: textOf(item.title), url: textOf(item.url), content: textOf(item.content) }))
      .filter(item => item.url || item.title)
    const error = textOf(node.error)
    return { kind: 'web-search', query: textOf(input.query), items, error, summary: error || `${items.length} 条结果` }
  }

  if (toolCall.name === 'open_web_page') {
    if (!node) return null
    const content = textOf(node.content)
    const length = numberOrNull(node.content_length) ?? content.length
    const error = textOf(node.error)
    return {
      kind: 'web-page',
      url: textOf(input.url) || textOf(node.url),
      title: textOf(node.title),
      content,
      truncated: node.truncated === true,
      fullFile: textOf(node.full_content_file),
      error,
      summary: error || (length > 0 ? `正文 ${length.toLocaleString()} 字符` : ''),
    }
  }

  if (toolCall.name === 'generate_image' || toolCall.name === 'edit_image') {
    const view = parseImageGenItems(node)
    return view ? { kind: 'image-gen', view } : null
  }

  if (toolCall.name === 'ask_user_questions') {
    const pairs = parseAskUserPairs(node)
    return pairs ? { kind: 'ask-user', pairs } : null
  }

  if (toolCall.name === 'check_subagent' || toolCall.name === 'wait_subagents') {
    const rows = parseSubagentProgressRows(node)
    if (!rows) return null
    const completed = numberOrNull(node?.completed) ?? rows.length
    const outcome = node?.timed_out === true ? '已超时' : node?.all_completed === true ? '全部完成' : ''
    const summary = toolCall.name === 'check_subagent'
      ? `${rows.length} 个任务`
      : `完成 ${completed} 个${outcome ? ` · ${outcome}` : ''}`
    return { kind: 'subagent', rows, summary }
  }

  return null
}

export function toolRichViewSummary(view: ToolRichView | null): string {
  if (!view) return ''
  if (view.kind === 'image-gen') {
    return [`${view.view.items.length + view.view.hiddenCount} 张图`, view.view.model, view.view.size].filter(Boolean).join(' · ')
  }
  if (view.kind === 'ask-user') return `${view.pairs.length} 组问答`
  return view.summary
}
