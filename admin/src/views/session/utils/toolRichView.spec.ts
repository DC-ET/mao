import { describe, expect, it } from 'vitest'
import type { ToolCall } from '../types/chat'
import {
  buildToolRichView,
  parseAskUserPairs,
  parseImageGenItems,
  parseSubagentProgressRows,
  toolRichViewSummary,
} from './toolRichView'

function call(name: string, input: Record<string, unknown>, result: unknown): ToolCall {
  return {
    id: `tc-${name}`,
    name,
    input,
    result: result === undefined ? undefined : JSON.stringify(result),
    status: 'success',
    isExpanded: false,
  }
}

describe('buildToolRichView', () => {
  it('edit_file 生成 diff 与替换摘要', () => {
    const view = buildToolRichView(call('edit_file', {
      path: '/ws/a.ts', old_string: 'a\nb', new_string: 'a\nB',
    }, { success: true, replacements: 1, file_change: { lines_added: 1, lines_deleted: 1 } }))
    expect(view).toMatchObject({ kind: 'edit', path: '/ws/a.ts', summary: '替换 1 处 · +1 -1' })
    expect(toolRichViewSummary(view)).toBe('替换 1 处 · +1 -1')
  })

  it('shell 支持 exec、write_stdin、exit 徽标与工具错误', () => {
    expect(buildToolRichView(call('shell', { action: 'exec', command: 'npm test' }, {
      exit_code: 0, output: 'passed', truncated: true,
    }))).toMatchObject({
      kind: 'shell', command: 'npm test', label: '命令', output: 'passed',
      badge: { text: 'exit 0', ok: true }, summary: '输出已截断',
    })
    expect(buildToolRichView(call('shell', { action: 'write_stdin', input: 'yes' }, { output: 'ok' })))
      .toMatchObject({ kind: 'shell', label: 'stdin', command: 'yes' })
    expect(buildToolRichView(call('shell', { command: 'rm x' }, { error: '被拒绝' })))
      .toMatchObject({ kind: 'shell', error: '被拒绝', badge: null })
    expect(buildToolRichView(call('shell', { command: 'git pull' }, {
      exit_code: -1, completed: false, output: '', message: '等待超时，命令仍在运行。',
    }))).toMatchObject({ kind: 'shell', badge: null, summary: '等待超时，命令仍在运行。' })
  })

  it('read_file 保留内容、起始行与总行数；write_file 内容来自入参', () => {
    expect(buildToolRichView(call('read_file', { path: '/ws/a.ts', offset: 10 }, {
      content: 'a\nb', total_lines: 20,
    }))).toMatchObject({ kind: 'read', content: 'a\nb', startLine: 11, summary: '共 20 行 · 第 11–12 行' })
    expect(buildToolRichView(call('write_file', { path: '/ws/a.ts', content: 'a\nb' }, {
      file_change: { total_lines: 2, lines_added: 2, lines_deleted: 0 },
    }))).toMatchObject({ kind: 'write', content: 'a\nb', summary: '共 2 行 · +2 -0' })
  })

  it('glob_search 与 grep_search 解析文件、命中分组和上下文行', () => {
    expect(buildToolRichView(call('glob_search', { pattern: '*.ts', path: 'src' }, {
      files: ['src/a.ts'], search_root: '/ws', truncated: false,
    }))).toMatchObject({ kind: 'glob', files: ['src/a.ts'], summary: '1 个文件' })
    expect(buildToolRichView(call('grep_search', { pattern: 'foo', ignore_case: true }, {
      total_matches: 1,
      matches: [
        { file: 'src/a.ts', line: 2, content: 'foo()', contextual: false },
        { file: 'src/a.ts', line: 1, content: '// foo', contextual: true },
      ],
    }))).toMatchObject({
      kind: 'grep', ignoreCase: true, summary: '1 处匹配 · 1 个文件',
      groups: [{ file: 'src/a.ts', rows: [
        { line: 2, content: 'foo()', contextual: false },
        { line: 1, content: '// foo', contextual: true },
      ] }],
    })
  })

  it('web_search 与 open_web_page 解析结果列表和正文元信息', () => {
    expect(buildToolRichView(call('web_search', { query: 'Vue' }, {
      results: [{ title: 'Vue', url: 'https://vuejs.org', content: '官方' }],
    }))).toMatchObject({ kind: 'web-search', query: 'Vue', summary: '1 条结果' })
    expect(buildToolRichView(call('open_web_page', { url: 'https://vuejs.org' }, {
      title: 'Vue', content: '# Vue', content_length: 5, truncated: true, full_content_file: '/tmp/vue.md',
    }))).toMatchObject({
      kind: 'web-page', title: 'Vue', content: '# Vue', truncated: true,
      fullFile: '/tmp/vue.md', summary: '正文 5 字符',
    })
  })

  it('图片生成、问答回放和后台子代理进度接入专用解析器', () => {
    expect(buildToolRichView(call('generate_image', { prompt: 'cat' }, {
      images: [{ image_url: 'https://example.com/cat.png', mime: 'image/png', size_bytes: 1024 }],
      model: 'm', size: '1024x1024', prompt: 'cat',
    }))).toMatchObject({ kind: 'image-gen', view: { model: 'm', size: '1024x1024' } })
    expect(buildToolRichView(call('ask_user_questions', {}, {
      answers: [{ question: '选哪个？', selectedLabels: ['A'], customInput: '' }],
    }))).toMatchObject({ kind: 'ask-user', pairs: [{ question: '选哪个？', labels: ['A'] }] })
    expect(buildToolRichView(call('wait_subagents', {}, {
      completed: 1, timed_out: true,
      background_subagents: [{ taskId: 3, agentType: 'explore', status: 'RUNNING', totalRounds: 2 }],
    }))).toMatchObject({ kind: 'subagent', summary: '完成 1 个 · 已超时' })
  })

  it('无结果、无参数或非专用形态回退原始 IO', () => {
    expect(buildToolRichView(call('read_file', { path: '/ws/a.ts' }, undefined))).toBeNull()
    expect(buildToolRichView(call('shell', { action: 'close' }, { success: true }))).toBeNull()
    expect(buildToolRichView(call('custom_tool', { a: 1 }, { ok: true }))).toBeNull()
  })

  it('shell await_async 走专属富视图（等待中 / 仍在运行 / 命中 / 完成 / 失败）', () => {
    expect(buildToolRichView(call('shell', {
      action: 'await_async',
      session_id: 'sh-4147-1797414159610-4c6fa301',
      yield_time_ms: 280000,
    }, undefined))).toMatchObject({
      kind: 'shell-await',
      statusKind: 'running',
      statusLabel: '等待中',
      targetShort: '#4c6fa301',
      yieldLabel: '4m40s',
      badge: null,
    })

    expect(buildToolRichView(call('shell', {
      action: 'await_async',
      session_id: 'sh-4147-1797414159610-4c6fa301',
      yield_time_ms: 280000,
    }, {
      exit_code: -1,
      completed: false,
      output: '',
      message: "等待超时，命令仍在运行。用 action:'await_async' 继续等待。",
    }))).toMatchObject({
      kind: 'shell-await',
      statusKind: 'waiting',
      statusLabel: '仍在运行',
      badge: null,
      summary: '',
    })

    expect(buildToolRichView(call('shell', {
      action: 'await_async',
      session_id: 'sh-1',
    }, {
      exit_code: 0,
      completed: true,
      output: 'done\n',
    }))).toMatchObject({
      kind: 'shell-await',
      statusKind: 'ok',
      statusLabel: '已完成',
      badge: { text: 'exit 0', ok: true },
    })
  })
})

describe('rich view parsers', () => {
  it('图片列表上限为 9，并格式化大小与 MIME', () => {
    const images = Array.from({ length: 12 }, (_, index) => ({
      image_url: `https://example.com/${index}.png`, mime: 'image/png', size_bytes: 1536 * 1024,
    }))
    const view = parseImageGenItems({ images, prompt: 'p' })
    expect(view?.items).toHaveLength(9)
    expect(view?.hiddenCount).toBe(3)
    expect(view?.items[0]).toMatchObject({ bytesLabel: '1MB', mimeTag: 'PNG' })
    expect(toolRichViewSummary(view ? { kind: 'image-gen', view } : null)).toContain('12 张图')
  })

  it('问答过滤空问题，子代理兼容 snake_case 统计字段', () => {
    expect(parseAskUserPairs({ answers: [{ question: '' }, { question: 'q', selectedLabels: ['A', 1] }] }))
      .toEqual([{ question: 'q', labels: ['A'], customInput: '' }])
    expect(parseSubagentProgressRows({
      task_id: 8,
      agent_type: 'worker',
      status: 'COMPLETED',
      total_rounds: 2,
      total_tool_calls: 3,
      total_prompt_tokens: 10,
      total_completion_tokens: 4,
      recent_output: 'done',
    })).toEqual([{
      taskId: 8, agentType: 'worker', status: 'COMPLETED', statusKind: 'ok',
      stats: '2 轮 / 3 次工具 / 10+4 tok', recentOutput: 'done',
    }])
  })
})
